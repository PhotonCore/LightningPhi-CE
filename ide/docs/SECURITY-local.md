# Running LightningPhi locally: security notes

This edition of the IDE runs on your own machine, for one user. It has **no sandbox, no login, no tenant isolation**.
Everything the IDE and its agent start runs with the permissions of the operating-system account that started the IDE.
Read this page before you open a project you did not write, or before you let the agent work unattended.

## 1. What runs on your machine, and with what rights

| What | Where it runs | Rights |
| --- | --- | --- |
| Flow stages (SiEPIC checks and simulation, parameter sweeps, PDS builds, the sequencer and amplifier examples) | Started as `bash -lc <registry command>` in the workspace | Your account. Stage scripts import Python files from the workspace. |
| User content run by the Layout, Schematic and Simulation views: SPICE netlists, PCell and KLayout scripts, xschem rendering, ngspice runs | Started directly as `klayout`, `ngspice`, `xschem`, `python3` and similar, with the working directory set to `<workspace>/runs/<run id>/` | Your account. A netlist can contain `.control` blocks that run shell commands; a Python or KLayout script can do anything Python can. |
| Anything the agent writes to the workspace (netlists, design scripts) and then runs through the flow tools | As above | Your account. |
| The integrated terminal, tasks, VS Code extensions installed from the extension registry | Your account | Same as any editor. Extensions are code you install. |
| MCP servers you configure | Your account | A stdio MCP server is an arbitrary command. |
| Other Theia AI agents that ship with the platform (shell and file-writing tools) | Your account | Tool calls ask for confirmation by default. Do not set them to "always allow". |

There is no container, user namespace or system-call filter between these programs and your files, network and credentials.
The IDE can only limit what it controls itself (see section 3). It cannot make an executed netlist or script safe.

**Recommendation.** Run the IDE inside a container or a virtual machine that holds nothing you care about: no SSH keys, cloud credentials, browser profiles or unrelated source trees.
Never run it as `root`. Keep the workspace on a path of its own.

## 2. Network exposure

- The backend listens on the loopback interface only (`127.0.0.1` by default). Starting it with `LF_ISOLATION=local` (the default) on any other address makes it exit.
- There is no authentication. Any program running as any user on the same machine can connect to `127.0.0.1:<port>` and drive the IDE and its agent.
  On a shared host, use a machine or container that only you can log in to.
- Do not publish the port through a reverse proxy, port forward, tunnel or container port mapping. Doing so gives the whole network the access described in section 1.
- Browsers: any web page you visit can send requests to `127.0.0.1`. To stop pages from other sites (and DNS-rebinding pages) from using the IDE, this edition checks the `Host` header of every request and the `Origin` header of every state-changing request and every WebSocket upgrade.
  Only loopback addresses, `localhost`, and host names you list are accepted; everything else gets `403`.
  - `THEIA_HOSTS=127.0.0.1:3000,localhost:3000` or `LF_ALLOWED_HOSTS=name1,name2` add allowed host names (for example when you reach the IDE through an SSH tunnel under another name).
  - `LF_HOST_CHECK=0` turns the check off. Only do that if you know why.
- `LF_ISOLATION=sandbox` is not available in this edition. Setting it makes the backend exit at start with an explanation.

## 3. What the IDE restricts

These are guard rails against mistakes and against content that was not written for your machine. They are not a sandbox.

- **Workspace only.** Files the views hand to tools must be plain relative paths inside the workspace. `..`, absolute paths and symbolic links that leave the workspace are refused.
  Outputs go to `<workspace>/runs/<run id>/`. The workspace itself cannot be `/`, your home directory, or a system directory (`/etc`, `/usr`, `/var`, `/proc` and similar); runs are refused there.
- **No shell string building.** Tools are started with a fixed argument vector. Where a short `bash -c` script is needed, the only variable parts are workspace paths, and paths containing spaces, quotes, `$`, backticks, backslashes or similar characters are refused.
- **Limits.** User-content runs have a wall-clock limit (default 600 s, at most 3600 s) and a limit on the size of `runs/<run id>/` (512 MB; `LF_LOCAL_EXEC_OUT_MB` changes it). Captured output is capped. Flow-stage logs are capped (256 MB; `LF_LOCAL_EXEC_LOG_MB`). When a limit is hit the whole process group is killed and the run is marked as killed.
  Limits do not stop a program from writing elsewhere with your rights, from using the network, or from consuming CPU and memory within the time limit.
- **Missing tools are reported by name.** If `klayout`, `ngspice`, `iverilog`, a Python package or a PDK folder is missing, the run does not start and the message lists what is missing.
- **Agent tool budgets.** The agent's flow tools accept only relative paths without `..`, start only stages from the registry, and have a per-session run and wall-clock budget. Re-running with `force` and stages on a cluster ask for confirmation in the UI.
  Ordinary local stages do not ask each time.

## 4. Secrets and data leaving the machine

- Model endpoint API keys are stored in plain text in your user settings. Do not put them into a repository.
- Chat messages, file excerpts and tool results are sent to the model endpoint you configure. If it is a hosted service, that data leaves your machine.
- The helper that fetches plug-ins and Python wheels downloads from the extension registry and the Python package index. There is no allow-list.

## 5. Checklist before you start

1. Use a container or virtual machine; do not run as `root`; keep credentials out of it.
2. Keep the default loopback address and port; do not forward the port.
3. Open only projects whose scripts and netlists you are willing to run.
4. Leave tool confirmations at "confirm"; install only extensions and MCP servers you trust.
5. Keep API keys out of the workspace and out of version control.

## 6. Settings reference

| Variable | Effect |
| --- | --- |
| `EPDA_LOCAL_EXEC` | `1`: run stages and user content directly on this machine even if a container wrapper script is present. `0`: never. Unset: direct execution when no wrapper script is installed. |
| `EPDA_SIEPIC_PYTHON` | Python interpreter for stages (must be able to import KLayout, SiEPIC, SiEPIC-EBeam-PDK, opics, numpy, yaml, defusedxml for the SiEPIC stages; gdsfactory for the PDS stage). Default: `python3` on `PATH`. |
| `PDK_ROOT` | Folder that contains the PDK directories (for example `ihp-sg13g2`). |
| `LF_LOCAL_EXEC_OUT_MB`, `LF_LOCAL_EXEC_LOG_MB` | Size limits described in section 3. |
| `THEIA_HOSTS`, `LF_ALLOWED_HOSTS`, `LF_HOST_CHECK` | Host and origin check described in section 2. |
