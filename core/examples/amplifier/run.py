#!/usr/bin/env python3
"""Single-stage common-source amplifier example: SPICE netlist -> ngspice batch run -> metrics -> pass/fail.

    python3 examples/amplifier/run.py --out /tmp/amp-run --target-gain-db 14 --target-bw-mhz 10
    python3 examples/amplifier/run.py --out /tmp/amp-run --w-um 20 --rload-kohm 5 --cload-pf 2

Circuit: NMOS (ngspice built-in level-1 model, no PDK) + resistor load, resistor-divider bias, load capacitor.
Metrics: DC (low-frequency) gain in dB, -3 dB bandwidth, unity-gain frequency, static power.
With --target-gain-db / --target-bw-mhz the metrics are checked against the targets (pass/fail with margins).

Outputs in the run directory: amp.cir (netlist), sim.log (raw ngspice output), ac.dat (AC sweep), report.json.
The registry stage `amplifier` uses --run <run directory>: outputs go to <run>/amplifier/ together with stage.json.

Exit codes: 0 the simulation ran (the pass/fail verdict is in report.json, a "fail" verdict is still exit 0);
1 the simulation or its parsing failed; 2 ngspice is not installed (nothing is simulated, no result is written);
64 invalid parameters or usage.
"""
import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import amp_lib as A  # noqa: E402

EXIT_MISSING_DEP, EXIT_USAGE = 2, 64


class Parser(argparse.ArgumentParser):
    def error(self, message):       # argparse 缺省退出码 2 与「缺依赖」冲突，改成 64
        self.print_usage(sys.stderr)
        print("amplifier: %s" % message, file=sys.stderr)
        raise SystemExit(EXIT_USAGE)


def build_parser():
    ap = Parser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    flag = {"supply_v": "--supply-v", "vbias_v": "--vbias-v", "w_um": "--w-um", "l_um": "--l-um", "rload_kohm": "--rload-kohm", "cload_pf": "--cload-pf"}
    helps = {"supply_v": "supply voltage", "vbias_v": "gate DC bias set by the R1/R2 divider", "w_um": "NMOS width", "l_um": "NMOS length",
             "rload_kohm": "load resistor", "cload_pf": "load capacitor"}
    for k, f in flag.items():
        d, lo, hi, u = A.PARAMS[k]
        ap.add_argument(f, dest=k, type=float, help="%s, %g ... %g %s (default %g)" % (helps[k], lo, hi, u, d))
    ap.add_argument("--target-gain-db", dest="target_gain_db", type=float, help="required DC gain in dB (pass when the measured gain is >= target)")
    ap.add_argument("--target-bw-mhz", dest="target_bw_mhz", type=float, help="required -3 dB bandwidth in MHz (pass when the measured bandwidth is >= target)")
    ap.add_argument("--out", default="amplifier-run", help="run directory for the outputs (default %(default)s)")
    ap.add_argument("--run", help="flow run directory: outputs go to <RUN>/amplifier/ and stage.json is written (registry stage amplifier); --out is ignored")
    return ap


def main(argv=None):
    a = build_parser().parse_args(argv)
    given = {k: getattr(a, k) for k in list(A.PARAMS) + list(A.TARGETS) if getattr(a, k) is not None}
    try:
        p = A.check_params(given)
    except A.AmpError as e:
        print("amplifier: invalid parameter: %s" % e, file=sys.stderr)
        return EXIT_USAGE
    if not A.ngspice_path():
        print("amplifier: missing dependency: the ngspice executable is not on PATH "
              "(Debian / Ubuntu: apt-get install ngspice). Nothing was simulated.", file=sys.stderr)
        return EXIT_MISSING_DEP
    if a.run:
        return run_registered(a, given)
    return simulate_and_print(given, a.out)


def simulate_and_print(given, outdir):
    try:
        rep = A.simulate(given, outdir)
    except A.MissingDependency as e:
        print("amplifier: missing dependency: %s" % e, file=sys.stderr)
        return EXIT_MISSING_DEP
    except A.AmpError as e:
        print("amplifier: failed: %s" % e, file=sys.stderr)
        return 1
    print_summary(rep, outdir)
    return 0


def print_summary(rep, outdir):
    m = rep["metrics"]
    f = lambda v, s: "n/a" if v is None else s % v
    print("DC gain          %s dB" % f(m["dc_gain_db"], "%.2f"))
    print("-3 dB bandwidth  %s MHz" % f(None if m["bw_3db_hz"] is None else m["bw_3db_hz"] / 1e6, "%.3f"))
    print("unity-gain freq  %s MHz" % f(None if m["unity_gain_hz"] is None else m["unity_gain_hz"] / 1e6, "%.3f"))
    print("static power     %.2f uW" % (m["power_w"] * 1e6))
    for c in rep["checks"]:
        print("check %-9s target %g %s, measured %s, margin %s -> %s" % (
            c["name"], c["target"], c["unit"], f(c["value"], "%.3f"), f(c["margin"], "%+.3f"), "pass" if c["pass"] else "FAIL"))
    for w in rep["warnings"]:
        print("warning: " + w)
    print("verdict: %s" % rep["verdict"])
    print("report: %s" % os.path.join(outdir, A.REPORT))


def run_registered(a, given):
    """注册表环节 amplifier：整个仿真记成 <RUN>/amplifier 一个环节（stage.json、指标、产物清单）。"""
    sys.path.insert(0, os.path.join(HERE, "..", "..", "scripts", "common"))
    import runlog
    run = runlog.Run.open(a.run, name="amplifier", target="analog/amplifier")
    try:
        with run.stage("amplifier", params=given) as st:
            rep = A.simulate(given, st.dir)
            m = rep["metrics"]
            st.metrics.update(
                dc_gain_db=m["dc_gain_db"], bw_3db_mhz=None if m["bw_3db_hz"] is None else m["bw_3db_hz"] / 1e6,
                unity_gain_mhz=None if m["unity_gain_hz"] is None else m["unity_gain_hz"] / 1e6, power_uw=m["power_w"] * 1e6,
                region=rep["operating_point"]["region"], verdict=rep["verdict"], constraints_met=rep["constraints_met"])
            print_summary(rep, st.dir)
            st.scan()
    except runlog.StageRefused as e:
        raise e.exit()
    except A.MissingDependency as e:
        print("amplifier: missing dependency: %s" % e, file=sys.stderr)
        return EXIT_MISSING_DEP
    except A.AmpError as e:
        print("amplifier: failed: %s" % e, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
