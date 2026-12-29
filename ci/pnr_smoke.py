#!/usr/bin/env python3
"""pnr 冒烟：序列发生器 N=4 经 ORFS 容器（local-container 后端）出 6_final.gds，并断言结果。

用法：python3 ci/pnr_smoke.py [--core core] [--channels 4]
只用标准库；需要 docker（首次会按 digest 拉取 ORFS 镜像，约 1.6 GB 压缩）。容器限权：--cap-drop ALL、非 root、无网络、限 CPU / 内存。
断言：作业 done；6_final.gds 存在且大于 100 KB；详细布线违例序列以 0 结束；有 setup 余量数；.lyp 在 GDS 旁边。失败退出码 1。
"""
import argparse
import json
import os
import sys
import tempfile


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--core", default="core")
    ap.add_argument("--channels", type=int, default=4)
    a = ap.parse_args()
    core = os.path.abspath(a.core)
    sys.path.insert(0, os.path.join(core, "examples", "sequencer"))
    sys.path.insert(0, os.path.join(core, "scripts", "Netlist"))
    import seqflow as F
    import pnr as P

    preflight = P.probe_backend()
    print("backend:", preflight)
    if preflight[0] != "local-container":
        print("FAIL: no usable container runtime (docker) on this machine")
        return 1
    with tempfile.TemporaryDirectory() as d:
        text = F.cfg_wrapper(a.channels, 1, 50, list(range(a.channels)))
        for name in F.SRC:
            with open(os.path.join(core, "examples", "sequencer", name), encoding="utf-8") as f:
                text += "\n// ---- %s ----\n" % name + f.read()
        rtl = os.path.join(d, "core.sv")
        with open(rtl, "w", encoding="utf-8") as f:
            f.write(text)
        job = os.path.join(d, "job")
        P.make_job(job, [rtl], "stagger_seq_cfg", {})
        res = P.run_job(job, "local-container")
        print(json.dumps({k: res.get(k) for k in ("state", "drc_iterations", "drc_errors", "setup_ws_ns", "gds_bytes", "wall_s")}))
        bad = []
        if res["state"] != "done":
            bad.append("state %s: %s" % (res["state"], res.get("error")))
        gds = os.path.join(job, "6_final.gds")
        if not (os.path.isfile(gds) and os.path.getsize(gds) > 100000):
            bad.append("6_final.gds missing or too small")
        if (res.get("drc_iterations") or [1])[-1:] != [0]:
            bad.append("detailed-route DRC series does not end in 0: %s" % res.get("drc_iterations"))
        if not isinstance(res.get("setup_ws_ns"), (int, float)):
            bad.append("no setup slack in pnr.json")
        if not os.path.isfile(os.path.join(job, "6_final.lyp")):
            bad.append("6_final.lyp missing next to the GDS")
        for b in bad:
            print("FAIL:", b)
        if bad:
            for f in ("run.log", "make_floorplan.out", "make_place.out", "make_route.out"):
                p = os.path.join(job, f)
                if os.path.isfile(p):
                    print("--- %s (tail)" % f)
                    print("".join(open(p, errors="replace").readlines()[-30:]))
        return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
