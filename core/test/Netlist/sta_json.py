#!/usr/bin/env python3
"""STA parameters and the structured sta.json: shared by `pnr`, Pro `synth` and Pro `place`.

Unit part (stdlib only, seconds): the six parameters in the registry (same names / meaning in the three stages, schema == sta_params),
defaults equal to what each stage hard-coded before (so a run that does not give them is unchanged), PDK corners, constraint text,
the sta.json builder against a fixture of real OpenSTA output (every number is checked against the text it was parsed from),
the failure convention (`status: "unavailable"` with a reason, never 0 / empty), pnr.json's reference to sta.json.
End-to-end part (needs a container runtime and the pinned ORFS image locally, STA_E2E=0 skips): the real OpenSTA on a toy
netlist - sta.json equals the text report, a shorter clock period moves the slack the right way by exactly the period change,
no clock / no constraints / no liberty give `unavailable`.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NL = os.path.join(ROOT, "scripts", "Netlist")
FIX = os.path.join(ROOT, "test", "Netlist", "fixtures")
sys.path.insert(0, NL)
sys.path.insert(0, os.path.join(NL, "yosys"))
sys.path.insert(0, os.path.join(NL, "pdk"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
import sta_params as S  # noqa: E402
import sta_json as J  # noqa: E402
import pnr as P  # noqa: E402
try:
    import synth as Y  # noqa: E402  (Pro stage; the community export has no synth.py: its checks are skipped, the pnr ones are not)
except ImportError:
    Y = None
import pdk as pdklib  # noqa: E402

FAILS = []
OPENROAD = "/OpenROAD-flow-scripts/tools/install/OpenROAD/bin/openroad"


def ok(cond, name, detail=""):
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- %s" % (detail,)))
    if not cond:
        FAILS.append(name)


def rd(p):
    return open(p, encoding="utf-8").read()


def raises(exc, fn, *a, **k):
    try:
        fn(*a, **k)
    except exc as e:
        return e
    return None


def check_registry():
    print("== registry")
    doc = json.load(open(os.path.join(ROOT, "scripts", "common", "flow-stages.json"), encoding="utf-8"))
    by = {s["id"]: s for s in doc["stages"]}
    want = S.schema_params()
    ok("pnr" in by, "pnr is a registered stage")
    for sid in [x for x in ("pnr", "synth", "place") if x in by]:
        ps = by[sid]["params_schema"]["params"]
        ok(all(ps.get(k) == v for k, v in want.items()), "%s: the six STA parameters are declared, text == sta_params.schema_params()" % sid)
        ok({"kind": "sta_result", "file": "sta.json"} in by[sid]["outputs"], "%s: sta.json is a declared output" % sid)
    ok("sta_result" in doc["artifacts"], "artifact kind sta_result is registered")
    ok({"kind": "sta_result", "file": "reports/6_sta.rpt"} in by["pnr"]["outputs"], "pnr: the OpenSTA text report is a declared output")
    flags = [v["flag"] for v in want.values()]
    ok(len(set(flags)) == len(flags), "flags are distinct")
    fl = rd(os.path.join(ROOT, "scripts", "flow.py"))
    ok(all(('"%s"' % f) in fl for f in flags), "flow.py takes every STA flag (synth / place)")
    ok("sequencer" in by and not any(k in by["sequencer"].get("params_schema", {}).get("params", {}) for k in want),
       "sequencer (yosys generic synthesis, not STA) gets no STA parameter and declares no sta.json")


def check_defaults():
    print("== defaults equal what the stages hard-coded")
    d = S.STAGE_DEFAULTS
    if Y is not None:
        ok(d["synth"]["clock_period_ns"] == Y.DEFAULT_CLOCK_NS and d["synth"]["clock_uncertainty_ns"] == Y.DEFAULT_UNCERTAINTY_NS, "synth: 10 ns / 0.3 ns = synth.py DEFAULT_*")
    ok(d["pnr"]["clock_period_ns"] == P.DEFAULTS["clock_period_ns"] == 10.0 and d["pnr"]["clock_uncertainty_ns"] == 0, "pnr: 10 ns, no uncertainty line")
    ok(d["place"]["clock_period_ns"] is None and d["place"]["clock_uncertainty_ns"] is None and d["place"]["io_delay_ns"] is None,
       "place: period / uncertainty / I-O are 'as in the synthesis SDC'")
    ok(all(d[s]["report_paths"] == 5 and d[s]["corner"] == "tt" and d[s]["io_delay_ns"] is None and d[s]["report_io_paths"] is False for s in d),
       "5 paths, tt, ports unconstrained, no I/O paths, in every stage")
    # nothing given -> no environment token / no flag: the scripts of a default run are the old scripts
    ok(S.env_tokens({}, "synth", "sky130hd") == [] and S.env_tokens({}, "place", "sky130hd") == [], "no parameter given -> no token")
    ok(S.env_tokens({"clock_period_ns": 4, "report_io_paths": True, "report_paths": 3, "corner": "tt"}, "place", "sky130hd")
       == ["STA_CLOCK_NS=4", "STA_CORNER=tt", "STA_PATH_COUNT=3", "STA_REPORT_IO=1"], "only the given parameters become tokens, in schema order")
    with tempfile.TemporaryDirectory() as t:
        job = {"top": "t", "params": P.normalize_params({})}
        sdc = P.constraints_sdc(job, ["clk"])
        ok(sdc == "create_clock -name clk -period 10 [get_ports {clk}]\n", "pnr: the default SDC is the old SDC, byte for byte", sdc)
        p = pdklib.load("sky130hd")
        if Y is not None:
            Y.write_sdc(os.path.join(t, "a.sdc"), "t", 10.0, 0.3, p)
            a = rd(os.path.join(t, "a.sdc"))
            ok("set_input_delay" not in a and Y.SDC_NO_IO in a and "set_clock_uncertainty 0.300" in a, "synth: the default SDC has the old text (no I/O constraint)")
            Y.write_sdc(os.path.join(t, "b.sdc"), "t", 10.0, 0.3, p, io_delay_ns=1.5)
            b = rd(os.path.join(t, "b.sdc"))
            ok("set_input_delay  -clock clk 1.500" in b and "set_output_delay -clock clk 1.500" in b, "synth: io_delay_ns adds port delays")
    job = {"top": "t", "params": P.normalize_params({"clock_uncertainty_ns": 0.25, "io_delay_ns": 1.0, "clock_period_ns": 4})}
    sdc = P.constraints_sdc(job, ["clk"])
    ok("-period 4" in sdc and "set_clock_uncertainty 0.25 [all_clocks]" in sdc and "set_input_delay 1 -clock clk [all_inputs -no_clocks]" in sdc and "set_output_delay 1 -clock clk" in sdc,
       "pnr: period / uncertainty / I-O delays reach the SDC", sdc)


def check_validation():
    print("== validation (ranges, PDK corners)")
    n = lambda **k: S.normalize(k, "pnr", "sky130hd")
    ok(n(report_paths=3)["report_paths"] == 3, "report_paths accepted")
    for bad in ({"clock_period_ns": 0}, {"clock_period_ns": -1}, {"clock_uncertainty_ns": -0.1}, {"report_paths": 0}, {"report_paths": 101},
                {"report_paths": 2.5}, {"io_delay_ns": -1}, {"report_io_paths": "yes"}, {"clock_period_ns": True}, {"nope": 1}):
        ok(raises(S.StaParamError, S.normalize, bad, "pnr", "sky130hd") is not None, "rejected: %s" % bad)
    ok(S.corners("sky130hd") and set(S.corners("sky130hd")) == {"tt"}, "sky130hd offers exactly the corners that have a liberty in the ORFS image (tt)")
    for pdk in ("sky130hd", "ics55-rvt"):
        e = raises(S.StaParamError, S.normalize, {"corner": "ss"}, "synth", pdk)
        ok(e is not None and "not available" in str(e), "%s: corner ss is not selectable" % pdk, e)
    ok(set(S.CORNERS_ALL) == set().union(*(set(S.corners(p)) for p in P.PDKS)), "schema enum = union of the corners of every pnr PDK")
    ok(S.normalize({}, "pnr", "gf180mcuD")["corner"] == "tt" and S.normalize({}, "pnr", "ihp-sg13g2")["corner"] == "tt",
       "the default corner is tt (gf180mcuD, ihp-sg13g2)")
    ok(set(S.corners("gf180mcuD")) == {"tt", "ff"} and S.normalize({"corner": "ff"}, "pnr", "gf180mcuD")["corner"] == "ff", "gf180mcuD offers tt and ff")
    ok(raises(S.StaParamError, S.normalize, {"corner": "ff"}, "pnr", "sky130hd") is not None, "sky130hd does not offer ff")
    ok(raises(S.StaParamError, S.normalize, {"corner": "ss"}, "pnr", "gf180mcuD") is not None, "gf180mcuD does not offer ss")
    import json as _j
    c = S.corners("gf180mcuD")
    ok(c["tt"]["orfs_corner"] == "BC" and c["tt"]["make_args"]["LIB_FILES"].startswith("$(TC_LIB_FILES)") and c["ff"]["orfs_corner"] == "BC" and not c["ff"].get("make_args") and (c["tt"]["temp_c"], c["tt"]["vdd"]) == (25, 5.0) and (c["ff"]["temp_c"], c["ff"]["vdd"]) == (-40, 5.5),
       "gf180mcuD corner table: tt = TC cells 25 C / 5.0 V on the BC physical set, ff = BC -40 C / 5.5 V")
    ok("liberty_source" in pdklib.load("gf180mcuD")["sta"] and pdklib.load("gf180mcuD")["sta"]["liberty_source"]["license"].startswith("Apache-2.0"),
       "gf180mcuD records the liberty source and licence")
    for corner, cm in (("tt", "BC"), ("ff", "BC")):
        job = {"pdk": "gf180mcuD", "top": "t", "inputs": [{"path": "a.v"}], "params": dict(P.normalize_params({}), corner=corner)}
        ok(("export CORNER = %s\n" % cm) in P.config_mk(job), "config.mk selects the ORFS corner %s for gf180 %s" % (cm, corner))
    jt = {"pdk": "gf180mcuD", "params": {"corner": "tt"}}
    ok("LIB_FILES=$(TC_LIB_FILES) $(ADDITIONAL_LIBS)" in P.corner_make_args(jt) and "VOLTAGE=$(TC_VOLTAGE)" in P.corner_make_args(jt), "tt: the make command line carries the TC liberty / voltage", P.corner_make_args(jt))
    with tempfile.TemporaryDirectory() as t_:
        open(os.path.join(t_, "a.v"), "w").write("module t(input clk); endmodule\n")
        for corner, want in (("tt", True), ("ff", False)):
            jj = P.make_job(os.path.join(t_, "j" + corner), [os.path.join(t_, "a.v")], "t", {"pdk": "gf180mcuD", "corner": corner}, pdk="gf180mcuD")
            for work in ("/work", P.SLURM_WORK):          # local-container / slurm-remote use the same script text with a different work path
                sc = P.orfs_script(jj, work)
                ok(("LIB_FILES=$(TC_LIB_FILES)" in sc) == want and (not want or sc.count("TC_LIB_FILES") >= 2),
                   "orfs_script (%s, gf180 %s): make_args %s reach the make targets and print-LIB_FILES" % (work, corner, "do" if want else "do not"))
    ok(P.corner_make_args({"pdk": "gf180mcuD", "params": {"corner": "ff"}}) == "" and P.corner_make_args({"pdk": "sky130hd", "params": {"corner": "tt"}}) == "", "ff / other PDKs: no extra make variable")
    job = {"pdk": "sky130hd", "top": "t", "inputs": [{"path": "a.v"}], "params": P.normalize_params({})}
    ok("CORNER" not in P.config_mk(job), "a PDK without orfs_corner gets no CORNER line")
    ok(J.corner_info("gf180mcuD", "tt") == {"temp_c": 25, "vdd": 5.0, "liberty": "gf180mcu_fd_sc_mcu9t5v0__tt_025C_5v00.lib.gz"}, "sta.json corner_info carries the real conditions")
    e = raises(P.JobRejected, P.normalize_params, {"corner": "ff"})
    ok(e is not None, "pnr job contract refuses an unsupported corner", e)
    r = P.normalize_params({"report_paths": 7, "io_delay_ns": 0.5})
    ok(r["report_paths"] == 7 and r["io_delay_ns"] == 0.5 and r["corner"] == "tt" and r["clock_period_ns"] == 10.0, "pnr.normalize_params carries the STA parameters")
    ok(P.normalize_params(r) == r, "normalize_params is idempotent (job.json is re-validated by the runner)")


def check_builder():
    print("== sta.json from OpenSTA text")
    raw = rd(os.path.join(FIX, "sta_raw_toy_io.txt"))
    params = S.normalize({"clock_period_ns": 4, "io_delay_ns": 1.0, "report_paths": 3, "report_io_paths": True}, "pnr", "sky130hd")
    d = J.build(raw, "pnr", "sky130hd", params, report="reports/6_sta.rpt", tool="t")
    ok(d["status"] == "ok" and d["reason"] is None and d["corner"] == "tt" and d["params"] == params, "ok result carries the corner and the parameters")
    text_setup = raw.split("@@PATHS setup")[1].split("@@END")[0]
    text_hold = raw.split("@@PATHS hold")[1].split("@@END")[0]
    # independent extraction from the text with plain regexes
    slacks = [float(x) for x in re.findall(r"^\s*(-?\d+\.\d+)\s+slack \(", text_setup, re.M)]
    ok([p["slack_ns"] for p in d["paths"]["setup"]] == slacks and len(slacks) == 3, "setup path slacks == the text report, in order", slacks)
    ok([p["slack_ns"] for p in d["paths"]["hold"]] == [float(x) for x in re.findall(r"^\s*(-?\d+\.\d+)\s+slack \(", text_hold, re.M)], "hold path slacks == the text report")
    ok(d["paths"]["setup"][0]["slack_ns"] == min(slacks) and abs(d["setup"]["worst_slack_ns"] - min(slacks)) < 0.0005, "worst setup slack == the first (worst) path, to the text's 3 digits")
    m = dict(re.findall(r"^@@METRIC (\S+) (\S+)", raw, re.M))
    ok(d["setup"]["worst_slack_ns"] == float(m["setup_worst_slack"]) and d["setup"]["tns_ns"] == float(m["setup_tns"]), "WNS / TNS come from the full-precision metrics")
    ok(d["setup"]["wns_ns"] == min(0.0, d["setup"]["worst_slack_ns"]), "WNS is min(0, worst slack): positive slack reports WNS 0 (OpenSTA report_wns convention)")
    ok(d["hold"] is not None and d["hold"]["worst_slack_ns"] == float(m["hold_worst_slack"]), "hold is reported separately from setup")
    c = d["clocks"][0]
    ok(c["name"] == "clk" and c["period_ns"] == 4.0 and c["setup_worst_slack_ns"] == d["setup"]["worst_slack_ns"], "per-clock-domain worst slack")
    ok(abs(d["setup"]["fmax_mhz"] - 1e3 / (4.0 - d["setup"]["worst_slack_ns"])) < 0.01 and d["setup"]["min_period_ns"] == round(4.0 - d["setup"]["worst_slack_ns"], 6),
       "fmax = 1 / (period - worst slack), the same definition as the repair signoff", d["setup"])
    p0 = d["paths"]["setup"][0]
    ok(p0["startpoint"] == "r2" and p0["endpoint"] == "y" and p0["rank"] == 1 and p0["kind"] == "setup" and p0["group"] == "clk", "path: start / end / group / rank")
    ok([s["pin"] for s in p0["stages"]] == ["r2/CLK", "r2/Q", "u3/X", "y"], "path: stages in order, ports included", [s["pin"] for s in p0["stages"]])
    q = p0["stages"][1]
    ok(q["instance"] == "r2" and q["cell"] == "sky130_fd_sc_hd__dfxtp_1" and q["delay_ns"] == 0.279 and q["arrival_ns"] == 0.279, "stage: instance, cell type, delay, cumulative")
    ok(p0["stages"][-1]["port"] and p0["stages"][-1]["cell"] is None and p0["stages"][-1]["instance"] is None, "a port stage has no instance / cell")
    ok(abs(sum(s["delay_ns"] for s in p0["stages"]) - p0["arrival_ns"]) < 0.0015 and p0["delay_ns"] == round(p0["arrival_ns"] - p0["stages"][0]["arrival_ns"], 6),
       "stage delays add up to the arrival time; path delay = arrival minus the launch point")
    ok(all(s["x_um"] is None for p in d["paths"]["setup"] for s in p["stages"]) and d["coordinates"] is False, "no placement -> coordinates are null, not 0")
    # coordinates
    raw2 = raw.replace("@@PATHS setup", "@@COORD r2 10.0 20.0 12.0 22.72\n@@PATHS setup", 1)
    d2 = J.build(raw2, "pnr", "sky130hd", params)
    q2 = d2["paths"]["setup"][0]["stages"][1]
    ok(q2["x_um"] == 11.0 and q2["y_um"] == 21.36 and d2["coordinates"] is True and d2["paths"]["setup"][0]["start_xy"]["x_um"] == 11.0,
       "placed instances carry their coordinates (centre); path start / end too", q2)
    ok(d2["paths"]["setup"][0]["stages"][2]["x_um"] is None, "an instance without a coordinate stays null")
    # violation: negative slack
    neg = raw.replace("@@METRIC setup_worst_slack 2.367120", "@@METRIC setup_worst_slack -0.500000").replace("@@METRIC setup_tns 0.000000", "@@METRIC setup_tns -1.250000")
    neg = neg.replace("@@CLOCK clk 4.000000 2.367120", "@@CLOCK clk 4.000000 -0.500000")
    dn = J.build(neg, "pnr", "sky130hd", params)
    ok(dn["setup"]["wns_ns"] == -0.5 and dn["setup"]["tns_ns"] == -1.25 and dn["setup"]["fmax_mhz"] == round(1e3 / 4.5, 3), "violation: WNS / TNS negative, fmax from period - slack")


def check_routed_fixture():
    print("== routed design (propagated clocks, two clocks + the asynchronous group, wrapped endpoint lines)")
    raw = rd(os.path.join(FIX, "sta_raw_seq_routed.txt"))
    d = J.build(raw, "pnr", "sky130hd", S.normalize({"report_paths": 2}, "pnr", "sky130hd"))
    ok(d["status"] == "ok" and len(d["paths"]["setup"]) == 2 and len(d["paths"]["hold"]) == 2, "N worst paths over all path groups (2 clocks + asynchronous), not N per group", d.get("reason"))
    sl = [p["slack_ns"] for p in d["paths"]["setup"]]
    ok(sl == sorted(sl) and abs(sl[0] - d["setup"]["worst_slack_ns"]) < 0.0005, "paths ordered by slack, the first one is the worst", sl)
    all_paths = J.parse_raw(raw)["paths"]["setup"]
    ok(any(p["group"] == "asynchronous" for p in all_paths) and len(all_paths) == 6, "the raw text has 3 groups x 2 paths; all of them parse (wrapped 'Endpoint:' lines too)", len(all_paths))
    ok(all(p["endpoint"] and p["end_kind"] for p in all_paths), "every path has an endpoint and its kind")
    ok([c["name"] for c in d["clocks"]] == ["clk_ref", "clk_bk"] and d["setup"]["critical_clock"] == "clk_ref", "per-clock worst slack and the critical clock")
    st0 = d["paths"]["setup"][0]["stages"]
    ok(d["coordinates"] and all(x["x_um"] is not None and x["y_um"] is not None for x in st0 if x["instance"]),
       "routed design: path stages carry layout coordinates (instance names with $ and [] included)", [(x["instance"], x["x_um"]) for x in st0[:3]])
    ok(d["paths"]["setup"][0]["delay_ns"] == round(d["paths"]["setup"][0]["arrival_ns"] - d["paths"]["setup"][0]["stages"][0]["arrival_ns"], 6)
       and d["paths"]["setup"][0]["delay_ns"] < d["paths"]["setup"][0]["arrival_ns"], "path delay excludes the propagated clock latency")


def check_unavailable():
    print("== failure convention")
    params = S.normalize({}, "pnr", "sky130hd")
    for name, raw, why in (("no raw file", None, "did not produce"), ("empty raw", "  \n", "did not produce"),
                           ("no clock", "@@UNAVAILABLE no clock is defined (no timing constraints were read)\n", "no clock"),
                           ("no constrained path", "@@UNAVAILABLE the constraints define no constrained timing path\n", "no constrained"),
                           ("truncated", "@@METRIC hold_worst_slack 0.1\n", "incomplete")):
        d = J.build(raw, "pnr", "sky130hd", params)
        ok(d["status"] == "unavailable" and why in d["reason"] and "setup" not in d and "paths" not in d and "clocks" not in d,
           "%s -> unavailable with a reason, no numbers" % name, d)
    ok(J.unavailable("pnr", "sky130hd", params, "x")["corner"] == "tt", "unavailable keeps the corner and parameters asked for")
    with tempfile.TemporaryDirectory() as t:
        out = os.path.join(t, "s.json")
        rc = subprocess.run([sys.executable, os.path.join(NL, "sta_json.py"), os.path.join(t, "none"), out, "--stage", "synth", "--pdk", "sky130hd", "--params", "{}",
                             "--reason", "no liberty for corner tt"], capture_output=True, text=True).returncode
        d = json.load(open(out))
        ok(rc == 0 and d["status"] == "unavailable" and d["reason"] == "no liberty for corner tt", "CLI --reason writes an unavailable result")


def check_pnr_wiring():
    print("== pnr: sta.json next to pnr.json")
    with tempfile.TemporaryDirectory() as t:
        job = {"top": "top_x", "pdk": "sky130hd", "orfs_image": "x/y@sha256:" + "0" * 64, "params": P.normalize_params({"report_paths": 3})}
        os.makedirs(os.path.join(t, "a"))
        shutil.copyfile(os.path.join(FIX, "sta_raw_toy_io.txt"), os.path.join(t, "a", "sta_raw.txt"))
        ref = P.collect_sta(os.path.join(t, "a"), job, True)
        d = json.load(open(os.path.join(t, "a", "sta.json")))
        ok(ref["status"] == "ok" and ref["file"] == "sta.json" and ref["corner"] == "tt" and ref["params"]["report_paths"] == 3, "pnr.json reference: file, status, corner, parameters", ref)
        ok(d["status"] == "ok" and d["params"] == ref["params"] and os.path.isfile(os.path.join(t, "a", "reports", "6_sta.rpt")) and not os.path.exists(os.path.join(t, "a", "sta_raw.txt")),
           "sta.json written, the text report kept as reports/6_sta.rpt, scratch removed")
        os.makedirs(os.path.join(t, "b"))
        open(os.path.join(t, "b", "sta_reason.txt"), "w").write("STA failed: [ERROR STA-0001] liberty\n")
        ref = P.collect_sta(os.path.join(t, "b"), job, True)
        ok(ref["status"] == "unavailable" and "STA failed" in ref["reason"] and ref["report"] is None, "STA step failed -> unavailable with the tool's message", ref)
        os.makedirs(os.path.join(t, "c"))
        ref = P.collect_sta(os.path.join(t, "c"), job, False)
        ok(ref["status"] == "unavailable" and "did not finish" in ref["reason"], "failed flow -> unavailable")
    scr = P.orfs_script({"top": "t", "pdk": "sky130hd", "params": P.normalize_params({"report_paths": 4, "report_io_paths": True})})
    ok("read_db" in scr and "6_final.sdc" in scr and "sta_json_dump" in scr and " 4 1" in scr and "sky130_fd_sc_hd__tt_025C_1v80.lib" in scr, "ORFS script ends with the signoff STA step (final odb / sdc, tt liberty)")
    ok(scr.index("echo FAILED:finish") < scr.index("sta_signoff.tcl") < scr.index("echo DONE"), "the STA step runs after the GDS check and cannot fail the flow")


def docker_ok():
    if os.environ.get("STA_E2E") == "0":
        return None, "STA_E2E=0"
    if os.path.exists(OPENROAD):       # running inside the ORFS image (how the clean-container run does it)
        return ("local", None), None
    for rt in ("docker", "podman"):
        if shutil.which(rt):
            try:
                img = P.orfs_image()
                if subprocess.run([rt, "image", "inspect", img], capture_output=True).returncode == 0:
                    return (rt, img), None
                return None, "the pinned ORFS image is not local (%s)" % img
            except Exception as e:     # noqa
                return None, str(e)
    return None, "no container runtime"


E2E_HEAD = """read_lef {plat}/lef/sky130_fd_sc_hd.tlef
read_lef {plat}/lef/sky130_fd_sc_hd_merged.lef
{lib}
read_verilog {W}/t.v
link_design top
read_sdc {W}/c.sdc
source {W}/sta_dump.tcl
sta_json_dump {W}/raw.txt 3 {io}
report_checks -path_delay max -group_path_count 3 -endpoint_path_count 1 -format full -digits 3
report_worst_slack -max -digits 6
"""


def run_sta(rt, img, work, sdc_text, lib=True, io=1):
    """One OpenSTA session on the toy netlist in `work`. rt == "local": this process is already inside the ORFS image."""
    plat = "/OpenROAD-flow-scripts/flow/platforms/sky130hd"
    W = work if rt == "local" else "/w"
    open(os.path.join(work, "c.sdc"), "w").write(sdc_text)
    open(os.path.join(work, "s.tcl"), "w").write(E2E_HEAD.format(
        plat=plat, W=W, io=io, lib=("read_liberty %s/lib/sky130_fd_sc_hd__tt_025C_1v80.lib" % plat) if lib else ""))
    if os.path.exists(os.path.join(work, "raw.txt")):
        os.remove(os.path.join(work, "raw.txt"))
    if rt == "local":
        r = subprocess.run("%s -exit %s/s.tcl 2>&1" % (OPENROAD, work), shell=True, capture_output=True, text=True)
    else:
        r = subprocess.run([rt, "run", "--rm", "-u", "%d:%d" % (os.getuid(), os.getgid()), "-v", "%s:/w" % work, "--entrypoint", "bash", img, "-c",
                            "%s -exit /w/s.tcl 2>&1" % OPENROAD], capture_output=True, text=True)
    raw = rd(os.path.join(work, "raw.txt")) if os.path.exists(os.path.join(work, "raw.txt")) else None
    return r.stdout, raw


def check_e2e():
    print("== real OpenSTA (ORFS image)")
    rtimg, why = docker_ok()
    if not rtimg:
        print("  [skip] %s" % why)
        return
    rt, img = rtimg
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as w:
        os.chmod(w, 0o777)
        shutil.copyfile(os.path.join(FIX, "sta_toy.v"), os.path.join(w, "t.v"))
        shutil.copyfile(os.path.join(NL, "opensta", "sta_dump.tcl"), os.path.join(w, "sta_dump.tcl"))
        sdc = lambda per: "create_clock -name clk -period %g [get_ports clk]\nset_clock_uncertainty 0.3 [get_clocks clk]\nset_input_delay 1.0 -clock clk [get_ports {a b}]\nset_output_delay 1.0 -clock clk [get_ports y]\n" % per
        res = {}
        for per in (4, 2):
            out, raw = run_sta(rt, img, w, sdc(per))
            prm = S.normalize({"clock_period_ns": per, "report_paths": 3, "report_io_paths": True, "io_delay_ns": 1.0}, "pnr", "sky130hd")
            d = J.build(raw, "pnr", "sky130hd", prm)
            res[per] = d
            ok(d["status"] == "ok", "period %g: STA ran, sta.json ok" % per, (out[-400:], d.get("reason")))
            if d["status"] != "ok":
                return
            ws_text = float(re.search(r"^worst slack max (-?[\d.]+)", out, re.M).group(1)) if re.search(r"^worst slack max", out, re.M) else None
            # text report of the same session (second report_checks, -digits 3) vs sta.json
            tx = out.split("Startpoint:", 1)
            txt_slacks = [float(x) for x in re.findall(r"^\s*(-?\d+\.\d+)\s+slack \(", out, re.M)]
            ok(txt_slacks[:3] == [p["slack_ns"] for p in d["paths"]["setup"]][:3] or txt_slacks[-3:] == [p["slack_ns"] for p in d["paths"]["setup"]][:3],
               "period %g: sta.json path slacks == the OpenSTA text report" % per, (txt_slacks, [p["slack_ns"] for p in d["paths"]["setup"]]))
            m = re.findall(r"^worst slack max\s+(-?[\d.e+-]+)|^(-?\d+\.\d+)$", out, re.M)
            wsl = [float(a or b) for a, b in m]
            ok(wsl and abs(wsl[-1] - d["setup"]["worst_slack_ns"]) < 1e-5, "period %g: worst slack == report_worst_slack (6 digits)" % per, (wsl, d["setup"]))
            ok(d["setup"]["fmax_mhz"] and d["hold"]["worst_slack_ns"] is not None and d["clocks"][0]["period_ns"] == per, "period %g: fmax / hold / clock period present" % per)
        a, b = res[4]["setup"]["worst_slack_ns"], res[2]["setup"]["worst_slack_ns"]
        ok(b < a and abs((a - b) - 2.0) < 0.01, "halving the period (4 -> 2 ns) lowers the setup slack by exactly the 2 ns period change", (a, b))
        ok(abs(res[4]["hold"]["worst_slack_ns"] - res[2]["hold"]["worst_slack_ns"]) < 1e-6, "hold slack does not depend on the period")
        d1 = run_sta(rt, img, w, sdc(0.2))[1]
        dv = J.build(d1, "pnr", "sky130hd", S.normalize({}, "pnr", "sky130hd"))
        ok(dv["setup"]["wns_ns"] < 0 and dv["setup"]["tns_ns"] < 0 and dv["setup"]["wns_ns"] == dv["setup"]["worst_slack_ns"], "violating period: WNS and TNS negative", dv["setup"])
        # reg-to-reg only (report_io_paths off): the list shrinks, the WNS does not
        dr = J.build(run_sta(rt, img, w, sdc(2), io=0)[1], "pnr", "sky130hd", S.normalize({}, "pnr", "sky130hd"))
        ok(dr["paths"]["setup"] and all(not p["stages"][0]["port"] and not p["stages"][-1]["port"] for p in dr["paths"]["setup"]),
           "report_io_paths off: only register-to-register paths are listed", [p["startpoint"] + ">" + p["endpoint"] for p in dr["paths"]["setup"]])
        ok(dr["setup"]["worst_slack_ns"] == res[2]["setup"]["worst_slack_ns"], "WNS / worst slack still count every constrained path (I/O included)", (dr["setup"], res[2]["setup"]))
        # no clock
        _, raw = run_sta(rt, img, w, "set_clock_uncertainty 0.3 [all_clocks]\n".replace("set_clock_uncertainty 0.3 [all_clocks]", "# empty constraints"))
        dn = J.build(raw, "pnr", "sky130hd", S.normalize({}, "pnr", "sky130hd"))
        ok(dn["status"] == "unavailable" and "no clock" in dn["reason"], "no constraints -> unavailable (no clock)", dn.get("reason"))
        # clock defined, nothing constrained (clock on an unconnected-to-registers net)
        _, raw = run_sta(rt, img, w, "create_clock -name v -period 5\n")
        dn = J.build(raw, "pnr", "sky130hd", S.normalize({}, "pnr", "sky130hd"))
        ok(dn["status"] == "unavailable" and "no constrained" in dn["reason"], "virtual clock only -> unavailable (no constrained path)", dn.get("reason"))
        # no liberty: the tool fails before the dump -> no raw file
        _, raw = run_sta(rt, img, w, sdc(4), lib=False)
        dn = J.build(raw, "pnr", "sky130hd", S.normalize({}, "pnr", "sky130hd"))
        ok(dn["status"] == "unavailable" and "STA failed" in dn["reason"] and "liberty" in dn["reason"], "no liberty -> unavailable with the tool's own message", dn.get("reason"))


def main():
    check_registry()
    check_defaults()
    check_validation()
    check_builder()
    check_routed_fixture()
    check_unavailable()
    check_pnr_wiring()
    check_e2e()
    print("sta_json: %s" % ("all passed" if not FAILS else "%d failed: %s" % (len(FAILS), "; ".join(FAILS))))
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
