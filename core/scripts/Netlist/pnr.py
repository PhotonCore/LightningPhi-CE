#!/usr/bin/env python3
"""Flow stage `pnr`: RTL -> ORFS (yosys, floorplan, place, CTS, route, finish) -> 6_final.gds.

One job contract and one runner, shared by every backend:

    job.json  --(runner)-->  status.json, pnr.json, 6_final.gds, <top>.lyp, reports/

* `local-container`: this process runs the ORFS image with `docker run` / `podman run`
  (--cap-drop ALL, non-root, --network none, CPU / memory limits, only the job directory mounted).
* `sidecar`: a service container (the ORFS image) runs `pnr_runner.py`, which picks up `<jobs>/<id>/job.json` from a shared
  volume and calls the same `run_job`; the ORFS script runs in place instead of through `docker run`. This process
  (CE side) only writes the job (`submit`) and waits for `status.json` (`wait_job`). See pnr-sidecar.md.
* `cluster`: the execution backend of the platform, i.e. a remote cluster (Pro; also in CE when an operator configured one).
  `slurm` is accepted as a compatibility alias of `cluster`. Same job directory, same
  `run_job`, same ORFS script. Inside the tool image (`ACCEL_STAGE_LOCAL`, no container runtime) it runs in place like the sidecar;
  with a remote target selected it sends the job through the generic job channel (`scripts/common/slurm/remote_job.py`,
  `epda-job-run.sh`: one sbatch, the pinned ORFS image, hardened container) and collects the results with the shared code.
* `none`: no backend is available; `preflight` returns an actionable message and the stage does not start.

Commands:
    pnr.py --run <run dir> [--utilization N ...]   registry stage (see scripts/common/flow-stages.json)
    pnr.py job <job dir>                           run an existing job directory (job.json already written)
    pnr.py backend                                 print the detected PNR_BACKEND
"""
import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
COMMON = os.path.join(HERE, "..", "common")
for _p in (COMMON, HERE, os.path.join(HERE, "pdk")):
    if _p not in sys.path:
        sys.path.append(_p)

import sta_json as STAJ          # noqa: E402  (HERE is on sys.path above)
import sta_params as STA         # noqa: E402

STAGE = "pnr"
SCHEMA = 1
BACKENDS = ("cluster", "local-container", "sidecar", "none")
BACKEND_ALIASES = {"slurm": "cluster"}   # compatibility names, accepted for good
ENV_BACKEND = "PNR_BACKEND"          # explicit override: one of BACKENDS
ENV_JOBS = "PNR_JOBS_DIR"            # sidecar: shared jobs volume
ENV_STAGE_LOCAL = "ACCEL_STAGE_LOCAL"   # set by tool_image_run.py inside epda-tool-orfs: the stage already runs in the ORFS image
ENV_EXEC_TIME = "PNR_SLURM_TIME"     # slurm (remote): sbatch --time (default SLURM_TIME, capped by the target's max_time)
SLURM_TIME = "02:00:00"
HEARTBEAT = ".runner.heartbeat"      # sidecar runner touches <jobs dir>/.runner.heartbeat
HEARTBEAT_MAX_AGE_S = 60
UNAVAILABLE = ("P&R is not available in this deployment. Run CE locally with Docker or Podman, "
               "or ask the operator to enable the P&R service.")

import pdk as pdklib  # noqa: E402  (scripts/Netlist/pdk/pdk.py: the one reader of the PDK descriptions)

PDKS = tuple(pdklib.pnr_names())          # sky130hd, gf180mcuD, ihp-sg13g2
ENV_PDK_ROOT = "PDK_ROOT"                 # optional: root of the open PDK bodies (<root>/<pdk_open id>); only read, never mounted
ICS55_PDKS = tuple(pdklib.PNR_ICS55)      # ics55-rvt: the platform is generated into the job directory from the registered ics55 data
ENV_ICS55 = "ACCEL_ICS55_PDK"             # directory of the registered ics55 data (default: $PDK_ROOT/ics55); mounted read-only (local-container only)


def orfs_info(pdk):
    """The `orfs` block of scripts/Netlist/pdk/<pdk>.json: ORFS platform name / dir in the image, make variables, .lyp sources."""
    return pdklib.load(pdk)["orfs"]


#: kept for callers that only need the .lyp path inside the image
PLATFORMS = {p: {"lyp": orfs_info(p)["lyp"]["platform_file"]} for p in PDKS}

STATES = ("queued", "running", "done", "failed", "cancelled")
FLOW_STAGES = ("synth", "floorplan", "place", "cts", "route", "finish")   # ORFS make targets, in order
UNTIL_STAGES = ("floorplan",)     # job.json `until`: stop after this ORFS target (the work tree is kept so a later run can continue)
DEFAULTS = {"pdk": "sky130hd", "utilization": 40, "aspect_ratio": 1.0, "core_margin_um": 2.0,
            "io_placement": "auto", "clock_period_ns": 10.0}
IO_PLACEMENT = {"auto": "", "random": "-random"}
# defaults for the container limits (override with PNR_CPUS / PNR_MEMORY)
CPUS, MEMORY, PIDS = "4", "8g", "1024"
AREA_RE = re.compile(r"^\s*-?\d+(\.\d+)?(\s+-?\d+(\.\d+)?){3}\s*$")
IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_$]*$")
PORT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_$\[\]]*$")


class PnrError(Exception):
    pass


class Unavailable(PnrError):
    """No usable P&R backend (message is the user-facing English hint)."""


class JobRejected(PnrError):
    """The job contract is violated (bad job.json, input hash mismatch)."""


# ---------------------------------------------------------------- backend detection
def _runtime(env):
    """docker or podman on PATH (PNR_CONTAINER_RUNTIME overrides), None if neither."""
    forced = env.get("PNR_CONTAINER_RUNTIME")
    for name in ([forced] if forced else ["docker", "podman"]):
        if name and shutil.which(name, path=env.get("PATH")):
            return name
    return None


def slurm_mode(env=None):
    """How the `slurm` backend would run here: "inplace" (inside the tool image: the stage already is the ORFS image), "remote:<id>"
    (a remote target of the execution backend is selected; nothing is contacted here), or None (not usable)."""
    env = os.environ if env is None else env
    if env.get(ENV_STAGE_LOCAL):
        return "inplace"
    if env.get("ACCEL_LOCAL") == "1":
        return None
    sys.path.insert(0, os.path.join(COMMON, "slurm"))
    try:
        import exec_backend as EB
        b = EB.resolve()
    except Exception:       # noqa: BLE001  (no / broken configuration: not available, never a fallback to something else)
        return None
    finally:
        sys.path.remove(os.path.join(COMMON, "slurm"))
    return "remote:%s" % b.target.id if b.is_remote else None


def probe_backend(env=None, runtime_ok=None, now=None, slurm=None):
    """-> (backend, detail). PNR_BACKEND in the environment wins when it names a usable backend; otherwise
    local-container (runtime on PATH and answers), then sidecar (jobs volume with a fresh runner heartbeat), then slurm
    (inside the tool image, or a remote execution target selected), then none. `slurm` injects the slurm_mode result (tests)."""
    env = os.environ if env is None else env
    now = time.time() if now is None else now
    forced = env.get(ENV_BACKEND)
    if forced and BACKEND_ALIASES.get(forced, forced) not in BACKENDS:
        raise PnrError("%s must be one of %s (slurm is accepted as a compatibility alias of cluster), got %r" % (ENV_BACKEND, "/".join(BACKENDS), forced))
    forced = BACKEND_ALIASES.get(forced, forced)
    if forced == "none":
        return "none", "forced by %s" % ENV_BACKEND
    rt = _runtime(env)
    if forced in (None, "", "local-container") and rt:
        ok = runtime_ok(rt) if runtime_ok else _runtime_answers(rt)
        if ok:
            return "local-container", rt
    jobs = env.get(ENV_JOBS)
    if forced in (None, "", "sidecar") and jobs:
        try:
            age = now - os.path.getmtime(os.path.join(jobs, HEARTBEAT))
        except OSError:
            age = None
        if age is not None and age <= HEARTBEAT_MAX_AGE_S:
            return "sidecar", jobs
    if forced in (None, "", "cluster"):
        mode = slurm if slurm is not None else slurm_mode(env)
        if mode:
            return "slurm", mode
    return "none", "no container runtime, no fresh sidecar heartbeat and no execution backend" if not forced else "%s=%s is not usable here" % (ENV_BACKEND, forced)


def _runtime_answers(rt):
    try:
        return subprocess.run([rt, "version"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def preflight(env=None, **kw):
    """-> backend name, or raise Unavailable with the user-facing hint (backend none)."""
    b, detail = probe_backend(env, **kw)
    if b == "none":
        raise Unavailable(UNAVAILABLE)
    return b


# ---------------------------------------------------------------- pins (one definition of the ORFS image and the PDK)
def orfs_image():
    """The pinned ORFS image reference (name@sha256:...), from the single definition scripts/Netlist/orfs-image.sh."""
    env_ref = os.environ.get("ACCEL_ORFS_IMAGE")
    if env_ref:
        ref = env_ref
    else:
        text = open(os.path.join(HERE, "orfs-image.sh"), encoding="utf-8").read()
        m = re.search(r'^ORFS_IMAGE="([^"]+)"', text, re.M)
        if not m:
            raise PnrError("orfs-image.sh has no ORFS_IMAGE line")
        ref = m.group(1)
    if not re.fullmatch(r".+@sha256:[0-9a-f]{64}", ref):
        raise PnrError("the ORFS image must be pinned by digest (name@sha256:<64 hex>), got %r" % ref)
    return ref


def pdk_digest(pdk):
    """sha256 of the PDK description scripts/Netlist/pdk/<pdk>.json (ics55-<vt> share ics55.json)."""
    return sha256_file(os.path.join(HERE, "pdk", ("ics55" if pdk in ICS55_PDKS else pdk) + ".json"))


def ics55_root(env=None):
    """Directory of the ics55 data: $ACCEL_ICS55_PDK, else $PDK_ROOT/ics55; None when neither is set."""
    env = os.environ if env is None else env
    if env.get(ENV_ICS55):
        return os.path.abspath(env[ENV_ICS55])
    if env.get(ENV_PDK_ROOT):
        return os.path.join(os.path.abspath(env[ENV_PDK_ROOT]), "ics55")
    return None


def pdk_problem(pdk, env=None):
    """Why this PDK cannot run here (English, user-facing), or None. ics55-*: the data must be the registered fetch
    (directory digest verified); otherwise the option is not offered and pnr.json says why."""
    if pdk not in ICS55_PDKS:
        return None
    root = ics55_root(env)
    if not root:
        return "ICS55 data is not installed: run `python3 scripts/common/pdk_open.py fetch ics55 --root <dir>` and set %s (or PDK_ROOT)" % ENV_ICS55
    import pdk_open
    v = pdk_open.verify_dir(pdk_open.get_entry("ics55"), root)
    if v["state"] != "ok":
        return "ICS55 data in %s is %s (digest %s): fetch it again with pdk_open.py fetch ics55 --force" % (
            root, "not installed" if v["state"] == "missing" else "different from the registered release", v["digest"])
    return None


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for blk in iter(lambda: f.read(1 << 20), b""):
            h.update(blk)
    return h.hexdigest()


# ---------------------------------------------------------------- the job contract
def normalize_params(p):
    """Fill defaults and validate the floorplan parameters. Returns a new dict; raises JobRejected."""
    p = dict(p or {})
    unknown = sorted(set(p) - set(DEFAULTS) - set(STA.PARAMS) - {"die_area", "core_area", "top", "clock_ports"})
    if unknown:
        raise JobRejected("unknown parameter(s): %s" % ", ".join(unknown))
    die, core = p.get("die_area"), p.get("core_area")
    if (die is None) != (core is None):
        raise JobRejected("die_area and core_area must be given together")
    if die is not None:
        for k in ("utilization", "aspect_ratio"):
            if k in p:
                raise JobRejected("%s cannot be combined with die_area / core_area" % k)
        for k, v in (("die_area", die), ("core_area", core)):
            if not (isinstance(v, str) and AREA_RE.match(v)):
                raise JobRejected("%s must be four numbers 'x0 y0 x1 y1' in um" % k)
    pd = p.get("pdk", DEFAULTS["pdk"])
    # per-PDK parameter defaults (the platform's own, e.g. the ihp-sg13g2 PDN rings need a wider core margin); an unknown PDK is rejected below
    out = dict(DEFAULTS)
    out.update(orfs_info(pd).get("param_defaults", {}) if pd in PDKS else {})
    out.update(p)
    try:
        out.update(STA.normalize({k: out[k] for k in STA.PARAMS if k in out}, STAGE, pd if pd in PDKS else "sky130hd"))
    except STA.StaParamError as e:
        raise JobRejected(str(e))
    if die is not None:
        out.pop("utilization"), out.pop("aspect_ratio")
    rng = {"utilization": (5, 90), "aspect_ratio": (0.2, 5), "core_margin_um": (0, 200)}
    for k, (lo, hi) in rng.items():
        if k in out and not (isinstance(out[k], (int, float)) and not isinstance(out[k], bool) and lo <= out[k] <= hi):
            raise JobRejected("%s must be a number in [%g, %g]" % (k, lo, hi))
    if out["io_placement"] not in IO_PLACEMENT:
        raise JobRejected("io_placement must be one of %s" % "/".join(IO_PLACEMENT))
    if out["pdk"] not in PDKS:
        raise JobRejected("pdk must be one of %s" % "/".join(PDKS))
    if "top" in out and not (isinstance(out["top"], str) and IDENT_RE.match(out["top"])):
        raise JobRejected("top must be a Verilog identifier")
    cp = out.get("clock_ports")
    if cp is not None and not (isinstance(cp, list) and cp and all(isinstance(x, str) and PORT_RE.match(x) for x in cp)):
        raise JobRejected("clock_ports must be a non-empty list of port names")
    return out


def make_job(job_dir, rtl_files, top, params, job_id=None, image=None, pdk=None, shared=False, until=None):
    """Write <job_dir>/job.json and copy the RTL into <job_dir>/in/. rtl_files: [path]. Returns the job dict.
    until: stop after this ORFS target (one of UNTIL_STAGES).
    shared=True (sidecar): the runner may run under another uid, so the job directory is world-writable and the files world-readable."""
    params = normalize_params(params)
    pdk = params["pdk"]
    os.makedirs(os.path.join(job_dir, "in"), exist_ok=True)
    inputs = []
    for src in rtl_files:
        name = os.path.basename(src)
        dst = os.path.join(job_dir, "in", name)
        shutil.copyfile(src, dst)
        inputs.append({"path": "in/" + name, "sha256": sha256_file(dst)})
    job = {"schema": SCHEMA, "id": job_id or uuid.uuid4().hex[:12], "top": top, "pdk": pdk, "pdk_digest": pdk_digest(pdk),
           "orfs_image": image or orfs_image(), "inputs": inputs, "params": params}
    if until:
        job["until"] = until
    problems = validate_job(job)
    if problems:
        raise JobRejected("; ".join(problems))
    _write_json(os.path.join(job_dir, "job.json"), job)
    write_status(job_dir, "queued")
    if shared:
        open_permissions(job_dir)
    return job


def open_permissions(job_dir):
    """Make a job directory usable across uids (CE writes the inputs, the runner writes the results, CE reads and deletes them):
    directories rwx for everybody, files rw for everybody. Best effort: entries owned by another uid are skipped."""
    for dp, dns, fs in os.walk(job_dir):
        for n in dns + [""]:
            try:
                os.chmod(os.path.join(dp, n) if n else dp, 0o777)
            except OSError:
                pass
        for f in fs:
            p = os.path.join(dp, f)
            try:
                if not os.path.islink(p):
                    os.chmod(p, 0o666)
            except OSError:
                pass


def validate_job(job):
    """-> list of problems (empty = valid). Pure: does not touch the file system."""
    bad = []
    if not isinstance(job, dict) or job.get("schema") != SCHEMA:
        return ["schema must be %d" % SCHEMA]
    for k in ("id", "top", "pdk", "pdk_digest", "orfs_image", "inputs", "params"):
        if k not in job:
            bad.append("missing field %s" % k)
    if bad:
        return bad
    if not (isinstance(job["id"], str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", job["id"])):
        bad.append("id must match [A-Za-z0-9_.-]{1,64}")
    if not (isinstance(job["top"], str) and IDENT_RE.match(job["top"])):
        bad.append("top must be a Verilog identifier")
    if job["pdk"] not in PDKS:
        bad.append("pdk %r is not supported (%s)" % (job["pdk"], "/".join(PDKS)))
    elif job["pdk_digest"] != pdk_digest(job["pdk"]):
        bad.append("pdk_digest does not match scripts/Netlist/pdk/%s.json" % job["pdk"])
    if not (isinstance(job["orfs_image"], str) and re.fullmatch(r".+@sha256:[0-9a-f]{64}", job["orfs_image"])):
        bad.append("orfs_image must be pinned by digest")
    if "until" in job and job["until"] not in UNTIL_STAGES:
        bad.append("until must be one of %s" % "/".join(UNTIL_STAGES))
    if "resume" in job and not isinstance(job["resume"], bool):
        bad.append("resume must be a boolean")
    ins = job["inputs"]
    if not (isinstance(ins, list) and ins):
        bad.append("inputs must be a non-empty list")
    else:
        for i in ins:
            p = i.get("path") if isinstance(i, dict) else None
            if not (isinstance(p, str) and p.startswith("in/") and ".." not in p.split("/") and "\\" not in p
                    and re.fullmatch(r"[A-Za-z0-9_.\-/]+", p)):
                bad.append("input path must be a relative path under in/: %r" % (p,))
            elif not (isinstance(i.get("sha256"), str) and re.fullmatch(r"[0-9a-f]{64}", i["sha256"])):
                bad.append("input %s needs a sha256" % p)
    try:
        normalize_params(job["params"])
    except JobRejected as e:
        bad.append("params: %s" % e)
    return bad


def verify_inputs(job_dir, job):
    """Re-hash every input before running; any mismatch or missing file rejects the job."""
    for i in job["inputs"]:
        p = os.path.join(job_dir, i["path"])
        if os.path.islink(p) or not os.path.isfile(p):
            raise JobRejected("input %s is missing or not a regular file" % i["path"])
        if sha256_file(p) != i["sha256"]:
            raise JobRejected("input %s does not match its recorded SHA-256" % i["path"])


def write_status(job_dir, state, stage=None, **extra):
    if state not in STATES:
        raise ValueError(state)
    _write_json(os.path.join(job_dir, "status.json"), dict(state=state, stage=stage, updated=time.time(), **extra))


def read_status(job_dir):
    try:
        return json.load(open(os.path.join(job_dir, "status.json")))
    except (OSError, ValueError):
        return None


def _write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=1, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)


# ---------------------------------------------------------------- ORFS configuration (text only; unit-testable)
def detect_clock_ports(rtl_text, top):
    """Input ports of the top module whose name starts with clk / clock (case-insensitive)."""
    m = re.search(r"\bmodule\s+%s\b\s*(?:#\s*\(.*?\)\s*)?\((.*?)\)\s*;" % re.escape(top), rtl_text, re.S)
    if not m:
        return []
    ports = re.findall(r"\binput\b(?:\s+(?:wire|logic|reg|signed))*\s*(?:\[[^\]]*\]\s*)?([A-Za-z_]\w*)", m.group(1))
    return [p for p in ports if re.match(r"(?i)clk|clock", p)]


def config_mk(job, work="/work"):
    """ORFS design config. All paths are paths inside the ORFS container: the job directory is mounted at /work
    (local-container) or is the job directory itself (sidecar, `work` = its absolute path)."""
    p = job["params"]
    lines = ["export DESIGN_NAME = %s" % job["top"],
             "export PLATFORM = %s" % orfs_info(job["pdk"])["platform"],
             "export VERILOG_FILES = %s" % " ".join(work + "/" + i["path"] for i in job["inputs"]),
             "export SDC_FILE = %s/constraints.sdc" % work,
             "export CORE_MARGIN = %g" % p["core_margin_um"]]
    if "die_area" in p:
        lines += ["export DIE_AREA = %s" % " ".join(p["die_area"].split()), "export CORE_AREA = %s" % " ".join(p["core_area"].split())]
    else:
        lines += ["export CORE_UTILIZATION = %g" % p["utilization"], "export CORE_ASPECT_RATIO = %g" % p["aspect_ratio"]]
    for k, v in sorted(orfs_info(job["pdk"]).get("make_vars", {}).items()):
        lines.append("export %s = %s" % (k, v))
    oc = (STA.corners(job["pdk"]).get(p.get("corner")) or {}).get("orfs_corner")
    if oc:      # the platform's own CORNER switch (RCX rules, via resistance and, unless make_args override them, liberty / temperature / voltage), only where the PDK description names it
        lines.append("export CORNER = %s" % oc)
    if IO_PLACEMENT[p["io_placement"]]:
        lines.append("export PLACE_PINS_ARGS = %s" % IO_PLACEMENT[p["io_placement"]])
    return "\n".join(lines) + "\n"


def constraints_sdc(job, clock_ports):
    """One create_clock per clock port; several clocks are declared asynchronous to each other."""
    if not clock_ports:
        raise JobRejected("no clock port found in top module %s: give clock_ports" % job["top"])
    per = job["params"]["clock_period_ns"]
    lines = ["create_clock -name %s -period %g [get_ports {%s}]" % (c, per, c) for c in clock_ports]
    if len(clock_ports) > 1:
        lines.append("set_clock_groups -asynchronous " + " ".join("-group %s" % c for c in clock_ports))
    unc = job["params"].get("clock_uncertainty_ns") or 0
    if unc:
        lines.append("set_clock_uncertainty %g [all_clocks]" % unc)
    io = job["params"].get("io_delay_ns")
    if io is not None:
        # the first clock is the reference of the port delays; the clock ports themselves are not data ports
        lines += ["set_input_delay %g -clock %s [all_inputs -no_clocks]" % (io, clock_ports[0]),
                  "set_output_delay %g -clock %s [all_outputs]" % (io, clock_ports[0])]
    return "\n".join(lines) + "\n"


def sta_step(job, w, res):
    """Shell lines of the signoff STA after finish: OpenSTA (inside openroad) on 6_final.odb / .sdc / .spef with the
    liberty of the chosen corner, through the same Tcl as the Pro stages (opensta/sta_dump.tcl). Never fails the flow:
    a missing input or a failing tool only leaves sta_reason.txt, and collect() writes `unavailable` with it.
    Liberty: the profile's `liberty_image_path` when it names one (sky130hd), else the libraries the flow itself used
    (`make print-LIB_FILES` with the corner's make_args: gf180 tt / ff, the platform's only corner for ihp-sg13g2 typ and ics55 tt)."""
    p = job["params"]
    plat = orfs_info(job["pdk"])["platform"]
    corner = STA.corners(job["pdk"]).get(p["corner"]) or {}
    lib = corner.get("liberty_image_path")
    tcl = "\n".join([
        "read_db %s/6_final.odb" % res,
        "foreach l $env(STA_LIBS) { read_liberty $l }",
        "read_sdc %s/6_final.sdc" % res,
        "if {[file exists %s/6_final.spef]} {" % res,
        "  read_spef %s/6_final.spef" % res,
        "} else {",
        # no RCX rules for this PDK (ICS55): estimate the wires as ORFS' final report does, never time them as zero-load
        "  foreach f {%s/platforms/%s/setRC.tcl /OpenROAD-flow-scripts/flow/platforms/%s/setRC.tcl} {" % (w, plat, plat),
        "    if {[file exists $f]} { source $f; break }",
        "  }",
        "  estimate_parasitics -global_routing",
        "}",
        "source %s/sta_dump.tcl" % w,
        "sta_json_dump %s/sta_raw.txt %d %d" % (w, p["report_paths"], 1 if p["report_io_paths"] else 0),
        ""])
    dump = open(os.path.join(HERE, "opensta", "sta_dump.tcl"), encoding="utf-8").read()
    if lib:
        libs = "STA_LIBS=%s" % shlex.quote(lib)
    elif corner.get("liberty") == "flow":
        libs = ("STA_LIBS=\"$(make -C /OpenROAD-flow-scripts/flow DESIGN_CONFIG=%s/config.mk WORK_HOME=%s/work%s print-LIB_FILES 2>/dev/null"
                " | sed -n 's/^LIB_FILES: //p')\"" % (w, w, corner_make_args(job)))
    else:
        libs = "STA_LIBS="
    return [
        "cat > %s/sta_dump.tcl <<'STA_DUMP_EOF'" % w, dump.rstrip("\n"), "STA_DUMP_EOF",
        "cat > %s/sta_signoff.tcl <<'STA_TCL_EOF'" % w, tcl.rstrip("\n"), "STA_TCL_EOF",
        libs, "export STA_LIBS",
        "if [ -z \"${STA_LIBS// /}\" ]; then echo 'no liberty for corner %s in the PDK profile' > %s/sta_reason.txt;" % (p["corner"], w),
        "elif sta_missing=$(for l in $STA_LIBS; do [ -f \"$l\" ] || echo \"$l\"; done); [ -n \"$sta_missing\" ]; then echo \"liberty not found in the ORFS image: $sta_missing\" > %s/sta_reason.txt;" % w,
        "elif ! ${OPENROAD_EXE:-openroad} -exit %s/sta_signoff.tcl > %s/sta.log 2>&1; then echo \"STA failed: $(grep -m1 -E 'ERROR|Error' %s/sta.log)\" > %s/sta_reason.txt; fi" % (w, w, w, w),
    ]


def floorplan_step(job, w, res):
    """Shell lines that dump the floorplan database (opensta-free: plain OpenROAD on 2_floorplan.odb) and the ORFS floorplan
    log lines next to it. Never fails the flow; collect_floorplan() turns a missing dump into an explicit error."""
    plat = orfs_info(job["pdk"])["platform"]
    dump = open(os.path.join(HERE, "orfs", "floorplan_dump.tcl"), encoding="utf-8").read()
    lg = "%s/work/logs/%s/%s/base" % (w, plat, job["top"])
    rp = "%s/work/reports/%s/%s/base" % (w, plat, job["top"])
    return [
        "cat > %s/floorplan_dump.tcl <<'FP_DUMP_EOF'" % w, dump.rstrip("\n"), "FP_DUMP_EOF",
        "rm -f %s/floorplan_raw.txt" % w,
        "if [ -f %s/2_floorplan.odb ]; then FP_ODB=%s/2_floorplan.odb ${OPENROAD_EXE:-openroad} -exit %s/floorplan_dump.tcl > %s/floorplan_raw.txt 2>&1 || true; fi" % (res, res, w, w),
        "cat %s/2_*floorplan*.log %s/2_floorplan*.rpt > %s/floorplan_orfs.txt 2>/dev/null || true" % (lg, rp, w),
        "rm -f %s/floorplan_dump.tcl" % w,
    ]


def corner_make_args(job):
    """Extra `make` command-line variables of the chosen corner (PDK description `sta.corners.<c>.make_args`), shell-quoted."""
    c = STA.corners(job["pdk"]).get(job["params"].get("corner")) or {}
    return "".join(" %s" % shlex.quote("%s=%s" % kv) for kv in sorted((c.get("make_args") or {}).items()))


def orfs_script(job, work="/work"):
    """The shell script that runs the flow (cwd = the job directory, `work` = its path inside the ORFS container): the make
    targets one by one with per-target wall-clock in stage_times.tsv, then the layer-properties file next to the GDS.
    The same text for every backend; only `work` differs (/work for local-container, the job directory itself for sidecar)."""
    top, pdk = job["top"], job["pdk"]
    oi = orfs_info(pdk)
    plat = oi["platform"]
    w = shlex.quote(work)
    res = "%s/work/results/%s/%s/base" % (w, plat, top)
    lyp = oi["lyp"]["platform_file"]
    # ORFS names its work tree after the platform; the collector looks under the PDK name: link when they differ
    link = ["for d in results logs reports objects; do ln -sfn %s %s/work/$d/%s 2>/dev/null; done" % (plat, w, pdk)] if plat != pdk else []
    until = job.get("until")
    stages = FLOW_STAGES[:FLOW_STAGES.index(until) + 1] if until else FLOW_STAGES
    # a resumed job keeps the per-target times of the first part (the finished targets are no-ops for make)
    return "\n".join([
        "set -u",
        "cd %s" % w,
        "source /OpenROAD-flow-scripts/env.sh",
        (": >> %s/stage_times.tsv" if job.get("resume") else ": > %s/stage_times.tsv") % w,
        "for s in %s; do" % " ".join(stages),
        "  t0=$(date +%s)",
        "  make -C /OpenROAD-flow-scripts/flow DESIGN_CONFIG=%s/config.mk WORK_HOME=%s/work%s $s > %s/make_$s.out 2>&1" % (w, w, corner_make_args(job), w),
        "  rc=$?",
        "  printf '%%s\\t%%d\\t%%d\\n' $s $rc $(( $(date +%%s) - t0 )) >> %s/stage_times.tsv" % w,
        "  echo \"$s\" > %s/stage.now" % w,
        "  [ -d %s/work/results ] && { %s; }" % (w, "; ".join(link or [":"])),
        "  if [ $rc -ne 0 ]; then echo \"FAILED:$s\" > %s/status; exit $rc; fi" % w,
        "done",
        ] + floorplan_step(job, w, res) + ([
        "echo DONE > %s/status" % w,
        ""] if until else [
        "cp %s %s/layers.lyp" % (lyp, w),
        "(cd %s && find . -type f -printf '%%P\\t%%s\\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1) > %s/platform.digest" % (oi["platform_dir"], w),
        "(cd %s && find . -type f | wc -l) > %s/platform.files" % (oi["platform_dir"], w),
        "test -f %s/6_final.gds || { echo FAILED:finish > %s/status; exit 1; }" % (res, w),
        ] + sta_step(job, w, res) + [
        "echo DONE > %s/status" % w,
        ""]))


def docker_command(job, job_dir, runtime="docker", name=None, env=None):
    """argv of the local-container backend: the ORFS script in a locked-down container."""
    env = os.environ if env is None else env
    uid = env.get("PNR_UID") or str(os.getuid())
    gid = env.get("PNR_GID") or str(os.getgid())
    cmd = [runtime, "run", "--rm", "--name", name or "pnr-" + job["id"],
           "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--network", "none",
           "--cpus", env.get("PNR_CPUS", CPUS), "--memory", env.get("PNR_MEMORY", MEMORY), "--pids-limit", PIDS,
           "-u", "%s:%s" % (uid, gid), "-v", "%s:/work" % os.path.abspath(job_dir), "-e", "HOME=/work",
           "-e", "NUM_CORES=%s" % env.get("PNR_CPUS", CPUS), "-w", "/work",
           "--entrypoint", "bash", job["orfs_image"], "-c", orfs_script(job)]
    m = job.get("_mounts")
    if m:     # generated platform in the job dir + read-only PDK data (same path inside) + the pdk/ tcl directory
        i = cmd.index("-w")
        cmd[i:i] = ["-v", "%s:%s:ro" % (m["root"], m["root"]), "-v", "%s:/pdk:ro" % m["pdk_dir"],
                    "-e", "PLATFORM_HOME=/work/platforms", "--env-file", os.path.join(os.path.abspath(job_dir), "pdk.env")]
    return cmd


# ---------------------------------------------------------------- running a job
def run_job(job_dir, backend="local-container", runtime=None, env=None, runner=None):
    """Validate job.json, check input hashes, run ORFS, write pnr.json and the deliverables next to job.json.
    Returns the pnr.json dict. `runner(argv_or_script_job)` can be injected by tests. Raises JobRejected / PnrError."""
    env = os.environ if env is None else env
    job_dir = os.path.abspath(job_dir)
    if backend == "slurm":
        backend = _slurm_backend(env)
    try:
        job = json.load(open(os.path.join(job_dir, "job.json")))
    except (OSError, ValueError) as e:
        raise JobRejected("cannot read job.json: %s" % e)
    problems = validate_job(job)
    if problems:
        write_status(job_dir, "failed", error="; ".join(problems))
        raise JobRejected("; ".join(problems))
    try:
        verify_inputs(job_dir, job)
    except JobRejected as e:
        write_status(job_dir, "failed", error=str(e))
        raise
    if os.path.exists(os.path.join(job_dir, "cancel")):
        write_status(job_dir, "cancelled")
        raise PnrError("cancelled before start")
    write_status(job_dir, "running", stage="prepare")
    text = "\n".join(open(os.path.join(job_dir, i["path"]), encoding="utf-8", errors="replace").read() for i in job["inputs"])
    clocks = job["params"].get("clock_ports") or detect_clock_ports(text, job["top"])
    plat = None
    if job["pdk"] in ICS55_PDKS:
        try:
            plat = prepare_ics55(job, job_dir, backend, env)
        except PnrError as e:
            write_status(job_dir, "failed", error=str(e))
            _write_json(os.path.join(job_dir, "pnr.json"), {"schema": SCHEMA, "top": job["top"], "pdk": job["pdk"], "state": "failed",
                                                         "error": str(e), "pdk_available": False})
            raise
    with open(os.path.join(job_dir, "config.mk"), "w") as f:
        f.write(config_mk(job, job_dir if _inplace(backend) else SLURM_WORK if backend == "slurm-remote" else "/work"))
    with open(os.path.join(job_dir, "constraints.sdc"), "w") as f:
        f.write(constraints_sdc(job, clocks))
    for stale in ("status", "stage.now"):
        try:
            os.remove(os.path.join(job_dir, stale))
        except OSError:
            pass
    t0 = time.time()
    job["_mounts"] = plat or {}      # in memory only (job.json on disk is not touched)
    rc = (runner or _exec)(job, job_dir, backend, runtime or _runtime(env) or "docker", env)
    wall = time.time() - t0
    if rc == "cancelled":
        write_status(job_dir, "cancelled")
        raise PnrError("cancelled")
    ok = rc == 0 and _read(os.path.join(job_dir, "status")).strip() == "DONE"
    if job.get("until"):
        result = collect_partial(job_dir, job, wall, ok, clocks)
        ok = result["state"] == "done"
        write_status(job_dir, "done" if ok else "failed", stage=None if ok else result.get("failed_stage"),
                     **({} if ok else {"error": result.get("error")}))
        return result
    result = collect(job_dir, job, wall, ok, clocks, env)
    write_status(job_dir, "done" if ok else "failed", stage=None if ok else result.get("failed_stage"),
                 **({} if ok else {"error": result.get("error")}))
    return result


def prepare_ics55(job, job_dir, backend, env):
    """ICS55: check the data is the registered release (directory digest) with the standard-cell GDS and the layer map, then generate the
    ORFS platform (config.mk, tcl, KLayout tech / layer properties / GDS layer map) into <job>/platforms/<pdk>/ and the PDK env file.
    Returns what docker_command needs to mount. Raises PnrError with the user-facing reason (the option is then not offered)."""
    if backend != "local-container":
        raise PnrError("ICS55 needs the PDK data mounted into the ORFS container, which the %s backend cannot do; use local-container" % backend.replace("-remote", "").replace("-inplace", ""))
    why = pdk_problem(job["pdk"], env)
    if why:
        raise PnrError(why)
    root = ics55_root(env)
    import pdk_open
    old = os.environ.get(ENV_ICS55)
    os.environ[ENV_ICS55] = root
    try:
        d = pdklib.load(job["pdk"])
        miss = pdklib.gds_problem(d)
        if miss:
            raise PnrError("ICS55 cannot produce a GDS here: %s" % miss)
        pdklib.write_orfs_platform(d, os.path.join(job_dir, "platforms"))
        pdklib.write_env_file(d, os.path.join(job_dir, "pdk.env"))
    except pdklib.PdkError as e:
        raise PnrError("ICS55 platform generation failed: %s" % e)
    finally:
        if old is None:
            os.environ.pop(ENV_ICS55, None)
        else:
            os.environ[ENV_ICS55] = old
    return {"root": root, "pdk_dir": pdklib.HERE, "notice": d.get("notice"), "restriction": d.get("restriction"), "data_status": d.get("data_status")}


def _slurm_backend(env):
    """The `slurm` backend as run_job sees it: "slurm-inplace" (we are already in the ORFS image) or "slurm-remote" (generic job channel)."""
    mode = slurm_mode(env)
    if not mode:
        raise Unavailable(UNAVAILABLE)
    return "slurm-inplace" if mode == "inplace" else "slurm-remote"


def _inplace(backend):
    """The ORFS script runs in this very process tree (we are inside the ORFS image) instead of through `docker run`."""
    return backend in ("sidecar", "slurm-inplace")


SLURM_WORK = "/work/out"      # the writable directory of the generic job container (inputs: /work/in, read-only)


def _exec_remote(job, job_dir, env):
    """slurm-remote: one sbatch through the generic job channel. The job directory (job.json, in/, config.mk, constraints.sdc) goes up as
    the read-only input, the ORFS script copies it to the writable output directory and runs there; the whole output comes back into
    `job_dir`, where the shared collector reads it exactly as after a local run. Returns the exit code of the script."""
    sys.path.insert(0, os.path.join(COMMON, "slurm"))
    try:
        import accel_slurm as S
        import remote_job
    finally:
        sys.path.remove(os.path.join(COMMON, "slurm"))
    cpus = int(env.get("PNR_CPUS", CPUS))
    mem = env.get("PNR_MEMORY", MEMORY).upper()
    mem = mem if mem[-1:] in "KMGT" else mem + "G"
    t = S.target()
    when = env.get(ENV_EXEC_TIME) or SLURM_TIME
    if remote_job.time_seconds(when) > remote_job.time_seconds(t.limits["max_time"]):
        when = t.limits["max_time"]
    script = "\n".join(["set -u", "cp -R /work/in/. %s/" % SLURM_WORK, "export NUM_CORES=%d" % cpus, orfs_script(job, SLURM_WORK)])
    holder = tempfile.mkdtemp(prefix=".pnr-remote-", dir=os.path.dirname(job_dir))
    try:
        try:
            r = remote_job.run_job(job["orfs_image"], ["-c", script], backend=t.id, entrypoint=["bash"], env={"HOME": SLURM_WORK},
                                   cpus=cpus, mem=mem, time_limit=when, in_dir=job_dir, out_dir=os.path.join(holder, "r"), name="pnr")
        except S.RemoteError as e:
            raise PnrError("the P&R job could not run on the execution backend: %s" % e)
        with open(os.path.join(job_dir, "run.log"), "w") as f:
            f.write(r["stdout"] + r["stderr"])
        if r["prestart_failed"]:
            raise PnrError("the ORFS container did not start on the execution backend (%s)" % r["prestart_failed"])
        out = os.path.join(r["out_dir"], "out")
        if os.path.isdir(out):
            shutil.copytree(out, job_dir, dirs_exist_ok=True, symlinks=True)
        return 124 if r["timed_out"] else r["rc"]
    finally:
        shutil.rmtree(holder, ignore_errors=True)


def _exec(job, job_dir, backend, runtime, env):
    """Run the ORFS script. local-container: docker run. sidecar / slurm-inplace: we are already inside the image.
    slurm-remote: the generic job channel."""
    if backend == "slurm-remote":
        return _exec_remote(job, job_dir, env)
    inplace = _inplace(backend)
    if inplace:
        # we are already inside the ORFS image: run the script in place, on the job directory as the runner sees it
        argv = ["bash", "-c", orfs_script(job, job_dir)]
    else:
        ensure_image(runtime, job["orfs_image"])
        argv = docker_command(job, job_dir, runtime, env=env)
    log = open(os.path.join(job_dir, "run.log"), "w")
    penv = None
    if inplace:
        penv = dict(os.environ, HOME=job_dir)      # the service user has no writable home of its own
        penv.setdefault("NUM_CORES", str(len(os.sched_getaffinity(0))))
    proc = subprocess.Popen(argv, stdout=log, stderr=subprocess.STDOUT, env=penv, start_new_session=inplace)
    name = "pnr-" + job["id"]
    while True:
        try:
            return proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            now = _read(os.path.join(job_dir, "stage.now")).strip() or None
            write_status(job_dir, "running", stage=now)
            if os.path.exists(os.path.join(job_dir, "cancel")):
                if not inplace:
                    subprocess.run([runtime, "kill", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if inplace:
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)       # make and openroad are children of the script
                    except OSError:
                        pass
                else:
                    proc.terminate()
                proc.wait()
                return "cancelled"


def ensure_image(runtime, ref):
    """The image is pulled on first use (we never ship OpenROAD): inspect, else pull."""
    if subprocess.run([runtime, "image", "inspect", ref], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
        return
    r = subprocess.run([runtime, "pull", ref], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if r.returncode != 0:
        raise PnrError("cannot pull the ORFS image %s: %s" % (ref, r.stdout.strip()[-300:]))


def _read(p):
    try:
        return open(p, errors="replace").read()
    except OSError:
        return ""


def _dir_bytes(d):
    n = 0
    for dp, _, fs in os.walk(d):
        for f in fs:
            try:
                n += os.lstat(os.path.join(dp, f)).st_size
            except OSError:
                pass
    return n


REPORT_MAIN = "reports/6_finish.rpt"      # the ORFS finish report, declared as an output of the registry stage
KEEP = ("6_final.gds", "6_final.odb", "6_final.def", "6_final.v", "6_final.sdc", "6_final.spef")


def collect(job_dir, job, wall_s, ok, clocks, env=None):
    """Turn the ORFS output tree into the deliverables and pnr.json; trim the work tree. Returns the pnr.json dict."""
    env = os.environ if env is None else env
    top, pdk = job["top"], job["pdk"]
    base = os.path.join(job_dir, "work", "%s", pdk, top, "base")
    res = base % "results"
    work_peak = _dir_bytes(os.path.join(job_dir, "work"))
    summ = _summarize(job_dir, top, pdk)
    times = {}
    for ln in _read(os.path.join(job_dir, "stage_times.tsv")).splitlines():
        n, rc, s = ln.split("\t")
        times[n] = {"rc": int(rc), "wall_s": int(s)}
    failed = next((n for n in FLOW_STAGES if n in times and times[n]["rc"] != 0), None)
    if ok is False and failed is None:
        failed = next((n for n in FLOW_STAGES if n not in times), None)
    route, t_post, area = summ.get("route", {}), summ.get("timing_post_route", {}), summ.get("area", {})
    num = lambda v: v if isinstance(v, (int, float)) and not isinstance(v, bool) else None
    drc_series = route.get("drc_iterations") or []
    drc_final = num(route.get("drc_errors"))
    ant = route.get("antenna", {})
    result = {
        "schema": SCHEMA, "top": top, "pdk": pdk, "pdk_digest": job["pdk_digest"], "orfs_image": job["orfs_image"],
        "job_id": job["id"], "state": "done" if ok else "failed", "inputs": job["inputs"], "params": job["params"], "clock_ports": clocks,
        "stages": {n: dict(times[n]) for n in FLOW_STAGES if n in times}, "wall_s": round(wall_s, 1),
        "drc_iterations": drc_series, "drc_errors": drc_final,
        "setup_ws_ns": num(t_post.get("wns_ns")), "setup_tns_ns": num(t_post.get("tns_ns")), "hold_ws_ns": num(t_post.get("hold_ws_ns")),
        "period_ns": num(t_post.get("period_ns")), "fmax_mhz": num(t_post.get("fmax_mhz")),
        "area": {k: num(area.get(k)) for k in ("stdcell_um2", "core_um2", "die_um2", "utilization", "instance_count")},
        "power_w": num(summ.get("power_w")),
        "antenna_violating_nets": num(route.get("antenna_violating_nets")),
        # the verdict only reports: it never touches the sequencer's own constraints_met
        "verdict": {"timing_met": None if num(t_post.get("wns_ns")) is None else num(t_post.get("wns_ns")) >= 0 and num(t_post.get("tns_ns")) in (0, 0.0),
                    "drc_clean": None if drc_final is None else drc_final == 0,
                    "antenna_clean": None if num(ant.get("net_violations")) is None else ant.get("net_violations") == 0},
        "work_bytes_peak": work_peak,
    }
    m = job.get("_mounts")
    if m:
        result.update(pdk_notice=m["notice"], pdk_restriction=m["restriction"], pdk_data_status=m["data_status"])
    result["orfs_platform"] = _platform_record(job_dir, pdk)
    result["pdk_body"] = pdk_body_record(pdk, env)
    if not ok:
        result["failed_stage"] = failed
        result["error"] = "ORFS failed in %s (see %s)" % (failed, "make_%s.out" % failed if failed else "run.log")
    # deliverables
    gds = os.path.join(res, "6_final.gds")
    if ok and os.path.isfile(gds):
        result["gds_bytes"] = os.path.getsize(gds)
        result["gds_sha256"] = sha256_file(gds)
        for f in KEEP:
            if os.path.isfile(os.path.join(res, f)):
                shutil.copyfile(os.path.join(res, f), os.path.join(job_dir, f))
        lyp = os.path.join(job_dir, "layers.lyp")
        result["lyp"] = _choose_lyp(job_dir, pdk, lyp, result["pdk_body"])
        if os.path.isfile(lyp):
            shutil.copyfile(lyp, os.path.join(job_dir, "6_final.lyp"))     # the Layout view picks the .lyp next to the GDS by name
            shutil.copyfile(lyp, os.path.join(job_dir, top + ".lyp"))
            os.remove(lyp)
        rep = base % "reports"
        os.makedirs(os.path.join(job_dir, "reports"), exist_ok=True)
        if os.path.isdir(rep):
            for f in os.listdir(rep):
                if f.endswith((".rpt", ".txt", ".log")):
                    shutil.copyfile(os.path.join(rep, f), os.path.join(job_dir, "reports", f))
        lg = base % "logs"
        if os.path.isdir(lg):
            os.makedirs(os.path.join(job_dir, "logs"), exist_ok=True)
            for f in os.listdir(lg):
                if f.endswith(".log"):
                    shutil.copyfile(os.path.join(lg, f), os.path.join(job_dir, "logs", f))
        if not env.get("PNR_KEEP_WORK"):
            shutil.rmtree(os.path.join(job_dir, "work"), ignore_errors=True)
    result["sta"] = collect_sta(job_dir, job, ok)
    result["floorplan_digest"] = _collect_floorplan(job_dir, job)
    result["report"] = REPORT_MAIN if os.path.isfile(os.path.join(job_dir, REPORT_MAIN)) else None
    result["job_dir_bytes"] = _dir_bytes(job_dir)
    _write_json(os.path.join(job_dir, "pnr.json"), result)
    return result


# ---------------------------------------------------------------- floorplan: the only reader of the ORFS floorplan (floorplan/1)
FLOORPLAN_SCHEMA = "floorplan/1"
FLOORPLAN_FILE, FLOORPLAN_OVERLAY, FLOORPLAN_DIR = "floorplan.json", "floorplan.lyrdb", "floorplan"
FLOORPLAN_PARAMS = ("utilization", "aspect_ratio", "core_margin_um", "die_area", "core_area", "io_placement")
WORK_DIR = ".pnr_work"        # <run>/.pnr_work: the kept job directory of a floorplan-only run, continued by the next full run
_AREA_LINE = re.compile(r"Design area\s+([0-9.]+)\s+u?m\^2\s+([0-9.]+)%\s+utilization")


class FloorplanError(PnrError):
    pass


def _um(v, dbu):
    return round(int(v) / float(dbu), 4)


def parse_floorplan_dump(raw, orfs_text=""):
    """The FP_* lines of orfs/floorplan_dump.tcl (+ the ORFS floorplan log text) -> the floorplan facts (no digest, no provenance).
    Raises FloorplanError when the dump is incomplete: a partial floorplan.json would be worse than none."""
    dbu, die, core, rows, pins, insts, area = None, None, None, [], [], None, None
    for ln in raw.splitlines():
        t = ln.split()
        if not t or not t[0].startswith("FP_"):
            m = _AREA_LINE.search(ln)
            if m:
                area = (float(m.group(1)), float(m.group(2)))
            continue
        k, a = t[0], t[1:]
        if k == "FP_DBU":
            dbu = int(a[0])
        elif k == "FP_DIE":
            die = [int(x) for x in a]
        elif k == "FP_CORE":
            core = [int(x) for x in a]
        elif k == "FP_ROW":
            rows.append(a)
        elif k == "FP_PIN":
            pins.append(a)
        elif k == "FP_INSTS":
            insts = int(a[0])
    if not (dbu and die and core and rows and area and insts is not None):
        raise FloorplanError("the floorplan dump is incomplete (need DBU, die, core, rows, design area, instance count)")
    rect = lambda r: {"x0": _um(r[0], dbu), "y0": _um(r[1], dbu), "x1": _um(r[2], dbu), "y1": _um(r[3], dbu)}
    rws = [dict(name=r[0], site=r[1], orient=r[2], sites=int(r[3]), **rect(r[4:8])) for r in rows]
    prs = [dict(name=p_[0], direction=p_[1], status=p_[2], layer=p_[3], **rect(p_[4:8])) for p_ in pins]
    rws.sort(key=lambda r: (r["y0"], r["x0"], r["name"]))
    prs.sort(key=lambda r: (r["name"], r["layer"], r["x0"], r["y0"]))
    core_r = rect(core)
    core_um2 = round((core_r["x1"] - core_r["x0"]) * (core_r["y1"] - core_r["y0"]), 4)
    # what ORFS itself printed at the end of the floorplan step (cross-check only: the numbers above are not parsed from it)
    orfs = [(float(m.group(1)), float(m.group(2))) for m in _AREA_LINE.finditer(orfs_text or "")]
    check = {"source": "ORFS floorplan log", "design_area_um2": orfs[-1][0] if orfs else None,
             "utilization_pct": orfs[-1][1] if orfs else None}
    check["match"] = None if not orfs else (abs(orfs[-1][0] - area[0]) <= 0.01 * max(1.0, area[0]) and abs(orfs[-1][1] - area[1]) <= 0.1)
    return {"units": "um", "dbu_per_um": dbu, "die": rect(die), "core": core_r,
            "rows": {"count": len(rws), "site": rws[0]["site"], "height_um": round(rws[0]["y1"] - rws[0]["y0"], 4), "items": rws},
            "io_pins": prs,
            "area": {"design_um2": area[0], "core_um2": core_um2, "utilization_pct": area[1], "instance_count": insts},
            "orfs_check": check}


_DIGEST_KEYS = ("schema", "top", "pdk", "profile_digest", "orfs_image", "params", "units", "dbu_per_um", "die", "core", "rows", "io_pins", "area")


def floorplan_digest(doc):
    """sha256 of the normalized content of a floorplan document: the geometry and the settings that produced it, not the
    job id, wall-clock or the ORFS cross-check. Keys sorted, compact JSON, numbers as stored (already rounded to 1e-4 um)."""
    body = {k: doc.get(k) for k in _DIGEST_KEYS}
    return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()).hexdigest()


def build_floorplan(job, raw, orfs_text=""):
    facts = parse_floorplan_dump(raw, orfs_text)
    doc = {"schema": FLOORPLAN_SCHEMA, "top": job["top"], "pdk": job["pdk"], "profile_digest": job["pdk_digest"],
           "orfs_image": job["orfs_image"], "job_id": job["id"],
           "params": {k: job["params"][k] for k in FLOORPLAN_PARAMS if k in job["params"]}}
    doc.update(facts)
    doc["floorplan_digest"] = floorplan_digest(doc)
    return doc


def validate_floorplan(doc):
    """-> list of problems (empty = a valid floorplan/1 document whose digest matches its content). Pure."""
    if not isinstance(doc, dict) or doc.get("schema") != FLOORPLAN_SCHEMA:
        return ["schema must be %s" % FLOORPLAN_SCHEMA]
    bad = []
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
    for k in ("top", "pdk", "profile_digest", "orfs_image", "floorplan_digest"):
        if not (isinstance(doc.get(k), str) and doc[k]):
            bad.append("missing %s" % k)
    for k in ("die", "core"):
        r = doc.get(k)
        if not (isinstance(r, dict) and all(num(r.get(c)) for c in ("x0", "y0", "x1", "y1")) and r["x1"] > r["x0"] and r["y1"] > r["y0"]):
            bad.append("%s must be a rectangle {x0,y0,x1,y1} in um" % k)
    if not bad:
        d, c = doc["die"], doc["core"]
        if not (d["x0"] <= c["x0"] and d["y0"] <= c["y0"] and c["x1"] <= d["x1"] and c["y1"] <= d["y1"]):
            bad.append("core is not inside die")
    rw = doc.get("rows")
    if not (isinstance(rw, dict) and isinstance(rw.get("items"), list) and rw.get("count") == len(rw["items"]) and rw["items"]):
        bad.append("rows must be {count, site, height_um, items[]} with count == len(items)")
    if not isinstance(doc.get("io_pins"), list):
        bad.append("io_pins must be a list")
    else:
        for p_ in doc["io_pins"]:
            if not (isinstance(p_, dict) and isinstance(p_.get("name"), str) and isinstance(p_.get("layer"), str)
                    and all(num(p_.get(c)) for c in ("x0", "y0", "x1", "y1"))):
                bad.append("io_pins entries need name, layer and a box")
                break
    a = doc.get("area")
    if not (isinstance(a, dict) and all(num(a.get(k)) for k in ("design_um2", "core_um2", "utilization_pct", "instance_count"))):
        bad.append("area must carry design_um2, core_um2, utilization_pct, instance_count")
    if not bad and floorplan_digest(doc) != doc["floorplan_digest"]:
        bad.append("floorplan_digest does not match the content")
    return bad


def overlay_lyrdb(doc):
    """KLayout marker database (Tools > Marker Browser > open): die, core, rows and IO pins as boxes in um, on the pnr GDS of the same top."""
    from xml.sax.saxutils import escape
    cats = ("die", "core", "rows", "io_pins")
    box = lambda r: "box: (%g,%g;%g,%g)" % (r["x0"], r["y0"], r["x1"], r["y1"])
    items = [("die", "die", doc["die"]), ("core", "core", doc["core"])]
    items += [("rows", r["name"], r) for r in doc["rows"]["items"]]
    items += [("io_pins", "%s (%s, %s)" % (p_["name"], p_["direction"], p_["layer"]), p_) for p_ in doc["io_pins"]]
    out = ['<?xml version="1.0" encoding="utf-8"?>', "<report-database>",
           "<description>floorplan overlay (%s, %s)</description>" % (escape(doc["top"]), doc["floorplan_digest"][:12]),
           "<original-file/><generator>pnr.py floorplan</generator><top-cell>%s</top-cell><tags/>" % escape(doc["top"]), "<categories>"]
    out += ["<category><name>%s</name><description/><children/></category>" % c for c in cats]
    out += ["</categories>", "<cells><cell><name>%s</name><variant/><references/></cell></cells>" % escape(doc["top"]), "<items>"]
    for cat, label, r in items:
        out.append("<item><tags/><category>%s</category><cell>%s</cell><visited>false</visited><multiplicity>1</multiplicity>"
                   "<comment>%s</comment><image/><values><value>%s</value></values></item>" % (cat, escape(doc["top"]), escape(label), box(r)))
    out += ["</items>", "</report-database>", ""]
    return "\n".join(out)


def write_floorplan(run_dir, doc):
    """<run>/floorplan/floorplan.json + floorplan.lyrdb (both replaced atomically). Returns the directory."""
    d = os.path.join(run_dir, FLOORPLAN_DIR)
    os.makedirs(d, exist_ok=True)
    _write_json(os.path.join(d, FLOORPLAN_FILE), doc)
    tmp = os.path.join(d, FLOORPLAN_OVERLAY + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(overlay_lyrdb(doc))
    os.replace(tmp, os.path.join(d, FLOORPLAN_OVERLAY))
    return d


def read_floorplan(run_dir):
    """The floorplan of a run plus whether the recorded `pnr` conclusion still stands on it:
    {"floorplan": doc, "problems": [...], "pnr": {"state": "none"|"current"|"stale", "recorded": digest|None, "current": digest}}.
    Raises FloorplanError when the run has no floorplan."""
    path = os.path.join(run_dir, FLOORPLAN_DIR, FLOORPLAN_FILE)
    try:
        doc = json.load(open(path))
    except (OSError, ValueError):
        raise FloorplanError("this run has no floorplan yet: run `pnr.py --run <run> --until floorplan`")
    problems = validate_floorplan(doc)
    cur = doc.get("floorplan_digest") if not problems else floorplan_digest(doc) if isinstance(doc, dict) else None
    try:
        st = json.load(open(os.path.join(run_dir, STAGE, "stage.json")))
    except (OSError, ValueError):
        st = None
    rec = ((st or {}).get("metrics") or {}).get("floorplan_digest") if (st or {}).get("status") == "ok" else None
    state = "none" if rec is None else "current" if rec == cur else "stale"
    return {"floorplan": doc, "problems": problems, "pnr": {"state": state, "recorded": rec, "current": cur}}


def _collect_floorplan(job_dir, job):
    """floorplan.json (in job_dir) from the dump of this job, consuming the raw files; -> its digest, None when the dump is missing / unusable."""
    raw, orfs = (os.path.join(job_dir, n) for n in ("floorplan_raw.txt", "floorplan_orfs.txt"))
    try:
        if not os.path.isfile(raw):
            return None
        doc = build_floorplan(job, _read(raw), _read(orfs))
    except FloorplanError:
        return None          # the raw files stay: they are the evidence of what the dump printed
    _write_json(os.path.join(job_dir, FLOORPLAN_FILE), doc)
    for f in (raw, orfs):
        try:
            os.remove(f)
        except OSError:
            pass
    return doc["floorplan_digest"]


def collect_partial(job_dir, job, wall_s, ok, clocks):
    """Result of a job that stopped at job["until"]: no GDS / STA, the work tree stays (the next run continues from it).
    Writes pnr.json of the partial job (state done/failed, partial true) and floorplan.json next to it."""
    until = job["until"]
    times = {}
    for ln in _read(os.path.join(job_dir, "stage_times.tsv")).splitlines():
        n, rc, sec = ln.split("\t")
        times[n] = {"rc": int(rc), "wall_s": int(sec)}
    failed = next((n for n in FLOW_STAGES if n in times and times[n]["rc"] != 0), None)
    result = {"schema": SCHEMA, "top": job["top"], "pdk": job["pdk"], "pdk_digest": job["pdk_digest"], "orfs_image": job["orfs_image"],
              "job_id": job["id"], "state": "done" if ok else "failed", "partial": True, "until": until, "inputs": job["inputs"],
              "params": job["params"], "clock_ports": clocks, "stages": {n: dict(times[n]) for n in FLOW_STAGES if n in times},
              "wall_s": round(wall_s, 1)}
    if ok:
        result["floorplan_digest"] = _collect_floorplan(job_dir, job)
        if result["floorplan_digest"] is None:
            result.update(state="failed", failed_stage=until, error="the floorplan dump of %s is missing or incomplete (see run.log)" % job["top"])
    else:
        result.update(failed_stage=failed, error="ORFS failed in %s (see %s)" % (failed, "make_%s.out" % failed if failed else "run.log"))
    _write_json(os.path.join(job_dir, "pnr.json"), result)
    return result


STA_FILE, STA_REPORT = "sta.json", "reports/6_sta.rpt"


def collect_sta(job_dir, job, ok):
    """Write sta.json (+ the raw STA text as reports/6_sta.rpt) next to pnr.json. Returns the short reference stored in pnr.json."""
    p = job["params"]
    sta_params = {k: p[k] for k in STA.PARAMS}
    raw_p = os.path.join(job_dir, "sta_raw.txt")
    if not ok:
        doc = STAJ.unavailable(STAGE, job["pdk"], sta_params, "the P&R flow did not finish, so there is no final database to analyse")
    elif os.path.isfile(raw_p):
        tool = "OpenSTA in OpenROAD (ORFS image %s)" % job["orfs_image"]
        doc = STAJ.build(_read(raw_p), STAGE, job["pdk"], sta_params, report=STA_REPORT, tool=tool)
    else:
        reason = _read(os.path.join(job_dir, "sta_reason.txt")).strip() or "STA did not run"
        doc = STAJ.unavailable(STAGE, job["pdk"], sta_params, reason)
    if doc["status"] == "ok" and os.path.isfile(raw_p):
        os.makedirs(os.path.join(job_dir, "reports"), exist_ok=True)
        shutil.copyfile(raw_p, os.path.join(job_dir, STA_REPORT))
    else:
        doc["report"] = None
    _write_json(os.path.join(job_dir, STA_FILE), doc)
    for f in ("sta_raw.txt", "sta_reason.txt", "sta.log", "sta_dump.tcl", "sta_signoff.tcl"):
        try:
            os.remove(os.path.join(job_dir, f))
        except OSError:
            pass
    return {"file": STA_FILE, "status": doc["status"], "reason": doc["reason"], "corner": sta_params["corner"], "params": sta_params,
            "report": doc["report"]}


def _platform_record(job_dir, pdk):
    """Where the ORFS platform came from: platform name and directory in the pinned image, file count and the digest of the
    directory listing (relative path + size, sorted; computed inside the container by the ORFS script)."""
    oi = orfs_info(pdk)
    dig = _read(os.path.join(job_dir, "platform.digest")).strip()
    files = _read(os.path.join(job_dir, "platform.files")).strip()
    for f in ("platform.digest", "platform.files"):
        try:
            os.remove(os.path.join(job_dir, f))
        except OSError:
            pass
    return {"platform": oi["platform"], "dir_in_image": oi["platform_dir"], "files": int(files) if files.isdigit() else None,
            "tree_digest": dig or None, "tree_digest_algo": "sha256 of 'relpath<TAB>size' lines, sorted (find | LC_ALL=C sort)"}


def pdk_body_record(pdk, env=None):
    """The open PDK body this run is tied to: pdk_open.py id, the registered tree_digests and, when PDK_ROOT has the PDK, the
    digest computed there and which registered kind it matches. The body is only read here; it is never mounted into the container."""
    env = os.environ if env is None else env
    pid = orfs_info(pdk).get("pdk_open_id")
    rec = {"id": pid, "root": None, "tree_digest": None, "registered": [], "match": None}
    try:
        import pdk_open
        entry = pdk_open.get_entry(pid)
    except Exception as e:  # noqa: BLE001  (missing module / unregistered id: report, do not guess)
        rec["error"] = str(e)
        return rec
    rec["registered"] = [{"kind": d["kind"], "arch": d["arch"], "digest": d["digest"]} for d in entry["tree_digests"]]
    root = env.get(ENV_PDK_ROOT)
    path = os.path.join(root, pid) if root else None
    if pid == "ics55":
        path = ics55_root(env)
        root = os.path.dirname(path) if path else None
    if path and os.path.isdir(path):
        rec["root"] = path
        rec["tree_digest"] = pdk_open.tree_digest(path)
        rec["match"] = next((d["kind"] for d in entry["tree_digests"] if d["digest"] == rec["tree_digest"]), "none")
    return rec


def _choose_lyp(job_dir, pdk, platform_lyp, body):
    """Pick the layer-properties file. The PDK body's own file (<PDK_ROOT>/<id>/<pdk_rel>) wins when the body is present and its
    tree_digest is a registered one; otherwise the ORFS platform's file is kept. Copies the choice over `platform_lyp`."""
    spec = orfs_info(pdk)["lyp"]
    src = {"source": "orfs-platform", "path": spec["platform_file"]}
    if spec.get("pdk_rel") and body.get("root") and body.get("match") not in (None, "none"):
        cand = os.path.join(body["root"], spec["pdk_rel"])
        if os.path.isfile(cand):
            shutil.copyfile(cand, platform_lyp)
            src = {"source": "pdk-body", "path": spec["pdk_rel"], "pdk": body["id"], "pdk_tree_digest": body["tree_digest"]}
    if os.path.isfile(platform_lyp):
        src["sha256"] = sha256_file(platform_lyp)
    return src


def _summarize(job_dir, top, pdk):
    """Reuse orfs/summarize.py (same fields as the Pro flow): it writes summary.json into the job directory."""
    r = subprocess.run([sys.executable, os.path.join(HERE, "orfs", "summarize.py"), job_dir, "--top", top, "--pdk", pdk],
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        return json.load(open(os.path.join(job_dir, "summary.json")))
    except (OSError, ValueError):
        return {}


# ---------------------------------------------------------------- sidecar: the client side (CE puts jobs on the shared volume)
ENV_QUEUE_MAX = "PNR_QUEUE_MAX"      # queued + running jobs the volume accepts (default QUEUE_MAX)
ENV_WAIT = "PNR_WAIT_S"              # how long the stage waits for a sidecar job (default WAIT_S)
QUEUE_MAX, WAIT_S, POLL_S = 8, 7200, 2.0
TERMINAL = ("done", "failed", "cancelled")


def queue_depth(jobs_dir):
    """Number of jobs on the volume that are queued or running."""
    n = 0
    for name in os.listdir(jobs_dir):
        st = read_status(os.path.join(jobs_dir, name))
        if st and st.get("state") in ("queued", "running"):
            n += 1
    return n


def submit(jobs_dir, rtl_files, top, params, env=None):
    """Put a new job on the jobs volume: jobs/<id>/{job.json, in/, status.json}. Refuses when the queue is full.
    Returns the job directory."""
    env = os.environ if env is None else env
    limit = int(env.get(ENV_QUEUE_MAX) or QUEUE_MAX)
    depth = queue_depth(jobs_dir)
    if depth >= limit:
        raise PnrError("the P&R service queue is full (%d jobs waiting or running, limit %d): try again later" % (depth, limit))
    jid = uuid.uuid4().hex[:12]
    job_dir = os.path.join(jobs_dir, jid)
    try:
        make_job(job_dir, rtl_files, top, params, job_id=jid, shared=True)
    except BaseException:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise
    return job_dir


def wait_job(job_dir, env=None, now=time.time, sleep=time.sleep, on_status=None):
    """Poll status.json until the job is terminal. If the runner heartbeat goes stale (or the wait budget is spent) the job
    is cancelled and PnrError is raised. Returns the pnr.json dict."""
    env = os.environ if env is None else env
    jobs_dir = os.path.dirname(os.path.abspath(job_dir))
    budget = float(env.get(ENV_WAIT) or WAIT_S)
    t0, last = now(), None
    while True:
        st = read_status(job_dir) or {}
        if st.get("state") != last and on_status:
            on_status(st)
        last = st.get("state")
        if last in TERMINAL:
            break
        try:
            hb = now() - os.path.getmtime(os.path.join(jobs_dir, HEARTBEAT))
        except OSError:
            hb = None
        if hb is None or hb > 3 * HEARTBEAT_MAX_AGE_S:
            open(os.path.join(job_dir, "cancel"), "w").close()
            raise PnrError("the P&R service stopped answering (no runner heartbeat): the job was cancelled")
        if now() - t0 > budget:
            open(os.path.join(job_dir, "cancel"), "w").close()
            raise PnrError("the P&R job did not finish within %d s and was cancelled" % budget)
        sleep(POLL_S)
    if last == "cancelled":
        raise PnrError("the P&R job was cancelled")
    try:
        return json.load(open(os.path.join(job_dir, "pnr.json")))
    except (OSError, ValueError):
        raise PnrError("the P&R job ended %s without a result: %s" % (last, (st.get("error") or "no details")))


# ---------------------------------------------------------------- the registry stage
def find_rtl(run_dir):
    """The upstream rtl_source files of this run: ([abs paths of *.sv / *.v], top or None, producing stage)."""
    import runlog
    up = runlog.upstream_outputs(run_dir, exclude=STAGE)
    if "rtl_source" not in up:
        return None
    stage, files = up["rtl_source"]
    sv = [os.path.join(run_dir, stage, f) for f in files if f.endswith((".sv", ".v"))]
    top = None
    for f in files:
        if f.endswith("cfg.json"):
            try:
                top = json.load(open(os.path.join(run_dir, stage, f))).get("top")
            except (OSError, ValueError):
                pass
    return sv, top, stage


def _params_of(a):
    return {k: v for k, v in dict(pdk=a.pdk, utilization=a.utilization, aspect_ratio=a.aspect_ratio, core_margin_um=a.core_margin,
                                  io_placement=a.io_placement, clock_period_ns=a.clock_period, die_area=a.die_area,
                                  core_area=a.core_area, top=a.top, clock_uncertainty_ns=a.clock_uncertainty, corner=a.corner,
                                  report_paths=a.report_paths, io_delay_ns=a.io_delay, report_io_paths=a.report_io_paths or None,
                                  clock_ports=a.clock_ports.split(",") if a.clock_ports else None).items() if v is not None}


def _resumable(work, job_new):
    """The kept job directory of a floorplan-only run can be continued when it finished the floorplan and was made for the same
    RTL, PDK, image and parameters. -> the job dict of the kept directory (to continue) or None."""
    try:
        old = json.load(open(os.path.join(work, "job.json")))
        done = (read_status(work) or {}).get("state") == "done" and _read(os.path.join(work, "status")).strip() == "DONE"
    except (OSError, ValueError):
        return None
    same = all(old.get(k) == job_new.get(k) for k in ("top", "pdk", "pdk_digest", "orfs_image", "inputs", "params"))
    return old if done and same and old.get("until") == "floorplan" and os.path.isdir(os.path.join(work, "work")) else None


def chip_pdk(root):
    """The process picked for the digital chip in <root>/chips.json ("Choose Chips and PDK…"), as a pnr PDK name.

    -> (pdk, chip name, snapshot), or (None, None, None) when there is no chips.json or it has no digital chip.
    Raises PnrError when the choice cannot be honoured: the run never falls back to another process."""
    import chips
    try:
        with open(os.path.join(root, chips.CHIPS_FILE), encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        return None, None, None
    except OSError as e:
        raise PnrError("cannot read %s: %s" % (chips.CHIPS_FILE, e))
    r = chips.parse_chips(text)
    if r["errors"]:
        raise PnrError("%s has errors, so the process of the digital chip is unknown: %s" % (chips.CHIPS_FILE, "; ".join(r["errors"][:3])))
    snap = chips.build_snapshot(r["config"], r["errors"], r["warnings"])
    used = {c["name"]: snap["chips"][c["name"]]["pdk"] for c in r["config"]["chips"] if c["kind"] == "digital"}
    if not used:
        return None, None, None
    names = dict({p: p for p in PDKS}, **{orfs_info(p)["pdk_open_id"]: p for p in PDKS if orfs_info(p).get("pdk_open_id")})
    listed = ", ".join("%s=%s" % kv for kv in sorted(used.items()))
    bad = sorted(n for n, pdk in used.items() if pdk not in names)
    if bad:
        raise PnrError("pnr has no flow for the process of digital chip %s (%s); supported: %s" % (
            ", ".join(bad), listed, ", ".join(sorted(orfs_info(p).get("pdk_open_id") or p for p in PDKS))))
    if len({names[p] for p in used.values()}) > 1:
        raise PnrError("the digital chips use different processes (%s); give them the same process" % listed)
    chip = sorted(used)[0]
    return names[used[chip]], chip, snap


def stage_main(a, env=None):
    import runlog
    env = os.environ if env is None else env
    until = getattr(a, "until", None)
    try:
        backend = preflight(env)
    except Unavailable as e:
        print("pnr: %s" % e, file=sys.stderr)
        return 2
    chip = snap = None
    if not a.pdk:                                 # --pdk (command line) wins; otherwise the chip's process from chips.json
        import roots
        try:
            a.pdk, chip, snap = chip_pdk(roots.workspace() or roots.PLATFORM_ROOT)
        except (PnrError, roots.RootsError) as e:
            print("pnr: %s" % e, file=sys.stderr)
            return 1
    if a.pdk in ICS55_PDKS and backend in ("sidecar", "slurm"):
        print("pnr: ICS55 needs the PDK data mounted into the ORFS container; use a local container runtime (PNR_BACKEND=local-container)", file=sys.stderr)
        return 2
    if until and (backend == "sidecar" or (backend == "slurm" and slurm_mode(env) != "inplace")):
        print("pnr: --until needs the local-container backend (the %s backend does not keep the work tree between runs)" % backend, file=sys.stderr)
        return 2
    params = _params_of(a)
    name = FLOORPLAN_DIR if until else STAGE      # a floorplan-only run is its own stage: it must not overwrite the `pnr` conclusion
    run = runlog.Run.open(a.run, name=STAGE, target="digital/pnr")
    work = os.path.join(run.dir, WORK_DIR)
    try:
        with run.stage(name, params=dict(params, until=until) if until else params) as st:
            if chip:
                import process_check
                st.process_digest = process_check.stage_digest(snap, chip)
                st.process_basis = process_check.stage_basis(snap, chip)
                st.metrics.update(chip=chip)
                print("pnr: process %s of chip %s (chips.json)" % (a.pdk, chip))
            found = find_rtl(run.dir)
            if not found or not found[0]:
                raise PnrError("no RTL (core.sv) found among the upstream outputs")
            files, top, src = found
            top = params.get("top") or top
            if not top:
                raise PnrError("cannot tell the top module: the upstream cfg.json has no top; give --top")
            rest = {k: v for k, v in params.items() if k != "top"}
            if backend == "sidecar":
                job_dir = submit(env[ENV_JOBS], files, top, rest, env)
                print("pnr: backend sidecar, top %s, %d input file(s) from stage %s, job %s" % (top, len(files), src, os.path.basename(job_dir)))
                try:
                    res = wait_job(job_dir, env, on_status=lambda s: print("pnr: job %s%s" % (s.get("state"), " (%s)" % s["stage"] if s.get("stage") else "")))
                except BaseException:
                    open(os.path.join(job_dir, "cancel"), "w").close()   # we are giving up: tell the runner to stop
                    raise
            else:
                job_dir = work if until else os.path.join(st.dir, "job")
                shutil.rmtree(job_dir, ignore_errors=True)
                resumed = False
                if not until:
                    probe = make_job(job_dir, files, top, rest)
                    kept = _resumable(work, probe) if os.path.isdir(work) else None
                    if kept:
                        shutil.rmtree(job_dir, ignore_errors=True)      # the probe
                        job_dir, resumed = work, True
                        kept.pop("until", None)
                        kept["resume"] = True
                        _write_json(os.path.join(job_dir, "job.json"), kept)
                        write_status(job_dir, "queued")
                    else:
                        shutil.rmtree(work, ignore_errors=True)       # parameters / RTL changed: a stale floorplan is not continued
                else:
                    make_job(job_dir, files, top, rest, until=until)
                print("pnr: backend %s, top %s, %d input file(s) from stage %s%s%s" % (
                    backend, top, len(files), src, ", until %s" % until if until else "",
                    ", continuing the floorplan of the earlier --until run" if resumed else ""))
                res = run_job(job_dir, backend, env=env)
            fp = os.path.join(job_dir, FLOORPLAN_FILE)
            fpdoc = None
            if os.path.isfile(fp):
                fpdoc = json.load(open(fp))
                os.remove(fp)
                write_floorplan(run.dir, fpdoc)
            if until:
                for f in ("pnr.json", "job.json"):
                    if os.path.isfile(os.path.join(job_dir, f)):
                        shutil.copyfile(os.path.join(job_dir, f), os.path.join(st.dir, "partial_" + f))
                if fpdoc:
                    odb = os.path.join(job_dir, "work", "results", orfs_info(res["pdk"])["platform"], top, "base", "2_floorplan.odb")
                    if os.path.isfile(odb):
                        shutil.copyfile(odb, os.path.join(st.dir, "2_floorplan.odb"))
                st.scan()
                st.metrics.update(backend=backend, top=top, pdk=res["pdk"], until=until, wall_s=res["wall_s"], floorplan_digest=res.get("floorplan_digest"),
                                  **({"utilization_pct": fpdoc["area"]["utilization_pct"], "die": fpdoc["die"], "core": fpdoc["core"]} if fpdoc else {}))
                print("pnr: floorplan %s, digest %s, %.0f s" % (res["state"], (res.get("floorplan_digest") or "-")[:12], res["wall_s"]))
                if res["state"] != "done":
                    for f in ["run.log", "floorplan_raw.txt", "floorplan_orfs.txt"] + [x for x in os.listdir(job_dir) if x.startswith("make_") and x.endswith(".out")]:
                        if os.path.isfile(os.path.join(job_dir, f)):
                            shutil.copyfile(os.path.join(job_dir, f), os.path.join(st.dir, f))
                    shutil.rmtree(work, ignore_errors=True)
                    raise PnrError(res.get("error") or "ORFS failed")
                return 0
            for f in os.listdir(job_dir):
                p = os.path.join(job_dir, f)
                if os.path.isfile(p) and f not in ("job.json", "config.mk", "stage.now", "status", "pdk.env") and not f.endswith(".out"):
                    shutil.move(p, os.path.join(st.dir, f))
            for d in ("reports", "logs"):
                if os.path.isdir(os.path.join(job_dir, d)):
                    shutil.rmtree(os.path.join(st.dir, d), ignore_errors=True)
                    shutil.move(os.path.join(job_dir, d), os.path.join(st.dir, d))
            shutil.move(os.path.join(job_dir, "job.json"), os.path.join(st.dir, "job.json"))
            shutil.rmtree(job_dir, ignore_errors=True)
            shutil.rmtree(work, ignore_errors=True)
            st.scan()
            st.metrics.update(backend=backend, top=top, pdk=res["pdk"], drc_errors=res["drc_errors"], drc_iterations=res["drc_iterations"],
                              setup_ws_ns=res["setup_ws_ns"], gds_bytes=res.get("gds_bytes"), wall_s=res["wall_s"], verdict=res["verdict"],
                              floorplan_digest=res.get("floorplan_digest"))
            print("pnr: %s, DRC errors %s, setup WS %s ns, GDS %s bytes, %.0f s" % (
                res["state"], res["drc_errors"], res["setup_ws_ns"], res.get("gds_bytes"), res["wall_s"]))
            if res["state"] != "done":
                raise PnrError(res.get("error") or "ORFS failed")
    except runlog.StageRefused as e:
        raise e.exit()
    except PnrError as e:
        print("pnr: %s" % e, file=sys.stderr)
        return 1
    return 0


def floorplan_cli(argv):
    """pnr.py floorplan run --run R [pnr options]   = pnr.py --run R --until floorplan [pnr options]
       pnr.py floorplan read --run R               prints {"floorplan": floorplan/1 document, "problems": [], "pnr": {state, recorded, current}}
    These two are what the RPC methods pnr.floorplan.run / pnr.floorplan.read call (docs/pnr-floorplan-rpc.md)."""
    if argv[:1] == ["run"]:
        return main(argv[1:] + ["--until", "floorplan"])
    if argv[:1] == ["read"]:
        ap = argparse.ArgumentParser(prog="pnr.py floorplan read")
        ap.add_argument("--run", required=True)
        a = ap.parse_args(argv[1:])
        try:
            out = read_floorplan(a.run)
        except FloorplanError as e:
            print(json.dumps({"error": str(e)}))
            return 1
        print(json.dumps(out, ensure_ascii=False))
        return 0 if not out["problems"] else 1
    print("usage: pnr.py floorplan run --run <run> [options] | pnr.py floorplan read --run <run>", file=sys.stderr)
    return 2


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] == ["backend"]:
        b, detail = probe_backend()
        print("%s (%s)" % (b, detail))
        return 0 if b != "none" else 3
    if argv[:1] == ["job"]:
        if len(argv) != 2:
            print("usage: pnr.py job <job dir>", file=sys.stderr)
            return 2
        try:
            b = preflight()
            r = run_job(argv[1], b)
        except Unavailable as e:
            print("pnr: %s" % e, file=sys.stderr)
            return 2
        except PnrError as e:
            print("pnr: %s" % e, file=sys.stderr)
            return 1
        print(json.dumps({k: r.get(k) for k in ("state", "drc_errors", "setup_ws_ns", "gds_bytes")}))
        return 0 if r["state"] == "done" else 1
    if argv[:1] == ["floorplan"]:
        return floorplan_cli(argv[1:])
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--run", required=True, help="run directory: the stage is recorded as <run>/pnr")
    ap.add_argument("--until", choices=UNTIL_STAGES, help="stop after this ORFS stage and keep the work tree; a later run without --until "
                    "continues from it when the RTL and parameters are unchanged. Records <run>/floorplan/{floorplan.json,floorplan.lyrdb}")
    ap.add_argument("--pdk", choices=PDKS)
    ap.add_argument("--top")
    ap.add_argument("--utilization", type=float)
    ap.add_argument("--aspect-ratio", dest="aspect_ratio", type=float)
    ap.add_argument("--core-margin", dest="core_margin", type=float)
    ap.add_argument("--die-area", dest="die_area")
    ap.add_argument("--core-area", dest="core_area")
    ap.add_argument("--io-placement", dest="io_placement", choices=sorted(IO_PLACEMENT))
    ap.add_argument("--clock-period", dest="clock_period", type=float)
    ap.add_argument("--clock-uncertainty", dest="clock_uncertainty", type=float)
    ap.add_argument("--corner")
    ap.add_argument("--report-paths", dest="report_paths", type=int)
    ap.add_argument("--io-delay", dest="io_delay", type=float)
    ap.add_argument("--report-io-paths", dest="report_io_paths", action="store_true")
    ap.add_argument("--clock-ports", dest="clock_ports")
    return stage_main(ap.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
