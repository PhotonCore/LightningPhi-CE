#!/usr/bin/env python3
"""提交到执行后端（远程集群的登录节点 / 无调度器的远程机 / 本机即登录节点）的客户端公共件。

骨架：rsync 输入（共享文件系统则直接复制）-> ssh（或本机 bash）触发服务端脚本，阻塞等到作业结束
-> rsync 结果回来 -> 本地写 provenance.json。这里只放与具体工具无关的部分：目标解析、ssh / rsync 与复用连接、可达性预检（fail-closed）、取消。
"""
import contextlib
import ctypes
import datetime
import fcntl
import getpass
import json
import os
import random
import re
import shlex
import socket
import subprocess
import sys
import shutil
import signal
import threading
import time
import uuid

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import exec_backend as EB  # noqa: E402

# 服务端（主机、用户、工作目录、分区、通知）一律来自执行后端配置（scripts/common/exec_backend.py，设计 container-images.md 第 6 节）：
# 本文件不内置任何开发环境值。DEFAULT_SERVER / BIN / IN_ROOT / OUT_ROOT 保留为惰性属性（见下方 __getattr__），读取时才解析当前选中的远程目标，
# 没配置 / 选了本地 / 目标未知抛 ConfigError（RemoteError 的子类，调用方照旧映射成 99，绝不回落本机）。
def scrub(text):
    """凭据目录路径不进任何输出（日志 / 异常 / 驱动日志会被发布进用户工作区）；只留 <credentials>。"""
    d = os.environ.get(EB.ENV_CREDENTIALS)
    return str(text).replace(d, "<credentials>") if d else str(text)


class RemoteError(RuntimeError):
    def __init__(self, *args):
        super().__init__(*[scrub(a) for a in args])


class ConfigError(RemoteError):
    """执行后端没配好（缺配置 / 选了本地 / 目标未知 / 凭据缺失）。与不可达同一退出约定（99），消息里写明原因；不回落本机。"""


# 每次新建 ssh 连接要 ~15 s（客户端到算力机），一次提交要 5 次 ssh/rsync：用 ControlMaster 复用同一条连接。
_CM_DIR = os.path.join("/tmp", "accel-ssh-%d" % os.getuid())
os.makedirs(_CM_DIR, mode=0o700, exist_ok=True)
# 复用只省了 TCP + 密钥交换：系统级 /etc/ssh/ssh_config.d/ 里的 `Match host <算力机> exec "<探测命令>"`
# 在**每个 ssh 进程**解析配置时都要跑一次（即使命中复用主连接，ssh -O check 也一样），空载 ~0.7 s、本机 load 高时 2–7 s，
# 一次提交 4–5 个 ssh/rsync 全付一遍（ 实测：复用 true 2.4–2.7 s，绕过后 0.5 s）。
# 所以客户端用自己的配置文件（-F：不读系统级 ssh_config）：只 Include 用户配置与系统 ssh_config.d 里**没有 `Match … exec` 钩子**的文件。
# 绕过的前提是目标是普通 sshd；目标要靠系统配置里的钩子才能连时设 ACCEL_SSH_SYSTEM_CONFIG=1 恢复系统配置。
SYSTEM_CONFIG = os.environ.get("ACCEL_SSH_SYSTEM_CONFIG") == "1"
SYSTEM_SSH_D = "/etc/ssh/ssh_config.d"


def _client_config(user_config=None, cm_dir=None):
    """写 <_CM_DIR>/ssh_config（内容不变就不重写）并返回路径；ACCEL_SSH_SYSTEM_CONFIG=1 时返回 None（用系统配置）。"""
    if SYSTEM_CONFIG:
        return None
    explicit = os.environ.get("ACCEL_SSH_CONFIG")      # 平台侧显式指定的 ssh 客户端配置（known_hosts 策略等）；文件必须存在
    if explicit:
        if not os.path.isfile(explicit):
            raise ConfigError("ACCEL_SSH_CONFIG=%s 不存在" % explicit)
        return explicit
    lines = ["# accel_slurm 生成，勿手改：绕开系统 ssh_config.d 里每个 ssh 进程都跑一次的 Match exec 钩子（见 accel_slurm.py）",
             "Include %s" % (user_config or os.path.expanduser("~/.ssh/config"))]
    for fn in sorted(os.listdir(SYSTEM_SSH_D)) if os.path.isdir(SYSTEM_SSH_D) else []:
        fp = os.path.join(SYSTEM_SSH_D, fn)
        try:
            if fn.endswith(".conf") and not re.search(r"^\s*Match\b.*\bexec\b", open(fp).read(), re.M | re.I):
                lines.append("Include %s" % fp)
        except OSError:
            pass
    txt = "\n".join(lines) + "\n"
    path = os.path.join(cm_dir or _CM_DIR, "ssh_config")
    try:
        if not os.path.isfile(path) or open(path).read() != txt:
            tmp = "%s.%d" % (path, os.getpid())
            with open(tmp, "w") as f:
                f.write(txt)
            os.replace(tmp, path)
    except OSError:
        return None
    return path


_CFG = _client_config()
_F_OPTS = ["-F", _CFG] if _CFG else []
# 建连超时与保活：ConnectTimeout 只管 TCP 建连（系统配置里的 `Match exec` 钩子在它之前，所以 preflight 另设外层超时）；
# ControlPersist 缺省 600 s，批次之间不用重付首连的 15–40 s；ServerAlive 让复用主连接在链路死掉时 ~3 min 内被发现而不是挂着。
CONNECT_TIMEOUT = int(os.environ.get("ACCEL_SSH_CONNECT_TIMEOUT", "20"))
CONTROL_PERSIST = int(os.environ.get("ACCEL_SSH_PERSIST", "600"))
SSH_OPTS = _F_OPTS + ["-o", "BatchMode=yes", "-o", "ConnectTimeout=%d" % CONNECT_TIMEOUT, "-o", "ControlMaster=auto",
            "-o", "ControlPath=%s/%%C" % _CM_DIR, "-o", "ControlPersist=%d" % CONTROL_PERSIST,
            "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=6"]
# 阻塞到作业结束的 trigger 走独占连接，不占复用连接的会话名额（sshd 缺省 MaxSessions=10，整条复用连接共用）。
SSH_OPTS_DIRECT = _F_OPTS + ["-o", "BatchMode=yes", "-o", "ConnectTimeout=%d" % CONNECT_TIMEOUT, "-o", "ControlMaster=no", "-o", "ControlPath=none"]
# 复用连接上同时在跑的短会话（rsync / 短 ssh）跨进程上限：低于 MaxSessions=10 留余量。
MUX_SLOTS = 6
SLOT_WAIT_S = 900
# 这些报错都发生在命令开始执行之前（建连 / 密钥交换阶段），重试不会重复执行远程命令。
_PRE_SESSION_ERR = ("kex_exchange_identification", "ssh_exchange_identification",
                    "Connection timed out during banner exchange", "Connection timed out", "Connection refused")
_SSH_DIAG = re.compile(r"^(mux_client_|ControlSocket |kex_exchange_identification|ssh_exchange_identification|Connection |ssh: )")
CONNECT_TRIES = 5
# 远端不可达时有界等待（fail-closed）：建连重试与 require_remote 共用的总预算，缺省 5 分钟；用完报错，绝不回落本机。
WAIT_BUDGET_S = float(os.environ.get("ACCEL_SLURM_WAIT_S", "300"))

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))


_dest_cache = {}




def target(explicit=None, only=None):
    """当前选中的远程目标（exec_backend.require_remote）。explicit 是管理员定义的目标 id（不是主机名）；
    only 是仅远程的登记说明，选了本地时据此给说明性错误。"""
    try:
        t = EB.require_remote(explicit, only)
    except EB.BackendError as e:
        raise ConfigError(str(e))
    _dest_cache[t.ssh_dest] = t
    return t


def server(explicit=None, only=None):
    """ssh 目的地（user@host）。所有 ssh / rsync / trigger 的 server 参数都来自这里。"""
    return target(explicit, only).ssh_dest


def backend_is_remote():
    """调用方决定「送远程还是本机」的唯一入口：ACCEL_LOCAL=1 是显式要求本机（不是回落）；否则看执行后端选择。
    选了远程但配置缺失 / 目标未知抛 ConfigError，绝不静默当作本机。"""
    if os.environ.get("ACCEL_LOCAL") == "1":
        return False
    try:
        return EB.resolve().is_remote
    except EB.BackendError as e:
        raise ConfigError(str(e))


def target_for(dest):
    """ssh 目的地 -> 目标；不是管理员配置里的目的地抛 ConfigError。"""
    t = _dest_cache.get(dest)
    if t is None:
        try:
            cfg = EB.load_config()
        except EB.BackendError as e:
            raise ConfigError(str(e))
        t = next((x for x in cfg.targets if x.ssh_dest == dest), None)
        if t is None:
            raise ConfigError("%r 不是管理员配置的执行后端目的地，拒绝使用" % dest)
        _dest_cache[dest] = t
    return t


def _local_target(dest):
    """dest 是「本机即登录节点」的目标（host 为 localhost 或 local_login）时返回该目标，否则 None：命令在本机 bash 里跑，不经 ssh。"""
    try:
        t = target_for(dest)
    except ConfigError:
        return None
    return t if t.local_login else None


def _shared_fs_target(dest):
    """工作目录本机直接可见（shared_fs，或本机即登录节点）的目标：输入 / 结果直接读写，不经 rsync。"""
    try:
        t = target_for(dest)
    except ConfigError:
        return None
    return t if t.shared_fs else None


def _extra_opts(dest):
    try:
        return target_for(dest).ssh_opts()
    except ConfigError:
        return []
    except EB.BackendError as e:
        raise ConfigError(str(e))


def __getattr__(name):     # PEP 562：旧的模块级常量改为读时解析
    if name == "DEFAULT_SERVER":
        return server()
    if name == "BIN":
        return target().bin_dir
    if name == "IN_ROOT":
        return target().in_root
    if name == "OUT_ROOT":
        return target().out_root
    raise AttributeError("module %r has no attribute %r" % (__name__, name))


_issued = set()
_issued_lock = threading.Lock()


def new_job(name):
    """作业名 = <name>-<时间戳>-<pid>-<6 位随机>；只含 [A-Za-z0-9_.-]，直接拼进服务端路径与 shell 参数。
    时间戳保持可读可排序；pid + uuid4 短段让同名并发（多线程 / 多进程 / 多机）同一秒内也不撞名，
    进程内另有已发放集合兜底，保证同进程内绝不重复。"""
    name = re.sub(r"[^A-Za-z0-9_.-]+", "_", name).strip("_") or "job"
    ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    while True:
        job = "%s-%s-%d-%s" % (name, ts, os.getpid(), uuid.uuid4().hex[:6])
        with _issued_lock:
            if job not in _issued:
                _issued.add(job)
                return job


def _client_user():
    """容器里的 uid 可能没有 passwd 条目，getpass.getuser() 会抛 KeyError。"""
    try:
        return getpass.getuser()
    except KeyError:
        return "uid%d" % os.getuid()


def log(tag, msg):
    print("[%s] %s" % (tag, scrub(msg)), flush=True)


@contextlib.contextmanager
def _mux_slot():
    """跨进程 / 线程的复用会话名额：flock 一把 MUX_SLOTS 选 1 的锁文件，进程退出内核自动释放。"""
    deadline = time.time() + SLOT_WAIT_S
    while True:
        for i in range(MUX_SLOTS):
            fd = os.open(os.path.join(_CM_DIR, "slot-%d.lock" % i), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                os.close(fd)
                continue
            try:
                yield i
            finally:
                os.close(fd)
            return
        if time.time() > deadline:
            raise RemoteError("等不到 ssh 复用会话名额（%d 个全被占用 %d s）" % (MUX_SLOTS, SLOT_WAIT_S))
        time.sleep(0.2 + random.random() * 0.3)


def _pre_session_failure(rc, err):
    return rc in (12, 255) and any(m in err for m in _PRE_SESSION_ERR)


def _backoff(attempt):
    time.sleep(random.uniform(1, 3) * attempt)


def _trace(kind, t0, rc, note=""):
    """ACCEL_SLURM_TRACE=<文件>：每个 ssh / rsync 调用追加一行 {ts, kind, seconds, rc, note}（：数一次提交付了几次连接、各花多久）。"""
    path = os.environ.get("ACCEL_SLURM_TRACE")
    if path:
        try:
            with open(path, "a") as f:
                f.write(json.dumps({"ts": round(t0, 2), "kind": kind, "seconds": round(time.time() - t0, 2), "rc": rc, "note": note}) + "\n")
        except OSError:
            pass


def _run_retry(cmd, capture):
    """短会话：占一个复用名额跑；建连阶段失败（MaxStartups 丢连接等）退避重试，次数与总预算（WAIT_BUDGET_S）双上限。
    stderr 始终捕获以便判断。"""
    t_start = time.time()
    for attempt in range(1, CONNECT_TRIES + 1):
        t0 = time.time()
        with _mux_slot():
            r = subprocess.run(cmd, stdout=subprocess.PIPE if capture else None, stderr=subprocess.PIPE, text=True)
        _trace(os.path.basename(cmd[0]), t0, r.returncode, "attempt %d" % attempt)
        pre = _pre_session_failure(r.returncode, r.stderr or "")
        if pre:
            record_connect(None, time.time() - t0, False, "pre-session rc=%d" % r.returncode)
        if attempt < CONNECT_TRIES and pre and time.time() - t_start < WAIT_BUDGET_S:
            _backoff(attempt)
            continue
        if not capture and r.stderr:
            sys.stderr.write(scrub(r.stderr))
        return r


def _die_with_parent():
    """Linux：返回 Popen 的 preexec_fn，父进程（含被 SIGKILL）退出时让子进程收 SIGTERM；其他平台 / 取不到 prctl 返回 None。
    客户端被杀时独占连接的 ssh 不能留着——服务端靠 ssh 会话消失才知道要 scancel。prctl 在 fork 前绑好，子进程里只做一次调用。"""
    if not sys.platform.startswith("linux"):
        return None
    try:
        prctl = ctypes.CDLL(None, use_errno=True).prctl
    except (OSError, AttributeError):
        return None
    return lambda: prctl(1, signal.SIGTERM)       # PR_SET_PDEATHSIG = 1


def _stream(full):
    """独占连接上跑并逐行转发；返回 (rc, 是否收到过远程输出, 末 5 行)。ssh 自己的诊断行不算远程输出。
    本函数被中断（KeyboardInterrupt / SystemExit / 异常）时先结束 ssh 子进程；父进程被 SIGKILL 时由 PDEATHSIG 兜底。"""
    p = subprocess.Popen(full, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, preexec_fn=_die_with_parent())
    remote_out, tail = False, []
    try:
        for line in p.stdout:
            sys.stdout.write(scrub(line))
            sys.stdout.flush()
            if not _SSH_DIAG.match(line):
                remote_out = True
            tail = (tail + [line])[-5:]
        return p.wait(), remote_out, "".join(tail)
    finally:
        if p.poll() is None:
            p.terminate()
            try:
                p.wait(5)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()


def ssh(server, cmd, check=True, capture=False, stream=False):
    """在服务端跑一条命令。stream=True 时输出逐行转到本地 stdout（等作业时要看得到进度），走独占连接。
    本机即登录节点的目标：同样的命令串交给本机 bash，不经 ssh。"""
    if _local_target(server):
        argv = ["bash", "-c", cmd]
        if stream:
            rc, _out, _tail = _stream(argv)
        else:
            r = subprocess.run(argv, stdout=subprocess.PIPE if capture else None, stderr=subprocess.PIPE, text=True)
            if not capture and r.stderr:
                sys.stderr.write(scrub(r.stderr))
            rc = r.returncode
        if check and rc:
            raise RemoteError("本机命令失败 rc=%d: %s" % (rc, cmd[:200]))
        return rc if stream else r
    if stream:
        full = ["ssh"] + SSH_OPTS_DIRECT + _extra_opts(server) + [server, cmd]
        for attempt in range(1, CONNECT_TRIES + 1):
            t0 = time.time()
            rc, remote_out, tail = _stream(full)
            _trace("ssh-stream", t0, rc, "attempt %d" % attempt)
            if attempt < CONNECT_TRIES and not remote_out and _pre_session_failure(rc, tail):
                _backoff(attempt)
                continue
            break
        if check and rc:
            raise RemoteError("远程命令失败 rc=%d: %s" % (rc, cmd[:200]))
        return rc
    r = _run_retry(["ssh"] + SSH_OPTS + _extra_opts(server) + [server, cmd], capture)
    if check and r.returncode:
        raise RemoteError("远程命令失败 rc=%d: %s\n%s" % (r.returncode, cmd[:200], (r.stderr or "")[-500:]))
    return r


def rsync(src, dst, extra=()):
    """src 可以是一个路径或路径列表；带 `主机:` 前缀的一端经 ssh。"""
    srcs = [src] if isinstance(src, str) else list(src)
    dest = next((m.group(1) for m in (re.match(r"^([^:/]+):", x) for x in srcs + [dst]) if m), None)
    opts = SSH_OPTS + (_extra_opts(dest) if dest else [])
    cmd = ["rsync", "-az", "-e", "ssh " + " ".join(shlex.quote(o) for o in opts)] + list(extra) + srcs + [dst]
    r = _run_retry(cmd, True)
    if r.returncode:
        raise RemoteError("rsync 失败 rc=%d: %s\n%s" % (r.returncode, " ".join(cmd), r.stderr[-500:]))


def rsync_files(paths, dst, extra=()):
    rsync(list(paths), dst, extra)


def _copy_dir(src, dst):
    """shared_fs：目录内容复制到 dst（不存在则建）；不跟随符号链接。"""
    os.makedirs(dst, exist_ok=True)
    r = subprocess.run(["cp", "-a", src.rstrip("/") + "/.", dst], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if r.returncode:
        raise RemoteError("复制失败 rc=%d: %s -> %s\n%s" % (r.returncode, src, dst, (r.stderr or "")[-500:]))


def push_job(server, local_dir, job):
    """local_dir 的内容 -> IN_ROOT/<job>/。目录由 rsync-path 里的 mkdir 建，省一次 ssh（每次 ssh 都要付建连的几秒）。
    先 require_remote：远端不可达在这里就报错（带原因与建议），不是等 rsync 失败；上游绝不据此回落本机。"""
    require_remote(server)
    dst = "%s/%s" % (target_for(server).in_root, job)
    if _shared_fs_target(server):
        _copy_dir(local_dir, dst)
        return
    rsync(local_dir.rstrip("/") + "/", "%s:%s/" % (server, dst),
          ["--rsync-path=mkdir -p %s && rsync" % shlex.quote(dst)])


def download(server, job, dest, extra=()):
    os.makedirs(dest, exist_ok=True)
    if _shared_fs_target(server):
        src = "%s/%s" % (target_for(server).out_root, job)
        if os.path.isdir(src):
            _copy_dir(src, dest)
        return
    rsync("%s:%s/%s/" % (server, target_for(server).out_root, job), dest.rstrip("/") + "/", extra)


def git_provenance(repo=REPO):
    """客户端侧的版本信息：仓库 sha、工作区是否有未提交改动（结果能不能追溯到一个提交）。"""
    def g(*a):
        try:
            r = subprocess.run(["git", "-C", repo] + list(a), capture_output=True, text=True)
        except FileNotFoundError:        # 回归容器里没有 git
            return None
        return r.stdout.strip() if r.returncode == 0 else None
    return {"git_sha": g("rev-parse", "HEAD"),
            "git_dirty": bool(g("status", "--porcelain", "--untracked-files=no")),
            "git_branch": g("branch", "--show-current")}


def write_provenance(dest, tool, job, server, params, extra=None):
    """dest/provenance.json：客户端侧记录 + 服务端写的 job.json（工具版本、远程作业号、各子任务返回码与耗时）。"""
    prov = {"tool": tool, "job": job, "server": server, "server_dir": "%s/%s" % (target_for(server).out_root, job),
            "client_host": socket.gethostname(), "client_user": _client_user(),
            "submitted_at": datetime.datetime.now().isoformat(timespec="seconds"),
            "params": params}
    prov.update(git_provenance())
    jp = os.path.join(dest, "job.json")
    if os.path.isfile(jp):
        prov["server_job"] = json.load(open(jp))
    if extra:
        prov.update(extra)
    with open(os.path.join(dest, "provenance.json"), "w") as f:
        json.dump(prov, f, indent=1, ensure_ascii=False)
    return prov




@contextlib.contextmanager
def _term_as_exit():
    """等服务端脚本期间，SIGTERM / SIGHUP 转成 SystemExit：走 _stream 的 finally 结束 ssh、调用方的 finally 清理，服务端据会话断开 scancel 作业
。只在主线程、且原处理器是缺省时接管（不覆盖调用方自己的处理器）。"""
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    old = {}
    for sig in (signal.SIGTERM, signal.SIGHUP):
        if signal.getsignal(sig) == signal.SIG_DFL:
            old[sig] = signal.signal(sig, lambda n, _f: sys.exit(128 + n))
    try:
        yield
    finally:
        for sig, h in old.items():
            signal.signal(sig, h)


def trigger(server, script, args, tag):
    """ssh 触发服务端脚本并阻塞到它结束；输出实时转发。返回码 != 0 抛 RemoteError。"""
    t = target_for(server)
    cmd = " ".join([shlex.quote("%s/%s" % (t.bin_dir, script))] + [shlex.quote(str(a)) for a in args])
    env = dict(t.server_env())      # ACCEL_ROOT / ACCEL_PARTITION / ACCEL_MAX_TIME / ACCEL_NTFY：服务端脚本没有缺省，只认这里传的
    if os.environ.get("ACCEL_SLURM_TIME"):
        env["ACCEL_SLURM_TIME"] = os.environ["ACCEL_SLURM_TIME"]
    cmd = " ".join("%s=%s" % (k, shlex.quote(v)) for k, v in env.items()) + " " + cmd
    with _term_as_exit():
        rc = ssh(server, cmd, check=False, stream=True)
    if rc:
        raise RemoteError("%s 服务端脚本失败（rc=%d），日志在 %s:%s/<作业>/logs/" % (tag, rc, server, t.out_root))


# ---- 可达性预检 / fail-closed / 建连耗时记录（Ref） ----

_REASONS = (   # (stderr 子串, 原因码, 是否值得重试, 建议)
    ("Permission denied", "auth", False, "ssh 认证失败：检查 ~/.ssh 密钥与 authorized_keys（BatchMode，不会弹口令）；重试没用"),
    ("Could not resolve hostname", "dns", True, "解析不了主机名：确认目标主机名与 DNS / VPN 是否在线"),
    ("Connection refused", "refused", True, "sshd 拒连：服务器或 sshd 暂时不可用，稍后重试"),
    ("No route to host", "route", True, "无路由：VPN / 网络未连通，检查本机到目标的网络"),
    ("Network is unreachable", "route", True, "网络不可达：检查本机网络与 VPN"),
    ("kex_exchange_identification", "maxstartups", True, "sshd 并发建连被丢（MaxStartups）：错开提交，稍后重试"),
    ("Connection timed out", "timeout", True, "建连超时：算力机或网络链路慢 / 不通，稍后重试；急用可调大 ACCEL_SSH_CONNECT_TIMEOUT"),
)


def _classify(rc, err, timed_out=False):
    if timed_out:
        return "timeout", True, "预检超时：算力机或网络链路慢 / 不通（首连可能要 40 s），稍后重试"
    for pat, code, retry, hint in _REASONS:
        if pat in err:
            return code, retry, hint
    return "ssh-rc%d" % rc, True, "ssh 失败（rc=%d）：%s" % (rc, err.strip()[-200:] or "无 stderr")


def _connect_log():
    return os.path.join(_CM_DIR, "connect-times.jsonl")


def record_connect(server, seconds, ok, note=""):
    """追加一行建连耗时（只记真建连：预检和建连阶段失败；成功的普通命令含执行时间，不记）。尽力而为，写不进不影响提交。"""
    try:
        with open(_connect_log(), "a") as f:
            f.write(json.dumps({"ts": int(time.time()), "server": server, "seconds": round(seconds, 2), "ok": bool(ok), "note": note}) + "\n")
    except OSError:
        pass


def connect_stats(path=None):
    """建连耗时分布：{n, n_ok, n_fail, ok_p50, ok_p90, ok_max, fail_p50, fail_max}（秒）；没有记录时 n=0。"""
    rows = []
    try:
        for line in open(path or _connect_log()):
            try:
                rows.append(json.loads(line))
            except ValueError:
                pass
    except OSError:
        pass

    def pct(v, q):
        v = sorted(v)
        return v[min(len(v) - 1, int(q * len(v)))] if v else None
    okv = [r["seconds"] for r in rows if r.get("ok")]
    badv = [r["seconds"] for r in rows if not r.get("ok")]
    return {"n": len(rows), "n_ok": len(okv), "n_fail": len(badv), "ok_p50": pct(okv, 0.5), "ok_p90": pct(okv, 0.9),
            "ok_max": max(okv) if okv else None, "fail_p50": pct(badv, 0.5), "fail_max": max(badv) if badv else None}


def preflight(server=None, timeout=None):
    """几秒内给出「能不能提交」的结论：{ok, seconds, reused, reason, retryable, hint}。
    已有复用主连接（ssh -O check）几乎零成本；否则做一次真建连（成功后它成为复用主连接，后面的 ssh / rsync 免付首连）。
    外层 subprocess 超时 = ConnectTimeout + 10 s，兜住 `Match exec` 钩子这类发生在 ConnectTimeout 之前的卡死。"""
    server = server or globals()["server"]()
    t0 = time.time()
    lt = _local_target(server)
    if lt:
        need = ("sbatch",) if lt.scheduler == "slurm" else ()
        miss = [c for c in need if not shutil.which(c)]
        if miss:
            return {"ok": False, "seconds": 0.0, "reused": False, "reason": "no-" + miss[0], "retryable": False,
                    "hint": "本机没有 %s（目标 %s 声明本机即登录节点）：在登录节点上跑，或改用 ssh 形态的目标" % (miss[0], lt.id)}
        return {"ok": True, "seconds": 0.0, "reused": False, "reason": "", "retryable": False, "hint": ""}
    try:
        r = subprocess.run(["ssh", "-O", "check"] + SSH_OPTS + _extra_opts(server) + [server], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           text=True, timeout=10)
        _trace("ssh-O-check", t0, r.returncode)
        if r.returncode == 0:
            return {"ok": True, "seconds": round(time.time() - t0, 2), "reused": True, "reason": "", "retryable": False, "hint": ""}
    except (subprocess.TimeoutExpired, FileNotFoundError):
        pass
    limit = timeout or (CONNECT_TIMEOUT + 10)
    timed_out, rc, err = False, 0, ""
    try:
        with _mux_slot():
            r = subprocess.run(["ssh"] + SSH_OPTS + _extra_opts(server) + [server, "true"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, timeout=limit)
        rc, err = r.returncode, r.stderr or ""
    except subprocess.TimeoutExpired:
        timed_out = True
    except FileNotFoundError:
        return {"ok": False, "seconds": 0.0, "reused": False, "reason": "no-ssh", "retryable": False,
                "hint": "本机没有 ssh 客户端（容器里常见）：在宿主机跑，或经桥接；不要回落本机重算"}
    dt = time.time() - t0
    if rc == 0 and not timed_out:
        record_connect(server, dt, True, "preflight")
        return {"ok": True, "seconds": round(dt, 2), "reused": False, "reason": "", "retryable": False, "hint": ""}
    code, retry, hint = _classify(rc, err, timed_out)
    record_connect(server, dt, False, "preflight:" + code)
    return {"ok": False, "seconds": round(dt, 2), "reused": False, "reason": code, "retryable": retry, "hint": hint}


_ok_until = {}
_ok_lock = threading.Lock()
OK_CACHE_S = 30


def require_remote(server=None, wait=None):
    """fail-closed：算力机不可达就在预算内（wait，缺省 WAIT_BUDGET_S = 5 分钟）带退避重试预检，用完抛 RemoteError
    （原因 + 建议 + 「不会回落本机」）。认证失败等不可重试的原因立即抛。同一服务器 30 s 内预检通过的结论复用（逐点提交不重复预检）。"""
    server = server or globals()["server"]()
    with _ok_lock:
        if _ok_until.get(server, 0) > time.time():
            return
    budget = WAIT_BUDGET_S if wait is None else wait
    t_start, attempt = time.time(), 0
    while True:
        attempt += 1
        r = preflight(server)
        if r["ok"]:
            with _ok_lock:
                _ok_until[server] = time.time() + OK_CACHE_S
            return
        waited = time.time() - t_start
        if not r["retryable"] or waited + r["seconds"] >= budget:
            raise RemoteError("算力机 %s 不可达（%s，预检 %d 次 / %d s）：%s。本任务不会回落本机重算；"
                              "稍后重试，或在任务里报告 / 阻塞等待。" % (server, r["reason"], attempt, waited, r["hint"]))
        log("accel-slurm", "%s 预检失败（%s），%s；退避重试（已等 %d s / 上限 %d s）" % (server, r["reason"], r["hint"], waited, budget))
        _backoff(min(attempt, 10))


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description="算力机可达性预检与建连耗时统计")
    ap.add_argument("cmd", choices=("preflight", "stats"))
    ap.add_argument("--backend", help="管理员定义的执行后端目标 id（缺省：当前选择）")
    ap.add_argument("--wait", type=float, default=0, help="preflight 不可达时重试的总预算秒数（缺省 0 = 只试一次）")
    a = ap.parse_args(argv)
    if a.cmd == "stats":
        print(json.dumps(connect_stats(), indent=1))
        return 0
    try:
        dest = server(a.backend)
        require_remote(dest, wait=a.wait)
    except RemoteError as e:
        print("[accel-slurm] %s" % e, file=sys.stderr)
        return 1
    print("[accel-slurm] %s 可达" % dest)
    return 0


if __name__ == "__main__":
    sys.exit(main())
