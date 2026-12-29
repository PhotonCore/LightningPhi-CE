#!/usr/bin/env python3
"""通用远程作业客户端：把「钉 digest 的镜像 + 命令」经 epda-job-run.sh 送目标远程集群跑一次，结果取回本机。

产品功能，不绑定任何环节：用户 / 平台给镜像 digest、argv、资源，服务端脚本（epda-job-run.sh）负责 sbatch、容器加固与回收。
目标是管理员定义的 id（execution-backends.json），资源与时限不得超过该目标的 limits；fail-closed——目标不可达 / 配置不全抛 RemoteError，
不回落本机。run_job 的返回值里 rc 是命令自己的返回码；远程集群时限杀掉 timed_out=True（rc 124）；容器启动前失败（镜像拉取 / 加固参数）prestart_failed 非空、rc 125 / 126、timed_out=False。
"""
import json
import os
import re
import shlex
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import accel_slurm as S  # noqa: E402

SCRIPT = "epda-job-run.sh"
_IMAGE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$")
_TIME_RE = re.compile(r"^([0-9]+-)?[0-9]+(:[0-9]+){0,2}$")
_MEM_RE = re.compile(r"^([1-9][0-9]*)([KMGT])$")
_MEM_UNIT = {"K": 1024, "M": 1024 ** 2, "G": 1024 ** 3, "T": 1024 ** 4}


def mem_bytes(s):
    m = _MEM_RE.match(str(s))
    if not m:
        raise S.ConfigError("内存 %r 要是 <正整数>[K|M|G|T]" % (s,))
    return int(m.group(1)) * _MEM_UNIT[m.group(2)]


def time_seconds(t):
    """远程集群时限（分钟 / 分:秒 / 时:分:秒 / 天-时 / 天-时:分 / 天-时:分:秒）→ 秒；与 accel-slurm-lib.sh 的 time_to_seconds 同一口径。"""
    t = str(t)
    if not _TIME_RE.match(t):
        raise S.ConfigError("时限 %r 不是有限时限（分钟 / HH:MM:SS / D-HH:MM:SS）" % t)
    if "-" in t:
        d, rest = t.split("-", 1)
        p = [int(x) for x in rest.split(":")]
        h, m, s = (p + [0, 0, 0])[:3]
        return int(d) * 86400 + h * 3600 + m * 60 + s
    p = [int(x) for x in t.split(":")]
    if len(p) == 3:
        return p[0] * 3600 + p[1] * 60 + p[2]
    if len(p) == 2:
        return p[0] * 60 + p[1]
    return p[0] * 60


def check_request(tgt, image, cpus, mem, time_limit):
    """申请量必须落在目标 limits 之内；不静默截断，超了就报错。"""
    if not _IMAGE_RE.match(image or ""):
        raise S.ConfigError("镜像必须是 <名字>@sha256:<digest>（只认 digest，不认 tag；得到 %r）" % (image,))
    L = tgt.limits
    if not (isinstance(cpus, int) and cpus > 0) or cpus > L["cpus"]:
        raise S.ConfigError("cpus=%r 超出目标 %s 的上限 %s（或不是正整数）" % (cpus, tgt.id, L["cpus"]))
    if mem_bytes(mem) > mem_bytes(L["mem"]):
        raise S.ConfigError("mem=%s 超出目标 %s 的上限 %s" % (mem, tgt.id, L["mem"]))
    ts = time_seconds(time_limit)
    if ts <= 0 or ts > time_seconds(L["max_time"]):
        raise S.ConfigError("time=%s 超出目标 %s 的上限 %s（或为 0）" % (time_limit, tgt.id, L["max_time"]))


_PDK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_DIGEST_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_PDKS = 8


def check_pdks(pdks):
    """pdks = [{id, tree_digest}]：形状合法才送出。是否 public / 摘要与清单一致由调用方先经 pdk_policy.mount_set 判；服务端按目标上 <workdir>/pdks/<id> 的实际内容重算摘要再核一次。"""
    if not isinstance(pdks, (list, tuple)) or len(pdks) > MAX_PDKS:
        raise S.ConfigError("pdks 要是不超过 %d 项的列表" % MAX_PDKS)
    out = []
    for p in pdks:
        if not (isinstance(p, dict) and set(p) == {"id", "tree_digest"} and isinstance(p["id"], str) and _PDK_ID_RE.match(p["id"])
                and isinstance(p["tree_digest"], str) and _DIGEST_RE.match(p["tree_digest"])):
            raise S.ConfigError("pdks 的每一项要是 {id, tree_digest}（id 合规、digest 是 64 位十六进制）")
        out.append({"id": p["id"], "tree_digest": p["tree_digest"]})
    if len({p["id"] for p in out}) != len(out):
        raise S.ConfigError("pdks 里有重复的 id")
    return out


def run_job(image, argv, *, backend=None, entrypoint=(), env=None, cpus, mem, time_limit, in_dir=None, out_dir=None, keep=False, name="job", wait=None, pdks=(), provenance=False):
    """送一个作业并等它结束。pdks：只读挂到容器 /pdk/<id> 的 PDK（目标 <workdir>/pdks/<id>，服务端核摘要，缺 / 不符则作业不启动）。返回 {job, rc, timed_out, prestart_failed, out_dir, stdout, stderr, job_json}；prestart_failed 为 None 或 "pull" / "hardening"（容器启动前失败，rc 为 125 / 126，不是时限）。
    provenance=True 且给了 out_dir 时，本机在 out_dir 写 provenance.json（目标 id、作业号、镜像、申请量与时限、返回码；不改动 job.json 与产物，缺省不写）。
    不可达 / 服务端编排失败抛 S.RemoteError；配置不全 / 申请量超限抛 S.ConfigError（RemoteError 子类，调用方分别映射成 99 与 2），命令本身失败不抛，看 rc。"""
    tgt = S.target(backend)
    dest = tgt.ssh_dest
    check_request(tgt, image, cpus, mem, time_limit)
    pdks = check_pdks(pdks)
    S.require_remote(dest, wait=wait)
    job = S.new_job(name)
    own_out = out_dir is None
    out_dir = out_dir or tempfile.mkdtemp(prefix="epda-job-")
    stage = tempfile.mkdtemp(prefix="epda-job-stage-")
    done = False
    try:
        with open(os.path.join(stage, "cmd.json"), "w", encoding="utf-8") as f:
            cmd = {"image": image, "argv": list(argv), "entrypoint": list(entrypoint), "env": dict(env or {}), "cpus": cpus, "mem": mem, "time": time_limit}
            if pdks:
                cmd["pdks"] = pdks
            json.dump(cmd, f)
        if in_dir:
            shutil.copytree(in_dir, os.path.join(stage, "in"), symlinks=False)
        S.push_job(dest, stage, job)
        S.trigger(dest, SCRIPT, [job], "job")
        S.download(dest, job, out_dir)
        done = True
    finally:
        shutil.rmtree(stage, ignore_errors=True)
        if not done and own_out:        # 没跑成（不可达 / 编排失败）：自己建的结果目录不留
            shutil.rmtree(out_dir, ignore_errors=True)
        if not keep:
            S.ssh(dest, "rm -rf %s %s" % (shlex.quote("%s/%s" % (tgt.in_root, job)), shlex.quote("%s/%s" % (tgt.out_root, job))), check=False, capture=True)
    jp = os.path.join(out_dir, "job.json")
    if not os.path.isfile(jp):
        raise S.ConfigError("服务端没有写 job.json；结果留在 %s" % out_dir)
    jj = json.load(open(jp))

    def rd(n):
        p = os.path.join(out_dir, n)
        return open(p, errors="replace").read() if os.path.isfile(p) else ""
    if provenance and not own_out:
        S.write_provenance(out_dir, "job", job, dest, {"image": image, "cpus": cpus, "mem": mem, "time": time_limit, "argv": list(argv)},
                           extra={"target": tgt.id, "scheduler": tgt.scheduler, "runtime": tgt.runtime, "slurm_job": jj.get("slurm_job"), "rc": jj["rc"], "timed_out": bool(jj.get("timed_out"))})
    res = {"job": job, "rc": jj["rc"], "timed_out": bool(jj.get("timed_out")), "out_dir": out_dir,
           "prestart_failed": jj.get("prestart_failed"), "stdout": rd("stdout.log"), "stderr": rd("stderr.log"), "job_json": jj}
    if own_out:
        shutil.rmtree(out_dir, ignore_errors=True)
        res["out_dir"] = None
    return res
