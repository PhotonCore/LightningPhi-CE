#!/usr/bin/env python3
"""单环示例的注册表环节 example_ring：经 stage_tools（MCP 工具层同一入口）真实跑通一条链，不再手工放 GDS。

    python3 -I test/common/ce_ring_stage_chain.py

链：run_example_ring → run_siepic_drc → run_siepic_verify → run_siepic_netlist → run_siepic_sim（同一运行号；后三个的 gds 参数直接填 run_example_ring 返回里的 ring.gds 路径）。
断言：
  1. 注册表：example_ring 无输入、输出 kind 与 siepic_drc / verify / netlist 的 gds 输入同为 siepic_layout；参数 r_um / g_um 带范围与数据点说明；
  2. 缺省参数（r=10、g=0.2）的 ring.gds 与命令行 pic/common/siepic/example_ring.py 出的字节相同（保留原有行为），两次运行字节相同；
  3. 链全过：drc 违规 0、verify 无错且连通、网表 10 个器件、sim 有 ≥ 8 个对齐的谐振；
  4. r_um / g_um 进版图（opt_in 标签与指标），越界参数在起环节前被拒（不建运行目录）；
  5. 缺 klayout 可执行程序 / runner 解释器缺 SiEPIC：missing_dependency 并点名，不出假版图。
环境同 ce_ring_smoke.py（klayout 可执行程序 + siepic 全套 Python 包）；缺任一项写明缺什么，退出码 2（不 SKIP）。退出码：0 全过；1 有断言不过；2 环境不满足。
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import venv

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
COMMON = os.path.join(ROOT, "scripts", "common")
sys.path.insert(0, HERE)     # 先放测试目录、再放 scripts/common（后者在前：测试目录里有同名的 flow_stages.py）
sys.path.insert(0, COMMON)
os.environ["EPDA_LOCAL_EXEC"] = "1"      # 环节本机直跑（开发树里有容器包装脚本，社区版的树里没有）
import ce_ring_smoke as SM  # noqa: E402
import flow_stages as FS  # noqa: E402
import stage_tools as ST  # noqa: E402

bad = 0


def ok(cond, name, why=""):
    global bad
    print("%s  %s%s" % ("PASS" if cond else "FAIL", name, "" if cond else "  -> %s" % (str(why)[:400],)))
    if not cond:
        bad += 1


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def main():
    miss = SM.preflight()
    if miss:
        print("环境不满足（本测试不 SKIP）：\n  - " + "\n  - ".join(miss), file=sys.stderr)
        return 2
    work = tempfile.mkdtemp(prefix="ce-ring-stage-")
    try:
        chain(work)
        missing_deps(work)
    except AssertionError as e:
        ok(False, "前置步骤", e)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print("\n%s" % ("全部通过" if not bad else "不过 %d 项" % bad))
    return 1 if bad else 0


def chain(work):
    ws = os.path.join(work, "ws")
    ts = ST.Toolset(workspace=ws)
    call = ts.call
    doc = ts.doc()
    by = {s["id"]: s for s in doc["stages"]}
    # 1. 注册表
    er = by["example_ring"]
    ok(er["inputs"] == [] and {o["kind"] for o in er["outputs"]} == {"siepic_layout"} and [o["file"] for o in er["outputs"]] == ["ring.gds"], "example_ring：无输入，输出 siepic_layout（ring.gds）", er["outputs"])
    ok(all(any(i["kind"] == "siepic_layout" and i["param"] == "gds" for i in by[s]["inputs"]) for s in ("siepic_drc", "siepic_verify", "siepic_netlist")), "siepic_drc / verify / netlist 的 gds 输入就是 siepic_layout")
    ok(all(FS.satisfied(s, {"siepic_layout"}, {}, doc)["ok"] for s in ("siepic_drc", "siepic_verify", "siepic_netlist")), "注册表层面：有 siepic_layout（example_ring 的产物）即满足这三个环节的版图输入")
    p = er["params_schema"]["params"]
    ok((p["r_um"]["minimum"], p["r_um"]["maximum"], p["g_um"]["minimum"], p["g_um"]["maximum"]) == (2, 50, 0.05, 1) and "data point" in p["r_um"]["description"] and "data point" in p["g_um"]["description"],
       "r_um / g_um 带范围与数据点说明", p)
    d = call("describe_stage", {"stage": "example_ring"})
    ok(d["ok"] and d["params_schema"]["properties"]["r_um"]["maximum"] == 50, "describe_stage example_ring 给出参数 schema", d)
    ls = call("list_stages", {})
    row = next(s for s in ls["stages"] if s["id"] == "example_ring")
    ok(row["runnable_here"] and row["tool"] == "run_example_ring" and row["outputs"] == ["siepic_layout"], "list_stages：example_ring 本机可跑、工具 run_example_ring、输出 siepic_layout", row)
    # 2/3. 链
    r = call("run_example_ring", {"run_id": "ring1"})
    ok(r["ok"] and r["stage_json"]["status"] == "ok" and r["exit_code"] == 0, "run_example_ring（缺省参数）：ok", r.get("error") or r)
    if not r["ok"]:
        return
    gds = next((a["path"] for a in r["stage_json"]["artifacts"] if a["path"].endswith(".gds")), None)
    ok(gds == "example_ring/ring.gds", "返回的 artifacts 带 ring.gds 路径", r["stage_json"]["artifacts"])
    gds_abs = os.path.join(ws, "runs", "ring1", gds)
    cli = os.path.join(work, "cli.gds")
    rr = subprocess.run([SM.PY, os.path.join(ROOT, "pic", "common", "siepic", "example_ring.py"), cli], env={"PATH": os.environ.get("PATH", ""), "HOME": work, "PYTHONNOUSERSITE": "1", "QT_QPA_PLATFORM": "offscreen"},
                        capture_output=True, text=True, cwd=work, timeout=600)
    ok(rr.returncode == 0 and sha(cli) == sha(gds_abs), "缺省参数的 ring.gds 与命令行 example_ring.py 的输出字节相同", (rr.stderr or rr.stdout)[-300:])
    # 查看用的图层属性：ring.gds 旁边的 ring.lyp（epda-ui Layout 视图自动带上）；EBeam 层名，辅助层默认隐藏，FloorPlan 是细外框；两次运行字节相同；不是注册表声明的输出
    lyp = os.path.join(os.path.dirname(gds_abs), "ring.lyp")
    ok(os.path.isfile(lyp) and "example_ring/ring.lyp" in [a["path"] for a in r["stage_json"]["artifacts"]], "example_ring 在 ring.gds 旁写 ring.lyp 并登记进 artifacts", r["stage_json"]["artifacts"])
    leaves = [m for m in re.findall(r"<group-members>(.*?)</group-members>", open(lyp, encoding="utf-8").read(), re.S)]
    view = {}
    for m in leaves:
        view.setdefault(re.search(r"<name>(.*?)</name>", m).group(1), []).append((re.search(r"<visible>(.*?)</visible>", m).group(1), (re.search(r"<width>(.*?)</width>", m) or re.search(r"(<width/>)", m)).group(1)))
    ok(all(view.get(n) == [("false", w)] for n, w in (("DevRec", "1"), ("PinRec", "2"), ("PinRecM", "2"))), "ring.lyp：DevRec / PinRec / PinRecM 默认隐藏", {n: view.get(n) for n in ("DevRec", "PinRec", "PinRecM")})
    ok(view.get("FloorPlan") == [("true", "2")] and ("true", "2") in view.get("Si", []) and view.get("Waveguide") == [("true", "1")], "ring.lyp：FloorPlan 可见、外框宽 2；Si / Waveguide 可见", {n: view.get(n) for n in ("FloorPlan", "Si", "Waveguide")})
    ok("ring.lyp" not in [o["file"] for o in er["outputs"]], "ring.lyp 不是注册表声明的输出（下游环节的输入不变）")
    r2 = call("run_example_ring", {"run_id": "ring-again"})
    ok(r2["ok"] and sha(os.path.join(ws, "runs", "ring-again", os.path.dirname(gds), "ring.lyp")) == sha(lyp), "同参数再跑一次：ring.lyp 字节相同（确定性）", r2.get("error"))
    ok(r2["ok"] and sha(os.path.join(ws, "runs", "ring-again", gds)) == sha(gds_abs), "同参数再跑一次：ring.gds 字节相同（确定性）", r2.get("error"))
    out = {}
    for stage, args in (("siepic_drc", {"gds": gds}), ("siepic_verify", {"gds": gds}), ("siepic_netlist", {"gds": gds}), ("siepic_sim", {})):
        res = call("run_" + stage, dict(args, run_id="ring1"))
        out[stage] = res
        ok(res["ok"] and res["stage_json"]["status"] == "ok", "run_%s：ok" % stage, res.get("error") or res)
        if not res["ok"]:
            return
    m = {k: v["stage_json"]["metrics"] for k, v in out.items()}
    ok(m["siepic_drc"]["violations_total"] == 0, "drc：违规 0", m["siepic_drc"])
    ok(m["siepic_verify"]["errors_total"] == 0 and m["siepic_verify"]["connectivity_ok"], "verify：错误 0 且连通", m["siepic_verify"])
    ok(m["siepic_netlist"]["n_components"] == 10 and not m["siepic_netlist"]["offprocess_components"], "netlist：10 个器件、无工艺外器件", m["siepic_netlist"])
    with open(os.path.join(ws, "runs", "ring1", "siepic_sim", "sparams.json"), encoding="utf-8") as f:
        s = json.load(f)
    res = SM.find_resonances(s["wavelength_nm"], s["pairs"][SM.THROUGH]["t_db"], s["pairs"][SM.DROP]["t_db"])
    badres = SM.check_resonances(res)
    ok(not badres, "sim：谐振 %d 个、最浅凹陷 %.1f dB" % (len(res["dips_nm"]), res["depth_db"]), badres)
    st = call("get_run_status", {"run_id": "ring1"})
    ok(sorted(x["stage"] for x in st["stages"] if x["status"] == "ok") == ["example_ring", "siepic_drc", "siepic_netlist", "siepic_sim", "siepic_verify"], "get_run_status：五个环节都是 ok", st)
    # 4. 参数
    r = call("run_example_ring", {"run_id": "ring2", "r_um": 5, "g_um": 0.1})
    mm = (r.get("stage_json") or {}).get("metrics", {})
    ok(r["ok"] and mm.get("r_um") == 5 and mm.get("g_um") == 0.1 and mm.get("opt_in") == ["opt_in_TE_1550_device_RingDoubleTEr5g100"], "r_um=5、g_um=0.1：指标与 opt_in 标签带 r5g100", r.get("error") or r)
    ok(r["ok"] and sha(os.path.join(ws, "runs", "ring2", gds)) != sha(gds_abs), "不同 (r, g) 的版图不同")
    for bad_args in ({"r_um": 1}, {"r_um": 60}, {"g_um": 0.01}, {"g_um": 2}, {"r_um": "x"}):
        r = call("run_example_ring", dict(bad_args, run_id="ring-bad"))
        ok(not r["ok"] and r["error"]["code"] == "invalid_params" and not os.path.exists(os.path.join(ws, "runs", "ring-bad")), "参数越界 %s 被拒绝（invalid_params），不建运行目录" % bad_args, r)
    # 命令行（驱动）自己也拒绝越界值：退出码 2、不出版图
    cp = subprocess.run([sys.executable, os.path.join(ROOT, "pic", "common", "siepic_example_ring.py"), "--run", os.path.join(work, "cli-bad"), "--r-um", "1"],
                        env=dict(os.environ, PYTHONNOUSERSITE="1"), capture_output=True, text=True, timeout=300)
    ok(cp.returncode == 2 and "r_um" in cp.stderr and not os.path.exists(os.path.join(work, "cli-bad", "example_ring", "ring.gds")), "命令行 --r-um 1：退出码 2、说明范围、没有 ring.gds", cp.stderr)


def missing_deps(work):
    # PATH 上没有 klayout：一个只含 python3 的目录
    bare = os.path.join(work, "bare")
    os.makedirs(bare, exist_ok=True)
    os.symlink(sys.executable, os.path.join(bare, "python3"))
    path = os.environ["PATH"]
    os.environ["PATH"] = bare
    try:
        r = ST.Toolset(workspace=os.path.join(work, "ws-nok")).call("run_example_ring", {"run_id": "x"})
    finally:
        os.environ["PATH"] = path
    ok(not r["ok"] and r["error"]["code"] == "missing_dependency" and "klayout" in r["error"]["message"], "PATH 上没有 klayout -> missing_dependency 并点名 klayout", r)
    ok(not os.path.exists(os.path.join(work, "ws-nok", "runs", "x")), "预检失败不建运行目录")
    # runner 解释器没装 siepic：驱动自己的检查（绕开 stage_tools 预检，直接起命令行）；退出码 2、写明缺什么、没有 ring.gds
    empty = os.path.join(work, "emptyvenv")
    venv.EnvBuilder(with_pip=False, system_site_packages=False).create(empty)
    run = os.path.join(work, "run-nopy")
    cp = subprocess.run([sys.executable, os.path.join(ROOT, "pic", "common", "siepic_example_ring.py"), "--run", run],
                        env=dict(os.environ, EPDA_SIEPIC_PYTHON=os.path.join(empty, "bin", "python"), PYTHONNOUSERSITE="1"), capture_output=True, text=True, timeout=300)
    ok(cp.returncode == 2 and "SiEPIC" in cp.stderr and "klayout" in cp.stderr and not os.path.exists(os.path.join(run, "example_ring", "ring.gds")),
       "runner 解释器没装 siepic：命令行退出码 2，点名缺的包，不出版图", (cp.returncode, cp.stderr))


if __name__ == "__main__":
    sys.exit(main())
