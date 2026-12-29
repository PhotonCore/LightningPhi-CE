#!/usr/bin/env python3
"""单级共源极放大器示例的库：网表生成、ngspice 批处理仿真、指标提取、手算对照与判定。

电路（只用 ngspice 内置的 level-1 MOSFET 模型，不依赖任何 PDK）：

    VDD ──┬────────────┬─────
          R1          Rload
          │            │
    Cin ──┴── g       out ──┬── CL
    (交流输入)  │       │     │
          R2    └─ M1 ──┘    GND
          │        (源极接地)
         GND

- 偏置：R1 / R2 电阻分压把栅极直流电平设为 vbias_v，R1 + R2 固定 1 MΩ；输入经 Cin 交流耦合。
- 模型：level=1，VTO=0.5 V，KP=200 µA/V²，LAMBDA=0.05 /V，GAMMA=0；没有任何电容参数，所以电路里唯一的电容是 Cin 和 CL。
- 仿真：`.op` 取工作点与静态功耗，`.ac`（10 Hz … 1 THz，每十倍频 50 点）取 vdb(out)。
- 指标：低频增益（扫描首点，Cin 的高通角在 0.5 Hz 以下）、-3 dB 带宽、单位增益频率、静态功耗。
"""
import json
import math
import os
import re
import shutil
import subprocess

SCHEMA = 1
CIRCUIT = "common_source_nmos_level1"
NETLIST = "amp.cir"
SIM_LOG = "sim.log"
AC_DATA = "ac.dat"
REPORT = "report.json"

#: 固定的模型与电路常数（写进网表与报告，手算也用同一组）
MODEL = {"level": 1, "vto": 0.5, "kp": 200e-6, "lambda": 0.05, "gamma": 0.0}
RBIAS_TOTAL_OHM = 1e6           # R1 + R2
CIN_F = 10e-6                   # 输入耦合电容：与 R1‖R2（约 250 kΩ）的高通角 0.06 … 0.5 Hz
AC_FSTART_HZ, AC_FSTOP_HZ, AC_PTS_DEC = 10.0, 1e12, 50

#: 参数：(缺省, 下限, 上限, 单位)。同一份范围写进注册表 params_schema，test_amplifier 与 test/common 的一致性测试核对
PARAMS = {
    "supply_v": (1.8, 1.0, 5.0, "V"),
    "vbias_v": (0.8, 0.2, 5.0, "V"),
    "w_um": (10.0, 0.5, 1000.0, "um"),
    "l_um": (1.0, 0.1, 20.0, "um"),
    "rload_kohm": (10.0, 0.1, 1000.0, "kohm"),
    "cload_pf": (1.0, 0.01, 1000.0, "pF"),
}
TARGETS = {"target_gain_db": (-40.0, 80.0, "dB"), "target_bw_mhz": (0.001, 100000.0, "MHz")}


class AmpError(Exception):
    """参数不合格或仿真结果无法解析（不给假结果）。"""


class MissingDependency(AmpError):
    pass


#: 工具镜像里 ngspice 的固定位置：容器里只有最朴素的 PATH（发布完整性的 selfcheck 就是这样），找不到 PATH 上的才退到这里
IMAGE_NGSPICE = "/foss/tools/bin/ngspice"


def ngspice_path():
    exe = shutil.which("ngspice")
    if exe is None and os.access(IMAGE_NGSPICE, os.X_OK):
        exe = IMAGE_NGSPICE
    return exe


def check_params(p):
    """校验并补缺省；返回新 dict。非数 / 无穷 / 布尔 / 越界一律拒绝，并点名参数与范围。"""
    out = {}
    for k, (dflt, lo, hi, unit) in PARAMS.items():
        v = p.get(k)
        out[k] = _num(k, dflt if v is None else v, lo, hi, unit)
    for k, (lo, hi, unit) in TARGETS.items():
        v = p.get(k)
        out[k] = None if v is None else _num(k, v, lo, hi, unit)
    if out["vbias_v"] > out["supply_v"]:
        raise AmpError("vbias_v (%g V) must not exceed supply_v (%g V)" % (out["vbias_v"], out["supply_v"]))
    return out


def _num(name, v, lo, hi, unit):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise AmpError("%s must be a finite number, got %r" % (name, v))
    if not lo <= v <= hi:
        raise AmpError("%s must be within %g ... %g %s, got %g" % (name, lo, hi, unit, v))
    return float(v)


def netlist(p):
    """SPICE 网表文本。数值全部来自 p（check_params 之后的参数），不夹带别的常数。"""
    r1 = RBIAS_TOTAL_OHM * (1 - p["vbias_v"] / p["supply_v"])
    r2 = RBIAS_TOTAL_OHM * p["vbias_v"] / p["supply_v"]
    if r1 <= 0:     # vbias == supply：R1 取一个极小值，栅压即电源
        r1 = 1e-3
    m = MODEL
    return "\n".join([
        "* single-stage common-source amplifier (ngspice built-in level-1 MOSFET, no PDK)",
        ".model nch nmos (level=%d vto=%g kp=%g lambda=%g gamma=%g)" % (m["level"], m["vto"], m["kp"], m["lambda"], m["gamma"]),
        "vdd vdd 0 dc %.9g" % p["supply_v"],
        "r1 vdd g %.9g" % r1,
        "r2 g 0 %.9g" % r2,
        "vin in 0 dc 0 ac 1",
        "cin in g %.9g" % CIN_F,
        "rd vdd out %.9g" % (p["rload_kohm"] * 1e3),
        "m1 out g 0 0 nch w=%.9gu l=%.9gu" % (p["w_um"], p["l_um"]),
        "cl out 0 %.9gp" % p["cload_pf"],
        ".control",
        "op",
        "print v(out) v(g) @m1[id] i(vdd)",
        "ac dec %d %g %g" % (AC_PTS_DEC, AC_FSTART_HZ, AC_FSTOP_HZ),
        "wrdata %s mag(out)" % AC_DATA,
        ".endc",
        ".end",
        "",
    ])


def hand_calc(p):
    """小信号手算（平方律 + 沟道长度调制）。只在饱和区成立，否则返回 {"valid": False, "reason": ...}。

    K   = ½·KP·(W/L)·Vov²                     （Vov = vbias - VTO）
    Id  = K·(1 + λ·Vds)，Vds = VDD - Id·Rload  →  Id = K·(1 + λ·VDD) / (1 + λ·K·Rload)
    gm  = 2·K·(1 + λ·Vds) / Vov = 2·Id / Vov    gds = λ·K，ro = 1/gds
    A0  = gm·(Rload ‖ ro)            f3dB = 1 / (2π·(Rload ‖ ro)·CL)       fu = f3dB·sqrt(A0² - 1)
    P   = VDD·(Id + VDD / (R1 + R2))
    """
    m = MODEL
    vov = p["vbias_v"] - m["vto"]
    if vov <= 0:
        return {"valid": False, "reason": "cutoff: vbias_v <= VTO (%g V)" % m["vto"]}
    rd = p["rload_kohm"] * 1e3
    wl = p["w_um"] / p["l_um"]
    k = 0.5 * m["kp"] * wl * vov ** 2
    lam = m["lambda"]
    idr = k * (1 + lam * p["supply_v"]) / (1 + lam * k * rd)
    vds = p["supply_v"] - idr * rd
    if vds < vov:
        return {"valid": False, "reason": "not in saturation: Vds %.3g V < Vov %.3g V" % (vds, vov), "id_a": idr, "vds_v": vds}
    gm = 2 * idr / vov
    gds = lam * k
    ro = 1 / gds if gds > 0 else float("inf")
    rout = rd * ro / (rd + ro) if math.isfinite(ro) else rd
    a0 = gm * rout
    f3 = 1 / (2 * math.pi * rout * p["cload_pf"] * 1e-12)
    ugf = f3 * math.sqrt(a0 * a0 - 1) if a0 > 1 else None
    return {"valid": True, "id_a": idr, "vds_v": vds, "vov_v": vov, "gm_s": gm, "ro_ohm": ro, "rout_ohm": rout,
            "dc_gain_db": 20 * math.log10(a0), "bw_3db_hz": f3, "unity_gain_hz": ugf,
            "power_w": p["supply_v"] * (idr + p["supply_v"] / RBIAS_TOTAL_OHM)}


def run_ngspice(p, outdir, timeout=120):
    """写网表、`ngspice -b` 跑一遍，返回 (网表路径, 日志路径, 标准输出（含版本横幅）)。没有 ngspice → MissingDependency。"""
    exe = ngspice_path()
    if not exe:
        raise MissingDependency("the ngspice executable is not on PATH (Debian / Ubuntu: apt-get install ngspice)")
    os.makedirs(outdir, exist_ok=True)
    for f in (SIM_LOG, AC_DATA):
        try:
            os.remove(os.path.join(outdir, f))
        except OSError:
            pass
    cir = os.path.join(outdir, NETLIST)
    with open(cir, "w", encoding="utf-8") as f:
        f.write(netlist(p))
    try:
        r = subprocess.run([exe, "-b", "-o", SIM_LOG, NETLIST], cwd=outdir, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise AmpError("ngspice timed out (%d s)" % timeout)
    if r.returncode != 0:
        raise AmpError("ngspice exited with code %d: %s" % (r.returncode, (r.stderr or r.stdout)[-400:].strip()))
    return cir, os.path.join(outdir, SIM_LOG), r.stdout


def parse_log(text, banner=""):
    """从 ngspice 日志取 `.op` 的 print 结果与版本；缺任何一项就抛错。"""
    vals = {}
    for m in re.finditer(r"^(v\(out\)|v\(g\)|@m1\[id\]|i\(vdd\))\s*=\s*([-+0-9.eE]+)\s*$", text, re.M):
        vals[m.group(1)] = float(m.group(2))
    need = ("v(out)", "v(g)", "@m1[id]", "i(vdd)")
    if any(k not in vals for k in need):
        err = [l for l in text.splitlines() if re.search(r"error|fatal|unknown", l, re.I)]
        raise AmpError("the ngspice log has no complete operating point (missing %s)%s" % (",".join(k for k in need if k not in vals), ": " + "; ".join(err[:3]) if err else ""))
    ver = re.search(r"ngspice-(\S+)", banner + text)
    return vals, (ver.group(1) if ver else None)


def read_ac(path):
    """ac.dat：频率与 |v(out)|（输入幅度 1 V），转成 dB；幅度为 0（截止）按 1e-30 封底，免得取对数报错。"""
    rows = []
    try:
        f = open(path, encoding="utf-8")
    except OSError:
        raise AmpError("ngspice produced no ac.dat; see sim.log in the same directory")
    with f:
        for line in f:
            t = line.split()
            if len(t) >= 2:
                rows.append((float(t[0]), 20 * math.log10(max(abs(float(t[1])), 1e-30))))
    if len(rows) < 10:
        raise AmpError("ac.dat has only %d rows; the AC analysis did not finish" % len(rows))
    return rows


def _cross(rows, level_db):
    """增益曲线（dB 对 log10 f 线性插值）第一次下穿 level_db 的频率；没有下穿返回 None。"""
    for (f0, g0), (f1, g1) in zip(rows, rows[1:]):
        if g0 >= level_db > g1:
            t = (g0 - level_db) / (g0 - g1)
            return 10 ** (math.log10(f0) + t * (math.log10(f1) - math.log10(f0)))
    return None


def extract(vals, rows, vdd):
    g0 = rows[0][1]
    return {
        "dc_gain_db": g0,
        "bw_3db_hz": _cross(rows, g0 - 3.0),
        "unity_gain_hz": _cross(rows, 0.0) if g0 > 0 else None,
        "power_w": abs(vals["i(vdd)"]) * vdd,   # 静态功耗 = VDD × 电源电流（含偏置分压支路）
    }


def judge(metrics, p):
    """与用户给的指标对照：增益 ≥ 目标、带宽 ≥ 目标；裕量 = 实测 - 目标（正为有余）。没给任何目标 → 不判定。"""
    checks = []
    if p["target_gain_db"] is not None:
        v = metrics["dc_gain_db"]
        checks.append({"name": "gain", "metric": "dc_gain_db", "unit": "dB", "target": p["target_gain_db"], "value": v,
                       "margin": v - p["target_gain_db"], "pass": v >= p["target_gain_db"]})
    if p["target_bw_mhz"] is not None:
        v = metrics["bw_3db_hz"]
        mhz = None if v is None else v / 1e6
        checks.append({"name": "bandwidth", "metric": "bw_3db_hz", "unit": "MHz", "target": p["target_bw_mhz"], "value": mhz,
                       "margin": None if mhz is None else mhz - p["target_bw_mhz"],
                       "pass": mhz is not None and mhz >= p["target_bw_mhz"]})
    if not checks:
        return {"verdict": "not_evaluated", "pass": None, "checks": []}
    ok = all(c["pass"] for c in checks)
    return {"verdict": "pass" if ok else "fail", "pass": ok, "checks": checks}


def simulate(p, outdir):
    """完整一次：校验 → 网表 → ngspice → 解析 → 手算对照 → 判定 → 写 report.json。返回报告 dict。"""
    p = check_params(p)
    cir, log, banner = run_ngspice(p, outdir)
    with open(log, encoding="utf-8", errors="replace") as f:
        vals, ver = parse_log(f.read(), banner)
    rows = read_ac(os.path.join(outdir, AC_DATA))
    metrics = extract(vals, rows, p["supply_v"])
    vov = p["vbias_v"] - MODEL["vto"]
    vds = vals["v(out)"]
    op = {"vout_v": vals["v(out)"], "vgate_v": vals["v(g)"], "id_a": vals["@m1[id]"], "supply_current_a": abs(vals["i(vdd)"]),
          "vov_v": round(vov, 9), "region": "cutoff" if vov <= 0 else ("saturation" if vds >= vov else "triode")}
    warnings = []
    if op["region"] != "saturation":
        warnings.append("M1 is in %s: the small-signal gain is not meaningful as an amplifier" % op["region"])
    if metrics["bw_3db_hz"] is None:
        warnings.append("no -3 dB point inside the sweep (%g Hz ... %g Hz)" % (AC_FSTART_HZ, AC_FSTOP_HZ))
    hc = hand_calc(p)
    rep = {
        "schema": SCHEMA, "circuit": CIRCUIT, "simulator": "ngspice-%s" % ver if ver else "ngspice",
        "params": p, "model": dict(MODEL, rbias_total_ohm=RBIAS_TOTAL_OHM, cin_f=CIN_F),
        "operating_point": op, "metrics": metrics, "hand_calc": hc,
        "targets": {"gain_db": p["target_gain_db"], "bw_mhz": p["target_bw_mhz"]},
        "warnings": warnings,
        "files": {"netlist": NETLIST, "sim_log": SIM_LOG, "ac_data": AC_DATA},
    }
    rep.update(judge(metrics, p))
    rep["constraints_met"] = rep["pass"]
    tmp = os.path.join(outdir, REPORT + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(rep, f, indent=1, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, os.path.join(outdir, REPORT))
    return rep
