#!/usr/bin/env python3
"""synth 环节的测试：`python3 examples/sequencer/test_synth.py`。

需要 yosys（或 yowasp-yosys）与 iverilog（完整流程要跑 rtl 环节）。
缺少其一：打印原因并退出 2（环境不满足，不当作通过，也不 SKIP 成 0），与 test/common/ce_ring_smoke.py 的约定一致。
"缺 yosys 时 synth 环节必须明确失败、不留 synth.json"这一条不依赖真 yosys，由 unittest 直接覆盖。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import seqflow as F  # noqa: E402

RUN = os.path.join(HERE, "run.py")


def cli(*args, env=None):
    e = dict(os.environ, **(env or {}))
    return subprocess.run([sys.executable, RUN] + list(args), capture_output=True, text=True, timeout=900, env=e)


def load(run, rel):
    with open(os.path.join(run, rel), encoding="utf-8") as f:
        return json.load(f)


class SynthNoYosys(unittest.TestCase):
    """yosys 缺失：明确失败并写明原因，不给假结果。"""

    def test_fails_loudly(self):
        tmp = tempfile.mkdtemp(prefix="seq-synth-no-")
        try:
            run = os.path.join(tmp, "r")
            self.assertEqual(cli("--out", run, "--stages", "dse,config,export").returncode, 0)
            r = cli("--out", run, "--stages", "synth", env=dict(PATH="/nonexistent", YOSYS=os.path.join(tmp, "none")))
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("yosys is missing", r.stderr)
            self.assertNotIn("Traceback", r.stderr)
            st = load(run, "synth/stage.json")
            self.assertEqual(st["status"], "failed")
            self.assertIn("yosys", st["error"])
            self.assertFalse(os.path.exists(os.path.join(run, "synth", "synth.json")))
            self.assertEqual(cli("--out", run, "--stages", "report", "--force").returncode, 0)
            rep = load(run, "report/report.json")
            self.assertNotIn("synth", rep)
            self.assertIn("synth", rep["not_covered"])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


@unittest.skipUnless(F.find_yosys() and shutil.which("iverilog"), "没有 yosys 或 iverilog")
class SynthFlow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="seq-synth-")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def synth(self, n):
        run = os.path.join(self.tmp, "n%d" % n)
        r = cli("--channels", str(n), "--out", run, "--synth")
        self.assertEqual(r.returncode, 0, r.stdout[-600:] + r.stderr[-600:])
        return run, load(run, "synth/synth.json")

    def test_default_four_channels(self):
        run, s = self.synth(4)
        self.assertEqual(s["top"], "stagger_seq_cfg")
        self.assertGreater(s["cells_total"], 0)
        self.assertEqual(s["cells_total"], sum(s["cells_by_type"].values()))
        self.assertEqual(s["cells_total"], s["flip_flops"] + s["comb_cells"])
        self.assertGreater(s["flip_flops"], 0)
        self.assertGreater(s["logic_depth"], 0)
        self.assertFalse([k for k in s["cells_by_type"] if "scopeinfo" in k])
        for f in ("netlist.v", "stat.json", "yosys.log", "synth.ys"):
            self.assertTrue(os.path.isfile(os.path.join(run, "synth", f)), f)
        rep = load(run, "report/report.json")
        self.assertIs(rep["constraints_met"], True)
        self.assertEqual(rep["synth"]["cells_total"], s["cells_total"])
        self.assertNotIn("synth", rep["not_covered"])
        self.assertEqual(load(run, "synth/stage.json")["status"], "ok")

    def test_area_grows_with_channels(self):
        _, a = self.synth(2)
        _, b = self.synth(8)
        self.assertLess(a["cells_total"], b["cells_total"])

    def test_stale_synth_not_reported(self):
        run, _ = self.synth(4)
        self.assertEqual(cli("--out", run, "--stages", "config,report", "--div", "20", "--force").returncode, 0)
        rep = load(run, "report/report.json")
        self.assertNotIn("synth", rep)
        self.assertIn("synth", rep["stale"])


if __name__ == "__main__":
    if not F.find_yosys():
        print("环境不满足：没有 yosys（PATH 里无 yosys / yowasp-yosys，YOSYS 未设置）。安装：apt-get install yosys 或 pip install yowasp-yosys", file=sys.stderr)
        sys.exit(2)
    if not shutil.which("iverilog"):
        print("环境不满足：没有 iverilog", file=sys.stderr)
        sys.exit(2)
    unittest.main()
