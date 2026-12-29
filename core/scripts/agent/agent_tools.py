"""LightningAgent 命令行的工具面：直接复用 stage_tools.Toolset（环节的列出 / 查看 / 运行 / 读产物，进程内调用）。

只暴露一组固定的环节（常量 AGENT_STAGES，即社区版的环节集合）：示例环版图生成 example_ring（工具 run_example_ring）、SiEPIC 四环节（GDS 可由 example_ring 生成，或用户自带）、参数化版图 pds_build、序列发生器 sequencer（工具 run_sequencer）
与单级放大器 amplifier（工具 run_amplifier），均为注册表环节。
集合是显式常量，不随注册表增减：私有开发树的注册表里多出的环节不会露给 Agent；导出树的注册表恰好只含这些环节。
提示词只引用这些环节的工具，test/common/ce_agent.py 钉住「提示词引用的工具 == 这里暴露的工具」且 AGENT_STAGES 都在注册表里（缺了就报错，两棵树同一口径）。
不执行任意 shell：环节由 stage_tools 按注册表命令起，argv 无 shell。
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
COMMON = os.path.abspath(os.path.join(HERE, "..", "common"))
if COMMON not in sys.path:
    sys.path.insert(0, COMMON)
import roots  # noqa: E402
import stage_tools  # noqa: E402

#: 通用工具（stage_tools 的七个）；环节工具只收下面这些
GENERIC_TOOLS = ("list_stages", "describe_stage", "list_runs", "get_run_status", "list_run_artifacts", "read_run_artifact", "write_run_input")
AGENT_STAGES = ("example_ring", "siepic_drc", "siepic_verify", "siepic_netlist", "siepic_sim", "pds_build", "sequencer", "amplifier")
SEQUENCER_TOOL = "run_sequencer"     # = "run_" + 注册表环节 sequencer
RESULT_MAX_CHARS = 16000


def _tail(text, n=3000):
    return text if len(text) <= n else "…" + text[-n:]


class AgentTools:
    def __init__(self, workspace, registry=None, timeout_s=None):
        kw = {"registry": registry} if registry else {}
        self.ts = stage_tools.Toolset(workspace=workspace, timeout_s=timeout_s, **kw)
        self.workspace = self.ts.workspace
        names = set(GENERIC_TOOLS) | {"run_" + s for s in AGENT_STAGES}
        self._defs = [t for t in self.ts.tools() if t["name"] in names]
        self._read_only = {t["name"]: t["read_only"] for t in self._defs}

    # ---- 对外接口 ----
    def tools(self):
        return list(self._defs)

    def names(self):
        return [t["name"] for t in self._defs]

    def is_read_only(self, name):
        return self._read_only.get(name)

    def openai_tools(self):
        return [{"type": "function", "function": {"name": t["name"], "description": t["description"], "parameters": t["input_schema"]}} for t in self._defs]

    def call(self, name, args):
        """返回可 JSON 序列化的 dict；预期失败 ok=False，不抛。"""
        if name not in self._read_only:
            return {"ok": False, "error": {"code": "unknown_tool", "message": "No such tool: %r. Available: %s" % (name, ", ".join(self.names()))}}
        if not isinstance(args, dict):
            return {"ok": False, "error": {"code": "invalid_arguments", "message": "Tool arguments must be a JSON object."}}
        return self.ts.call(name, args)


def render_result(res, limit=RESULT_MAX_CHARS):
    """工具结果 -> 送给模型的 JSON 文本（超长截断并注明）。"""
    text = json.dumps(res, ensure_ascii=False, default=str)
    return text if len(text) <= limit else text[:limit] + '…[truncated, %d chars total]' % len(text)
