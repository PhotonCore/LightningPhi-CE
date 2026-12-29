#!/usr/bin/env python3
"""流程环节 siepic_drc / siepic_verify / siepic_netlist / siepic_sim（pic/common/siepic/；设计稿 docs/design/pdk-selection-and-siepic.md §5.2、§5.3）。

追溯（验收项 → 用例）：
  注册：四环节 container、photonic、pdk=[siepic-ebeam]、镜像映射、产物 kind、依赖、tool_manifest（driver + pdk）、stage_run、process_rules 依赖工艺     test_registry
  预检：pdk != siepic-ebeam 的芯片拒绝并说明原因（环节不启动、没有 stage.json），没有 chips.json 不拦，只有一颗 EBeam 芯片自动取它           test_pdk_refusal / test_preflight_in_run
  过期：stage.json 带 process_digest，换 PDK 后判过期                                                                                     test_process_digest
  GPL 边界：驱动不 import klayout / pya / SiEPIC，只经文件与子进程                                                                         test_gpl_boundary
  runner 错误映射：QMessageBox 的 AttributeError → 可读错误；退出码 3 → 环节 failed + 退出码 2；崩溃 → 退出码 1                           test_error_mapping
  PDK 一致性：/pdk 子集 tree_digest 与登记不一致 / 没挂载 → 拒绝（自检开关除外且如实记 skipped）                                           test_pdk_audit
  真跑（photonic-analog 镜像 + /pdk/siepic-ebeam 挂载；没有则 SKIP）：
    MZI 全链：DRC 0 / verify 0 且连通 / 8 器件 342.091 µm / sim 的 1550 nm 与峰值；与 opics_ebeam API 手搭同电路对拍（最大 ≤ 0.5 dB、rms ≤ 0.1 dB）   test_real_mzi_chain
    DRC 违规例（Si_width / Boundary 各 1，status 仍 ok、verdict fail）与 verify 违规例（Disconnected pin）                                      test_real_violations
    环（ebeam_dc_halfring_straight 别名）：drc / verify / netlist / sim 全过，4 端口                                                          test_real_ring
    版图前置条件：缺 opt_in、带 DFT 标签、cell 不存在 → 退出码 2 + 可读原因                                                                 test_real_preconditions
    sim 的波长范围参数、sparams.json 接口、离线 + 只读根下可跑（不写镜像里的包）                                                              test_real_sim_interface
用例是普通 test_* 函数：`PYTHONNOUSERSITE=1 python3 test/common/photonics_siepic.py`。真跑要在 photonic-analog 镜像里（/photonics/venv 装了 siepic）且 /pdk/siepic-ebeam 已挂载
（或 EPDA_SIEPIC_PDK_DIR 指向同一份子集）。
"""
import atexit
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common", "sandbox"))
import flow_stages as FS  # noqa: E402
try:        # 工艺快照 / PDK 门禁是完整仓里的可缺省部分；源码发行版没有，相关用例跳过
    import chips  # noqa: E402
    import process_check as PC  # noqa: E402
except ImportError:
    chips = PC = None
import roots  # noqa: E402
import runlog  # noqa: E402

SIEPIC = os.path.join(ROOT, "pic", "common", "siepic")
IDS = ("siepic_drc", "siepic_verify", "siepic_netlist", "siepic_sim")
VENV_PY = "/photonics/venv/bin/python" if os.path.isfile("/photonics/venv/bin/python") else sys.executable
PDK_DIR = os.environ.get("EPDA_SIEPIC_PDK_DIR", "/pdk/siepic-ebeam")
_CLEAN = []
_BAD = []


class Skip(Exception):
    pass


@atexit.register
def _cleanup():
    for p in _CLEAN:
        shutil.rmtree(p, ignore_errors=True)


def ok(cond, name, why=""):
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)[:600]))
    if not cond:
        _BAD.append(name)


def tmp(prefix="siepic_t_"):
    d = tempfile.mkdtemp(prefix=prefix)
    _CLEAN.append(d)
    return d


def _stage(sid):
    return next(s for s in FS.load() if s["id"] == sid)


# ---------------------------------------------------------------- 注册

def test_registry():
    print("== 注册表 / 清单 / 镜像映射")
    doc = FS.load_doc()
    ok(not FS.validate(doc), "flow-stages.json 校验通过", FS.validate(doc))
    for sid in IDS:
        s = _stage(sid)
        ok(s["env"] == "container" and s["domain"] == "photonic" and s["pdk"] == ["siepic-ebeam"] and not s["needs_design"], "%s：container / photonic / pdk / 不要设计点" % sid)
        ok(all(o["kind"] in doc["artifacts"] for o in s["outputs"]) and all(i["kind"] in doc["artifacts"] for i in s["inputs"]), "%s：输入输出 kind 都登记" % sid)
        ok(all(f.startswith(("drc.", "verify.", "netlist.", "sparams.")) for f in (o["file"] for o in s["outputs"])), "%s：输出文件名" % sid)
    ok(doc["artifacts"]["siepic_layout"]["origin"] == "user", "版图是用户给的输入（origin=user）")
    ok(_stage("siepic_sim")["after"] == ["siepic_netlist"] and all(_stage(i)["after"] == [] for i in IDS[:3]), "依赖：sim 在 netlist 之后，其余只要 GDS")
    if not os.path.isfile(os.path.join(ROOT, "release", "inventory.json")):
        print("  [SKIP] 发布清单 / 工具清单 / 自检声明 / 工艺依赖相关断言：没有发布部分")
        bad = copy_doc(doc)
        bad["stages"][-1]["pdk"] = []
        ok(any("pdk" in x for x in FS.validate(bad)), "pdk 为空数组 → 注册表校验拒绝")
        for i in IDS:
            ok(os.path.isfile(os.path.join(ROOT, "pic", "common", i + ".py")), "%s 的命令脚本在仓库里" % i)
        return
    inv = json.load(open(os.path.join(ROOT, "release", "inventory.json"), encoding="utf-8"))
    ok(all(inv["stage_images"].get(i) == "epda-tool-photonic-analog" for i in IDS), "stage_images → epda-tool-photonic-analog（同 pic_layout）")
    man = json.load(open(os.path.join(ROOT, "scripts", "common", "sandbox", "tool_manifest.json"), encoding="utf-8"))
    ok(all(man["tools"][i]["class"] == "driver" and man["tools"][i]["stage"] == i and man["tools"][i]["pdk"] == ["siepic-ebeam"] for i in IDS), "tool_manifest：driver + pdk=siepic-ebeam（挂 /pdk/siepic-ebeam）")
    import stage_run
    ok(all(i in stage_run.STAGES for i in IDS), "stage_run.STAGES 含四环节")
    ok(all(PC.dependent(i) for i in IDS), "process_rules：四环节依赖工艺（记 process_digest）")
    for i in IDS:
        ok(os.path.isfile(os.path.join(ROOT, "pic", "common", i + ".py")), "%s 的命令脚本在仓库里" % i)
    sc = json.load(open(os.path.join(ROOT, "release", "stage_selfchecks.json"), encoding="utf-8"))["stages"]
    ok(all(i in sc for i in IDS), "四环节都有 selfcheck 声明")
    bad = copy_doc(doc)
    bad["stages"][-1]["pdk"] = []
    ok(any("pdk" in x for x in FS.validate(bad)), "pdk 为空数组 → 注册表校验拒绝")


def copy_doc(doc):
    return json.loads(json.dumps(doc))


# ---------------------------------------------------------------- 预检

def _snap(*chips_):
    cs = {}
    for name, pdk in chips_:
        cs[name] = {"pdk": pdk, "variant": None, "allow": {}, "pdk_digest": None, "digest": None, "source": "legacy", "confirmed": False, "hand_edited": False, "stale": False}
    return {"schema": 1, "chips": cs, "errors": [], "warnings": []}


def test_pdk_refusal():
    if chips is None or PC is None:
        raise Skip("没有工艺快照 / PDK 门禁模块")
    print("== 工艺预检（process_check.pdk_refusal）")
    S = ["siepic-ebeam"]
    ok(PC.pdk_refusal(S, None) == (None, None), "没有快照（没有 chips.json）：不拦")
    why, chip = PC.pdk_refusal(S, _snap(("afe", "sky130A")))
    ok(why and "sky130A" in why and "siepic-ebeam" in why and chip is None, "只有 sky130A 芯片：拒绝并点名现有工艺与所需工艺", why)
    why, chip = PC.pdk_refusal(S, _snap(("afe", "sky130A")), "afe")
    ok(why and "afe" in why and "sky130A" in why, "指定芯片 afe（sky130A）：拒绝", why)
    ok(PC.pdk_refusal(S, _snap(("afe", "sky130A"), ("pic", "siepic-ebeam")), "pic") == (None, "pic"), "指定 EBeam 芯片：通过")
    ok(PC.pdk_refusal(S, _snap(("afe", "sky130A"), ("pic", "siepic-ebeam"))) == (None, "pic"), "没指定且只有一颗 EBeam 芯片：自动取它")
    why, _ = PC.pdk_refusal(S, _snap(("a", "siepic-ebeam"), ("b", "siepic-ebeam")))
    ok(why and "chip" in why and "siepic-ebeam" in why, "多颗 EBeam 芯片没指定：要求指定", why)
    why, _ = PC.pdk_refusal(S, _snap(("a", "siepic-ebeam")), "zz")
    ok(why and "zz" in why, "芯片名不在配置里：拒绝", why)
    sn = _snap(("a", "siepic-ebeam"))
    sn["errors"] = ["chips.json: bad"]
    why, _ = PC.pdk_refusal(S, sn)
    ok(why and "chips.json" in why, "配置有错误：拒绝（不带着错误配置继续）", why)
    ok(PC.pdk_refusal(S, {"schema": 1, "chips": {}, "errors": [], "warnings": []}) == (None, None), "chips.json 里没有芯片：不拦")


def _workspace(chips_doc):
    ws = os.path.realpath(tmp("siepic_ws_"))
    os.makedirs(os.path.join(ws, "runs"))
    if chips_doc is not None:
        with open(os.path.join(ws, "chips.json"), "w") as f:
            json.dump(chips_doc, f)
    return ws


def _with_ws(ws, fn):
    old = os.environ.get("ACCEL_WORKSPACE")
    os.environ["ACCEL_WORKSPACE"] = ws
    try:
        return fn()
    finally:
        if old is None:
            os.environ.pop("ACCEL_WORKSPACE", None)
        else:
            os.environ["ACCEL_WORKSPACE"] = old


def _begin(ws, sid, params, given):
    run = runlog.Run.open(os.path.join(ws, "runs", "r1"), name="t")
    st = run.get(sid)
    st.begin(params, given=given)
    return run, st


def test_preflight_in_run():
    if chips is None or PC is None:
        raise Skip("没有工艺快照 / PDK 门禁模块")
    print("== 预检接进 runlog.Stage.begin")
    two = {"schema": 1, "chips": [{"name": "afe", "kind": "analog", "pdk": "sky130A", "paths": ["afe/**"]},
                                  {"name": "ph", "kind": "pic", "pdk": "siepic-ebeam", "paths": ["ph/**"]}]}
    ws = _workspace(two)

    def refused():
        try:
            _begin(ws, "siepic_drc", {"chip": "afe"}, {"gds": "in/x.gds"})
        except runlog.ProcessRefused as e:
            return e
    e = _with_ws(ws, refused)
    ok(e is not None and e.payload["code"] == "pdk_not_supported" and "sky130A" in e.payload["reason"] and e.payload["supported"] == ["siepic-ebeam"], "sky130A 芯片 → ProcessRefused（结构化 payload 带原因）", e and e.payload)
    ok(not os.path.exists(os.path.join(ws, "runs", "r1", "siepic_drc", "stage.json")), "拒绝后没有 stage.json（环节没启动）")
    ev = open(os.path.join(ws, "runs", "r1", "events.jsonl")).read()
    ok('"code": "pdk_not_supported"' in ev, "events.jsonl 记 stage_refused", ev[-300:])
    ok(e.exit().code == 2, "命令行退出码 2")
    run, st = _with_ws(ws, lambda: _begin(ws, "siepic_drc", {}, {"gds": "in/x.gds"}))
    ok(st.params.get("chip") == "ph", "没写 chip：自动取唯一的 EBeam 芯片 ph", st.params)
    ok(isinstance(st.process_digest, str) and len(st.process_digest) == 64, "stage.json 带 process_digest", st.process_digest)
    old = st.process_digest
    run.get("siepic_drc").end("ok")
    ok(PC.stale_stages(os.path.join(ws, "runs", "r1"), ws) == {}, "配置没变：不判过期（不传能力表时 stale_stages 自取，与环节记摘要时同口径）")
    # 换 PDK：该芯片改成 sky130A → 过期判定
    chg = json.loads(json.dumps(two))
    chg["chips"][1]["pdk"] = "sky130A"
    with open(os.path.join(ws, "chips.json"), "w") as f:
        json.dump(chg, f)
    stale = PC.stale_stages(os.path.join(ws, "runs", "r1"), ws)
    ok("siepic_drc" in stale and stale["siepic_drc"]["own"], "换 PDK 后 siepic_drc 判过期（工艺已变，结论过期）", stale)
    # 只有 sky130A 芯片、不指定
    ws2 = _workspace({"schema": 1, "chips": [{"name": "afe", "kind": "analog", "pdk": "sky130A", "paths": ["afe/**"]}]})
    e2 = _with_ws(ws2, lambda: _try_refuse(ws2))
    ok(e2 is not None and "sky130A" in e2.payload["reason"], "没有 EBeam 芯片：拒绝并列出现有工艺", e2 and e2.payload)
    # 没有 chips.json：不拦
    ws3 = _workspace(None)
    r3, s3 = _with_ws(ws3, lambda: _begin(ws3, "siepic_sim", {}, {"netlist": "a/b.spi"}))
    ok(s3.status == "running" and s3.process_digest is None, "没有 chips.json：不拦、不记 process_digest")


def _try_refuse(ws):
    try:
        _begin(ws, "siepic_netlist", {}, {"gds": "in/x.gds"})
    except runlog.ProcessRefused as e:
        return e


def test_process_digest():
    if chips is None or PC is None:
        raise Skip("没有工艺快照 / PDK 门禁模块")
    print("== process_digest 随工艺变化（同上，直接比摘要）")
    caps = chips.load_capabilities()
    a = PC.stage_digest(chips.build_snapshot({"schema": 1, "chips": [{"name": "ph", "kind": "pic", "pdk": "siepic-ebeam", "paths": ["p"], "note": None}]}, capabilities=caps), "ph", caps)
    b = PC.stage_digest(chips.build_snapshot({"schema": 1, "chips": [{"name": "ph", "kind": "pic", "pdk": "sky130A", "paths": ["p"], "note": None}]}, capabilities=caps), "ph", caps)
    ok(a and b and a != b, "siepic-ebeam 与 sky130A 的摘要不同")


# ---------------------------------------------------------------- GPL 边界 / 错误映射 / PDK 一致性

def test_gpl_boundary():
    print("== GPL 边界：驱动不加载 KLayout / SiEPIC")
    src = open(os.path.join(SIEPIC, "driver.py"), encoding="utf-8").read()
    code = "\n".join(re.sub(r"#.*$", "", ln) for ln in src.splitlines())
    code = re.sub(r'"""(?:.|\n)*?"""', "", code)
    ok(not re.search(r"^\s*(import|from)\s+(pya|klayout|SiEPIC|siepic|siepic_ebeam_pdk|opics)\b", code, re.M), "driver.py 没有 import pya / klayout / SiEPIC / opics")
    for n in ("siepic_drc.py", "siepic_verify.py", "siepic_netlist.py", "siepic_sim.py"):
        s = open(os.path.join(ROOT, "pic", "common", n), encoding="utf-8").read()
        ok(not re.search(r"^\s*(import|from)\s+(pya|klayout|SiEPIC)\b", s, re.M), "%s 只转调 driver" % n)
    ok(os.path.isfile(os.path.join(SIEPIC, "run_drc.py")) and "klayout" in open(os.path.join(SIEPIC, "run_drc.py")).read(), "KLayout 只在 runner 子进程里（run_*.py）")


def _fake_python(d, body):
    """假解释器：被当作 `python runner.py <json>` 调用，body 是 python 源码（argv[2] = JSON 参数）。"""
    p = os.path.join(d, "fakepy")
    with open(p, "w") as f:
        f.write("#!%s\nimport json, sys\na = json.loads(sys.argv[2])\n%s\n" % (sys.executable, body))
    os.chmod(p, 0o755)
    return p


def _drive(stage, extra, env):
    d = tmp("siepic_drv_")
    run = os.path.join(d, "run")
    os.makedirs(os.path.join(run, "in"))
    open(os.path.join(run, "in", "a.gds"), "wb").write(b"\x00\x06\x00\x02\x00\x07")
    e = dict(os.environ, PYTHONNOUSERSITE="1", **env)
    e.pop("ACCEL_WORKSPACE", None)
    p = subprocess.run([sys.executable, os.path.join(ROOT, "pic", "common", stage + ".py"), "--run", run] + extra, capture_output=True, text=True, cwd=ROOT, env=e)
    sj = os.path.join(run, stage, "stage.json")
    return p, (json.load(open(sj)) if os.path.exists(sj) else None), run


def test_error_mapping():
    print("== runner 错误映射")
    sys.path.insert(0, SIEPIC)
    import rt
    res = tmp("siepic_rt_")
    out = os.path.join(res, "r.json")
    sys.argv = ["x", json.dumps({"result": out})]

    def boom_qmb(a):
        raise AttributeError("module 'pya' has no attribute 'QMessageBox'")

    def boom_attr(a):
        raise AttributeError("other")
    rc = rt.main(boom_qmb)
    j = json.load(open(out))
    ok(rc == 3 and j["error"]["code"] == "layout_precondition" and "opt_in" in j["error"]["message"] and "DFT" in j["error"]["message"], "QMessageBox 的 AttributeError → 版图前置条件错误（退出码 3）", j)
    rc = rt.main(boom_attr)
    ok(rc == 1 and json.load(open(out))["error"]["code"] == "siepic_internal", "其它 AttributeError → siepic_internal（退出码 1）")

    def user(a):
        raise rt.UserError("x_code", "可读原因")
    rc = rt.main(user)
    ok(rc == 3 and json.load(open(out))["error"] == {"code": "x_code", "message": "可读原因"}, "UserError 原样落盘")
    # 驱动：退出码 3 → failed + 退出码 2；崩溃 → 退出码 1；没有结果文件 → 1
    d = tmp("siepic_fp_")
    env = {"EPDA_SIEPIC_SELFCHECK": "1", "EPDA_SIEPIC_PDK_DIR": os.path.join(d, "nomount")}
    py3 = _fake_python(d, 'json.dump({"error": {"code": "opt_in_missing", "message": "版图缺 opt_in 标签"}}, open(a["result"], "w")); sys.exit(3)')
    p, sj, _ = _drive("siepic_netlist", ["--gds", "in/a.gds"], dict(env, EPDA_SIEPIC_PYTHON=py3))
    ok(p.returncode == 2 and sj and sj["status"] == "failed" and sj["metrics"]["error_code"] == "opt_in_missing" and "版图缺 opt_in" in p.stderr, "runner 退出码 3 → 环节 failed、退出码 2、原因进 metrics 与 stderr", (p.returncode, p.stderr[-300:], sj))
    py1 = _fake_python(d, 'json.dump({"error": {"code": "siepic_internal", "message": "boom"}}, open(a["result"], "w")); sys.exit(1)')
    p, sj, _ = _drive("siepic_netlist", ["--gds", "in/a.gds"], dict(env, EPDA_SIEPIC_PYTHON=py1))
    ok(p.returncode == 1 and sj["status"] == "failed" and sj["metrics"]["error_code"] == "runner_failed", "runner 崩溃 → 退出码 1", (p.returncode, p.stderr[-300:]))
    pyn = _fake_python(d, "sys.exit(0)")
    p, sj, _ = _drive("siepic_verify", ["--gds", "in/a.gds"], dict(env, EPDA_SIEPIC_PYTHON=pyn))
    ok(p.returncode == 1 and "produced no result" in p.stderr, "runner 没写结果文件 → 退出码 1", p.stderr[-300:])
    # 输入校验
    p, sj, _ = _drive("siepic_drc", ["--gds", "in/none.gds"], dict(env, EPDA_SIEPIC_PYTHON=pyn))
    ok(p.returncode == 2 and "No file" in p.stderr, "输入文件不存在 → 退出码 2", p.stderr[-300:])
    p, sj, _ = _drive("siepic_drc", ["--gds", "../x.gds"], dict(env, EPDA_SIEPIC_PYTHON=pyn))
    ok(p.returncode == 2 and ("path" in p.stderr or "pattern" in p.stderr or "file" in p.stderr), "输入路径带 .. → 退出码 2", p.stderr[-300:])
    p, sj, _ = _drive("siepic_sim", [], dict(env, EPDA_SIEPIC_PYTHON=pyn))
    ok(p.returncode == 2, "没有 siepic_netlist 产出也没给 netlist → 预检拒绝（退出码 2，缺输入）", (p.returncode, p.stderr[-300:]))


def test_pdk_audit():
    if chips is None or PC is None:
        raise Skip("没有工艺快照 / PDK 门禁模块")
    print("== /pdk 子集与登记一致才跑")
    d = tmp("siepic_pdk_")
    py = _fake_python(d, 'json.dump({"top_cell": "t", "errors_total": 0, "by_category": [], "components": 1, "connectivity_ok": True, "component_names": []}, open(a["result"], "w"))')
    # 没挂载、没有自检开关 → 拒绝
    p, sj, _ = _drive("siepic_verify", ["--gds", "in/a.gds"], {"EPDA_SIEPIC_PYTHON": py, "EPDA_SIEPIC_PDK_DIR": os.path.join(d, "nomount")})
    ok(p.returncode == 2 and sj["metrics"]["error_code"] == "pdk_not_mounted", "没有挂载 PDK → 拒绝（pdk_not_mounted）", (p.stderr[-300:], sj))
    # 挂载但内容不是登记的那份 → 拒绝
    wrong = os.path.join(d, "wrong")
    os.makedirs(os.path.join(wrong, "drc"))
    open(os.path.join(wrong, "drc", "x.lydrc"), "w").write("x")
    p, sj, _ = _drive("siepic_verify", ["--gds", "in/a.gds"], {"EPDA_SIEPIC_PYTHON": py, "EPDA_SIEPIC_PDK_DIR": wrong})
    ok(p.returncode == 2 and sj["metrics"]["error_code"] == "pdk_digest_mismatch" and "does not match the registered" in p.stderr, "挂载内容与登记的 tree_digest 不一致 → 拒绝（pdk_digest_mismatch）", (p.stderr[-300:], sj))
    # 自检开关：允许缺挂载，且如实记
    p, sj, _ = _drive("siepic_verify", ["--gds", "in/a.gds"], {"EPDA_SIEPIC_PYTHON": py, "EPDA_SIEPIC_PDK_DIR": os.path.join(d, "nomount"), "EPDA_SIEPIC_SELFCHECK": "1"})
    ok(p.returncode == 0 and sj["metrics"]["pdk_digest"] is None and "skipped" in sj["metrics"]["pdk_audit"], "自检开关：缺挂载放行，metrics 如实记 pdk_audit=skipped、pdk_digest=null", (p.stderr[-300:], sj and sj["metrics"]))
    # 真挂载（有的话）：digest 与登记一致
    if os.path.isdir(PDK_DIR):
        p, sj, _ = _drive("siepic_verify", ["--gds", "in/a.gds"], {"EPDA_SIEPIC_PYTHON": py, "EPDA_SIEPIC_PDK_DIR": PDK_DIR})
        reg = [e for e in json.load(open(os.path.join(ROOT, "scripts/common/sandbox/pdk_registry.json")))["pdks"] if e["id"] == "siepic-ebeam"][0]
        ok(p.returncode == 0 and sj["metrics"]["pdk_digest"] == reg["tree_digest"] and sj["metrics"]["pdk_wheel_sha256"] == "5da3cd67c271661eb02e976127e82793bf889fdbae39f40734845d58b646ce51", "真挂载：pdk_digest = 登记值，wheel sha256 带出", (p.stderr[-300:], sj and sj["metrics"]))


# ---------------------------------------------------------------- 真跑

def _has_pdk_gate():
    try:
        import pdk_policy  # noqa: F401
        return True
    except ImportError:
        return False


def _real_ok():
    gated = _has_pdk_gate()      # 有 PDK 门禁的完整仓要挂载的 /pdk 子集；源码发行版靠环境里装的 PDK 包
    if (gated and VENV_PY == sys.executable) or (gated and not os.path.isdir(PDK_DIR)):
        raise Skip("要在 photonic-analog 镜像里跑（%s 与 %s 都要有）" % (VENV_PY, PDK_DIR))
    r = subprocess.run([VENV_PY, "-c", "import siepic_ebeam_pdk, SiEPIC, opics"], capture_output=True, text=True)
    if r.returncode:
        raise Skip("镜像里 siepic 不可 import：%s" % r.stderr[-200:])


_FIX = {}


def _fixture(kind):
    """生成示例版图到共享目录（同一份复制进各个运行目录）；返回路径。"""
    _real_ok()
    if kind not in _FIX:
        d = tmp("siepic_fx_")
        out = os.path.join(d, kind + ".gds")
        if kind == "ring":
            cmd = [VENV_PY, os.path.join(SIEPIC, "example_ring.py"), out]
        else:
            cmd = [VENV_PY, os.path.join(SIEPIC, "example_mzi.py"), out, "--variant", kind]
        r = subprocess.run(cmd, capture_output=True, text=True, env=dict(os.environ, PYTHONNOUSERSITE="1"))
        assert os.path.isfile(out), (cmd, r.stderr[-500:])
        _FIX[kind] = out
    return _FIX[kind]


def _real(stage, run, extra, ws=""):
    p = subprocess.run([sys.executable, os.path.join(ROOT, "pic", "common", stage + ".py"), "--run", run] + extra, capture_output=True, text=True, cwd=ROOT,
                       env=dict(os.environ, PYTHONNOUSERSITE="1", EPDA_SIEPIC_PDK_DIR=PDK_DIR, ACCEL_WORKSPACE=ws))
    sj = os.path.join(run, stage, "stage.json")
    return p, (json.load(open(sj)) if os.path.exists(sj) else None)


def _run_dir(kind):
    run = os.path.join(tmp("siepic_run_"), "run")
    os.makedirs(os.path.join(run, "in"))
    shutil.copy(_fixture(kind), os.path.join(run, "in", "x.gds"))
    return run


_PKG_NPZ = {}


def _pkg_npz():
    pkg = subprocess.run([VENV_PY, "-c", "import importlib.util as u;print(u.find_spec('siepic_ebeam_pdk').submodule_search_locations[0])"], capture_output=True, text=True).stdout.strip().splitlines()[-1]
    return sorted(os.path.join(dp, f) for dp, _, fs in os.walk(pkg) for f in fs if f.endswith(".npz"))


def test_real_mzi_chain():
    print("== 真跑：MZI 全链（drc → verify → netlist → sim）")
    _real_ok()
    _PKG_NPZ["before"] = _pkg_npz()
    run = _run_dir("ok")
    p, s = _real("siepic_drc", run, ["--gds", "in/x.gds"])
    ok(p.returncode == 0 and s["status"] == "ok" and s["metrics"]["violations_total"] == 0 and s["metrics"]["verdict"] == "pass", "drc：0 违规", (p.stderr[-300:], s and s["metrics"]))
    ok(s["metrics"]["pdk_digest"] and s["metrics"]["rules_sha"] and "not foundry sign-off" in s["metrics"]["scope"] and s["metrics"]["top_cell"] == "EBeam_Example_MZI", "drc：pdk_digest / rules_sha / top_cell / 口径写明不是签核")
    ok(os.path.isfile(os.path.join(run, "siepic_drc", "drc.lyrdb")) and os.path.isfile(os.path.join(run, "siepic_drc", "drc.json")), "drc：drc.lyrdb + drc.json")
    p, s = _real("siepic_verify", run, ["--gds", "in/x.gds"])
    ok(p.returncode == 0 and s["metrics"]["errors_total"] == 0 and s["metrics"]["connectivity_ok"] and s["metrics"]["components"] == 8, "verify：0 错误、连通、8 器件", (p.stderr[-300:], s and s["metrics"]))
    p, s = _real("siepic_netlist", run, ["--gds", "in/x.gds"])
    m = s["metrics"]
    ok(p.returncode == 0 and m["n_components"] == 8 and m["n_nets"] == 8 and abs(m["total_wg_length_um"] - 342.091) < 0.01 and not m["offprocess_components"] and m["model_source"] is None,
       "netlist：8 器件 / 8 网络 / 总波导长 342.091 µm，无工艺外器件", (p.stderr[-300:], m))
    nl = json.load(open(os.path.join(run, "siepic_netlist", "netlist.json")))
    ok(all(c["in_pdk"] and c["model_source"].startswith("SiEPIC EBeam PDK") for c in nl["components"]), "netlist.json：每个器件带 in_pdk / model_source")
    p, s = _real("siepic_sim", run, [])
    m = s["metrics"]
    ok(p.returncode == 0 and m["engine"] == "opics" and m["n_ports"] == 2 and m["wavelength_range_nm"][0] < 1500.5 and m["wavelength_range_nm"][1] > 1600, "sim：opics、2 端口、1499–1601 nm", (p.stderr[-300:], m))
    t1550 = m["pairs"]["S_1_0"]["at_1550nm_db"]
    ok(abs(t1550 - (-24.46)) < 0.1 and abs(m["pairs"]["S_1_0"]["max_db"] - (-4.70)) < 0.05, "sim：1550 nm 透射 −24.46 dB、峰值 −4.70 dB（ 实测）", m["pairs"]["S_1_0"])
    ok(s["inputs_consumed"] and s["inputs_consumed"][0]["stage"] == "siepic_netlist", "sim 的输入登记为上游 siepic_netlist")
    # 对拍：同一电路用 opics_ebeam API 手搭（SiEPIC 自带 test_opics 的写法），在 T > −40 dB 的点上比
    code = r'''
import json, os, sys, numpy as np
sys.path.insert(0, sys.argv[3])
import run_sim
run_sim._writable_pdk(sys.argv[4])   # 与 siepic_sim 同一做法：包复制到可写临时目录（opics 首次仿真要写 .npz 缓存）
import siepic_ebeam_pdk
sys.path.append(os.path.join(os.path.dirname(siepic_ebeam_pdk.__file__), "pymacros"))
from SiEPIC.opics.network import Network
from SiEPIC.opics.globals import C
import opics_ebeam as lib
sp = json.load(open(sys.argv[1])); nl = json.load(open(sys.argv[2]))
lam = np.array(sp["wavelength_nm"]) * 1e-9
a = np.array(sp["pairs"]["S_1_0"]["t_db"])
L = sorted(nl["wg_lengths_um"])[-2:]
net = Network(network_id="b", f=C / lam)
gc1 = net.add_component(lib.GC); y1 = net.add_component(lib.Y)
w1 = net.add_component(lib.ebeam_wg_integral_1550, params=dict(wg_length=L[0] * 1e-6))
w2 = net.add_component(lib.ebeam_wg_integral_1550, params=dict(wg_length=L[1] * 1e-6))
y2 = net.add_component(lib.Y); gc2 = net.add_component(lib.GC)
gc1.set_port_reference(0, "in"); gc2.set_port_reference(0, "out")
net.connect(gc1, 1, y1, 0); net.connect(y1, 1, w1, 0); net.connect(y1, 2, w2, 0)
net.connect(y2, 0, gc2, 1); net.connect(w1, 1, y2, 1); net.connect(w2, 1, y2, 2)
net.simulate_network()
b = np.asarray(net.sim_result.get_data()["S_0_1"], dtype=float)
m = a > -40
d = np.abs(a - b)[m]
print(json.dumps({"n": int(m.sum()), "max": float(d.max()), "rms": float(np.sqrt((d ** 2).mean()))}))
'''
    r = subprocess.run([VENV_PY, "-c", code, os.path.join(run, "siepic_sim", "sparams.json"), os.path.join(run, "siepic_netlist", "netlist.json"), SIEPIC, tmp("siepic_cmp_")],
                       capture_output=True, text=True, env=dict(os.environ, PYTHONNOUSERSITE="1", HOME=tmp("siepic_home_")))
    try:
        cmp_ = json.loads(r.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        cmp_ = None
    print("    对拍：%s" % cmp_)
    ok(cmp_ and cmp_["n"] > 1000 and cmp_["max"] <= 0.5 and cmp_["rms"] <= 0.1, "sim 与 opics_ebeam API 手搭同电路对拍：最大 ≤ 0.5 dB、rms ≤ 0.1 dB", (cmp_, r.stderr[-300:]))


def test_real_violations():
    print("== 真跑：违规例")
    run = _run_dir("drc_bad")
    p, s = _real("siepic_drc", run, ["--gds", "in/x.gds"])
    m = s["metrics"]
    ok(p.returncode == 0 and s["status"] == "ok" and m["violations_total"] == 2 and m["verdict"] == "fail" and {r["rule"]: r["count"] for r in m["by_rule"]} == {"Si_width": 1, "Boundary": 1},
       "DRC 违规例：Si_width 1 + Boundary 1，status 仍 ok（只记不挡）、verdict=fail", (p.stderr[-300:], m))
    run = _run_dir("verify_bad")
    p, s = _real("siepic_verify", run, ["--gds", "in/x.gds"])
    m = s["metrics"]
    ok(p.returncode == 0 and m["errors_total"] > 0 and not m["connectivity_ok"] and any("Disconnected pin" in c["category"] for c in m["by_category"]) and m["verdict"] == "fail",
       "verify 违规例：Disconnected pin、connectivity_ok=false", (p.stderr[-300:], m))
    # DRC：不存在的工艺外器件单元名 → 退出码 2
    p, s = _real("siepic_drc", _run_dir("ok"), ["--gds", "in/x.gds", "--offprocess-cells", "no_such_cell"])
    ok(p.returncode == 2 and s["metrics"]["error_code"] == "cell_not_found", "offprocess_cells 里的单元不在版图 → 退出码 2", (p.returncode, p.stderr[-300:]))
    # 工艺外器件：把 GC 单元当作工艺外器件，其几何不报 DRC、其余照常
    p, s = _real("siepic_drc", _run_dir("drc_bad"), ["--gds", "in/x.gds", "--offprocess-cells", "GC_TE_1550_8degOxide_BB"])
    ok(p.returncode == 0 and s["metrics"]["offprocess_cells"] == ["GC_TE_1550_8degOxide_BB"] and s["metrics"]["violations_total"] == 2, "工艺外器件单元被登记；顶层的两处违规仍报（只豁免该单元的几何）", (p.stderr[-300:], s and s["metrics"]))


def test_real_ring():
    print("== 真跑：环（ebeam_dc_halfring_straight 别名）")
    run = _run_dir("ring")
    for st, extra in (("siepic_drc", []), ("siepic_verify", []), ("siepic_netlist", [])):
        p, s = _real(st, run, ["--gds", "in/x.gds"] + extra)
        ok(p.returncode == 0 and s["status"] == "ok", "%s 通过" % st, (p.stderr[-300:], s and s["metrics"]))
    m = s["metrics"]
    ok(m["n_components"] == 10 and abs(m["total_wg_length_um"] - 521.592) < 0.01 and m["opt_in"].startswith("opt_in_TE_1550_device_RingDouble"), "netlist：10 器件、总波导长 521.592 µm、opt_in 取子单元里的标签", m)
    p, s = _real("siepic_sim", run, [])
    ok(p.returncode == 0 and s["metrics"]["n_ports"] == 4 and s["metrics"]["pairs"]["S_0_1"]["max_db"] > -6, "sim：4 端口（halfring 别名生效）", (p.stderr[-400:], s and s["metrics"]))


def test_real_preconditions():
    print("== 真跑：版图前置条件")
    p, s = _real("siepic_netlist", _run_dir("no_opt_in"), ["--gds", "in/x.gds"])
    ok(p.returncode == 2 and s["metrics"]["error_code"] == "opt_in_missing" and "opt_in" in p.stderr, "缺 opt_in → 退出码 2 + 可读原因", (p.returncode, p.stderr[-300:]))
    p, s = _real("siepic_netlist", _run_dir("ok"), ["--gds", "in/x.gds", "--opt-in", "opt_in_nope"])
    ok(p.returncode == 2 and s["metrics"]["error_code"] == "opt_in_not_found", "指定的 opt_in 不存在 → 退出码 2", p.stderr[-300:])
    for st in ("siepic_drc", "siepic_verify", "siepic_netlist"):
        p, s = _real(st, _run_dir("dft"), ["--gds", "in/x.gds"])
        ok(p.returncode == 2 and s["metrics"]["error_code"] == "dft_label_unsupported" and "network" in p.stderr, "%s：带 DFT 标签 → 拦截并说明（不让 SiEPIC 运行时 pip install）" % st, (p.returncode, p.stderr[-300:]))
    p, s = _real("siepic_verify", _run_dir("ok"), ["--gds", "in/x.gds", "--cell", "no_such"])
    ok(p.returncode == 2 and s["metrics"]["error_code"] == "cell_not_found", "cell 不存在 → 退出码 2", p.stderr[-300:])


def test_real_workspace_mode():
    if chips is None:
        raise Skip("没有工艺快照模块")
    print("== 真跑：工作区模式（输入走 roots.read_run_input、process.json、process_digest、预检）")
    _real_ok()
    ws = os.path.realpath(tmp("siepic_wsr_"))
    run = os.path.join(ws, "runs", "r1")
    os.makedirs(os.path.join(run, "in"))
    shutil.copy(_fixture("ok"), os.path.join(run, "in", "x.gds"))
    json.dump({"schema": 1, "chips": [{"name": "afe", "kind": "analog", "pdk": "sky130A", "paths": ["afe/**"]},
                                      {"name": "ph", "kind": "pic", "pdk": "siepic-ebeam", "paths": ["ph/**"]}]}, open(os.path.join(ws, "chips.json"), "w"))
    p, s = _real("siepic_drc", run, ["--gds", "in/x.gds", "--chip", "afe"], ws)
    ok(p.returncode == 2 and s is None and "sky130A" in p.stderr and '"code": "pdk_not_supported"' in p.stderr, "芯片 afe（sky130A）→ 预检拒绝、没有 stage.json、退出码 2", (p.returncode, p.stderr[-400:]))
    p, s = _real("siepic_drc", run, ["--gds", "in/x.gds"], ws)
    ok(p.returncode == 0 and s["params"]["chip"] == "ph" and len(s.get("process_digest") or "") == 64 and s["metrics"]["violations_total"] == 0,
       "没写 chip：取唯一的 EBeam 芯片 ph；stage.json 带 process_digest", (p.stderr[-300:], s and (s["params"], s.get("process_digest"))))
    ok(os.path.isfile(os.path.join(run, "process.json")), "运行目录有 process.json 快照")
    os.symlink("/etc/passwd", os.path.join(run, "in", "link.gds"))
    p, s = _real("siepic_verify", run, ["--gds", "in/link.gds"], ws)
    ok(p.returncode == 2 and s["status"] == "failed", "输入是软链接 → 拒绝（不跟软链接）", (p.returncode, p.stderr[-300:]))
    p, s = _real("siepic_netlist", run, ["--gds", "in/x.gds"], ws)
    ok(p.returncode == 0, "netlist 通过", p.stderr[-300:])
    p, s = _real("siepic_sim", run, [], ws)
    ok(p.returncode == 0 and s["params"].get("chip") == "ph" and s["process_digest"], "sim：沿用上游网表、记 chip 与 process_digest", (p.stderr[-300:], s and s["params"]))
    stale = PC.stale_stages(run, ws)
    ok(not stale, "工艺没变：没有过期环节", stale)
    json.dump({"schema": 1, "chips": [{"name": "afe", "kind": "analog", "pdk": "sky130A", "paths": ["afe/**"]},
                                      {"name": "ph", "kind": "pic", "pdk": "gdsfactory-generic", "paths": ["ph/**"]}]}, open(os.path.join(ws, "chips.json"), "w"))
    stale = PC.stale_stages(run, ws)
    ok({"siepic_drc", "siepic_sim"} <= set(stale), "换 PDK 后四环节判过期（sim 经上游连带）", sorted(stale))


def test_real_sim_interface():
    print("== 真跑：sim 接口与离线只读")
    run = _run_dir("ok")
    _real("siepic_netlist", run, ["--gds", "in/x.gds"])
    p, s = _real("siepic_sim", run, ["--lambda-min-nm", "1540", "--lambda-max-nm", "1560", "--n-points", "400"])
    sp = json.load(open(os.path.join(run, "siepic_sim", "sparams.json")))
    ok(p.returncode == 0 and sp["schema"] == "siepic_sparams/1" and sp["n_points"] == 400 and sp["wavelength_range_nm"] == [1540.0, 1560.0], "波长范围 / 点数参数生效", (p.stderr[-300:], sp.get("wavelength_range_nm")))
    ok(len(sp["wavelength_nm"]) == 400 and all(len(v["t_db"]) == 400 for v in sp["pairs"].values()) and {"engine", "model_set", "unit", "n_ports", "pairs", "model_source", "pdk"} <= set(sp), "sparams.json 键与长度一致（接口固定）")
    ok(os.path.getsize(os.path.join(run, "siepic_sim", "sparams.npz")) > 0, "sparams.npz 同时产出")
    p, s = _real("siepic_sim", run, ["--lambda-min-nm", "1560", "--lambda-max-nm", "1540"])
    ok(p.returncode == 2 and s["metrics"]["error_code"] == "bad_wavelength", "min ≥ max → 退出码 2")
    p, s = _real("siepic_sim", run, ["--lambda-min-nm", "1540"])
    ok(p.returncode == 2 and s["metrics"]["error_code"] == "bad_wavelength", "只给一端 → 退出码 2")
    # 工艺外器件：netlist.json 标了工艺外 → sim 拒绝并点名 model_source
    nj = os.path.join(run, "siepic_netlist", "netlist.json")
    j = json.load(open(nj))
    j["offprocess_components"] = ["pn_modulator_bb"]
    json.dump(j, open(nj, "w"))
    p, s = _real("siepic_sim", run, [])
    ok(p.returncode == 2 and s["metrics"]["error_code"] == "offprocess_device" and "theory (not in PDK)" in p.stderr and "pn_modulator_bb" in p.stderr, "网表里有工艺外器件 → sim 拒绝并标 model_source: theory (not in PDK)", (p.returncode, p.stderr[-300:]))
    # 镜像里的包没有被写入缓存：整套真跑前后包内 .npz 清单不变（wheel 自带的不算，新增 / 改动才算）
    after = _pkg_npz()
    ok(after == _PKG_NPZ.get("before", after), "镜像里的 siepic_ebeam_pdk 包没有被写入缓存（.npz 写在临时副本）", sorted(set(after) ^ set(_PKG_NPZ.get("before", after)))[:3])


def main():
    for t in (test_registry, test_pdk_refusal, test_preflight_in_run, test_process_digest, test_gpl_boundary, test_error_mapping, test_pdk_audit,
              test_real_mzi_chain, test_real_violations, test_real_ring, test_real_preconditions, test_real_workspace_mode, test_real_sim_interface):
        try:
            t()
        except Skip as e:
            print("  [SKIP] %s：%s" % (t.__name__, e))
        except Exception as e:  # noqa: BLE001
            import traceback
            traceback.print_exc()
            ok(False, "%s 抛异常" % t.__name__, e)
    print("\nALL OK" if not _BAD else "\nFAILED: %d\n  %s" % (len(_BAD), "\n  ".join(_BAD)))
    return 1 if _BAD else 0


if __name__ == "__main__":
    sys.exit(main())
