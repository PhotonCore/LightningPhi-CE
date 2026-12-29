#!/usr/bin/env python3
"""core 冒烟：单环示例四步（drc / verify / netlist / sim）并断言光谱有谐振。

    python3 test/common/ce_ring_smoke.py          # 用当前 python（或 EPDA_SIEPIC_PYTHON 指定的解释器）

做什么：example_ring.py 出版图 → 依次走环节驱动 pic/common/siepic_{drc,verify,netlist,sim}.py --run <运行目录>（界面 / Agent 调的同一条路径，驱动再起 runner 子进程）→ 判定：
  drc      违规 0、规则数 > 0（用 klayout 可执行程序）
  verify   错误 0、连通、10 个器件（4 个光栅耦合器、2 个半环耦合器、4 段波导）
  netlist  10 个器件、无工艺外器件、4 段波导总长 > 0
  sim      4 端口；谐振 = 通过端（S_1_0）凹陷且下载端（S_2_0）同波长（≤ 0.3 nm）有峰；要求 ≥ 8 个、每个凹陷 ≥ 15 dB、
           相邻间隔 7–9.5 nm（实测 12 个，1503.8–1594.3 nm，间隔 7.8–8.6 nm）。只在通过端出现的凹陷（光栅耦合器带边毛刺）不计
环境要求：klayout 可执行程序、python 包 klayout / siepic / siepic_ebeam_pdk / opics / numpy / pyyaml / defusedxml（见 core/README 的安装一节），
缺任一项直接失败并写明缺什么（不会 SKIP 后判通过）。
退出码：0 全过；1 有断言不过；2 环境不满足。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
SIEPIC = os.path.join(ROOT, "pic", "common", "siepic")
PY = os.environ.get("EPDA_SIEPIC_PYTHON") or sys.executable
THROUGH, DROP = "S_1_0", "S_2_0"
NEEDED_MODULES = ("klayout", "SiEPIC", "siepic_ebeam_pdk", "opics", "numpy", "yaml", "defusedxml")


def preflight():
    """返回缺失项列表（空 = 满足）。模块在 runner 用的解释器里查。"""
    miss = []
    if not shutil.which("klayout"):
        miss.append("klayout executable (apt install klayout)")
    code = "import importlib.util as u,sys;print(' '.join(m for m in %r if u.find_spec(m) is None))" % (NEEDED_MODULES,)
    r = subprocess.run([PY, "-I", "-c", code], capture_output=True, text=True)
    if r.returncode:
        miss.append("interpreter %s cannot start: %s" % (PY, r.stderr.strip()[-200:]))
    else:
        miss += ["python package " + m for m in r.stdout.split()]
    return miss


def find_resonances(lam_nm, through_db, drop_db, dip_db=15.0, peak_db=10.0):
    """真谐振 = 通过端凹陷（比 95 分位的基线低 ≥ dip_db）且下载端 ±0.3 nm 内有峰（比 ±3 nm 的局部中位数高 ≥ peak_db）。
    只有通过端凹陷、下载端无峰的（例：光栅耦合器带边的数值毛刺）不算，记进 unaligned_dips_nm。"""
    import numpy as np
    lam, t, d = np.asarray(lam_nm, float), np.asarray(through_db, float), np.asarray(drop_db, float)
    base = float(np.percentile(t, 95))
    cand = [i for i in range(1, len(t) - 1) if t[i] < t[i - 1] and t[i] <= t[i + 1] and t[i] <= base - dip_db]
    dips, other = [], []
    for i in cand:
        near, wide = abs(lam - lam[i]) <= 0.3, abs(lam - lam[i]) <= 3.0
        (dips if float(d[near].max()) >= float(np.median(d[wide])) + peak_db else other).append(float(lam[i]))
    return {"dips_nm": dips, "unaligned_dips_nm": other, "spacing_nm": [round(b - a, 3) for a, b in zip(dips, dips[1:])],
            "depth_db": round(base - max(float(t[np.argmin(abs(lam - x))]) for x in dips), 2) if dips else 0.0}


def check_resonances(res, min_count=8, depth_db=15.0, fsr=(7.0, 9.5)):
    """返回不满足项的文字列表。"""
    bad = []
    if len(res["dips_nm"]) < min_count:
        bad.append("only %d through-port dips align with drop-port peaks (need >= %d)" % (len(res["dips_nm"]), min_count))
    if res["dips_nm"] and res["depth_db"] < depth_db:
        bad.append("the shallowest dip is only %.1f dB (need >= %g)" % (res["depth_db"], depth_db))
    out = [s for s in res["spacing_nm"] if not fsr[0] <= s <= fsr[1]]
    if out:
        bad.append("resonance spacing out of range %s (need %g-%g nm)" % (out, fsr[0], fsr[1]))
    return bad


def self_test_judge():
    """判定函数自检：平坦谱与错误间隔必须被判不过，合成的环谱必须被判过（防判据形同虚设）。"""
    import numpy as np
    lam = np.linspace(1499, 1601, 5000)
    flat = np.full_like(lam, -5.0)
    assert check_resonances(find_resonances(lam, flat, flat)), "flat spectrum was judged to pass"
    res = lambda period: -5 - 40 / (1 + ((lam - 1503.8 - period * np.round((lam - 1503.8) / period)) / 0.15) ** 2)  # noqa: E731
    drop = lambda period: -45 + 40 / (1 + ((lam - 1503.8 - period * np.round((lam - 1503.8) / period)) / 0.15) ** 2)  # noqa: E731
    assert not check_resonances(find_resonances(lam, res(8.2), drop(8.2))), "synthetic ring spectrum was judged to fail"
    assert check_resonances(find_resonances(lam, res(3.0), drop(3.0))), "3 nm spacing was judged to pass"
    assert check_resonances(find_resonances(lam, res(8.2), np.full_like(lam, -45.0))), "missing drop-port peak was judged to pass"


def stage(run_dir, name, *args):
    """走环节驱动（界面 / Agent 调的同一条路径）：pic/common/siepic_<name>.py --run <运行目录>。返回 (退出码, 输出, 该环节目录下的 JSON 读取函数)。"""
    env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "HOME": run_dir, "TMPDIR": run_dir, "LANG": "C.UTF-8", "PYTHONNOUSERSITE": "1",
           "QT_QPA_PLATFORM": "offscreen", "EPDA_SIEPIC_PYTHON": PY}
    r = subprocess.run([sys.executable, os.path.join(ROOT, "pic", "common", "siepic_%s.py" % name), "--run", run_dir] + list(args),
                       env=env, capture_output=True, text=True, cwd=run_dir, timeout=900)
    if r.returncode:
        raise AssertionError("siepic_%s exit code %d: %s" % (name, r.returncode, (r.stderr or r.stdout)[-500:]))

    def load(fn):
        with open(os.path.join(run_dir, "siepic_" + name, fn), encoding="utf-8") as f:
            return json.load(f)
    return load


def run_chain(work):
    fails = []

    def ok(cond, msg, detail=None):
        print("%s  %s%s" % ("PASS" if cond else "FAIL", msg, "" if cond or detail is None else "  → %s" % (detail,)))
        if not cond:
            fails.append(msg)

    gds = os.path.join(work, "ring.gds")
    env = {"PATH": os.environ.get("PATH", ""), "HOME": work, "PYTHONNOUSERSITE": "1", "PIP_NO_INDEX": "1", "QT_QPA_PLATFORM": "offscreen"}
    r = subprocess.run([PY, os.path.join(SIEPIC, "example_ring.py"), gds], env=env, capture_output=True, text=True, cwd=work, timeout=600)
    ok(r.returncode == 0 and os.path.isfile(gds), "example_ring.py produces the layout", (r.stderr or r.stdout)[-300:])
    if fails:
        return fails

    d = stage(work, "drc", "--gds", "ring.gds")("drc.json")
    ok(d["violations_total"] == 0 and d["rules_total"] > 0, "drc: 0 violations, %d rules" % d["rules_total"], d["by_rule"])

    v = stage(work, "verify", "--gds", "ring.gds")("verify.json")
    ok(v["errors_total"] == 0 and v["connectivity_ok"], "verify: 0 errors and connected", v["by_category"])
    ok(v["components"] == 10, "verify: 10 components (actual %d)" % v["components"], v["component_names"])

    n = stage(work, "netlist", "--gds", "ring.gds")("netlist.json")
    ok(n["n_components"] == 10 and not n["offprocess_components"], "netlist: 10 components, none off-process", n["offprocess_components"])
    ok(len(n["wg_lengths_um"]) == 4 and n["total_wg_length_um"] > 0, "netlist: 4 waveguides, total length %.1f um" % n["total_wg_length_um"])

    s = stage(work, "sim")("sparams.json")   # 网表取同一运行 netlist 环节的产出
    ok(s["n_ports"] == 4 and s["n_points"] >= 1000, "sim: 4 ports, %d points, %s nm" % (s["n_points"], s["wavelength_range_nm"]))
    ok(THROUGH in s["pairs"] and DROP in s["pairs"], "sim: has %s and %s" % (THROUGH, DROP))
    if THROUGH in s["pairs"] and DROP in s["pairs"]:
        res = find_resonances(s["wavelength_nm"], s["pairs"][THROUGH]["t_db"], s["pairs"][DROP]["t_db"])
        bad = check_resonances(res)
        ok(not bad, "sim: %d resonances (%.1f-%.1f nm), shallowest dip %.1f dB, spacing %.2f-%.2f nm; dips not counted %s" % (len(res["dips_nm"]), res["dips_nm"][0] if res["dips_nm"] else 0, res["dips_nm"][-1] if res["dips_nm"] else 0, res["depth_db"], min(res["spacing_nm"] or [0]), max(res["spacing_nm"] or [0]), [round(x, 2) for x in res["unaligned_dips_nm"]]), bad)
    return fails


def main():
    self_test_judge()
    print("PASS  criteria self-check (flat spectrum / wrong spacing / no drop peak are all judged to fail)")
    miss = preflight()
    if miss:
        print("Environment not satisfied (this smoke test never SKIPs):\n  - " + "\n  - ".join(miss), file=sys.stderr)
        return 2
    work = tempfile.mkdtemp(prefix="ce-ring-smoke-")
    try:
        fails = run_chain(work)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print("\n%s" % ("All passed" if not fails else "%d failed: %s" % (len(fails), "; ".join(fails))))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
