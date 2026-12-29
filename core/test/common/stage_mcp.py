#!/usr/bin/env python3
"""环节 MCP 服务（scripts/common/stage_mcp_server.py + stage_tools.py）。

验什么：
1. 工具清单由注册表派生：入库注册表的每个环节都有 run_<id>；换成只留 siepic 四环节的过滤版注册表，清单随之只剩这四个，没有别的内部环节；
2. 真起 MCP 服务子进程，用官方 SDK 的 stdio 客户端：initialize、tools/list、list_stages、describe_stage、
   调一个不依赖外部工具的环节（local 类，用例见 stage_mcp_cases_pro.py，注册表里没有就跳过）→ stage.json 摘要 + 产物落在 <工作区>/runs/<id>/ + 能读回；
3. 缺依赖时返回明确错误（isError + code）：PATH 里没有 docker 且没有执行后端配置 → missing_dependency；必需输入没给 → missing_input；
   参数越界 / 未声明 → invalid_params；
4. 安全边界：路径穿越 / 绝对路径 / 反斜杠 / 符号链接 / 保留文件名 / 超大 / 不允许的扩展名 / 非法 run_id 一律拒绝；工作区外的文件读不到；参数里的 shell 元字符过不了 schema。

要 `pip install mcp`（官方 SDK）；没装则只跑不依赖 SDK 的部分并报 SKIP。其余只要标准库，数秒。
"""
import copy
import json
import os
import runpy
import shutil
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
HAS_WRAPPER = os.path.isfile(os.path.join(ROOT, "scripts", "photonics-tools.sh"))
COMMON = os.path.join(ROOT, "scripts", "common")
sys.path.insert(0, COMMON)
import flow_stages as FS  # noqa: E402
import stage_tools as ST  # noqa: E402

bad = 0
SERVER = os.path.join(COMMON, "stage_mcp_server.py")
KEEP = ("siepic_drc", "siepic_verify", "siepic_netlist", "siepic_sim")
#: 不依赖外部工具、能在任何机器上跑通的环节与合法参数（注册表里没有就跳过这一项）。用例放在同目录 stage_mcp_cases_pro.py（私有仓测试，不导出；缺省 = 空）
def _load_local_cases():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stage_mcp_cases_pro.py")
    if not os.path.isfile(path):
        return {}
    return runpy.run_path(path)["LOCAL_CASES"]


LOCAL_CASES = _load_local_cases()


def ok(cond, name, why=""):
    global bad
    if cond:
        print("ok   %s" % name)
    else:
        bad += 1
        print("FAIL %s %s" % (name, why))


def filtered_registry(path, keep):
    """与导出器同口径的最小过滤：只留 keep 环节，artifacts 裁到仍被引用的 kind；须仍通过注册表校验。"""
    doc = json.load(open(FS.PATH))
    doc["stages"] = [s for s in doc["stages"] if s["id"] in keep]
    used = {i["kind"] for s in doc["stages"] for i in s["inputs"]} | {o["kind"] for s in doc["stages"] for o in s["outputs"]}
    doc["artifacts"] = {k: v for k, v in doc["artifacts"].items() if k in used}
    json.dump(doc, open(path, "w"), ensure_ascii=False)
    return path


def fake_docker_path(tmp):
    d = os.path.join(tmp, "fakebin")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "docker"), "w") as f:
        f.write("#!/bin/sh\nexit 1\n")
    os.chmod(os.path.join(d, "docker"), 0o755)
    return d


def empty_dir(tmp):
    d = os.path.join(tmp, "emptybin")
    os.makedirs(d, exist_ok=True)
    if not os.path.lexists(os.path.join(d, "python3")):
        os.symlink(sys.executable, os.path.join(d, "python3"))      # 环节命令写的是 python3；除此之外 PATH 上什么都没有（尤其没有 docker）
    return d


def inprocess(tmp):
    ws = os.path.join(tmp, "ws-inproc")
    full = ST.Toolset(workspace=ws)
    names = {t["name"] for t in full.tools()}
    ids = {s["id"] for s in FS.load()}
    ok({"run_" + i for i in ids} <= names, "1 入库注册表每个环节都有 run_<id> 工具")
    ok(names - {"run_" + i for i in ids} == {"list_stages", "describe_stage", "list_runs", "get_run_status", "list_run_artifacts", "read_run_artifact", "write_run_input"},
       "1 其余只有 7 个通用工具", str(sorted(names)))
    reg = filtered_registry(os.path.join(tmp, "flow-stages.filtered.json"), KEEP)
    sub = ST.Toolset(registry=reg, workspace=os.path.join(tmp, "ws-sub"))
    sn = {t["name"] for t in sub.tools()}
    ok({n for n in sn if n.startswith("run_")} == {"run_" + k for k in KEEP}, "1 过滤版注册表 -> 只剩 siepic 四个 run_ 工具", str(sorted(sn)))
    ok(all(t["input_schema"].get("type") == "object" for t in sub.tools()), "1 每个工具有 object 型 inputSchema")
    drc = next(t for t in sub.tools() if t["name"] == "run_siepic_drc")
    ok("gds" in drc["input_schema"]["properties"] and drc["input_schema"]["required"] == ["gds"] and "flag" not in json.dumps(drc["input_schema"]),
       "1 参数 schema 取自 params_schema 且不含命令行渲染键")
    outside = sorted(set(ids) - set(KEEP))[:1] or ["no_such_stage"]   # 入库注册表里有、过滤版里没有的环节（导出版没有就用一个不存在的）
    r = sub.call("run_" + outside[0], {})
    ok(not r["ok"] and r["error"]["code"] == "unknown_stage", "1 过滤版里没有 %s，调用被拒" % outside[0], str(r))
    # 3/4 通过核心直接测
    old_path = os.environ["PATH"]
    try:
        os.environ["PATH"] = empty_dir(tmp)      # 没有 docker
        os.environ["HOME"] = tmp
        os.environ.pop("EPDA_BACKEND_PROFILE", None)
        r = sub.call("run_siepic_drc", {"gds": "a.gds"})
        ok(not r["ok"] and r["error"]["code"] == "missing_dependency" and ("docker" in r["error"]["message"] or not HAS_WRAPPER), "3 没有 docker 也没执行后端配置 -> missing_dependency", str(r))
        d = sub.call("describe_stage", {"stage": "siepic_drc"})
        ok(d["ok"] and not d["runnable_here"] and d["problems"][0]["code"] == "missing_dependency", "3 describe_stage 同样报出缺依赖")
        os.environ["PATH"] = fake_docker_path(tmp)
        r = sub.call("run_siepic_sim", {})
        if HAS_WRAPPER:
            ok(not r["ok"] and r["error"]["code"] == "missing_input" and r["error"]["missing"][0]["kind"] == "siepic_netlist", "3 必需输入没给 -> missing_input（不起跑）", str(r))
        else:
            ok(not r["ok"] and r["error"]["code"] == "missing_dependency", "3 没有环节脚本 -> missing_dependency")
        ok(not os.path.exists(os.path.join(sub.workspace, "runs", "x")), "3 失败的预检不建运行目录")
        r = sub.call("run_siepic_drc", {"gds": "../etc/passwd.gds"})
        ok(not r["ok"] and r["error"]["code"] == "invalid_params", "3 参数违反 schema（路径穿越）-> invalid_params", str(r))
        r = sub.call("run_siepic_drc", {"gds": "a.gds", "chip": "x; rm -rf /"})
        ok(not r["ok"] and r["error"]["code"] == "invalid_params", "4 shell 元字符过不了 schema", str(r))
        r = sub.call("run_siepic_drc", {"gds": "a.gds", "evil": 1})
        ok(not r["ok"] and r["error"]["code"] == "invalid_params", "3 未声明参数被拒", str(r))
        r = sub.call("run_siepic_drc", {"gds": "a.gds", "run_id": "../x"})
        ok(not r["ok"] and r["error"]["code"] == "invalid_run_id", "4 非法 run_id 被拒", str(r))
    finally:
        os.environ["PATH"] = old_path
    # 4 文件边界
    w = sub.call("write_run_input", {"run_id": "r1", "path": "in/a.spi", "text": "* netlist\n"})
    ok(w["ok"], "4 write_run_input 正常写入", str(w))
    rd = sub.call("read_run_artifact", {"run_id": "r1", "path": "in/a.spi"})
    ok(rd["ok"] and rd["content"] == "* netlist\n", "4 读回一致")
    b = sub.call("write_run_input", {"run_id": "r1", "path": "in/b.gds", "content_base64": "AAEC/w=="})
    rb = sub.call("read_run_artifact", {"run_id": "r1", "path": "in/b.gds"})
    ok(b["ok"] and rb["encoding"] == "base64" and rb["content"] == "AAEC/w==", "4 二进制 base64 往返")
    for path in ("../r2/a.json", "/etc/passwd", "a/../../b.json", "a\\b.json", "a//b.json", "./a.json", "-x.json"):
        r1 = sub.call("read_run_artifact", {"run_id": "r1", "path": path})
        r2 = sub.call("write_run_input", {"run_id": "r1", "path": path, "text": "x"})
        ok(not r1["ok"] and not r2["ok"], "4 路径被拒 %r" % path, str((r1, r2)))
    for path in ("stage.json", "x/run.json", "x/events.jsonl", "a.sh", "a.py", "noext", ".hidden.json"):
        r2 = sub.call("write_run_input", {"run_id": "r1", "path": path, "text": "x"})
        ok(not r2["ok"] and r2["error"]["code"] == "path_rejected", "4 写被拒 %r" % path, str(r2))
    ok(sub.call("write_run_input", {"run_id": "r1", "path": "big.txt", "text": "x" * (ST.WRITE_MAX_BYTES + 1)})["error"]["code"] == "too_large", "4 超大写入被拒")
    ok(not sub.call("write_run_input", {"run_id": "r1", "path": "a.txt"})["ok"], "4 缺内容被拒")
    # 符号链接：指向工作区外的文件，读 / 写都不能穿过
    secret = os.path.join(tmp, "secret.txt")
    open(secret, "w").write("TOP SECRET")
    run_dir = os.path.join(sub.workspace, "runs", "r1")
    os.symlink(secret, os.path.join(run_dir, "link.txt"))
    os.symlink(tmp, os.path.join(run_dir, "linkdir"))
    r = sub.call("read_run_artifact", {"run_id": "r1", "path": "link.txt"})
    ok(not r["ok"] and "TOP SECRET" not in json.dumps(r), "4 读符号链接文件被拒", str(r))
    r = sub.call("read_run_artifact", {"run_id": "r1", "path": "linkdir/secret.txt"})
    ok(not r["ok"] and "TOP SECRET" not in json.dumps(r), "4 经符号链接目录读被拒", str(r))
    r = sub.call("write_run_input", {"run_id": "r1", "path": "link.txt", "text": "pwned"})
    ok(not r["ok"] and open(secret).read() == "TOP SECRET", "4 写符号链接文件被拒、外部文件未改", str(r))
    r = sub.call("write_run_input", {"run_id": "r1", "path": "linkdir/new.json", "text": "{}"})
    ok(not r["ok"] and not os.path.exists(os.path.join(tmp, "new.json")), "4 经符号链接目录写被拒", str(r))
    ls = sub.call("list_run_artifacts", {"run_id": "r1"})
    ok(ls["ok"] and {f["path"] for f in ls["files"]} == {"in/a.spi", "in/b.gds"} and {s["path"] for s in ls["skipped"]} == {"link.txt", "linkdir"}, "4 列表不跟随链接并如实标出跳过项", str(ls))
    ok(not sub.call("get_run_status", {"run_id": "nope"})["ok"], "2 未知运行 -> unknown_run")
    ok(sub.call("list_runs", {})["ok"], "2 list_runs 可用")
    ok(sub.call("bogus_tool", {})["error"]["code"] == "unknown_tool", "3 未知工具名 -> unknown_tool")
    return reg


async def via_mcp(tmp, reg):
    import anyio  # noqa: F401
    from mcp import Client
    from mcp.client.stdio import StdioServerParameters

    ws = os.path.join(tmp, "ws-mcp")
    env = {"HOME": tmp, "PATH": empty_dir(tmp)}      # 没有 docker，HOME 下没有执行后端配置
    for k in ("PYTHONPATH", "VIRTUAL_ENV"):
        if k in os.environ:
            env[k] = os.environ[k]

    def params(extra, path_env=None):
        return StdioServerParameters(command=sys.executable, args=[SERVER, "--workspace", ws] + extra, cwd=ROOT, env=dict(env, **(path_env or {})))

    # 入库注册表
    async with Client(params([])) as c:
        tools = {t.name: t for t in (await c.list_tools()).tools}
        ids = {s["id"] for s in FS.load()}
        ok({"run_" + i for i in ids} <= set(tools), "2 SDK 客户端 tools/list：每个环节一个 run_ 工具", str(sorted(tools)))
        ok(tools["list_stages"].annotations.read_only_hint is True and tools["run_" + sorted(ids)[0]].annotations.read_only_hint is False, "2 只读 / 写入标注")
        ls = (await c.call_tool("list_stages", {})).structured_content
        ok(ls["ok"] and {s["id"] for s in ls["stages"]} == ids, "2 list_stages = 注册表")
        ds = (await c.call_tool("describe_stage", {"stage": "siepic_drc"})).structured_content
        ok(ds["ok"] and ds["params_schema"]["required"] == ["gds"] and ds["inputs"][0]["kind"] == "siepic_layout" and ds["outputs"], "2 describe_stage：输入 / 输出 / 参数 schema")
        local = [k for k in LOCAL_CASES if k in ids]
        if not local:
            print("SKIP 2 注册表里没有不依赖外部工具的环节（导出版），跳过真跑成功用例")
        for stage in local:
            r = await c.call_tool("run_" + stage, dict(LOCAL_CASES[stage], run_id="mcp-ok"))
            sc = r.structured_content
            ok(not r.is_error and sc["ok"] and sc["stage_json"]["status"] == "ok", "2 真跑 %s：ok + stage.json 摘要" % stage, str(sc)[:300])
            ok(sc["run_dir"] == "runs/mcp-ok" and os.path.isfile(os.path.join(ws, "runs", "mcp-ok", stage, "stage.json")), "2 产物落在 <工作区>/runs/<id>/<环节>/")
            art = sc["stage_json"]["artifacts"][0]["path"]
            rd = (await c.call_tool("read_run_artifact", {"run_id": "mcp-ok", "path": art})).structured_content
            ok(rd["ok"] and json.loads(rd["content"]), "2 read_run_artifact 读回产物 %s" % art)
            st = (await c.call_tool("get_run_status", {"run_id": "mcp-ok"})).structured_content
            ok(st["ok"] and st["stages"][0]["status"] == "ok", "2 get_run_status")
            ok("mcp-ok" in {x["run_id"] for x in (await c.call_tool("list_runs", {})).structured_content["runs"]}, "2 list_runs 含新运行")
            bgr = (await c.call_tool("run_" + stage, dict(LOCAL_CASES[stage], run_id="mcp-bg", background=True))).structured_content
            ok(bgr["ok"] and bgr["started"], "2 background=true 立即返回")
            for _ in range(100):
                s2 = (await c.call_tool("get_run_status", {"run_id": "mcp-bg"})).structured_content
                if s2["ok"] and s2["stages"] and s2["stages"][0]["status"] == "ok" and not s2["active"]:
                    break
                await anyio.sleep(0.2)
            ok(s2["ok"] and s2["stages"][0]["status"] == "ok", "2 后台运行完成后可查到 ok")
            bad_in = await c.call_tool("run_" + stage, {"request": {"nope": 1}})
            ok(bad_in.is_error and bad_in.structured_content["error"]["code"] == "invalid_params", "3 越界 / 未声明参数 -> isError + invalid_params")
        # 缺依赖：PATH 里没有 docker、HOME 下没有执行后端配置
        sk = "siepic_drc"
        r = await c.call_tool("run_" + sk, {"gds": "a.gds"}) if sk in ids and HAS_WRAPPER else None
        if r is not None:
            ok(r.is_error and r.structured_content["error"]["code"] in ("missing_dependency",) and "docker" in r.structured_content["error"]["message"],
               "3 MCP 调用：缺 docker -> isError + missing_dependency + 明确说明", str(r.structured_content))
    # 过滤版注册表启动的服务
    async with Client(params(["--registry", reg])) as c:
        names = {t.name for t in (await c.list_tools()).tools}
        ok({n for n in names if n.startswith("run_")} == {"run_" + k for k in KEEP}, "1 --registry 过滤版：服务端工具清单只剩 siepic 四环节", str(sorted(names)))
        ls = (await c.call_tool("list_stages", {})).structured_content
        ok({s["id"] for s in ls["stages"]} == set(KEEP), "1 list_stages 同步")
        r = await c.call_tool("run_dse", {})
        ok(r.is_error, "1 过滤版里调内部环节被拒")
    # 假 docker 在 PATH 上：预检放行 -> 必需输入缺失仍明确报错
    fake = fake_docker_path(tmp)
    async with Client(params(["--registry", reg], {"PATH": fake + os.pathsep + env["PATH"]})) as c:
        r = await c.call_tool("run_siepic_sim", {})
        if not HAS_WRAPPER:   # 没有容器包装脚本的安装（社区版）：环节命令不可用，明确报缺依赖即可
            ok(r.is_error and r.structured_content["error"]["code"] == "missing_dependency", "3 MCP 调用：缺环节脚本 -> missing_dependency", str(r.structured_content))
            return
        ok(r.is_error and r.structured_content["error"]["code"] == "missing_input", "3 MCP 调用：缺必需输入 -> missing_input", str(r.structured_content))


def main():
    tmp = tempfile.mkdtemp(prefix="stage-mcp-")
    try:
        reg = inprocess(tmp)
        try:
            import mcp  # noqa: F401
        except ImportError:
            print("SKIP 真起 MCP 服务的用例：没装 mcp（pip install mcp）")
        else:
            import anyio
            anyio.run(via_mcp, tmp, reg)
            r = __import__("subprocess").run([sys.executable, "-c", "import sys; sys.path.insert(0, %r); sys.modules['mcp_types']=None; import stage_mcp_server" % COMMON],
                                             capture_output=True, text=True)
            ok(r.returncode == 3 and "pip install mcp" in r.stderr, "3 没装 SDK 时服务给出安装提示并退出 3", r.stderr[-200:])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print("\n%s" % ("FAILED %d" % bad if bad else "ALL OK"))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
