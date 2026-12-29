#!/usr/bin/env python3
"""「/data 剩余空间 < 15 GB 不起大目录 / 不开新一轮」的门限与取值函数的唯一来源（Ref / 复盘）。

调用方：session.py（建会话）、analog/afe/layout_loop/loop.py（闭环每轮前）、run_snapshot.sh（导出快照，经本文件 CLI）。
单位 GB = 1e9 字节；取值 = shutil.disk_usage(path).free（= df 的 avail，非 root 可用块）；path 不存在时取最近的已有祖先。
覆盖：环境变量 ACCEL_MIN_FREE_GB（所有调用方共用），或各调用方的命令行 / 构造参数（--min-free-gb、Loop(min_free_gb=)）。

CLI（给 shell 用）：  diskspace.py check PATH [--min-gb N]   足够退出 0；不足退出 75 并在 stderr 说明；参数错误退出 2
                      diskspace.py min-gb                   打印当前生效的门限
                      diskspace.py guard [--path P]... [--peak-gb N] [--min-gb N] [--poll S] [--tag T] [--on-stop CMD]... -- 命令 …
                          整套回归的空间闸（Ref）：启动前每个 P 所在文件系统空闲 < 门限 + 峰值 就拒绝（75，命令不执行）；
                          运行中每 S 秒（缺省 10）取一次，空闲 < 门限 就先跑 --on-stop（如 docker rm -f 容器）、再终止整棵进程树并退出 75，
                          不让回归把盘写满、也不把半截结果当通过；命令自己的退出码原样透传。P 缺省 /data；同一文件系统只算一次。
                          峰值缺省 TEST_PEAK_GB（实测值，见 scripts/common/slurm/README.md §14），环境变量 ACCEL_TEST_PEAK_GB 覆盖。

本地磁盘配额（设计 docs/deployment/container-images.md §6.4）：同一份轮询与终止（`_supervise`）上再挂一个「按目录 + 标签」的用量监视 `quota_run`：
作业 / 会话 / 用户三级上限（`Quota`），用量 = 作业登记的工作目录（`du` 口径，不跟软链接、硬链接只算一次）；登记在平台侧注册表（`registry_dir`，不在用户工作区里），
会话 / 用户用量 = 注册表里同 (用户, 会话) / 同用户各作业目录的并集（全量，含起跑前已有的产物）。
作业 = 一次 stage_run 调用（CTO 裁定）：作业用量 = 起跑前对自己目录做一次基线快照（`Meter.take_baseline`）之后的增量 = 当前 − 基线（下限 0），
同一运行里前面环节留下的产物只计入会话 / 用户用量，不算这次作业的。起跑前 `preflight`（缺配额 / 剩余不够 -> 75，不起进程）；运行中每 S 秒查一次，
超限先 `docker rm -f` 带 `epda.job=<作业>` 标签的容器、再终止整棵进程树、退出 `EXIT_QUOTA`(76)，stderr 与调用方的 on_breach（写 stage.json.error + incomplete）
都是 `format_breach` 的同一段话：配额种类、上限、当前用量、占用最大的三个目录。进程自己先退出的短作业也在退出后再查一次，不让它漏在两次轮询之间。
"""
import hashlib
import json
import collections
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time

MIN_FREE_GB = 15.0
ENV_VAR = "ACCEL_MIN_FREE_GB"
DATA_ROOT = "/data"
GB = 1e9
EXIT_LOW = 75
EXIT_QUOTA = 76
TEST_PEAK_GB = 4.0
PEAK_ENV = "ACCEL_TEST_PEAK_GB"
POLL_S = 10.0


def min_free_gb():
    return float(os.environ.get(ENV_VAR, MIN_FREE_GB))


def free_bytes(path=DATA_ROOT):
    p = os.path.abspath(path)
    while not os.path.exists(p):
        p = os.path.dirname(p)
    return shutil.disk_usage(p).free


def free_gb(path=DATA_ROOT):
    return free_bytes(path) / GB


def peak_gb():
    return float(os.environ.get(PEAK_ENV, TEST_PEAK_GB))


def _fs_roots(paths):
    seen, out = set(), []
    for p in paths:
        q = os.path.abspath(p)
        while not os.path.exists(q):
            q = os.path.dirname(q)
        dev = os.stat(q).st_dev
        if dev not in seen:
            seen.add(dev)
            out.append(p)
    return out


def _kill_tree(proc, grace=10.0):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            return
        try:
            proc.wait(timeout=grace if sig == signal.SIGTERM else 5)
            return
        except subprocess.TimeoutExpired:
            pass


def _supervise(cmd, poll, tick, on_stop=(), cwd=None, env=None):
    """在新会话里起 cmd，每 poll 秒调一次 tick()；tick 返回真值即先跑 on_stop、再终止整棵进程树。
    返回 (退出码, tick 的返回值)：自己退出 -> (rc, None)；被终止 -> (None, 真值)。收到 SIGTERM / SIGINT / SIGHUP 同样先清理再 128+信号 退出。
    guard 与 quota_run 共用这一份（A1）。"""
    child = None

    def stop():
        for c in on_stop:
            try:
                subprocess.run(shlex.split(c), timeout=60, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except (OSError, subprocess.SubprocessError):
                pass
        if child is not None:
            _kill_tree(child)

    def forward(signum, _frame):
        stop()
        sys.exit(128 + signum)

    old = {s: signal.signal(s, forward) for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
    try:
        child = subprocess.Popen(cmd, start_new_session=True, cwd=cwd, env=env)
        while True:
            try:
                return child.wait(timeout=poll), None
            except subprocess.TimeoutExpired:
                pass
            why = tick()
            if why:
                stop()
                return None, why
    finally:
        for s, h in old.items():
            signal.signal(s, h)


def guard(cmd, paths=(DATA_ROOT,), min_gb=None, peak=None, poll=POLL_S, tag="disk guard", on_stop=(), free_fn=None, err=sys.stderr):
    """启动前拒绝 / 运行中终止，见模块说明。返回退出码。free_fn(path) -> GB，缺省 free_gb（测试注入用）。"""
    free_fn = free_fn or free_gb
    need = min_free_gb() if min_gb is None else float(min_gb)
    peak = peak_gb() if peak is None else float(peak)
    roots = _fs_roots(paths)
    start = {p: free_fn(p) for p in roots}
    for p, f in start.items():
        if f < need + peak:
            print("%s: 拒绝启动：%s 所在文件系统空闲 %.1f GB，低于 门限 %g GB + 实测峰值 %g GB = %g GB（先腾空间，不起大目录）"
                  % (tag, p, f, need, peak, need + peak), file=err)
            return EXIT_LOW
    low = dict(start)

    def tick():
        for p in roots:
            f = free_fn(p)
            low[p] = min(low[p], f)
            if f < need:
                print("%s: FATAL 运行中 %s 所在文件系统空闲 %.1f GB，低于门限 %g GB——终止回归（本次运行作废，不是「通过」，退出 %d）"
                      % (tag, p, f, need, EXIT_LOW), file=err)
                return True
        return None

    rc, tripped = _supervise(cmd, poll, tick, on_stop)
    if tripped:
        return EXIT_LOW
    for p in roots:
        low[p] = min(low[p], free_fn(p))
    print("%s: %s 起始空闲 %.1f GB，运行中最低 %.1f GB（峰值占用约 %.1f GB，含同盘他人写入）；命令退出码 %d"
          % (tag, "; ".join(roots), min(start.values()), min(low.values()), max(start[p] - low[p] for p in roots), rc), file=err)
    return 128 - rc if rc < 0 else rc


# ---------------------------------------------------------------- 本地磁盘配额（§6.4）

LABEL_USER, LABEL_SESSION, LABEL_JOB = "epda.user", "epda.session", "epda.job"
ENV_QUOTA_USER, ENV_QUOTA_SESSION, ENV_QUOTA_JOB = "ACCEL_QUOTA_USER", "ACCEL_QUOTA_SESSION", "ACCEL_QUOTA_JOB"
ENV_REGISTRY = "ACCEL_QUOTA_REGISTRY"
OTHERS_TTL_S = 60.0            # 别的作业目录（已结束或同会话并发的）用量缓存多久；自己的目录每次轮询都重扫
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


class QuotaError(ValueError):
    pass


class Quota:
    """job_gb / session_gb 必有（job 缺省 = session 的一半，保证同一会话至少能并发两个作业）；user_gb 可选（None = 不封顶）。"""

    def __init__(self, session_gb, job_gb=None, user_gb=None):
        def num(name, v, optional=False):
            if v is None and optional:
                return None
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not v > 0 or v == float("inf"):
                raise QuotaError("%s 要是正数（GB），得到 %r" % (name, v))
            return float(v)
        self.session_gb = num("local_disk_quota_gb", session_gb)
        self.job_gb = num("job_disk_quota_gb", job_gb, True) or self.session_gb / 2
        self.user_gb = num("user_disk_quota_gb", user_gb, True)

    def limit_gb(self, kind):
        return {"job": self.job_gb, "session": self.session_gb, "user": self.user_gb}[kind]


def check_id(name, v):
    if not isinstance(v, str) or not _ID_RE.match(v):
        raise QuotaError("%s %r 不合法（字母数字开头，只含 . _ -，≤64 字符）" % (name, v))
    return v


def registry_dir():
    """平台侧作业登记目录：ACCEL_QUOTA_REGISTRY，缺省 $XDG_STATE_HOME/epda/quota（不在用户工作区里，用户写不了标签）。"""
    d = os.environ.get(ENV_REGISTRY)
    if d:
        return d
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.join(base, "epda", "quota")


def _norm_dirs(dirs):
    """realpath、去重、去掉落在别的目录里面的（并集口径，嵌套的不重复计）。"""
    real = sorted({os.path.realpath(d) for d in dirs})
    out = []
    for d in real:
        if not any(d == o or d.startswith(o.rstrip(os.sep) + os.sep) for o in out):
            out.append(d)
    return out


def tree_usage(path):
    """(总字节, {目录: 该目录直接放的文件字节})。字节 = st_blocks * 512（与 du 同口径，稀疏文件不虚高）；不跟软链接，硬链接只算一次；读不了的项跳过。"""
    total, per, seen, queue = 0, {}, set(), collections.deque([path])
    while queue:  # 按名字排序、逐层遍历：硬链接记到哪个目录不能随文件系统的 readdir 顺序变
        d = queue.popleft()
        own = 0
        try:
            with os.scandir(d) as it:
                for e in sorted(it, key=lambda x: x.name):
                    try:
                        if e.is_dir(follow_symlinks=False):
                            queue.append(e.path)
                            continue
                        st = e.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if st.st_nlink > 1:
                        if (st.st_dev, st.st_ino) in seen:
                            continue
                        seen.add((st.st_dev, st.st_ino))
                    own += st.st_blocks * 512
        except OSError:
            continue
        per[d] = own
        total += own
    return total, per


def top_dirs(per, n=3):
    return [(d, b) for d, b in sorted(per.items(), key=lambda kv: (-kv[1], kv[0]))[:n] if b > 0]


def _fmt(b):
    return "%.4g GB" % (b / GB)


def _write_atomic(path, doc):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp-")
    with os.fdopen(fd, "w") as f:
        json.dump(doc, f, ensure_ascii=False)
    os.replace(tmp, path)


def register_job(user, session, job, dirs, reg=None, extra=None):
    """登记作业（平台侧）：结束后记录保留，目录仍计入该会话 / 用户的用量，直到会话被清理（记录随 unregister_session 删）。"""
    check_id("user", user), check_id("session", session), check_id("job", job)
    path = os.path.join(reg or registry_dir(), user, session, job + ".json")
    doc = dict(user=user, session=session, job=job, dirs=_norm_dirs(dirs), pid=os.getpid(), started=time.time(), **(extra or {}))
    _write_atomic(path, doc)
    return path


def drop_job(user, session, job, reg=None):
    try:
        os.unlink(os.path.join(reg or registry_dir(), user, session, job + ".json"))
    except OSError:
        pass


def unregister_session(user, session, reg=None):
    shutil.rmtree(os.path.join(reg or registry_dir(), check_id("user", user), check_id("session", session)), ignore_errors=True)


def _records(reg, user, session=None):
    base = os.path.join(reg, user)
    out = []
    try:
        sessions = [session] if session else sorted(os.listdir(base))
        for s in sessions:
            for n in sorted(os.listdir(os.path.join(base, s))):
                if n.endswith(".json"):
                    try:
                        with open(os.path.join(base, s, n)) as f:
                            r = json.load(f)
                        if isinstance(r, dict) and isinstance(r.get("dirs"), list):
                            out.append(r)
                    except (OSError, ValueError):
                        pass
    except OSError:
        pass
    return out


class Meter:
    """三级用量计。自己作业的目录每次都重扫；同会话 / 同用户其它作业的目录缓存 OTHERS_TTL_S 秒（它们要么已结束，要么自己的监视在盯）。"""

    def __init__(self, user, session, job, dirs, reg=None, others_ttl=OTHERS_TTL_S, clock=time.monotonic):
        self.user, self.session, self.job = user, session, job
        self.dirs, self.reg, self.ttl, self.clock = _norm_dirs(dirs), reg or registry_dir(), others_ttl, clock
        self._cache = {}
        self.base = None

    def _scan(self, d, fresh):
        c = self._cache.get(d)
        if fresh or c is None or self.clock() - c[0] > self.ttl:
            c = (self.clock(),) + tree_usage(d)
            self._cache[d] = c
        return c[1], c[2]

    def _sum(self, dirs):
        total, per = 0, {}
        for d in _norm_dirs(dirs):
            b, p = self._scan(d, any(d == m or d.startswith(m + os.sep) or m.startswith(d + os.sep) for m in self.dirs))
            total += b
            per.update(p)
        return total, per

    def take_baseline(self):
        """记下自己目录此刻的用量作基线：之后 measure 的 job = 当前 − 基线（总量与逐目录都下限 0）。会话 / 用户用量不扣基线。"""
        self.base = self._sum(self.dirs)
        return self.base[0]

    def measure(self, kinds=("job", "session", "user")):
        """{kind: (字节, {目录: 字节})}；user 只在要时算（没设 user 配额不扫别的会话）。取过基线时另带 job_base = (基线字节, {})。"""
        out = {}
        if "job" in kinds:
            total, per = self._sum(self.dirs)
            if self.base is not None:
                bt, bp = self.base
                total, per = max(0, total - bt), {d: max(0, b - bp.get(d, 0)) for d, b in per.items()}
                out["job_base"] = (bt, {})
            out["job"] = (total, per)
        if "session" in kinds:
            out["session"] = self._sum(self.dirs + [d for r in _records(self.reg, self.user, self.session) for d in r["dirs"]])
        if "user" in kinds:
            out["user"] = self._sum(self.dirs + [d for r in _records(self.reg, self.user) for d in r["dirs"]])
        return out


def breach(quota, usage):
    """usage = Meter.measure() 的结果；返回第一个超限的 {kind, limit_gb, used_bytes, top} 或 None（job > session > user；严格大于上限才算）。
    job 超限时 used_bytes 是本次作业的增量；另带 base_bytes（起跑前已有，不计入）与 session_bytes / session_limit_gb（会话总量，有则带）。"""
    for kind in ("job", "session", "user"):
        lim = quota.limit_gb(kind)
        if lim is not None and kind in usage and usage[kind][0] > lim * GB:
            b = dict(kind=kind, limit_gb=lim, used_bytes=usage[kind][0], top=top_dirs(usage[kind][1]))
            if kind == "job":
                if "job_base" in usage:
                    b["base_bytes"] = usage["job_base"][0]
                if "session" in usage:
                    b.update(session_bytes=usage["session"][0], session_limit_gb=quota.limit_gb("session"))
            return b
    return None


def quota_field(b):
    """breach() 的结果 -> stage.json 的 quota 字段（契约见 runlog.py 文件头）：{kind, limit_gb, used_bytes, top:[{path, bytes}]}。"""
    return dict(kind=b["kind"], limit_gb=b["limit_gb"], used_bytes=int(b["used_bytes"]),
                top=[dict(path=d, bytes=int(x)) for d, x in b["top"][:3]])


_KIND_NAME = {"job": "作业", "session": "会话", "user": "用户"}


def format_breach(b):
    top = "；".join("%s（%s）" % (d, _fmt(x)) for d, x in b["top"]) or "（无）"
    if b["kind"] == "job":
        extra = ""
        if "base_bytes" in b:
            extra += "（起跑前已有 %s 不计入）" % _fmt(b["base_bytes"])
        if "session_bytes" in b:
            extra += "；会话总量 %s / 上限 %g GB" % (_fmt(b["session_bytes"]), b["session_limit_gb"])
        used = "本次作业新增用量 %s%s" % (_fmt(b["used_bytes"]), extra)
        where = "本次新增占用最大的三个目录"
    else:
        used = "当前用量 %s" % _fmt(b["used_bytes"])
        where = "占用最大的三个目录"
    return ("磁盘配额超限[%s]：%s配额上限 %g GB，%s；%s：%s。"
            "本次运行作废（退出 %d），已写出的部分产物保留但标 incomplete，不是通过的证据；不自动清理、不自动重试。"
            % (b["kind"], _KIND_NAME[b["kind"]], b["limit_gb"], used, where, top, EXIT_QUOTA))


def preflight(quota, usage, peak_gb=None, free=None, min_free=None):
    """起跑前检查：返回拒绝原因（字符串）或 None。
    1) 文件系统空闲 >= min_free（调用方给 free = 该目录所在盘空闲 GB）；
    2) 环节声明的峰值（expected_peak_gb；没声明取作业上限）不超过作业上限，且不超过会话 / 用户的剩余配额。"""
    if min_free is not None and free is not None and free < min_free:
        return "所在文件系统空闲 %.1f GB，低于门限 %g GB" % (free, min_free)
    need = float(quota.job_gb if peak_gb is None else peak_gb)
    what = "环节声明的峰值 %g GB" % need if peak_gb is not None else "作业上限 %g GB（环节没声明 expected_peak_gb）" % need
    if need > quota.job_gb:
        return "%s 超过作业配额 %g GB，必然超限" % (what, quota.job_gb)
    for kind in ("session", "user"):
        lim = quota.limit_gb(kind)
        if lim is not None and kind in usage:
            left = lim - usage[kind][0] / GB
            if left < need:
                return "%s配额剩余 %.3g GB（上限 %g GB，已用 %s），不够 %s" % (_KIND_NAME[kind], max(left, 0), lim, _fmt(usage[kind][0]), what)
    return None


def reap_job_containers(job, docker="docker", env=None):
    """`docker rm -f` 所有带 epda.job=<job> 标签的容器；只认标签，不按路径 / 名字猜。docker 不在 / 报错就算没有。"""
    try:
        r = subprocess.run([docker, "ps", "-aq", "--filter", "label=%s=%s" % (LABEL_JOB, job)], capture_output=True, text=True, timeout=60, env=env)
        ids = r.stdout.split() if r.returncode == 0 else []
        if ids:
            subprocess.run([docker, "rm", "-f", *ids], capture_output=True, timeout=120, env=env)
        return ids
    except (OSError, subprocess.SubprocessError):
        return []


def quota_run(cmd, quota, user, session, job, dirs, peak_gb=None, poll=POLL_S, tag="disk quota", on_stop=(), cwd=None, env=None,
              on_breach=None, reg=None, min_free=None, others_ttl=OTHERS_TTL_S, err=sys.stderr):
    """在配额监视下跑 cmd，返回退出码：拒绝起跑 75（只看会话 / 用户剩余与文件系统空闲，历史产物不让作业判余量不足）；超限 76（先杀容器与进程树，再调 on_breach(message, breach)；breach 是 breach() 的字典，写 stage.json 时经 quota_field 转成 quota 字段）；否则命令自己的退出码。
    子进程环境带 ACCEL_QUOTA_USER / SESSION / JOB，photonics-tools.sh 据此给容器打 epda.* 标签。"""
    meter = Meter(user, session, job, dirs, reg=reg, others_ttl=others_ttl)
    if not meter.dirs:
        raise QuotaError("没有要计量的目录")
    kinds = ("job", "session") + (("user",) if quota.user_gb is not None else ())
    why = preflight(quota, meter.measure(kinds[1:]), peak_gb, free_gb(meter.dirs[0]), min_free_gb() if min_free is None else min_free)
    if why:
        print("%s: 拒绝启动：%s（退出 %d，命令不执行；先腾空间或清理旧运行，不自动清理）" % (tag, why, EXIT_LOW), file=err)
        return EXIT_LOW
    meter.take_baseline()
    register_job(user, session, job, meter.dirs, reg=reg)
    child_env = dict(os.environ if env is None else env)
    child_env.update({ENV_QUOTA_USER: user, ENV_QUOTA_SESSION: session, ENV_QUOTA_JOB: job})
    rc, b = _supervise(cmd, poll, lambda: breach(quota, meter.measure(kinds)), tuple(on_stop), cwd=cwd, env=child_env)
    reap_job_containers(job, env=child_env)
    if b is None:
        b = breach(quota, meter.measure(kinds))
    if b is None:
        return 128 - rc if rc < 0 else rc
    msg = format_breach(b)
    print("%s: %s" % (tag, msg), file=err)
    if on_breach:
        on_breach(msg, b)
    return EXIT_QUOTA


def _guard_main(argv):
    if "--" not in argv:
        print("diskspace.py guard: 缺少要运行的命令（-- 之后）", file=sys.stderr)
        return 2
    i = argv.index("--")
    opts, cmd = argv[:i], argv[i + 1:]
    if not cmd:
        print("diskspace.py guard: 缺少要运行的命令（-- 之后）", file=sys.stderr)
        return 2
    kw, paths, stops = {"tag": "disk guard"}, [], []
    names = {"--path": None, "--on-stop": None, "--peak-gb": ("peak", float), "--min-gb": ("min_gb", float),
             "--poll": ("poll", float), "--tag": ("tag", str)}
    j = 0
    while j < len(opts):
        o = opts[j]
        if o not in names or j + 1 >= len(opts):
            print("diskspace.py guard: 参数错误 %s" % o, file=sys.stderr)
            return 2
        v = opts[j + 1]
        j += 2
        if o == "--path":
            paths.append(v)
        elif o == "--on-stop":
            stops.append(v)
        else:
            try:
                kw[names[o][0]] = names[o][1](v)
            except ValueError:
                print("diskspace.py guard: %s 要数字" % o, file=sys.stderr)
                return 2
    return guard(cmd, paths=paths or [DATA_ROOT], on_stop=stops, **kw)


def main(argv):
    if argv[:1] == ["guard"]:
        return _guard_main(argv[1:])
    if argv[:1] == ["min-gb"] and len(argv) == 1:
        print("%g" % min_free_gb())
        return 0
    if argv[:1] == ["check"] and len(argv) in (2, 4) and (len(argv) == 2 or argv[2] == "--min-gb"):
        try:
            need = float(argv[3]) if len(argv) == 4 else min_free_gb()
        except ValueError:
            print("diskspace.py: --min-gb 要数字", file=sys.stderr)
            return 2
        free = free_gb(argv[1])
        if free < need:
            print("%s 所在文件系统空闲 %.1f GB，低于门槛 %g GB" % (argv[1], free, need), file=sys.stderr)
            return EXIT_LOW
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
