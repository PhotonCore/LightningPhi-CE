# ORFS 镜像（yosys / OpenROAD / OpenSTA）的版本钉，全仓唯一定义处。
# 被 source：slurm/ 目录下的综合、布局、功耗三个提交 / 运行脚本与
# slurm/yosys68。升级镜像只改下面这一行，然后按 README「升级 ORFS 镜像」重跑基线。
#
# 钉 digest 而不是 tag：latest / 日期 tag 都可能被重推。这个 digest 内含 yosys 0.68
# （38e001a6f，对应 synth.py 的 KNOWN_YOSYS）；2026-09-26 在算力机上核实。
ORFS_IMAGE="openroad/orfs@sha256:5de937a24d8d27915aaa50286716fd249ef0b867c69ccac1966fd698b2e4ced6"

# 外部（wrapper 的调用方）可以把 ACCEL_ORFS_IMAGE 传进来，保证同一个作业里各步骤同一份镜像；
# 但必须同样是 digest 引用。
ORFS_IMAGE="${ACCEL_ORFS_IMAGE:-$ORFS_IMAGE}"
case "$ORFS_IMAGE" in
  *@sha256:????????????????????????????????????????????????????????????????) ;;
  *) echo "ORFS 镜像必须钉 digest（name@sha256:<64 位十六进制>），现在是 '$ORFS_IMAGE'" >&2
     return 1 2>/dev/null || exit 1 ;;
esac
export ORFS_IMAGE ACCEL_ORFS_IMAGE="$ORFS_IMAGE"
