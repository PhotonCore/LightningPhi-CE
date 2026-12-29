#!/usr/bin/env bash
#
# 服务端公共件：被 accel-{ngspice,meep,heater3d}-run.sh 与 accel-ngspice-task.sh source。
# 与 scripts/Netlist/slurm/accel-synth-run.sh 同一套约定：作业输入 $ACCEL_ROOT/accel/in/<JOB>，
# 结果 $ACCEL_ROOT/results/<JOB>，squeue 查不到即终态，完成 / 失败推 ntfy（配了 ACCEL_NTFY 才推）。部署见 accel-tools-deploy。
#
# 执行后端配置：服务端脚本没有任何缺省值（主机 / 路径 / 分区 / 时限），只认客户端经 ssh 传入的环境：
#   ACCEL_ROOT       目标的工作目录（管理员在 execution-backends.json 里定义的 workdir）
#   ACCEL_PARTITION  sbatch --partition
#   ACCEL_MAX_TIME   sbatch --time 的上限
#   ACCEL_NTFY       可选：ntfy 服务地址；没设则不推通知
#   ACCEL_NTFY_TOPIC 可选：ntfy 主题（目标的 ntfy_topic）；没有内置缺省，没设且调用没给 topic 就不推
#   ACCEL_LOCAL_MIN_FREE_GB 可选：目标 limits.min_free_gb（photonics-tools.sh 起容器前的磁盘门限）；没设 = 不检查
#   ACCEL_BACKEND_ID 目标 id（门限不足的报错带它）
#   ACCEL_RUNTIME    节点上的容器运行时：docker（缺省）或 podman
#   ACCEL_SCHEDULER 目标的调度方式：slurm（缺省，sbatch）或 ssh（无调度器，直接起容器、阻塞执行）
# ACCEL_SERVER_SIDE=1（本文件导出）：告诉 photonics-tools.sh 这是服务端——不取本机的 exec_backend.py local-env 配额（本地后端缺省不约束远程服务端）。
: "${ACCEL_ROOT:?ACCEL_ROOT 未设置：服务端脚本只认客户端经 ssh 传入的执行后端配置}"
: "${ACCEL_PARTITION:?ACCEL_PARTITION 未设置：服务端脚本只认客户端经 ssh 传入的执行后端配置}"
: "${ACCEL_MAX_TIME:?ACCEL_MAX_TIME 未设置：服务端脚本只认客户端经 ssh 传入的执行后端配置}"
export ACCEL_SERVER_SIDE=1
RT="${ACCEL_RUNTIME:-docker}"
case "$RT" in docker|podman) ;; *) echo "[accel] ACCEL_RUNTIME=$RT 不支持（docker / podman）" >&2; exit 1 ;; esac

NTFY="${ACCEL_NTFY:-}"
IN_ROOT="$ACCEL_ROOT/accel/in"
OUT_ROOT="$ACCEL_ROOT/results"

# ntfy <topic> <标题> <正文> [tags] [priority]；通知失败不影响作业；没配 ACCEL_NTFY 时什么也不做。
# topic 为空就取 ACCEL_NTFY_TOPIC（执行后端的 ntfy_topic）；两者都没有也不推——主题没有内置缺省。
ntfy() {
  [ -n "$NTFY" ] || return 0
  local topic="${1:-${ACCEL_NTFY_TOPIC:-}}" title="$2" body="$3" tags="${4:-}" prio="${5:-default}"
  [ -n "$topic" ] || return 0
  curl -s -m 10 -H "Title: $title" -H "Tags: $tags" -H "Priority: $prio" -d "$body" \
       "$NTFY/$topic" >/dev/null 2>&1 || true
}

# wait_jobs <jobid>...：squeue 查不到即为终态（完成 / 失败 / 被取消都算）；数组作业的 id 覆盖全部子任务。
wait_jobs() {
  local ids; ids="$(IFS=,; echo "$*")"
  while squeue -h -j "$ids" 2>/dev/null | grep -q .; do sleep 5; done
}

# 客户端会话：服务端脚本由客户端 `ssh host script` 触发；客户端被杀 / 超时 / 断网时 sshd 会话进程退出，
# 但没有 pty 的远程命令不会收到 SIGHUP，继续跑——已 sbatch 的作业就成了孤儿。这里记下最近的 sshd 祖先，等作业时轮询它是否还在。
# 不是经 ssh 触发的（本机手跑 / cron）找不到 sshd 祖先，_ACCEL_SESSION_PID 为空，session_gone 恒为假，行为与 wait_jobs 相同。
_accel_find_session() {
  local p=$$ c
  while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null; do
    p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"
    [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null || return 0
    c="$(ps -o comm= -p "$p" 2>/dev/null)"
    case "$c" in sshd*) echo "$p"; return 0 ;; esac
  done
}
_ACCEL_SESSION_PID="$(_accel_find_session)"

# session_gone：触发本脚本的 ssh 会话已结束（该进程不在了，或 pid 被别的进程复用）。
session_gone() {
  [ -n "$_ACCEL_SESSION_PID" ] || return 1
  case "$(ps -o comm= -p "$_ACCEL_SESSION_PID" 2>/dev/null)" in sshd*) return 1 ;; esac
  return 0
}

# wait_jobs_or_cancel <日志文件> <jobid>...：同 wait_jobs，但客户端会话消失时 scancel 这些作业、等它们进终态、返回 1（正常结束返回 0）。
# 此时客户端的管道已断，之后的输出只写 <日志文件>，不再碰 stdout / stderr（否则 SIGPIPE 把本脚本杀在 scancel 之前）。
wait_jobs_or_cancel() {
  local log="$1" ids; shift; ids="$(IFS=,; echo "$*")"
  while squeue -h -j "$ids" 2>/dev/null | grep -q .; do
    if session_gone; then
      exec >>"$log" 2>&1
      echo "[accel] 客户端 ssh 会话已断（超时 / 被杀 / 断网）：scancel $ids"
      scancel "$@"
      while squeue -h -j "$ids" 2>/dev/null | grep -q .; do sleep 2; done
      _accel_untrack "$@"     # 已取消：EXIT 兜底不必再来一遍
      return 1
    fi
    sleep 5
  done
  _accel_untrack "$@"         # 正常等完：脚本之后因测试失败退出 1 时，EXIT 兜底不去碰已结束的作业
}

# guard_session / track_job：提交类服务端脚本的统一取消约定，所有通道共用这一份。
#   guard_session  第一次 sbatch 之前调用：会话已断就不提交（die）；此后忽略 SIGPIPE（向已断的管道 echo 不能把脚本杀在 scancel 之前），
#                  HUP / TERM / INT 转成 exit 143，EXIT 时若退出码非 0 就 scancel 所有 track_job 登记过的作业
#                  （收到信号、或提交到一半 sbatch 失败 die，已提交的作业都不留成孤儿；作业已结束时 scancel 无副作用）。
#   track_job <jobid>...  每次 sbatch 成功后立即登记。
#   等作业用 wait_jobs_or_cancel；它返回 1（会话断了、已 scancel）时，脚本自己清残留容器 / 上传的输入后 exit 143。
_ACCEL_JOBS=()
guard_session() {
  session_gone && die "客户端 ssh 会话已断，未提交作业"
  trap '' PIPE
  trap 'exit 143' HUP TERM INT
  trap '_accel_cancel_tracked' EXIT
}
track_job() { _ACCEL_JOBS+=("$@"); }
_accel_untrack() {
  local keep=() j k drop
  for j in ${_ACCEL_JOBS[@]+"${_ACCEL_JOBS[@]}"}; do
    drop=0; for k in "$@"; do [ "$j" = "$k" ] && drop=1; done
    [ "$drop" = 1 ] || keep+=("$j")
  done
  _ACCEL_JOBS=(${keep[@]+"${keep[@]}"})
}
_accel_cancel_tracked() {
  local rc=$?
  [ "$rc" -ne 0 ] && [ "${#_ACCEL_JOBS[@]}" -gt 0 ] && scancel "${_ACCEL_JOBS[@]}" >/dev/null 2>&1
  return 0
}

die() { echo "[accel] $*" >&2; exit 1; }

# reap_containers <前缀> <jobid>...：作业结束后按名字 <前缀>-<jobid> 或 <前缀>-<jobid>-<后缀>（数组作业的元素 / 同一作业里的多个容器）强删可能残留的容器。
# 作业脚本自己的 trap 清理在 Slurm 连 SIGKILL 都发了、或脚本被 OOM 杀掉时不会跑；容器按 Slurm 作业号命名，这里兜底。
reap_containers() {
  local prefix="$1" j c; shift
  for j in "$@"; do
    c="$($RT ps -aq --filter "name=^${prefix}-${j}(-.+)?\$" 2>/dev/null)"
    [ -n "$c" ] || continue
    echo "  清理残留容器 ${prefix}-${j}（作业被时限 / 取消杀掉后遗留）"
    $RT rm -f $c >/dev/null 2>&1
  done
  return 0
}

# time_to_seconds <时限>：Slurm 时限（分钟 / 分:秒 / 时:分:秒 / 天-时 / 天-时:分 / 天-时:分:秒）转秒；格式不合法返回 1。
time_to_seconds() {
  local t="$1" d=0 h=0 m=0 s=0 rest a b c
  [[ "$t" =~ ^([0-9]+-)?[0-9]+(:[0-9]+){0,2}$ ]] || return 1
  if [[ "$t" == *-* ]]; then
    d="${t%%-*}"; rest="${t#*-}"
    IFS=: read -r h m s <<< "$rest"
  else
    IFS=: read -r a b c <<< "$t"
    if [ -n "$c" ]; then h="$a"; m="$b"; s="$c"
    elif [ -n "$b" ]; then m="$a"; s="$b"
    else m="$a"; fi
  fi
  echo $(( 10#$d * 86400 + 10#${h:-0} * 3600 + 10#${m:-0} * 60 + 10#${s:-0} ))
}

# slurm_time <缺省>：打印 sbatch --time 的值。上限是 ACCEL_MAX_TIME（执行后端 limits.max_time）：
# 缺省超过上限时按上限；ACCEL_SLURM_TIME 覆盖缺省，必须是有限时限（非 0）且不超过 ACCEL_MAX_TIME，否则报错、不静默截断。
# （无 --time 的作业 TimeLimit=UNLIMITED，backfill 无法估算它的结束时刻，小作业就挤不进大作业的预留空隙）。
# 超时由 Slurm 杀掉，任务没有 task.rc（或 rc!=0），汇总进 job.json 时按失败处理。
slurm_time() {
  local max_s t t_s
  max_s="$(time_to_seconds "$ACCEL_MAX_TIME")" || die "ACCEL_MAX_TIME=$ACCEL_MAX_TIME 不是有限时限（分钟 / HH:MM:SS / D-HH:MM:SS）"
  [ "$max_s" -gt 0 ] || die "ACCEL_MAX_TIME=$ACCEL_MAX_TIME 为 0（远程集群里 0 即无限）"
  if [ -n "${ACCEL_SLURM_TIME:-}" ]; then
    t="$ACCEL_SLURM_TIME"
    t_s="$(time_to_seconds "$t")" || die "ACCEL_SLURM_TIME=$t 不是有限时限（分钟 / HH:MM:SS / D-HH:MM:SS）"
    [ "$t_s" -gt 0 ] || die "ACCEL_SLURM_TIME=$t 为 0（远程集群里 0 即无限）"
    [ "$t_s" -le "$max_s" ] || die "ACCEL_SLURM_TIME=$t 超过执行后端的上限 ACCEL_MAX_TIME=$ACCEL_MAX_TIME"
    echo "$t"; return 0
  fi
  t="${1:-$ACCEL_MAX_TIME}"
  t_s="$(time_to_seconds "$t")" || die "缺省时限 $t 不是有限时限（分钟 / HH:MM:SS / D-HH:MM:SS）"
  if [ "$t_s" -gt "$max_s" ]; then echo "$ACCEL_MAX_TIME"; else echo "$t"; fi
}

