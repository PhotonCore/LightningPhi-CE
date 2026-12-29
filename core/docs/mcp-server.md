## LightningAgent stage tools (MCP server)

`scripts/common/stage_mcp_server.py` is an MCP (Model Context Protocol) server that talks over standard input/output (stdio).
It exposes the flow stages registered in the stage registry (`scripts/common/flow-stages.json`) as tools. It has no UI and opens no network port, so any MCP-capable client can connect.
The tool list is generated from the registry: every stage registered in this release gets a `run_<stage>` tool, and no stage outside the registry ever appears.

### Install

```bash
python3 -m pip install -r scripts/common/stage-mcp-requirements.txt   # a single item: the official mcp SDK (MIT)
python3 scripts/common/stage_mcp_server.py --help
```

### Tools

| Tool | Purpose |
|---|---|
| `list_stages` | Lists the registered stages: id, description, execution class, input / output artifact types, and whether this machine can run the stage (what is missing is spelled out) |
| `describe_stage` | One stage's inputs / outputs, parameter JSON Schema, and dependency checks |
| `run_<stage>` | Runs a stage. The parameters are the stage's parameter schema, plus an optional `run_id` (generated if omitted) and `background` (run in the background). Returns a `stage.json` summary (status, duration, metrics, error) and the artifact paths |
| `write_run_input` | Writes an input file (layout GDS, netlist, requirement JSON, and so on) into a run directory for a stage to read |
| `list_runs` / `get_run_status` | Lists runs; reports the status of each stage in a run (including stages still running in the background) |
| `list_run_artifacts` / `read_run_artifact` | Lists / reads the artifacts in a run directory |

The run directory is `<workspace>/runs/<run_id>/<stage>/`. The workspace defaults to `out/` under the repository root (so `out/runs/<run_id>/`)
and can be changed with `--workspace <absolute path>` or the environment variable `ACCEL_WORKSPACE`.

On failure a tool returns `isError`, and the structured result carries a stable error code: `missing_dependency` (an external dependency is missing, such as a container runtime), `missing_input` (a required input is missing, with a hint about the upstream stage),
`invalid_params` (the parameters do not match the schema), `stage_failed` (the stage itself failed, with the reason from `stage.json`), `disk_quota`, `remote_only`, `timeout`, and others.

### Connecting from an MCP client

For Claude Desktop style clients (`claude_desktop_config.json`; other clients use the same `mcpServers` form):

```json
{
  "mcpServers": {
    "lightningphi-stages": {
      "command": "python3",
      "args": [
        "/absolute/path/to/repo/scripts/common/stage_mcp_server.py",
        "--workspace", "/absolute/path/to/workspace"
      ],
      "env": {
        "ACCEL_LOCAL_DISK_QUOTA_GB": "20"
      }
    }
  }
}
```

Notes: `command` must be the Python that has `mcp` installed (for a virtual environment, give the absolute path of its `python`); write all paths as absolute paths; the server runs stages with the repository root as the working directory.
Stages that execute inside a tool image (such as the SiEPIC `siepic_*` stages) also need docker and a local disk quota on the machine (`ACCEL_LOCAL_DISK_QUOTA_GB`; without it the run is refused),
or a configured execution backend (`EPDA_BACKEND_PROFILE`). When these are missing the tool returns an error right away (`missing_dependency` for missing docker, `no-disk-quota` for a missing quota, each naming what is missing) and never fails silently.

Claude Code command line:

```bash
claude mcp add lightningphi-stages -- python3 /absolute/path/to/repo/scripts/common/stage_mcp_server.py --workspace /absolute/path/to/workspace
```

### Running locally in CE (no container)

The Community Edition has no `scripts/photonics-tools.sh` or `stage_run.py`, and no execution backend or disk quota. The server then switches automatically to "local direct run":
the eight stages `example_ring`, `siepic_drc`, `siepic_verify`, `siepic_netlist`, `siepic_sim`, `pds_build`, `sequencer` and `amplifier` run the commands registered in the registry using the server's own Python
(the container wrapper prefix is dropped, and `python3` is replaced by the interpreter the server runs on). No docker is needed. Everything else is unchanged: parameters pass the same schema, required inputs are still checked, and `stage.json` and the run records are written by the stage itself into `<workspace>/runs/<run id>/<stage>/`.
Installations that have a container wrapper script (the private repository) keep the default behavior; to force a local direct run, set the environment variable `EPDA_LOCAL_EXEC=1`.

The machine needs the following (if any is missing, both `run_*` and the `problems` field of `list_stages` say what is missing, with error code `missing_dependency`):

- the `klayout` executable (for example `apt install klayout`), on the server process's `PATH`;
- these Python packages in the interpreter the stage driver uses: `klayout`, `siepic` (module name SiEPIC), `siepic_ebeam_pdk`, `opics`, `numpy`, `pyyaml`, `defusedxml`.
  The interpreter the driver uses to start the runner is set by the environment variable `EPDA_SIEPIC_PYTHON`; if unset it is the server's own interpreter, so installing everything into the same virtual environment is simplest.

Connection example (`command` is the virtual environment's python; `PATH` must contain `klayout`):

```json
{"mcpServers": {"lightningphi-stages": {
  "command": "/absolute/path/venv/bin/python",
  "args": ["/absolute/path/to/repo/scripts/common/stage_mcp_server.py", "--workspace", "/absolute/path/to/workspace"],
  "env": {"PATH": "/absolute/path/venv/bin:/usr/bin:/bin"}}}}
```

A typical chain (single ring resonator): the layout is generated by a stage, so there is no need to produce a file on the command line first and load it:

1. `run_example_ring`: `run_id=ring1`, with optional `r_um` (ring radius, default 10 µm) and `g_um` (coupling gap, default 0.2 µm). The returned `stage_json.artifacts` contains the layout path `example_ring/ring.gds`.
   The EBeam compact model covers only a few (r, g) data points. Off those points the layout is still produced, but `run_siepic_sim` with `lut_exact` refuses it; the default table lookup result must not be taken as a simulation of that (r, g);
2. `run_siepic_drc` / `run_siepic_verify` / `run_siepic_netlist`: `run_id=ring1`, `gds=example_ring/ring.gds`;
3. `run_siepic_sim`: `run_id=ring1` (the netlist is taken from the `siepic_netlist` output of the same run);
4. `read_run_artifact`: read artifacts such as `siepic_sim/sparams.json`.

If you already have your own GDS, write it into the run directory with `write_run_input` and point the `gds` parameter at it.
`run_pds_build` (the `task` parameter is a layout task object), `run_sequencer`, `run_amplifier` and `run_example_ring` need no input file.
Local direct run covers only these eight stages. `example_ring` and the four siepic stages likewise need `klayout` and the Python packages above; `pds_build` additionally needs the Python package `gdsfactory`, `sequencer` needs `iverilog`, and `amplifier` needs `ngspice`. When one is missing, the error is likewise `missing_dependency` and names it.

### Using it without a UI

1. Hand it to an MCP-capable agent: connect as above, then state the requirement in natural language. The client's model first calls `list_stages` / `describe_stage`, writes files with `write_run_input` if needed, and then calls `run_<stage>`.
2. Call it from a script (stdio client of the official SDK):

```python
import anyio, json, sys
from mcp import Client
from mcp.client.stdio import StdioServerParameters

async def main():
    server = StdioServerParameters(command=sys.executable, args=["scripts/common/stage_mcp_server.py", "--workspace", "/tmp/lphi-ws"])
    async with Client(server) as c:
        print([t.name for t in (await c.list_tools()).tools])
        await c.call_tool("write_run_input", {"run_id": "demo", "path": "chip.gds", "content_base64": "<base64 of the GDS>"})
        r = await c.call_tool("run_siepic_drc", {"run_id": "demo", "gds": "chip.gds"})
        print(json.dumps(r.structured_content, ensure_ascii=False, indent=2))

anyio.run(main)
```

3. Without MCP at all: a stage is a command line plus files to begin with. `ACCEL_WORKSPACE=<workspace> python3 scripts/common/stage_run.py --stage <stage> --run-id <run id> --params '{...}'` goes through the same entry point as the MCP tools, and the artifacts land in the same run directory.

### Security boundaries

- The server only launches `stage_run.py` (in local direct run, the fixed commands registered in the registry, limited to the eight stages above). The argument list is fixed and never passes through a shell, and there is no tool for running arbitrary commands.
- Every path parameter is a path relative to the run directory. Paths containing `..`, absolute paths, backslashes, or empty components are always rejected. Reads and writes open each path level in turn and do not follow symbolic links (symbolic links, device files, and files with multiple hard links are neither read nor written), so files outside the run directory cannot be read.
- Reads are size-limited (at most 1 MiB); writes are size-limited (5 MiB), accept only whitelisted extensions, and cannot overwrite `run.json` / `stage.json` / `stage.log` / `events.jsonl`.
- Stage parameters first pass the registry's parameter schema (value ranges, enums, anchored regular expressions); parameters that fail do not start a run.
