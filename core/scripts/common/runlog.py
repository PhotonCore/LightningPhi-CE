#!/usr/bin/env python3
"""流程每个环节的输出落盘（给前端 UI 读）。

一次运行 = 一个目录，每个环节一个子目录。UI 只读这些文件，不解析终端输出、不自己算数：

    out/runs/<run_id>/
      run.json            运行清单：id、目标、git 版本、各环节的状态（按执行顺序）
      events.jsonl        事件流（追加写）：环节开始 / 结束 / 进度，UI 轮询或 tail 它看实时进度
      <stage>/
        stage.json        这一环节：状态、起止时间、参数、指标（metrics）、产物清单（artifacts）
        stage.log         这一环节的完整终端输出
        ...               产物本身（JSON / SV / 网表 / 报告）

stage.json 的格式（所有环节相同，环节特有的数都在 `metrics` 里）：

    {"stage": "synth", "status": "running" | "pending" | "ok" | "failed" | "skipped",
                                pending = 输入已备好、等算力机执行（第 5 层，scripts/RTL/net_rtl.py）
     "started": "2026-09-26T16:40:00+00:00", "finished": ..., "elapsed_s": 812.3,
     "params": {...},            这一环节的输入参数
     "metrics": {...},           这一环节的结论数字（拍数、fmax、面积……）
     "artifacts": [{"path": "cnn_net_core.json", "bytes": 1234, "kind": "json"}, ...],
     "error": "...",             失败时的原因
     "incomplete": true,         可选：磁盘配额超限被终止（退出码 76，docs/deployment/container-images.md §6.4）——已写出的部分产物保留，但不是通过的证据；
                                 下游读到它一律拒收（`stage_usable`），status 同时是 failed
     "quota": {"kind": "job"|"session"|"user", "limit_gb": 20, "used_bytes": 23456789,
               "top": [{"path": "/…/big", "bytes": 12345}, ...]},   可选：仅「由配额监视终止的那个环节」带，与 incomplete 同时出现；
                                 top 最多 3 项、按 bytes 降序；`error` 文案不变（同一份数字的中文表述）。其它 incomplete 原因、同一运行里被一并收掉的环节都不写；
                                 旧文件没有它是合法的，读取方退回显示 `error`
     "updated": "...",           最近一次写本文件的时间；running 时由心跳至少每 60 s 刷新一次
     "steps": [{"id": "spectrum", "status": "pending|running|ok|failed|skipped",
                "started": ..., "finished": ..., "error": ...}, ...]}   可选：多步骤环节的分步状态

工具层可经环境变量 ACCEL_STAGE_INPUT_SHA256（JSON 对象 {环节: sha256}）给出环节输入哈希（由外部校验工具按各环节的输入口径算出），
begin 时原样记进 params.input_sha256（校验工具按它核对）；没给就不写这个键。

环节在注册表（flow-stages.json）里登记了 inputs / outputs 时，stage.json 另有三项（缺省不写；已入库的旧夹具不回写，只对新跑生效）：
    "outputs": [{"kind": "pic_run", "file": "link_report.json"}, ...]       环节结束时按注册表的声明、实际落盘的文件登记
    "inputs_consumed": [{"kind": "pic_run", "stage": "pic", "sha256": ...}]  begin 时实际取用的上游产物（sha256：单文件 = 该文件；多文件 = 按文件名排序的「文件名  sha256」清单文本）
    "inputs_defaulted": [{"kind": "design_file", "default_desc": "..."}]     没给到的可选输入，环节用缺省兜底，如实回报
begin 前做 preflight（`preflight()`，判断只用 flow_stages.satisfied，不另写第二份）：必选输入没给到就不启动，抛 MissingInput
（`.payload` = {code: "missing_input", stage, missing: [{kind, produced_by, hint}]}），stage.json 一个字不动；
「给到」= 同一运行目录里有 status=ok 且 outputs 含该 kind 的上游环节，或注册表声明的 param 有值（环节入口把自己的命令行参数经 `given=` 补进来）。

updated / steps 是 schema 1 的可选字段，契约见 docs/mlir/03-layout.md §11.4。

`run_id` 缺省是 `<UTC 时间>-<名字>`，名字按目标取（如 `cnn-programmable-nn-v1`）。
所有时间都是 UTC、ISO 8601。写 JSON 一律先写临时文件再改名——UI 读到的永远是完整文件。

Python 里用：

    run = runlog.Run.open(path_or_None, name="cnn-programmable-nn-v1", target="programmable/nn-v1")
    with run.stage("dse", params={...}) as st:   # 环节里的 print 同时进 stage.log
        ...
        st.metrics.update(best_fps=123.4)
        st.save_json("rows.json", rows)          # 写产物并登记进 artifacts

多步骤环节（steps 在开始时就全部列出且为 pending，每个步骤开始 / 结束各落盘一次）：

    with run.stage("pic", steps=["spectrum", "eye"]) as st:
        with st.step("spectrum"):                # 异常 → 该步骤 failed、后续步骤保持 pending、环节 failed
            ...

with run.stage 期间有后台心跳线程（缺省 30 s）刷新 updated；进程收到 SIGTERM 时按失败收尾。

shell 里用：

    runlog.py begin <run_dir> <stage> [--param 键=值 ...]
    runlog.py end   <run_dir> <stage> --status ok|failed [--metrics-json 文件] [--error 文本]
"""
import contextlib
import datetime
import hashlib
import io
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SCHEMA = 1
HEARTBEAT_S = 30.0
#: 工具层（flow 的 run_stage）在环境里给出各环节的输入哈希：JSON 对象 {环节: 64 位十六进制}。哈希口径只在 bench_lib（A1），这里只原样记录
INPUT_SHA_ENV = "ACCEL_STAGE_INPUT_SHA256"
_SHA_RE = re.compile(r"[0-9a-f]{64}")


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def write_json(path, obj):
    """原子写：UI 可能正在读，不能让它读到半个文件。"""
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)


def read_json(path, default=None):
    try:
        return json.load(open(path))
    except (OSError, ValueError):
        return default


def stage_usable(d):
    """stage.json（已读出的 dict）能不能当上游证据：status ok 且没标 incomplete（配额超限的半截产物，§6.4）。下游读上游环节一律经这里（A1）。"""
    return isinstance(d, dict) and d.get("status") == "ok" and not d.get("incomplete")


def tool_input_sha(stage, environ=None):
    """工具层给本环节的输入哈希；没给返回 None。变量存在但不合格 = ValueError（宁可让环节起不来，也不静默记成「没绑定」）。"""
    raw = (os.environ if environ is None else environ).get(INPUT_SHA_ENV)
    if not raw:
        return None
    try:
        m = json.loads(raw)
    except ValueError:
        m = None
    if not (isinstance(m, dict) and all(isinstance(v, str) and _SHA_RE.fullmatch(v) for v in m.values())):
        raise ValueError("%s must be a JSON object of {stage: 64-hex sha256}" % INPUT_SHA_ENV)
    return m.get(stage)


class StageRefused(Exception):
    """环节不启动（预检不过）：payload 是给调用方（UI / agent）的结构化错误。"""

    payload = None

    def exit(self):
        """命令行入口用：stderr 先打一行结构化错误（JSON），再打人话，返回退出码 2 的 SystemExit。"""
        print(json.dumps(self.payload, ensure_ascii=False), file=sys.stderr)
        print(self, file=sys.stderr)
        return SystemExit(2)


class MissingInput(StageRefused):
    """必选输入没给到：环节不启动。"""

    def __init__(self, stage, missing):
        self.payload = {"code": "missing_input", "stage": stage, "missing": missing}
        super().__init__("stage %s cannot start: %s" % (stage, "; ".join(m["hint"] for m in missing)))


class ProcessRefused(StageRefused):
    """芯片的工艺（PDK）不在环节支持的范围内：环节不启动，说明原因（设计稿 §5.2 “只接受 EBeam 版图”）。"""

    def __init__(self, stage, reason, chip=None, pdk=None, supported=None):
        self.payload = {"code": "pdk_not_supported", "stage": stage, "chip": chip, "pdk": pdk, "supported": supported, "reason": reason}
        super().__init__("stage %s cannot start: %s" % (stage, reason))



_FS = None


def _flow_stages():
    global _FS
    if _FS is None:
        here = os.path.dirname(os.path.abspath(__file__))
        if here not in sys.path:
            sys.path.append(here)
        import flow_stages
        _FS = (flow_stages, flow_stages.load_doc())
    return _FS


HYBRID_KEYS = ("hybrid", "hybrid_notice", "theory_devices", "device_sources")   # 同 chips.HYBRID_KEYS


def _roots():
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.append(here)
    import roots
    return roots


def runs_root():
    """新运行目录的父目录：设了 ACCEL_WORKSPACE 是 <工作区>/runs，否则 <平台根>/out/runs（见 roots.py）。"""
    return _roots().runs_root()


def registered(name):
    """环节在注册表里的登记项；没登记（如版图闭环的 aNN_ 步骤）返回 None，此时不做 preflight、也不写 inputs / outputs。"""
    return next((s for s in _flow_stages()[1]["stages"] if s["id"] == name), None)


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for blk in iter(lambda: f.read(1 << 20), b""):
            h.update(blk)
    return h.hexdigest()


def _kind_sha(stage_dir, files):
    shas = sorted((f, _sha256_file(os.path.join(stage_dir, f))) for f in files)
    if len(shas) == 1:
        return shas[0][1]
    return hashlib.sha256("".join("%s  %s\n" % (sh, f) for f, sh in shas).encode()).hexdigest()


def upstream_outputs(run_dir, exclude=None):
    """同一运行目录里已有的产物：{kind: (环节名, [文件相对路径])}。只认 status=ok 且 stage.json 带 outputs 的环节
    （旧夹具没有 outputs，不算）；同一 kind 多个环节产出时取最后结束的那个。"""
    best = {}
    try:
        names = sorted(os.listdir(run_dir))
    except OSError:
        return {}
    for n in names:
        if n == exclude:
            continue
        d = read_json(os.path.join(run_dir, n, "stage.json"))
        if not stage_usable(d) or not isinstance(d.get("outputs"), list):
            continue
        by = {}
        for o in d["outputs"]:
            by.setdefault(o["kind"], []).append(o["file"])
        for k, files in by.items():
            if k not in best or (d.get("finished") or "") >= best[k][2]:
                best[k] = (n, files, d.get("finished") or "")
    return {k: (v[0], v[1]) for k, v in best.items()}


def preflight(run_dir, name, params=None, given=None):
    """环节 name 在 run_dir 里的输入是否满足。未登记的环节返回 None。
    params = 环节自己记进 stage.json 的参数；given = 登记表里的 `param` 键 → 值（环节入口的命令行参数里没记进 params 的，如某些环节的 config）。
    返回 {ok, stage, missing, inputs_defaulted, inputs_consumed}；判断只来自 flow_stages.satisfied（与计划判分同一函数）。"""
    st = registered(name)
    if st is None:
        return None
    fs, doc = _flow_stages()
    up = upstream_outputs(run_dir, exclude=name)
    prm = {**(params or {}), **(given or {})}
    r = fs.satisfied(st, set(up), prm, doc)
    consumed = []
    for i in st["inputs"]:
        k = i["kind"]
        if k not in up:
            continue
        # 这个 kind 是不是被 param 直给顶替了：拿掉它再判一次，看它是否变成缺失 / 缺省
        r2 = fs.satisfied(st, set(up) - {k}, prm, doc)
        if any(m["kind"] == k for m in r2["missing"] + r2["inputs_defaulted"]):
            n, files = up[k]
            consumed.append({"kind": k, "stage": n, "sha256": _kind_sha(os.path.join(run_dir, n), files)})
    return {"ok": r["ok"], "stage": name, "missing": r["missing"], "inputs_defaulted": r["inputs_defaulted"],
            "inputs_consumed": consumed}


def require(run, name, params=None, given=None):
    """preflight，必选输入没给到就抛 MissingInput（并在 events.jsonl 记一条 stage_refused）；否则返回 preflight 结果（未登记 = None）。"""
    pf = preflight(run.dir, name, params, given)
    if pf is not None and not pf["ok"]:
        run.event("stage_refused", stage=name, code="missing_input", missing=pf["missing"])
        raise MissingInput(name, pf["missing"])
    return pf


def declared_outputs(stage_dir, name):
    """注册表声明的输出里，实际已落盘的：[{kind, file}]。未登记返回 None。"""
    st = registered(name)
    if st is None:
        return None
    return [dict(kind=o["kind"], file=o["file"]) for o in st["outputs"] if os.path.isfile(os.path.join(stage_dir, o["file"]))]


def git_info():
    def g(*a):
        r = subprocess.run(["git", "-C", ROOT] + list(a), capture_output=True, text=True)
        return r.stdout.strip() if r.returncode == 0 else None
    try:
        commit = g("rev-parse", "HEAD")
        if commit is not None:
            dirty = g("status", "--porcelain", "--untracked-files=no")
            return {"commit": commit, "subject": g("log", "-1", "--format=%s"),
                    "dirty": bool(dirty) if dirty is not None else None}
    except OSError:
        pass
    # git 不存在，或存在但 gitdir 不可见（容器里 linked worktree，镜像自带 git）
    return _git_info_nogit()


def _git_dirs(root):
    """(gitdir, commondir)。主仓 .git 是目录；linked worktree 的 .git 是文件 `gitdir: <路径>`，
    refs / packed-refs 在 commondir（gitdir/commondir 文件指向）。"""
    dot = os.path.join(root, ".git")
    if os.path.isdir(dot):
        return dot, dot
    line = open(dot).read().strip()
    if not line.startswith("gitdir: "):
        raise OSError("unrecognized .git file")
    gd = os.path.join(root, line[8:])
    try:
        cd = os.path.join(gd, open(os.path.join(gd, "commondir")).read().strip())
    except OSError:
        cd = gd
    return gd, os.path.normpath(cd)


def _git_info_nogit():
    """没有 git 可执行文件（开发容器）时的回退。
    优先用调用方（宿主侧脚本）经 ACCEL_GIT_COMMIT / ACCEL_GIT_SUBJECT / ACCEL_GIT_DIRTY(0|1) 传入的值——
    linked worktree 的 gitdir 指向主仓，常常没挂进容器；否则直接读 .git，只能拿到 commit。"""
    env = os.environ.get("ACCEL_GIT_COMMIT")
    if env:
        d = os.environ.get("ACCEL_GIT_DIRTY")
        return {"commit": env, "subject": os.environ.get("ACCEL_GIT_SUBJECT") or None,
                "dirty": {"0": False, "1": True}.get(d)}
    try:
        gd, cd = _git_dirs(ROOT)
        head = open(os.path.join(gd, "HEAD")).read().strip()
        if head.startswith("ref: "):
            ref = head[5:]
            for base in (gd, cd):
                p = os.path.join(base, ref)
                if os.path.exists(p):
                    head = open(p).read().strip()
                    break
            else:
                head = next((ln.split()[0] for ln in open(os.path.join(cd, "packed-refs"))
                             if ln.rstrip().endswith(" " + ref)), None)
        return {"commit": head, "subject": None, "dirty": None}
    except OSError:
        return {"commit": None, "subject": None, "dirty": None}


def _kind(path):
    if path.endswith(".pic.json"):   # PIC spec（schema 2，docs/mlir/09-config.md §8）：flow-stages.json 里叫 pic_spec
        return "pic_spec"
    ext = path.rsplit(".", 1)[-1] if "." in os.path.basename(path) else ""
    return {"json": "json", "jsonl": "jsonl", "sv": "verilog", "v": "verilog", "gz": "gzip",
            "mlir": "mlir", "txt": "text", "log": "text", "csv": "csv", "npy": "npy",
            "sdc": "text", "md": "markdown"}.get(ext, ext or "file")


class Stage:
    def __init__(self, run, name):
        self.run, self.name = run, name
        self.dir = os.path.join(run.dir, name)
        self.path = os.path.join(self.dir, "stage.json")
        d = read_json(self.path, {})
        self.params = d.get("params", {})
        self.metrics = d.get("metrics", {})
        self.artifacts = d.get("artifacts", [])
        self.status = d.get("status")
        self.started = d.get("started")
        self.finished = d.get("finished")
        self.elapsed = d.get("elapsed_s")
        self.error = d.get("error")
        self.incomplete = bool(d.get("incomplete"))
        self.quota = d.get("quota")
        self.steps = d.get("steps", [])
        self.outputs = d.get("outputs")
        self.inputs_consumed = d.get("inputs_consumed")
        self.inputs_defaulted = d.get("inputs_defaulted")
        self.process_digest = d.get("process_digest")
        self.process_basis = d.get("process_basis")
        self.hybrid = {k: d[k] for k in HYBRID_KEYS if k in d}
        self._t0 = None
        self._lock = threading.RLock()

    # ---- 产物 --------------------------------------------------------------
    def file(self, rel):
        """产物的绝对路径（目录自动建好）。写完调 add() 登记，或直接用 save_*。"""
        p = os.path.join(self.dir, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        return p

    def add(self, rel, **extra):
        """登记一个已在 stage 目录里的产物（重复登记只更新大小）。"""
        p = os.path.join(self.dir, rel)
        ent = dict(path=rel, bytes=os.path.getsize(p) if os.path.exists(p) else None,
                   kind=_kind(rel), **extra)
        self.artifacts = [a for a in self.artifacts if a["path"] != rel] + [ent]
        self.save()
        return p

    def scan(self):
        """把 stage 目录里现有的文件全部登记（shell 环节结束时用）。"""
        for dp, _, fs in os.walk(self.dir):
            for f in sorted(fs):
                rel = os.path.relpath(os.path.join(dp, f), self.dir)
                if rel in ("stage.json", "stage.log") or rel.endswith(".tmp"):
                    continue
                self.add(rel)

    def save_json(self, rel, obj, **extra):
        write_json(self.file(rel), obj)
        return self.add(rel, **extra)

    def save_text(self, rel, text, **extra):
        with open(self.file(rel), "w") as f:
            f.write(text)
        return self.add(rel, **extra)

    # ---- 状态 --------------------------------------------------------------
    def _dump(self):
        os.makedirs(self.dir, exist_ok=True)
        d = dict(
            schema=SCHEMA, stage=self.name, status=self.status, started=self.started,
            finished=self.finished, elapsed_s=self.elapsed, params=self.params,
            metrics=self.metrics, artifacts=self.artifacts, error=self.error,
            log="stage.log", updated=now())
        if self.steps:
            d["steps"] = self.steps
        if self.incomplete:
            d["incomplete"] = True
        if self.quota:
            d["quota"] = self.quota
        if self.hybrid:
            d.update(self.hybrid)
        for k in ("outputs", "inputs_consumed", "inputs_defaulted", "process_digest", "process_basis"):
            if getattr(self, k) is not None:
                d[k] = getattr(self, k)
        write_json(self.path, d)

    def save(self):
        with self._lock:
            self._dump()
            self.run._touch(self)

    def mark_incomplete(self, error, quota=None):
        """被磁盘配额监视终止（§6.4）：failed + incomplete + error，保留已有产物登记；进程已死，没有别的写者。
        quota（diskspace.quota_field 的结果）只给真正超限的环节；不传则不写 quota 键。"""
        with self._lock:
            self.status, self.error, self.incomplete, self.quota = "failed", error, True, quota
            self.finished = self.finished or now()
            if self.started is None:
                self.started = self.finished
            for x in self.steps:
                if x["status"] in ("running", "pending"):
                    x.update(status="failed", finished=self.finished, error=error)
            self.save()
            ev = dict(stage=self.name, status="failed", error=error)
            if quota:
                ev["quota"] = quota
            self.run.event("stage_incomplete", **ev)

    def touch(self):
        """心跳：只刷新 stage.json 的 updated（不动 run.json）。"""
        with self._lock:
            self._dump()

    # ---- 分步状态（§11.4）--------------------------------------------------
    def _step(self, sid):
        for x in self.steps:
            if x["id"] == sid:
                return x
        raise KeyError("stage %s has no step %r (declared: %s)" % (self.name, sid, [x["id"] for x in self.steps]))

    def step_begin(self, sid):
        with self._lock:
            x = self._step(sid)
            x.update(status="running", started=now(), finished=None, error=None)
            self.save()

    def step_end(self, sid, status="ok", error=None):
        with self._lock:
            x = self._step(sid)
            x.update(status=status, finished=now(), error=error)
            if x["started"] is None:
                x["started"] = x["finished"]
            self.save()

    @contextlib.contextmanager
    def step(self, sid):
        """一个步骤：进入写 running，正常退出写 ok，异常写 failed（并继续抛出）。"""
        self.step_begin(sid)
        try:
            yield
        except BaseException as e:
            self.step_end(sid, "failed", error=_errstr(e))
            raise
        self.step_end(sid)

    def begin(self, params=None, steps=None, given=None):
        params = self._check_process(params)
        pf = require(self.run, self.name, params, given)
        _roots().check_run_path(self.dir)
        os.makedirs(self.dir, exist_ok=True)
        self.status, self.started, self.finished, self.elapsed, self.error = \
            "running", now(), None, None, None
        self.incomplete, self.quota = False, None
        self.params = dict(params or {})
        sha = tool_input_sha(self.name)
        if sha:
            self.params["input_sha256"] = sha
        self.metrics, self.artifacts = {}, []
        self.process_digest = self._current_process_digest()
        self.process_basis = self._current_process_basis() if self.process_digest else None
        self.hybrid = self._current_hybrid()
        self.outputs = [] if pf is not None else None
        self.inputs_consumed = pf["inputs_consumed"] if pf is not None else None
        self.inputs_defaulted = pf["inputs_defaulted"] if pf is not None else None
        self.steps = [dict(id=sid, status="pending", started=None, finished=None, error=None)
                      for sid in (steps or [])]
        self._t0 = time.time()
        self.save()
        self.run.event("stage_start", stage=self.name, params=self.params)

    def _check_process(self, params):
        """环节登记了 pdk（flow-stages.json 的 `pdk`）时的工艺预检：芯片的 PDK 不在其中就不启动（ProcessRefused）。
        返回补全后的 params（只有一颗符合的芯片且没写 chip 时补上，使 process_digest 只跟这颗芯片）。未登记 pdk / 没有 chips.json = 不检查。"""
        st = registered(self.name)
        pdks = (st or {}).get("pdk")
        if not pdks:
            return params
        ws = _roots().workspace()
        chips, process_check = _optional("chips"), _optional("process_check")
        if chips is None or process_check is None:
            return params
        if ws:
            try:
                chips.write_snapshot(ws, self.run.dir)
            except Exception as e:  # noqa: BLE001
                self.run.event("process_snapshot_failed", error=str(e))
        snap = chips.read_snapshot(self.run.dir)
        why, chip = process_check.pdk_refusal(pdks, snap, (params or {}).get("chip"))
        if why:
            self.run.event("stage_refused", stage=self.name, code="pdk_not_supported", reason=why)
            raise ProcessRefused(self.name, why, (params or {}).get("chip"), None, pdks)
        if chip and not (params or {}).get("chip"):
            params = dict(params or {}, chip=chip)
        return params

    def _current_process_basis(self):
        """process_digest 对应的各芯片工艺（process_check.stage_basis）：界面据此说明“换了哪个 PDK”；读不出来 = None，不影响摘要。"""
        try:
            chips, process_check = _optional("chips"), _optional("process_check")
            snap = chips.read_snapshot(self.run.dir) if chips and process_check else None
            return process_check.stage_basis(snap, self.params.get("chip")) if snap else None
        except Exception:  # noqa: BLE001
            return None

    def _current_process_digest(self):
        """依赖工艺的环节（process_rules.json 的 process_dependent_stages）开始时刷新运行目录 process.json（重跑 = 重新取工作区当前 chips.json），
        记 process_digest；换 PDK 后旧结论的摘要与当前不同即判过期（process_check.stale_stages）。没有 chips.json = None，不记。"""
        try:
            ws = _roots().workspace()  # 顺带把本目录放进 sys.path
            chips, process_check = _optional("chips"), _optional("process_check")
            if chips is None or process_check is None:
                return None
            if not process_check.dependent(self.name):
                return None
            if ws:
                chips.write_snapshot(ws, self.run.dir)
            snap = chips.read_snapshot(self.run.dir)
            return process_check.stage_digest(snap, self.params.get("chip"), chips.load_capabilities()) if snap else None
        except Exception as e:  # noqa: BLE001
            self.run.event("process_digest_failed", stage=self.name, error=str(e))
            return None

    def _current_hybrid(self):
        """混合结构标识（hybrid / hybrid_notice / theory_devices / device_sources）：运行目录 process.json 里本环节用到的芯片是混合时才有，否则 {}。"""
        try:
            ws = _roots().workspace()
            chips = _optional("chips")
            if chips is None:
                return {}
            # 非工艺依赖环节（pic_layout 等）接着已有运行跑时没人写快照：工具服务的视图里有链式拷入的 run.json、没有 process.json
            if ws and not os.path.isfile(os.path.join(self.run.dir, chips.SNAPSHOT_FILE)):
                chips.write_snapshot(ws, self.run.dir)
            return chips.chip_hybrid(chips.read_snapshot(self.run.dir), self.params.get("chip"))
        except Exception as e:  # noqa: BLE001
            self.run.event("hybrid_mark_failed", stage=self.name, error=str(e))
            return {}

    def _stamp_hybrid_outputs(self):
        """混合环节的报告 / 版图元数据（登记的 *report*.json 产物）顶层写同样的标识；GDS 等二进制不动。"""
        chips = _optional("chips")
        if not self.hybrid or chips is None:
            return
        for a in self.artifacts:
            rel = a["path"]
            if rel.endswith(".json") and "report" in os.path.basename(rel):
                if chips.stamp_hybrid(os.path.join(self.dir, rel), self.hybrid):
                    self.add(rel)

    def end(self, status="ok", error=None):
        with self._lock:
            self._end(status, error)

    def _end(self, status, error):
        # 环节 ok 当且仅当所有步骤 ok / skipped（§11.4）；还有步骤没做完就不能算成功。
        undone = [x["id"] for x in self.steps if x["status"] not in ("ok", "skipped")]
        if status == "ok" and undone:
            status, error = "failed", "step not completed: %s" % ", ".join(undone)
        if status != "ok":
            for x in self.steps:
                if x["status"] == "running":
                    x.update(status="failed", finished=now(), error=error or "stage ended early")
        self.status, self.finished, self.error = status, now(), error
        try:
            self._stamp_hybrid_outputs()
        except Exception as e:  # noqa: BLE001
            self.run.event("hybrid_mark_failed", stage=self.name, error=str(e))
        outs = declared_outputs(self.dir, self.name)
        if outs is not None:
            self.outputs = outs
        if self._t0 is not None:
            self.elapsed = round(time.time() - self._t0, 1)
        elif self.started:
            t0 = datetime.datetime.fromisoformat(self.started)
            self.elapsed = round((datetime.datetime.now(datetime.timezone.utc) - t0).total_seconds(), 1)
        self.save()
        self.run.event("stage_end", stage=self.name, status=status, elapsed_s=self.elapsed,
                       metrics=self.metrics, error=error)

    def progress(self, done, total=None, msg=None):
        """长环节的进度（只进 events.jsonl，不改 stage.json）。"""
        self.run.event("progress", stage=self.name, done=done, total=total, msg=msg)


def _errstr(e):
    return "%s: %s" % (type(e).__name__, e) if str(e) else type(e).__name__


class Terminated(SystemExit):
    """进程收到 SIGTERM：沿正常异常路径退出，让环节有机会把 stage.json 写成 failed。"""

    def __init__(self):
        super().__init__(128 + signal.SIGTERM)

    def __str__(self):
        return "received SIGTERM"


def _on_sigterm(signum, frame):
    raise Terminated()


class _Heartbeat:
    """后台线程，每 interval 秒刷新一次 running 环节的 updated（§11.4：读取方 300 s 无更新判 stale）。"""

    def __init__(self, st, interval):
        self.st, self.interval = st, interval
        self._stop = threading.Event()
        self._th = threading.Thread(target=self._run, name="runlog-heartbeat", daemon=True)

    def _run(self):
        while not self._stop.wait(self.interval):
            try:
                self.st.touch()
            except RuntimeError:
                # 主线程恰好在改 metrics / params（json 序列化时字典大小变化）；这一拍作罢，下一拍再写。
                continue

    def __enter__(self):
        self._th.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._th.join()


class _Tee(io.TextIOBase):
    def __init__(self, *streams):
        self.streams = streams

    def write(self, s):
        for st in self.streams:
            st.write(s)
            st.flush()
        return len(s)

    def flush(self):
        for st in self.streams:
            st.flush()


def _optional(name):
    """可缺省的商业模块（chips / process_check，源码发行版里没有）：导入不了返回 None，调用方按“没有工艺快照”处理。"""
    try:
        return __import__(name)
    except ImportError:
        return None


def _write_process_snapshot(run):
    """新运行落 process.json（chips.json schema 2 的工艺快照，设计稿 §3；无 chips.json 不写）。失败只记事件，不挡运行。"""
    try:
        ws = _roots().workspace()
        chips = _optional("chips") if ws else None
        if chips:
            snap = chips.write_snapshot(ws, run.dir)
            if snap and snap["errors"]:
                run.event("process_snapshot_errors", errors=snap["errors"])
            elif snap and snap["warnings"]:
                run.event("process_snapshot_warnings", warnings=snap["warnings"])
    except Exception as e:  # noqa: BLE001
        run.event("process_snapshot_failed", error=str(e))


class Run:
    def __init__(self, path):
        self.dir = os.path.abspath(path)
        self.id = os.path.basename(self.dir)
        self.manifest = os.path.join(self.dir, "run.json")

    @classmethod
    def open(cls, path=None, name="run", **meta):
        """path 为 None 时在 runs_root() 下新建（旧模式 out/runs/）；已存在的目录接着用（多个脚本共用一次运行）。"""
        if path is None:
            path = os.path.join(runs_root(), _roots().new_run_id(name))
        r = cls(path)
        _roots().check_run_path(r.dir)
        os.makedirs(r.dir, exist_ok=True)
        m = read_json(r.manifest)
        if m is None:
            m = dict(schema=SCHEMA, id=r.id, name=name, created=now(), host=socket.gethostname(),
                     git=git_info(), stages=[], **meta)
            write_json(r.manifest, m)
            r.event("run_start", name=name, **meta)
            _write_process_snapshot(r)
        elif meta:
            m.update({k: v for k, v in meta.items() if v is not None})
            write_json(r.manifest, m)
        return r

    def event(self, kind, **kw):
        p = os.path.join(self.dir, "events.jsonl")
        with open(p, "a") as f:
            f.write(json.dumps(dict(t=now(), event=kind, **kw), ensure_ascii=False) + "\n")

    def _touch(self, st):
        m = read_json(self.manifest, {})
        ent = dict(name=st.name, status=st.status, started=st.started, finished=st.finished,
                   elapsed_s=st.elapsed, dir=st.name)
        stages = [s for s in m.get("stages", []) if s["name"] != st.name]
        # 保持执行顺序：已有的原位更新，新的追加。
        old = [s["name"] for s in m.get("stages", [])]
        if st.name in old:
            stages.insert(old.index(st.name), ent)
        else:
            stages.append(ent)
        m["stages"] = stages
        m["updated"] = now()
        write_json(self.manifest, m)

    def get(self, name):
        return Stage(self, name)

    @contextlib.contextmanager
    def stage(self, name, params=None, tee=True, steps=None, heartbeat=HEARTBEAT_S, given=None):
        """环节的上下文：开始 / 结束写 stage.json；环节内的 print 同时进 stage.log；异常（含 SIGTERM）记为失败。

        steps：多步骤环节的步骤 id（按执行顺序），开始时就全部列为 pending，见 Stage.step。
        heartbeat：running 期间刷新 updated 的间隔（秒），None = 不起心跳线程。
        given：登记表里该环节输入的 `param` 键 → 值，环节入口的命令行参数里没记进 params 的补在这里（只用于 preflight）。
        必选输入没给到时 begin 抛 MissingInput，环节不启动、stage.json 不动。
        """
        st = Stage(self, name)
        st.begin(params, steps, given)
        log = open(os.path.join(st.dir, "stage.log"), "w")
        old = sys.stdout
        if tee:
            sys.stdout = _Tee(old, log)
        # 信号处理器只能在主线程装；非主线程里跑环节就保持原样。
        old_term = None
        if threading.current_thread() is threading.main_thread():
            old_term = signal.signal(signal.SIGTERM, _on_sigterm)
        hb = _Heartbeat(st, heartbeat) if heartbeat else contextlib.nullcontext()
        try:
            with hb:
                yield st
        except BaseException as e:
            sys.stdout = old
            log.close()
            st.end("failed", error=_errstr(e))
            raise
        else:
            sys.stdout = old
            log.close()
            st.end("ok")
        finally:
            if old_term is not None:
                signal.signal(signal.SIGTERM, old_term)


def mark_incomplete(run_dir, name, error, quota=None):
    """配额监视终止了环节之后调用：把 <run_dir>/<name> 收成 failed + incomplete；同一运行目录里其它还是 running / pending 的环节（同一命令连跑多个）一并收，
    已 ok 的保持原样（它们是完整的）。没有 stage.json（还没 begin 就被终止）也落一份。
    quota 只写进 name 这一个环节；被一并收掉的其它环节不是超限者，不带。"""
    run = Run(run_dir)
    names = [name]
    try:
        for n in sorted(os.listdir(run.dir)):
            d = read_json(os.path.join(run.dir, n, "stage.json"))
            if n != name and isinstance(d, dict) and d.get("status") in ("running", "pending"):
                names.append(n)
    except OSError:
        pass
    for n in names:
        Stage(run, n).mark_incomplete(error, quota if n == name else None)


def main(argv):
    """shell 环节用的命令行：begin / end / add。"""
    import argparse
    ap = argparse.ArgumentParser(description="persist a flow stage (shell side)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("begin")
    b.add_argument("run_dir")
    b.add_argument("stage")
    b.add_argument("--param", action="append", default=[], metavar="KEY=VALUE")
    e = sub.add_parser("end")
    e.add_argument("run_dir")
    e.add_argument("stage")
    e.add_argument("--status", default="ok", choices=["ok", "failed", "skipped", "pending"])
    e.add_argument("--metrics-json", help="metrics JSON file (merged into metrics)")
    e.add_argument("--error")
    a = ap.parse_args(argv)
    run = Run.open(a.run_dir)
    st = run.get(a.stage)
    if a.cmd == "begin":
        params = {}
        for kv in a.param:
            k, v = kv.split("=", 1)
            params[k] = v
        try:
            st.begin(params)
        except StageRefused as e:
            raise e.exit()
    else:
        if a.metrics_json:
            st.metrics.update(read_json(a.metrics_json, {}))
        st.scan()
        st.end(a.status, error=a.error)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
