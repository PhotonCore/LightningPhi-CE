#!/usr/bin/env python3
"""PDK 自带的 run_lvs.py 在沙箱里的垫片。

沙箱只把 /pdk/<id> 挂进容器，PDK 根目录自己的文件（IHP 的 run_lvs.py 要读 /pdk/versions.txt 确认 KLayout 版本）看不到。
这里把对 /pdk/versions.txt 的读取改到只读拷进来的副本，其余照常运行：

  lvs_pdk_shim.py <versions.txt 的副本，没有就写 -> <run_lvs.py> [参数…]
"""
import builtins
import os
import runpy
import sys

if len(sys.argv) < 3:
    print("用法：lvs_pdk_shim.py <versions.txt|-> <run_lvs.py> [参数…]", file=sys.stderr)
    sys.exit(64)
copy, script = sys.argv[1], sys.argv[2]
_open = builtins.open


def open_(f, *a, **k):
    if copy != "-" and isinstance(f, (str, os.PathLike)) and os.fspath(f) == "/pdk/versions.txt":
        f = copy
    return _open(f, *a, **k)


builtins.open = open_
sys.argv = sys.argv[2:]
runpy.run_path(script, run_name="__main__")
