#!/usr/bin/env bash
# 模拟电路工具与开放 PDK（ P0）：用 IIC-OSIC-TOOLS 镜像（ngspice / Xyce / Xschem / Magic / netgen / KLayout / OpenVAF，
# 原生 arm64），PDK 从镜像复制到主机 $PDK_DIR，主机上的 Layout 视图（kweb）要直接读 PDK 的 .lyp 和 DRC 规则。
#
# 用户内容（网表 / PCell / KLayout 脚本 / 原理图）不在这里的容器里跑：IDE 后端一律走 `scripts/photonics-tools.sh sandbox …`
# （一次性、加固、断网、工作区不挂载的容器）。这里的常驻容器 iic-osic 只留作工具镜像的就绪探针和维护用，
# 不挂任何主机目录（以前挂着整个 /data，容器里的任何进程都读得到主机上的所有东西）。
#
# 用法：scripts/analog-tools.sh            # 拉镜像（没有时）、复制 PDK（没有时）、起容器（没有时）
#       scripts/analog-tools.sh status     # 看容器和 PDK
#       scripts/analog-tools.sh check      # 常驻容器不能挂主机目录：挂了就退出码 1
#       scripts/analog-tools.sh recreate   # 删掉旧的常驻容器（挂了主机目录的那种）并按现在的方式重建
set -euo pipefail

IMAGE=${IIC_IMAGE:-hpretl/iic-osic-tools:latest}
CONTAINER=${IIC_CONTAINER:-iic-osic}
PDK_DIR=${PDK_DIR:-/data/pdks}
# 要复制的 PDK：sg13g2 给模拟前端（SiGe BiCMOS，EO / OE 驱动器、TIA），sky130A / gf180mcuD 给数字和通用模拟
PDKS=(ihp-sg13g2 sky130A gf180mcuD)

status() {
    docker ps -a --filter "name=^${CONTAINER}$" --format '{{.Names}} {{.Status}} {{.Image}}'
    for p in "${PDKS[@]}"; do printf '%-12s %s\n' "$p" "$( [ -d "$PDK_DIR/$p" ] && du -sh "$PDK_DIR/$p" | cut -f1 || echo missing)"; done
}

# 常驻容器的挂载：Type=bind 的主机目录。没有这个容器也算通过
host_mounts() {
    docker inspect --format '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}{{end}}' "$CONTAINER" 2>/dev/null | sed '/^$/d' || true
}

check() {
    local m
    m=$(host_mounts)
    if [ -n "$m" ]; then
        echo "FAIL: $CONTAINER mounts host directories (user content must not run next to them):" >&2
        echo "$m" >&2
        echo "run: scripts/analog-tools.sh recreate" >&2
        return 1
    fi
    echo "ok: $CONTAINER has no host mounts"
}

case "${1:-}" in
    status) status; exit 0 ;;
    check) check; exit $? ;;
    recreate) docker rm -f "$CONTAINER" >/dev/null 2>&1 || true ;;
    '') ;;
    *) echo "usage: $0 [status|check|recreate]" >&2; exit 64 ;;
esac

docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull "$IMAGE"

# /data 属于 root：没有写权限时用 sudo 建目录，再交给当前用户
mkdir -p "$PDK_DIR" 2>/dev/null || { sudo mkdir -p "$PDK_DIR" && sudo chown "$(id -u):$(id -g)" "$PDK_DIR"; }
missing=()
for p in "${PDKS[@]}"; do [ -d "$PDK_DIR/$p" ] || missing+=("$p"); done
if [ ${#missing[@]} -gt 0 ]; then
    tmp=$(docker create --entrypoint true "$IMAGE")
    trap 'docker rm -f "$tmp" >/dev/null' EXIT
    for p in "${missing[@]}"; do
        # 镜像里 sky130A / gf180mcuD 是指向 ciel 版本目录的软链接：先解开拿真实路径再复制
        real=$(docker run --rm --entrypoint readlink "$IMAGE" -f "/foss/pdks/$p")
        echo "copy $p ($real)"
        docker cp "$tmp:$real" "$PDK_DIR/$p"
    done
    docker run --rm --entrypoint cat "$IMAGE" /foss/pdks/versions.txt > "$PDK_DIR/versions.txt" 2>/dev/null || true
fi

if ! docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
    # 不挂任何主机目录、不联网、去掉全部 capability、根文件系统只读；HOME 放 /tmp（镜像的 /headless 属于另一个 uid）
    docker run -d --name "$CONTAINER" --restart unless-stopped \
        --user "$(id -u):$(id -g)" -e HOME=/tmp \
        --network none --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp \
        --entrypoint sleep "$IMAGE" infinity >/dev/null
fi
docker start "$CONTAINER" >/dev/null
status
if ! check >/dev/null 2>&1; then
    echo "WARNING: the existing $CONTAINER still mounts host directories; run 'scripts/analog-tools.sh recreate' once nothing depends on it (see 'check')." >&2
fi
