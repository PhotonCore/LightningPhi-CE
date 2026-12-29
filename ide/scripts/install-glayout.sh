#!/bin/bash
# Install gLayout (OpenFASOC) for the Layout view's analog cell library into ui/vendor/glayout-venv.
#
# Runs in a one-shot container of the analog tools image (scripts/analog-tools.sh) that sees only vendor/ (read-write) and
# the PDKs (read-only), both at their host paths, so the venv works there, in the sandbox (the venv is mounted read-only
# at the same path, see sandbox_ro_run.py) and for path checks on the host. The resident container is not used and has
# no host mounts. gLayout 0.2.0 pins numpy<=1.24 (no Python 3.12 wheels),
# so the venv uses a uv-managed Python 3.11 kept under vendor/. On aarch64 there are no wheels for gdstk
# (built from source against a local Qhull) nor for klayout<=0.29 (0.30.2 has one and works with gLayout).
#
#   scripts/install-glayout.sh            # install / update
#   IIC_IMAGE=image PDK_DIR=/data/pdks scripts/install-glayout.sh
set -euo pipefail

UI="$(cd "$(dirname "$0")/.." && pwd)"
VENDOR="$UI/vendor"
IMAGE="${IIC_IMAGE:-hpretl/iic-osic-tools:latest}"
PDK_DIR="${PDK_DIR:-/data/pdks}"
GLAYOUT_VERSION="${GLAYOUT_VERSION:-0.2.0}"
QHULL_TAG=2020.2
mkdir -p "$VENDOR"

docker run --rm -i --user "$(id -u):$(id -g)" -e HOME=/tmp --security-opt no-new-privileges --cap-drop ALL \
    -v "$VENDOR:$VENDOR" -v "$PDK_DIR:$PDK_DIR:ro" --entrypoint bash "$IMAGE" -s <<EOF
set -euo pipefail
cd "$VENDOR"
export UV_CACHE_DIR="$VENDOR/.uv-cache" UV_PYTHON_INSTALL_DIR="$VENDOR/.uv-python"
UV=\$(command -v uv || echo /foss/tools/uv/bin/uv)
[ -x glayout-venv/bin/python ] || \$UV venv -q --python 3.11 glayout-venv
export VIRTUAL_ENV="$VENDOR/glayout-venv"
overrides=""
if [ "\$(uname -m)" = aarch64 ]; then
  if [ ! -f glayout-deps/lib/libqhullstatic_r.a ]; then
    rm -rf glayout-deps/src && mkdir -p glayout-deps/src
    git -c advice.detachedHead=false clone -q --depth 1 --branch $QHULL_TAG https://github.com/qhull/qhull.git glayout-deps/src/qhull
    cmake -S glayout-deps/src/qhull -B glayout-deps/src/qhull/build -DCMAKE_INSTALL_PREFIX="$VENDOR/glayout-deps" \
      -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DBUILD_SHARED_LIBS=OFF -DCMAKE_BUILD_TYPE=Release -Wno-dev > /dev/null
    cmake --build glayout-deps/src/qhull/build -j"\$(nproc)" > /dev/null
    cmake --install glayout-deps/src/qhull/build > /dev/null
  fi
  export CMAKE_PREFIX_PATH="$VENDOR/glayout-deps"
  \$UV pip install -q "gdstk==0.9.60"
  echo "klayout==0.30.2" > glayout-overrides.txt
  overrides="--override glayout-overrides.txt"
fi
\$UV pip install -q \$overrides "glayout==$GLAYOUT_VERSION"
env -u PYTHONPATH PDK_ROOT=$PDK_DIR glayout-venv/bin/python -c "import glayout, gdsfactory, klayout.db; print('gLayout', '$GLAYOUT_VERSION', 'gdsfactory', gdsfactory.__version__, 'klayout', klayout.db.__version__)" 2>/dev/null | tail -1
EOF
echo "gLayout installed in $VENDOR/glayout-venv"
