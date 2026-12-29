#!/usr/bin/env python3
"""放大器示例的测试：`python3 examples/amplifier/test_amplifier.py`。

需要 ngspice：没有时仿真类用例失败（不跳过），只有「缺 ngspice 时退出码 2」这一条不依赖它。

容差依据：被测量（ngspice）和手算（amp_lib.hand_calc 的平方律 + 沟道长度调制小信号公式）描述的是同一个 level-1 模型，
所以差只来自数值方法：
- 增益：ngspice 工作点的相对容差 reltol = 1e-3 带来的偏差远小于 0.01 dB；实测差约 0.0002 dB。容差取 0.05 dB。
- 带宽 / 单位增益频率：AC 扫描每十倍频 50 点，增益曲线在对数频率上线性插值，弦误差约 0.2 %（实测 0.23 %）。容差取 1 %。
- 工作点电流、静态功耗：直接来自 .op，相对容差 reltol = 1e-3；容差取 0.5 %。
"""
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
import amp_lib as A  # noqa: E402

RUN = os.path.join(HERE, "run.py")
GAIN_TOL_DB, BW_TOL, POWER_TOL = 0.05, 0.01, 0.005

# 都落在饱和区的几组参数：缺省、更宽的管子、更小的负载电阻与更大的电容、较高电源
DESIGNS = [
    {},
    {"w_um": 40.0, "l_um": 2.0, "rload_kohm": 4.7, "cload_pf": 5.0, "vbias_v": 0.85},
    {"supply_v": 3.3, "vbias_v": 0.9, "w_um": 4.0, "l_um": 1.0, "rload_kohm": 20.0, "cload_pf": 0.5},
    {"supply_v": 1.2, "vbias_v": 0.7, "w_um": 2.0, "l_um": 0.5, "rload_kohm": 30.0, "cload_pf": 0.1},
]


def flags(**kw):
    out = []
    for k, v in kw.items():
        out += ["--" + k.replace("_", "-"), str(v)]
    return out


def cli(*args, env=None):
    e = dict(os.environ)
    if env is not None:
        e = env
    return subprocess.run([sys.executable, RUN] + list(args), capture_output=True, text=True, timeout=300, env=e)


def load(d, name="report.json"):
    with open(os.path.join(d, name), encoding="utf-8") as f:
        return json.load(f)


class NeedsNgspice(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which("ngspice"):
            raise AssertionError("ngspice is not installed (apt-get install ngspice); the amplifier tests do not skip")
        cls.tmp = tempfile.mkdtemp(prefix="amp-ex-")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def out(self, name):
        return os.path.join(self.tmp, name)


class MissingNgspice(unittest.TestCase):
    def test_exit_code_2_and_nothing_written(self):
        empty = tempfile.mkdtemp(prefix="amp-nopath-")
        out = os.path.join(empty, "o")
        try:
            r = cli("--out", out, env={"PATH": empty, "PYTHONNOUSERSITE": "1"})
            self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
            self.assertIn("ngspice", r.stderr)
            self.assertFalse(os.path.exists(out), "no output directory, no fake result")
            r = cli("--run", os.path.join(empty, "run"), env={"PATH": empty, "PYTHONNOUSERSITE": "1"})
            self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
            self.assertFalse(os.path.exists(os.path.join(empty, "run", "amplifier")))
        finally:
            shutil.rmtree(empty, ignore_errors=True)

    def test_library_raises_missing_dependency(self):
        old = os.environ["PATH"]
        os.environ["PATH"] = tempfile.gettempdir() + os.sep + "no-such-dir"
        try:
            with self.assertRaises(A.MissingDependency):
                A.simulate({}, os.path.join(tempfile.gettempdir(), "amp-never"))
        finally:
            os.environ["PATH"] = old


class Metrics(NeedsNgspice):
    def test_against_hand_calc(self):
        for i, d in enumerate(DESIGNS):
            with self.subTest(design=d):
                rep = A.simulate(d, self.out("hand%d" % i))
                hc = A.hand_calc(rep["params"])
                self.assertTrue(hc["valid"], hc)
                self.assertEqual(rep["operating_point"]["region"], "saturation")
                m = rep["metrics"]
                self.assertLess(abs(m["dc_gain_db"] - hc["dc_gain_db"]), GAIN_TOL_DB)
                self.assertLess(abs(m["bw_3db_hz"] / hc["bw_3db_hz"] - 1), BW_TOL)
                self.assertLess(abs(m["unity_gain_hz"] / hc["unity_gain_hz"] - 1), BW_TOL)
                self.assertLess(abs(m["power_w"] / hc["power_w"] - 1), POWER_TOL)
                self.assertLess(abs(rep["operating_point"]["id_a"] / hc["id_a"] - 1), POWER_TOL)
                # 单极点：增益带宽积 = 单位增益频率附近的 A0·f3dB（A0 >> 1 时），这里按精确式 f3dB·sqrt(A0² - 1) 对照
                a0 = 10 ** (m["dc_gain_db"] / 20)
                self.assertLess(abs(m["unity_gain_hz"] / (m["bw_3db_hz"] * math.sqrt(a0 * a0 - 1)) - 1), 2 * BW_TOL)

    def test_known_numbers_default_design(self):
        """缺省设计的手算数字写死（不经 hand_calc）：Vov = 0.3 V，K = 90 uA，Id = 93.88 uA，gm = 0.626 mS，ro = 222 kohm。"""
        rep = A.simulate({}, self.out("known"))
        self.assertAlmostEqual(rep["metrics"]["dc_gain_db"], 15.55, delta=0.05)
        self.assertAlmostEqual(rep["metrics"]["bw_3db_hz"] / 1e6, 16.6, delta=0.2)
        self.assertAlmostEqual(rep["metrics"]["power_w"] * 1e6, 172.2, delta=1.0)

    def test_bandwidth_scales_inversely_with_load_capacitance(self):
        a = A.simulate({"cload_pf": 1.0}, self.out("c1"))["metrics"]["bw_3db_hz"]
        b = A.simulate({"cload_pf": 4.0}, self.out("c4"))["metrics"]["bw_3db_hz"]
        self.assertLess(abs(a / b - 4.0), 4.0 * 2 * BW_TOL)

    def test_gain_grows_with_load_resistance(self):
        lo = A.simulate({"rload_kohm": 5.0, "w_um": 10.0}, self.out("r5"))["metrics"]["dc_gain_db"]
        hi = A.simulate({"rload_kohm": 10.0, "w_um": 10.0}, self.out("r10"))["metrics"]["dc_gain_db"]
        self.assertGreater(hi, lo + 2.0)

    def test_triode_is_flagged_not_hidden(self):
        rep = A.simulate({"vbias_v": 1.2, "rload_kohm": 20.0}, self.out("triode"))
        self.assertEqual(rep["operating_point"]["region"], "triode")
        self.assertFalse(rep["hand_calc"]["valid"])
        self.assertTrue(any("triode" in w for w in rep["warnings"]))

    def test_cutoff_has_no_unity_gain_frequency(self):
        rep = A.simulate({"vbias_v": 0.3}, self.out("cutoff"))
        self.assertEqual(rep["operating_point"]["region"], "cutoff")
        self.assertIsNone(rep["metrics"]["unity_gain_hz"])


class Verdict(NeedsNgspice):
    def test_pass_and_both_fail_directions(self):
        base = A.simulate({}, self.out("base"))["metrics"]
        g, bw = base["dc_gain_db"], base["bw_3db_hz"] / 1e6

        def run(name, tg, tb):
            d = self.out(name)
            r = cli("--out", d, *flags(target_gain_db=tg, target_bw_mhz=tb))
            self.assertEqual(r.returncode, 0, r.stderr)       # 判定为 fail 也是退出码 0（仿真本身成功）
            return load(d)

        ok = run("ok", g - 1.0, bw * 0.9)
        self.assertEqual((ok["verdict"], ok["pass"], ok["constraints_met"]), ("pass", True, True))
        ck = {c["name"]: c for c in ok["checks"]}
        self.assertAlmostEqual(ck["gain"]["margin"], 1.0, places=3)
        self.assertAlmostEqual(ck["bandwidth"]["margin"], bw * 0.1, delta=bw * 0.001)

        gain_fail = run("gf", g + 1.0, bw * 0.9)
        self.assertEqual((gain_fail["verdict"], gain_fail["pass"]), ("fail", False))
        ck = {c["name"]: c for c in gain_fail["checks"]}
        self.assertFalse(ck["gain"]["pass"])
        self.assertTrue(ck["bandwidth"]["pass"])
        self.assertAlmostEqual(ck["gain"]["margin"], -1.0, places=3)

        bw_fail = run("bf", g - 1.0, bw * 1.1)
        self.assertEqual((bw_fail["verdict"], bw_fail["pass"]), ("fail", False))
        ck = {c["name"]: c for c in bw_fail["checks"]}
        self.assertTrue(ck["gain"]["pass"])
        self.assertFalse(ck["bandwidth"]["pass"])
        self.assertLess(ck["bandwidth"]["margin"], 0)

    def test_single_target_and_no_target(self):
        d = self.out("one")
        self.assertEqual(cli("--out", d, *flags(target_gain_db=10)).returncode, 0)
        rep = load(d)
        self.assertEqual([c["name"] for c in rep["checks"]], ["gain"])
        self.assertEqual(rep["verdict"], "pass")
        d = self.out("none")
        self.assertEqual(cli("--out", d).returncode, 0)
        rep = load(d)
        self.assertEqual((rep["verdict"], rep["pass"], rep["checks"]), ("not_evaluated", None, []))

    def test_judge_boundary_is_inclusive(self):
        m = {"dc_gain_db": 12.0, "bw_3db_hz": 5e6}
        p = {"target_gain_db": 12.0, "target_bw_mhz": 5.0}
        self.assertTrue(A.judge(m, p)["pass"])
        self.assertFalse(A.judge(m, dict(p, target_bw_mhz=5.0001))["pass"])
        self.assertFalse(A.judge({"dc_gain_db": 12.0, "bw_3db_hz": None}, p)["pass"])


class Netlist(NeedsNgspice):
    def test_parameters_come_from_the_input(self):
        d = self.out("nl")
        r = cli("--out", d, *flags(supply_v=2.5, vbias_v=0.75, w_um=33, l_um=1.5, rload_kohm=7.5, cload_pf=2.2))
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(os.path.join(d, "amp.cir"), encoding="utf-8") as f:
            cards = {l.split()[0]: l.split() for l in f.read().splitlines() if l and l[0] not in "*." }
        self.assertEqual(float(cards["vdd"][4]), 2.5)
        self.assertAlmostEqual(float(cards["rd"][3]), 7500.0)
        self.assertIn("w=33u", cards["m1"])
        self.assertIn("l=1.5u", cards["m1"])
        self.assertEqual(cards["cl"][3], "2.2p")
        r1, r2 = float(cards["r1"][3]), float(cards["r2"][3])
        self.assertAlmostEqual(2.5 * r2 / (r1 + r2), 0.75, places=6)        # 分压比给出 vbias
        rep = load(d)
        self.assertAlmostEqual(rep["operating_point"]["vgate_v"], 0.75, places=4)   # 仿真出来的栅压确实是它
        self.assertEqual(rep["params"]["supply_v"], 2.5)
        self.assertTrue(os.path.getsize(os.path.join(d, "sim.log")) > 0)
        with open(os.path.join(d, "amp.cir"), encoding="utf-8") as f:
            text = f.read()
        self.assertIn("level=1", text)
        self.assertNotIn(".lib", text)        # 不引用任何 PDK 库

    def test_different_inputs_give_different_netlists(self):
        a, b = A.netlist(A.check_params({})), A.netlist(A.check_params({"w_um": 20.0}))
        self.assertNotEqual(a, b)


class Rejects(NeedsNgspice):
    def test_invalid_parameters_are_rejected_before_simulating(self):
        bad = [flags(w_um=0), flags(w_um=-1), flags(l_um=0.01), flags(supply_v=0.5), flags(supply_v=9), flags(rload_kohm=0),
               flags(cload_pf=1e6), flags(supply_v="nan"), flags(w_um="inf"), flags(w_um="abc"), flags(vbias_v=3.0, supply_v=1.8),
               flags(target_bw_mhz=0), flags(target_gain_db=500)]
        for i, args in enumerate(bad):
            with self.subTest(args=args):
                d = self.out("bad%d" % i)
                r = cli("--out", d, *args)
                self.assertEqual(r.returncode, 64, r.stdout + r.stderr)
                self.assertFalse(os.path.exists(os.path.join(d, "amp.cir")), "rejected before any netlist is written")
        with self.assertRaises(A.AmpError):
            A.check_params({"w_um": True})
        with self.assertRaises(A.AmpError):
            A.check_params({"rload_kohm": "10"})


class Registered(NeedsNgspice):
    def test_run_mode_writes_stage_json(self):
        run = self.out("flowrun")
        r = cli("--run", run, *flags(target_gain_db=12, target_bw_mhz=10))
        self.assertEqual(r.returncode, 0, r.stderr)
        st = load(os.path.join(run, "amplifier"), "stage.json")
        self.assertEqual(st["status"], "ok")
        self.assertIs(st["metrics"]["constraints_met"], True)
        self.assertEqual(st["metrics"]["verdict"], "pass")
        self.assertAlmostEqual(st["metrics"]["dc_gain_db"], 15.55, delta=0.05)
        names = {a["path"] for a in st["artifacts"]}
        self.assertTrue({"report.json", "amp.cir", "sim.log", "ac.dat"} <= names, names)

    def test_registry_ranges_match_the_library(self):
        path = os.path.join(ROOT, "scripts", "common", "flow-stages.json")
        self.assertTrue(os.path.isfile(path), path)
        with open(path, encoding="utf-8") as f:
            st = next(s for s in json.load(f)["stages"] if s["id"] == "amplifier")
        params = st["params_schema"]["params"]
        self.assertEqual(set(params), set(A.PARAMS) | set(A.TARGETS))
        for k, (d, lo, hi, u) in A.PARAMS.items():
            self.assertEqual((params[k]["minimum"], params[k]["maximum"]), (lo, hi), k)
        for k, (lo, hi, u) in A.TARGETS.items():
            self.assertEqual((params[k]["minimum"], params[k]["maximum"]), (lo, hi), k)
        text = open(RUN, encoding="utf-8").read()
        for k, p in params.items():
            self.assertIn('"%s"' % p["flag"], text, k)


if __name__ == "__main__":
    unittest.main(verbosity=1)
