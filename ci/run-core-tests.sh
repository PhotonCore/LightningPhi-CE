#!/usr/bin/env bash
# 跑 core 单测：ci/core-tests.txt 里每行一个脚本路径（相对仓库根），逐个用 venv 的 python 执行，任一失败即失败。
#   ci/run-core-tests.sh [venv目录]
# 单测都是单机分钟级以内的普通脚本（python3 <文件>），不依赖任何内部环境。
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
PY="${1:-.venv}/bin/python"
[ -x "$PY" ] || { echo "找不到 $PY；先跑 ci/install-core-deps.sh" >&2; exit 2; }
# 等同激活 venv：yowasp-yosys 等命令行入口在 venv/bin，部分单测按 PATH 找它
PATH="$(cd "$(dirname "$PY")" && pwd):$PATH"; export PATH
# 前置检查：有的单测在缺外部程序 / 缺包时自己 SKIP 并退出 0，这样会把“环境缺东西”判成通过。
# 这里先把依赖查全，缺任何一项直接失败（退出 2），登记的单测里的 SKIP 分支因此走不到。
missing=""
for c in iverilog klayout ngspice yowasp-yosys; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done
"$PY" -c 'import mcp, yaml, defusedxml, numpy, pya, SiEPIC, siepic_ebeam_pdk, opics, gdsfactory' >/dev/null 2>&1 || missing="$missing python包(见 ci/install-core-deps.sh)"
[ -z "$missing" ] || { echo "core 单测的依赖不全，缺：$missing" >&2; exit 2; }
n=0; failed=0
while IFS= read -r line; do
  t="${line%%#*}"; t="$(echo "$t" | xargs)"
  [ -n "$t" ] || continue
  [ -f "$t" ] || { echo "登记的单测不存在：$t" >&2; exit 2; }
  n=$((n + 1))
  echo "::group::$t"
  if PYTHONNOUSERSITE=1 "$PY" "$t"; then echo "通过：$t"; else echo "失败：$t" >&2; failed=$((failed + 1)); fi
  echo "::endgroup::"
done < ci/core-tests.txt
echo "core 单测：共 $n 个，失败 $failed 个"
[ "$n" -gt 0 ] || { echo "ci/core-tests.txt 没有登记任何单测，不能判通过" >&2; exit 1; }
exit $((failed > 0 ? 1 : 0))
