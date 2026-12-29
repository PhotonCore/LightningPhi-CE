#!/usr/bin/env bash
# 从 Open VSX 下载 VS Code 插件并解包到 plugins/，启动时由 --plugins=local-dir:../plugins 加载。
# 用法：scripts/fetch-plugins.sh            # 下载下方列表里的全部插件
#       scripts/fetch-plugins.sh ns.name@ver # 只下载指定插件
set -euo pipefail
cd "$(dirname "$0")/../plugins"

PLUGINS=(
    surfer-project.surfer@0.7.1001486
    vscode.git-base@1.95.3
    vscode.git@1.95.3
    MS-CEINTL.vscode-language-pack-zh-hans@1.131.0
)
[ $# -gt 0 ] && PLUGINS=("$@")

# ---- kweb（KLayout 的网页版图查看器），给 Layout 视图用；Python 虚拟环境装到 vendor/kweb-venv ----
# klayout 是 GPL-3.0，作为独立进程运行；kweb 2.0.4 与新版 FastAPI 不兼容（用了已移除的 add_websocket_route），固定 fastapi<0.116
KWEB_PKGS=(klayout==0.30.12 kweb==2.0.4 "fastapi<0.116")
fetch_kweb() {
    local venv=../vendor/kweb-venv
    if [ -x "$venv/bin/python" ] && "$venv/bin/python" -c "import kweb, klayout.lay" 2>/dev/null; then
        echo "skip kweb (already present)"; return
    fi
    echo "fetch kweb into $venv"
    python3 -m venv "$venv"
    "$venv/bin/pip" install -q "${KWEB_PKGS[@]}"
}
[ $# -eq 0 ] && fetch_kweb

# ---- gdsfactory（Layout 视图的器件库、demo 版图）；依赖多，单独一个虚拟环境 vendor/gdsfactory-venv ----
# gdsfactory 9.51.0 带的 klayout 正好也是 0.30.12，与 kweb 一致
GDSFACTORY_VERSION=9.51.0
fetch_gdsfactory() {
    local venv=../vendor/gdsfactory-venv
    if [ -x "$venv/bin/python" ] && "$venv/bin/python" -c "import gdsfactory" 2>/dev/null; then
        echo "skip gdsfactory (already present)"; return
    fi
    echo "fetch gdsfactory==$GDSFACTORY_VERSION into $venv"
    python3 -m venv "$venv"
    "$venv/bin/pip" install -q "gdsfactory==$GDSFACTORY_VERSION"
}
[ $# -eq 0 ] && fetch_gdsfactory

for spec in "${PLUGINS[@]}"; do
    id=${spec%@*}; ver=${spec#*@}; ns=${id%%.*}; name=${id#*.}
    if [ -f "$id/package.json" ]; then echo "skip $id (already present)"; continue; fi
    echo "fetch $id@$ver"
    curl -fsSL -o "$id.vsix" "https://open-vsx.org/api/$ns/$name/$ver/file/$id-$ver.vsix"
    python3 - "$id.vsix" "$id" <<'PY'
import os, sys, zipfile
z, dest = zipfile.ZipFile(sys.argv[1]), sys.argv[2]
for n in z.namelist():
    if n.startswith('extension/') and not n.endswith('/'):
        out = os.path.join(dest, n[len('extension/'):])
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, 'wb') as f:
            f.write(z.read(n))
PY
    rm "$id.vsix"
done

# ---- Surfer 的侧栏背景改成和波形区一致，否则在 IDE 里和 Theia 侧栏同色、分不出边界（见 scripts/patch-surfer-theme.py）----
if [ -f surfer-project.surfer/surfer/surfer_bg.wasm ]; then
    python3 ../scripts/patch-surfer-theme.py surfer-project.surfer/surfer/surfer_bg.wasm
fi

# ---- Source Control 历史图的提交说明（vscode.git 与 Theia 的字段名不一致，见 scripts/patch-git-history-subject.py）----
if [ -f vscode.git/dist/main.js ]; then
    python3 ../scripts/patch-git-history-subject.py vscode.git/dist/main.js
fi
