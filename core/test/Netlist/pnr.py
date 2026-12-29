#!/usr/bin/env python3
"""Stage `pnr` (scripts/Netlist/pnr.py): job contract, runner command construction, backend preflight, result collection.

The job contract cases (check_run_and_collect) are one function run against every backend: `local-container` (pnr.run_job) and
`sidecar` (the service runner picks the job up from the jobs volume), `slurm` in place (inside the tool image) and `slurm` remote (generic job
channel, the remote side simulated by running the same ORFS stand-in); the end-to-end case likewise runs the real ORFS image once per
backend. Unit part (stdlib only, seconds, no container): registry entry, ORFS config / SDC text, `docker run` argv (locked down),
job.json validation and input-hash check, PNR_BACKEND probing and the `none` message, the stage refusing to start without a
backend, pnr.json built from a fake ORFS tree (runner injected).
End-to-end part (only when a container runtime answers and the pinned ORFS image is already local, PNR_E2E=0 skips):
the sequencer N=4 goes through the real `pnr` stage and must give a 6_final.gds with DRC iterations ending in 0.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NL = os.path.join(ROOT, "scripts", "Netlist")
sys.path.insert(0, NL)
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common", "slurm"))
import pnr as P  # noqa: E402
import pdk as pdklib  # noqa: E402
import pnr_runner as R  # noqa: E402
import flow_stages as FS  # noqa: E402
import sta_params as STA  # noqa: E402

FAILS = []
CALLER_PDK_ROOT = os.environ.pop("PDK_ROOT", None)    # unit checks are about "no PDK body"; only the e2e part hands it to the stage


def ok(cond, name, detail=""):
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- %s" % (detail,)))
    if not cond:
        FAILS.append(name)


def raises(exc, fn, *a, **k):
    try:
        fn(*a, **k)
    except exc as e:
        return str(e)
    except Exception as e:  # noqa: BLE001
        return None if not isinstance(e, exc) else str(e)
    return None


RTL = """module top_x #(parameter N = 4) (
    input  wire clk_ref, input clk_bk,
    input  wire [N-1:0] mask,
    input wire rst_n, output reg [N-1:0] en);
  always @(posedge clk_ref) en <= mask;
endmodule
"""


def new_job(d, params=None, rtl=RTL, top="top_x"):
    src = os.path.join(d, "src.sv")
    open(src, "w").write(rtl)
    jd = os.path.join(d, "job")
    return jd, P.make_job(jd, [src], top, params or {})


def sub(d, name):
    p = os.path.join(d, name)
    os.makedirs(p)
    return p


def check_registry():
    doc = FS.load_doc()
    s = next(x for x in doc["stages"] if x["id"] == "pnr")
    ok(FS.validate(doc) == [], "registry validates with pnr")
    ok(s["domain"] == "digital" and s["inputs"] == [{"kind": "rtl_source", "need": "required"}], "pnr is digital, input rtl_source (core.sv + cfg.json)")
    ok({"kind": "layout_gds", "file": "6_final.gds"} in s["outputs"], "outputs declare layout_gds 6_final.gds (same kind as pic_layout)")
    ok({"kind": "pnr_result", "file": "pnr.json"} in s["outputs"], "outputs declare pnr.json")
    prod = {x["id"] for x in doc["stages"] if any(o["kind"] == "rtl_source" for o in x["outputs"])}
    pro = "export" in {x["id"] for x in doc["stages"]}   # the community export keeps neither export nor place / synth: only the sequencer feeds pnr
    ok(prod == ({"export", "sequencer"} if pro else {"sequencer"}), "rtl_source comes from export (Pro) and sequencer (CE)", prod)
    ok(set(s["params_schema"]["params"]) == {"utilization", "aspect_ratio", "core_margin_um", "die_area", "core_area", "io_placement",
                                              "clock_period_ns", "clock_ports", "top", "clock_uncertainty_ns", "corner", "report_paths", "io_delay_ns",
                                              "report_io_paths"}, "params cover die/core, utilization, aspect, margin, IO, clock, STA")
    ok(s["after"] == (["export", "sequencer"] if pro else ["sequencer"]) and s["requires"] == [], "soft order after export / sequencer, no hard dependency")
    by = {x["id"]: x for x in doc["stages"]}
    if pro:
        ok(by["place"]["requires"] == ["synth"] and by["place"]["command"].endswith("--stages place"), "place untouched")
        ok(FS.stage_ids("digital", flow_py_only=True) == ["dse", "config", "export", "sim", "rtl", "synth", "place", "power", "report"],
           "flow.py's own stage list is unchanged (pnr has its own entry)")
    ok("pdk" not in s, "no registry pdk list: pnr resolves the digital chip's process itself (chip_pdk), other chips do not block it")


def check_chip_pdk():
    def run(*chips_):
        with tempfile.TemporaryDirectory() as d:
            json.dump({"schema": 2, "chips": [dict(name=n, kind=k, pdk=p, paths=["src"]) for n, k, p in chips_]}, open(os.path.join(d, "chips.json"), "w"))
            return P.chip_pdk(d)[:2]

    with tempfile.TemporaryDirectory() as d:
        ok(P.chip_pdk(d) == (None, None, None), "no chips.json: the default PDK stays")
    for chip_pdk, want in (("sky130A", "sky130hd"), ("gf180mcuD", "gf180mcuD"), ("ihp-sg13g2", "ihp-sg13g2"), ("ics55", "ics55-rvt")):
        ok(run(("eic", "digital", chip_pdk)) == (want, "eic"), "chips.json %s -> pnr %s" % (chip_pdk, want), run(("eic", "digital", chip_pdk)))
    ok(run(("afe", "analog", "sky130A"), ("eic", "digital", "gf180mcuD"), ("pic", "pic", "siepic-ebeam")) == ("gf180mcuD", "eic"), "only digital chips count")
    ok(run(("afe", "analog", "sky130A"), ("eic", "digital", "sky130A")) == ("sky130hd", "eic"), "analog and digital on the same process: no chip to specify")
    ok(run(("pic", "pic", "siepic-ebeam")) == (None, None), "no digital chip: the default PDK stays")
    why = raises(P.PnrError, run, ("eic", "digital", "gdsfactory-generic"))
    ok(why and "gdsfactory-generic" in why and "sky130A" in why, "unsupported process: refused with the reason", why)
    why = raises(P.PnrError, run, ("a", "digital", "sky130A"), ("b", "digital", "gf180mcuD"))
    ok(why and "different processes" in why, "digital chips on different processes: refused", why)
    why = raises(P.PnrError, run, ("eic", "digital", ""))
    ok(why and "chips.json has errors" in why, "broken chips.json: refused, no silent default", why)


def check_text():
    with tempfile.TemporaryDirectory() as d:
        jd, job = new_job(d)
        cfg = P.config_mk(job)
        ok("export DESIGN_NAME = top_x" in cfg and "export VERILOG_FILES = /work/in/src.sv" in cfg and "export PLATFORM = sky130hd" in cfg, "config.mk: top / files / platform")
        ok("CORE_UTILIZATION = 40" in cfg and "CORE_ASPECT_RATIO = 1" in cfg and "CORE_MARGIN = 2" in cfg and "DIE_AREA" not in cfg, "config.mk: utilization mode by default")
        ok("PLACE_PINS_ARGS" not in cfg, "config.mk: io_placement auto adds nothing")
        _, j2 = new_job(os.path.join(d), {"die_area": "0 0 100 100", "core_area": "5 5 95 95", "io_placement": "random"})
        c2 = P.config_mk(j2)
        ok("export DIE_AREA = 0 0 100 100" in c2 and "export CORE_AREA = 5 5 95 95" in c2 and "CORE_UTILIZATION" not in c2, "config.mk: explicit die / core replace utilization")
        ok("PLACE_PINS_ARGS = -random" in c2, "config.mk: io_placement random")
        ok(P.detect_clock_ports(RTL, "top_x") == ["clk_ref", "clk_bk"], "clock ports detected from the top module header (clk*, not rst / data)")
        ok(P.detect_clock_ports("module a(input clock, input [3:0] d, output q); endmodule", "a") == ["clock"], "clock port 'clock' detected")
        sdc = P.constraints_sdc(job, ["clk_ref", "clk_bk"])
        ok(sdc.count("create_clock") == 2 and "-period 10" in sdc and "set_clock_groups -asynchronous -group clk_ref -group clk_bk" in sdc, "SDC: one clock per port, asynchronous groups")
        ok(P.constraints_sdc(job, ["c"]).count("set_clock_groups") == 0, "SDC: single clock has no groups")
        ok(raises(P.JobRejected, P.constraints_sdc, job, []) is not None, "SDC: no clock port is refused")
        scr = P.orfs_script(job)
        ok(all(t in scr for t in P.FLOW_STAGES) and "6_final.gds" in scr and "sky130hd.lyp" in scr, "ORFS script: all targets, GDS check, layer file")
        real = os.path.join(ROOT, "analog", "afe", "drv", "seq", "stagger_seq.v")
        if not os.path.isfile(real):
            real = os.path.join(ROOT, "examples", "sequencer", "stagger_seq.v")
        ok(P.detect_clock_ports(open(real).read(), "stagger_seq") == ["clk_ref", "clk_bk"], "clock ports of the real sequencer RTL")


def check_sta_parasitics():
    for pdk in P.PDKS:
        with tempfile.TemporaryDirectory() as d:
            _, job = new_job(d, {"pdk": pdk})
            sh = "\n".join(P.sta_step(job, "/work", "/work/res"))
            tcl = sh.split("<<'STA_TCL_EOF'\n", 1)[1].split("\nSTA_TCL_EOF")[0]
            plat = P.orfs_info(pdk)["platform"]
            ok("read_spef /work/res/6_final.spef" in tcl and "} else {" in tcl and "estimate_parasitics -global_routing" in tcl
               and "platforms/%s/setRC.tcl" % plat in tcl and tcl.index("read_spef") < tcl.index("estimate_parasitics"),
               "%s: STA reads the SPEF, and estimates the wires from the platform RC when the flow wrote none" % pdk, tcl)


def check_pdks():
    """The three PDKs of the stage: descriptions, config.mk, the ORFS script, the collected records (fake ORFS, no container)."""
    ok(P.PDKS == ("sky130hd", "gf180mcuD", "ihp-sg13g2", "ics55-rvt"), "stage PDKs: sky130hd, gf180mcuD, ihp-sg13g2, ics55-rvt", P.PDKS)
    want = {"sky130hd": ("sky130hd", "sky130A", {}), "gf180mcuD": ("gf180", "gf180mcuD", {"TRACK_OPTION": "9t", "METAL_OPTION": "5LM_1TM"}),
            "ihp-sg13g2": ("ihp-sg13g2", "ihp-sg13g2", {})}
    for pdk, (plat, pid, mv) in want.items():
        oi = P.orfs_info(pdk)
        ok((oi["platform"], oi["pdk_open_id"], oi["make_vars"]) == (plat, pid, mv), "%s: ORFS platform / pdk_open id / make vars" % pdk, oi)
        with tempfile.TemporaryDirectory() as d:
            jd, job = new_job(d, {"pdk": pdk})
            ok(P.validate_job(job) == [] and job["pdk"] == pdk and job["pdk_digest"] == P.sha256_file(os.path.join(NL, "pdk", pdk + ".json")), "%s: job validates, digest of its JSON" % pdk)
            cfg = P.config_mk(job)
            ok(("export CORE_MARGIN = %g\n" % (17.5 if pdk == "ihp-sg13g2" else 2)) in cfg, "%s: core margin default (ihp-sg13g2 needs the platform's 17.5 for its PDN rings)" % pdk)
            ok(("export PLATFORM = %s\n" % plat) in cfg and all(("export %s = %s\n" % kv) in cfg for kv in mv.items()), "%s: config.mk platform and make vars" % pdk, cfg)
            scr = P.orfs_script(job)
            ok(("/work/work/results/%s/top_x/base/6_final.gds" % plat) in scr and oi["lyp"]["platform_file"] in scr, "%s: script reads results of the platform and copies its .lyp" % pdk)
            ok(("ln -sfn %s" % plat in scr) == (plat != pdk), "%s: results link only when platform name differs from PDK name" % pdk)
            ok("platform.digest" in scr, "%s: script records the platform directory digest" % pdk)
            res = P.run_job(jd, "local-container", runner=fake_orfs)
            ok(res["state"] == "done" and res["pdk"] == pdk and res["pdk_body"]["id"] == pid, "%s: pnr.json names the PDK and the pdk_open id" % pdk, res.get("pdk_body"))
            reg = {r["kind"] for r in res["pdk_body"]["registered"]}
            ok(reg >= {"fetch", "build"} and res["pdk_body"]["tree_digest"] is None and res["orfs_platform"]["platform"] == plat, "%s: registered tree digests recorded, no PDK_ROOT -> none computed" % pdk)
            ok(res["lyp"]["source"] == "orfs-platform", "%s: without the PDK body the .lyp is the platform's" % pdk, res["lyp"])
    with tempfile.TemporaryDirectory() as d:        # a PDK body that is not a registered tree: digest computed, no match, platform .lyp kept
        os.makedirs(os.path.join(d, "gf180mcuD", "libs.tech", "klayout", "tech"))
        open(os.path.join(d, "gf180mcuD", "libs.tech", "klayout", "tech", "gf180mcu.lyp"), "w").write("<layer-properties>body</layer-properties>")
        jd, job = new_job(sub(d, "j"), {"pdk": "gf180mcuD"})
        res = P.run_job(jd, "local-container", runner=fake_orfs, env=dict(os.environ, PDK_ROOT=d))
        pb = res["pdk_body"]
        ok(pb["root"] == os.path.join(d, "gf180mcuD") and re.fullmatch(r"[0-9a-f]{64}", pb["tree_digest"] or "") and pb["match"] == "none", "unregistered PDK tree: digest computed, match none", pb)
        ok(res["lyp"]["source"] == "orfs-platform", "unregistered PDK tree: its .lyp is not used")
        # a registered tree: pretend the registry knows this digest
        import pdk_open
        reg = pdk_open.REGISTRY[[e["id"] for e in pdk_open.REGISTRY].index("gf180mcuD")]
        saved = list(reg["tree_digests"])
        reg["tree_digests"].append({"kind": "fetch", "arch": "any", "digest": pb["tree_digest"]})
        try:
            jd, job = new_job(sub(d, "k"), {"pdk": "gf180mcuD"})
            res = P.run_job(jd, "local-container", runner=fake_orfs, env=dict(os.environ, PDK_ROOT=d))
        finally:
            reg["tree_digests"][:] = saved
        ok(res["pdk_body"]["match"] == "fetch" and res["lyp"]["source"] == "pdk-body" and open(os.path.join(jd, "6_final.lyp")).read().endswith("body</layer-properties>"),
           "registered PDK tree: the PDK body's .lyp is used and its digest recorded", res["lyp"])
    ok(raises(P.JobRejected, P.make_job, "/nonexistent-x", [], "t", {"pdk": "ics55-lvt"}) is not None, "ics55-lvt is not offered (only the end-to-end-checked RVT)")


def check_ics55():
    """ics55-rvt: the platform is generated into the job directory from the registered ics55 data; the data must verify
    against the registry (a fixture tree whose digest the registry is told about, as for gf180mcuD above); no data -> failed with the reason."""
    import pdk_open
    import ics55_layout
    with tempfile.TemporaryDirectory() as d:
        ent = pdk_open.REGISTRY[[e["id"] for e in pdk_open.REGISTRY].index("ics55")]
        root = os.path.join(d, "ics55")
        dd = pdklib.load("ics55-rvt")
        env0 = dict(os.environ, ACCEL_ICS55_PDK=root)
        for k in ("PDK_ROOT",):
            env0.pop(k, None)
        jd, job = new_job(sub(d, "nodata"), {"pdk": "ics55-rvt"})
        called = []
        err = raises(P.PnrError, P.run_job, jd, "local-container", env=env0, runner=lambda *a: called.append(1) or 0)
        pj = json.load(open(os.path.join(jd, "pnr.json")))
        ok(err is not None and not called and "not installed" in str(err) and pj["state"] == "failed" and pj["pdk_available"] is False and pj["error"] == str(err)
           and P.read_status(jd)["state"] == "failed", "no ics55 data: failed with the reason in status.json and pnr.json, ORFS never started", err)
        ok(raises(P.PnrError, P.run_job, jd, "sidecar", env=env0, runner=lambda *a: 0) is not None, "ics55 on the sidecar backend is refused (the data cannot be mounted there)")
        # fixture data tree: layer map, standard-cell GDS, tech LEF; the registry is told its digest
        lm = "".join("%s\t%s\t%d\t%d\n" % r for r in [("CT", "drawing", 10, 1), ("MET1", "drawing", 11, 1), ("VIA1", "drawing", 12, 1), ("MET2", "drawing", 13, 1), ("MET3", "drawing", 14, 1),
                                                             ("VIA2", "drawing", 15, 1), ("VIA3", "drawing", 16, 1), ("MET4", "drawing", 17, 1), ("VIA4", "drawing", 18, 1), ("MET5", "drawing", 19, 1),
                                                             ("T4V2", "drawing", 20, 1), ("T4M2", "drawing", 21, 1), ("RV", "drawing", 22, 1), ("RDL", "drawing", 23, 1)])
        caller_ics55 = os.environ.get("ACCEL_ICS55_PDK")        # the caller's data tree (used by the end-to-end part): restored below
        os.environ["ACCEL_ICS55_PDK"] = root
        dd = pdklib.load("ics55-rvt")
        for path, text in ((os.path.join(root, dd["orfs"]["gds"]["layermap_rel"]), lm), (dd["gds_file"], "GDS"), (dd["tech_lef"], "LAYER MET1\n  TYPE ROUTING ;\nEND MET1\n"),
                           (dd["sc_lef"], "x"), (dd["liberty_server"], 'library (x) {\n  cell ("BUFX2H7R") {\n  }\n}\n')):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "w").write(text)
        dig = pdk_open.tree_digest(root)
        saved = list(ent["tree_digests"])
        ent["tree_digests"].append({"kind": "fetch", "arch": "any", "digest": dig})
        try:
            ok(P.pdk_problem("ics55-rvt", env0) is None, "pdk_problem: the registered data tree passes")
            jd, job = new_job(sub(d, "ok"), {"pdk": "ics55-rvt"})
            seen = {}

            def fake(job, jd, backend, runtime, env):
                seen["argv"] = P.docker_command(job, jd, "docker", env=env)
                seen["files"] = sorted(os.listdir(os.path.join(jd, "platforms", "ics55-rvt")))
                seen["cfg"] = open(os.path.join(jd, "config.mk")).read()
                return fake_orfs(job, jd, backend, runtime, env)
            res = P.run_job(jd, "local-container", env=env0, runner=fake)
            ok(res["state"] == "done" and res["pdk"] == "ics55-rvt" and res["pdk_body"]["id"] == "ics55" and res["pdk_body"]["match"] == "fetch" and res["pdk_body"]["tree_digest"] == dig,
               "pnr.json: the ics55 data tree digest is recorded and matches the registry", res.get("pdk_body"))
            ok(res["pdk_notice"].startswith("For education, research and test tapeouts only") and "沙箱数据" in res["pdk_data_status"], "pnr.json carries the upstream notice and the data status")
            ok("export PLATFORM = ics55-rvt\n" in seen["cfg"] and {"config.mk", "ics55.lyt", "ics55.lyp", "ics55_edi2gds.layermap"} <= set(seen["files"]), "config.mk names the generated platform; platforms/ics55-rvt has the generated tech / layer files", seen["files"])
            a = seen["argv"]
            ok(("%s:%s:ro" % (root, root)) in a and "%s:/pdk:ro" % os.path.join(NL, "pdk") in a and "PLATFORM_HOME=/work/platforms" in a and "--env-file" in a and a.index("--network") < a.index("none"),
               "docker argv: PDK data and pdk/ read-only, PLATFORM_HOME, env file, still no network", a)
            ok(res["lyp"]["source"] == "orfs-platform" and res["lyp"]["path"] == "/work/platforms/ics55-rvt/ics55.lyp", "the .lyp is the generated one", res["lyp"])
            # data tree changed after registration: refused
            open(os.path.join(root, "extra.txt"), "w").write("x")
            ok("different from the registered release" in (P.pdk_problem("ics55-rvt", env0) or ""), "pdk_problem: a modified data tree is refused")
        finally:
            ent["tree_digests"][:] = saved
            os.environ.pop("ACCEL_ICS55_PDK", None)
            if caller_ics55 is not None:
                os.environ["ACCEL_ICS55_PDK"] = caller_ics55



def check_command():
    with tempfile.TemporaryDirectory() as d:
        jd, job = new_job(d)
        env = {"PNR_UID": "1234", "PNR_GID": "4321", "PNR_CPUS": "2", "PNR_MEMORY": "3g"}
        argv = P.docker_command(job, jd, "docker", env=env)
        s = " ".join(argv)
        ok(argv[:3] == ["docker", "run", "--rm"], "docker run --rm")
        ok("--cap-drop ALL" in s and "--security-opt no-new-privileges" in s and "--network none" in s, "locked down: cap-drop ALL, no-new-privileges, no network")
        ok("-u 1234:4321" in s and "--cpus 2" in s and "--memory 3g" in s and "--pids-limit" in s, "non-root user, CPU / memory / pids limits")
        ok(argv.count("-v") == 1 and ("%s:/work" % os.path.abspath(jd)) in argv, "only the job directory is mounted (read-write)")
        ok(job["orfs_image"] in argv and "@sha256:" in job["orfs_image"], "image is the pinned digest")
        ok("--privileged" not in s and "docker.sock" not in s and "--net=host" not in s, "no privileged / socket / host network")
        ok(P.orfs_image() == job["orfs_image"], "image comes from orfs-image.sh (single definition)")
        ok(job["pdk_digest"] == P.sha256_file(os.path.join(NL, "pdk", "sky130hd.json")), "pdk_digest = sha256 of pdk/sky130hd.json")


def check_contract():
    with tempfile.TemporaryDirectory() as d:
        jd, job = new_job(d)
        ok(P.validate_job(job) == [], "fresh job validates")
        ok(job["inputs"][0]["sha256"] == P.sha256_file(os.path.join(jd, "in", "src.sv")), "job.json records the input SHA-256")
        ok(P.read_status(jd)["state"] == "queued", "status.json starts queued")
        P.verify_inputs(jd, job)
        ok(True, "verify_inputs accepts the untouched input")
        open(os.path.join(jd, "in", "src.sv"), "a").write("// tampered\n")
        ok(raises(P.JobRejected, P.verify_inputs, jd, job) is not None, "tampered input is rejected before ORFS runs")
        bad = [("schema", dict(job, schema=2)), ("image tag", dict(job, orfs_image="openroad/orfs:latest")),
               ("pdk", dict(job, pdk="nope")), ("pdk digest", dict(job, pdk_digest="0" * 64)), ("top", dict(job, top="a b")),
               ("path escape", dict(job, inputs=[{"path": "in/../../x", "sha256": "0" * 64}])),
               ("absolute path", dict(job, inputs=[{"path": "/etc/passwd", "sha256": "0" * 64}])),
               ("no inputs", dict(job, inputs=[])), ("bad id", dict(job, id="../x")),
               ("bad params", dict(job, params=dict(job["params"], utilization=500)))]
        for name, j in bad:
            ok(P.validate_job(j) != [], "validate_job rejects: %s" % name)
        ok(raises(P.JobRejected, P.normalize_params, {"die_area": "0 0 10 10"}) is not None, "die_area without core_area is refused")
        ok(raises(P.JobRejected, P.normalize_params, {"die_area": "0 0 10 10", "core_area": "1 1 9 9", "utilization": 30}) is not None, "die / core with utilization is refused")
        ok(raises(P.JobRejected, P.normalize_params, {"die_area": "0 0 10 x", "core_area": "1 1 9 9"}) is not None, "malformed area is refused")
        ok(raises(P.JobRejected, P.normalize_params, {"bogus": 1}) is not None, "unknown parameter is refused")
        ok(raises(P.JobRejected, P.normalize_params, {"io_placement": "evil"}) is not None, "unknown io_placement is refused")
        ok(raises(P.JobRejected, P.normalize_params, {"top": "x; rm -rf /"}) is not None, "top must be an identifier")
        # run_job refuses a tampered job without starting anything
        called = []
        err = raises(P.JobRejected, P.run_job, jd, "local-container", runner=lambda *a: called.append(a) or 0)
        ok(err is not None and not called and P.read_status(jd)["state"] == "failed", "run_job: hash mismatch -> failed status, runner never called", err)


def fake_orfs(job, jd, backend, runtime, env):
    """Pretend to be ORFS: write the tree summarize.py reads, plus the script's own outputs."""
    top, pdk = job["top"], job["pdk"]
    base = os.path.join(jd, "work", "%s", pdk, top, "base")
    for k in ("results", "logs", "reports"):
        os.makedirs(base % k, exist_ok=True)
    open(os.path.join(base % "results", "6_final.gds"), "wb").write(b"GDSII" * 100)
    open(os.path.join(base % "results", "6_final.v"), "w").write("module x; endmodule\n")
    open(os.path.join(base % "results", "1_synth.odb"), "wb").write(b"x" * 5000)       # intermediate, must be trimmed
    open(os.path.join(base % "reports", "6_finish.rpt"), "w").write("report\n")
    json.dump({"detailedroute__route__drc_errors": 0, "detailedroute__route__drc_errors__iter:0": 12, "detailedroute__route__drc_errors__iter:1": 0,
               "detailedroute__antenna__violating__nets": 0}, open(os.path.join(base % "logs", "5_2_route.json"), "w"))
    json.dump({"finish__timing__setup__ws": 1.25, "finish__timing__setup__tns": 0, "finish__timing__hold__ws": 0.2,
               "finish__design__instance__area__stdcell": 100.0, "finish__design__instance__count": 10, "finish__power__total": 1e-3},
              open(os.path.join(base % "logs", "6_report.json"), "w"))
    open(os.path.join(jd, "stage_times.tsv"), "w").write("".join("%s\t0\t1\n" % s for s in P.FLOW_STAGES))
    open(os.path.join(jd, "layers.lyp"), "w").write("<layer-properties/>")
    open(os.path.join(jd, "status"), "w").write("DONE\n")
    return 0


class FakeTarget:
    id = "t1"
    limits = {"cpus": 64, "mem": "128G", "max_time": "1-00:00:00"}


def fake_remote(runner, seen):
    """Stand-in for remote_job.run_job: what the generic job container does (the input read-only, the script working in the output
    directory), with the ORFS script replaced by the injected runner. `seen` records the request."""
    def run_job(image, argv, *, backend=None, entrypoint=(), env=None, cpus, mem, time_limit, in_dir=None, out_dir=None, keep=False, name="job", wait=None, pdks=()):
        seen.append(dict(image=image, argv=argv, entrypoint=entrypoint, env=env, cpus=cpus, mem=mem, time_limit=time_limit, backend=backend))
        out = os.path.join(out_dir, "out")
        shutil.copytree(in_dir, out)
        job = json.load(open(os.path.join(out, "job.json")))
        rc = runner(job, out, "slurm-remote", None, {})
        os.makedirs(out_dir, exist_ok=True)
        return {"job": "pnr-x", "rc": rc, "timed_out": False, "prestart_failed": None, "out_dir": out_dir, "stdout": "remote stdout\n", "stderr": "", "job_json": {}}
    return run_job


def drive(backend, jd, runner):
    """One job through one backend with an injected ORFS stand-in. -> (pnr.json dict or None, error text or None).
    local-container: pnr.run_job directly. sidecar: the service runner serves the job directory (the CE side only wrote job.json).
    slurm: run_job in place (the tool image) or through the generic job channel (the remote side is `fake_remote`)."""
    if backend == "slurm":          # inside the tool image: the script runs in place
        try:
            return P.run_job(jd, "slurm", env=dict(os.environ, ACCEL_STAGE_LOCAL="epda-tool-orfs"), runner=runner), None
        except P.PnrError as e:
            return None, str(e)
    if backend == "slurm-remote":   # a remote target: the generic job channel (its far side is `fake_remote`)
        import accel_slurm
        import remote_job
        old = (remote_job.run_job, accel_slurm.target, P.slurm_mode)
        remote_job.run_job, accel_slurm.target, P.slurm_mode = fake_remote(runner, DRIVE_SEEN), (lambda *a, **k: FakeTarget()), (lambda e=None: "remote:t1")
        try:
            return P.run_job(jd, "slurm", env=dict(os.environ)), None
        except P.PnrError as e:
            return None, str(e)
        finally:
            remote_job.run_job, accel_slurm.target, P.slurm_mode = old
    if backend == "local-container":
        try:
            return P.run_job(jd, "local-container", runner=runner), None
        except P.PnrError as e:
            return None, str(e)
    R.serve_one(jd, {"PATH": os.environ.get("PATH", "")}, executor=runner)
    try:
        return json.load(open(os.path.join(jd, "pnr.json"))), None
    except (OSError, ValueError):
        return None, (P.read_status(jd) or {}).get("error") or (P.read_status(jd) or {}).get("state")


DRIVE_SEEN = []


def check_run_and_collect(backend):
    with tempfile.TemporaryDirectory() as d:
        jd, job = new_job(d)
        res, _ = drive(backend, jd, fake_orfs)
        ok(res is not None and res["state"] == "done" and P.read_status(jd)["state"] == "done", "run_job: done, status.json done")
        ok(res["drc_iterations"] == [12, 0] and res["drc_errors"] == 0, "pnr.json: drc_iterations series ends in 0", res["drc_iterations"])
        ok(res["setup_ws_ns"] == 1.25 and res["verdict"]["timing_met"] is True and res["verdict"]["drc_clean"] is True, "pnr.json: setup_ws_ns and verdict")
        ok(res["orfs_image"] == job["orfs_image"] and res["pdk_digest"] == job["pdk_digest"] and res["inputs"] == job["inputs"], "pnr.json carries the pinned image, PDK digest and input hashes")
        ok(res["clock_ports"] == ["clk_ref", "clk_bk"] and res["gds_bytes"] == 500, "pnr.json: clock ports, GDS size")
        for f in ("6_final.gds", "6_final.v", "6_final.lyp", "top_x.lyp", "pnr.json", "reports/6_finish.rpt"):
            ok(os.path.isfile(os.path.join(jd, f)), "deliverable %s" % f)
        ok(not os.path.exists(os.path.join(jd, "work")) and res["work_bytes_peak"] > res["job_dir_bytes"] - 10000, "work tree trimmed, peak recorded")
        ok(json.load(open(os.path.join(jd, "pnr.json")))["gds_sha256"] == P.sha256_file(os.path.join(jd, "6_final.gds")), "pnr.json gds_sha256 matches the file")
        cfg = open(os.path.join(jd, "config.mk")).read()
        want = {"local-container": "/work/in/src.sv", "slurm-remote": "/work/out/in/src.sv"}.get(backend) or os.path.join(os.path.abspath(jd), "in", "src.sv")
        ok("export VERILOG_FILES = %s" % want in cfg, "config.mk points at the job directory as the backend sees it", cfg.splitlines()[2])
        # a failed ORFS run is reported as failed with the stage
        jd2, _ = new_job(sub(d, "second"))

        def failing(job, jd, *a):
            open(os.path.join(jd, "stage_times.tsv"), "w").write("synth\t0\t1\nfloorplan\t1\t2\n")
            open(os.path.join(jd, "status"), "w").write("FAILED:floorplan\n")
            return 1
        r2, _ = drive(backend, jd2, failing)
        ok(r2 is not None and r2["state"] == "failed" and r2["failed_stage"] == "floorplan" and P.read_status(jd2)["state"] == "failed", "failed ORFS run -> failed, failing stage named", r2 and r2.get("failed_stage"))
        ok(not os.path.exists(os.path.join(jd2, "6_final.gds")), "no GDS deliverable after a failure")
        # a cancel file before start
        jd3, _ = new_job(sub(d, "third"))
        open(os.path.join(jd3, "cancel"), "w").close()
        called = []
        r3, err = drive(backend, jd3, lambda *a: called.append(1) or 0)
        ok(r3 is None and not called and P.read_status(jd3)["state"] == "cancelled", "cancel file before start -> cancelled, ORFS not started", err)
        # a tampered input never reaches ORFS
        jd4, _ = new_job(sub(d, "fourth"))
        open(os.path.join(jd4, "in", "src.sv"), "a").write("// tampered\n")
        called = []
        r4, err = drive(backend, jd4, lambda *a: called.append(1) or 0)
        ok(r4 is None and not called and P.read_status(jd4)["state"] == "failed", "tampered input -> failed, ORFS not started", err)
        # a job that names another image is refused by a service that knows its own image
        if backend == "sidecar":
            jd5, _ = new_job(sub(d, "fifth"))
            R.serve_one(jd5, {"PNR_RUNNER_IMAGE": "openroad/orfs@sha256:" + "1" * 64}, executor=lambda *a: called.append(1) or 0)
            st = P.read_status(jd5)
            ok(st["state"] == "failed" and "image" in st["error"] and not called, "sidecar: job for another ORFS image is refused", st)


def remote_only(fn, *a):
    """The remote variant needs the execution-backend client (scripts/common/slurm/{remote_job,accel_slurm}.py, exec_backend.py): a tree without it
    (the CE export) has no remote mode at all; slurm_mode() then says "not available" and the in-place variant is the whole `slurm` backend there."""
    try:
        import accel_slurm  # noqa: F401
        import remote_job   # noqa: F401
    except ImportError:
        print("  [skip] no execution-backend client in this tree (CE): the remote mode of `slurm` does not exist here")
        ok(P.slurm_mode({"PATH": ""}) is None, "without the client, slurm_mode is None (CE keeps `none` and the container-runtime hint)")
        return
    return fn(*a)


def check_slurm_request():
    """What the remote backend asks of the generic job channel: the pinned ORFS image, bash as the entrypoint, one script that copies the
    read-only input into the writable output directory and runs the ORFS script there, resources within the target, no network / mount of its own."""
    with tempfile.TemporaryDirectory() as d:
        jd, job = new_job(d)
        DRIVE_SEEN.clear()
        res, _ = drive("slurm-remote", jd, fake_orfs)
        q = DRIVE_SEEN[0] if DRIVE_SEEN else {}
        ok(res and res["state"] == "done" and len(DRIVE_SEEN) == 1, "remote: one job on the channel, result collected", DRIVE_SEEN)
        ok(q.get("image") == job["orfs_image"] and q.get("entrypoint") == ["bash"] and q["argv"][0] == "-c", "remote: pinned ORFS image, bash -c")
        sc = q["argv"][1]
        ok("cp -R /work/in/. /work/out/" in sc and "cd /work/out" in sc and "make -C /OpenROAD-flow-scripts/flow DESIGN_CONFIG=/work/out/config.mk" in sc, "remote: the script copies the input and works in /work/out")
        ok(q["env"] == {"HOME": "/work/out"} and q["cpus"] == int(P.CPUS) and q["mem"] == "8G" and q["time_limit"] == P.SLURM_TIME, "remote: HOME, cpus, mem and time", q)
        ok(not os.path.exists(os.path.join(os.path.dirname(jd), ".pnr-remote-x")) and not [x for x in os.listdir(d) if x.startswith(".pnr-remote-")], "remote: no download directory left behind")
        ok(open(os.path.join(jd, "run.log")).read().startswith("remote stdout"), "remote: the container output is kept as run.log")


def check_sidecar_service():
    """Volume protocol of the sidecar: queue limit, ordering, heartbeat, restart recovery, cancel, TTL, permissions."""
    with tempfile.TemporaryDirectory() as d:
        jobs = os.path.join(d, "jobs")
        os.makedirs(jobs)
        src = os.path.join(d, "src.sv")
        open(src, "w").write(RTL)
        env = {"PNR_JOBS_DIR": jobs, "PNR_QUEUE_MAX": "2"}
        j1 = P.submit(jobs, [src], "top_x", {}, env)
        ok(P.read_status(j1)["state"] == "queued" and os.stat(j1).st_mode & 0o777 == 0o777, "submit: queued job directory, world-writable for another uid")
        ok(os.stat(os.path.join(j1, "job.json")).st_mode & 0o666 == 0o666, "submit: job.json readable and writable by the runner's uid")
        j2 = P.submit(jobs, [src], "top_x", {}, env)
        err = raises(P.PnrError, P.submit, jobs, [src], "top_x", {}, env)
        ok(err is not None and "queue is full" in err, "submit: queue length limit", err)
        ok(len(os.listdir(jobs)) == 2, "a refused submit leaves nothing behind")
        old = time.time() - 100
        os.utime(os.path.join(j2, "job.json"), (old, old))
        ok(R.pending(jobs) == [j2, j1], "runner serves the oldest queued job first")
        # wait_job without a heartbeat cancels the job instead of waiting forever
        clock = [1000.0]
        err = raises(P.PnrError, P.wait_job, j1, env, now=lambda: clock[0], sleep=lambda s: clock.__setitem__(0, clock[0] + s))
        ok(err is not None and "heartbeat" in err and os.path.exists(os.path.join(j1, "cancel")), "wait_job: no runner heartbeat -> job cancelled, clear error", err)
        # restart recovery
        P.write_status(j2, "running", stage="route")
        R.recover(jobs)
        ok(P.read_status(j2)["state"] == "failed" and "restarted" in P.read_status(j2)["error"], "runner restart marks a stale running job failed")
        # serving: cancel beats start; heartbeat file appears; results readable by others
        R.serve(jobs, env={"PATH": ""}, once=True, executor=fake_orfs)
        ok(os.path.exists(os.path.join(jobs, P.HEARTBEAT)), "runner writes .runner.heartbeat")
        ok(P.probe_backend({"PATH": "", "PNR_JOBS_DIR": jobs})[0] == "sidecar", "fresh runner heartbeat -> probe_backend says sidecar")
        ok(P.read_status(j1)["state"] == "cancelled", "queued job with a cancel file is cancelled, not run")
        j3 = P.submit(jobs, [src], "top_x", {}, {"PNR_JOBS_DIR": jobs})
        R.serve(jobs, env={"PATH": ""}, once=True, executor=fake_orfs)
        ok(P.read_status(j3)["state"] == "done" and os.stat(os.path.join(j3, "pnr.json")).st_mode & 0o044 == 0o044, "served job done, results world-readable")
        res = P.wait_job(j3, env)
        ok(res["state"] == "done", "wait_job returns pnr.json of a finished job")
        # TTL sweep removes finished jobs only
        P.write_status(j2, "failed", error="x")
        n = R.sweep(jobs, 24, now=time.time() + 25 * 3600)
        ok(n == 3 and not [x for x in os.listdir(jobs) if not x.startswith(".")], "sweep removes finished job directories past the TTL", os.listdir(jobs))
        j4 = P.submit(jobs, [src], "top_x", {}, {})
        ok(R.sweep(jobs, 24, now=time.time() + 99 * 3600) == 0 and os.path.isdir(j4), "sweep keeps queued jobs")


def check_backend():
    def probe(env, **kw):
        return P.probe_backend(env, **dict({"slurm": False}, **kw))      # no execution backend of this machine leaks into the unit checks

    with tempfile.TemporaryDirectory() as d:
        env = {"PATH": d}
        ok(probe(env)[0] == "none", "no runtime, no jobs volume -> none")
        ok(raises(P.Unavailable, P.preflight, env, slurm=False) == P.UNAVAILABLE, "preflight(none) raises the exact hint")
        ok(P.UNAVAILABLE == "P&R is not available in this deployment. Run CE locally with Docker or Podman, or ask the operator to enable the P&R service.",
           "hint text is the design text")
        fake = os.path.join(d, "docker")
        open(fake, "w").write("#!/bin/sh\nexit 0\n")
        os.chmod(fake, 0o755)
        ok(probe(env, runtime_ok=lambda rt: True)[0] == "local-container", "runtime on PATH and answering -> local-container")
        ok(probe(env, runtime_ok=lambda rt: False)[0] == "none", "runtime on PATH but not answering -> none")
        ok(probe(dict(env, PNR_BACKEND="none"), runtime_ok=lambda rt: True)[0] == "none", "PNR_BACKEND=none forces none")
        ok(raises(P.PnrError, P.probe_backend, dict(env, PNR_BACKEND="bogus")) is not None, "PNR_BACKEND with an unknown value is an error")
        jobs = os.path.join(d, "jobs")
        os.makedirs(jobs)
        e2 = {"PATH": os.path.join(d, "nothing"), "PNR_JOBS_DIR": jobs}
        ok(probe(e2)[0] == "none", "jobs volume without heartbeat -> none")
        hb = os.path.join(jobs, P.HEARTBEAT)
        open(hb, "w").close()
        ok(probe(e2)[0] == "sidecar", "fresh heartbeat -> sidecar")
        old = os.path.getmtime(hb) - 3600
        os.utime(hb, (old, old))
        ok(probe(e2)[0] == "none", "stale heartbeat -> none")
        ok(probe(dict(e2, PNR_BACKEND="local-container"))[0] == "none", "PNR_BACKEND=local-container without runtime -> none")
        nothing = os.path.join(d, "nothing")
        # slurm: inside the tool image (no runtime) it is chosen by default; a selected remote target too; CE without either stays `none`
        ok(probe({"PATH": nothing, "ACCEL_STAGE_LOCAL": "epda-tool-orfs"}, slurm=None)[0] == "slurm", "tool image (ACCEL_STAGE_LOCAL), no runtime -> slurm")
        ok(P.slurm_mode({"ACCEL_STAGE_LOCAL": "epda-tool-orfs"}) == "inplace", "slurm_mode: in place inside the tool image")
        ok(probe({"PATH": nothing}, slurm="remote:t1") == ("slurm", "remote:t1"), "remote execution target selected, no runtime -> slurm")
        ok(probe({"PATH": d}, runtime_ok=lambda rt: True, slurm="remote:t1")[0] == "local-container", "a container runtime still wins over a selected target (Pro baseline unchanged)")
        ok(probe({"PATH": nothing})[0] == "none" and raises(P.Unavailable, P.preflight, {"PATH": nothing}, slurm=False) == P.UNAVAILABLE,
           "CE without a runtime, volume or execution backend: none and the container-runtime hint")
        ok(probe({"PATH": nothing, "PNR_BACKEND": "slurm"})[0] == "none", "PNR_BACKEND=slurm without an execution backend -> none")
        ok(probe({"PATH": nothing, "PNR_BACKEND": "slurm", "ACCEL_STAGE_LOCAL": "x"}, slurm=None)[0] == "slurm", "PNR_BACKEND=slurm in the tool image -> slurm")
        ok(probe({"PATH": nothing, "PNR_BACKEND": "sidecar", "ACCEL_STAGE_LOCAL": "x"}, slurm=None)[0] == "none", "PNR_BACKEND=sidecar is not turned into slurm")


def check_backend_alias():
    """PNR_BACKEND=cluster and its compatibility alias slurm resolve alike; other values are still rejected."""
    with tempfile.TemporaryDirectory() as d:
        nothing = os.path.join(d, "nothing")
        for extra, mode in (({}, False), ({"ACCEL_STAGE_LOCAL": "x"}, None), ({}, "remote:t1")):
            got = [P.probe_backend(dict({"PATH": nothing, "PNR_BACKEND": v}, **extra), slurm=mode) for v in ("cluster", "slurm")]
            ok(got[0] == got[1], "PNR_BACKEND=cluster == slurm (mode %r)" % (mode,), got)
        ok(P.probe_backend({"PATH": nothing, "PNR_BACKEND": "cluster"}, slurm="remote:t1") == ("slurm", "remote:t1"), "PNR_BACKEND=cluster selects the cluster backend")
        for bad in ("clusters", "Cluster", "bogus"):
            e = raises(P.PnrError, P.probe_backend, {"PATH": nothing, "PNR_BACKEND": bad}, slurm=False)
            ok(e is not None and "cluster/local-container" in str(e) and "compatibility alias" in str(e), "PNR_BACKEND=%s is rejected, cluster listed first" % bad, e)


def check_stage_refusal():
    """The stage without a backend: exit 2, the hint on stderr, no stage.json, nothing else of the run touched."""
    with tempfile.TemporaryDirectory() as d:
        run = os.path.join(d, "run")
        os.makedirs(os.path.join(run, "sequencer", "export"))
        env = dict(os.environ, PNR_BACKEND="none", PYTHONNOUSERSITE="1")
        r = subprocess.run([sys.executable, os.path.join(NL, "pnr.py"), "--run", run], capture_output=True, text=True, env=env)
        ok(r.returncode == 2 and P.UNAVAILABLE in r.stderr, "stage with backend none: exit 2 and the hint", (r.returncode, r.stderr[-200:]))
        ok(not os.path.exists(os.path.join(run, "pnr")), "no pnr stage directory is created")
        r = subprocess.run([sys.executable, os.path.join(NL, "pnr.py"), "backend"], capture_output=True, text=True, env=env)
        ok(r.returncode == 3 and r.stdout.startswith("none"), "pnr.py backend prints none, exit 3")


def check_stage_inputs():
    """With a (fake) backend but no upstream RTL, runlog refuses to start: missing rtl_source."""
    with tempfile.TemporaryDirectory() as d:
        run = os.path.join(d, "run")
        os.makedirs(run)
        fake_bin = os.path.join(d, "bin")
        os.makedirs(fake_bin)
        open(os.path.join(fake_bin, "docker"), "w").write("#!/bin/sh\nexit 0\n")
        os.chmod(os.path.join(fake_bin, "docker"), 0o755)
        env = dict(os.environ, PATH=fake_bin + os.pathsep + os.environ["PATH"], PYTHONNOUSERSITE="1")
        env.pop("PNR_BACKEND", None)
        r = subprocess.run([sys.executable, os.path.join(NL, "pnr.py"), "--run", run], capture_output=True, text=True, env=env)
        ok(r.returncode == 2 and "rtl_source" in r.stderr, "no upstream RTL: refused with missing_input rtl_source", (r.returncode, r.stderr[-300:]))
        ok(not os.path.exists(os.path.join(run, "pnr", "stage.json")), "refusal leaves no stage.json")


def seed_sequencer_run(run, n=4):
    """A run directory in which the registry stage `sequencer` has produced export/core.sv + cfg.json for N channels
    (the real RTL and wrapper from analog/afe/drv/seq; the simulation steps of the stage are not repeated here)."""
    # the private tree has the RTL under analog/afe/drv/seq (seq_flow.py); the community export has the same files under examples/sequencer (seqflow.py)
    seq_dir = os.path.join(ROOT, "analog", "afe", "drv", "seq")
    if not os.path.isdir(seq_dir):
        seq_dir = os.path.join(ROOT, "examples", "sequencer")
    sys.path.insert(0, seq_dir)
    os.environ.setdefault("PDK_ROOT", "/nonexistent")
    F = __import__("seq_flow" if os.path.isfile(os.path.join(seq_dir, "seq_flow.py")) else "seqflow")
    import runlog
    text = F.cfg_wrapper(n, 1, 50, list(range(n)))
    for name in F.SRC:
        text += "\n// ---- %s ----\n" % name + open(os.path.join(seq_dir, name)).read()
    r = runlog.Run.open(run, name="sequencer", target="photonic/sequencer")
    with r.stage("sequencer", params={"channels": n}) as st:
        st.save_text("export/core.sv", text)
        st.save_json("export/cfg.json", {"top": "stagger_seq_cfg", "channels": n})


def start_sidecar(jobs, rt, img):
    """The P&R service container, locked down like the real one: cap-drop ALL, non-root, no network, CPU / memory limits,
    the jobs volume read-write and scripts/Netlist read-only. -> container name."""
    name = "pnr-sidecar-%d" % os.getpid()
    uid, gid = os.environ.get("PNR_UID") or str(os.getuid()), os.environ.get("PNR_GID") or str(os.getgid())
    subprocess.run([rt, "run", "-d", "--rm", "--name", name, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--network", "none",
                    "--cpus", os.environ.get("PNR_CPUS", P.CPUS), "--memory", os.environ.get("PNR_MEMORY", P.MEMORY), "--pids-limit", P.PIDS,
                    "--read-only", "--tmpfs", "/tmp:rw,size=1g", "-u", "%s:%s" % (uid, gid), "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "PNR_RUNNER_IMAGE=" + img,
                    "-e", "NUM_CORES=%s" % os.environ.get("PNR_CPUS", P.CPUS),
                    "-v", "%s:/jobs" % jobs, "-v", "%s:/opt/epda/scripts/Netlist:ro" % NL, "--entrypoint", "python3", img,
                    "/opt/epda/scripts/Netlist/pnr_runner.py", "--jobs", "/jobs"], check=True, capture_output=True)
    return name


def e2e(backend):
    rt = P._runtime(os.environ)
    if os.environ.get("PNR_E2E") == "0" or not rt:
        print("  [skip] end-to-end: needs docker / podman (PNR_E2E=0 skips)")
        return
    img = P.orfs_image()
    if subprocess.run([rt, "image", "inspect", img], capture_output=True).returncode != 0:
        print("  [skip] end-to-end: the pinned ORFS image is not local (pull it once: %s pull %s)" % (rt, img))
        return
    # local-container: all three PDKs; sidecar: sky130hd only (same runner code, the PDK only changes the platform name)
    default = " ".join(P.PDKS) if backend == "local-container" else "sky130hd"
    for pdk in [x for x in os.environ.get("PNR_E2E_PDKS", default).split() if x in P.PDKS]:
        print("  -- e2e[%s] PDK %s" % (backend, pdk))
        sta = e2e_one(rt, img, backend, pdk)
        if pdk == "gf180mcuD" and sta:
            # the same sequencer at the other corner of the PDK: setup worst slack and fmax differ, the slow one (tt) is the more conservative
            print("  -- e2e[%s] PDK %s corner ff" % (backend, pdk))
            ff = e2e_one(rt, img, backend, pdk, corner="ff")
            if ff and sta.get("status") == "ok" and ff.get("status") == "ok":
                ok(sta["corner"] == "tt" and ff["corner"] == "ff" and sta["corner_info"]["vdd"] == 5.0 and ff["corner_info"]["temp_c"] == -40,
                   "e2e: sta.json records the corner actually used (default tt, then ff) with its conditions", (sta["corner"], sta.get("corner_info"), ff["corner"], ff.get("corner_info")))
                ok(sta["setup"]["worst_slack_ns"] != ff["setup"]["worst_slack_ns"] and sta["setup"]["fmax_mhz"] != ff["setup"]["fmax_mhz"],
                   "e2e: tt and ff give different setup worst slack and fmax", (sta["setup"], ff["setup"]))
                ok(sta["setup"]["worst_slack_ns"] < ff["setup"]["worst_slack_ns"] and sta["setup"]["fmax_mhz"] < ff["setup"]["fmax_mhz"],
                   "e2e: tt is more conservative than ff (smaller slack, lower fmax)")
                print("  e2e corners: tt WS %s ns fmax %s MHz | ff WS %s ns fmax %s MHz" % (sta["setup"]["worst_slack_ns"], sta["setup"]["fmax_mhz"],
                                                                                      ff["setup"]["worst_slack_ns"], ff["setup"]["fmax_mhz"]))


def e2e_one(rt, img, backend, pdk, corner=None):
    if pdk in P.ICS55_PDKS:
        why = P.pdk_problem(pdk, os.environ) if P.ics55_root(os.environ) else "ACCEL_ICS55_PDK / PDK_ROOT not set"
        if why or backend != "local-container":
            print("  [skip] e2e[%s] %s: %s" % (backend, pdk, why or "local-container only"))
            return None
    with tempfile.TemporaryDirectory() as d:
        run = os.path.join(d, "run")
        env = dict(os.environ, PYTHONNOUSERSITE="1", PNR_BACKEND=backend, **({"PDK_ROOT": CALLER_PDK_ROOT} if CALLER_PDK_ROOT else {}))
        side = None
        if backend == "sidecar":
            jobs = os.path.join(d, "jobs")
            os.makedirs(jobs)
            os.chmod(jobs, 0o777)
            env["PNR_JOBS_DIR"] = jobs
            side = start_sidecar(jobs, rt, img)
            for _ in range(30):                       # wait for the first heartbeat
                if os.path.exists(os.path.join(jobs, P.HEARTBEAT)):
                    break
                time.sleep(1)
        seed_sequencer_run(run)
        try:
            r = subprocess.run([sys.executable, os.path.join(NL, "pnr.py"), "--run", run, "--pdk", pdk] + (["--corner", corner] if corner else []),
                               capture_output=True, text=True, env=env, timeout=3600)
        finally:
            if side:
                lg = subprocess.run([rt, "logs", "--tail", "8", side], capture_output=True, text=True)
                subprocess.run([rt, "rm", "-f", side], capture_output=True)
                print("  sidecar log tail:\n    " + "\n    ".join((lg.stdout + lg.stderr).splitlines()[-8:]))
        print("  stage output:\n    " + "\n    ".join(r.stdout.splitlines()[-6:]))
        ok(r.returncode == 0, "e2e[%s]: pnr stage exit 0" % backend, (r.stdout + r.stderr)[-400:])
        ok(('backend %s' % backend) in r.stdout, "e2e[%s]: the stage ran on that backend" % backend)
        if backend == "sidecar":
            ok(not [x for x in os.listdir(jobs) if not x.startswith(".")], "e2e[sidecar]: the job directory was removed from the volume after collecting", os.listdir(jobs))
        st = os.path.join(run, "pnr")
        gds = os.path.join(st, "6_final.gds")
        ok(os.path.isfile(gds) and os.path.getsize(gds) > 100000, "e2e: 6_final.gds exists and is non-trivial")
        pj = json.load(open(os.path.join(st, "pnr.json"))) if os.path.isfile(os.path.join(st, "pnr.json")) else {}
        ok(pj.get("drc_iterations", [1])[-1:] == [0] and isinstance(pj.get("setup_ws_ns"), (int, float)), "e2e: drc_iterations ends in 0, setup_ws_ns has a value",
           {k: pj.get(k) for k in ("drc_iterations", "setup_ws_ns")})
        sta = json.load(open(os.path.join(st, "sta.json"))) if os.path.isfile(os.path.join(st, "sta.json")) else {}
        ok(sta.get("status") == "ok" and sta.get("corner") == (corner or next(iter(STA.corners(pdk)))) and pj.get("sta", {}).get("status") == "ok" and pj["sta"]["file"] == "sta.json"
           and os.path.isfile(os.path.join(st, "reports", "6_sta.rpt")), "e2e: sta.json ok, pnr.json references it, text report kept", (sta.get("reason"), pj.get("sta")))
        if sta.get("status") == "ok":
            ok(abs(sta["setup"]["worst_slack_ns"] - pj["setup_ws_ns"]) < 0.05, "e2e: sta.json worst setup slack agrees with the ORFS finish report", (sta["setup"], pj["setup_ws_ns"]))
            ok(sta["paths"]["setup"] and sta["paths"]["setup"][0]["stages"] and sta["coordinates"] and any(s_["x_um"] is not None for s_ in sta["paths"]["setup"][0]["stages"]),
               "e2e: the critical path lists its stages with layout coordinates")
            print("  e2e sta: worst setup slack %s ns, fmax %s MHz, hold %s ns, %d setup paths" % (
                sta["setup"]["worst_slack_ns"], sta["setup"]["fmax_mhz"], (sta["hold"] or {}).get("worst_slack_ns"), len(sta["paths"]["setup"])))
        print("  e2e[%s] numbers: wall %s s, work tree peak %.0f MB, job dir kept %.1f MB, GDS %s bytes, gds sha256 %s" % (
            backend, pj.get("wall_s"), (pj.get("work_bytes_peak") or 0) / 1e6, (pj.get("job_dir_bytes") or 0) / 1e6, pj.get("gds_bytes"), (pj.get("gds_sha256") or "")[:12]))
        ok(os.path.isfile(os.path.join(st, "6_final.lyp")) and os.path.isfile(os.path.join(st, "stagger_seq_cfg.lyp")), "e2e: .lyp next to the GDS (by GDS name and by top name)")
        ok(pj.get("pdk") == pdk and pj.get("pdk_digest") == P.pdk_digest(pdk) and (pj.get("pdk_body", {}).get("registered") or backend == "sidecar") and pj.get("orfs_platform", {}).get("tree_digest"),
           "e2e: pnr.json records pdk, its description digest, the registered PDK tree digests (not in the sidecar: it mounts scripts/Netlist only, no pdk_open.py / PDK body) and the ORFS platform digest", {k: pj.get(k) for k in ("pdk", "pdk_body", "orfs_platform")})
        ok(pj.get("lyp", {}).get("sha256") == P.sha256_file(os.path.join(st, "6_final.lyp")), "e2e: pnr.json records which .lyp it is", pj.get("lyp"))
        sj = json.load(open(os.path.join(st, "stage.json")))
        ok(sj["status"] == "ok" and {"kind": "layout_gds", "file": "6_final.gds"} in sj["outputs"], "e2e: stage.json ok and registers layout_gds", sj.get("outputs"))
        ok(sj["inputs_consumed"] and sj["inputs_consumed"][0]["kind"] == "rtl_source" and sj["inputs_consumed"][0]["stage"] == "sequencer", "e2e: inputs_consumed records the sequencer's RTL")
        seq = json.load(open(os.path.join(run, "sequencer", "stage.json")))
        ok(seq["status"] == "ok" and seq["metrics"] == {}, "e2e: the sequencer stage record is untouched by pnr")
        ok(not os.path.exists(os.path.join(st, "work")) and not os.path.exists(os.path.join(st, "job")), "e2e: no ORFS work tree left in the stage directory")
        return sta


def main():
    for name, fn in (("registry", check_registry), ("chip PDK", check_chip_pdk), ("text", check_text), ("STA parasitics", check_sta_parasitics), ("PDKs", check_pdks), ("ics55", check_ics55), ("docker argv", check_command), ("job contract", check_contract),
                     ("run + collect (local-container)", lambda: check_run_and_collect("local-container")),
                     ("run + collect (sidecar)", lambda: check_run_and_collect("sidecar")),
                     ("run + collect (slurm, in place)", lambda: check_run_and_collect("slurm")), ("run + collect (slurm, remote)", lambda: remote_only(check_run_and_collect, "slurm-remote")), ("slurm request", lambda: remote_only(check_slurm_request)), ("sidecar service", check_sidecar_service), ("backend probe", check_backend), ("backend alias", check_backend_alias), ("stage refusal (none)", check_stage_refusal),
                     ("stage inputs", check_stage_inputs), ("end to end (local-container)", lambda: e2e("local-container")), ("end to end (sidecar)", lambda: e2e("sidecar"))):
        print("== %s" % name)
        fn()
    if FAILS:
        print("FAIL pnr: %d" % len(FAILS))
        return 1
    print("PASS pnr")
    return 0


if __name__ == "__main__":
    sys.exit(main())
