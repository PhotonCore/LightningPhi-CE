#!/usr/bin/env python3
"""平台根与工作区根的唯一来源（设计 v2 §2；A1：别处不再各自从 __file__ 上推「工作区根」）。

两个根：
- PLATFORM_ROOT：平台代码、评分器、任务、金标、平台器件模板所在，只读。由本文件的位置决定，不读环境变量（容器里是 /repo 子集）。
- WORKSPACE：用户工作区，环境变量 ACCEL_WORKSPACE（绝对路径）。没设 = 旧模式（工作区即平台根，运行目录 out/runs/），行为与改前逐字节一致。
  工作区布局见 workspace_manifest.json：spec/ params/ devices/<名>/ runs/<run_id>/。

脚本读数据一律走 resolve(root, rel)：rel 是平台根下的相对路径（如 pic/devices/ring_modulator/result/x.json），
root 是平台根且设了工作区时，用户改过的 devices/<名>/result/…（只该器件；task.json / 金标 / 基线除外）、spec/<名>.pic.json 优先于平台根同名文件；
文件缺失、是软链接（含路径上任一级）、不是普通文件、多个硬链接、超大时回落平台根；
devices/<器件>/result/<器件>.json 在平台版本有 geometry 而工作区版本没有时（版图元数据）也回落并向 stderr 打一行。root 不是平台根（测试夹具、判分的 ref 工作副本）原样拼接。
工作区是用户可写的，所以命中覆盖时 resolve 返回的是**进程私有快照**的路径，不是工作区里的路径：判型与取内容在同一个 fd 上完成
（safe_fs，逐级 openat + O_NOFOLLOW + fstat），快照写在 0700 的私有临时目录里，调用方再按路径 open 读到的就是已校验过的那份内容，
check→open 之间工作区文件被换成软链接 / 别的文件都影响不到（A1：所有读点共用 resolve，不各自实现）。origin(path) 给出快照对应的工作区路径（只用于留痕）。
评分器 / *.task.json / 金标不在覆盖范围内：它们只在平台根读。

用户自带输入与覆盖是两回事：数字域探索规格 / 设计点放 `spec/digital/<名>.json`、`params/digital/<名>.json`，
由 user_input 校验，**违规直接拒绝、不回落**（覆盖是隐式的、回落到平台副本无害；用户点名的文件静默改跑缺省基线会拿别的设计点冒充结果）。
"""
import atexit
import contextlib
import contextvars
import datetime
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import threading

PLATFORM_ROOT = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
ENV_WORKSPACE = "ACCEL_WORKSPACE"
ENV_PHOTONICS_OUT = "ACCEL_PHOTONICS_OUT"
RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
#: runs/ 下留给 photonics-tools.sh 容器产物目录（ACCEL_PHOTONICS_OUT 缺省）的名字，run_id 不得占用
RESERVED_RUN_IDS = ("photonics",)
_DEV_RE = re.compile(r"^pic/devices/([A-Za-z0-9][A-Za-z0-9._-]*)/(result/.+)$")
_SPEC_RE = re.compile(r"^pic/spec/([A-Za-z0-9][A-Za-z0-9._-]*)$")
#: 工作区里被当作覆盖读取的单个文件的大小上限（工作区是用户可写的，受信代码只解析 JSON / CSV 等小文件）
OVERRIDE_MAX_BYTES = 5 * 1024 * 1024
#: 平台侧（tools.sock）把工作区覆盖文件拷进私有工作区视图时的总量上限（文件数 / 字节）；resolve 是逐文件按需读，没有总量问题
OVERRIDE_MAX_FILES = 1024
OVERRIDE_MAX_TOTAL_BYTES = 64 * 1024 * 1024
#: 即使落在可覆盖目录里也只读平台根的文件：任务、金标、基线（判分侧口径，用户不得替换）
_PLATFORM_ONLY_RE = re.compile(r"(^|[/.])task\.json$|golden|baseline", re.I)


#: 用户输入文件名（目录与大小上限在 workspace_manifest.json 的 user_input，单一来源）
USER_INPUT_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+\.json$")
_MANIFEST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "workspace_manifest.json")


class RootsError(ValueError):
    pass


def workspace():
    """ACCEL_WORKSPACE 的真实路径；没设 / 为空 / 就是平台根（旧模式）返回 None。设了但不是绝对路径或不是目录抛 RootsError。"""
    raw = os.environ.get(ENV_WORKSPACE, "")
    if not raw:
        return None
    if not os.path.isabs(raw):
        raise RootsError("%s must be an absolute path: %r" % (ENV_WORKSPACE, raw))
    real = os.path.realpath(raw)
    if not os.path.isdir(real):
        raise RootsError("%s is not a directory: %s" % (ENV_WORKSPACE, raw))
    return None if real == PLATFORM_ROOT else real


def runs_root():
    """运行目录的父目录：工作区模式 <工作区>/runs，旧模式 <平台根>/out/runs。"""
    ws = workspace()
    return os.path.join(ws, "runs") if ws else os.path.join(PLATFORM_ROOT, "out", "runs")


def photonics_out():
    """容器 /photonics/out 的宿主目录缺省：ACCEL_PHOTONICS_OUT 优先；工作区模式 <工作区>/runs/photonics；否则 None（调用方自己的旧缺省）。"""
    env = os.environ.get(ENV_PHOTONICS_OUT)
    if env:
        return env
    ws = workspace()
    return os.path.join(ws, "runs", "photonics") if ws else None


def default_out(name, repo=PLATFORM_ROOT):
    """各驱动入口 `--out` 缺省：旧模式与改前一致（仓库可写 <repo>/out/<name>，否则容器内 /photonics/out/<name>）；
    工作区模式不往平台树写——宿主上落 photonics_out() 下（<工作区>/runs/photonics/<name>），容器里（仓库只读）仍是 /photonics/out/<name>。"""
    if workspace() and os.access(repo, os.W_OK):
        return os.path.join(photonics_out(), name)
    return os.path.join(repo, "out", name) if os.access(repo, os.W_OK) else "/photonics/out/" + name


def ext_store_dir(create=False):
    """外部结果导入库（ext_import，库文件 store.json + inbox/）所在目录：工作区模式 <工作区>/params/ext_store（用户数据，平台树不被写），
    旧模式 <平台根>/scripts/common/ext_store。工作区里 params / ext_store 任一级是软链接或不是目录 → RootsError（工作区不可信，宿主侧会往里写）；create=True 时建目录。"""
    ws = workspace()
    if not ws:
        return os.path.join(PLATFORM_ROOT, "scripts", "common", "ext_store")
    path = ws
    for part in ("params", "ext_store"):
        path = os.path.join(path, part)
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            if not create:
                continue
            os.mkdir(path)
            continue
        if not stat.S_ISDIR(st.st_mode):
            raise RootsError("%s in the workspace is a symlink or not a directory: %s" % (os.path.relpath(path, ws), path))
    return path


def user_input_dirs():
    """{kind: 工作区相对目录, ...}（kind = spec / design）与单文件大小上限，取自 workspace_manifest.json 的 user_input。"""
    with open(_MANIFEST, encoding="utf-8") as f:
        ui = json.load(f)["user_input"]
    return dict(ui["dirs"]), ui["max_file_bytes"]


def user_input(kind, rel):
    """用户自带的数字域输入（kind = spec | design）：工作区相对路径 rel → 绝对路径。任何一条不满足都抛 RootsError，不回落。
    rel 必须恰好是 <kind 目录>/<名>.json（名 [A-Za-z0-9_-]+）；无 `..` / 绝对路径；路径上每一级（含目录）都不是软链接，末级是普通文件
    （逐级 O_NOFOLLOW 读，safe_fs）；≤ 清单里的 max_file_bytes；内容是 JSON。realpath 因此不会出 <kind 目录>。需要设了 ACCEL_WORKSPACE。"""
    import safe_fs
    dirs, limit = user_input_dirs()
    if kind not in dirs:
        raise RootsError("the only user-input kinds are %s: %r" % (" / ".join(dirs), kind))
    ws = workspace()
    if not ws:
        raise RootsError("user-supplied %s can only be used in workspace mode (ACCEL_WORKSPACE)" % kind)
    if not isinstance(rel, str) or not rel or "\0" in rel or "\\" in rel:
        raise RootsError("%s path is invalid: %r" % (kind, rel))
    if os.path.isabs(rel):
        raise RootsError("%s must be a workspace-relative path; absolute paths are not accepted: %s" % (kind, rel))
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise RootsError("%s path must not contain empty components, . or ..: %s" % (kind, rel))
    want = dirs[kind].split("/")
    if len(parts) != len(want) + 1 or parts[:-1] != want or not USER_INPUT_NAME_RE.match(parts[-1]):
        raise RootsError("%s must be %s/<name>.json (the name may only contain letters, digits, _ and -): %s%s" % (kind, dirs[kind], rel, RUN_DESIGN_HINT if kind == "design" else ""))
    try:
        data = safe_fs.read_beneath(ws, rel, limit)
    except FileNotFoundError:
        raise RootsError("%s does not exist: %s" % (kind, rel))
    except (safe_fs.UnsafePath, OSError) as e:
        raise RootsError("%s %s was rejected (symlink / not a regular file / over %d bytes / unreadable): %s" % (kind, rel, limit, e))
    try:
        json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as e:
        raise RootsError("%s %s is not valid JSON: %s" % (kind, rel, e))
    return os.path.join(ws, *parts)


#: 运行内设计点引用（决定 A）：`dse` = 本次运行 dse 环节选定的，`<运行id>/dse` = 同工作区另一次运行的
RUN_DESIGN_REF_RE = re.compile(r"^(?:([A-Za-z0-9][A-Za-z0-9._-]{0,63})/)?dse$")
_RUN_DESIGN_PATH_RE = re.compile(r"^runs/([A-Za-z0-9][A-Za-z0-9._-]{0,63})/dse/selected\.json$")
RUN_DESIGN_HINT = " (to use the design point selected by the dse stage: --design dse = from this run, --design <run id>/dse = from another run in the same workspace)"


def is_run_design_ref(rel):
    """rel 是不是运行内设计点引用的写法（`dse` 或以 `/dse` 结尾）；是则必须走 run_design（不合规直接拒绝，不当成用户输入路径）。"""
    return isinstance(rel, str) and (rel == "dse" or rel.endswith("/dse"))


def run_design(ref, run_id=None):
    """运行内设计点引用 → <工作区>/runs/<id>/dse/selected.json 的绝对路径。ref 只收 `dse`（run_id 指的这次运行）与 `<运行id>/dse`；
    运行 id 过 RUN_ID_RE 且不是保留名；文件逐级不许软链接（safe_fs，含 runs/ 与 <id>/ 目录）、须是已存在的普通文件、≤ user_input 的大小上限、内容是 JSON。
    `..`、绝对路径、其它写法、不存在、软链接一律 RootsError，不回落（selected.json 里 provenance.spec 的校验仍在 targets.load_design）。"""
    import safe_fs
    ws = workspace()
    if not ws:
        raise RootsError("an in-run design point %r can only be used in workspace mode (ACCEL_WORKSPACE)" % (ref,))
    m = RUN_DESIGN_REF_RE.match(ref) if isinstance(ref, str) else None
    if not m:
        raise RootsError("a design point reference must be dse or <run id>/dse: %r" % (ref,))
    rid = m.group(1) or run_id
    if not rid:
        raise RootsError("design point dse must name the run it belongs to (give <run id>/dse)")
    if not RUN_ID_RE.match(rid) or rid in RESERVED_RUN_IDS:
        raise RootsError("run id is invalid (%s, or the reserved name %s): %r" % (RUN_ID_RE.pattern, "/".join(RESERVED_RUN_IDS), rid))
    rel = "runs/%s/dse/selected.json" % rid
    limit = user_input_dirs()[1]
    try:
        data = safe_fs.read_beneath(ws, rel, limit)
    except FileNotFoundError:
        raise RootsError("run %s has no design point selected by dse yet (missing %s; run the dse stage of that run first)" % (rid, rel))
    except (safe_fs.UnsafePath, OSError) as e:
        raise RootsError("design point %s was rejected (symlink / not a regular file / over %d bytes / unreadable): %s" % (rel, limit, e))
    try:
        json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as e:
        raise RootsError("design point %s is not valid JSON: %s" % (rel, e))
    return os.path.join(ws, rel)


def user_input_rel(kind, path):
    """flow.py 命令行收到的用户输入（stage_run 传的绝对路径，或工作区相对路径）→ 经 user_input 校验后的绝对路径。
    绝对路径只认字面上在工作区根之下的（stage_run 自己拼的）；其余照 user_input 的相对路径规则。
    design 另收运行内设计点 <工作区>/runs/<id>/dse/selected.json（stage_run 把 `<运行id>/dse` 渲染成它），过 run_design。"""
    ws = workspace()
    if ws and isinstance(path, str) and os.path.isabs(path):
        if not path.startswith(ws + os.sep):
            raise RootsError("%s is not inside the workspace: %s" % (kind, path))
        path = path[len(ws) + 1:]
    if kind == "design":
        m = _RUN_DESIGN_PATH_RE.match(path) if isinstance(path, str) else None
        if m:
            return run_design("%s/dse" % m.group(1))
    return user_input(kind, path)


def _inside(path, base):
    return path == base or path.startswith(base + os.sep)


def rel(path, base=PLATFORM_ROOT):
    """写进 run.json / stage.json 的路径记法：工作区里的路径记绝对路径（相对平台根会变成一串 ../..），其余照旧 relpath(path, base)。
    旧模式（没设工作区）永远是 relpath，输出与改前逐字节一致；读回时 os.path.join(平台根, 记录) 对绝对路径原样返回。"""
    ws = workspace()
    ap = os.path.abspath(path)
    if ws and _inside(os.path.realpath(ap), ws):
        return ap
    return os.path.relpath(ap, base)


def _target(rel):
    """平台根相对路径 rel → 它在工作区里的覆盖位置（相对工作区根的路径分量列表）；rel 不在可覆盖范围 / 含非法分量 / 平台独占文件返回 None。"""
    m = _DEV_RE.match(rel)
    if m:
        top, sub = ["devices", m.group(1)], m.group(2)
    else:
        m = _SPEC_RE.match(rel)
        if not m:
            return None
        top, sub = ["spec"], m.group(1)
    if _PLATFORM_ONLY_RE.search(rel):
        return None
    parts = sub.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    return top + parts


def overridable(ws_rel):
    """工作区相对路径（spec/<名> 或 devices/<名>/result/<文件>）是否可作为覆盖文件：与 resolve 同一套名字规则（_target 的反向）。"""
    p = ws_rel.split("/")
    if p[0] == "spec" and len(p) == 2:
        plat = "pic/spec/" + p[1]
    elif p[0] == "devices" and len(p) >= 4 and p[2] == "result":
        plat = "pic/devices/" + "/".join(p[1:])
    else:
        return False
    return _target(plat) == p


_SNAP = {"dir": None, "pid": None, "sha": {}, "origin": {}}
_SNAP_LOCK = threading.Lock()


def _snap_cleanup(d, pid):
    if os.getpid() == pid:
        shutil.rmtree(d, ignore_errors=True)


def _snapshot(rel, data, origin):
    """把已在 fd 上校验过的覆盖内容写进本进程的私有快照目录（保持 rel 布局，保留文件名），返回快照路径。同一 rel 内容不变不重写。"""
    with _SNAP_LOCK:
        if _SNAP["dir"] is None:
            _SNAP["dir"] = tempfile.mkdtemp(prefix="accel-roots-snap-")
            _SNAP["pid"] = os.getpid()
            atexit.register(_snap_cleanup, _SNAP["dir"], _SNAP["pid"])
        dst = os.path.join(_SNAP["dir"], *rel.split("/"))
        h = hashlib.sha256(data).hexdigest()
        if _SNAP["sha"].get(dst) != h or not os.path.isfile(dst):
            os.makedirs(os.path.dirname(dst), mode=0o700, exist_ok=True)
            tmp = "%s.%d.%d.tmp" % (dst, os.getpid(), threading.get_ident())
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, dst)
            _SNAP["sha"][dst] = h
        _SNAP["origin"][dst] = origin
        return dst


def origin(path):
    """resolve 返回的快照路径 → 对应的工作区文件路径（留痕用）；其余路径原样。"""
    return _SNAP["origin"].get(path, path)


#: 已提示过“不参与覆盖”的工作区文件（同一进程只打一行）
_SKIP_NOTED = set()


def _is_layout_meta(rel, data):
    """工作区的 devices/<器件>/result/<器件>.json 只是版图元数据、不是器件结果：平台同名文件有 geometry 而这份没有。
    安装版 PDS 的通用模板用同一文件名写版图元数据。解析不了的不算（照旧覆盖，由读者报错，不静默回落）。"""
    m = _DEV_RE.match(rel)
    if not m or m.group(2) != "result/%s.json" % m.group(1):
        return False
    try:
        mine = json.loads(data.decode("utf-8"))
        with open(os.path.join(PLATFORM_ROOT, rel), encoding="utf-8") as f:
            plat = json.load(f)
    except (OSError, ValueError):
        return False
    return isinstance(plat, dict) and "geometry" in plat and not (isinstance(mine, dict) and "geometry" in mine)


def _override(ws, rel):
    """工作区里 rel 对应的覆盖文件的（私有快照）路径；没有 / 不合规返回 None。
    判型（普通文件、非链接、单硬链接）、大小上限与取内容都在同一个 fd 上（safe_fs.read_beneath），不存在先检查后打开的窗口。"""
    parts = _target(rel)
    if not parts:
        return None
    import safe_fs
    try:
        data = safe_fs.read_beneath(ws, "/".join(parts), OVERRIDE_MAX_BYTES)
    except (safe_fs.UnsafePath, OSError):
        return None
    if _is_layout_meta(rel, data):
        path = os.path.join(ws, *parts)
        if path not in _SKIP_NOTED:
            _SKIP_NOTED.add(path)
            print("roots: not using the workspace override for %s: geometry is missing (layout metadata, not a device result); reading the platform device data" % path, file=sys.stderr)
        return None
    return _snapshot("/".join(parts), data, os.path.join(ws, *parts))


#: 为真时 resolve 不看工作区覆盖（见 platform_only）
_PLATFORM_ONLY = contextvars.ContextVar("roots_platform_only", default=False)
#: record_overrides 的收集集合
_USED = contextvars.ContextVar("roots_used_overrides", default=None)


@contextlib.contextmanager
def platform_only():
    """块内（本线程）resolve / read_path 只读平台根。给平台代码对平台标定数据自身的回归用（ring_ppa 一致性自检）：与用户数据无关。"""
    token = _PLATFORM_ONLY.set(True)
    try:
        yield
    finally:
        _PLATFORM_ONLY.reset(token)


@contextlib.contextmanager
def record_overrides():
    """收集块内（本线程）resolve 实际命中的工作区覆盖文件（工作区相对路径）；产出的 set 供结果留痕。"""
    used = set()
    token = _USED.set(used)
    try:
        yield used
    finally:
        _USED.reset(token)


def resolve(root, rel):
    """平台根相对路径 rel → 绝对路径。见模块说明；绝对 rel 原样返回（调用方自己负责）。"""
    if os.path.isabs(rel):
        return rel
    if not _PLATFORM_ONLY.get() and os.path.realpath(root) == PLATFORM_ROOT:
        ws = workspace()
        if ws:
            hit = _override(ws, rel.replace(os.sep, "/"))
            if hit:
                used = _USED.get()
                if used is not None:
                    used.add(os.path.relpath(origin(hit), ws).replace(os.sep, "/"))
                return hit
    return os.path.join(root, rel)


def read_path(path):
    """模块里已经拼成绝对路径的平台文件（如 REPO 下的报告常量）→ 读取用的路径：平台根内的走 resolve，其余原样。"""
    if os.path.isabs(path):
        real = os.path.realpath(path)
        if _inside(real, PLATFORM_ROOT) and real != PLATFORM_ROOT:
            return resolve(PLATFORM_ROOT, os.path.relpath(real, PLATFORM_ROOT))
    return path


def check_run_path(path):
    """平台进程要往 path 写运行目录 / 环节目录前的检查：工作区模式下，path 在工作区里时，工作区之下已存在的每一级都不得是符号链接
    （用户可写的 runs/<id> 或 runs/<id>/<环节> 换成指向工作区外的链接，平台就会把 run.json / stage.json / 产物写到工作区外）。
    不在工作区里的 path（旧模式、测试夹具）不检查。违规抛 RootsError。检查与随后的 open 之间不是原子的：只挡住事先放好的链接，不挡并发换链接。"""
    ws = workspace()
    if not ws:
        return
    ap = os.path.abspath(path)
    bases = {ws, os.path.abspath(os.environ.get(ENV_WORKSPACE, ws))}
    base = next((b for b in bases if _inside(ap, b)), None)
    if base is None:
        return
    cur = base
    for part in [p for p in os.path.relpath(ap, base).split(os.sep) if p not in ("", ".")]:
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            return
        if stat.S_ISLNK(st.st_mode):
            raise RootsError("the run path in the workspace contains a symlink; refusing to write: %s" % os.path.relpath(cur, base))
        if not stat.S_ISDIR(st.st_mode):
            raise RootsError("the run path in the workspace is not a directory: %s" % os.path.relpath(cur, base))


def write_run_file(path, text):
    """平台往运行目录里写一个小文本文件（如环节的 *_config.json）：先 check_run_path，再 O_NOFOLLOW 打开（目标文件被事先放成软链接时拒绝，而不是写穿）。"""
    check_run_path(os.path.dirname(os.path.abspath(path)))
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o644)
    except OSError as e:
        raise RootsError("cannot write %s: %s" % (path, e)) from e
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)


def read_run_input(run_dir, rel, max_bytes, platform_fallback=False):
    """环节脚本读「运行目录里的上游产物 / 输入文件」：工作区模式下运行目录在用户可写的工作区里，不能 open 裸路径（软链接可指向工作区外的任何文件）。
    逐级 openat + O_NOFOLLOW + 同 fd 判型 / 限长（safe_fs.read_beneath），返回 (内容, 根, 根内相对路径)；根是工作区，platform_fallback 且运行目录里没有该文件时回落平台根
    （平台根可信；只在文件不存在时回落——软链接 / 超限 / 非普通文件一律拒绝，不回落）。只用于工作区模式，旧模式调用方照旧。违规抛 RootsError。"""
    import safe_fs
    ws = workspace()
    if not ws:
        raise RootsError("read_run_input is only for workspace mode (%s is not set)" % ENV_WORKSPACE)
    runs = os.path.join(ws, "runs")
    abs_run = os.path.abspath(run_dir)
    if os.path.commonpath([abs_run, runs]) != runs or abs_run == runs:
        raise RootsError("the run directory is not under the workspace runs/: %s" % run_dir)
    if not rel or os.path.isabs(rel) or rel.startswith("-"):
        raise RootsError("must be a path relative to the run directory: %r" % rel)
    ws_rel = os.path.relpath(abs_run, ws).replace(os.sep, "/") + "/" + rel
    try:
        return safe_fs.read_beneath(ws, ws_rel, max_bytes), ws, ws_rel
    except FileNotFoundError:
        if not platform_fallback:
            raise
    except (safe_fs.UnsafePath, OSError) as e:
        raise RootsError("the workspace refused to read %s: %s" % (ws_rel, e)) from e
    try:
        return safe_fs.read_beneath(PLATFORM_ROOT, rel, max_bytes), PLATFORM_ROOT, rel
    except (safe_fs.UnsafePath, OSError) as e:
        if isinstance(e, FileNotFoundError):
            raise
        raise RootsError("refused to read %s: %s" % (rel, e)) from e


def new_run_id(name, now=None):
    """新运行号 `<UTC YYYYmmdd-HHMMSS>-<名字>`（格式见 workspace_manifest.json 的 layout.run_id）。
    名字只留小写字母、数字、连字符。已有运行的其它写法照旧可读（RUN_ID_RE 不收紧）。"""
    now = now or datetime.datetime.now(datetime.timezone.utc)
    slug = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")[:48].rstrip("-") or "run"
    return "%s-%s" % (now.astimezone(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S"), slug)


def run_dir(run_id):
    """新运行目录的路径（不建）。run_id 不合规抛 RootsError。"""
    if not RUN_ID_RE.match(run_id or "") or run_id in RESERVED_RUN_IDS:
        raise RootsError("run_id is invalid (%s, or the reserved name %s): %r" % (RUN_ID_RE.pattern, "/".join(RESERVED_RUN_IDS), run_id))
    return os.path.join(runs_root(), run_id)
