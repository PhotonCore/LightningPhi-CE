#!/usr/bin/env python3
"""CE 本机直跑：经 MCP 客户端真实跑通 siepic 一条链，并验缺输入 / 缺依赖的明确错误。

    python3 -I test/common/ce_mcp_run.py          # 用当前 python 起 MCP 服务与环节（或 EPDA_SIEPIC_PYTHON 指定 runner 解释器）

要装好 mcp SDK、klayout、iverilog 与 ngspice 可执行程序，以及 siepic 全套 Python 包（同 ce_ring_smoke.py）。缺任一项：写明缺什么，退出码 2（不 SKIP、不判通过）。
链：run_example_ring 出版图（example_ring/ring.gds，不再手工放 GDS）→ run_siepic_drc / verify / netlist（gds 参数直接填这个产物路径）/ sim（同一运行号，网表自动接上游）→ 读回产物并断言有谐振；另跑序列发生器 run_sequencer（channels=4、stagger_ticks=4，断言 sequencer/report/report.json 的 constraints_met 为 true）、放大器 run_amplifier（缺省参数 + 目标 14 dB / 10 MHz 判 pass，目标 30 dB 判 fail 且本身 ok）。
错误：缺必需输入（missing_input）、输入文件不存在（stage_failed 且说明缺哪个文件）、PATH 上没有 klayout / iverilog / ngspice、runner 解释器没装 siepic（missing_dependency 且点名）、参数越界（invalid_params）。
退出码：0 全过；1 有断言不过；2 环境不满足。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
SERVER = os.path.join(ROOT, "scripts", "common", "stage_mcp_server.py")
#: 社区版的环节集合（与 scripts/agent/agent_tools.py 的 AGENT_STAGES、导出器的 flow_stages_keep 一致）
CE_STAGES = frozenset(("example_ring", "siepic_drc", "siepic_verify", "siepic_netlist", "siepic_sim", "pds_build", "sequencer", "amplifier"))
PY = os.environ.get("EPDA_SIEPIC_PYTHON") or sys.executable
NEEDED_MODULES = ("mcp", "anyio", "klayout", "SiEPIC", "siepic_ebeam_pdk", "opics", "numpy", "yaml", "defusedxml")
bad = 0


def ok(cond, name, why=""):
    global bad
    print("%s  %s%s" % ("PASS" if cond else "FAIL", name, "" if cond else "  -> %s" % (str(why)[:400],)))
    if not cond:
        bad += 1


def _load_pro_cases():
    path = os.path.join(HERE, "ce_mcp_run_pro.py")
    if not os.path.isfile(path):
        return None
    import runpy
    return runpy.run_path(path)["extra_cases"]


def preflight():
    miss = []
    if not shutil.which("klayout"):
        miss.append("klayout 可执行程序（apt install klayout）")
    if not shutil.which("iverilog"):
        miss.append("iverilog 可执行程序（apt install iverilog；序列发生器环节要它）")
    if not shutil.which("ngspice"):
        miss.append("ngspice 可执行程序（apt install ngspice；放大器环节要它）")
    code = "import importlib.util as u;print(' '.join(m for m in %r if u.find_spec(m) is None))" % (NEEDED_MODULES,)
    r = subprocess.run([PY, "-I", "-c", code], capture_output=True, text=True)
    miss += ["解释器 %s 起不来：%s" % (PY, r.stderr.strip()[-200:])] if r.returncode else ["python 包 " + m for m in r.stdout.split()]
    return miss


def server_params(ws, path, extra_env=None):
    from mcp.client.stdio import StdioServerParameters
    env = {"PATH": path, "HOME": ws, "LANG": "C.UTF-8", "EPDA_LOCAL_EXEC": "1", "QT_QPA_PLATFORM": "offscreen"}
    for k in ("EPDA_SIEPIC_PYTHON", "EPDA_SIEPIC_SELFCHECK"):     # 后者只在私有开发树有意义（没挂 /pdk 时放行 PDK 挂载审计）；社区版没有 PDK 门禁，忽略它
        if k in os.environ:
            env[k] = os.environ[k]
    env.update(extra_env or {})
    return StdioServerParameters(command=sys.executable, args=["-I", SERVER, "--workspace", ws], cwd=ROOT, env=env)


async def call(c, name, args):
    r = await c.call_tool(name, args)
    return r.is_error, r.structured_content


def find_resonances(s):
    sys.path.insert(0, HERE)
    import ce_ring_smoke as sm
    res = sm.find_resonances(s["wavelength_nm"], s["pairs"][sm.THROUGH]["t_db"], s["pairs"][sm.DROP]["t_db"])
    return res, sm.check_resonances(res)


async def chain(work):
    from mcp import Client
    ws = os.path.join(work, "ws")
    async with Client(server_params(ws, os.environ.get("PATH", ""))) as c:
        names = {t.name for t in (await c.list_tools()).tools}
        want = {"run_" + k for k in CE_STAGES}
        ok(want <= names, "tools/list 含八个 run_ 工具（example_ring、siepic 四环节、pds_build、sequencer、amplifier）", sorted(want - names))
        extra = sorted(n for n in names if n.startswith("run_") and n not in want)
        print("info 核心集合之外的 run_ 工具（私有开发树才有）：%s" % (extra or "无"))
        ls = (await c.call_tool("list_stages", {})).structured_content
        core = CE_STAGES - {"pds_build"}      # pds_build 需要 gdsfactory，可选，见下
        ok(all(s["runnable_here"] for s in ls["stages"] if s["id"] in core), "list_stages：七个核心环节本机具备运行条件（无需 docker）", [(s["id"], s.get("problems")) for s in ls["stages"] if s["id"] in core and not s["runnable_here"]])
        ok({s["id"] for s in ls["stages"]} >= CE_STAGES, "list_stages 含八个社区版环节")
        pds = next((s for s in ls["stages"] if s["id"] == "pds_build"), None)
        if pds is not None and not pds["runnable_here"]:   # 本机没装 gdsfactory：明确点名缺它
            ok("gdsfactory" in str(pds.get("problems")), "list_stages：pds_build 缺 gdsfactory 时点名缺失项", str(pds.get("problems")))
        # 单环示例：版图由环节自己生成（缺省 r=10、g=0.2），返回里带 ring.gds 的路径，后续环节的 gds 参数直接填它
        err, r = await call(c, "run_example_ring", {"run_id": "ring1"})
        ok(not err and r["ok"] and r["stage_json"]["status"] == "ok" and r["exit_code"] == 0, "run_example_ring（缺省 r=10、g=0.2）：ok", r.get("error") or r)
        gds = next((a["path"] for a in (r.get("stage_json") or {}).get("artifacts", []) if a["path"].endswith("ring.gds")), None)
        ok(gds == "example_ring/ring.gds" and (r["stage_json"]["metrics"].get("r_um"), r["stage_json"]["metrics"].get("g_um")) == (10, 0.2), "run_example_ring 的返回带 ring.gds 路径，指标记 r_um / g_um", r.get("stage_json"))
        if err or not gds:
            return
        # 参数：r_um / g_um 进版图（opt_in 标签带 r5g100）；越界在起环节前被拒
        err, r = await call(c, "run_example_ring", {"run_id": "ring2", "r_um": 5, "g_um": 0.1})
        ok(not err and r["ok"] and r["stage_json"]["metrics"]["opt_in"] == ["opt_in_TE_1550_device_RingDoubleTEr5g100"], "run_example_ring r_um=5、g_um=0.1：opt_in 标签带 r5g100", r.get("error") or r)
        err, r = await call(c, "run_example_ring", {"run_id": "ring-bad", "r_um": 1})
        ok(err and r["error"]["code"] == "invalid_params" and not os.path.exists(os.path.join(ws, "runs", "ring-bad")), "r_um=1 被拒绝（invalid_params），不建运行目录", r)
        # 缺输入：先于任何起跑
        err, r = await call(c, "run_siepic_sim", {"run_id": "nosim"})
        ok(err and r["error"]["code"] == "missing_input" and r["error"]["missing"][0]["kind"] == "siepic_netlist", "缺必需输入：run_siepic_sim 无网表 -> missing_input", r)
        err, r = await call(c, "run_siepic_verify", {"run_id": "ring1", "gds": "absent.gds"})
        ok(err and not r["ok"] and "absent.gds" in json.dumps(r, ensure_ascii=False), "输入文件不存在：错误里点名 absent.gds", r)
        err, r = await call(c, "run_siepic_drc", {"run_id": "ring1", "gds": "../x.gds"})
        ok(err and r["error"]["code"] == "invalid_params", "路径穿越参数 -> invalid_params", r)
        err, r = await call(c, "run_siepic_drc", {"run_id": "ring1", "gds": gds, "chip": "x; rm -rf /"})
        ok(err and r["error"]["code"] == "invalid_params", "shell 元字符过不了 schema", r)
        # 链
        out = {}
        for stage, args in (("siepic_drc", {"gds": gds}), ("siepic_verify", {"gds": gds}), ("siepic_netlist", {"gds": gds}), ("siepic_sim", {})):
            err, r = await call(c, "run_" + stage, dict(args, run_id="ring1"))
            out[stage] = r
            ok(not err and r["ok"] and r["stage_json"]["status"] == "ok" and r["exit_code"] == 0, "run_%s：ok" % stage, r.get("error") or r)
            if err:
                return
        m = {k: v["stage_json"]["metrics"] for k, v in out.items()}
        ok(m["siepic_drc"].get("violations_total") == 0, "drc：违规 0", m["siepic_drc"])
        ok(m["siepic_verify"].get("errors_total") == 0 and m["siepic_verify"].get("connectivity_ok"), "verify：错误 0 且连通", m["siepic_verify"])
        ok(m["siepic_netlist"].get("n_components") == 10, "netlist：10 个器件", m["siepic_netlist"])
        err, rd = await call(c, "read_run_artifact", {"run_id": "ring1", "path": "siepic_sim/sparams.json", "max_bytes": 2048})
        ok(not err and rd["ok"] and rd["truncated"] and rd["bytes"] > 2048 and rd["content"].lstrip().startswith("{"), "read_run_artifact 读 sparams.json（> 1 MiB 的产物按 max_bytes 截断）", rd)
        with open(os.path.join(ws, "runs", "ring1", "siepic_sim", "sparams.json"), encoding="utf-8") as f:     # 全文在运行目录里，谐振判定读它
            res, badres = find_resonances(json.load(f))
        ok(not badres, "sim：谐振 %d 个、最浅凹陷 %.1f dB" % (len(res["dips_nm"]), res["depth_db"]), badres)
        st = (await c.call_tool("get_run_status", {"run_id": "ring1"})).structured_content
        ok(sorted(s["stage"] for s in st["stages"] if s["status"] == "ok") == ["example_ring", "siepic_drc", "siepic_netlist", "siepic_sim", "siepic_verify"], "get_run_status：example_ring 与 siepic 四环节都是 ok", st)
        for stage in ("example_ring", "siepic_drc", "siepic_verify", "siepic_netlist", "siepic_sim"):
            ok(os.path.isfile(os.path.join(ws, "runs", "ring1", stage, "stage.json")), "%s/stage.json 落在运行目录" % stage)
        # 私有开发树的注册表里另有环节：它们的用例在同目录 ce_mcp_run_pro.py（不导出；缺省 = 没有额外用例），环节在才测
        pro = _load_pro_cases()
        if pro is not None:
            await pro(c, names, call, ok)
        # 序列发生器：一次跑完整链（channels=4、stagger_ticks=4），约束判定在 report.json 里
        err, r = await call(c, "run_sequencer", {"run_id": "seq1", "channels": 4, "stagger_ticks": 4})
        mm = (r.get("stage_json") or {}).get("metrics", {})
        ok(not err and r["ok"] and r["stage_json"]["status"] == "ok" and r["exit_code"] == 0, "run_sequencer channels=4 stagger_ticks=4：ok", r.get("error") or r)
        err, rd = await call(c, "read_run_artifact", {"run_id": "seq1", "path": "sequencer/report/report.json"})
        rep = json.loads(rd["content"]) if not err and rd.get("ok") else {}
        ok(rep.get("constraints_met") is True and rep.get("channels") == 4 and rep.get("stagger_ticks") == 4 and mm.get("constraints_met") is True,
           "sequencer/report/report.json：constraints_met 为 true（4 通道、错开 4 tick），指标同步进 stage.json", rep or rd)
        err, ra = await call(c, "list_run_artifacts", {"run_id": "seq1", "stage": "sequencer"})
        have = {f["path"] for f in ra["files"]} if not err and ra.get("ok") else set()
        ok({"sequencer/export/core.sv", "sequencer/rtl/stagger_seq.vcd", "sequencer/report/report.json"} <= have, "sequencer 产物：core.sv、波形 vcd、report.json", sorted(have))
        err, r = await call(c, "run_sequencer", {"run_id": "seq-bad", "stagger_ticks": 3})
        ok(err and not r["ok"] and "1, 2, 4" in json.dumps(r, ensure_ascii=False), "stagger_ticks=3 被拒绝并说明可选值", r)
        # 放大器：默认参数 + 用户给的目标（增益 >= 14 dB、带宽 >= 10 MHz），判定在 report.json 里；另验反方向的 fail 与越界参数
        err, r = await call(c, "run_amplifier", {"run_id": "amp1", "target_gain_db": 14, "target_bw_mhz": 10})
        mm = (r.get("stage_json") or {}).get("metrics", {})
        ok(not err and r["ok"] and r["stage_json"]["status"] == "ok" and r["exit_code"] == 0, "run_amplifier（缺省参数，目标 14 dB / 10 MHz）：ok", r.get("error") or r)
        err, rd = await call(c, "read_run_artifact", {"run_id": "amp1", "path": "amplifier/report.json"})
        rep = json.loads(rd["content"]) if not err and rd.get("ok") else {}
        ok(rep.get("verdict") == "pass" and rep.get("pass") is True and mm.get("verdict") == "pass" and 15 < rep["metrics"]["dc_gain_db"] < 16 and 16e6 < rep["metrics"]["bw_3db_hz"] < 17.5e6,
           "amplifier/report.json：verdict pass，增益约 15.5 dB、带宽约 16.6 MHz（手算 15.55 dB / 16.6 MHz），指标同步进 stage.json", rep or rd)
        err, ra = await call(c, "list_run_artifacts", {"run_id": "amp1", "stage": "amplifier"})
        have = {f["path"] for f in ra["files"]} if not err and ra.get("ok") else set()
        ok({"amplifier/report.json", "amplifier/amp.cir", "amplifier/sim.log", "amplifier/ac.dat", "amplifier/stage.json"} <= have, "amplifier 产物：report.json、网表、ngspice 原始输出、交流数据", sorted(have))
        err, r = await call(c, "run_amplifier", {"run_id": "amp2", "target_gain_db": 30, "target_bw_mhz": 10})
        err2, rd = await call(c, "read_run_artifact", {"run_id": "amp2", "path": "amplifier/report.json"})
        rep = json.loads(rd["content"]) if not err2 and rd.get("ok") else {}
        ok(not err and r["ok"] and rep.get("verdict") == "fail" and rep.get("constraints_met") is False and rep["checks"][0]["margin"] < 0, "目标 30 dB 达不到：run_amplifier 本身 ok，report.json 判 fail 且裕量为负", rep or rd)
        err, r = await call(c, "run_amplifier", {"run_id": "amp-bad", "w_um": 0})
        ok(err and r["error"]["code"] == "invalid_params" and not os.path.exists(os.path.join(ws, "runs", "amp-bad")), "w_um=0 被拒绝（invalid_params），不建运行目录", r)


async def missing_deps(work):
    from mcp import Client
    # 1) PATH 上没有 klayout：只留一个只含 python3 的目录
    bare = os.path.join(work, "bare")
    os.makedirs(bare, exist_ok=True)
    if not os.path.lexists(os.path.join(bare, "python3")):
        os.symlink(sys.executable, os.path.join(bare, "python3"))
    async with Client(server_params(os.path.join(work, "ws-nok"), bare)) as c:
        err, r = await call(c, "run_siepic_drc", {"gds": "a.gds"})
        ok(err and r["error"]["code"] == "missing_dependency" and "klayout" in r["error"]["message"], "PATH 上没有 klayout -> missing_dependency 并点名 klayout", r)
        ok(not os.path.exists(os.path.join(work, "ws-nok", "runs", "x")), "预检失败不建运行目录")
        ls = (await c.call_tool("list_stages", {})).structured_content
        ok(all(not s["runnable_here"] for s in ls["stages"] if s["id"].startswith("siepic_")), "list_stages 如实标出不可运行")
        err, r = await call(c, "run_example_ring", {"run_id": "ring-nok"})
        ok(err and r["error"]["code"] == "missing_dependency" and "klayout" in r["error"]["message"], "PATH 上没有 klayout -> run_example_ring missing_dependency 并点名 klayout", r)
        err, r = await call(c, "run_sequencer", {"run_id": "seq-nok"})
        ok(err and r["error"]["code"] == "missing_dependency" and "iverilog" in r["error"]["message"], "PATH 上没有 iverilog -> run_sequencer missing_dependency 并点名 iverilog", r)
        err, r = await call(c, "run_amplifier", {"run_id": "amp-nok"})
        ok(err and r["error"]["code"] == "missing_dependency" and "ngspice" in r["error"]["message"] and "klayout" not in r["error"]["message"],
           "PATH 上没有 ngspice -> run_amplifier missing_dependency 并只点名 ngspice（不要 klayout）", r)
    # 2) runner 解释器没装 siepic：一个没有任何第三方包的空虚拟环境
    import venv
    empty = os.path.join(work, "emptyvenv")
    venv.EnvBuilder(with_pip=False, system_site_packages=False).create(empty)
    async with Client(server_params(os.path.join(work, "ws-nopy"), os.environ.get("PATH", ""), {"EPDA_SIEPIC_PYTHON": os.path.join(empty, "bin", "python")})) as c:
        err, r = await call(c, "run_siepic_verify", {"gds": "a.gds"})
        ok(err and r["error"]["code"] == "missing_dependency" and "SiEPIC" in r["error"]["message"], "runner 解释器没装 SiEPIC -> missing_dependency 并点名包", r)
        err, r = await call(c, "run_example_ring", {"run_id": "ring-nopy"})
        ok(err and r["error"]["code"] == "missing_dependency" and "SiEPIC" in r["error"]["message"] and not os.path.exists(os.path.join(work, "ws-nopy", "runs", "ring-nopy")),
           "runner 解释器没装 SiEPIC -> run_example_ring missing_dependency 并点名包，不出假版图、不建运行目录", r)


def main():
    miss = preflight()
    if miss:
        print("环境不满足（本测试不 SKIP）：\n  - " + "\n  - ".join(miss), file=sys.stderr)
        return 2
    import anyio
    work = tempfile.mkdtemp(prefix="ce-mcp-run-")
    try:
        anyio.run(chain, work)
        anyio.run(missing_deps, work)
    except AssertionError as e:
        ok(False, "前置步骤", e)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print("\n%s" % ("全部通过" if not bad else "不过 %d 项" % bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
