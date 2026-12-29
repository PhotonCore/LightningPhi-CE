"""SiEPIC EBeam 环节驱动（example_ring / siepic_drc / siepic_verify / siepic_netlist / siepic_sim）。确定性、无 LLM、无联网；设计稿 §5.2。

本文件**不 import klayout / pya / SiEPIC**（GPL 边界，设计 §6.2）：只经文件（GDS、JSON、SPICE、lyrdb）与命令行驱动 runner 子进程（同目录 run_*.py），
并负责：输入读取（工作区模式走 roots.read_run_input，不跟软链接、限长）、工艺预检（runlog.Stage.begin → process_check.pdk_refusal，pdk != siepic-ebeam 拒绝）、
PDK 一致性核对（/pdk/siepic-ebeam 子集的 tree_digest 与 pdk_registry.json 登记一致才跑）、结果落盘与 metrics。

退出码：0 成功；2 输入 / 工艺 / 版图前置条件被拒（含预检拒绝）；1 其它失败（runner 崩溃 / 超时 / 没产出）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(REPO, "scripts", "common"))
sys.path.insert(0, os.path.join(REPO, "scripts", "common", "sandbox"))
import roots  # noqa: E402
import runlog  # noqa: E402

PDK_ID = "siepic-ebeam"
PDK_MOUNT_ENV = "EPDA_SIEPIC_PDK_DIR"
PDK_MOUNT_DEFAULT = "/pdk/siepic-ebeam"
PY_ENV = "EPDA_SIEPIC_PYTHON"
#: 镜像自检（selfcheck）里没有 /pdk 挂载（PDK 数据在 epda-pdk-data，不在镜像里）：只有这个开关允许缺挂载，且 metrics 如实记 pdk_audit=skipped；真运行没有开关
SELFCHECK_ENV = "EPDA_SIEPIC_SELFCHECK"
INPUT_MAX_BYTES = 128 * 1024 * 1024
NETLIST_MAX_BYTES = 8 * 1024 * 1024
THEORY = "theory (not in PDK)"
SCOPE_NOTE = "Deterministic check, no LLM, no network; the PDK is an allow-listed SiEPIC EBeam subset (from the siepic_ebeam_pdk wheel, hash-pinned)"
GEN_NOTE = "Example layout generator (SiEPIC EBeam PCell, deterministic, no LLM, no network): produces a layout only, no rule check; the PDK is an allow-listed SiEPIC EBeam subset"


class Rejected(Exception):
    """输入 / 工艺 / 版图前置条件被拒（退出码 2）。code 进 metrics.error_code。"""

    def __init__(self, msg, code="rejected"):
        super().__init__(msg)
        self.code = code


def _sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def _registry_entry():
    with open(os.path.join(REPO, "scripts", "common", "sandbox", "pdk_registry.json"), encoding="utf-8") as f:
        return next(e for e in json.load(f)["pdks"] if e["id"] == PDK_ID)


def pdk_info():
    """核对挂载的 /pdk/siepic-ebeam 子集与登记一致（不一致 / 没挂载即拒绝），返回写进 metrics 的来源摘要。
    运行时 PDK 取用方式 A：环节用镜像 venv 里裁剪后的 siepic_ebeam_pdk 包，/pdk 子集是审计清单与 digest 来源。"""
    try:
        import pdk_policy
    except ImportError:
        # 可缺省的 PDK 门禁：没有清单与挂载策略（源码发行版）时不核对挂载，如实记 skipped；runner 用的 PDK 包由环境装
        return {"pdk": PDK_ID, "pdk_digest": None, "pdk_audit": "skipped (PDK gate not enabled)", "pdk_source": None,
                "wheel": None, "wheel_sha256": None, "prune_rules_sha256": None}
    ent = _registry_entry()
    path = os.environ.get(PDK_MOUNT_ENV, PDK_MOUNT_DEFAULT)
    if not os.path.isdir(path) and os.environ.get(SELFCHECK_ENV) == "1":
        m = re.search(r"(siepic_ebeam_pdk-[0-9.]+) sha256:([0-9a-f]{64})", ent.get("source", ""))
        return {"pdk": PDK_ID, "pdk_digest": None, "pdk_audit": "skipped (image self-check: no /pdk mount)", "pdk_source": ent.get("source"),
                "wheel": m.group(1) if m else None, "wheel_sha256": m.group(2) if m else None, "prune_rules_sha256": None}
    if not os.path.isdir(path):
        raise Rejected("PDK %s is not mounted at %s: this stage only runs in a tool container with the read-only PDK subset mounted (source of the audit list and digest)" % (PDK_ID, path), "pdk_not_mounted")
    got = pdk_policy.tree_digest(path)
    if got != ent["tree_digest"]:
        raise Rejected("The mounted %s subset does not match the registered one (tree_digest %s... != %s...): the PDK was replaced or is damaged, refusing to run" % (PDK_ID, got[:12], ent["tree_digest"][:12]), "pdk_digest_mismatch")
    m = re.search(r"(siepic_ebeam_pdk-[0-9.]+) sha256:([0-9a-f]{64})", ent.get("source", ""))
    prune = os.path.join(REPO, "scripts", "common", "release_tools", "siepic_pdk.py")
    return {"pdk": PDK_ID, "pdk_digest": got, "pdk_audit": "tree_digest matches the registered value", "pdk_source": ent.get("source"), "wheel": m.group(1) if m else None,
            "wheel_sha256": m.group(2) if m else None,
            "prune_rules_sha256": _sha256_bytes(open(prune, "rb").read()) if os.path.isfile(prune) else None}


def _python():
    p = os.environ.get(PY_ENV) or "/photonics/venv/bin/python"
    return p if os.path.isfile(p) else sys.executable


def run_runner(script, args, work, timeout_s):
    """起 runner 子进程：JSON 参数、干净环境、离线；返回 result dict。runner 报用户可理解的错（退出码 3）抛 Rejected，其余失败抛 RuntimeError。"""
    result = os.path.join(work, script.replace(".py", ".result.json"))
    args = dict(args, result=result, work=work, timeout_s=max(1, timeout_s - 10))
    env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "HOME": work, "TMPDIR": work, "LANG": "C.UTF-8",
           "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1", "PIP_NO_INDEX": "1", "MPLCONFIGDIR": work, "QT_QPA_PLATFORM": "offscreen"}
    try:
        r = subprocess.run([_python(), os.path.join(HERE, script), json.dumps(args)], env=env, capture_output=True, text=True, timeout=timeout_s, cwd=work)
    except subprocess.TimeoutExpired as e:
        raise RuntimeError("%s timed out (%d s)" % (script, timeout_s)) from e
    try:
        with open(result, encoding="utf-8") as f:
            res = json.load(f)
    except (OSError, ValueError):
        raise RuntimeError("%s produced no result (exit code %d): %s" % (script, r.returncode, (r.stderr or r.stdout)[-500:]))
    if "error" in res:
        err = res["error"]
        if r.returncode == 3:
            raise Rejected(err["message"], err["code"])
        raise RuntimeError("%s: %s" % (err.get("code"), err.get("message")))
    if r.returncode != 0:
        raise RuntimeError("%s exit code %d" % (script, r.returncode))
    return res


# ---- 输入 ----

def _read_input(run_dir, rel, max_bytes):
    if not rel or os.path.isabs(rel) or ".." in rel.replace("\\", "/").split("/") or rel.startswith("-"):
        raise Rejected("Input path must be a plain path relative to the run directory: %r" % rel, "bad_input_path")
    try:
        if roots.workspace():
            return roots.read_run_input(run_dir, rel, max_bytes)[0]
        p = os.path.join(run_dir, rel)
        if os.path.islink(p) or not os.path.isfile(p):
            raise Rejected("No file %s in the run directory (or it is a symbolic link)" % rel, "input_missing")
        if os.path.getsize(p) > max_bytes:
            raise Rejected("%s exceeds the %d MB limit" % (rel, max_bytes >> 20), "input_too_large")
        with open(p, "rb") as f:
            return f.read()
    except FileNotFoundError as e:
        raise Rejected("No file %s in the run directory" % rel, "input_missing") from e
    except roots.RootsError as e:
        raise Rejected(str(e), "input_refused") from e


def _upstream_netlist(run_dir):
    up = runlog.upstream_outputs(run_dir, exclude="siepic_sim").get("siepic_netlist")
    if not up:
        return None
    stage, files = up
    f = next((x for x in files if x.endswith(".spi")), None)
    return "%s/%s" % (stage, f) if f else None


# ---- 各环节 ----

RING_R_MIN_UM, RING_R_MAX_UM, RING_G_MIN_UM, RING_G_MAX_UM = 2.0, 50.0, 0.05, 1.0
RING_MODULES = ("klayout", "SiEPIC", "siepic_ebeam_pdk")


def _missing_modules(mods):
    """runner 用的解释器里缺哪些 Python 包（解释器起不来也算缺）。"""
    code = "import importlib.util as u;print(' '.join(m for m in %r if u.find_spec(m) is None))" % (mods,)
    try:
        r = subprocess.run([_python(), "-I", "-c", code], capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        return ["interpreter %s does not start: %s" % (_python(), e)]
    if r.returncode:
        return ["interpreter %s does not start: %s" % (_python(), r.stderr.strip()[-200:])]
    return r.stdout.split()


def stage_example_ring(st, a, info, work):
    r = 10.0 if a.r_um is None else a.r_um
    g = 0.2 if a.g_um is None else a.g_um
    if not (RING_R_MIN_UM <= r <= RING_R_MAX_UM):
        raise Rejected("r_um must be in %g-%g um, got %g" % (RING_R_MIN_UM, RING_R_MAX_UM, r), "bad_param")
    if not (RING_G_MIN_UM <= g <= RING_G_MAX_UM):
        raise Rejected("g_um must be in %g-%g um, got %g" % (RING_G_MIN_UM, RING_G_MAX_UM, g), "bad_param")
    miss = _missing_modules(RING_MODULES)
    if miss:
        raise Rejected("missing dependency: the layout generator needs the Python packages klayout, SiEPIC and siepic_ebeam_pdk in the runner interpreter (%s); not installed: %s. "
                       "No layout was generated." % (_python(), ", ".join(miss)), "missing_dependency")
    res = run_runner("run_example_ring.py", {"out_gds": os.path.join(st.dir, "ring.gds"), "r_um": r, "g_um": g}, work, a.timeout_s)
    st.add("ring.gds")
    st.add("ring.lyp")   # 查看用的图层属性（只影响 Layout 视图的显示）；不是注册表声明的输出，不进下游环节的输入
    st.metrics.update(r_um=r, g_um=g, top_cell=res["top_cell"], n_cells=res["n_cells"], bbox_um=res["bbox_um"], opt_in=res["opt_in"], gds_sha256=res["gds_sha256"], gds_bytes=res["bytes"], verdict="pass")
    return "wrote ring.gds (r=%g um, g=%g um, top cell %s)" % (r, g, res["top_cell"])


def stage_drc(st, a, info, work):
    data = _read_input(st.run.dir, a.gds, INPUT_MAX_BYTES)
    src = os.path.join(st.dir, "input" + os.path.splitext(a.gds)[1].lower())
    open(src, "wb").write(data)
    off = [c for c in (a.offprocess_cells or "").split(",") if c]
    res = run_runner("run_drc.py", {"gds": src, "out_lyrdb": os.path.join(st.dir, "drc.lyrdb"), "cell": a.cell, "offprocess_cells": off}, work, a.timeout_s)
    os.remove(src)
    st.add("drc.lyrdb")
    st.save_json("drc.json", dict(res, pdk=info, input_sha256=_sha256_bytes(data)))
    st.metrics.update(violations_total=res["violations_total"], by_rule=res["by_rule"], top_cell=res["top_cell"], rules_sha=res["rules_sha"],
                      rules_total=res["rules_total"], scope=res["scope"], offprocess_cells=off, verdict="pass" if res["violations_total"] == 0 else "fail")
    return "DRC violations %d (%s)" % (res["violations_total"], ", ".join("%s %d" % (r["rule"], r["count"]) for r in res["by_rule"]) or "none")


def stage_verify(st, a, info, work):
    data = _read_input(st.run.dir, a.gds, INPUT_MAX_BYTES)
    src = os.path.join(st.dir, "input" + os.path.splitext(a.gds)[1].lower())
    open(src, "wb").write(data)
    res = run_runner("run_verify.py", {"gds": src, "out_lyrdb": os.path.join(st.dir, "verify.lyrdb"), "cell": a.cell}, work, a.timeout_s)
    os.remove(src)
    if os.path.isfile(os.path.join(st.dir, "verify.lyrdb")):
        st.add("verify.lyrdb")
    st.save_json("verify.json", dict(res, pdk=info, input_sha256=_sha256_bytes(data)))
    st.metrics.update(errors_total=res["errors_total"], by_category=res["by_category"], components=res["components"], connectivity_ok=res["connectivity_ok"],
                      top_cell=res["top_cell"], verdict="pass" if res["errors_total"] == 0 else "fail")
    return "verify errors %d, components %d, connectivity %s" % (res["errors_total"], res["components"], "yes" if res["connectivity_ok"] else "no")


def stage_netlist(st, a, info, work):
    data = _read_input(st.run.dir, a.gds, INPUT_MAX_BYTES)
    src = os.path.join(st.dir, "input" + os.path.splitext(a.gds)[1].lower())
    open(src, "wb").write(data)
    res = run_runner("run_netlist.py", {"gds": src, "out_spi": os.path.join(st.dir, "netlist.spi"), "cell": a.cell, "opt_in": a.opt_in}, work, a.timeout_s)
    os.remove(src)
    st.add("netlist.spi")
    st.save_json("netlist.json", dict(res, pdk=info, input_sha256=_sha256_bytes(data)))
    off = res["offprocess_components"]
    st.metrics.update(n_components=res["n_components"], n_nets=res["n_nets"], total_wg_length_um=res["total_wg_length_um"], top_cell=res["top_cell"],
                      opt_in=res["opt_in"], offprocess_components=off, model_source=THEORY if off else None, verdict="pass")
    return "%d components / %d nets / total waveguide length %g µm%s" % (res["n_components"], res["n_nets"], res["total_wg_length_um"],
                                              "; off-process components %s (%s)" % (", ".join(off), THEORY) if off else "")


def stage_sim(st, a, info, work):
    rel = a.netlist or _upstream_netlist(st.run.dir)
    if not rel:
        raise Rejected("No netlist: run siepic_netlist first, or use the netlist parameter to point at a .spi in the run directory", "input_missing")
    data = _read_input(st.run.dir, rel, NETLIST_MAX_BYTES)
    spi = os.path.join(work, "in.spi")
    open(spi, "wb").write(data)
    meta = os.path.join(os.path.dirname(rel), "netlist.json")
    try:
        nl = json.loads(_read_input(st.run.dir, meta, NETLIST_MAX_BYTES))
    except (Rejected, ValueError):
        nl = {}
    off = nl.get("offprocess_components") or []
    if off:
        raise Rejected("The netlist contains components outside the EBeam process (%s; model_source: %s): siepic_sim only simulates components that have a PDK compact model; simulate these with a theory-model stage" % (", ".join(off), THEORY), "offprocess_device")
    lam = {k: v for k, v in (("lambda_min_nm", a.lambda_min_nm), ("lambda_max_nm", a.lambda_max_nm), ("n_points", a.n_points)) if v is not None}
    if ("lambda_min_nm" in lam) != ("lambda_max_nm" in lam) or (lam.get("lambda_min_nm") is not None and lam["lambda_min_nm"] >= lam["lambda_max_nm"]):
        raise Rejected("lambda_min_nm and lambda_max_nm must be given together, with min < max", "bad_wavelength")
    res = run_runner("run_sim.py", dict(lam, netlist=spi, out_npz=os.path.join(st.dir, "sparams.npz"), lut_exact=bool(a.lut_exact)), work, a.timeout_s)
    st.add("sparams.npz")
    st.save_json("sparams.json", dict(res, pdk=info, netlist=rel, netlist_sha256=_sha256_bytes(data), model_source="SiEPIC EBeam PDK (opics_ebeam)"))
    st.metrics.update(wavelength_range_nm=res["wavelength_range_nm"], n_points=res["n_points"], n_ports=res["n_ports"], model_set=res["model_set"], engine=res["engine"],
                      pairs={k: {f: v[f] for f in ("max_db", "min_db", "at_1550nm_db")} for k, v in res["pairs"].items()}, lut_mode=res.get("lut_mode"), verdict="pass")
    return "%d points %g-%g nm, %d ports" % (res["n_points"], res["wavelength_range_nm"][0], res["wavelength_range_nm"][1], res["n_ports"])


STAGES = {"example_ring": stage_example_ring, "siepic_drc": stage_drc, "siepic_verify": stage_verify, "siepic_netlist": stage_netlist, "siepic_sim": stage_sim}
_NUM = lambda s: float(s)  # noqa: E731


def parser(stage):
    ap = argparse.ArgumentParser(prog=stage, description=__doc__.split("\n")[0])
    ap.add_argument("--run", required=True, help="run directory")
    ap.add_argument("--chip", help="chip name in chips.json; by default the only siepic-ebeam chip, if there is exactly one")
    ap.add_argument("--timeout-s", type=int, default=600, help="runner timeout (seconds)")
    if stage == "example_ring":
        ap.add_argument("--r-um", dest="r_um", type=_NUM, help="ring radius in um, %g-%g (default 10)" % (RING_R_MIN_UM, RING_R_MAX_UM))
        ap.add_argument("--g-um", dest="g_um", type=_NUM, help="coupling gap between ring and bus in um, %g-%g (default 0.2)" % (RING_G_MIN_UM, RING_G_MAX_UM))
    elif stage == "siepic_sim":
        ap.add_argument("--netlist", help="the .spi netlist in the run directory; by default the output of siepic_netlist in the same run")
        ap.add_argument("--lambda-min-nm", dest="lambda_min_nm", type=_NUM)
        ap.add_argument("--lambda-max-nm", dest="lambda_max_nm", type=_NUM)
        ap.add_argument("--n-points", dest="n_points", type=int)
        ap.add_argument("--lut-exact", dest="lut_exact", action="store_true", default=None,
                        help="exact lookup of the half-ring coupler by (r, g, ...), rejected if there is no such data point; by default SiEPIC's lookup is kept (it always takes the last table entry, independent of r and g)")
    else:
        ap.add_argument("--gds", required=True, help="the layout (GDS / OAS) in the run directory")
        ap.add_argument("--cell", help="top cell name (required when the layout has several top cells)")
        if stage == "siepic_drc":
            ap.add_argument("--offprocess-cells", dest="offprocess_cells", help="off-process device cell names (comma-separated): DRC does not check their geometry, only their ports and device outline are kept")
        if stage == "siepic_netlist":
            ap.add_argument("--opt-in", dest="opt_in", help="full opt_in label text (required when the layout has several)")
    return ap


def run_stage(stage, a):
    t0 = time.time()
    run = runlog.Run.open(a.run, name=stage.replace("_", "-"), target="photonic/" + stage)
    params = {k: v for k, v in vars(a).items() if k not in ("run", "timeout_s") and v is not None}
    given = {"gds": a.gds} if hasattr(a, "gds") else {"netlist": a.netlist} if getattr(a, "netlist", None) else {}
    with run.stage(stage, params=params, given=given) as st:
        st.metrics.update(scope_note=GEN_NOTE if stage == "example_ring" else SCOPE_NOTE, verdict=None)
        try:
            info = pdk_info()
        except Rejected as e:
            st.metrics.update(error_code=e.code, error=str(e))
            raise
        st.metrics.update(pdk=info["pdk"], pdk_digest=info["pdk_digest"], pdk_audit=info["pdk_audit"], pdk_wheel=info["wheel"], pdk_wheel_sha256=info["wheel_sha256"],
                          prune_rules_sha256=info["prune_rules_sha256"])
        with tempfile.TemporaryDirectory(prefix="siepic-", dir=os.environ.get("TMPDIR")) as work:
            try:
                msg = STAGES[stage](st, a, info, work)
            except Rejected as e:
                st.metrics.update(error_code=e.code, error=str(e))
                raise
            except RuntimeError as e:
                st.metrics.update(error_code="runner_failed", error=str(e))
                raise
        st.metrics.update(wall_s=round(time.time() - t0, 2))
        print("%s: %s" % (stage, msg))


def main(stage, argv=None):
    a = parser(stage).parse_args(argv)
    try:
        run_stage(stage, a)
    except (runlog.StageRefused, ) as e:
        raise e.exit()
    except (Rejected, roots.RootsError) as e:
        print("%s: %s" % (stage, e), file=sys.stderr)
        return 2
    except RuntimeError as e:
        print("%s: %s" % (stage, e), file=sys.stderr)
        return 1
    return 0
