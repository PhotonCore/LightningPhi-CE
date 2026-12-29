#!/usr/bin/env python3
"""core 冒烟：单环示例的四步（版图 → drc → verify → netlist → sim）串起来跑，并断言结果。

用法：python3 ci/core_smoke_ring.py [--core core] [--work 临时目录]
用 CI 装好的 venv 里的 python 运行。断言：版图出得来；verify 0 错误且全部器件连通；网表 10 个器件且都在工艺内；
sim 出 4 端口的 S 参数，且透射谱里有至少一个深度 ≥ 10 dB 的谐振凹点。失败退出码 1。
drc 需要 klayout 可执行程序；没有时标记为跳过并在输出里写明（不当作通过）。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

import numpy as np


def run_runner(core, name, args):
    """runner 约定：argv[1] 是 JSON 参数（含 result 路径），退出码 0 成功。"""
    script = os.path.join(core, "pic", "common", "siepic", name)
    p = subprocess.run([sys.executable, script, json.dumps(args)], capture_output=True, text=True, timeout=900)
    with open(args["result"], encoding="utf-8") as f:
        res = json.load(f)
    if p.returncode != 0:
        raise AssertionError("%s 退出码 %d：%s" % (name, p.returncode, json.dumps(res.get("error", res), ensure_ascii=False)[:600]))
    return res


def dips(db, depth_db):
    """局部极小且比两侧邻域的最大值至少低 depth_db 的点数。"""
    n = 0
    w = max(len(db) // 50, 5)
    for i in range(1, len(db) - 1):
        if db[i] < db[i - 1] and db[i] <= db[i + 1]:
            lo, hi = max(0, i - w), min(len(db), i + w + 1)
            if db[lo:hi].max() - db[i] >= depth_db:
                n += 1
    return n


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--core", default="core")
    ap.add_argument("--work")
    a = ap.parse_args()
    core = os.path.abspath(a.core)
    work = os.path.abspath(a.work) if a.work else tempfile.mkdtemp(prefix="ring_smoke_")
    os.makedirs(work, exist_ok=True)
    out = {}
    try:
        gds = os.path.join(work, "ring.gds")
        p = subprocess.run([sys.executable, os.path.join(core, "pic", "common", "siepic", "example_ring.py"), gds],
                           capture_output=True, text=True, timeout=600)
        assert p.returncode == 0 and os.path.getsize(gds) > 0, "example_ring 失败：" + (p.stderr or p.stdout)[-600:]
        out["layout"] = "ok"

        if shutil.which("klayout"):
            drc = run_runner(core, "run_drc.py", {"gds": gds, "out_lyrdb": os.path.join(work, "drc.lyrdb"), "work": work,
                                                  "result": os.path.join(work, "drc.json")})
            out["drc_violations"] = drc["violations_total"]
            assert drc["violations_total"] == 0, "drc 有违规：%s" % drc["by_rule"]
        else:
            out["drc"] = "skipped: no klayout executable"

        ver = run_runner(core, "run_verify.py", {"gds": gds, "out_lyrdb": os.path.join(work, "verify.lyrdb"),
                                                 "result": os.path.join(work, "verify.json")})
        out["verify_errors"], out["components"] = ver["errors_total"], ver["components"]
        assert ver["errors_total"] == 0 and ver["connectivity_ok"], "verify 有错误：%s" % ver["by_category"]

        net = run_runner(core, "run_netlist.py", {"gds": gds, "out_spi": os.path.join(work, "ring.spi"),
                                                  "out_json": os.path.join(work, "net.json"), "result": os.path.join(work, "net.json")})
        out["netlist_components"] = net["n_components"]
        assert net["n_components"] == 10 and not net["offprocess_components"], "网表器件数 / 工艺外器件不符：%s" % net["offprocess_components"]

        sim = run_runner(core, "run_sim.py", {"netlist": os.path.join(work, "ring.spi"), "out_json": os.path.join(work, "sim.json"),
                                              "out_npz": os.path.join(work, "sim.npz"), "work": work, "result": os.path.join(work, "sim.json")})
        out["sim_points"], out["sim_ports"] = sim["n_points"], sim["n_ports"]
        assert sim["n_ports"] == 4 and sim["n_points"] > 100, "sim 端口 / 点数不符"
        npz = np.load(os.path.join(work, "sim.npz"))
        best = max((dips(npz[k], 10.0), k) for k in npz.files if k.startswith("S_"))
        out["resonance_dips"] = best[0]
        assert best[0] >= 1, "透射谱里没有 ≥ 10 dB 的谐振凹点"
    except AssertionError as e:
        print(json.dumps(out, ensure_ascii=False))
        print("冒烟失败：%s" % e, file=sys.stderr)
        return 1
    finally:
        if not a.work:
            shutil.rmtree(work, ignore_errors=True)
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
