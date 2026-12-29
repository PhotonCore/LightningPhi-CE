#!/usr/bin/env python3
"""序列发生器示例的测试：`python3 examples/sequencer/test_sequencer.py`（需要 iverilog，没有则整体跳过并退出 0）。"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import seq_check as C  # noqa: E402
import seq_model as Q  # noqa: E402
import seqflow as F  # noqa: E402

RUN = os.path.join(HERE, "run.py")


def cli(*args):
    return subprocess.run([sys.executable, RUN] + list(args), capture_output=True, text=True, timeout=600)


def load(run, rel):
    with open(os.path.join(run, rel), encoding="utf-8") as f:
        return json.load(f)


@unittest.skipUnless(shutil.which("iverilog"), "没有 iverilog")
class SequencerFlow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="seq-ex-")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def out(self, name):
        return os.path.join(self.tmp, name)

    def test_default_four_channels(self):
        run = self.out("deep-" + "x" * 120)       # 长路径：测试台的文件名寄存器只有 128 字节
        r = cli("--out", run)
        self.assertEqual(r.returncode, 0, r.stdout[-600:] + r.stderr[-600:])
        rep = load(run, "report/report.json")
        self.assertEqual(rep["channels"], 4)
        self.assertIs(rep["constraints_met"], True)
        self.assertEqual(rep["missing"], [])
        rtl = load(run, "rtl/rtl.json")
        self.assertTrue(rtl["matches_model"] and rtl["reached_all_on"] and rtl["returned_idle"])
        with open(os.path.join(run, "rtl", F.VCD), encoding="utf-8") as f:
            vcd = f.read()
        ids = {m.split()[4]: m.split()[3] for m in vcd.splitlines() if m.startswith("$var ")}
        self.assertTrue({"en", "run_a", "up_ok", "idle"} <= set(ids))
        self.assertIn("b1111 %s" % ids["en"], vcd)
        sv = os.path.join(run, "export", "core.sv")
        # 输出写到临时目录里的文件：iverilog 以 root 运行时会重建 -o 指定的路径，指向 /dev/null 会把它的权限改掉
        c = subprocess.run(["iverilog", "-g2012", "-o", self.out("elab.vvp"), "-s", "stagger_seq_cfg", sv], capture_output=True, text=True)
        self.assertEqual(c.returncode, 0, c.stderr[-500:])
        with open(sv, encoding="utf-8") as f:
            self.assertIn(".N(4)", f.read())
        for s in F.STAGES:
            self.assertEqual(load(run, s + "/stage.json")["status"], "ok", s)

    def test_channels_2_and_8(self):
        for n in (2, 8):
            run = self.out("n%d" % n)
            r = cli("--channels", str(n), "--out", run)
            self.assertEqual(r.returncode, 0, "%d 通道：%s" % (n, r.stdout[-600:] + r.stderr[-600:]))
            rep = load(run, "report/report.json")
            self.assertEqual((rep["channels"], rep["constraints_met"]), (n, True))
            with open(os.path.join(run, "export", "core.sv"), encoding="utf-8") as f:
                self.assertIn(".N(%d)" % n, f.read())
            self.assertEqual(load(run, "sim/sim.json")["channels"], n)

    def test_channel_bounds(self):
        for n in ("0", "17"):
            r = cli("--channels", n, "--out", self.out("bad" + n))
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("channels must be", r.stderr)
            self.assertNotIn("Traceback", r.stderr)

    def test_one_run_one_design_point(self):
        run = self.out("fixed")
        self.assertEqual(cli("--channels", "4", "--out", run, "--stages", "config").returncode, 0)
        r = cli("--channels", "8", "--out", run, "--stages", "config", "--force")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("belongs to a single design point", r.stderr)

    def test_sim_needs_config(self):
        r = cli("--out", self.out("empty"), "--stages", "sim")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("run the config stage first", r.stderr)
        self.assertNotIn("Traceback", r.stderr)

    def test_unknown_stage(self):
        r = cli("--out", self.out("u"), "--stages", "place")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("unknown stage", r.stderr)

    def test_stale_results_not_judged(self):
        run = self.out("stale")
        self.assertEqual(cli("--out", run).returncode, 0)
        self.assertEqual(cli("--out", run, "--stages", "config", "--div", "20", "--force").returncode, 0)
        self.assertEqual(cli("--out", run, "--stages", "report", "--force").returncode, 0)
        rep = load(run, "report/report.json")
        self.assertEqual((rep["stale"], rep["missing"], rep["constraints_met"]), (["rtl"], ["rtl"], None))
        self.assertEqual(cli("--out", run, "--stages", "config,report", "--stagger-ticks", "4", "--force").returncode, 0)
        rep = load(run, "report/report.json")
        self.assertEqual((rep["stale"], rep["constraints_met"]), (["sim", "rtl"], None))

    def test_config_to_export_without_sim(self):
        run = self.out("ce")
        self.assertEqual(cli("--out", run, "--stages", "config,export").returncode, 0)
        self.assertTrue(os.path.isfile(os.path.join(run, "export", "core.sv")))
        self.assertFalse(os.path.isdir(os.path.join(run, "sim")))

    def test_rerun_skips_done(self):
        run = self.out("skip")
        self.assertEqual(cli("--out", run, "--stages", "dse,config").returncode, 0)
        r = cli("--out", run, "--stages", "dse,config")
        self.assertEqual(r.stdout.count("already done, skipped"), 2, r.stdout)


class Model(unittest.TestCase):
    def test_schedule_meets_constraints(self):
        for n in (1, 2, 4, 8, 16):
            for d in F.STAGGER_CHOICES:
                for kind in ("on", "off"):
                    s = Q.seq_schedule(n, kind, delta=d)
                    self.assertEqual(Q.check(s), [], (n, d, kind))
                    self.assertEqual(s["n"], n)

    def test_check_flags_violations(self):
        s = Q.seq_schedule(4, "on")
        s["bleed"] = (s["ramps"][0][0] + 1e-6, 0)
        self.assertTrue(any(v.startswith("R3") for v in Q.check(s)))
        s = Q.seq_schedule(4, "on", edge=0.5e-6)
        self.assertTrue(any(v.startswith("R1") for v in Q.check(s)))


@unittest.skipUnless(shutil.which("iverilog"), "没有 iverilog")
class CheckStandalone(unittest.TestCase):
    """seq_check.py 单独可用：RTL 与周期模型逐拍对拍；注入缺陷必须被抓到。"""

    def test_core_lockstep_and_mutants(self):
        work = tempfile.mkdtemp(prefix="seqchk-")
        try:
            for n, d in ((4, 2), (8, 1), (1, 2)):
                _, ok, bad, _, got = C.core_lockstep(work, n, d, 4000, 100 + n)
                self.assertTrue(ok, (n, d, bad))
                self.assertEqual(C.invariants(got), [])
            res = dict(C.mutation_check(work, cycles=4000, kinds=("top",)))
            self.assertTrue(res and all(res.values()), res)
        finally:
            shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    if not shutil.which("iverilog"):
        print("SKIP: 没有 iverilog")
        sys.exit(0)
    unittest.main()
