#!/usr/bin/env python3
"""序列发生器示例的命令行：

    python3 examples/sequencer/run.py --channels 4 --out /tmp/seq-run            # 六个环节全跑
    python3 examples/sequencer/run.py --channels 8 --out /tmp/seq-run8 --stages config,sim

环节：dse, config, sim, rtl, export, report（缺省全部），另有可选的 synth（yosys 门级综合，面积与逻辑级数写进 report）：
    python3 examples/sequencer/run.py --out /tmp/seq-run --synth      # 六个环节后加综合
已完成的环节跳过，`--force` 重跑。需要 iverilog；synth 另需 yosys（或 yowasp-yosys），缺少时该环节明确失败。
全部环节通过且约束满足时 `<out>/report/report.json` 的 `constraints_met` 为 true，退出码 0。

流程注册表里的环节 `sequencer` 用 `--run <运行目录>`：整条链记成该运行目录下的一个环节（产物在 <运行目录>/sequencer/，带 stage.json）。
退出码：0 成功；2 缺依赖（iverilog；带 --synth 时还有 yosys），并明确报错；其余失败为 1。
"""
import argparse
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import seqflow as F  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--channels", type=int, help="number of channels 1 ... %d (default %d)" % (F.N_MAX, F.CHANNELS_DEFAULT))
    ap.add_argument("--stagger-ticks", type=int, help="stagger ticks, %s (default: the choice of the dse stage)" % (F.STAGGER_CHOICES,))
    ap.add_argument("--div", type=int, help="clk_ref / 1 MHz (default %d)" % F.DIV_DEFAULT)
    ap.add_argument("--out", default="sequencer-run", help="run directory (one directory belongs to a single channel count)")
    ap.add_argument("--run", help="flow run directory: artifacts go to <RUN>/sequencer/ and stage.json is written (registry stage sequencer); --out is not needed when this is given")
    ap.add_argument("--stages", help="comma-separated stages, default " + ",".join(F.STAGES))
    ap.add_argument("--synth", action="store_true", help="add synth on top of the default stages (needs yosys; fails if it is missing, no fake result)")
    ap.add_argument("--force", action="store_true", help="rerun stages that are already done")
    a = ap.parse_args(argv)
    want = [s.strip() for s in (a.stages or ",".join(F.STAGES)).split(",") if s.strip()]
    if a.synth and "synth" not in want:
        want.append("synth")
    bad = [s for s in want if s not in F.ORDER]
    if bad:
        sys.exit("unknown stage %s (choose from %s)" % (",".join(bad), ",".join(F.ORDER)))
    try:
        if a.channels is not None:
            F.check_channels(a.channels)
    except F.SeqError as e:
        sys.exit(str(e))
    if a.stagger_ticks is not None and a.stagger_ticks not in F.STAGGER_CHOICES:
        sys.exit("stagger ticks must be one of %s, got %r" % (F.STAGGER_CHOICES, a.stagger_ticks))
    if a.run:
        return run_registered(a, want)
    return F.run_flow(a, want, F.Run(a.out))


def run_registered(a, want):
    """注册表环节 sequencer：把整条链记成 <RUN>/sequencer 一个环节。缺依赖退出码 2，不起环节。"""
    from seq_check import have_iverilog
    miss = []
    if not have_iverilog():
        miss.append("iverilog (needed by the RTL cross-check; apt-get install iverilog)")
    if "synth" in want and not F.find_yosys():
        miss.append("yosys / yowasp-yosys (needed by synth; apt-get install yosys or pip install yowasp-yosys)")
    if miss:
        print("sequencer: missing dependencies: " + "; ".join(miss), file=sys.stderr)
        return 2
    sys.path.insert(0, os.path.join(HERE, "..", "..", "scripts", "common"))
    import runlog
    run = runlog.Run.open(a.run, name="sequencer", target="photonic/sequencer")
    params = {k: v for k, v in (("channels", a.channels), ("stagger_ticks", a.stagger_ticks), ("synth", True if a.synth else None)) if v is not None}
    try:
        with run.stage("sequencer", params=params) as st:
            for n in os.listdir(st.dir):        # 环节目录重新开始：不沿用同一运行号上次留下的子环节结果
                if os.path.isdir(os.path.join(st.dir, n)):
                    shutil.rmtree(os.path.join(st.dir, n))
            rc = F.run_flow(a, want, F.Run(st.dir))
            rep = F.read_json(os.path.join(st.dir, "report", "report.json")) or {}
            st.metrics.update({k: rep.get(k) for k in ("channels", "stagger_ticks", "constraints_met", "sim_passed", "rtl_passed")})
            if isinstance(rep.get("synth"), dict):
                st.metrics.update(synth_cells=rep["synth"].get("cells_total"), synth_logic_depth=rep["synth"].get("logic_depth"))
            st.scan()
    except runlog.StageRefused as e:
        raise e.exit()
    return rc


if __name__ == "__main__":
    sys.exit(main())
