#!/usr/bin/env python3
"""流程环节的 MCP 服务（stdio）：任何 MCP 客户端（Claude Desktop、IDE 插件、自写客户端）都能列出并运行已注册的环节。

    python3 scripts/common/stage_mcp_server.py [--workspace <绝对路径>] [--registry <flow-stages.json>] [--timeout-s N]

工具清单与行为在 stage_tools.py（与传输层无关）；本文件只是官方 `mcp` Python SDK 的 stdio 适配：
每次 tools/list 都按当前注册表重算，注册表里没有的环节不会出现（不写死任何内部环节）。
stdout 只走 MCP 协议；日志写 stderr。依赖：`pip install mcp`（MIT）。
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

try:
    import anyio
    import mcp_types as types
    from mcp.server.lowlevel import Server
    from mcp.server.stdio import stdio_server
except ImportError as e:     # 没装 SDK：明确说明怎么装，而不是一串回溯
    sys.stderr.write("Missing Python package `mcp` (the official MCP SDK, MIT): %s\nInstall: python3 -m pip install mcp\n" % e)
    sys.exit(3)

import flow_stages as FS  # noqa: E402
import stage_tools  # noqa: E402

NAME = "lightningphi-stages"
INSTRUCTIONS = ("LightningPhi flow stage tools. Call list_stages first to see which stages exist and whether this machine can run them; "
                "describe_stage shows the parameters. When a stage needs an input file (such as a layout GDS), write it into a run directory "
                "with write_run_input first, then call run_<stage> with the same run_id. "
                "Results are in runs/<run_id>/<stage>/; inspect them with get_run_status / list_run_artifacts / read_run_artifact.")


def build_server(tools):
    async def on_list_tools(ctx, params):
        return types.ListToolsResult(tools=[
            types.Tool(name=t["name"], description=t["description"], input_schema=t["input_schema"],
                       annotations=types.ToolAnnotations(read_only_hint=t["read_only"], open_world_hint=False))
            for t in tools.tools()])

    async def on_call_tool(ctx, params):
        res = await anyio.to_thread.run_sync(tools.call, params.name, params.arguments or {})
        return types.CallToolResult(content=[types.TextContent(type="text", text=json.dumps(res, ensure_ascii=False, indent=2, default=str))],
                                    structured_content=res, is_error=not res.get("ok", False))

    return Server(NAME, version="1", instructions=INSTRUCTIONS, on_list_tools=on_list_tools, on_call_tool=on_call_tool)


async def serve(tools):
    server = build_server(tools)
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--workspace", help="Absolute workspace path (default ACCEL_WORKSPACE, then <platform root>/out; run directories are under its runs/)")
    ap.add_argument("--registry", default=FS.PATH, help="Stage registry (default: the flow-stages.json shipped with the repository)")
    ap.add_argument("--timeout-s", type=float, help="Wall-clock limit of a single stage (default %d)" % stage_tools.RUN_TIMEOUT_S)
    a = ap.parse_args(argv)
    try:
        tools = stage_tools.Toolset(registry=a.registry, workspace=a.workspace, timeout_s=a.timeout_s)
    except (ValueError, OSError) as e:
        sys.stderr.write("Failed to start: %s\n" % e)
        return 2
    anyio.run(serve, tools)
    return 0


if __name__ == "__main__":
    sys.exit(main())
