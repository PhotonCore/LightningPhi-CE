#!/usr/bin/env bash
#
# 通用作业脚本（设计 docs/deployment/container-images.md 第 6.2 节）：在目标上用「钉 digest 的镜像」跑一条命令，一个 sbatch。
# 产品自带，用户不需要自己写 sbatch 脚本；本脚本不含任何环境值，目标信息只认客户端经 ssh 传入的 ACCEL_ROOT / ACCEL_PARTITION / ACCEL_MAX_TIME（见 accel-slurm-lib.sh）。
#
#   用法: epda-job-run.sh <JOB> [TOPIC]
#
# 输入: $ACCEL_ROOT/accel/in/<JOB>/cmd.json   {image, argv, entrypoint?, env?, cpus, mem, time}
#         image       必须是 <名字>@sha256:<64 位十六进制>（只认 digest，不认 tag）
#         argv        容器里的命令参数（不经 shell 重新解析）；entrypoint 可选：[程序, 前置参数…]，覆盖镜像入口
#         env         只允许 hardening_profile.json 的 env_allowlist 与 ACCEL_[A-Z0-9_]+
#         pdks        可选：[{id, tree_digest}]，把目标上 $ACCEL_ROOT/pdks/<id> 只读挂到容器 /pdk/<id>。服务端不信任客户端：目录必须真实存在（非软链接）、
#                     用 pdk_policy.scan_tree 重算的摘要必须等于 tree_digest、不含 setuid / 特殊文件；任何一项不符 = 编排失败（非 0），不启动容器
#         cpus / mem / time   Slurm 申请量，同时限容器（--cpus / --memory）；time 必须有限且不超过目标的 ACCEL_MAX_TIME（超了报错，不静默截断）
#       $ACCEL_ROOT/accel/in/<JOB>/in/      可选：输入目录，只读挂到容器 /work/in
# 结果: $ACCEL_ROOT/results/<JOB>/{out/, logs/, stdout.log, stderr.log, task.rc, task.time, task.stage, job.json}；out/ 是容器里可写的 /work/out（也是工作目录）。
#   没有 task.rc = 被 Slurm 时限 / 外力杀掉（job.json rc=124、timed_out=true）；启动容器前失败（镜像拉取 125、加固参数 126）会写 task.rc 与 task.stage（pull / hardening），
#   job.json 记 rc=125 / 126、timed_out=false、prestart_failed=<阶段>，不再被当成时限。
# 容器加固与 photonics-tools.sh exec 同一份 hardening_profile.json（hardening.py job-args）：cap-drop ALL、no-new-privileges、只读根、无网络、
#   私有 ipc、非 root（作业用户的 uid:gid）、--cpus / --memory / --pids-limit。容器名 epda-job-<Slurm 作业号>：作业脚本 TERM / EXIT 时 docker rm -f，
#   wait_jobs 之后服务端再按名字兜底清一遍。镜像在节点上没有就按 digest 拉一次（内容寻址，tag 漂移不影响）。
# 运行时与形态：ACCEL_RUNTIME=docker（缺省）/ podman；ACCEL_SCHEDULER=slurm（缺省，sbatch）/ ssh（无调度器：本脚本直接起容器并阻塞到结束，
#   时限由 timeout 执行，取消 = 客户端会话断开后删容器；结果与 job.json 的约定与 slurm 形态一致，slurm_job 记为 ssh-<pid>）。
# 退出码：0 = 作业跑完且 job.json 已写（命令成败看 job.json 的 rc）；非 0 = 编排本身失败（缺文件 / cmd.json 不合法 / sbatch 失败）。
set -uo pipefail
JOB="${1:?用法: epda-job-run.sh <JOB> [TOPIC]}"; TOPIC="${2:-}"
: "${ACCEL_ROOT:?ACCEL_ROOT 未设置：服务端脚本只认客户端经 ssh 传入的执行后端配置}"
. "$ACCEL_ROOT/bin/accel-slurm-lib.sh"
[[ "$JOB" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "作业名 $JOB 含非法字符"
IN="$IN_ROOT/$JOB"; OUT="$OUT_ROOT/$JOB"; BIN="$ACCEL_ROOT/bin"
for f in "$IN/cmd.json" "$BIN/hardening.py" "$BIN/hardening_profile.json"; do
  [ -f "$f" ] || die "缺少 $f（先 epda-remote deploy）"
done
mkdir -p "$OUT/logs" "$OUT/out"
[ -d "$IN/in" ] || mkdir -p "$IN/in"

# cmd.json -> 作业脚本（引号处理全在 python 里，argv 不经 shell 重新解析）
python3 - "$IN/cmd.json" "$OUT" "$IN/in" "$BIN" "$ACCEL_ROOT/pdks" "$RT" <<'PY' || die "cmd.json 不合法"
import json, os, re, shlex, sys
cj, out, indir, binp, pdkroot, rt = sys.argv[1:7]
c = json.load(open(cj))
prof = json.load(open(os.path.join(binp, "hardening_profile.json")))
q = shlex.quote
def bad(m):
    print("[accel] cmd.json: " + m, file=sys.stderr); sys.exit(1)
if not (isinstance(c.get("image"), str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}", c["image"])):
    bad("image 必须是 <名字>@sha256:<digest>（得到 %r）" % (c.get("image"),))
if not (isinstance(c.get("argv"), list) and all(isinstance(a, str) for a in c["argv"])):
    bad("argv 必须是字符串数组")
ep = c.get("entrypoint") or []
if not (isinstance(ep, list) and all(isinstance(a, str) for a in ep)):
    bad("entrypoint 必须是字符串数组")
if not c["argv"] and not ep:
    bad("argv 与 entrypoint 不能都为空")
if not (re.fullmatch(r"[0-9]+", str(c.get("cpus"))) and int(c["cpus"]) > 0 and re.fullmatch(r"[1-9][0-9]*[KMGT]", str(c.get("mem")))):
    bad("cpus 要是正整数、mem 要是 <正整数>[K|M|G|T]")
if not re.fullmatch(r"([0-9]+-)?[0-9]+(:[0-9]+){0,2}", str(c.get("time"))):
    bad("time 要是有限时限")
allow = set(prof["env_allowlist"])
for k, v in c.get("env", {}).items():
    if not (isinstance(v, str) and (k in allow or re.fullmatch(r"ACCEL_[A-Z0-9_]+", k))):
        bad("env %s 不在允许名单里（hardening_profile.json 的 env_allowlist 或 ACCEL_*）" % k)
envs = "".join(" -e %s" % q("%s=%s" % kv) for kv in sorted(c.get("env", {}).items()))
cp = prof["container_paths"]
pdks = c.get("pdks") or []
if not (isinstance(pdks, list) and len(pdks) <= 8):
    bad("pdks 必须是不超过 8 项的列表")
pdkmounts, seen = "", set()
if pdks:
    sys.path.insert(0, binp)
    try:
        import pdk_policy as PP
    except ImportError:
        bad("服务端没有 pdk_policy.py（先 epda-remote deploy / accel-tools-deploy）")
    for it in pdks:
        if not (isinstance(it, dict) and set(it) == {"id", "tree_digest"} and isinstance(it["id"], str) and PP.ID_RE.match(it["id"])
                and isinstance(it["tree_digest"], str) and PP.DIGEST_RE.match(it["tree_digest"])):
            bad("pdks 每项要是 {id, tree_digest}")
        if it["id"] in seen:
            bad("pdks 里有重复的 id %s" % it["id"])
        seen.add(it["id"])
        d = os.path.join(pdkroot, it["id"])
        if os.path.islink(d) or not os.path.isdir(d):
            bad("目标上没有 PDK %s（%s 不是真实目录；先把清单里 public 的 PDK 同步上去）" % (it["id"], d))
        real = os.path.realpath(d)
        if os.path.dirname(real) != os.path.realpath(pdkroot) or "," in real or ":" in real:
            bad("PDK %s 的路径不合规" % it["id"])
        dig, _n, issues = PP.scan_tree(real)
        if issues:
            bad("PDK %s 含不允许的文件：%s" % (it["id"], "；".join(issues[:5])))
        if dig != it["tree_digest"]:
            bad("PDK %s 在目标上的 tree_digest 与请求不符（请求 %s…，实际 %s…）：目标上的内容与清单不一致，拒绝挂载" % (it["id"], it["tree_digest"][:12], dig[:12]))
        pdkmounts += " -v %s:%s/%s:ro" % (q(real), PP.CONTAINER_ROOT, it["id"])
entry = (" --entrypoint %s" % q(ep[0])) if ep else ""
args = " ".join(q(a) for a in (ep[1:] + c["argv"]))
script = """#!/usr/bin/env bash
NAME=epda-job-$SLURM_JOB_ID
trap '%(rt)s rm -f "$NAME" >/dev/null 2>&1' EXIT
trap 'exit 143' TERM INT
prefail() { echo "$1" > %(out)s/task.rc; echo "$2" > %(out)s/task.stage; exit "$1"; }
%(rt)s image inspect %(image)s >/dev/null 2>&1 || %(rt)s pull -q %(image)s >/dev/null || { echo "[epda-job] 节点上没有镜像且拉取失败：%(image)s" >&2; prefail 125 pull; }
HARDOUT=$(python3 %(hard)s job-args "$(id -u):$(id -g)" %(cpus)s %(mem)s) && [ -n "$HARDOUT" ] || { echo "[epda-job] 加固参数生成失败（hardening.py job-args），不启动容器" >&2; prefail 126 hardening; }
mapfile -t HARD <<< "$HARDOUT"
t0=$(date +%%s.%%N)
%(rt)s run --rm --name "$NAME" "${HARD[@]}" -v %(indir)s:%(cin)s:ro -v %(out)s/out:%(cout)s%(pdkmounts)s -w %(cout)s%(envs)s%(entry)s %(image)s %(args)s &
wait $!
rc=$?
echo $rc > %(out)s/task.rc
awk -v a="$t0" -v b="$(date +%%s.%%N)" 'BEGIN{printf "%%.3f\\n", b-a}' > %(out)s/task.time
exit $rc
""" % {"rt": rt, "image": q(c["image"]), "hard": q(os.path.join(binp, "hardening.py")), "cpus": c["cpus"], "mem": c["mem"], "indir": q(indir), "cin": cp["inputs"],
       "out": q(out), "cout": cp["outputs"], "pdkmounts": pdkmounts, "envs": envs, "entry": entry, "args": args}
open(os.path.join(out, "run.sh"), "w").write(script)
os.chmod(os.path.join(out, "run.sh"), 0o755)
open(os.path.join(out, "sbatch.env"), "w").write("IMAGE=%s\nCPUS=%s\nMEM=%s\nTIME=%s\n" % (q(c["image"]), c["cpus"], c["mem"], c["time"]))
PY
. "$OUT/sbatch.env"

# 提交时限：必须有限且不超过目标上限（slurm_time 对显式的 ACCEL_SLURM_TIME 超限直接报错）
TLIM="$(ACCEL_SLURM_TIME="$TIME" slurm_time)" || exit 1
guard_session
KIND="${ACCEL_SCHEDULER:-slurm}"
case "$KIND" in slurm|ssh) ;; *) die "ACCEL_SCHEDULER=$KIND 不支持（slurm / ssh）" ;; esac
if [ "$KIND" = ssh ]; then
  # 无调度器：直接起容器。timeout 到点发 TERM（run.sh 的 trap 删容器），10 s 后 KILL；没有 task.rc 即按时限处理（rc=124）。
  TSEC="$(time_to_seconds "$TLIM")" || exit 1
  jid="ssh-$$"
  echo "  直接起容器 -> $jid（${CPUS}c/$MEM，时限 ${TSEC}s，无调度器）"
  ntfy "$TOPIC" "job 开始" "job=$JOB ssh=$jid ${CPUS}c/$MEM"
  SLURM_JOB_ID="$jid" timeout -s TERM -k 10 "$TSEC" "$OUT/run.sh" >"$OUT/stdout.log" 2>"$OUT/stderr.log" &
  RUNPID=$!
  trap 'kill -TERM "$RUNPID" 2>/dev/null; wait "$RUNPID" 2>/dev/null; reap_containers epda-job "$jid"; exit 143' HUP TERM INT
  gone=0
  while kill -0 "$RUNPID" 2>/dev/null; do
    if session_gone; then gone=1; kill -TERM "$RUNPID" 2>/dev/null; break; fi
    sleep 1
  done
  wait "$RUNPID" 2>/dev/null
  if [ "$gone" = 1 ]; then
    echo "[accel] 客户端 ssh 会话已断：已结束作业容器 $jid" >>"$OUT/logs/cancel.log"
    reap_containers epda-job "$jid"
    rm -rf -- "$IN"
    exit 143
  fi
  reap_containers epda-job "$jid"
else
jid=$(sbatch --parsable --job-name="epda-job-${JOB%%-*}" --partition="$ACCEL_PARTITION" --time="$TLIM" --cpus-per-task="$CPUS" --mem="$MEM" \
      --output="$OUT/stdout.log" --error="$OUT/stderr.log" "$OUT/run.sh") || die "sbatch 失败"
track_job "$jid"
echo "  提交 job -> $jid（${CPUS}c/$MEM，--time $TLIM）"
ntfy "$TOPIC" "job 开始" "job=$JOB slurm=$jid ${CPUS}c/$MEM"
if ! wait_jobs_or_cancel "$OUT/logs/cancel.log" "$jid"; then
  reap_containers epda-job "$jid"
  rm -rf -- "$IN"      # 没有客户端会来取结果：上传的输入不留；$OUT 留着（日志 + cancel.log）供查
  exit 143
fi
reap_containers epda-job "$jid"
fi

python3 - "$OUT" "$JOB" "$jid" "$IMAGE" "$CPUS" "$MEM" "$TLIM" "$RT" <<'PY'
import json, os, platform, subprocess, sys
out, job, jid, image, cpus, mem, tlim, rt = sys.argv[1:9]
def rd(f):
    p = os.path.join(out, f)
    return open(p).read().strip() if os.path.isfile(p) else None
rc, tm, stage = rd("task.rc"), rd("task.time"), rd("task.stage")
iid = subprocess.run([rt, "image", "inspect", "--format", "{{.Id}}", image], capture_output=True, text=True).stdout.strip()
doc = {"tool": "job", "job": job, "slurm_job": jid, "image": image, "image_id": iid, "arch": platform.machine(),
       "node": platform.node(), "cpus": int(cpus), "mem": mem, "time_limit": tlim,
       "rc": int(rc) if rc is not None else 124, "timed_out": rc is None, "seconds": float(tm) if tm else None}
if stage:
    doc["prestart_failed"] = stage
json.dump(doc, open(os.path.join(out, "job.json"), "w"), indent=1, ensure_ascii=False)
PY
RCJ=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['rc'])" "$OUT/job.json")
if [ "$RCJ" = 0 ]; then ntfy "$TOPIC" "job 完成 ✅ $JOB" "rc=0" white_check_mark
else ntfy "$TOPIC" "job 失败 ❌ $JOB" "rc=$RCJ，见 $OUT/stderr.log" "x,rotating_light" high; fi
echo "DONE $OUT rc=$RCJ"
exit 0
