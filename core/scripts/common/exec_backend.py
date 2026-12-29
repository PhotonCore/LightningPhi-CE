#!/usr/bin/env python3
"""执行后端设置（本地 / 远程 Slurm）：配置模型、选择、解析（设计 docs/deployment/container-images.md 第 6 节）。

两种后端：
- `local`（缺省）：耗时任务在本机执行沙箱 U 里跑，受配额（cpus / mem / time / max_concurrent / min_free_gb）限制，不需要 ssh / Slurm。
- 远程 Slurm：管理员在 `execution-backends.json` 里定义目标（host / ssh_user / credential_ref / partition / workdir / limits ...），
  用户只能按 id 选择，不能输入主机或路径；选择只存目标 id。

不变式（测试逐条覆盖，test/common/exec_backend.py）：
1. 选了远程而配置缺失 / 不全 / 目标未知 / 选择无法读：一律 BackendError，绝不静默落到 local。
2. 本模块和调用方都不内置任何环境值（主机、路径、分区）：目标只来自管理员的 execution-backends.json。
3. 配置只在控制面一侧：不能位于用户工作区（ACCEL_WORKSPACE）内；list（给用户看的视图）不含 host / ssh_user / credential_ref / workdir / ntfy。
4. credential_ref 只是凭据引用名；凭据本体由平台凭据库提供（scripts/common/credentials.py，T8a ）：库缺失 / 引用缺失 / 权限过宽都是错误，
   不退回 ~/.ssh 默认密钥。唯一例外是配置顶层 `ambient_credentials: true`（只在开发 profile 里设）：此时「没有凭据库」才沿用 ssh 的默认密钥；有库就严格走库。
5. 预检不通过的远程目标不可选：`epda-remote check` 把结果记在预检记录里（record_check），select() 只接受记录为 ok 且
   与当前配置一致、未过期的目标；没查过 / 失败 / 配置改过 / 超过 7 天都拒绝。list 给出每个目标的 check 状态与 selectable。

配置查找顺序：EPDA_EXEC_BACKENDS（设了文件必须存在） > /etc/epda/execution-backends.json
> ${XDG_CONFIG_HOME:-~/.config}/epda/execution-backends.json；都没有 = 没有远程目标（只有 local）。
选择顺序：显式参数 > 环境变量 EPDA_EXEC_BACKEND > 选择文件（EPDA_EXEC_BACKEND_SELECTION，缺省 <用户配置目录>/exec-backend-selection.json）
> 配置里的 default_backend > local。

CLI：list [--json] | show ID | validate [--config F] | select ID | resolve [--backend ID] [--remote] | env [--backend ID] | local-env | check-status ID
退出码：0 成功；2 用法 / 配置 / 选择错误（错误信息在 stderr 与 JSON error 字段）。
"""
import argparse
import hashlib
import json
import math
import os
import re
import shlex
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import credentials  # noqa: E402

SCHEMA = 1
LOCAL = "local"
ENV_CONFIG = "EPDA_EXEC_BACKENDS"
#: Names that are read before ENV_CONFIG (development-profile alias). Only the private tree has any; the open-source export rewrites this line.
CONFIG_ALIASES = ()
ENV_PROFILE = CONFIG_ALIASES[0] if CONFIG_ALIASES else ENV_CONFIG


def config_env_names():
    """Environment variables that point at a configuration file, in lookup order (the private tree's alias first)."""
    return tuple(CONFIG_ALIASES) + (ENV_CONFIG,)


ENV_SELECT = "EPDA_EXEC_BACKEND"
ENV_SELECTION_FILE = "EPDA_EXEC_BACKEND_SELECTION"
ENV_CREDENTIALS = credentials.ENV_DIR
ENV_CHECKS = "EPDA_EXEC_BACKEND_CHECKS"
SYSTEM_CONFIG = "/etc/epda/execution-backends.json"

#: 预检记录的有效期：超过就要重查（目标上的 Slurm / 镜像 / 磁盘会变）
CHECK_MAX_AGE_S = 7 * 24 * 3600

#: local 后端的产品缺省配额（管理员可在配置的 local 段改）
LOCAL_DEFAULTS = {"cpus": 4, "mem": "8G", "time": "04:00:00", "max_concurrent": 2, "min_free_gb": 15}

#: local 段的磁盘配额（§6.4）：没有产品缺省——缺 local_disk_quota_gb 时本地后端拒绝起跑环节（不取「无限」）。
#: local_disk_quota_gb = 每 (用户, 会话) 总上限；job_disk_quota_gb 缺省 = 它的一半；user_disk_quota_gb 可选；disk_poll_s = 扫描间隔（缺省 10 s）。
DISK_KEYS = ("local_disk_quota_gb", "job_disk_quota_gb", "user_disk_quota_gb", "disk_poll_s")
DISK_ENV = {"local_disk_quota_gb": "ACCEL_LOCAL_DISK_QUOTA_GB", "job_disk_quota_gb": "ACCEL_LOCAL_JOB_DISK_QUOTA_GB",
            "user_disk_quota_gb": "ACCEL_LOCAL_USER_DISK_QUOTA_GB", "disk_poll_s": "ACCEL_LOCAL_DISK_POLL_S"}

_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,62}$")
_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$")      # 不能以 - 开头：否则会被 ssh 当成选项
_USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@-]{0,126}$")      # credential_ref / partition
_PATH_RE = re.compile(r"^/[A-Za-z0-9_./-]*$")
_TIME_RE = re.compile(r"^([0-9]+-)?[0-9]+(:[0-9]+){0,2}$")
_MEM_RE = re.compile(r"^[1-9][0-9]*[KMGT]$")
_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_URL_RE = re.compile(r"^https?://[A-Za-z0-9._:/-]+$")
_TOPIC_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_TARGET_REQUIRED = ("id", "display_name", "host", "ssh_user", "credential_ref", "partition", "workdir", "limits")
_TARGET_OPTIONAL = ("port", "image_digest", "ntfy", "ntfy_topic", "scheduler", "runtime", "shared_fs", "local_login")
#: 目标形态：slurm = 经（登录节点上的）sbatch 提交；ssh = 无调度器的远程机，直接起容器（阻塞执行，取消 = 删容器）
SCHEDULERS = ("slurm", "ssh")
#: 节点上的容器运行时（podman 与 docker CLI 兼容；apptainer 本版不支持）
RUNTIMES = ("docker", "podman")
_LOCAL_HOSTS = ("localhost",)
_LIMIT_REQUIRED = ("cpus", "mem", "max_time")


#: 本地后端上启动「仅远程」环节被拒的退出码（非 99：不是节点不可达；75 空闲不足 / 76 超配额 / 124 超时 / 77 仅远程）
REMOTE_ONLY_RC = 77


def remote_only_message(subject, reason, issue):
    """「仅远程」的说明性错误（container-images.md §6.5）：谁、为什么、跟踪号、出路。subject 例：`环节 pex`、`通道 accel-pytest`。"""
    return "%s 仅远程（%s，#%s）；请在设置里选远程目标" % (subject, reason, issue)


class BackendError(RuntimeError):
    """配置 / 选择错误；code 供程序判断（no-config / unknown-target / invalid-config / not-remote / bad-selection / config-in-workspace）。"""

    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


class Target:
    """一个远程目标（已校验）。路径都由 workdir 派生，调用方不再各自拼开发机路径。"""

    def __init__(self, d):
        self.id = d["id"]
        self.display_name = d["display_name"]
        self.host = d["host"]
        self.ssh_user = d["ssh_user"]
        self.credential_ref = d["credential_ref"]
        self.partition = d["partition"]
        self.workdir = d["workdir"].rstrip("/") or "/"
        self.port = d.get("port")
        self.image_digest = d.get("image_digest")
        self.ntfy = d.get("ntfy")
        self.ntfy_topic = d.get("ntfy_topic")
        self._given = {k: d[k] for k in _TARGET_OPTIONAL if k in d}
        self.scheduler = d.get("scheduler", "slurm")
        self.runtime = d.get("runtime", "docker")
        # 本机即登录节点：host 填 localhost，或显式 local_login: true；提交走本机，不经 ssh；工作目录就在本机，所以也不需要 rsync
        self.local_login = bool(d.get("local_login")) or self.host in _LOCAL_HOSTS
        self.shared_fs = bool(d.get("shared_fs")) or self.local_login
        self.limits = dict(d["limits"])
        self.ambient_credentials = False

    @property
    def ssh_dest(self):
        return "%s@%s" % (self.ssh_user, self.host)

    @property
    def bin_dir(self):
        return self.workdir + "/bin"

    @property
    def in_root(self):
        return self.workdir + "/accel/in"

    @property
    def out_root(self):
        return self.workdir + "/results"

    @property
    def cache_dir(self):
        return self.workdir + "/accel/cache"

    @property
    def pdks_dir(self):
        return self.workdir + "/pdks"

    def sub_root(self, name):
        """place / power / rtl 等按环节划分的服务端目录。"""
        return "%s/%s" % (self.workdir, name)

    def ssh_opts(self):
        """目标专属的 ssh 选项（端口、凭据文件）。凭据只来自平台凭据库；库 / 引用缺失或权限过宽 = 报错，不退回默认密钥（开发 profile 的 ambient_credentials 除外）。"""
        o = []
        if os.environ.get("ACCEL_SSH_CONFIG"):      # 平台侧显式指定的 ssh 客户端配置（known_hosts 策略等），shell 客户端与 accel_slurm 同一口径
            o += ["-F", os.environ["ACCEL_SSH_CONFIG"]]
        if self.port:
            o += ["-p", str(self.port)]
        try:
            key = credentials.path(self.credential_ref)
        except credentials.CredentialError as e:
            if not (e.code == "no-store" and self.ambient_credentials):
                raise BackendError("no-credential", "目标 %s：[%s] %s" % (self.id, e.code, e))
            key = None
        if key:
            o += ["-i", key, "-o", "IdentitiesOnly=yes"]
        return o

    def server_env(self):
        """给服务端脚本的环境（trigger 与 shell 客户端用）：没有任何缺省值，服务端脚本缺哪个就报错。
        磁盘门限只来自目标的 limits.min_free_gb（ACCEL_LOCAL_MIN_FREE_GB，photonics-tools.sh 读；没配 = 服务端不检查，不套本地缺省）。"""
        e = {"ACCEL_ROOT": self.workdir, "ACCEL_PARTITION": self.partition, "ACCEL_MAX_TIME": self.limits["max_time"],
             "ACCEL_BACKEND_ID": self.id}
        if self.runtime != "docker":        # 缺省值不传：服务端脚本缺省就是 docker / slurm
            e["ACCEL_RUNTIME"] = self.runtime
        if self.scheduler != "slurm":
            e["ACCEL_SCHEDULER"] = self.scheduler
        if "min_free_gb" in self.limits:
            e["ACCEL_LOCAL_MIN_FREE_GB"] = format(self.limits["min_free_gb"], "f").rstrip("0").rstrip(".") or "0"
        if self.ntfy:
            e["ACCEL_NTFY"] = self.ntfy
            if self.ntfy_topic:
                e["ACCEL_NTFY_TOPIC"] = self.ntfy_topic
        return e

    def public(self):
        return {"id": self.id, "display_name": self.display_name, "kind": "remote", "limits": dict(self.limits)}

    def admin(self):
        """配置里的样子（指纹的来源）：可选字段只在配置里写了才出现，缺省值不进指纹——老配置的预检记录不会因为新增字段而作废。"""
        d = {"id": self.id, "display_name": self.display_name, "kind": "remote", "host": self.host, "ssh_user": self.ssh_user,
             "credential_ref": self.credential_ref, "partition": self.partition, "workdir": self.workdir, "limits": dict(self.limits)}
        for k in _TARGET_OPTIONAL:
            if k in self._given:
                d[k] = self._given[k]
        return d


class Backend:
    def __init__(self, kind, target=None, local=None):
        self.kind, self.target, self.local = kind, target, local

    @property
    def id(self):
        return self.target.id if self.target else LOCAL

    @property
    def is_remote(self):
        return self.kind == "remote"

    def public(self):
        if self.target:
            return self.target.public()
        return {"id": LOCAL, "display_name": "本地", "kind": "local", "limits": dict(self.local)}


class Config:
    def __init__(self, path, targets, local, default_backend, ambient_credentials=False):
        self.path, self.targets, self.local, self.default_backend = path, targets, local, default_backend
        self.ambient_credentials = ambient_credentials
        for t in targets:
            t.ambient_credentials = ambient_credentials

    def target(self, tid):
        for t in self.targets:
            if t.id == tid:
                return t
        raise BackendError("unknown-target", "执行后端 %r 不在管理员配置的目标里（可选：%s）。用户不能输入主机或路径，请联系管理员定义目标。"
                           % (tid, ", ".join([LOCAL] + [t.id for t in self.targets])))


def _check_limits(prefix, lim, required, errs):
    if not isinstance(lim, dict):
        errs.append("%s 必须是对象" % prefix)
        return
    for k in required:
        if k not in lim:
            errs.append("%s 缺 %s" % (prefix, k))
    for k, v in lim.items():
        if k == "cpus" or k == "max_concurrent":
            if not (isinstance(v, int) and not isinstance(v, bool) and v > 0):
                errs.append("%s.%s 要是正整数" % (prefix, k))
        elif k == "mem":
            if not (isinstance(v, str) and _MEM_RE.match(v)):
                errs.append("%s.mem 要是 <正整数>[K|M|G|T]（得到 %r）" % (prefix, v))
        elif k in ("max_time", "time"):
            if not (isinstance(v, str) and _TIME_RE.match(v) and re.search(r"[1-9]", v)):
                errs.append("%s.%s 要是有限时限（分钟 / HH:MM:SS / D-HH:MM:SS，非 0；得到 %r）" % (prefix, k, v))
        elif k == "min_free_gb":
            if not (isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0):
                errs.append("%s.min_free_gb 要是非负数" % prefix)
        elif k in DISK_KEYS and prefix == "local":
            if not (isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v > 0):
                errs.append("local.%s 要是正数（%s）" % (k, "秒" if k == "disk_poll_s" else "GB"))
        else:
            errs.append("%s 有未知字段 %s" % (prefix, k))


def _check_target(i, t, errs):
    where = "targets[%d]" % i
    if not isinstance(t, dict):
        errs.append("%s 必须是对象" % where)
        return
    where = "%s(%s)" % (where, t.get("id", "?"))
    for k in _TARGET_REQUIRED:
        if k not in t:
            errs.append("%s 缺 %s" % (where, k))
    for k in t:
        if k not in _TARGET_REQUIRED and k not in _TARGET_OPTIONAL:
            errs.append("%s 有未知字段 %s" % (where, k))
    rules = (("id", _ID_RE), ("host", _HOST_RE), ("ssh_user", _USER_RE), ("credential_ref", _NAME_RE), ("partition", _NAME_RE),
             ("image_digest", _DIGEST_RE), ("ntfy", _URL_RE), ("ntfy_topic", _TOPIC_RE))
    for k, rx in rules:
        if k in t and not (isinstance(t[k], str) and rx.match(t[k])):
            errs.append("%s.%s 格式不合法：%r" % (where, k, t[k]))
    if "ntfy_topic" in t and "ntfy" not in t:
        errs.append("%s.ntfy_topic 要和 ntfy（服务地址）一起配：主题没有内置缺省，只在配了 ntfy 的目标上推通知" % where)
    if t.get("id") == LOCAL:
        errs.append("%s.id 不能是保留名 local" % where)
    if "display_name" in t and not (isinstance(t["display_name"], str) and t["display_name"].strip()):
        errs.append("%s.display_name 不能为空" % where)
    w = t.get("workdir")
    if "workdir" in t and not (isinstance(w, str) and _PATH_RE.match(w) and ".." not in w.split("/") and w.rstrip("/")):
        errs.append("%s.workdir 要是不含 .. 的绝对路径（且不是根目录）：%r" % (where, w))
    if "port" in t and not (isinstance(t["port"], int) and not isinstance(t["port"], bool) and 0 < t["port"] < 65536):
        errs.append("%s.port 要是 1-65535 的整数" % where)
    if "scheduler" in t and t["scheduler"] not in SCHEDULERS:
        errs.append("%s.scheduler 要是 %s 之一：%r" % (where, " / ".join(SCHEDULERS), t["scheduler"]))
    if "runtime" in t and t["runtime"] not in RUNTIMES:
        errs.append("%s.runtime 要是 %s 之一（apptainer 本版不支持）：%r" % (where, " / ".join(RUNTIMES), t["runtime"]))
    for k in ("shared_fs", "local_login"):
        if k in t and not isinstance(t[k], bool):
            errs.append("%s.%s 要是布尔值" % (where, k))
    if "limits" in t:
        _check_limits(where + ".limits", t["limits"], _LIMIT_REQUIRED, errs)


def validate(doc):
    """返回错误列表（空 = 合法）。必填字段缺失、未知字段、格式不合法都算错：配置不全不能当作缺省。"""
    errs = []
    if not isinstance(doc, dict):
        return ["配置顶层必须是对象"]
    if doc.get("schema") != SCHEMA:
        errs.append("schema 必须是 %d（得到 %r）" % (SCHEMA, doc.get("schema")))
    for k in doc:
        if k not in ("schema", "note", "default_backend", "local", "targets", "ambient_credentials"):
            errs.append("顶层有未知字段 %s" % k)
    if "ambient_credentials" in doc and not isinstance(doc["ambient_credentials"], bool):
        errs.append("ambient_credentials 要是布尔值")
    targets = doc.get("targets", [])
    if not isinstance(targets, list):
        errs.append("targets 必须是数组")
        targets = []
    for i, t in enumerate(targets):
        _check_target(i, t, errs)
    ids = [t.get("id") for t in targets if isinstance(t, dict)]
    errs += ["目标 id 重复：%s" % d for d in sorted({x for x in ids if ids.count(x) > 1})]
    if "local" in doc:
        _check_limits("local", doc["local"], (), errs)
        L = doc["local"] if isinstance(doc["local"], dict) else {}
        num = lambda k: L.get(k) if isinstance(L.get(k), (int, float)) and not isinstance(L.get(k), bool) else None  # noqa: E731
        if num("job_disk_quota_gb") and num("local_disk_quota_gb") and num("job_disk_quota_gb") > num("local_disk_quota_gb"):
            errs.append("local.job_disk_quota_gb 不能大于 local_disk_quota_gb")
        if num("user_disk_quota_gb") and num("local_disk_quota_gb") and num("user_disk_quota_gb") < num("local_disk_quota_gb"):
            errs.append("local.user_disk_quota_gb 不能小于 local_disk_quota_gb（一个会话就放不下了）")
        if ("job_disk_quota_gb" in L or "user_disk_quota_gb" in L or "disk_poll_s" in L) and "local_disk_quota_gb" not in L:
            errs.append("local 设了 job / user 磁盘配额或 disk_poll_s 却没设 local_disk_quota_gb")
    d = doc.get("default_backend")
    if d is not None and d != LOCAL and d not in ids:
        errs.append("default_backend %r 不是 local 也不在 targets 里" % d)
    return errs


def _config_path():
    """配置文件路径；显式变量指向不存在的文件 = 错误（不悄悄换别处）。没有任何配置返回 None。"""
    for var in config_env_names():
        p = os.environ.get(var)
        if p:
            if not os.path.isfile(p):
                raise BackendError("no-config", "%s=%s 指向的配置文件不存在" % (var, p))
            return p
    for p in (SYSTEM_CONFIG, os.path.join(user_config_dir(), "execution-backends.json")):
        if os.path.isfile(p):
            return p
    return None


def user_config_dir():
    return os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "epda")


def _reject_in_workspace(path):
    import roots
    try:
        ws = roots.workspace()
    except roots.RootsError:
        ws = None
    real = os.path.realpath(path)
    if ws and (real == ws or real.startswith(ws + os.sep)):
        raise BackendError("config-in-workspace", "执行后端配置 %s 位于用户工作区内：配置属于控制面，不得放进工作区" % path)


def load_config(path=None):
    """读并校验配置；没有配置文件时返回只有 local 的空配置。"""
    path = path or _config_path()
    if path is None:
        return Config(None, [], dict(LOCAL_DEFAULTS), LOCAL)
    _reject_in_workspace(path)
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError) as e:
        raise BackendError("invalid-config", "读不了执行后端配置 %s：%s" % (path, e))
    errs = validate(doc)
    if errs:
        raise BackendError("invalid-config", "执行后端配置 %s 不合法：\n  - %s" % (path, "\n  - ".join(errs)))
    local = dict(LOCAL_DEFAULTS)
    local.update(doc.get("local", {}))
    return Config(path, [Target(t) for t in doc.get("targets", [])], local, doc.get("default_backend", LOCAL),
                  doc.get("ambient_credentials", False))


def selection_file():
    return os.environ.get(ENV_SELECTION_FILE) or os.path.join(user_config_dir(), "exec-backend-selection.json")


def read_selection():
    """选择文件里的目标 id；没有文件 = None；文件在但读不了 / 格式坏 = 错误（不当作没选）。"""
    p = selection_file()
    if not os.path.isfile(p):
        return None
    try:
        with open(p, encoding="utf-8") as f:
            v = json.load(f)["backend"]
        if not isinstance(v, str):
            raise ValueError("backend 不是字符串")
        return v
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise BackendError("bad-selection", "执行后端选择文件 %s 读不了（%s）；删除它或重新选择，不会当作本地" % (p, e))


def selected_id(explicit=None, cfg=None):
    if explicit:
        return explicit
    env = os.environ.get(ENV_SELECT)
    if env:
        return env
    sel = read_selection()
    if sel:
        return sel
    return (cfg or load_config()).default_backend


def resolve(explicit=None, cfg=None):
    """当前执行后端。远程目标缺失 / 未知 / 配置坏都抛 BackendError，调用方不得据此回落本地。"""
    cfg = cfg or load_config()
    bid = selected_id(explicit, cfg)
    if bid == LOCAL:
        return Backend("local", local=cfg.local)
    return Backend("remote", target=cfg.target(bid), local=cfg.local)


def require_remote(explicit=None, only=None):
    """只能远程跑的调用方用：必须解析到远程目标；选了 local 则报错（没有本地实现，不静默改跑别处）。
    only = {"subject", "reason", "issue"}：该调用方登记过的「仅远程」说明（环节见 flow-stages.json backends，通道见 server_scripts.json channels），
    给了就用说明性错误（谁仅远程、原因、跟踪号、出路），而不是只回一句没配置。"""
    def refuse(detail, plain):
        if only:
            return BackendError("not-remote", remote_only_message(only["subject"], only["reason"], only["issue"]) + "：" + detail)
        return BackendError("not-remote", plain)

    cfg = load_config()
    where = cfg.path or "没有找到 execution-backends.json"
    if not cfg.targets:
        if explicit or os.environ.get(ENV_SELECT) or read_selection():
            raise BackendError("no-config", "选了远程执行后端 %r，但没有配置任何远程目标（%s）。远程必须由管理员显式配置，不会回落本地。"
                               % (explicit or os.environ.get(ENV_SELECT) or read_selection(), where))
        raise refuse("没有配置远程执行后端（%s），需要管理员先定义远程目标并在设置里选择" % where,
                     "没有配置远程执行后端（%s）：这个环节 / 工具只有远程实现，需要管理员先定义远程目标并在设置里选择" % where)
    b = resolve(explicit, cfg)
    if not b.is_remote:
        names = ", ".join(t.id for t in cfg.targets)
        raise refuse("当前执行后端是本地，可选的远程目标：%s" % names,
                     "当前执行后端是本地，而这个环节 / 工具只有远程实现：请在设置里选择管理员定义的远程目标（可选：%s）" % names)
    return b.target


def checks_file():
    return os.environ.get(ENV_CHECKS) or os.path.join(user_config_dir(), "exec-backend-checks.json")


def fingerprint(target):
    """目标配置的指纹：预检之后配置被改（主机 / 工作目录 / 分区 / 限额 / 镜像 digest …）记录即作废。"""
    return hashlib.sha256(json.dumps(target.admin(), sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def read_checks():
    """预检记录 {目标 id: {ok, at, fingerprint, failed, skipped}}；没有文件 = 空；文件坏 = 错误（不当作都通过）。"""
    p = checks_file()
    if not os.path.isfile(p):
        return {}
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        if d.get("schema") != SCHEMA or not isinstance(d.get("targets"), dict):
            raise ValueError("结构不对")
        return d["targets"]
    except (OSError, ValueError, AttributeError) as e:
        raise BackendError("bad-checks", "预检记录 %s 读不了（%s）；重新跑 epda-remote check，不会当作都通过" % (p, e))


def record_check(target, ok, failed=(), skipped=()):
    """epda-remote check 写预检结果。"""
    recs = read_checks()
    recs[target.id] = {"ok": bool(ok), "at": int(time.time()), "fingerprint": fingerprint(target), "failed": list(failed), "skipped": list(skipped)}
    p = checks_file()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = "%s.%d" % (p, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"schema": SCHEMA, "targets": recs}, f, indent=1, sort_keys=True)
    os.replace(tmp, p)


def check_status(target, now=None):
    """{state, at, failed}：state = ok / failed / unchecked（没查过）/ stale（配置改过或过期）。只有 ok 可选。"""
    rec = read_checks().get(target.id)
    if rec is None:
        return {"state": "unchecked", "at": None, "failed": []}
    out = {"at": rec.get("at"), "failed": list(rec.get("failed", []))}
    if rec.get("fingerprint") != fingerprint(target) or (now or time.time()) - (rec.get("at") or 0) > CHECK_MAX_AGE_S:
        out["state"] = "stale"
    else:
        out["state"] = "ok" if rec.get("ok") else "failed"
    return out


def select(bid):
    """写选择文件。只接受 local 或管理员定义且预检通过的目标 id。"""
    cfg = load_config()
    if bid != LOCAL:
        st = check_status(cfg.target(bid))
        if st["state"] != "ok":
            why = {"unchecked": "还没有预检记录", "stale": "预检记录已过期或目标配置在预检之后改过",
                   "failed": "预检未通过（%s）" % ", ".join(st["failed"] or ["见 epda-remote check"])}[st["state"]]
            raise BackendError("not-checked", "执行后端 %r 不可选：%s。先运行 epda-remote check %s，通过后才能选择。" % (bid, why, bid))
    p = selection_file()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = "%s.%d" % (p, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"schema": SCHEMA, "backend": bid}, f)
    os.replace(tmp, p)
    return bid


def listing(cfg=None):
    """给用户看的视图：id / 显示名 / 类别 / 限额 / 预检状态 / 远程目标的 credential.state；没有主机、用户、凭据引用名、路径。
    credential.state 是 credentials.py check 同一判定的枚举结论（credentials.STATES），判不了给 unknown，不带报错文本。"""
    cfg = cfg or load_config()
    bs = [dict(Backend("local", local=cfg.local).public(), check="n/a", selectable=True)]
    for t in cfg.targets:
        st = check_status(t)
        bs.append(dict(t.public(), check=st["state"], selectable=st["state"] == "ok", credential={"state": credentials.state(t.credential_ref)}))
    return {"schema": SCHEMA, "selected": selected_id(cfg=cfg), "backends": bs}


def _sh_exports(env):
    return "".join("export %s=%s\n" % (k, shlex.quote(str(v))) for k, v in env.items())


def local_env(cfg=None):
    """local 后端配额 -> photonics-tools.sh / heavy_gate 读的环境变量。"""
    L = (cfg or load_config()).local
    env = {"ACCEL_LOCAL_CPUS": L["cpus"], "ACCEL_LOCAL_MEMORY": L["mem"], "ACCEL_LOCAL_TIME": L["time"],
           "ACCEL_LOCAL_MAX_CONCURRENT": L["max_concurrent"], "ACCEL_LOCAL_MIN_FREE_GB": L["min_free_gb"]}
    env.update({DISK_ENV[k]: L[k] for k in DISK_KEYS if k in L})
    return env


def local_disk_quota(cfg=None, environ=None):
    """local 后端的磁盘配额 -> {"session_gb", "job_gb", "user_gb", "poll_s"}（后三者可为 None）。
    来源：环境变量 ACCEL_LOCAL_DISK_QUOTA_GB 等（调用方导出了就只用它们，同 ACCEL_LOCAL_*），否则 local 段。
    没有 local_disk_quota_gb = 抛 BackendError("no-disk-quota")：本地后端拒绝起跑，不当作无限（§6.4 规则 1）。"""
    env = os.environ if environ is None else environ
    L = {k: env[DISK_ENV[k]] for k in DISK_KEYS if env.get(DISK_ENV[k])}
    if not L:
        L = {k: v for k, v in (cfg or load_config()).local.items() if k in DISK_KEYS}
    try:
        v = {k: float(L[k]) for k in DISK_KEYS if k in L}
    except (TypeError, ValueError):
        raise BackendError("bad-disk-quota", "磁盘配额要是数字（GB / 秒）：%s" % {k: L[k] for k in L})
    if "local_disk_quota_gb" not in v:
        raise BackendError("no-disk-quota", "本地执行后端没配磁盘配额（local.local_disk_quota_gb / ACCEL_LOCAL_DISK_QUOTA_GB），拒绝起跑（不取「无限」）；"
                                            "请管理员在执行后端配置的 local 段设置，见 docs/deployment/container-images.md §6.4")
    bad = [k for k, x in v.items() if not (x > 0 and x != float("inf"))]
    if bad:
        raise BackendError("bad-disk-quota", "磁盘配额要是有限正数：%s" % ", ".join(bad))
    s = v["local_disk_quota_gb"]
    if v.get("job_disk_quota_gb", s) > s:
        raise BackendError("bad-disk-quota", "job_disk_quota_gb 不能大于 local_disk_quota_gb")
    if v.get("user_disk_quota_gb", s) < s:
        raise BackendError("bad-disk-quota", "user_disk_quota_gb 不能小于 local_disk_quota_gb（一个会话就放不下了）")
    return dict(session_gb=v["local_disk_quota_gb"], job_gb=v.get("job_disk_quota_gb"), user_gb=v.get("user_disk_quota_gb"), poll_s=v.get("disk_poll_s"))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list"); p.add_argument("--json", action="store_true")
    sub.add_parser("show").add_argument("id")
    sub.add_parser("validate").add_argument("--config")
    sub.add_parser("select").add_argument("id")
    p = sub.add_parser("resolve"); p.add_argument("--backend"); p.add_argument("--remote", action="store_true")
    sub.add_parser("env").add_argument("--backend")
    sub.add_parser("local-env")
    sub.add_parser("check-status").add_argument("id")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "list":
            out = listing()
            if a.json:
                print(json.dumps(out, ensure_ascii=False))
            else:
                for b in out["backends"]:
                    print("%s %-16s %s  %s  [预检:%s]%s" % ("*" if b["id"] == out["selected"] else " ", b["id"], b["display_name"], json.dumps(b["limits"]), b["check"],
                                                         "  [凭据:%s]" % b["credential"]["state"] if "credential" in b else ""))
        elif a.cmd == "show":
            cfg = load_config()
            print(json.dumps(Backend("local", local=cfg.local).public() if a.id == LOCAL else cfg.target(a.id).admin(), ensure_ascii=False, indent=1))
        elif a.cmd == "validate":
            if a.config:
                with open(a.config, encoding="utf-8") as f:
                    errs = validate(json.load(f))
                if errs:
                    raise BackendError("invalid-config", "\n  - ".join(errs))
            else:
                load_config()
            print("ok")
        elif a.cmd == "select":
            print(json.dumps({"ok": True, "selected": select(a.id)}))
        elif a.cmd == "resolve":
            b = Backend("remote", target=require_remote(a.backend)) if a.remote else resolve(a.backend)
            print(json.dumps(b.public(), ensure_ascii=False))
        elif a.cmd == "env":
            t = require_remote(a.backend)
            e = dict(t.server_env(), ACCEL_SERVER=t.ssh_dest, ACCEL_SSH_OPTS=" ".join(t.ssh_opts()))
            e.pop("ACCEL_LOCAL_MIN_FREE_GB", None)      # 只给服务端；导进客户端 shell 会被本机的 photonics-tools.sh 当成本地配额
            sys.stdout.write(_sh_exports(e))
        elif a.cmd == "local-env":
            sys.stdout.write(_sh_exports(local_env()))
        elif a.cmd == "check-status":
            st = check_status(load_config().target(a.id))
            print(json.dumps(st))
            return 0 if st["state"] == "ok" else 1
    except BackendError as e:
        print(json.dumps({"ok": False, "code": e.code, "error": str(e)}, ensure_ascii=False), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
