#!/usr/bin/env python3
"""本机重任务并发闸（Ref）：同一用户在本机同时跑的重任务 <= 名额数（本地后端的 max_concurrent；缺省 2）。

本机 4 核且同时跑其它常驻服务，重活叠在一起会让 API 超时重启。闸是代码层的：flock 信号量，
`/tmp/accel-heavy-<uid>/slot0|slot1`，进程退出（含被杀）内核自动释放，不会留死锁。

用法：
    import heavy_gate                                  # sys.path 加 scripts/common/slurm
    with heavy_gate.acquire("ngspice 逐点"):           # 占一个名额；满了就等，等不到抛 HeavyGateTimeout
        subprocess.run(...)
    workers = heavy_gate.pool_limit(8)                 # 线程 / 进程池大小压到名额数
    scripts/common/slurm/accel-heavy [--tag T] -- cmd… # shell 入口：占名额后执行 cmd，返回其 rc
    scripts/common/slurm/accel-heavy --pool-limit N    # shell 里取 -j 上限：打印 min(N, 名额数)

可重入：持有名额的进程用 child_env() 把 ACCEL_HEAVY_HELD=1 传给子进程（accel-heavy 自动做），子进程里的 acquire
不再占名额（否则 `accel-heavy -- python3 x.py` 里 x.py 再 acquire 会自己等自己）；同进程内的线程不受影响，各占各的。名额数上限 = 本地执行后端的 max_concurrent（exec_backend.local_env() 导出的 ACCEL_LOCAL_MAX_CONCURRENT；没设则 2），环境变量
ACCEL_HEAVY_SLOTS 只能调低（测试 / 临时更严）；ACCEL_HEAVY_DIR 换目录（测试用）。
"""
import contextlib
import fcntl
import json
import os
import random
import subprocess
import sys
import time

MAX_SLOTS = 2             # 没有 ACCEL_LOCAL_MAX_CONCURRENT 时的上限（旧行为）
LOCAL_MAX_ENV = "ACCEL_LOCAL_MAX_CONCURRENT"
DEFAULT_WAIT_S = 1800
HELD_ENV = "ACCEL_HEAVY_HELD"
_INHERITED = bool(os.environ.get(HELD_ENV))      # 进程启动时就带着：父进程已替我们占了名额
_last_release = 0.0                              # 本进程最近一次交还名额的时刻：排在自己后面的线程从这里重新计时


class HeavyGateTimeout(RuntimeError):
    pass


def max_slots():
    """名额上限：本地后端配额 ACCEL_LOCAL_MAX_CONCURRENT（正整数）；没设 / 不合法 = MAX_SLOTS。"""
    try:
        n = int(os.environ[LOCAL_MAX_ENV])
    except (KeyError, ValueError):
        return MAX_SLOTS
    return n if n >= 1 else MAX_SLOTS


def slots():
    cap = max_slots()
    try:
        n = int(os.environ.get("ACCEL_HEAVY_SLOTS", cap))
    except ValueError:
        n = cap
    return max(1, min(n, cap))


def gate_dir():
    return os.environ.get("ACCEL_HEAVY_DIR") or os.path.join("/tmp", "accel-heavy-%d" % os.getuid())


def pool_limit(n):
    """线程 / 进程池大小：不超过名额数（池里每个 worker 都是本机重任务）。"""
    return max(1, min(int(n), slots()))


def child_env(env=None):
    """给子进程用的环境：标明名额已由本进程占着，子进程里的 acquire 不再重复占（同一进程内的线程仍各占各的）。"""
    e = dict(os.environ if env is None else env)
    e[HELD_ENV] = "1"
    return e


def holders():
    """当前占用情况 [(slot, {tag, pid, since})]，只读、尽力而为（锁在不在以 flock 为准，不看文件内容）。"""
    out = []
    for i in range(slots()):
        p = os.path.join(gate_dir(), "slot%d" % i)
        try:
            fd = os.open(p, os.O_RDONLY)
        except OSError:
            continue
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                fcntl.flock(fd, fcntl.LOCK_UN)
                continue                       # 能拿到共享锁 = 没人持排他锁 = 空闲
            except OSError:
                pass
            try:
                info = json.loads(os.read(fd, 4096) or b"{}")
            except ValueError:
                info = {}
            out.append((i, info))
        finally:
            os.close(fd)
    return out


def _describe(hs):
    return "; ".join("slot%d: %s (pid %s, held for %d s)" % (
        i, h.get("tag", "?"), h.get("pid", "?"), max(0, int(time.time() - h.get("since", time.time())))) for i, h in hs)


@contextlib.contextmanager
def acquire(tag="heavy", timeout=None):
    """占一个本机重任务名额。timeout 缺省 ACCEL_HEAVY_WAIT_S（1800 s）；超时抛 HeavyGateTimeout，带占用者清单。
    timeout 量的是「多久没有进展」：本进程别的线程每交还一次名额就重新计时，同一环节里排队的任务不会因队列长而失败；
    本进程的任务有限，所以等待仍有界。名额一直被别的进程占着时照旧在 timeout 后失败。"""
    global _last_release
    if _INHERITED:
        yield None
        return
    if timeout is None:
        timeout = float(os.environ.get("ACCEL_HEAVY_WAIT_S", DEFAULT_WAIT_S))
    d = gate_dir()
    os.makedirs(d, mode=0o700, exist_ok=True)
    start = time.time()
    told = False
    while True:
        for i in range(slots()):
            fd = os.open(os.path.join(d, "slot%d" % i), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                os.close(fd)
                continue
            try:
                os.ftruncate(fd, 0)
                os.write(fd, json.dumps({"tag": tag, "pid": os.getpid(), "since": time.time()}).encode())
                if told:
                    sys.stderr.write("[heavy-gate] acquired local slot%d (waited %d s)\n" % (i, time.time() - start))
                yield i
            finally:
                os.close(fd)
                _last_release = time.time()
            return
        if time.time() - max(start, _last_release) >= timeout:
            raise HeavyGateTimeout(
                "All %d slots of the local heavy-job gate have been occupied for %g s: %s. Either wait for them to finish, or send this job to the remote execution backend "
                "(an administrator defines the targets; check one with `epda-remote check <id>` and select it with `exec_backend.py select <id>`; see the manual section 'Execution backends'). Do not bypass the gate by running more jobs." % (slots(), timeout, _describe(holders()) or "holder unknown"))
        if not told:
            sys.stderr.write("[heavy-gate] local heavy-job slots are full (<=%d at a time): %s; %s is queued (waiting up to %g s)...\n" % (
                slots(), _describe(holders()) or "holder unknown", tag, timeout))
            told = True
        time.sleep(0.2 + random.random() * 0.3)


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description="run a command after taking one local heavy-job slot; the command follows `--`")
    ap.add_argument("--tag", default=None, help="holder tag (default: the command name)")
    ap.add_argument("--timeout", type=float, default=None, help="maximum seconds to wait for a slot (default ACCEL_HEAVY_WAIT_S / 1800)")
    ap.add_argument("--status", action="store_true", help="only print the current occupancy")
    ap.add_argument("--gate-dir", action="store_true", help="only print the gate directory (dev.sh mounts it into the container from this, run_tests.sh checks the mount from this)")
    ap.add_argument("--pool-limit", type=int, default=None, metavar="N",
                    help="only print min(N, number of slots): used by shell scripts as the cap for ninja -j / make -j / lit -j (the cap is defined only here)")
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    a = ap.parse_args(argv)
    if a.gate_dir:
        print(gate_dir())
        return 0
    if a.pool_limit is not None:
        print(pool_limit(a.pool_limit))
        return 0
    if a.status:
        hs = holders()
        print("local heavy-job slots: %d / %d in use%s" % (len(hs), slots(), ": " + _describe(hs) if hs else ""))
        return 0
    cmd = a.cmd[1:] if a.cmd[:1] == ["--"] else a.cmd
    if not cmd:
        ap.error("missing command: accel-heavy [--tag T] -- cmd ...")
    try:
        with acquire(a.tag or os.path.basename(cmd[0]), a.timeout):
            return subprocess.call(cmd, env=child_env())
    except HeavyGateTimeout as e:
        print("[heavy-gate] %s" % e, file=sys.stderr)
        return 75                              # EX_TEMPFAIL：可稍后重试
    except FileNotFoundError as e:
        print("[heavy-gate] %s" % e, file=sys.stderr)
        return 127


if __name__ == "__main__":
    sys.exit(main())
