"""加固 profile（hardening_profile.json）的 Python 侧：生成 docker 参数，并把 `docker inspect` 与 profile 逐项比对。

单一来源是同目录的 JSON（A1）；这里不再抄一份数值。unit.py 起容器前 `docker create` → `verify_inspect` → 才 `docker start`，
任何一项与 profile 不符就拒绝启动（"启动后 inspect 与 profile 逐项比对"，设计 §3.1）。
"""
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
PROFILE_PATH = os.path.join(HERE, "hardening_profile.json")

_UNITS = {"k": 1024, "m": 1024 ** 2, "g": 1024 ** 3}


def load(path=PROFILE_PATH):
    with open(path) as f:
        p = json.load(f)
    if p.get("schema") != 1:
        raise ValueError("hardening_profile.json schema != 1")
    return p


def to_bytes(s):
    m = re.fullmatch(r"(\d+)([kmg]?)", str(s).strip().lower())
    if not m:
        raise ValueError("无法解析大小: %r" % (s,))
    return int(m.group(1)) * _UNITS.get(m.group(2), 1)


def effective_limits(profile, overrides=None):
    """profile 的 limits 与调用方覆盖项合并；覆盖只能收紧（大于 0 且不超过 profile），防止调用方放宽隔离。
    0 / 负数在 docker 与 ulimit 里表示不限或无意义，一律拒绝。"""
    lim = dict(profile["limits"])
    for k, v in (overrides or {}).items():
        if v is None:
            continue
        if k not in lim:
            raise ValueError("未知限额: %s" % k)
        base = lim[k]
        if k == "memory":
            ok = 0 < to_bytes(v) <= to_bytes(base)
        elif k == "cpus":
            ok = 0 < float(v) <= float(base)
        else:   # 整数限额：下发时取整，小于 1 会变成 0
            ok = 1 <= float(v) <= float(base)
        if not ok:
            raise ValueError("限额 %s=%s 须大于 0 且不超过 profile 上限 %s（只能收紧）" % (k, v, base))
        lim[k] = v
    return lim


_USER_RE = re.compile(r"([1-9][0-9]{0,9}):([1-9][0-9]{0,9})")
_ID_MAX = 2 ** 32 - 2


def validate_user(profile, user, *, host_uid=None, host_gid=None):
    """沙箱模式的容器用户 `uid:gid`（R1 broker 注册表给的租户 uid）：ASCII 十进制、无前导零 / 空白 / 多段，uid 与 gid 都 ≥ profile.sandbox_user.min_id
    （这同时拒绝 0），且不等于宿主 broker 的 uid / gid（否则逃逸后拿到宿主账号）。返回规范化的字符串；不合规抛 ValueError。"""
    if not isinstance(user, str) or not _USER_RE.fullmatch(user):
        raise ValueError("沙箱用户必须是十进制 uid:gid（无空白 / 前导零 / 多段），得到 %r" % (user,))
    uid, gid = (int(x) for x in user.split(":"))
    lo = int(profile["sandbox_user"]["min_id"])
    if uid < lo or gid < lo or uid > _ID_MAX or gid > _ID_MAX:
        raise ValueError("沙箱用户 %s 越界：uid / gid 须在 %d..%d（拒绝 root 与系统 / 宿主账号段）" % (user, lo, _ID_MAX))
    if uid == (os.getuid() if host_uid is None else host_uid) or gid == (os.getgid() if host_gid is None else host_gid):
        raise ValueError("沙箱用户 %s 与宿主服务账号相同（逃逸后会落在宿主账号上）" % user)
    return user


def docker_args(profile, *, user, limits, name, labels=None):
    """`docker create` 的加固参数（不含镜像、挂载和命令）。user 必须是数字 uid:gid 且非 root。"""
    uid, _, gid = user.partition(":")
    if not (uid.isdigit() and gid.isdigit()) or int(uid) == 0:
        raise ValueError("容器用户必须是非 root 的数字 uid:gid，得到 %r" % user)
    d = profile["docker"]
    a = ["--name", name, "--user", user, "--network", d["network"], "--ipc", d["ipc"]]
    for c in d["cap_drop"]:
        a += ["--cap-drop", c]
    for s in d["security_opt"]:
        a += ["--security-opt", s]
    if d["read_only_rootfs"]:
        a.append("--read-only")
    mem = limits["memory"]
    a += ["--memory", mem, "--memory-swap", mem, "--cpus", str(limits["cpus"]), "--pids-limit", str(limits["pids"]),
          "--ulimit", "nofile=%d:%d" % (limits["nofile"], limits["nofile"]),
          "--ulimit", "cpu=%d:%d" % (int(limits["cpu_s"]), int(limits["cpu_s"])),
          "--ulimit", "core=0:0",
          "--ulimit", "fsize=%d:%d" % (limits["out_quota_mb"] * 1024 * 1024, limits["out_quota_mb"] * 1024 * 1024)]
    for t in profile["tmpfs"]:
        opts = t["opts"]
        extra = []
        if "uid=" not in opts:
            extra = ["uid=%s" % uid, "gid=%s" % gid]
        a += ["--tmpfs", "%s:%s,size=%s" % (t["path"], ",".join([opts] + extra), t["size"])]
    for m in profile.get("masked_paths", []):
        a += ["--tmpfs", "%s:ro,noexec,nosuid,nodev,mode=0555,size=%s" % (m, profile["masked_size"])]
    for k, v in (labels or {}).items():
        a += ["--label", "%s=%s" % (k, v)]
    return a


def driver_args(profile, *, user):
    """受信驱动容器（photonics-tools.sh exec）的加固参数：与 U 共用 docker 段（能力 / no-new-privileges / 网络 / ipc / 只读根），
    限额与 tmpfs 用 profile.driver（驱动是平台代码，要比 U 宽的 pids 与 /tmp）。"""
    uid, _, gid = user.partition(":")
    if not (uid.isdigit() and gid.isdigit()) or int(uid) == 0:
        raise ValueError("容器用户必须是非 root 的数字 uid:gid，得到 %r" % user)
    d, v = profile["docker"], profile["driver"]
    a = ["--network", d["network"], "--ipc", d["ipc"], "--pids-limit", str(v["pids"])]
    for c in d["cap_drop"]:
        a += ["--cap-drop", c]
    for s in d["security_opt"]:
        a += ["--security-opt", s]
    if d["read_only_rootfs"]:
        a.append("--read-only")
    a += ["--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=%s" % v["tmp_size"],
          "--tmpfs", "%s:rw,nosuid,nodev,uid=%s,gid=%s,mode=0700,size=%s" % (v["home_path"], uid, gid, v["home_size"])]
    # 调用者的 uid 多半不在镜像的 passwd 里（远程作业用提交账号的 uid），getpass.getuser()（gdsfactory 导入时就调）会抛 KeyError；
    # 给一个固定占位名（与 gen_runner.py 同值），不带任何宿主信息。
    a += ["--env", "USER=u", "--env", "LOGNAME=u"]
    return a


def check_mount_source(profile, src):
    """宿主路径能否作为挂载源：realpath 后不能命中禁挂名单（docker.sock 等）。返回 realpath。"""
    real = os.path.realpath(src)
    bad = {os.path.realpath(p) for p in profile["docker"]["forbidden_mount_sources"]}
    import sys
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import pdk_policy  # 惰性导入：pdk_policy 反过来导入本模块
    for r in (pdk_policy.configured_root(), pdk_policy.configured_mount_root()):
        if r:
            bad.add(os.path.realpath(r))
    if real in bad or os.path.basename(real) == "docker.sock":
        raise ValueError("禁止挂载 %s（realpath %s）" % (src, real))
    for store in _credential_stores():
        if real == store or real.startswith(store + os.sep) or store.startswith(real.rstrip(os.sep) + os.sep):
            raise ValueError("禁止挂载 %s：它是平台凭据库、在凭据库里或包含凭据库（凭据不进 U）" % src)
    return real


def _credential_stores():
    """平台凭据库可能所在的目录（不论存在与否）：EPDA_CREDENTIALS_DIR、系统目录、用户配置目录下的 credentials。"""
    import sys
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    import credentials
    out = {os.path.realpath(credentials.SYSTEM_DIR), os.path.realpath(os.path.join(credentials.user_config_dir(), "credentials"))}
    if os.environ.get(credentials.ENV_DIR):
        out.add(os.path.realpath(os.environ[credentials.ENV_DIR]))
    return out


def verify_inspect(profile, info, *, user, limits, expected_mounts, expected_volumes=None, writable_volumes=None):
    """info = `docker inspect` 的一个对象；expected_mounts = {容器路径: (宿主路径 realpath, 是否只读)}；
    expected_volumes = {容器路径: 卷名}（PDK 的只读 bind 卷，选项由 unit 另用 `docker volume inspect` 核对）；
    writable_volumes = {容器路径: 卷名}（产物的定长 tmpfs 卷，可写；大小由 unit 按 holder 里的 statfs 核对）。返回违例列表（空 = 合规）。"""
    d = profile["docker"]
    hc = info.get("HostConfig", {})
    cfg = info.get("Config", {})
    bad = []

    def need(cond, msg):
        if not cond:
            bad.append(msg)

    need(cfg.get("User") == user, "User=%r，应为 %r" % (cfg.get("User"), user))
    need(hc.get("Privileged") is False, "Privileged 必须为 false")
    need(hc.get("ReadonlyRootfs") is d["read_only_rootfs"], "ReadonlyRootfs=%r" % hc.get("ReadonlyRootfs"))
    need(hc.get("NetworkMode") == d["network"], "NetworkMode=%r，应为 %r" % (hc.get("NetworkMode"), d["network"]))
    need(hc.get("IpcMode") == d["ipc"], "IpcMode=%r，应为 %r" % (hc.get("IpcMode"), d["ipc"]))
    need(not hc.get("PidMode"), "PidMode=%r（必须是私有 pid 命名空间）" % hc.get("PidMode"))
    need(not hc.get("UsernsMode"), "UsernsMode=%r" % hc.get("UsernsMode"))
    need(not hc.get("UTSMode"), "UTSMode=%r" % hc.get("UTSMode"))
    need(sorted(c.upper().replace("CAP_", "") for c in (hc.get("CapDrop") or [])) == sorted(d["cap_drop"]),
         "CapDrop=%r，应为 %r" % (hc.get("CapDrop"), d["cap_drop"]))
    need(not hc.get("CapAdd"), "CapAdd=%r" % hc.get("CapAdd"))
    so = hc.get("SecurityOpt") or []
    for s in d["security_opt"]:
        need(s in so, "SecurityOpt 缺 %s（实际 %r）" % (s, so))
    for s in d["forbidden_unconfined"]:
        need(s not in so, "SecurityOpt 含 %s" % s)
    need(not hc.get("Devices"), "Devices=%r" % hc.get("Devices"))
    need(not hc.get("DeviceCgroupRules"), "DeviceCgroupRules=%r" % hc.get("DeviceCgroupRules"))
    need(not hc.get("ExtraHosts"), "ExtraHosts=%r" % hc.get("ExtraHosts"))
    need(not hc.get("Links"), "Links=%r" % hc.get("Links"))
    need(not hc.get("PortBindings"), "PortBindings=%r" % hc.get("PortBindings"))
    need(not hc.get("PublishAllPorts"), "PublishAllPorts")
    need(not hc.get("VolumesFrom"), "VolumesFrom=%r" % hc.get("VolumesFrom"))
    need(not hc.get("Runtime") or hc.get("Runtime") in ("runc", "runsc"), "Runtime=%r" % hc.get("Runtime"))
    need(hc.get("PidsLimit") == int(limits["pids"]), "PidsLimit=%r，应为 %r" % (hc.get("PidsLimit"), limits["pids"]))
    need(hc.get("Memory") == to_bytes(limits["memory"]), "Memory=%r" % hc.get("Memory"))
    need(hc.get("MemorySwap") == to_bytes(limits["memory"]), "MemorySwap=%r（须等于 Memory，禁 swap）" % hc.get("MemorySwap"))
    need(hc.get("NanoCpus") == int(float(limits["cpus"]) * 1e9), "NanoCpus=%r" % hc.get("NanoCpus"))
    ul = {u["Name"]: (u["Soft"], u["Hard"]) for u in (hc.get("Ulimits") or [])}
    need(ul.get("nofile") == (limits["nofile"], limits["nofile"]), "ulimit nofile=%r" % (ul.get("nofile"),))
    need(ul.get("cpu") == (int(limits["cpu_s"]), int(limits["cpu_s"])), "ulimit cpu=%r" % (ul.get("cpu"),))
    need(ul.get("core") == (0, 0), "ulimit core=%r" % (ul.get("core"),))
    tm = hc.get("Tmpfs") or {}
    for t in profile["tmpfs"]:
        need(t["path"] in tm and ("size=" + t["size"]) in tm[t["path"]], "tmpfs %s 缺失或大小不符：%r" % (t["path"], tm.get(t["path"])))
    for m in profile.get("masked_paths", []):
        o = tm.get(m, "")
        need(m in tm and "ro" in o.split(",") and ("size=" + profile["masked_size"]) in o, "PDK 屏蔽 %s 缺失或不是只读空 tmpfs：%r" % (m, tm.get(m)))
    mounts = {m["Destination"]: m for m in (info.get("Mounts") or [])}
    for dst, (src, ro) in expected_mounts.items():
        m = mounts.get(dst)
        need(m is not None, "缺少挂载 %s" % dst)
        if m is not None:
            need(m.get("Type") == "bind", "挂载 %s 类型 %r" % (dst, m.get("Type")))
            need(os.path.realpath(m.get("Source", "")) == os.path.realpath(src), "挂载 %s 源 %r，应为 %r" % (dst, m.get("Source"), src))
            need(bool(m.get("RW")) != bool(ro), "挂载 %s 的读写位 RW=%r，应为只读=%r" % (dst, m.get("RW"), ro))
    for dst, vname in (expected_volumes or {}).items():
        m = mounts.get(dst)
        need(m is not None, "缺少 PDK 挂载 %s" % dst)
        if m is not None:
            need(m.get("Type") == "volume" and m.get("Name") == vname, "PDK 挂载 %s 应为卷 %s，实际 %r %r" % (dst, vname, m.get("Type"), m.get("Name")))
            need(not m.get("RW"), "PDK 挂载 %s 不是只读" % dst)
    for dst, vname in (writable_volumes or {}).items():
        m = mounts.get(dst)
        need(m is not None and m.get("Type") == "volume" and m.get("Name") == vname and bool(m.get("RW")),
             "产物挂载 %s 应为可写卷 %s，实际 %r" % (dst, vname, m and (m.get("Type"), m.get("Name"), m.get("RW"))))
    tmpfs_dsts = {t["path"] for t in profile["tmpfs"]} | set(profile.get("masked_paths", [])) | set(expected_volumes or {}) | set(writable_volumes or {})
    for dst, m in mounts.items():
        if dst not in expected_mounts and dst not in tmpfs_dsts:
            bad.append("多出未声明的挂载 %s ← %s" % (dst, m.get("Source")))
        if "docker.sock" in (m.get("Source") or "") or "docker.sock" in dst:
            bad.append("挂了 docker.sock：%s" % dst)
    return bad


def job_args(profile, *, user, cpus, memory):
    """远程通用作业容器（epda-job-run.sh）的加固参数：driver_args 再加 --user / --cpus / --memory（禁 swap）与可写 HOME；
    cpus / memory 来自 Slurm 申请量，同时限容器。"""
    a = ["--user", user] + driver_args(profile, user=user)
    a += ["--cpus", str(cpus), "--memory", str(memory), "--memory-swap", str(memory), "--env", "HOME=%s" % profile["driver"]["home_path"]]
    return a


if __name__ == "__main__":
    import sys
    if len(sys.argv) == 3 and sys.argv[1] == "driver-args":
        sys.stdout.write("\n".join(driver_args(load(), user=sys.argv[2])) + "\n")
    elif len(sys.argv) == 5 and sys.argv[1] == "job-args":
        sys.stdout.write("\n".join(job_args(load(), user=sys.argv[2], cpus=sys.argv[3], memory=sys.argv[4])) + "\n")
    else:
        sys.exit("用法: hardening.py driver-args UID:GID | job-args UID:GID CPUS MEMORY")
