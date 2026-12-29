#!/usr/bin/env python3
"""错开序列发生器 RTL（stagger_seq.v）的对拍辅助。期望值只有一份：seq_model.py 的 Sequencer（周期精确）。
  core_lockstep()  stagger_core 逐 tick 对拍（ce = 1）；
  top_lockstep()   stagger_seq 逐 clk_ref 周期对拍：异步输入落在时钟沿之间、复位随机插入，Python 侧 TopModel 是同步器 / tick 分频 / abort 锁存 / 复位同步的周期模型；
  invariants()     不借助模型的协议不变量（同 tick 无两个同向边沿、关断边沿时泄放接通、泄放释放不早于首个使能后 3 tick、回 IDLE 时 en = 0 且泄放接通）；
  bk_lockstep()    stagger_bk（丢钟监测 + 备用 abort 引擎）逐 clk_bk 周期对拍 BkModel；
  loss_run()       顶层丢钟场景（clk_ref 在任意相位停住 / 再起振，clk_bk 独立）：后进先出、泄放先通后断、每备用 tick 只落一位、屏蔽序列机、rst_n_a 后恢复。
需要 iverilog。"""
import os
import random
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import seq_model as Q  # noqa: E402

SRC = [os.path.join(HERE, f) for f in ("stagger_seq.v", "stagger_core.v", "stagger_sync2.v", "stagger_hi.v", "stagger_bk.v")]
STATE = ["IDLE", "UP", "ON", "PRE", "DN", "TAIL"]


def have_iverilog():
    try:
        subprocess.run(["iverilog", "-V"], capture_output=True, check=True)
        return True
    except (OSError, subprocess.CalledProcessError):
        return False


def build(work, tb, top, defs=(), srcs=None, name=None):
    out = os.path.join(work, name or (top + ".vvp"))
    cmd = ["iverilog", "-g2012", "-Wall", "-s", top, "-o", out] + ["-P%s.%s" % (top, d) for d in defs if not d.startswith("-D")] \
        + [d for d in defs if d.startswith("-D")] + [os.path.join(HERE, tb)] + (srcs or SRC)
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode or "error" in r.stderr.lower():
        raise RuntimeError("iverilog: " + r.stderr[:2000])
    return out


def simulate(vvp, work, stim_lines, tag="x", plusargs=()):
    sp, op = os.path.join(work, tag + ".stim"), os.path.join(work, tag + ".out")
    with open(sp, "w") as f:
        f.write("\n".join(stim_lines) + "\n")
    r = subprocess.run(["vvp", "-n", vvp, "+stim=" + sp, "+out=" + op, *plusargs], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError("vvp: " + r.stderr[:2000] + r.stdout[:2000])
    with open(op) as f:
        return [tuple(int(x) for x in ln.split()) for ln in f if ln.strip()]


# ---------------------------------------------------------------- stagger_core（逐 tick）
def core_stim(rng, ticks, n):
    """run 电平 / abort 脉冲（1…4 tick）/ mask 随机变化的 tick 序列：[(run, abort, mask)]。"""
    full = (1 << n) - 1
    run, mask, ab_left, out = 0, full, 0, []
    p_run = rng.choice([0.01, 0.03, 0.08])
    for _ in range(ticks):
        if rng.random() < p_run:
            run ^= 1
        if ab_left == 0 and rng.random() < rng.choice([0.002, 0.01, 0.03]):
            ab_left = rng.randint(1, 4)
        if rng.random() < 0.08:
            mask = rng.choice([0, full, rng.getrandbits(n), rng.getrandbits(n) & rng.getrandbits(n), 1 << rng.randrange(n)])
        out.append((run, 1 if ab_left else 0, mask))
        ab_left = max(0, ab_left - 1)
    return out


def core_model(n, d, stim):
    sq = Q.Sequencer(n, d)
    rows = []
    for run, ab, mask in stim:
        r = sq.step(run, bool(ab), mask)
        en = sum(1 << k for k in r["en"])
        rows.append((en, 1 - r["bleed"], r["up_ok"], int(r["st"] == "IDLE"), STATE.index(r["st"])))
    return rows


def core_lockstep(work, n, d, ticks, seed, srcs=None):
    """返回 (逐 tick 不一致数, 首个不一致描述, 覆盖计数 dict, RTL 轨迹)。"""
    rng = random.Random(seed)
    stim = core_stim(rng, ticks, n)
    vvp = build(work, "tb_core.v", "tb_core", ["N=%d" % n, "D=%d" % d], srcs=srcs, name="core_n%d_d%d.vvp" % (n, d))
    got = simulate(vvp, work, ["%d %d %d" % s for s in stim], "core_n%d_d%d_s%d" % (n, d, seed))
    exp = core_model(n, d, stim)
    bad = [(t, g, e) for t, (g, e) in enumerate(zip(got, exp)) if g != e]
    cov = {}
    st_prev = 0
    for (run, ab, mask), (_, _, _, _, st) in zip(stim, got):
        if ab:
            cov["abort@" + STATE[st_prev]] = cov.get("abort@" + STATE[st_prev], 0) + 1
        if not run and st_prev in (1, 2):
            cov["stop@" + STATE[st_prev]] = cov.get("stop@" + STATE[st_prev], 0) + 1
        if st_prev == 0 and st == 1:
            cov["start"] = cov.get("start", 0) + 1
        if st_prev == 0 and run and ab:
            cov["abort+run@IDLE"] = cov.get("abort+run@IDLE", 0) + 1
        st_prev = st
    return len(got), len(got) == ticks and not bad, (bad[0] if bad else None), cov, got


def invariants(rows, ticks_per_row=1):
    """rows = [(en, bleed_rel, up_ok, idle, ...)]，一行一 tick。返回违反列表。"""
    bad = []
    prev_en, prev_b, first_rise, started = 0, 0, None, False
    for t, r in enumerate(rows):
        en, bleed_rel, up_ok, idle = r[0], r[1], r[2], r[3]
        rise, fall = en & ~prev_en, prev_en & ~en
        if bin(rise).count("1") > 1 or bin(fall).count("1") > 1:
            bad.append((t, "several same-direction edges in one tick"))
        if fall and (prev_b != 0 or bleed_rel != 0):
            bad.append((t, "bleed not connected at the shutdown edge"))
        if rise and not prev_en:
            first_rise = t
        if prev_b == 0 and bleed_rel == 1 and (first_rise is None or t - first_rise < Q.SEQ_BLEED_AFTER):
            bad.append((t, "bleed released earlier than 3 ticks after the first enable"))
        if up_ok and (bleed_rel != 1 or en == 0):
            bad.append((t, "bleed not released or en empty at up_ok"))
        if idle and (en or bleed_rel != 0):
            bad.append((t, "en not empty or bleed not connected in IDLE"))
        prev_en, prev_b = en, bleed_rel
    return bad


def invariants_top(rows, stim):
    """顶层行（一行一 clk_ref 周期）：rst_n_a 断言是同时清零（不是有序关断），所以不变量在每次复位处断开分段检查。"""
    bad, start = [], 0
    for i in range(len(rows) + 1):
        if i == len(rows) or (stim[i][1] == 0 and i > start):
            bad += [(start + t, m) for t, m in invariants(rows[start:i])]
            start = i
    return bad


# ---------------------------------------------------------------- stagger_seq（逐 clk_ref 周期）
class TopModel:
    """stagger_seq 的周期模型：2 级复位同步、2 级输入同步、tick 分频、abort 锁存，核心用 seq_model.Sequencer。"""

    def __init__(self, n, d, div, order):
        self.n, self.div = n, div
        self.q = Q.Sequencer(n, d, order)
        self.clear()
        self.r1 = self.r2 = 0

    def clear(self):
        self.s1 = self.s2 = (0, 0)
        self.m1 = self.m2 = 0
        self.tcnt, self.abort_l = 0, 0
        self.q.reset()

    def step(self, rst_a, run_a, abort_a, mask_a):
        if not rst_a:
            self.r1 = self.r2 = 0
            self.clear()
            return self.out()
        r2_old = self.r2
        self.r1, self.r2 = 1, self.r1
        if r2_old == 0:
            self.clear()
            return self.out()
        run_s, abort_s = self.s2
        ce = self.tcnt == self.div - 1
        seen = abort_s | self.abort_l
        self.tcnt = 0 if ce else self.tcnt + 1
        self.abort_l = int(bool(seen) and not ce)
        if ce:
            self.q.step(run_s, bool(seen), self.m2)
        self.s2, self.s1 = self.s1, (run_a, abort_a)
        self.m2, self.m1 = self.m1, mask_a
        return self.out()

    def out(self):
        q = self.q
        return (sum(1 << k for k in q.en), 1 - q.bleed, q.up_ok, int(q.st == "IDLE"))


def top_stim(rng, cycles, n, div):
    """[(off, rst_n, run, abort, mask)]：异步输入，翻转时刻 off 落在下降沿后 1…3 ns；复位随机插入。"""
    full = (1 << n) - 1
    run, mask, ab_left, rst_left, out = 0, full, 0, 6, []
    p_run = rng.choice([0.2, 0.5, 1.5]) / (div * 40)
    for _ in range(cycles):
        if rst_left == 0 and rng.random() < 1.0 / (div * 900):
            rst_left = rng.randint(2, 2 * div + 6)
        if rng.random() < p_run:
            run ^= 1
        if ab_left == 0 and rng.random() < rng.choice([0.0005, 0.002]) / div * 4:
            ab_left = rng.randint(1, 3 * div)
        if rng.random() < 0.01:
            mask = rng.choice([0, full, rng.getrandbits(n), 1 << rng.randrange(n)])
        out.append((rng.randint(1, 3), 0 if rst_left else 1, run, 1 if ab_left else 0, mask))
        ab_left = max(0, ab_left - 1)
        rst_left = max(0, rst_left - 1)
    return out


def rand_order(rng, n):
    o = list(range(n))
    rng.shuffle(o)
    return o


def bk_period(div, loss=32, refp=10.0):
    """tb_top 的 clk_bk 周期（ns）：判丢失窗口须 >= 1.5 x (tick + 3 个 clk_bk 周期)（不误判条件加余量），否则 DIV 大时 RTL 正确地报丢钟；DIV <= 7 保持 5 ns。"""
    return max(5.0, refp * div / ((2 * loss) // 3 - 3))


def top_lockstep(work, n, d, div, cycles, seed, order=None, srcs=None, bk=None, bkp=None):
    rng = random.Random(seed)
    bkp = bk_period(div) if bkp is None else bkp
    order = list(range(n)) if order is None else order
    cw = max(1, (n - 1).bit_length())
    oh = 0
    for i, ch in enumerate(order):
        oh |= ch << (i * cw)
    defs = ["N=%d" % n, "D=%d" % d, "DIV=%d" % div, "BKP=%r" % bkp, "-DORDER_HEX=%d'h%x" % (n * cw, oh)] + list(bk or ())
    stim = top_stim(rng, cycles, n, div)
    vvp = build(work, "tb_top.v", "tb_top", defs, srcs=srcs, name="top_n%d_d%d_div%d_o%x_b%g_%s.vvp" % (n, d, div, oh, bkp, "".join(bk or ()).replace("=", "").replace(".", "p")))
    got = simulate(vvp, work, ["%d %d %d %d %d" % s for s in stim], "top_n%d_d%d_div%d_s%d" % (n, d, div, seed))
    mdl = TopModel(n, d, div, order)
    exp = [mdl.step(rst, run, ab, mask) for _, rst, run, ab, mask in stim]
    bad = [(t, g, e) for t, (g, e) in enumerate(zip(got, exp)) if g[:4] != e or g[4]]     # g[4] = clk_lost | bk_done：无丢钟时必须恒 0
    resets = sum(1 for a, b in zip(stim, stim[1:]) if a[1] and not b[1])
    return len(got) == cycles and not bad, (bad[0] if bad else None), dict(resets=resets, ticks=cycles // div), got, stim


# ---------------------------------------------------------------- stagger_bk（逐 clk_bk 周期）
class BkModel:
    """stagger_bk 的周期模型：2 级复位同步、tg / en / bleed 的同步器、无翻转计数、备用 abort 状态机。"""

    def __init__(self, n, div_bk=8, loss_cyc=32, bk_lead=4):
        self.n, self.db, self.loss, self.lead = n, div_bk, loss_cyc, bk_lead
        self.q1 = self.q2 = 0
        self.clear()

    def clear(self):
        self.tg_s = [0, 0, 0]               # [0] = 最新
        self.en_s1 = self.en_s2 = 0
        self.b_s1 = self.b_s2 = 0
        self.mcnt = 0
        self.st, self.bt, self.kc = "WAIT", 0, 0
        self.lost = self.en_bk = self.bleed_bk = self.done = 0

    def out(self):
        return (self.lost, self.en_bk, self.bleed_bk, self.done)

    def step(self, rst_a, tg, en, bleed):
        if not rst_a:
            self.q1 = self.q2 = 0
            self.clear()
            return self.out()
        was_rst = self.q2 == 0
        self.q1, self.q2 = 1, self.q1
        if was_rst:
            self.clear()
            return self.out()
        edge = self.tg_s[2] ^ self.tg_s[1]
        det = self.mcnt == self.loss
        bce = self.bt == self.db - 1
        top = (1 << (self.en_bk.bit_length() - 1)) if self.en_bk else 0
        new_en, new_b, new_lost, new_done = self.en_bk, self.bleed_bk, self.lost, self.done
        st, bt, kc = self.st, self.bt, self.kc
        if st == "WAIT":
            if det:
                new_en, new_b, st = self.en_s2, self.b_s2, "ARM"
        elif st == "ARM":
            new_lost, new_b, bt, kc, st = 1, 0, 0, 0, "LEAD"
        elif st == "LEAD":
            bt = 0 if bce else bt + 1
            if bce:
                if kc == self.lead - 1:
                    st, kc = "DN", 0
                else:
                    kc += 1
        elif st == "DN":
            bt = 0 if bce else bt + 1
            if bce:
                if self.en_bk == 0:
                    st, new_done = "DONE", 1
                else:
                    new_en = self.en_bk & ~top
        mcnt = 0 if edge else (self.mcnt if det else self.mcnt + 1)
        self.tg_s = [tg, self.tg_s[0], self.tg_s[1]]
        self.en_s2, self.en_s1 = self.en_s1, en
        self.b_s2, self.b_s1 = self.b_s1, bleed
        self.mcnt, self.st, self.bt, self.kc = mcnt, st, bt, kc
        self.en_bk, self.bleed_bk, self.lost, self.done = new_en, new_b, new_lost, new_done
        return self.out()


def bk_stim(rng, cycles, n, loss=32):
    """[(off, rst_n, tg, en, bleed)]：tg 以不同周期翻转（含略短 / 略长于判定窗口）、整段停住；en 多为前缀形（序列机的实际形态），复位随机插入。"""
    full = (1 << n) - 1
    out, tg, en, bleed, rst_left, nxt, period, stop_left = [], 0, 0, 0, 5, 0, 6, 0
    for t in range(cycles):
        if rst_left == 0 and rng.random() < 1.0 / 260:
            rst_left = rng.randint(1, 6)
        if stop_left:
            stop_left -= 1
        else:
            if t >= nxt:
                tg ^= 1
                nxt = t + period
            if rng.random() < 1.0 / 60:
                period = rng.choice([1, 2, 5, 8, 20, loss - 6, loss - 3, loss - 1, loss, loss + 1])
                if rng.random() < 0.25:
                    stop_left = rng.randint(loss // 2, 6 * loss)
        if rng.random() < 0.04:
            k = rng.randint(0, n)
            en = rng.choice([(1 << k) - 1, (1 << k) - 1, rng.getrandbits(n), full if rng.random() < 0.3 else 0])
            bleed = rng.choice([0, 1, 1])
        out.append((rng.randint(1, 2), 0 if rst_left else 1, tg, en, bleed))
        rst_left = max(0, rst_left - 1)
    return out


def bk_lockstep(work, n, cycles, seed, div_bk=8, loss=32, lead=4, srcs=None):
    rng = random.Random(seed)
    stim = bk_stim(rng, cycles, n, loss)
    defs = ["N=%d" % n, "DIV_BK=%d" % div_bk, "LOSS_CYC=%d" % loss, "BK_LEAD=%d" % lead]
    vvp = build(work, "tb_bk.v", "tb_bk", defs, srcs=srcs, name="bk_n%d_%d_%d_%d.vvp" % (n, div_bk, loss, lead))
    got = simulate(vvp, work, ["%d %d %d %d %d" % s for s in stim], "bk_n%d_s%d" % (n, seed))
    mdl = BkModel(n, div_bk, loss, lead)
    exp = [mdl.step(rst, tg, en, b) for _, rst, tg, en, b in stim]
    bad = [(t, g, e) for t, (g, e) in enumerate(zip(got, exp)) if g != e]
    cov = dict(lost=sum(1 for a, b in zip(got, got[1:]) if not a[0] and b[0]), done=sum(1 for a, b in zip(got, got[1:]) if not a[3] and b[3]),
               drops=sum(1 for a, b in zip(got, got[1:]) if a[0] and b[1] != a[1] and b[1] & ~a[1] == 0),
               rst_in_abort=sum(1 for a, b, s in zip(got, got[1:], stim[1:]) if a[0] and not a[3] and not s[1]))
    return len(got) == cycles and not bad, (bad[0] if bad else None), cov


# ---------------------------------------------------------------- 顶层丢钟场景（tb_loss：clk_ref 可停、clk_bk 独立）
REFP, BKP = 10.0, 5.0


def loss_scenario(rng, n, div, kind, loss=32, refp=REFP, bkp=BKP):
    """[(t_ns, rst_n, run, abort, mask, ref_on)]，绝对时刻递增。kind: 'stop' = clk_ref 在随机相位停住（含停后 run / abort / mask 乱动、再起振、再复位恢复）；
    'stall' = 只停一小段（短于判定窗口），不得误判丢失。"""
    full = (1 << n) - 1
    tick = div * refp
    rows, t = [(0, 0, 0, 0, 0, 1), (200, 1, 0, 0, full, 1)], 400
    run, mask = 0, full
    # 起动前随机一段：run 翻转若干次（含半途 run 撤销，进入 DN）
    for _ in range(rng.randint(1, 4)):
        run ^= 1
        if rng.random() < 0.3:
            mask = rng.choice([full, rng.getrandbits(n), 1 << rng.randrange(n)])
        rows.append((t, 1, run, 0, mask, 1))
        t += rng.randint(2, 40) * tick
    if not run and rng.random() < 0.7:
        run = 1
        rows.append((t, 1, run, 0, mask, 1))
        t += rng.randint(2, 20) * tick
    t += rng.randint(0, int(tick))
    if kind == "stall":
        lim = loss * bkp - tick                          # 最长可容的停钟约 = 判定窗口 - 1 tick
        stall = rng.randint(int(lim / 12), int(lim / 2))
        rows += [(t, 1, run, 0, mask, 0), (t + stall, 1, run, 0, mask, 1), (t + stall + 40 * tick, 1, 0, 0, mask, 1), (t + stall + 400 * tick, 1, 0, 0, mask, 1)]
        return rows, t, None
    rows.append((t, 1, run, 0, mask, 0))
    tstop = t
    for _ in range(rng.randint(1, 5)):
        t += rng.randint(1, 60) * bkp
        run ^= rng.random() < 0.5
        mask = rng.choice([mask, 0, full, rng.getrandbits(n)])
        rows.append((t, 1, run, int(rng.random() < 0.2), mask, 0))
    t += 40 * 8 * bkp + (n + 4) * 8 * bkp * 2           # 备用 abort 足够完成
    rows.append((t, 1, 1, 0, full, 0))                   # 停钟状态下再发 run：无效
    t += 100
    if rng.random() < 0.8:
        rows.append((t, 1, 1, 0, full, 1))               # clk_ref 起振：粘住的 lost 不得放行序列机
        t += 200 * tick
    trst = t
    rows.append((t, 0, 1, 0, full, 1))                   # rst_n_a：此时输出已全部安全，重新开始
    t += 200
    rows.append((t, 1, 1, 0, full, 1))
    t += (6 * n * 2 + 40) * tick
    rows.append((t, 1, 1, 0, full, 1))
    return rows, tstop, trst


def parse_loss(lines):
    ev, refs = [], []
    for ln in lines:
        if "x" in ln or "z" in ln:        # 复位前的 X
            continue
        v = [int(x) for x in ln.split()]
        if v[1] == -1:
            refs.append((v[0], v[2]))
        else:
            if ev and ev[-1][0] == v[0]:
                ev[-1] = tuple(v)
            else:
                ev.append(tuple(v))
    return ev, refs


def loss_check(ev, n, order, tstop, trst, div, div_bk=8, loss=32, lead=4, refp=REFP, bkp=BKP):
    """逐条检查丢钟接管的性质；返回 (违反列表, 覆盖 dict)。ev 行 = (t_ps, en, bleed_rel, up_ok, idle, lost, done)。"""
    bad, cov = [], {}
    pos_of = {ch: i for i, ch in enumerate(order)}
    tb = div_bk * bkp * 1000
    pre_rst = [e for e in ev if trst is None or e[0] < trst * 1000]
    lost_ev = [e for e in pre_rst if e[5]]
    if tstop is None:
        return [(e[0], "loss falsely detected during stall") for e in pre_rst if e[5] or e[6]], dict(stall=1)
    if not lost_ev:
        return [(0, "loss not detected after clk_ref stopped")], cov
    t0 = lost_ev[0][0]
    if t0 <= tstop * 1000:
        bad.append((t0, "loss detected before the clock stopped"))
    if t0 - tstop * 1000 > (div * refp + (loss + 6) * bkp) * 1000:
        bad.append((t0, "loss detection delay exceeds tick + (LOSS_CYC + 6) backup cycles: %.0f ns" % ((t0 - tstop * 1000) / 1000)))
    pre = [e for e in pre_rst if e[0] < t0]
    snap = pre[-1] if pre else ev[0]
    post = [e for e in pre_rst if e[0] >= t0]
    en0 = post[0][1]
    if en0 != snap[1]:
        bad.append((t0, "en differs from the snapshot at takeover"))
    if post[0][2] != 0:
        bad.append((t0, "bleed not connected when loss is detected"))
    cov["en0_pop"], cov["bleed_before"] = bin(en0).count("1"), snap[2]
    cur, drops, tprev = en0, [], t0
    for e in post[1:]:
        if e[2] != 0 or e[3]:
            bad.append((e[0], "bleed released / up_ok set after loss"))
        rise, fall = e[1] & ~cur, cur & ~e[1]
        if rise:
            bad.append((e[0], "en rises again after loss"))
        if bin(fall).count("1") > 1:
            bad.append((e[0], "several bits dropped in the same backup tick (cleared all at once)"))
        if fall:
            ch = fall.bit_length() - 1
            ps = [pos_of[c] for c in range(n) if cur >> c & 1]
            if pos_of[ch] != max(ps):
                bad.append((e[0], "not last-in first-out: channel %d dropped (position %d), expected position %d" % (ch, pos_of[ch], max(ps))))
            drops.append(e[0])
            cur = e[1]
    k = len(drops)
    exp_first = t0 + (lead + 1) * tb
    if k and abs(drops[0] - exp_first) > 1:
        bad.append((drops[0], "first shutdown at %.1f ns, expected (BK_LEAD+1) backup ticks after loss detection = %.1f ns" % ((drops[0] - t0) / 1000, (lead + 1) * tb / 1000)))
    for a, b in zip(drops, drops[1:]):
        if abs((b - a) - tb) > 1:
            bad.append((b, "shutdown interval %.1f ns != backup tick" % ((b - a) / 1000)))
    if cur != 0:
        bad.append((post[-1][0], "en not empty when the backup abort ends"))
    dn = [e for e in post if e[6]]
    if not dn:
        bad.append((t0, "no bk_done"))
    else:
        if abs(dn[0][0] - (t0 + (lead + 1 + k) * tb)) > 1:
            bad.append((dn[0][0], "bk_done time %.1f ns is wrong" % ((dn[0][0] - t0) / 1000)))
        if dn[0][1] != 0 or dn[0][2] != 0 or not dn[0][4]:
            bad.append((dn[0][0], "en / bleed / idle not in the safe state at bk_done"))
    for e in post:
        if e[4] != e[6]:
            bad.append((e[0], "after loss idle must equal bk_done only"))
    cov["drops"] = k
    if trst is not None:
        after = [e for e in ev if e[0] >= trst * 1000 + 200000]
        fin = ev[-1]
        if fin[5] or fin[6]:
            bad.append((fin[0], "clk_lost / bk_done not cleared after rst_n_a"))
        if not any(e[1] for e in after):
            bad.append((fin[0], "sequencer did not resume after rst_n_a"))
        # 复位断言瞬间：en 已为 0（已完成备用 abort）所以不是“同时清零”
        at = [e for e in ev if e[0] <= trst * 1000][-1]
        if at[1] != 0 or at[2] != 0:
            bad.append((trst * 1000, "outputs not in the safe state when rst_n_a is asserted (backup abort not finished)"))
    return bad, cov


def loss_run(work, n, d, div, scen, seed, order=None, srcs=None, div_bk=8, loss=32, lead=4, refp=REFP, bkp=BKP):
    rng = random.Random(seed)
    order = list(range(n)) if order is None else order
    cw = max(1, (n - 1).bit_length())
    oh = 0
    for i, ch in enumerate(order):
        oh |= ch << (i * cw)
    defs = ["N=%d" % n, "D=%d" % d, "DIV=%d" % div, "DIV_BK=%d" % div_bk, "LOSS_CYC=%d" % loss, "BK_LEAD=%d" % lead, "REFP=%r" % refp, "BKP=%r" % bkp, "-DORDER_HEX=%d'h%x" % (n * cw, oh)]
    vvp = build(work, "tb_loss.v", "tb_loss", defs, srcs=srcs, name="loss_n%d_d%d_div%d_o%x_%g_%g.vvp" % (n, d, div, oh, refp, bkp))
    rows, tstop, trst = loss_scenario(rng, n, div, scen, loss, refp, bkp)
    got = simulate_loss(vvp, work, ["%d %d %d %d %d %d" % tuple(int(x) for x in r) for r in rows], "loss_n%d_%s_s%d" % (n, scen, seed))
    ev, _ = parse_loss(got)
    bad, cov = loss_check(ev, n, order, tstop if scen == "stop" else None, trst, div, div_bk, loss, lead, refp, bkp)
    return not bad, bad[:3], cov, ev


def simulate_loss(vvp, work, stim_lines, tag):
    sp, op = os.path.join(work, tag + ".stim"), os.path.join(work, tag + ".out")
    with open(sp, "w") as f:
        f.write("\n".join(stim_lines) + "\n")
    r = subprocess.run(["vvp", "-n", vvp, "+stim=" + sp, "+out=" + op], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError("vvp: " + r.stderr[:2000] + r.stdout[:2000])
    with open(op) as f:
        return [ln for ln in f if ln.strip()]


# ---------------------------------------------------------------- 变异：对 RTL 副本做单点改动，对应的检查必须报不一致
# kind: top = 无丢钟顶层对拍（含“不得误判丢失”）；bk = stagger_bk 对拍；loss = 顶层丢钟场景性质检查
MUTANTS = [
    ("BLEED_AFTER 3 -> 4", "stagger_core.v", "BLEED_AFTER = 3;", "BLEED_AFTER = 4;", "top"),
    ("BLEED_BEFORE 2 -> 1", "stagger_core.v", "BLEED_BEFORE = 2;", "BLEED_BEFORE = 1;", "top"),
    ("abort does not override run in IDLE", "stagger_core.v", "if (run && !abort_i && (mask", "if (run && (mask", "top"),
    ("abort is not latched to the next tick", "stagger_seq.v", "abort_l <= abort_seen & ~ce;", "abort_l <= 1'b0;", "top"),
    ("ORDER is not connected to the en output", "stagger_seq.v", "assign en[ORDER[g*CW +: CW]] = en_o[g];", "assign en[g] = en_o[g];", "top"),
    ("reset value bleed_rel = 1 (bleed released)", "stagger_core.v", "en <= {N{1'b0}}; bleed_rel <= 1'b0; up_ok <= 1'b0;\n        end else if (ce)", "en <= {N{1'b0}}; bleed_rel <= 1'b1; up_ok <= 1'b0;\n        end else if (ce)", "top"),
    ("mask bypasses the synchronizer", "stagger_seq.v", "assign mask_o[g] = mask_s[ORDER[g*CW +: CW]];", "assign mask_o[g] = mask_a[ORDER[g*CW +: CW]];", "top"),
    ("liveness toggle frozen (clock loss falsely detected during normal operation)", "stagger_seq.v", "else if (ce) tg <= ~tg;", "else if (ce) tg <= tg;", "top"),
    ("backup side: bleed not connected when loss is detected", "stagger_bk.v", "lost <= 1'b1; bleed_bk <= 1'b0;", "lost <= 1'b1;", "loss"),
    ("backup side: first-in first-out (clears the lowest bit)", "stagger_bk.v", "else en_bk <= en_bk & ~top;", "else en_bk <= en_bk & (en_bk - 1'b1);", "loss"),
    ("backup side: cleared all at once", "stagger_bk.v", "else en_bk <= en_bk & ~top;", "else en_bk <= {N{1'b0}};", "loss"),
    ("backup side: bleed connected early without waiting for BK_LEAD", "stagger_bk.v", "if (kc == KLAST) begin st <= B_DN;", "if (1'b1) begin st <= B_DN;", "loss"),
    ("backup side: loss detection window LOSS_CYC - 1", "stagger_bk.v", "wire         det = (mcnt == LOSS);", "wire         det = (mcnt == LOSS - 1'b1);", "bk"),
    ("backup side: snapshot takes the 1-stage synchronized value (possibly metastable)", "stagger_bk.v", "en_bk <= en_s2; bleed_bk <= b_s2;", "en_bk <= en_s1; bleed_bk <= b_s1;", "bk"),
    ("top level: sequencer en not masked after loss", "stagger_seq.v", "assign en_o      = (en_c & {N{~lost}}) | en_bk;", "assign en_o      = en_c | en_bk;", "loss"),
    ("top level: sequencer bleed not masked after loss", "stagger_seq.v", "assign bleed_rel = (bleed_c & ~lost) | bleed_bk;", "assign bleed_rel = bleed_c | bleed_bk;", "loss"),
    ("top level: idle takes the sequencer value after loss", "stagger_seq.v", "assign idle      = (idle_c & ~lost) | bk_done;", "assign idle      = idle_c | bk_done;", "loss"),
    ("top level: up_ok not masked after loss", "stagger_seq.v", "assign up_ok     = up_c & ~lost;", "assign up_ok     = up_c;", "loss"),
]


def mutation_check(work, cycles=30000, kinds=None):
    """返回 [(名称, 是否被检出)]；top 类在 N = 16 D = 2 DIV = 3 随机排列上跑顶层对拍，bk 类跑 stagger_bk 对拍，loss 类跑丢钟场景。"""
    out = []
    order = rand_order(random.Random(5), 16)
    for i, (name, fn, old, new, kind) in enumerate(MUTANTS):
        if kinds and kind not in kinds:
            continue
        wd = os.path.join(work, "mut%d" % i)
        os.makedirs(wd)
        srcs = []
        for src in SRC:
            txt = open(src).read()
            if os.path.basename(src) == fn:
                assert old in txt, name
                txt = txt.replace(old, new)
            dst = os.path.join(wd, os.path.basename(src))
            with open(dst, "w") as f:
                f.write(txt)
            srcs.append(dst)
        ok = True
        if kind == "top":
            for seed in (21, 22):
                ok = ok and top_lockstep(wd, 16, 2, 3, cycles, seed, order, srcs=srcs)[0]
        elif kind == "bk":
            for seed in (31, 32):
                ok = ok and bk_lockstep(wd, 16, cycles, seed, srcs=srcs)[0]
        else:
            for seed in range(10):
                ok = ok and loss_run(wd, 16, 2, 3, "stop", seed, rand_order(random.Random(seed), 16), srcs=srcs)[0]
        out.append((name, not ok))
    return out


if __name__ == "__main__":
    import tempfile
    work = tempfile.mkdtemp(prefix="seqchk_", dir=os.environ.get("TMPDIR"))
    for n, d in ((16, 2), (8, 1), (5, 4), (1, 2)):
        _, ok, bad, cov, got = core_lockstep(work, n, d, 20000, 1000 + n + d)
        print("core N=%d D=%d" % (n, d), "OK" if ok else "FAIL %s" % (bad,), cov, invariants(got)[:3])
    for n, d, div in ((16, 2, 4), (8, 1, 3), (16, 2, 2), (16, 2, 5), (16, 2, 17), (8, 4, 7)):
        ok, bad, st, got, _ = top_lockstep(work, n, d, div, 60000, 7 + n, rand_order(random.Random(n), n))
        print("top N=%d D=%d DIV=%d" % (n, d, div), "OK" if ok else "FAIL %s" % (bad,), st)
    ir = rand_order(random.Random(16), 16)    # 非恒等的上电顺序
    for seed in (51, 52):
        ok, bad, st, got, stim = top_lockstep(work, 16, 2, 4, 60000, seed, ir)
        print("top N=16 D=2 DIV=4 ORDER=perm seed=%d" % seed, "OK" if ok else "FAIL %s" % (bad,), st, invariants_top(got, stim)[:2])
    for scen in ("stop", "stall"):
        res = [loss_run(work, 16, 2, 4, scen, s, ir) for s in range(20)]
        print("loss N=16 D=2 DIV=4 ORDER=perm %s" % scen, "OK" if all(r[0] for r in res) else "FAIL %s" % [r[1] for r in res if not r[0]][:2])
    for n in (16, 8, 5):
        ok, bad, cov = bk_lockstep(work, n, 60000, 40 + n)
        print("bk N=%d" % n, "OK" if ok else "FAIL %s" % (bad,), cov)
    for n, d, div in ((16, 2, 4), (8, 1, 3), (5, 4, 2)):
        for scen in ("stop", "stall"):
            res = [loss_run(work, n, d, div, scen, s, rand_order(random.Random(s), n)) for s in range(20)]
            print("loss N=%d D=%d DIV=%d %s" % (n, d, div, scen), "OK" if all(r[0] for r in res) else "FAIL %s" % [r[1] for r in res if not r[0]][:2],
                  "drops=%s" % sorted(set(r[2].get("drops") for r in res)))
    print("mutants", mutation_check(tempfile.mkdtemp(prefix="seqchk_", dir=os.environ.get("TMPDIR"))))
