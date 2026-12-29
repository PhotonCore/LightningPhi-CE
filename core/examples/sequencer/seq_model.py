#!/usr/bin/env python3
"""错开序列发生器的周期精确模型与时序约束检查。纯 Python，无第三方依赖。

序列发生器让 N 路通道的使能 en[k] 依次（相隔 D 个 tick）置位，避免同一时刻全部跳变，并产生一路共用的泄放控制 bleed：
开启时先保持接通、首个使能之后再释放；关断时先接通、再逐个关断通道。RTL（stagger_seq.v）与本模型逐周期对拍（seq_check.py）。

时序约束（时间单位秒；数值是示例的接口要求，可按应用改）：
  R1  每个通道的使能斜坡时间 >= T_RAMP_MIN。
  R2  相邻通道的斜坡起点间隔 >= T_STAGGER_MIN（间隔 >= 斜坡时间时斜坡首尾相接、不重叠）。
  R3  开启：bleed 的释放沿比第一个通道的斜坡起点延后 >= T_BLEED_AFTER_ON。
  R4  关断：bleed 的接通沿比最后一个通道的斜坡起点提前 >= T_BLEED_BEFORE_OFF。
"""
T_RAMP_MIN = 1e-6
T_STAGGER_MIN = 1e-6
T_BLEED_AFTER_ON = 2e-6
T_BLEED_BEFORE_OFF = 1e-6

T_TICK = 1e-6              # 1 tick = 1 µs（1 MHz）
SEQ_D = 2                  # 缺省错开（tick）
SEQ_D_ABORT = 1            # abort 时的快速错开 = R2 下限
SEQ_BLEED_AFTER = 3        # UP：bleed 释放沿在第一个使能后的 tick 数（R3 要求 >= 2）
SEQ_BLEED_BEFORE = 2       # PRE：bleed 接通沿在第一个关断前的 tick 数（R4 要求 >= 1；末个关断更晚，裕量更大）
SEQ_TAIL = 1               # 最后一个通道关断后等待的 tick 数


def check(s, eps=1e-12):
    """返回违反的约束列表（空 = 满足）。s 是 seq_schedule() 的返回值。"""
    bad = []
    if s["edge"] < T_RAMP_MIN - eps:
        bad.append("R1 ramp %.3g µs < %.3g µs" % (s["edge"] * 1e6, T_RAMP_MIN * 1e6))
    st = [b[0] - a[0] for a, b in zip(s["ramps"], s["ramps"][1:])]
    if st and min(st) < T_STAGGER_MIN - eps:
        bad.append("R2 stagger %.3g µs < %.3g µs" % (min(st) * 1e6, T_STAGGER_MIN * 1e6))
    tb, _ = s["bleed"]
    if s["kind"] == "on":
        d = tb - s["ramps"][0][0]
        if d < T_BLEED_AFTER_ON - eps:
            bad.append("R3 bleed release edge after the start of the first ramp %.3g µs < %.3g µs" % (d * 1e6, T_BLEED_AFTER_ON * 1e6))
    else:
        d = s["ramps"][-1][0] - tb
        if d < T_BLEED_BEFORE_OFF - eps:
            bad.append("R4 bleed connect edge before the start of the last ramp %.3g µs < %.3g µs" % (d * 1e6, T_BLEED_BEFORE_OFF * 1e6))
    return bad


def total_time(s):
    return s["ramps"][-1][1] - s["ramps"][0][0]


# 一个计数器同时产生 N 路使能 en[k] 与共用的 bleed。同步于 1 MHz 的 tick；输出都是寄存器输出，一个 tick 内只有一个相位的跳变。
#   输入  run（1 = 上电，0 = 关断）、abort（快速关断）、mask[N]（1 = 该通道参与序列）、rst_n
#   输出  en[k]、bleed（1 = 接通）、up_ok、idle
# 相位（tick 以第一个通道使能为 0）：
#   上电 UP    en[ch_j] 在 tick j × D 置 1（D = 错开 tick 数；被 mask 掉的通道不占时隙）；bleed 在 tick 3 置 0（R3，裕量 1 µs）；up_ok 在 max(n × D, 3)；n = 参与通道数
#   关断 PRE   bleed 先置 1，2 tick 后（R4）进 DN；
#       DN     已使能的通道后进先出，每 D tick 关一个，全部关完 + 1 tick（让最后一个斜坡走完）回 IDLE
#   abort      任意相位（UP / ON / DN）：已使能的通道改用快速错开 SEQ_D_ABORT 依次关断，未开始的取消；
#              不提供“同时全关”——间隔为 0 违反 R2。
# mask / ORDER 在 IDLE → UP 时锁存，序列中改 mask 无效。
class Sequencer:
    """周期精确模型。step(run, abort, mask) 返回本 tick 的输出 dict；self.en = 已使能通道的集合，self.bleed、self.st 为当前输出 / 相位。"""

    def __init__(self, n=4, delta=SEQ_D, order=None):
        self.n, self.delta = n, delta
        self.order = list(order) if order is not None else list(range(n))
        self.reset()

    def reset(self):
        self.st, self.cnt, self.en, self.bleed, self.chs, self.p, self.dl, self.up_ok = "IDLE", 0, set(), 1, [], 0, self.delta, 0

    def _enter_pre(self, abort):
        self.st, self.cnt, self.bleed, self.up_ok = "PRE", 0, 1, 0
        self.dl = SEQ_D_ABORT if abort else self.delta

    def step(self, run, abort=False, mask=None):
        if self.st == "IDLE":
            m = (1 << self.n) - 1 if mask is None else mask
            if run and m and not abort:
                self.chs = [k for k in self.order if m >> k & 1]
                self.st, self.cnt, self.p, self.dl = "UP", 0, 1, self.delta
                self.en = {self.chs[0]}
        elif self.st == "UP":
            if abort or not run:
                self._enter_pre(abort)
                self.cnt = 1
            else:
                self.cnt += 1
                if self.cnt % self.dl == 0 and self.p < len(self.chs):
                    self.en.add(self.chs[self.p])
                    self.p += 1
                if self.cnt == SEQ_BLEED_AFTER:
                    self.bleed = 0
                if self.cnt >= max(len(self.chs) * self.dl, SEQ_BLEED_AFTER):
                    self.st, self.up_ok = "ON", 1
        elif self.st == "ON":
            if abort or not run:
                self._enter_pre(abort)
                self.cnt = 1
        elif self.st == "PRE":
            self.dl = SEQ_D_ABORT if abort else self.dl
            self.cnt += 1
            if self.cnt > SEQ_BLEED_BEFORE:
                self.st, self.cnt = "DN", 0
                self._dn_off()
        elif self.st == "DN":
            self.dl = SEQ_D_ABORT if abort else self.dl
            self.cnt += 1
            if self.cnt % self.dl == 0:
                self._dn_off()
        elif self.st == "TAIL":
            self.cnt += 1
            if self.cnt >= SEQ_TAIL:
                self.st = "IDLE"
        return dict(en=frozenset(self.en), bleed=self.bleed, st=self.st, up_ok=self.up_ok)

    def _dn_off(self):
        if self.p > 0:
            self.p -= 1
            self.en.discard(self.chs[self.p])
        if self.p == 0:
            self.st, self.cnt = "TAIL", 0


def run_trace(seq, profile, ticks):
    """profile(t) -> (run, abort, mask)；返回每 tick 的输出列表。"""
    return [seq.step(*profile(t)) | dict(t=t) for t in range(ticks)]


def events(trace, t0=0.0, en0=frozenset(), b0=None):
    """从 trace 提取使能边沿：返回 (rise = [(t, ch)], fall = [(t, ch)], bleed = [(t, 电平)])，时间 t0 + tick × T_TICK。"""
    rise, fall, bl = [], [], []
    prev_en, prev_b = frozenset(en0), b0
    for r in trace:
        for k in sorted(r["en"] - prev_en):
            rise.append((t0 + r["t"] * T_TICK, k))
        for k in sorted(prev_en - r["en"]):
            fall.append((t0 + r["t"] * T_TICK, k))
        if prev_b is not None and r["bleed"] != prev_b:
            bl.append((t0 + r["t"] * T_TICK, r["bleed"]))
        prev_en, prev_b = r["en"], r["bleed"]
    return rise, fall, bl


def seq_schedule(n, kind, t0=5e-6, delta=SEQ_D, mask=None, order=None, edge=T_RAMP_MIN):
    """用模型生成时序（ramps 按时间先后排列；bleed = (跳变时刻, 跳变后电平)），可直接交给 check()。
    kind = "on"：从 IDLE 起 run = 1；"off"：从全开（ON）起 run = 0。mask = 参与通道位图（缺省全 1）。"""
    s = Sequencer(n, delta, order)
    m = (1 << n) - 1 if mask is None else mask
    if kind == "on":
        tr = run_trace(s, lambda t: (1, False, m), 4 + n * delta)
        rise, _, bl = events(tr, t0, b0=1)
        ramps, b = [(t, t + edge) for t, _ in rise], [x for x in bl if x[1] == 0]
    else:
        pre = Sequencer(n, delta, order)
        run_trace(pre, lambda t: (1, False, m), 4 + n * delta)
        s = pre
        en0, b0 = frozenset(s.en), s.bleed
        tr = run_trace(s, lambda t: (0, False, m), 8 + n * delta)
        _, fall, bl = events(tr, t0, en0, b0)
        ramps, b = [(t, t + edge) for t, _ in fall], [x for x in bl if x[1] == 1]
    return dict(kind=kind, n=len(ramps), edge=edge, stagger=delta * T_TICK, ramps=ramps, bleed=b[0], trace=tr)
