#!/usr/bin/env python3
"""错开序列发生器的六个环节：dse → config → sim → rtl → export → report。

通道数是参数（`--channels`，缺省 4，1 … 16）；RTL、测试台、周期模型与约束检查都在本目录，不带第二份实现。
环节产物写在运行目录 <out>/<环节>/；每个环节留 stage.json（状态、参数、指标）。
需要 iverilog 与 Python 3.9+；没有第三方 Python 依赖。另有可选的 synth 环节（本地 yosys 门级综合，缺 yosys 时明确失败）；布局 / 功耗不在本示例内。
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import seq_check as C  # noqa: E402
import seq_model as Q  # noqa: E402

TARGET = "sequencer"
STAGES = ("dse", "config", "sim", "rtl", "export", "report")     # 缺省跑的六个环节
OPTIONAL = ("synth",)                                            # 可选环节：`--synth` 或 `--stages` 里点名才跑
ORDER = ("dse", "config", "sim", "rtl", "export", "synth", "report")
SYNTH_TOP = "stagger_seq_cfg"
SYNTH_GATES = "AND,NAND,OR,NOR,XOR,XNOR,MUX"    # abc 映射到的通用门集合（外加触发器与反相器）
CHANNELS_DEFAULT = 4
N_MAX = 16
STAGGER_CHOICES = (1, 2, 4)        # stagger_seq.v 的参数 D 只许这三个
DIV_DEFAULT = 50                   # clk_ref / 1 MHz，与 stagger_seq.v 缺省一致
LOCKSTEP_TICKS = 600
VCD = "stagger_seq.vcd"            # 定向上电 / 关断的 RTL 波形（rtl 环节产物）
SEED = 1
SRC = ["stagger_seq.v", "stagger_core.v", "stagger_sync2.v", "stagger_hi.v", "stagger_bk.v"]


class SeqError(Exception):
    pass


# ---------------------------------------------------------------- 运行目录
class _Stage:
    def __init__(self, run, name, params):
        self.run, self.name, self.params = run, name, params
        self.dir = os.path.join(run.dir, name)
        self.metrics = {}

    def save_json(self, name, obj):
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as f:
            json.dump(obj, f, indent=1, ensure_ascii=False)

    def save_text(self, name, text):
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as f:
            f.write(text)

    def __enter__(self):
        os.makedirs(self.dir, exist_ok=True)
        self._t0 = time.time()
        self._write("running")
        return self

    def __exit__(self, et, ev, tb):
        self._write("ok" if et is None else "failed", error=None if et is None else str(ev))
        return False

    def _write(self, status, error=None):
        self.save_json("stage.json", dict(stage=self.name, status=status, params=self.params, metrics=self.metrics,
                                          seconds=round(time.time() - self._t0, 3), error=error))


class Run:
    """运行目录：一个目录只属于一个设计点（通道数）。"""

    def __init__(self, path):
        self.dir = os.path.abspath(path)
        os.makedirs(self.dir, exist_ok=True)

    def stage(self, name, params=None):
        return _Stage(self, name, params or {})

    def status(self, name):
        return (read_json(os.path.join(self.dir, name, "stage.json")) or {}).get("status")

    def event(self, kind, **kw):
        with open(os.path.join(self.dir, "events.jsonl"), "a", encoding="utf-8") as f:
            f.write(json.dumps(dict(kind, **kw) if isinstance(kind, dict) else dict(event=kind, **kw), ensure_ascii=False) + "\n")


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _read(run, stage, name):
    return read_json(os.path.join(run.dir, stage, name))


def _config_of(run):
    c = _read(run, "config", "config.json")
    if not c or c.get("target") != TARGET:
        raise SeqError("this run has no sequencer config result yet: run the config stage first")
    return c


def check_channels(n):
    if isinstance(n, bool) or not isinstance(n, int) or not 1 <= n <= N_MAX:
        raise SeqError("channels must be an integer in 1 ... %d, got %r" % (N_MAX, n))
    return n


def _channels(run, requested):
    """本次运行里的通道数只有一个值：已记下的与这次给的不同就报错。requested 为 None 取已记下的，再没有取缺省。"""
    prev = _read(run, "config", "config.json") or _read(run, "dse", "selected.json")
    if prev and prev.get("target") == TARGET:
        if requested is not None and check_channels(requested) != prev["n"]:
            raise SeqError("this time %d channels, but this run directory previously recorded %d channels: a run directory belongs to a single design point" % (requested, prev["n"]))
        return prev["n"]
    return check_channels(CHANNELS_DEFAULT if requested is None else requested)


# ---------------------------------------------------------------- 顶层包装（导出用）
def order_hex(order):
    cw = max(1, (len(order) - 1).bit_length())
    return sum(c << (i * cw) for i, c in enumerate(order)), cw


def cfg_wrapper(n, d, div, order, div_bk=8, loss=32, lead=4):
    """把 stagger_seq 的参数（N / D / DIV / ORDER / DIV_BK / LOSS_CYC / BK_LEAD）固定成一个无参数模块 stagger_seq_cfg。"""
    oh, cw = order_hex(order)
    return """module stagger_seq_cfg (input clk_ref, input clk_bk, input rst_n_a, input run_a, input abort_a, input [%d:0] mask_a, output [%d:0] en, output bleed_rel, output up_ok, output idle, output clk_lost, output bk_done);
    stagger_seq #(.N(%d), .D(%d), .DIV(%d), .DIV_BK(%d), .LOSS_CYC(%d), .BK_LEAD(%d), .CW(%d), .ORDER(%d'h%x)) u (.clk_ref(clk_ref), .clk_bk(clk_bk), .rst_n_a(rst_n_a), .run_a(run_a), .abort_a(abort_a), .mask_a(mask_a),
        .en(en), .bleed_rel(bleed_rel), .up_ok(up_ok), .idle(idle), .clk_lost(clk_lost), .bk_done(bk_done));
endmodule
""" % (n - 1, n - 1, n, d, div, div_bk, loss, lead, cw, n * cw, oh)


# ---------------------------------------------------------------- 环节
def timing(n, d):
    """周期模型给出的上电 / 关断时序与约束检查。"""
    res = {"stagger_ticks": d, "stagger_us": d * Q.T_TICK * 1e6, "violations": []}
    for kind in ("on", "off"):
        s = Q.seq_schedule(n, kind, delta=d)
        res["%s_us" % ("up" if kind == "on" else "down")] = round(Q.total_time(s) * 1e6, 3)
        res["violations"] += Q.check(s)
    res["margin_us"] = round(res["stagger_us"] - Q.T_STAGGER_MIN * 1e6, 3)
    return res


def stage_dse(run, a):
    n = _channels(run, a.channels)
    with run.stage("dse", params=dict(target=TARGET, channels=n)) as st:
        points = [timing(n, d) for d in STAGGER_CHOICES]
        ok = [p for p in points if not p["violations"] and (n == 1 or p["margin_us"] > 0)]
        if not ok:
            raise SeqError("no stagger interval satisfies the constraints with margin")
        best = min(ok, key=lambda p: (p["up_us"], p["stagger_ticks"]))
        st.save_json("points.json", points)
        st.save_json("pareto.json", ok)
        st.save_json("summary.json", dict(channels=n, scanned=len(points), feasible=len(ok), rule="satisfies R1-R4 with margin above the lower limit; the shortest power-up is chosen"))
        st.save_json("selected.json", dict(target=TARGET, n=n, stagger_ticks=best["stagger_ticks"]))
        st.metrics.update(channels=n, scanned=len(points), feasible=len(ok), selected_stagger_ticks=best["stagger_ticks"], selected_up_us=best["up_us"])
        print("channels %d; swept D = %s, chose D = %d (power-up %.3g µs)" % (n, list(STAGGER_CHOICES), best["stagger_ticks"], best["up_us"]))


def stage_config(run, a):
    n = _channels(run, a.channels)
    sel = _read(run, "dse", "selected.json")
    d = a.stagger_ticks
    if d is None:
        d = sel["stagger_ticks"] if sel and sel.get("target") == TARGET else Q.SEQ_D
    div = a.div or DIV_DEFAULT
    if d not in STAGGER_CHOICES:
        raise SeqError("stagger ticks must be one of %s" % (STAGGER_CHOICES,))
    if div < 2:
        raise SeqError("divider DIV must be at least 2")
    with run.stage("config", params=dict(target=TARGET, channels=n, stagger_ticks=d, div=div)) as st:
        cfg = dict(target=TARGET, n=n, stagger_ticks=d, div=div, clk_ref_mhz=float(div),
                   rtl="examples/sequencer/stagger_seq.v", timing=timing(n, d))
        st.save_json("config.json", cfg)
        st.metrics.update(channels=n, stagger_ticks=d, div=div, up_us=cfg["timing"]["up_us"], down_us=cfg["timing"]["down_us"])
        print("channels %d, D = %d, DIV = %d (clk_ref %d MHz)" % (n, d, div, div))


def stage_sim(run, a):
    cfg = _config_of(run)
    n, d = cfg["n"], cfg["stagger_ticks"]
    full = (1 << n) - 1
    span = n * d + 10
    cases = {"power-up/power-down": [(1, False)] * span + [(0, False)] * span, "abort during power-up": [(1, False)] * max(2, n * d // 2) + [(1, True)] * span}
    with run.stage("sim", params=dict(target=TARGET, channels=n, stagger_ticks=d)) as st:
        out = {}
        for name, stim in cases.items():
            q = Q.Sequencer(n, d)
            rows = []
            for run_v, abort in stim:
                r = q.step(run_v, abort, full)
                rows.append((sum(1 << k for k in r["en"]), 1 - r["bleed"], r["up_ok"], int(r["st"] == "IDLE")))
            bad = C.invariants(rows)
            out[name] = dict(ticks=len(rows), violations=["tick %d：%s" % b for b in bad], reached_up_ok=any(x[2] for x in rows),
                             ended_idle=bool(rows[-1][3]), trace=[list(x) for x in rows])
        passed = (not any(c["violations"] for c in out.values()) and out["power-up/power-down"]["reached_up_ok"] and all(c["ended_idle"] for c in out.values()))
        st.save_json("sim.json", dict(channels=n, stagger_ticks=d, columns=["en", "bleed_rel", "up_ok", "idle"], cases=out, passed=passed))
        st.metrics.update(passed=passed, cases=len(out), violations=sum(len(c["violations"]) for c in out.values()))
        if not passed:
            raise SeqError("cycle model simulation failed, see sim/sim.json")


def _directed(work, n, d, div):
    """一次完整的上电 → 关断（全通道），RTL 与周期模型逐拍比。-> (逐拍输出, 首个不一致或 None)。"""
    order_h = sum(i << (i * max(1, (n - 1).bit_length())) for i in range(n))
    defs = ["N=%d" % n, "D=%d" % d, "DIV=%d" % div, "BKP=%r" % C.bk_period(div), "-DORDER_HEX=%d'h%x" % (n * max(1, (n - 1).bit_length()), order_h)]
    span = div * (n * d + 12)
    stim = [(1, 0, 0, 0, 0)] * 6 + [(1, 1, run, 0, (1 << n) - 1) for run, length in ((0, 8), (1, span), (0, span)) for _ in range(length)]
    vvp = C.build(work, "tb_top.v", "tb_top", defs, name="directed.vvp")
    got = C.simulate(vvp, work, ["%d %d %d %d %d" % s for s in stim], "directed", ["+vcd=" + VCD])
    model = C.TopModel(n, d, div, list(range(n)))
    exp = [model.step(rst, run, abort, mask) for _, rst, run, abort, mask in stim]
    first = next(((t, g[:4], e) for t, (g, e) in enumerate(zip(got, exp)) if g[:4] != e or g[4]), None)
    if first is None and len(got) != len(stim):
        first = (len(got), (), ())
    return got, first


def stage_rtl(run, a):
    cfg = _config_of(run)
    n, d, div = cfg["n"], cfg["stagger_ticks"], cfg["div"]
    if not C.have_iverilog():
        raise SeqError("iverilog is missing, the RTL cross-check cannot run")
    cycles = div * LOCKSTEP_TICKS
    with run.stage("rtl", params=dict(target=TARGET, channels=n, stagger_ticks=d, div=div, cycles=cycles)) as st:
        work = tempfile.mkdtemp(prefix="seq-rtl-")
        cwd = os.getcwd()
        try:
            # tb_top.v 用 128 字节的寄存器收 +stim= / +out= 路径，运行目录一深就被截断：进工作目录，只传 "."
            os.chdir(work)
            got, first = _directed(".", n, d, div)
            same, rfirst, cov, _, _ = C.top_lockstep(".", n, d, div, cycles, SEED)
            with open(VCD, encoding="utf-8") as f:
                st.save_text(VCD, f.read())
        finally:
            os.chdir(cwd)
            shutil.rmtree(work, ignore_errors=True)
        first = first or rfirst
        matches = bool(same) and first is None
        full = (1 << n) - 1
        reached = any(g[0] == full and g[2] for g in got)
        back = bool(got) and got[-1][0] == 0 and bool(got[-1][3])
        passed = matches and reached and back
        st.save_json("rtl.json", dict(channels=n, stagger_ticks=d, div=div, simulator="iverilog", directed_cycles=len(got), random_cycles=cycles,
                                      seed=SEED, random_resets=cov["resets"], matches_model=matches,
                                      first_mismatch=None if first is None else [first[0], list(first[1]), list(first[2])],
                                      reached_all_on=reached, returned_idle=back, passed=passed))
        st.metrics.update(passed=passed, matches_model=matches, rtl_cycles=len(got) + cycles, reached_all_on=reached)
        print("RTL cycle-by-cycle cross-check: %d directed cycles + %d random cycles, %s" % (len(got), cycles, "matches the cycle model" if matches else "mismatch %s" % (first,)))
        if not passed:
            raise SeqError("RTL cross-check failed" if not matches else "directed power-up / power-down did not reach all channels enabled and back to idle")


def stage_export(run, a):
    cfg = _config_of(run)
    n, d, div = cfg["n"], cfg["stagger_ticks"], cfg["div"]
    with run.stage("export", params=dict(target=TARGET, channels=n, stagger_ticks=d, div=div)) as st:
        text = cfg_wrapper(n, d, div, list(range(n)))
        for name in SRC:
            with open(os.path.join(HERE, name), encoding="utf-8") as f:
                text += "\n// ---- examples/sequencer/%s ----\n" % name + f.read()
        st.save_text("core.sv", text)
        st.save_json("cfg.json", dict(top="stagger_seq_cfg", target=TARGET, channels=n, stagger_ticks=d, div=div, sources=list(SRC)))
        st.metrics.update(top="stagger_seq_cfg", files=len(SRC), bytes=len(text.encode("utf-8")))


def find_yosys():
    """yosys 可执行文件：环境变量 YOSYS，其次 PATH 里的 yosys，再其次 yowasp-yosys（pip install yowasp-yosys）。没有返回 None。"""
    env = os.environ.get("YOSYS")
    if env:
        return shutil.which(env)
    return shutil.which("yosys") or shutil.which("yowasp-yosys")


def _yosys_version(exe):
    try:
        r = subprocess.run([exe, "-V"], capture_output=True, text=True, timeout=300)
    except (OSError, subprocess.TimeoutExpired):
        return None
    m = re.search(r"Yosys\s+\S+", r.stdout + r.stderr)
    return m.group(0) if m else None


def stage_synth(run, a):
    """用 yosys 把 export/core.sv 综合成通用门级网表，统计面积（cell 数、按类型）与逻辑级数。不走 Slurm，不用 OpenROAD / ORFS。"""
    cfg = _config_of(run)
    n, d, div = cfg["n"], cfg["stagger_ticks"], cfg["div"]
    with run.stage("synth", params=dict(target=TARGET, channels=n, stagger_ticks=d, div=div, top=SYNTH_TOP, gates=SYNTH_GATES)) as st:
        exe = find_yosys()
        if not exe:
            raise SeqError("yosys is missing, synthesis cannot run (no yosys / yowasp-yosys on PATH, and the YOSYS environment variable does not point to an executable). "
                           "Install: apt-get install yosys, or pip install yowasp-yosys")
        ver = _yosys_version(exe)
        if not ver:
            raise SeqError("yosys cannot run: %s -V gave no version" % exe)
        src = os.path.join(run.dir, "export", "core.sv")
        ex = _read(run, "export", "cfg.json") or {}
        if not os.path.isfile(src) or [ex.get(x) for x in ("channels", "stagger_ticks", "div")] != [n, d, div]:
            raise SeqError("no export/core.sv matching the current config: run the export stage first")
        shutil.copyfile(src, os.path.join(st.dir, "core.sv"))
        script = """read_verilog -sv core.sv
hierarchy -check -top %(top)s
synth -top %(top)s -flatten
abc -g %(gates)s
opt_clean
delete t:$scopeinfo
tee -o stat.json stat -json
tee -o stat.txt stat
tee -o ltp.txt ltp -noff
write_verilog -noattr netlist.v
""" % dict(top=SYNTH_TOP, gates=SYNTH_GATES)
        st.save_text("synth.ys", script)
        # yowasp-yosys 在 WASI 沙箱里跑，只看得到当前目录：在环节目录里用相对路径
        r = subprocess.run([exe, "-q", "-l", "yosys.log", "synth.ys"], cwd=st.dir, capture_output=True, text=True, timeout=1800)
        if r.returncode != 0:
            tail = ((r.stdout or "") + (r.stderr or "")).strip().splitlines()[-5:]
            raise SeqError("yosys synthesis failed (exit code %d), see synth/yosys.log: %s" % (r.returncode, " | ".join(tail)))
        mods = list(((read_json(os.path.join(st.dir, "stat.json")) or {}).get("modules") or {}).values())
        if len(mods) != 1 or not mods[0].get("num_cells"):
            raise SeqError("could not read a non-empty cell count for %s from the yosys statistics, see synth/stat.json" % SYNTH_TOP)
        by_type = {k: v for k, v in (mods[0].get("num_cells_by_type") or {}).items()}
        total = mods[0]["num_cells"]
        ffs = sum(v for k, v in by_type.items() if "DFF" in k or "DLATCH" in k)
        with open(os.path.join(st.dir, "ltp.txt"), encoding="utf-8") as f:
            m = re.search(r"length\s*=\s*(\d+)", f.read())
        depth = int(m.group(1)) if m else None
        res = dict(channels=n, stagger_ticks=d, div=div, top=SYNTH_TOP, tool=ver, tool_path=exe, mapping="generic gates (%s) + NOT + DFF" % SYNTH_GATES,
                   cells_total=total, flip_flops=ffs, comb_cells=total - ffs, cells_by_type=by_type,
                   logic_depth=depth, logic_depth_note="longest flip-flop-free path in cell levels (yosys ltp), not ns; there is no technology library, so no absolute timing is given")
        st.save_json("synth.json", res)
        st.metrics.update(tool=ver, cells_total=total, flip_flops=ffs, comb_cells=total - ffs, logic_depth=depth)
        print("synthesis (%s): %d cells (%d flip-flops, %d combinational), longest combinational path %s levels" % (ver, total, ffs, total - ffs, depth))


def stage_report(run, a):
    with run.stage("report") as st:
        cfg = _config_of(run)
        sim, rtl = _read(run, "sim", "sim.json"), _read(run, "rtl", "rtl.json")
        # 上游结果的参数要与当前 config 一致；改过参数后没重跑的旧结果按缺项处理，不拿来判通过
        stale = [k for k, v, keys in (("sim", sim, ("channels", "stagger_ticks")), ("rtl", rtl, ("channels", "stagger_ticks", "div")))
                 if v is not None and [v.get(x) for x in keys] != [cfg["n" if x == "channels" else x] for x in keys]]
        sim, rtl = None if "sim" in stale else sim, None if "rtl" in stale else rtl
        syn = _read(run, "synth", "synth.json")
        if syn is not None and [syn.get(x) for x in ("channels", "stagger_ticks", "div")] != [cfg["n"], cfg["stagger_ticks"], cfg["div"]]:
            stale.append("synth")
            syn = None
        missing = [k for k, v in (("sim", sim), ("rtl", rtl)) if v is None]
        met = None if missing else (not cfg["timing"]["violations"] and sim["passed"] and rtl["passed"])
        rep = dict(design=TARGET, channels=cfg["n"], stagger_ticks=cfg["stagger_ticks"], div=cfg["div"],
                   timing=cfg["timing"], sim_passed=sim and sim["passed"], rtl_passed=rtl and rtl["passed"],
                   missing=missing, stale=stale, constraints_met=met, not_covered=(["synth"] if syn is None else []) + ["place", "power"])
        if syn is not None:     # 综合只给面积与逻辑级数，不参与 constraints_met
            rep["synth"] = {k: syn[k] for k in ("tool", "top", "mapping", "cells_total", "flip_flops", "comb_cells", "cells_by_type", "logic_depth", "logic_depth_note")}
        st.save_json("report.json", rep)
        st.metrics.update({k: rep[k] for k in ("channels", "stagger_ticks", "constraints_met", "missing")})
        print("constraints verdict: %s%s" % (met, " (missing %s)" % ", ".join(missing) if missing else ""))


def run_flow(a, want, run):
    """按固定顺序跑 want 里的环节。返回退出码；失败抛 SystemExit（消息写 stderr）。"""
    fns = dict(dse=stage_dse, config=stage_config, sim=stage_sim, rtl=stage_rtl, export=stage_export, synth=stage_synth, report=stage_report)
    for s in ORDER:
        if s not in want:
            continue
        if run.status(s) == "ok" and not a.force:
            print("== %s: already done, skipped" % s)
            continue
        print("== %s" % s, flush=True)
        try:
            fns[s](run, a)
        except SeqError as e:
            run.event("run_end", status="failed", stage=s)
            sys.exit("stage %s failed: %s" % (s, e))
    run.event("run_end", status="ok")
    print("done: %s" % run.dir)
    return 0
