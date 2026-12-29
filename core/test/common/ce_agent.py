#!/usr/bin/env python3
"""LightningAgent 命令行（scripts/agent/）。

验什么：
1. 整条对话循环：本地假的 OpenAI 兼容服务（http.server，按预设序列返回 tool_calls 与最终回答）驱动；
   模型调 run_sequencer（注册表环节 sequencer；4 通道、错开不小于 3 个 tick）→ 读 sequencer/report/report.json → 作答；工具结果里 constraints_met 为 true，运行目录里真有对应产物，jsonl 日志完整且没有密钥；
2. 提示词与工具清单一致（正向检查）：提示词里每个 ~{工具名} 都是实际注册的工具，每个暴露给模型的工具都被提示词引用；不建议序列发生器跑 synth / place；
3. 失败路径：无密钥 / 缺模型 / 缺端点明确失败且不发请求；请求超时；超过最大轮数；端点 HTTP 错误；批准被拒不执行；未知工具与坏参数不让循环崩。
只要标准库；序列发生器那条需要 iverilog，没有则 SKIP 并退出码 2；放大器那条需要 ngspice，没有则失败（不跳过）。
"""
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
AGENT = os.path.join(ROOT, "scripts", "agent")
sys.path.insert(0, AGENT)
import agent_tools as AT  # noqa: E402
import lightning_agent as LA  # noqa: E402

HAS_IVERILOG = shutil.which("iverilog") is not None
HAS_NGSPICE = shutil.which("ngspice") is not None


def _has_siepic():
    """klayout 可执行程序 + runner 解释器里的 klayout / SiEPIC / siepic_ebeam_pdk 包（与 stage_tools 对 example_ring 的要求一致）。"""
    import subprocess
    if not shutil.which("klayout"):
        return False
    py = os.environ.get("EPDA_SIEPIC_PYTHON") or sys.executable
    code = "import importlib.util as u,sys;sys.exit(any(u.find_spec(m) is None for m in ('klayout','SiEPIC','siepic_ebeam_pdk')))"
    return subprocess.run([py, "-I", "-c", code], capture_output=True).returncode == 0


HAS_SIEPIC = _has_siepic()
os.environ["EPDA_LOCAL_EXEC"] = "1"      # 环节本机直跑（开发树里有容器包装脚本，发布到 CE 的树里没有）


class FakeServer:
    """按预设序列返回 assistant 消息；记录每个请求。script 用完后重复最后一条。delay 秒后才回答。"""

    def __init__(self, script, delay=0.0, status=200):
        self.script, self.delay, self.status, self.requests = list(script), delay, status, []
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outer.requests.append({"path": self.path, "auth": self.headers.get("Authorization"), "body": body})
                time.sleep(outer.delay)
                i = min(len(outer.requests) - 1, len(outer.script) - 1)
                if outer.status != 200:
                    data = json.dumps({"error": "boom"}).encode()
                    self.send_response(outer.status)
                else:
                    data = json.dumps({"choices": [{"index": 0, "message": outer.script[i]}]}).encode()
                    self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except OSError:
                    pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.base = "http://127.0.0.1:%d/v1" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def call(cid, name, args):
    return {"id": cid, "type": "function", "function": {"name": name, "arguments": json.dumps(args) if not isinstance(args, str) else args}}


def msg(content="", calls=None):
    m = {"role": "assistant", "content": content}
    if calls:
        m["tool_calls"] = calls
    return m


def run_cli(server_base, args, env_extra=None, stdin_text=""):
    ws = tempfile.mkdtemp(prefix="ce-agent-ws-")
    env = {LA.ENV_BASE: server_base, LA.ENV_KEY: "test-key-not-secret", LA.ENV_MODEL: "fake-model"}
    env.update(env_extra or {})
    out, err = io.StringIO(), io.StringIO()
    o, e = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    try:
        code = LA.main(["--workspace", ws] + args, env=env, stdin=io.StringIO(stdin_text))
    finally:
        sys.stdout, sys.stderr = o, e
    return code, out.getvalue(), err.getvalue(), ws


def read_log(ws):
    d = os.path.join(ws, "agent")
    files = sorted(os.listdir(d))
    assert len(files) == 1, files
    with open(os.path.join(d, files[0]), encoding="utf-8") as f:
        return [json.loads(l) for l in f]


class LoopTest(unittest.TestCase):
    @unittest.skipUnless(HAS_IVERILOG, "iverilog not installed")
    def test_sequencer_flow_through_the_loop(self):
        script = [
            msg("Running the sequencer with 4 channels and a spacing of 4 ticks.", [call("c1", "run_sequencer", {"run_id": "t-seq", "channels": 4, "stagger_ticks": 4})]),
            msg("", [call("c2", "read_run_artifact", {"run_id": "t-seq", "path": "sequencer/report/report.json"})]),
            msg("Done: constraints_met is true for 4 channels, stagger 4 ticks."),
        ]
        srv = FakeServer(script)
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "4-channel sequencer, spacing at least 3 ticks", "--yes"])
        finally:
            srv.close()
        self.assertEqual(code, 0, err)
        self.assertIn("constraints_met is true", out)
        # 请求：端点路径、鉴权头、模型名、工具清单、系统提示
        self.assertEqual(len(srv.requests), 3)
        r0 = srv.requests[0]
        self.assertEqual(r0["path"], "/v1/chat/completions")
        self.assertEqual(r0["auth"], "Bearer test-key-not-secret")
        self.assertEqual(r0["body"]["model"], "fake-model")
        self.assertEqual([t["function"]["name"] for t in r0["body"]["tools"]], AT.AgentTools(ws).names())
        self.assertEqual(r0["body"]["messages"][0]["role"], "system")
        # 工具结果回到模型：run_sequencer 的结果里 constraints_met 为 true；读回的 report.json 也是
        tool_msgs = [m for m in srv.requests[-1]["body"]["messages"] if m["role"] == "tool"]
        res = [json.loads(m["content"]) for m in tool_msgs]
        self.assertTrue(res[0]["ok"], res[0])
        self.assertIs(res[0]["stage_json"]["metrics"]["constraints_met"], True)
        self.assertEqual(res[0]["stage_json"]["metrics"]["stagger_ticks"], 4)
        self.assertEqual(json.loads(res[1]["content"])["constraints_met"], True)
        # 运行目录里有真产物
        with open(os.path.join(ws, "runs", "t-seq", "sequencer", "report", "report.json")) as f:
            rep = json.load(f)
        self.assertIs(rep["constraints_met"], True)
        self.assertTrue(os.path.isfile(os.path.join(ws, "runs", "t-seq", "sequencer", "export", "core.sv")))
        # jsonl 日志
        log = read_log(ws)
        kinds = [x["event"] for x in log]
        self.assertEqual(kinds, ["session_start", "user", "assistant", "tool", "assistant", "tool", "assistant", "session_end"])
        self.assertEqual(log[-1]["exit_code"], 0)
        self.assertNotIn("test-key-not-secret", json.dumps(log))
        shutil.rmtree(ws, ignore_errors=True)

    def test_amplifier_flow_through_the_loop(self):
        # 不跳过：没有 ngspice 时这条失败，而不是悄悄不测
        self.assertTrue(HAS_NGSPICE, "ngspice is not installed (apt-get install ngspice)")
        script = [
            msg("Running the amplifier with the default W/L.", [call("c1", "run_amplifier", {"run_id": "t-amp", "target_gain_db": 14, "target_bw_mhz": 10})]),
            msg("", [call("c2", "read_run_artifact", {"run_id": "t-amp", "path": "amplifier/report.json"})]),
            msg("Done: verdict is pass."),
        ]
        srv = FakeServer(script)
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "amplifier, gain at least 14 dB, bandwidth at least 10 MHz", "--yes"])
        finally:
            srv.close()
        self.assertEqual(code, 0, err)
        tool_msgs = [m for m in srv.requests[-1]["body"]["messages"] if m["role"] == "tool"]
        res = [json.loads(m["content"]) for m in tool_msgs]
        self.assertTrue(res[0]["ok"], res[0])
        self.assertEqual(res[0]["stage_json"]["metrics"]["verdict"], "pass")
        rep = json.loads(res[1]["content"])
        self.assertEqual((rep["verdict"], rep["targets"]), ("pass", {"gain_db": 14.0, "bw_mhz": 10.0}))
        with open(os.path.join(ws, "runs", "t-amp", "amplifier", "report.json")) as f:
            self.assertEqual(json.load(f)["metrics"]["dc_gain_db"], rep["metrics"]["dc_gain_db"])
        for n in ("amp.cir", "sim.log", "ac.dat"):
            self.assertTrue(os.path.isfile(os.path.join(ws, "runs", "t-amp", "amplifier", n)), n)
        shutil.rmtree(ws, ignore_errors=True)

    @unittest.skipUnless(HAS_SIEPIC, "klayout / SiEPIC not installed")
    def test_example_ring_feeds_siepic_stages_through_the_loop(self):
        # 单环示例：run_example_ring 自己生成 ring.gds（不要用户给 GDS），后续 DRC 的 gds 参数直接填它的产物路径
        script = [
            msg("Generating the ring layout.", [call("c1", "run_example_ring", {"run_id": "t-ring"})]),
            msg("Checking it.", [call("c2", "run_siepic_drc", {"run_id": "t-ring", "gds": "example_ring/ring.gds"})]),
            msg("Done: the layout was generated and checked."),
        ]
        srv = FakeServer(script)
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "single-ring resonator example", "--yes"])
        finally:
            srv.close()
        self.assertEqual(code, 0, err)
        res = [json.loads(m["content"]) for m in srv.requests[-1]["body"]["messages"] if m["role"] == "tool"]
        self.assertTrue(res[0]["ok"], res[0])
        self.assertIn("example_ring/ring.gds", [a["path"] for a in res[0]["stage_json"]["artifacts"]])
        self.assertTrue(res[1]["ok"], res[1])
        self.assertEqual(res[1]["stage_json"]["metrics"]["verdict"], "pass")
        self.assertTrue(os.path.isfile(os.path.join(ws, "runs", "t-ring", "example_ring", "ring.gds")))
        shutil.rmtree(ws, ignore_errors=True)

    def test_approval_denied_runs_nothing(self):
        script = [msg("", [call("c1", "run_sequencer", {"run_id": "t-deny"})]), msg("Not approved; I did not run anything.")]
        srv = FakeServer(script)
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "go"])     # 没有 --yes，stdin 不是终端
        finally:
            srv.close()
        self.assertEqual(code, 0, err)
        res = json.loads([m for m in srv.requests[-1]["body"]["messages"] if m["role"] == "tool"][0]["content"])
        self.assertEqual(res["error"]["code"], "approval_denied")
        self.assertFalse(os.path.exists(os.path.join(ws, "runs", "t-deny")))
        shutil.rmtree(ws, ignore_errors=True)

    def test_bad_tool_calls_do_not_crash_the_loop(self):
        script = [msg("", [call("a", "no_such_tool", {}), call("b", "list_runs", "{not json"), call("c", "read_run_artifact", {"run_id": "x", "path": "../etc/passwd"}),
                           call("d", "list_runs", {"unexpected": 1})]),
                  msg("ok")]
        srv = FakeServer(script)
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "x", "--yes"])
        finally:
            srv.close()
        self.assertEqual(code, 0, err)
        res = [json.loads(m["content"]) for m in srv.requests[-1]["body"]["messages"] if m["role"] == "tool"]
        self.assertEqual([r["error"]["code"] for r in res], ["unknown_tool", "invalid_arguments", "path_rejected", "invalid_arguments"])
        shutil.rmtree(ws, ignore_errors=True)

    def test_interactive_mode_two_messages(self):
        srv = FakeServer([msg("first answer"), msg("second answer")])
        try:
            code, out, err, ws = run_cli(srv.base, [], stdin_text="hello\nagain\n\n")
        finally:
            srv.close()
        self.assertEqual(code, 0, err)
        self.assertEqual(out.split("\n")[:2], ["first answer", "second answer"])
        # 第二次请求带着完整历史
        roles = [m["role"] for m in srv.requests[1]["body"]["messages"]]
        self.assertEqual(roles, ["system", "user", "assistant", "user"])
        shutil.rmtree(ws, ignore_errors=True)


class PromptTest(unittest.TestCase):
    def setUp(self):
        self.ws = tempfile.mkdtemp(prefix="ce-agent-ws-")
        self.tools = AT.AgentTools(self.ws)
        with open(LA.PROMPT_PATH, encoding="utf-8") as f:
            self.text = f.read()

    def tearDown(self):
        shutil.rmtree(self.ws, ignore_errors=True)

    def test_every_reference_is_a_registered_tool(self):
        refs, names = set(LA.prompt_refs(self.text)), set(self.tools.names())
        self.assertEqual(refs - names, set(), "prompt references tools that are not registered")

    def test_every_exposed_tool_is_referenced(self):
        refs, names = set(LA.prompt_refs(self.text)), set(self.tools.names())
        self.assertEqual(names - refs, set(), "exposed tools the prompt never mentions are invisible to the model")

    def test_stage_tools_follow_the_registry(self):
        # 暴露集合是显式常量，不随注册表增减：私有树的注册表更大也不多露，导出树的注册表恰好等于它。
        # 常量里的环节必须都在注册表里（缺了就失败，两棵树同一口径）。
        reg = {s["id"] for s in self.tools.ts.doc()["stages"]}
        self.assertEqual(set(AT.AGENT_STAGES) - reg, set(), "a stage the prompt teaches is missing from the registry")
        self.assertEqual({n[4:] for n in self.tools.names() if n.startswith("run_")}, set(AT.AGENT_STAGES))

    def test_exposed_stages_are_the_community_set(self):
        self.assertEqual(set(AT.AGENT_STAGES), {"example_ring", "siepic_drc", "siepic_verify", "siepic_netlist", "siepic_sim", "pds_build", "sequencer", "amplifier"})
        self.assertEqual(len(AT.AGENT_STAGES), len(set(AT.AGENT_STAGES)))
        self.assertNotIn("sweep", self.text.lower())     # 提示词不教社区版集合之外的环节（引用 == 暴露集合已另行钉住）

    def test_no_bare_tool_names_outside_references(self):
        # 提示词里写出的 run_* / 通用工具名必须都走 ~{...}，否则删掉引用后检查看不见
        import re
        stripped = LA.REF_RE.sub("", self.text)
        bare = set(re.findall(r"\b(?:run_(?!id\b)[a-z_]+|list_stages|describe_stage|list_runs|get_run_status|list_run_artifacts|read_run_artifact|write_run_input)\b", stripped))
        self.assertEqual(bare, set())

    def test_sequencer_section_does_not_suggest_synth_place(self):
        a = self.text.index("# Usage: stagger sequencer")
        b = self.text.index("# Usage: SiEPIC layout stages")
        seq = self.text[a:b]
        self.assertNotIn("run_synth", seq)
        self.assertNotIn("run_place", seq)
        self.assertIn("never offer or request them", seq)
        self.assertNotIn("synth,place", seq.replace(" ", ""))
        self.assertNotIn("run_synth", self.text)

    def test_rendered_prompt_has_no_template_markers(self):
        self.assertNotIn("~{", LA.load_prompt())

    def test_amplifier_section_exists_and_keeps_the_rules(self):
        sec = self.text[self.text.index("# Usage: amplifier"):]
        self.assertIn("Never make up a target", sec)
        self.assertIn("`verdict` is `pass`", sec)
        self.assertIn("`amplifier/report.json`", sec)
        self.assertNotIn("run_synth", sec)

    def test_amplifier_schema_matches_the_example_cli(self):
        sch = next(t for t in self.tools.tools() if t["name"] == "run_amplifier")["input_schema"]["properties"]
        sys.path.insert(0, os.path.join(ROOT, "examples", "amplifier"))
        import amp_lib as A
        self.assertEqual(set(sch) - {"run_id", "background"}, set(A.PARAMS) | set(A.TARGETS))
        for k, (d, lo, hi, u) in A.PARAMS.items():
            self.assertEqual((sch[k]["minimum"], sch[k]["maximum"]), (lo, hi), k)

    def test_sequencer_schema_matches_the_example_cli(self):
        sch = next(t for t in self.tools.tools() if t["name"] == AT.SEQUENCER_TOOL)["input_schema"]["properties"]
        sys.path.insert(0, os.path.join(ROOT, "examples", "sequencer"))
        import seqflow as F
        self.assertEqual(set(sch) - {"run_id", "background"}, {"channels", "stagger_ticks", "synth"})
        self.assertEqual((sch["stagger_ticks"]["minimum"], sch["stagger_ticks"]["maximum"]), (min(F.STAGGER_CHOICES), max(F.STAGGER_CHOICES)))
        self.assertEqual((sch["channels"]["minimum"], sch["channels"]["maximum"]), (1, F.N_MAX))
        self.assertEqual(sch["synth"]["type"], "boolean")


class FailureTest(unittest.TestCase):
    def test_no_key_fails_without_any_request(self):
        srv = FakeServer([msg("should never be asked")])
        try:
            for drop in (LA.ENV_KEY, LA.ENV_MODEL, LA.ENV_BASE):
                ws = tempfile.mkdtemp(prefix="ce-agent-ws-")
                env = {LA.ENV_BASE: srv.base, LA.ENV_KEY: "k", LA.ENV_MODEL: "m"}
                del env[drop]
                err = io.StringIO()
                e0, sys.stderr = sys.stderr, err
                try:
                    code = LA.main(["--workspace", ws, "--once", "hi"], env=env)
                finally:
                    sys.stderr = e0
                self.assertEqual(code, LA.EXIT_CONFIG)
                self.assertIn(drop, err.getvalue())
                self.assertFalse(os.path.exists(os.path.join(ws, "agent")), "no session may be started without configuration")
                shutil.rmtree(ws, ignore_errors=True)
            self.assertEqual(srv.requests, [])
        finally:
            srv.close()

    def test_request_timeout(self):
        srv = FakeServer([msg("late")], delay=2.0)
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "x", "--request-timeout", "0.4"])
        finally:
            srv.close()
        self.assertEqual(code, LA.EXIT_TIMEOUT, err)
        self.assertIn("timeout", err)
        self.assertEqual(out, "")
        self.assertEqual([x["event"] for x in read_log(ws)][-2:], ["error", "session_end"])
        shutil.rmtree(ws, ignore_errors=True)

    def test_total_timeout(self):
        srv = FakeServer([msg("", [call("c", "list_runs", {})])], delay=0.3)
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "x", "--timeout", "0.5"])
        finally:
            srv.close()
        self.assertEqual(code, LA.EXIT_TIMEOUT, err)
        shutil.rmtree(ws, ignore_errors=True)

    def test_max_turns(self):
        srv = FakeServer([msg("", [call("c", "list_runs", {})])])      # 永远要工具，不作答
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "x", "--max-turns", "3", "--yes"])
        finally:
            srv.close()
        self.assertEqual(code, LA.EXIT_MAX_TURNS, err)
        self.assertEqual(len(srv.requests), 3)
        self.assertIn("max_turns", err)
        self.assertEqual(out, "")
        shutil.rmtree(ws, ignore_errors=True)

    def test_http_error_is_reported_not_answered(self):
        srv = FakeServer([msg("x")], status=500)
        try:
            code, out, err, ws = run_cli(srv.base, ["--once", "x"])
        finally:
            srv.close()
        self.assertEqual(code, LA.EXIT_API)
        self.assertIn("HTTP 500", err)
        self.assertEqual(out, "")
        shutil.rmtree(ws, ignore_errors=True)

    def test_unreachable_endpoint(self):
        code, out, err, ws = run_cli("http://127.0.0.1:9/v1", ["--once", "x"])
        self.assertEqual(code, LA.EXIT_API)
        self.assertEqual(out, "")
        shutil.rmtree(ws, ignore_errors=True)

    def test_amplifier_input_validation(self):
        ws = tempfile.mkdtemp(prefix="ce-agent-ws-")
        t = AT.AgentTools(ws)
        for args in ({"w_um": 0}, {"w_um": 1e6}, {"supply_v": 0.1}, {"rload_kohm": -1}, {"cload_pf": "1"}, {"target_bw_mhz": 0}, {"stages": ["x"]}, {"run_id": "../x"}):
            r = t.call("run_amplifier", args)
            self.assertFalse(r["ok"], args)
        self.assertEqual(os.listdir(os.path.join(ws, "runs")), [])
        shutil.rmtree(ws, ignore_errors=True)

    def test_sequencer_input_validation(self):
        ws = tempfile.mkdtemp(prefix="ce-agent-ws-")
        t = AT.AgentTools(ws)
        for args in ({"channels": 0}, {"channels": 17}, {"stagger_ticks": 3}, {"stagger_ticks": 8}, {"stages": ["place"]}, {"run_id": "../x"}, {"div": 1}, {"synth": "yes"}):
            r = t.call(AT.SEQUENCER_TOOL, args)
            self.assertFalse(r["ok"], args)
        self.assertEqual(os.listdir(os.path.join(ws, "runs")), [])
        shutil.rmtree(ws, ignore_errors=True)


if __name__ == "__main__":
    if not HAS_IVERILOG:
        print("SKIP: iverilog not installed (the sequencer loop test is skipped)")
    res = unittest.main(exit=False, verbosity=1).result
    sys.exit(0 if res.wasSuccessful() else 1)
