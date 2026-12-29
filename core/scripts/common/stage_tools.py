#!/usr/bin/env python3
"""把流程环节注册表（flow-stages.json）暴露成一组「工具」：与传输层无关的核心（MCP 适配在 stage_mcp_server.py）。

工具清单完全由注册表派生，不写死任何环节：注册表里有哪些环节，就有哪些 `run_<环节id>`；导出版注册表只留若干环节，工具就只剩那些。

    list_stages                列出已注册环节（id / 域 / 说明 / 执行类别 / 输入输出 kind / 本机是否具备运行条件）
    describe_stage             一个环节的输入输出、参数 JSON Schema、依赖检查
    run_<环节id>               运行一个环节：落到 <工作区>/runs/<run_id>/，返回 stage.json 摘要与产物路径
    list_runs / get_run_status 运行列表、某次运行各环节状态（含后台运行中的）
    list_run_artifacts / read_run_artifact   列出 / 读取运行目录里的产物
    write_run_input            把输入文件（如版图 GDS、网表）写进某次运行目录，供环节读取

运行就是 `stage_run.py`（与命令行同一入口，不经 shell）；没有它的安装（CE）走「本机直跑」，见下。本模块只做：参数校验（flow_stages.render_params，与命令行同一套规则）、
起跑前依赖检查（输入缺失 / 命令脚本缺失 / 缺容器运行时都给明确错误）、把结果整理成摘要。

本机直跑（CE）：没有容器、执行后端、磁盘配额时，LOCAL_STAGES 里的环节不经 stage_run.py，直接起注册表命令（去掉 `scripts/photonics-tools.sh exec ` 前缀，
`python3` 换成当前解释器）。自动启用条件：环境变量 EPDA_LOCAL_EXEC=1，或安装里没有 scripts/photonics-tools.sh；不在 LOCAL_STAGES 里的环节不受影响（照旧走 stage_run.py）。
参数、输入检查与命令行同一套（render_params / satisfied），命令仍是注册表里登记的固定 argv、无 shell；stage.json 与运行记录由环节驱动自己写（runlog）。
起跑前另查本机依赖（klayout 可执行程序与 Python 包），缺了返回 missing_dependency 并列出缺什么。

工作区：缺省 <平台根>/out（运行目录即 out/runs/<run_id>），可用 ACCEL_WORKSPACE 或构造参数改。
安全边界：不执行任意命令（只起 stage_run.py，argv 固定、无 shell）；工作区之内的读写都经 safe_fs / safefs 逐级 openat + O_NOFOLLOW
（符号链接、设备、多硬链接文件一律不读不写）；路径参数一律是相对运行目录的路径，含 `..` / 绝对路径 / 反斜杠 / NUL 直接拒绝；
读限长、写限长且只收白名单扩展名，不能覆盖运行清单与环节状态文件。
"""
import base64
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import flow_stages as FS  # noqa: E402
import roots  # noqa: E402
import runlog  # noqa: E402
import safe_fs  # noqa: E402

ROOT = roots.PLATFORM_ROOT
STAGE_RUN = os.path.join(HERE, "stage_run.py")
RUN_TIMEOUT_S = 3600
READ_DEFAULT_BYTES = 64 * 1024
READ_MAX_BYTES = 1024 * 1024
READ_FILE_LIMIT = 16 * 1024 * 1024        # 底层整文件读取的上限（返回给调用方的仍最多 READ_MAX_BYTES，超出部分截断并标 truncated）
WRITE_MAX_BYTES = 5 * 1024 * 1024
WRITE_EXTS = ("json", "jsonl", "csv", "tsv", "txt", "md", "yaml", "yml", "gds", "oas", "lyp", "spi", "sp", "cir", "net", "s1p", "s2p", "s3p", "s4p")
#: 运行目录里由平台自己写的文件，工具不许覆盖
PROTECTED_NAMES = ("run.json", "events.jsonl", "stage.json", "stage.log")
REL_PART_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$")
STAGE_ID_RE = FS.ID_RE
TAIL_BYTES = 4000
SUMMARY_METRICS_BYTES = 8000
ARTIFACTS_SHOWN = 200
#: 起跑前要容器运行时的执行类别由注册表 envs.<类别>.backend 决定；有这些之一就视为配了执行后端
def _backend_config_envs():
    import exec_backend as EB
    return EB.config_env_names()


BACKEND_PROFILE_ENV = "EPDA_EXEC_BACKENDS"
BACKEND_PROFILE_FILE = "~/.config/epda/execution-backends.json"

#: 本机直跑模式：环境变量、容器包装前缀、可直跑的环节及其依赖
LOCAL_EXEC_ENV = "EPDA_LOCAL_EXEC"
WRAPPER = "scripts/photonics-tools.sh"
WRAPPER_PREFIX = WRAPPER + " exec "
RUNNER_PY_ENV = "EPDA_SIEPIC_PYTHON"      # 与 pic/common/siepic/driver.py 选 runner 解释器的规则一致
LOCAL_STAGES = ("example_ring", "siepic_drc", "siepic_verify", "siepic_netlist", "siepic_sim", "pds_build", "sequencer", "amplifier")


def _pro_local_stages():
    """私有开发树里另外可本机直跑的环节：同目录 stage_tools_pro.py 的 LOCAL_STAGES_PRO。文件不存在 = 社区版，基础功能照常。"""
    try:
        import stage_tools_pro
    except ModuleNotFoundError as e:
        if e.name != "stage_tools_pro":
            raise
        return ()
    return tuple(getattr(stage_tools_pro, "LOCAL_STAGES_PRO", ()))


LOCAL_STAGES += _pro_local_stages()      # 名字不在注册表里的环节在这里不产生任何效果
LOCAL_BINS = ("klayout",)
LOCAL_MODULES = ("klayout", "SiEPIC", "siepic_ebeam_pdk", "opics", "numpy", "yaml", "defusedxml")   # 同 test/common/ce_ring_smoke.py
LOCAL_NEEDS = {"pds_build": ((), ("gdsfactory",)), "sequencer": (("iverilog",), ()), "amplifier": (("ngspice",), ())}   # 环节 -> (可执行程序, Python 包)；不在表里的用上面两项

_DROP_KEYS = ("flag", "as", "label", "unit")


class ToolError(Exception):
    """工具调用的预期失败：code 是稳定的机器可读码，message 是给人 / 模型看的说明。"""

    def __init__(self, code, message, **extra):
        super().__init__(message)
        self.code, self.message, self.extra = code, message, extra

    def payload(self):
        return {"ok": False, "error": {"code": self.code, "message": self.message, **self.extra}}


def _json_schema(node):
    """params_schema 的一个节点 -> JSON Schema（去掉 flag / as 等命令渲染用的键，label / unit 并进说明）。"""
    if not isinstance(node, dict):
        return node
    out = {}
    for k, v in node.items():
        if k in _DROP_KEYS:
            continue
        if k == "properties":
            out[k] = {n: _json_schema(c) for n, c in v.items()}
        elif k == "items":
            out[k] = _json_schema(v)
        else:
            out[k] = v
    if node.get("type") == "object":
        out["additionalProperties"] = False
    title, unit = node.get("label"), node.get("unit")
    if title:
        out["title"] = title
    if unit:
        out["description"] = ("%s (unit: %s)" % (out["description"], unit)) if out.get("description") else "Unit: %s" % unit
    return out


def params_json_schema(stage):
    """环节的参数 JSON Schema（不含 run_id / background）；没有 params_schema 的环节是空对象。"""
    raw = stage.get("params_schema")
    if not raw:
        return {"type": "object", "properties": {}, "additionalProperties": False}
    sch = {"type": "object", "properties": {n: _json_schema(d) for n, d in raw["params"].items()}, "additionalProperties": False}
    if raw.get("required"):
        sch["required"] = list(raw["required"])
    notes = []
    for g in raw.get("exclusive", []):
        notes.append("Cannot be given together: %s" % " / ".join(g))
    for r in raw.get("required_when", []):
        notes.append("When %s is %s, these must be given: %s" % (r["param"], r["equals"], " / ".join(r["require"])))
    if notes:
        sch["description"] = "；".join(notes)
    return sch


def _tail(text, n=TAIL_BYTES):
    return text if len(text) <= n else "…" + text[-n:]


class Toolset:
    def __init__(self, registry=FS.PATH, workspace=None, timeout_s=None):
        self.registry = registry
        ws = workspace or os.environ.get(roots.ENV_WORKSPACE) or os.path.join(ROOT, "out")
        if not os.path.isabs(ws):
            raise ValueError("The workspace must be an absolute path: %r" % ws)
        os.makedirs(os.path.join(ws, "runs"), exist_ok=True)
        self.workspace = os.path.realpath(ws)
        os.environ[roots.ENV_WORKSPACE] = self.workspace      # roots.run_dir 等读这个；子进程同值
        self.timeout_s = timeout_s or float(os.environ.get("STAGE_MCP_TIMEOUT_S", RUN_TIMEOUT_S))
        self._doc, self._mtime = None, None
        self._lock = threading.Lock()
        self._active = {}        # (run_id, stage) -> {"started", "rc"|None, "pid"}
        self.doc()               # 注册表不合格启动即停

    # ---- 注册表 ----
    def doc(self):
        m = os.stat(self.registry).st_mtime_ns
        if self._doc is None or m != self._mtime:
            self._doc, self._mtime = FS.load_doc(self.registry), m
        return self._doc

    def stage(self, stage_id):
        for s in self.doc()["stages"]:
            if s["id"] == stage_id:
                return s
        raise ToolError("unknown_stage", "Unregistered stage %r (registered: %s)" % (stage_id, " / ".join(s["id"] for s in self.doc()["stages"])))

    # ---- 工具清单 ----
    def tools(self):
        """[{name, description, input_schema, read_only}]；每次调用都按当前注册表重算。"""
        ids = [s["id"] for s in self.doc()["stages"]]
        run_id = {"type": "string", "pattern": roots.RUN_ID_RE.pattern, "description": "Run id (the run directory name)"}
        stage_enum = {"type": "string", "enum": ids, "description": "Stage id"}
        obj = lambda props, req=(): {"type": "object", "properties": props, "required": list(req), "additionalProperties": False}  # noqa: E731
        out = [
            {"name": "list_stages", "read_only": True, "description": "List the registered flow stages: id, description, execution class, input / output artifact kinds, and whether this machine can run each stage.",
             "input_schema": obj({"domain": {"type": "string", "enum": list(FS.DOMAINS), "description": "List only one domain"}})},
            {"name": "describe_stage", "read_only": True, "description": "Show one stage's inputs / outputs, parameter JSON Schema and dependency check.",
             "input_schema": obj({"stage": stage_enum}, ["stage"])},
            {"name": "list_runs", "read_only": True, "description": "List the existing runs in the workspace (newest first) with the status of each stage.", "input_schema": obj({})},
            {"name": "get_run_status", "read_only": True, "description": "stage.json summary of every stage in a run (status / duration / metrics / errors), including stages still running in the background.",
             "input_schema": obj({"run_id": run_id}, ["run_id"])},
            {"name": "list_run_artifacts", "read_only": True, "description": "List the files in a run directory (paths relative to the run directory, and sizes); can be limited to one stage.",
             "input_schema": obj({"run_id": run_id, "stage": stage_enum}, ["run_id"])},
            {"name": "read_run_artifact", "read_only": True, "description": "Read one artifact in the run directory (path relative to the run directory); text is returned as is, binary as base64. Length-limited.",
             "input_schema": obj({"run_id": run_id, "path": {"type": "string", "maxLength": 512, "description": "Path relative to the run directory, e.g. netlist/netlist.spi"},
                                  "max_bytes": {"type": "integer", "minimum": 1, "maximum": READ_MAX_BYTES, "description": "Maximum number of bytes to read, default %d" % READ_DEFAULT_BYTES}},
                                 ["run_id", "path"])},
            {"name": "write_run_input", "read_only": False,
             "description": "Write an input file into a run directory (for stages to read, e.g. GDS layout, netlist, requirements JSON). The path is relative to the run directory; allowed extensions: %s; a single file must not exceed %d MB." % ("/".join(WRITE_EXTS), WRITE_MAX_BYTES >> 20),
             "input_schema": {"type": "object", "additionalProperties": False, "required": ["run_id", "path"],
                              "properties": {"run_id": run_id, "path": {"type": "string", "maxLength": 512},
                                             "text": {"type": "string", "description": "Text content (alternative to content_base64)"},
                                             "content_base64": {"type": "string", "description": "Base64 of binary content (alternative to text)"}}}},
        ]
        for s in self.doc()["stages"]:
            sch = params_json_schema(s)
            sch["properties"]["run_id"] = {**run_id, "description": "Run id; by default generated automatically as <UTC time>-%s. To continue after an existing run (reading upstream artifacts) give the same run id" % s["id"]}
            sch["properties"]["background"] = {"type": "boolean", "description": "true = return immediately and run in the background, poll progress with get_run_status; default false = wait until finished"}
            if s["needs_design"]:
                sch["properties"]["design"] = {"type": "string", "maxLength": 128, "description": "Design point: workspace-relative path params/digital/<name>.json, or dse / <run id>/dse"}
                sch["properties"]["spec"] = {"type": "string", "maxLength": 128, "description": "Exploration spec: workspace-relative path spec/digital/<name>.json"}
            note = "Inputs: %s; outputs: %s; execution class: %s" % (", ".join(i["kind"] for i in s["inputs"]) or "none", ", ".join(sorted({o["kind"] for o in s["outputs"]})) or "none", s["env"])
            out.append({"name": "run_" + s["id"], "read_only": False, "description": "Run stage %s: %s. %s. Artifacts are written under runs/<run_id>/%s/ in the run directory." % (s["id"], s["label"], note, s["id"]),
                        "input_schema": sch})
        return out

    def call(self, name, args):
        """调用一个工具，返回可 JSON 序列化的 dict（成功 ok=True；预期失败 ok=False + error{code,message}，不抛）。"""
        args = dict(args or {})
        try:
            if name.startswith("run_"):
                return self.run_stage(self.stage(name[4:])["id"], args)
            fn = {"list_stages": self.list_stages, "describe_stage": self.describe_stage, "list_runs": self.list_runs,
                  "get_run_status": self.get_run_status, "list_run_artifacts": self.list_run_artifacts,
                  "read_run_artifact": self.read_run_artifact, "write_run_input": self.write_run_input}.get(name)
            if fn is None:
                raise ToolError("unknown_tool", "No such tool: %r" % name)
            return fn(**args)
        except ToolError as e:
            return e.payload()
        except TypeError as e:
            return ToolError("invalid_arguments", "Invalid parameters: %s" % e).payload()
        except (roots.RootsError, safe_fs.UnsafePath) as e:
            return ToolError("path_rejected", str(e)).payload()

    # ---- 依赖检查 ----
    def local_exec(self, stage):
        """这个环节本机直跑吗：只限 LOCAL_STAGES；EPDA_LOCAL_EXEC=1 或安装里没有容器包装脚本时启用。"""
        return stage["id"] in LOCAL_STAGES and (os.environ.get(LOCAL_EXEC_ENV) == "1" or not os.path.isfile(os.path.join(ROOT, WRAPPER)))

    def _runner_python(self):
        p = os.environ.get(RUNNER_PY_ENV) or "/photonics/venv/bin/python"
        return p if os.path.isfile(p) else sys.executable

    def _local_missing(self, stage_id=None):
        """本机直跑要的依赖里缺哪些（文字列表；按 runner 解释器查 Python 包，结果缓存）。"""
        bins, mods = LOCAL_NEEDS.get(stage_id, (LOCAL_BINS, LOCAL_MODULES))
        miss = ["%s executable (not on PATH)" % b for b in bins if not shutil.which(b)]
        py = self._runner_python()
        key = (py, os.environ.get("PATH"), mods)
        if getattr(self, "_mod_cache", (None,))[0] != key:
            code = "import importlib.util as u;print(' '.join(m for m in %r if u.find_spec(m) is None))" % (mods,)
            try:
                r = subprocess.run([py, "-I", "-c", code], capture_output=True, text=True, timeout=60)
                res = ["Interpreter %s cannot start: %s" % (py, r.stderr.strip()[-200:])] if r.returncode else ["python package " + m for m in r.stdout.split()]
            except (OSError, subprocess.TimeoutExpired) as e:
                res = ["Interpreter %s cannot start: %s" % (py, e)]
            self._mod_cache = (key, res)
        return miss + self._mod_cache[1]

    def _local_command(self, stage):
        """本机直跑的命令串：注册表命令去掉容器包装前缀，python3 换成当前解释器。"""
        cmd = stage["command"].replace(WRAPPER_PREFIX, "", 1)
        return shlex.quote(sys.executable) + cmd[len("python3"):] if cmd.startswith("python3 ") else cmd

    def readiness(self, stage):
        """本机能不能跑这个环节（不看输入，只看环境）：返回 [] 或问题列表 [{code, message}]。"""
        problems = []
        local = self.local_exec(stage)
        for t in FS.command_targets({"command": stage["command"].replace(WRAPPER_PREFIX, "", 1)} if local else stage):
            if not os.path.isfile(os.path.join(ROOT, t)):
                problems.append({"code": "missing_dependency", "message": "The script referenced by the stage command is not in this installation: %s" % t})
        if local:
            miss = self._local_missing(stage["id"])
            if miss:
                problems.append({"code": "missing_dependency", "message": "Missing dependencies for running locally: " + "；".join(miss)})
        elif not os.path.isfile(STAGE_RUN):
            problems.append({"code": "missing_dependency", "message": "Missing scripts/common/stage_run.py"})
        env = FS.env_entry(self.doc()["envs"], stage["env"])
        if env.get("backend") and "local" in FS.stage_backends(stage) and not local:
            remote = any(os.environ.get(n) for n in _backend_config_envs()) or os.path.exists(os.path.expanduser(BACKEND_PROFILE_FILE))
            if not shutil.which("docker") and not remote:
                problems.append({"code": "missing_dependency", "message": "Stage %s has to run inside a tool image: this machine has no docker and no execution backend configuration (%s or %s)" % (
                    stage["id"], BACKEND_PROFILE_ENV, BACKEND_PROFILE_FILE)})
        if "local" not in FS.stage_backends(stage):
            problems.append({"code": "remote_only", "message": "Stage %s runs remotely only: %s" % (stage["id"], stage.get("remote_only_reason", ""))})
        return problems

    # ---- 查询类 ----
    def list_stages(self, domain=None):
        rows = []
        for s in self.doc()["stages"]:
            if domain and s["domain"] != domain:
                continue
            probs = self.readiness(s)
            rows.append({"id": s["id"], "domain": s["domain"], "label": s["label"], "env": s["env"],
                         "inputs": [{"kind": i["kind"], "need": i["need"], **({"param": i["param"]} if "param" in i else {})} for i in s["inputs"]],
                         "outputs": sorted({o["kind"] for o in s["outputs"]}), "tool": "run_" + s["id"],
                         "runnable_here": not probs, **({"problems": probs} if probs else {})})
        return {"ok": True, "stages": rows}

    def describe_stage(self, stage):
        s = self.stage(stage)
        caps = next(c for c in FS.capabilities(self.registry)["stages"] if c["id"] == stage)
        probs = self.readiness(s)
        return {"ok": True, "id": s["id"], "domain": s["domain"], "label": s["label"], "env": s["env"],
                "env_meaning": FS.env_entry(self.doc()["envs"], s["env"])["label"], "needs_design": s["needs_design"],
                "inputs": caps["inputs"], "outputs": caps["outputs"], "requires": s["requires"], "after": s.get("after", []),
                **({"expected_s": s["expected_s"]} if "expected_s" in s else {}),
                **({"pdk": s["pdk"]} if "pdk" in s else {}),
                "params_schema": params_json_schema(s), "runnable_here": not probs, "problems": probs, "tool": "run_" + s["id"],
                "output_dir": "runs/<run_id>/%s/" % s["id"]}

    def _run_rel(self, run_id):
        if not isinstance(run_id, str) or not roots.RUN_ID_RE.match(run_id) or run_id in roots.RESERVED_RUN_IDS:
            raise ToolError("invalid_run_id", "Invalid run_id (%s): %r" % (roots.RUN_ID_RE.pattern, run_id))
        return "runs/" + run_id

    def _rel_path(self, run_id, path):
        """相对运行目录的路径 -> 相对工作区的路径；不合规抛 ToolError。"""
        base = self._run_rel(run_id)
        if not isinstance(path, str) or not path or "\x00" in path or "\\" in path or path.startswith("/"):
            raise ToolError("path_rejected", "The path must be a plain path relative to the run directory: %r" % (path,))
        parts = path.split("/")
        if any(p in ("", ".", "..") for p in parts) or len(parts) > 8:
            raise ToolError("path_rejected", "The path contains . / .. / an empty component, or is too deep: %r" % path)
        if parts[0].startswith("-"):
            raise ToolError("path_rejected", "The path must not start with -: %r" % path)
        return base + "/" + path

    def _read_json(self, rel, limit=4 << 20):
        try:
            return json.loads(safe_fs.read_beneath(self.workspace, rel, limit))
        except (OSError, ValueError, safe_fs.UnsafePath):
            return None

    def _stage_summary(self, run_id, stage_id):
        d = self._read_json("runs/%s/%s/stage.json" % (run_id, stage_id))
        if not isinstance(d, dict):
            return None
        metrics = d.get("metrics", {})
        if len(json.dumps(metrics, ensure_ascii=False, default=str)) > SUMMARY_METRICS_BYTES:
            metrics = {"_truncated": True, "keys": sorted(metrics)[:50]}
        arts = d.get("artifacts") if isinstance(d.get("artifacts"), list) else []
        s = {"stage": stage_id, "status": d.get("status"), "started": d.get("started"), "finished": d.get("finished"), "elapsed_s": d.get("elapsed_s"),
             "metrics": metrics,
             "artifacts": [{"path": "%s/%s" % (stage_id, a.get("path")), "bytes": a.get("bytes"), "kind": a.get("kind")} for a in arts[:ARTIFACTS_SHOWN] if isinstance(a, dict)]}
        for k in ("error", "incomplete", "outputs", "inputs_defaulted", "quota"):
            if k in d:
                s[k] = d[k]
        if len(arts) > ARTIFACTS_SHOWN:
            s["artifacts_truncated"] = len(arts)
        return s

    def _stage_dirs(self, run_id):
        try:
            with os.scandir(os.path.join(self.workspace, "runs", run_id)) as it:
                return sorted(e.name for e in it if e.is_dir(follow_symlinks=False) and STAGE_ID_RE.match(e.name))
        except OSError:
            return []

    def list_runs(self):
        try:
            with os.scandir(os.path.join(self.workspace, "runs")) as it:
                names = sorted((e.name for e in it if e.is_dir(follow_symlinks=False) and roots.RUN_ID_RE.match(e.name) and e.name not in roots.RESERVED_RUN_IDS), reverse=True)
        except OSError:
            names = []
        runs = []
        for n in names[:100]:
            runs.append({"run_id": n, "stages": [{"stage": s, "status": (self._read_json("runs/%s/%s/stage.json" % (n, s), 1 << 20) or {}).get("status")} for s in self._stage_dirs(n)]})
        return {"ok": True, "runs": runs, "workspace_runs_dir": "runs"}

    def get_run_status(self, run_id):
        self._run_rel(run_id)
        if not os.path.isdir(os.path.join(self.workspace, "runs", run_id)):
            raise ToolError("unknown_run", "No such run: %s" % run_id)
        stages = [x for x in (self._stage_summary(run_id, s) for s in self._stage_dirs(run_id)) if x]
        with self._lock:
            active = [{"stage": st, "pid": v["pid"], "running_s": round(time.time() - v["started"], 1)} for (r, st), v in self._active.items() if r == run_id and v["rc"] is None]
        return {"ok": True, "run_id": run_id, "run_dir": "runs/" + run_id, "stages": stages, "active": active}

    def list_run_artifacts(self, run_id, stage=None):
        base = self._run_rel(run_id)
        if stage is not None:
            self.stage(stage)
            base += "/" + stage
        try:
            files, skipped = safe_fs.walk_beneath(self.workspace, base)
        except FileNotFoundError:
            raise ToolError("unknown_run", "No such run / stage directory: %s" % base)
        cut = len(("runs/%s/" % run_id))
        return {"ok": True, "run_id": run_id, "files": [{"path": p[cut:], "bytes": n} for p, n in files[:2000]], "truncated": len(files) > 2000,
                "skipped": [{"path": p[cut:], "reason": r} for p, r in skipped[:50]]}

    def read_run_artifact(self, run_id, path, max_bytes=READ_DEFAULT_BYTES):
        rel = self._rel_path(run_id, path)
        if not isinstance(max_bytes, int) or isinstance(max_bytes, bool) or not 1 <= max_bytes <= READ_MAX_BYTES:
            raise ToolError("invalid_arguments", "max_bytes must be an integer in 1..%d" % READ_MAX_BYTES)
        try:
            data = safe_fs.read_beneath(self.workspace, rel, READ_FILE_LIMIT)
        except FileNotFoundError:
            raise ToolError("not_found", "%s is not in the run directory" % path)
        total, data = len(data), data[:max_bytes]
        try:
            return {"ok": True, "path": path, "bytes": total, "truncated": total > max_bytes, "encoding": "utf-8", "content": data.decode("utf-8")}
        except UnicodeDecodeError:
            return {"ok": True, "path": path, "bytes": total, "truncated": total > max_bytes, "encoding": "base64", "content": base64.b64encode(data).decode()}

    def write_run_input(self, run_id, path, text=None, content_base64=None):
        rel = self._rel_path(run_id, path)
        if (text is None) == (content_base64 is None):
            raise ToolError("invalid_arguments", "Exactly one of text and content_base64 must be given")
        parts = path.split("/")
        if not all(REL_PART_RE.match(p) for p in parts):
            raise ToolError("path_rejected", "Path components may only contain letters / digits / _ . -: %r" % path)
        if parts[-1] in PROTECTED_NAMES or "." not in parts[-1] or parts[-1].rsplit(".", 1)[1].lower() not in WRITE_EXTS:
            raise ToolError("path_rejected", "This file name is not allowed (reserved name, or extension not in %s): %s" % ("/".join(WRITE_EXTS), parts[-1]))
        try:
            data = text.encode("utf-8") if text is not None else base64.b64decode(content_base64, validate=True)
        except (ValueError, UnicodeEncodeError):
            raise ToolError("invalid_arguments", "content_base64 is not valid base64")
        if len(data) > WRITE_MAX_BYTES:
            raise ToolError("too_large", "File is %d bytes, over the limit of %d" % (len(data), WRITE_MAX_BYTES))
        sb = safe_fs._sb
        root_fd = sb.open_root(self.workspace)
        try:
            dfd = sb.walk_dir(root_fd, ["runs", run_id] + parts[:-1], create=True)
        finally:
            os.close(root_fd)
        try:
            fd = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, 0o644, dir_fd=dfd)
            try:
                s = os.fstat(fd)
                if not stat.S_ISREG(s.st_mode) or s.st_nlink > 1:
                    raise ToolError("path_rejected", "The target is not a regular file or has several hard links: %s" % path)
                _write_all(fd, data)
            finally:
                os.close(fd)
        except OSError as e:
            raise ToolError("path_rejected", "Cannot write %s: %s" % (path, e))
        finally:
            os.close(dfd)
        return {"ok": True, "run_id": run_id, "path": path, "bytes": len(data)}

    # ---- 运行 ----
    def run_stage(self, stage_id, args):
        s = self.stage(stage_id)
        run_id = args.pop("run_id", None) or roots.new_run_id(stage_id)
        background = bool(args.pop("background", False))
        design, spec = args.pop("design", None), args.pop("spec", None)
        self._run_rel(run_id)
        params = args
        # 1) 参数：与命令行同一套校验
        if params or design or spec:
            if not s.get("params_schema"):
                raise ToolError("invalid_params", "Stage %s does not accept parameters: %s" % (stage_id, ", ".join(params) or "design/spec"))
            r = FS.render_params(FS.parse_params_schema(s["params_schema"]), params, run_id, stage_id, design=design, spec=spec)
            if "errors" in r:
                raise ToolError("invalid_params", FS.format_param_errors(r["errors"]), errors=r["errors"])
        # 2) 环境依赖
        probs = self.readiness(s)
        if probs:
            raise ToolError(probs[0]["code"], probs[0]["message"], problems=probs)
        # 3) 输入依赖：上游产物或参数直给
        run_dir = os.path.join(self.workspace, "runs", run_id)
        have = set(runlog.upstream_outputs(run_dir))
        given = dict(params)
        given.update({k: v for k, v in (("design", design), ("spec", spec)) if v})
        sat = FS.satisfied(s, have, given, self.doc())
        if not sat["ok"]:
            raise ToolError("missing_input", "Missing required input: " + "; ".join(m["hint"] for m in sat["missing"]), missing=sat["missing"])
        key = (run_id, stage_id)
        with self._lock:
            if key in self._active and self._active[key]["rc"] is None:
                raise ToolError("already_running", "Run %s: stage %s is still running" % (run_id, stage_id))
            self._active[key] = {"started": time.time(), "rc": None, "pid": None}
        if self.local_exec(s):
            argv = self._local_argv(s, run_id, run_dir, params, design, spec, key)
        else:
            argv = [sys.executable, STAGE_RUN, "--stage", stage_id, "--run-id", run_id]
            if params:
                argv += ["--params", json.dumps(params, ensure_ascii=False)]
            if design:
                argv += ["--design", design]
            if spec:
                argv += ["--spec", spec]
        if background:
            threading.Thread(target=self._exec, args=(key, argv), daemon=True).start()
            return {"ok": True, "started": True, "run_id": run_id, "stage": stage_id, "run_dir": "runs/" + run_id,
                    "hint": "Running in the background: use get_run_status to check progress"}
        return self._finish(key, self._exec(key, argv))

    def _local_argv(self, s, run_id, run_dir, params, design, spec, key):
        """本机直跑的 argv（与 stage_run.build 同口径：{run} 换成运行目录绝对路径，json_file 参数写进运行目录）。失败时释放占位后再抛。"""
        try:
            if design or spec:
                raise ToolError("invalid_params", "Stage %s does not take design / spec" % s["id"])
            roots.check_run_path(run_dir)
            command, args = self._local_command(s), []
            if params:
                r = FS.render_params(FS.parse_params_schema(s["params_schema"]), params, run_id, s["id"])
                args = r["args"]
                if "config" in r:
                    path = os.path.join(run_dir, "%s_config.json" % s["id"])
                    args = [a.replace(FS.quote(r["config"]["rel"]), FS.quote(path)) for a in args]
                    os.makedirs(run_dir, exist_ok=True)
                    roots.write_run_file(path, r["config"]["text"])
            return shlex.split((command + "".join(" " + a for a in args)).replace("{run}", FS.quote(run_dir)))
        except (ToolError, roots.RootsError):
            with self._lock:
                self._active.pop(key, None)
            raise

    def _exec(self, key, argv):
        env = dict(os.environ, **{roots.ENV_WORKSPACE: self.workspace})
        if self.local_exec(self.stage(key[1])):
            env[LOCAL_EXEC_ENV] = "1"        # 子进程（含需要再起环节的环节）同样不经容器包装
        rc, out, err = None, "", ""
        try:
            p = subprocess.Popen(argv, cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 text=True, errors="replace", start_new_session=True)       # 不经 shell；独立进程组便于超时整组终止
            with self._lock:
                self._active[key]["pid"] = p.pid
            try:
                out, err = p.communicate(timeout=self.timeout_s)
                rc = p.returncode
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)
                out, err = p.communicate()
                rc, err = "timeout", "Terminated after timeout of %ds\n%s" % (self.timeout_s, err)
        except OSError as e:
            rc, err = "spawn", str(e)
        finally:
            with self._lock:
                self._active[key]["rc"] = rc if rc is not None else -1
        return {"rc": rc, "stdout": out, "stderr": err}

    def _finish(self, key, res):
        run_id, stage_id = key
        summary = self._stage_summary(run_id, stage_id)
        base = {"run_id": run_id, "stage": stage_id, "run_dir": "runs/" + run_id, "exit_code": res["rc"], "stage_json": summary}
        rc = res["rc"]
        if rc == 0 and summary and summary.get("status") == "ok":
            return {"ok": True, **base}
        scode, smsg = _stderr_error(res["stderr"])
        smsg = smsg or next((ln.strip() for ln in reversed(res["stderr"].splitlines()) if ln.strip()), "")
        code = msg = None
        if rc == "timeout":
            code, msg = "timeout", res["stderr"].splitlines()[0]
        elif rc == "spawn":
            code, msg = "spawn_failed", res["stderr"]
        elif rc == 99:
            code, msg = scode or "missing_dependency", smsg or "An external condition the stage depends on is not met (exit code 99)"
        elif rc == 77:
            code, msg = "remote_only", smsg or "The stage runs remotely only"
        elif rc in (75, 76):
            code, msg = "disk_quota", (summary or {}).get("error") or smsg or "Disk quota insufficient / exceeded"
        elif rc == 2:
            code, msg = "invalid_request", smsg or "stage_run rejected this request"
        else:
            code, msg = "stage_failed", (summary or {}).get("error") or smsg or ("Stage exit code %s" % rc)
        return {"ok": False, "error": {"code": code, "message": msg, "stderr_tail": _tail(res["stderr"])}, **base}


def _write_all(fd, data):
    mv = memoryview(data)
    while mv:
        mv = mv[os.write(fd, mv):]


def _stderr_error(stderr):
    """stage_run 把拒绝原因写成 stderr 里的一行 JSON {"ok": false, "code", "error"}；取最后一行能解析的。返回 (code, error)。"""
    for line in reversed(stderr.strip().splitlines()):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict) and "error" in d:
            return d.get("code"), str(d["error"])
    return None, ""
