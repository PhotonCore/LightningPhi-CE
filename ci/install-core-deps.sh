#!/usr/bin/env bash
# 安装 core 的锁定依赖：系统包 + 带哈希校验的 pip 依赖。
#   ci/install-core-deps.sh [venv目录]      默认 .venv；已存在则复用
# 系统包只在 Debian / Ubuntu 上装（apt）；其他系统请自行装同名库：libgl1、libglib2.0-0、iverilog、klayout（命令行 DRC 用）、git（pdk_open 单测与界面端到端用例要用）、ngspice（模拟流程最小示例用，Ubuntu 24.04 的 apt 版 42）。
# 需要 Python 3.12；pip 一律 --require-hashes，锁文件之外的包装不进来。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV="${1:-.venv}"
SUDO=""
[ "$(id -u)" = 0 ] || SUDO="sudo"

if command -v apt-get >/dev/null 2>&1; then
  $SUDO apt-get update -qq
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends libgl1 libglib2.0-0 iverilog klayout ngspice git
fi

PY="${PYTHON:-python3.12}"
command -v "$PY" >/dev/null 2>&1 || PY=python3
"$PY" -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)' \
  || { echo "需要 Python 3.12（当前 $("$PY" -V 2>&1)）；可用 PYTHON=python3.12 指定" >&2; exit 2; }
[ -x "$VENV/bin/python" ] || "$PY" -m venv "$VENV"
"$VENV/bin/python" -m pip install -q --disable-pip-version-check --require-hashes -r "$HERE/requirements/core.lock"
"$VENV/bin/python" -c 'import SiEPIC, siepic_ebeam_pdk, opics, pya, yaml, defusedxml, numpy, mcp, yowasp_yosys, gdsfactory' >/dev/null
# yowasp-yosys 首次运行要把 WASM 编译进 ~/.cache（慢机器上超过一分钟）：装依赖时做掉，界面里第一次画 RTL 框图不用等
"$VENV/bin/yowasp-yosys" -V
echo "core 依赖就绪：$VENV"
