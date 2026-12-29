#!/usr/bin/env python3
"""pnr --until floorplan: floorplan.json (floorplan/1), floorplan_digest, KLayout overlay, resume, stale (scripts/Netlist/pnr.py).

Unit part (stdlib only, seconds, no container): the dump parser against a fixture shaped like orfs/floorplan_dump.tcl output,
schema validation, the digest (changes with the geometry, not with the job id), the overlay XML, the ORFS script with `until`,
job.json validation, and the stage flow with an injected runner: floorplan-only run -> kept work tree -> full run continues from it
-> a changed utilization gives a different digest and the recorded `pnr` conclusion turns stale. The numbers the fake dump prints are
derived from the utilization, so "40% -> 30%" is checked value by value against the ORFS report lines the fake also prints.
The real ORFS run is a separate record (see the PR).
"""
import importlib.util
import json
import os
import sys
import tempfile
import xml.dom.minidom

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts", "Netlist"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
import pnr as P  # noqa: E402

spec = importlib.util.spec_from_file_location("pnr_test", os.path.join(ROOT, "test", "Netlist", "pnr.py"))
T = importlib.util.module_from_spec(spec)
spec.loader.exec_module(T)
ok = T.ok
FAILS = T.FAILS


def fake_dump(util, dbu=1000, cells_um2=1000.0, ncols=10):
    """FP_* lines + the ORFS log line for a core sized so that cells_um2 / core = util %."""
    core = cells_um2 / (util / 100.0)
    side = round(core ** 0.5, 1)
    c0, c1 = 2.0, 2.0 + side
    die = c1 + 2.0
    u = lambda v: int(round(v * dbu))
    lines = ["OpenROAD banner", "FP_DBU %d" % dbu, "FP_DIE 0 0 %d %d" % (u(die), u(die)), "FP_CORE %d %d %d %d" % (u(c0), u(c0), u(c1), u(c1))]
    h = 2.72
    n = int(side // h)
    for i in range(n):
        y = c0 + i * h
        lines.append("FP_ROW ROW_%d unithd %s %d %d %d %d %d" % (i, "R0" if i % 2 == 0 else "MX", ncols, u(c0), u(y), u(c1), u(y + h)))
    lines.append("FP_PIN clk INPUT PLACED met2 %d %d %d %d" % (u(10), u(0), u(10.14), u(0.28)))
    lines.append("FP_PIN en[0] OUTPUT PLACED met3 %d %d %d %d" % (u(0), u(20), u(0.28), u(20.14)))
    lines += ["FP_INSTS 77", "Design area %g um^2 %g%% utilization." % (cells_um2, util)]
    return "\n".join(lines) + "\n", "[INFO] x\nDesign area %g um^2 %g%% utilization.\n" % (cells_um2, util)


def job_of(params=None):
    d = tempfile.mkdtemp(prefix="fp_")
    return T.new_job(d, params)


def check_parse():
    raw, orfs = fake_dump(40)
    f = P.parse_floorplan_dump(raw, orfs)
    ok(f["units"] == "um" and f["die"]["x1"] > f["core"]["x1"] > f["core"]["x0"] == 2.0, "die / core rectangles in um", f["die"])
    ok(f["rows"]["count"] == len(f["rows"]["items"]) and f["rows"]["site"] == "unithd" and f["rows"]["height_um"] == 2.72, "rows: count, site, height")
    ok([p_["name"] for p_ in f["io_pins"]] == ["clk", "en[0]"] and f["io_pins"][0]["layer"] == "met2", "io pins sorted, with layer and box")
    ok(f["area"] == {"design_um2": 1000.0, "core_um2": f["area"]["core_um2"], "utilization_pct": 40.0, "instance_count": 77}, "area from report_design_area", f["area"])
    ok(f["orfs_check"]["match"] is True and f["orfs_check"]["utilization_pct"] == 40.0, "ORFS log cross-check matches", f["orfs_check"])
    f2 = P.parse_floorplan_dump(raw, "Design area 1000 um^2 39% utilization.\n")
    ok(f2["orfs_check"]["match"] is False, "a differing ORFS log line is reported as mismatch")
    ok(P.parse_floorplan_dump(raw, "")["orfs_check"]["match"] is None, "no ORFS log line: match is null, not true")
    ok(T.raises(P.FloorplanError, P.parse_floorplan_dump, raw.replace("FP_DIE", "XX"), orfs), "incomplete dump is an error")
    ok(T.raises(P.FloorplanError, P.parse_floorplan_dump, "\n".join(l for l in raw.splitlines() if not l.startswith("FP_ROW")), orfs), "no rows is an error")


def check_doc():
    jd, job = job_of({"utilization": 40})
    raw, orfs = fake_dump(40)
    doc = P.build_floorplan(job, raw, orfs)
    ok(P.validate_floorplan(doc) == [], "built document validates", P.validate_floorplan(doc))
    ok(doc["schema"] == "floorplan/1" and doc["profile_digest"] == job["pdk_digest"] and doc["params"]["utilization"] == 40, "provenance: schema, profile digest, params")
    d1 = doc["floorplan_digest"]
    again = P.build_floorplan(dict(job, id="other"), raw, orfs)
    ok(again["floorplan_digest"] == d1, "digest does not depend on the job id")
    doc30 = P.build_floorplan(dict(job, params=dict(job["params"], utilization=30)), *fake_dump(30))
    ok(doc30["floorplan_digest"] != d1, "utilization 40 -> 30 changes the digest")
    ok(doc30["area"]["utilization_pct"] == 30.0 and doc30["area"]["design_um2"] == doc["area"]["design_um2"] and doc30["core"]["x1"] > doc["core"]["x1"],
       "30%: same cells, larger core", (doc30["area"], doc["core"]))
    bad = json.loads(json.dumps(doc))
    bad["core"]["x1"] += 1
    ok(any("floorplan_digest" in p_ for p_ in P.validate_floorplan(bad)), "an edited document no longer matches its digest")
    for k, fn, what in (("schema", lambda d: d.update(schema="floorplan/2"), "schema"), ("die", lambda d: d.update(die={"x0": 0, "y0": 0, "x1": 1}), "die"),
                        ("core", lambda d: d["core"].update(x1=d["die"]["x1"] + 5), "core inside die"),
                        ("rows", lambda d: d["rows"].update(count=99), "rows"), ("io", lambda d: d.update(io_pins=[{"name": "a"}]), "io_pins"),
                        ("area", lambda d: d.update(area={}), "area")):
        d = json.loads(json.dumps(doc))
        fn(d)
        ok(P.validate_floorplan(d) != [], "schema check rejects a broken %s" % what)
    ok(P.validate_floorplan([]) and P.validate_floorplan({}), "non-documents rejected")
    x = xml.dom.minidom.parseString(P.overlay_lyrdb(doc))
    items = x.getElementsByTagName("item")
    ok(len(items) == 2 + doc["rows"]["count"] + len(doc["io_pins"]), "overlay: die + core + every row + every pin", len(items))
    ok("box: (0,0;%g,%g)" % (doc["die"]["x1"], doc["die"]["y1"]) in P.overlay_lyrdb(doc), "overlay boxes are the document's numbers (um)")


def check_job_and_script():
    jd, job = job_of()
    ok("until" not in job and P.validate_job(job) == [], "a plain job has no until")
    ok("floorplan_dump" in P.orfs_script(job) and "6_final.gds" in P.orfs_script(job), "full script: floorplan dump, then the whole flow")
    fj = dict(job, until="floorplan")
    ok(P.validate_job(fj) == [], "until=floorplan is valid")
    ok(P.validate_job(dict(job, until="route")) != [] and P.validate_job(dict(job, resume="yes")) != [], "other until / resume values are rejected")
    sc = P.orfs_script(fj)
    ok("for s in synth floorplan; do" in sc and "6_final.gds" not in sc and "sta_signoff" not in sc and "echo DONE" in sc, "until script: synth, floorplan, dump, DONE (no GDS / STA)")
    ok(": > " in sc and ": >> " not in sc, "first run truncates stage_times.tsv")
    ok(": >> " in P.orfs_script(dict(fj, resume=True)) and "for s in synth floorplan place cts route finish" in P.orfs_script(dict(job, resume=True)), "a resumed job appends to stage_times.tsv and runs the rest")
    src = os.path.join(tempfile.mkdtemp(), "a.sv")
    open(src, "w").write(T.RTL)
    ok(T.raises(P.JobRejected, P.make_job, tempfile.mkdtemp(), [src], "top_x", {}, until="cts") is not None, "make_job refuses other until")


class Flow:
    """Stage flow with an injected ORFS: records which scripts ran and writes the tree the real script would."""

    def __init__(self):
        self.runs = []
        self.util = None

    def exec(self, job, jd, backend, runtime, env):
        self.runs.append({"until": job.get("until"), "resume": job.get("resume"), "util": job["params"].get("utilization")})
        top, pdk = job["top"], job["pdk"]
        raw, orfs = fake_dump(job["params"]["utilization"])
        open(os.path.join(jd, "floorplan_raw.txt"), "w").write(raw)
        open(os.path.join(jd, "floorplan_orfs.txt"), "w").write(orfs)
        res = os.path.join(jd, "work", "results", pdk, top, "base")
        os.makedirs(res, exist_ok=True)
        open(os.path.join(res, "2_floorplan.odb"), "wb").write(b"odb")
        if job.get("until"):
            open(os.path.join(jd, "stage_times.tsv"), "w").write("synth\t0\t1\nfloorplan\t0\t1\n")
            open(os.path.join(jd, "status"), "w").write("DONE\n")
            return 0
        return T.fake_orfs(job, jd, backend, runtime, env)


def check_flow():
    flow = Flow()
    P._exec = flow.exec
    P.preflight = lambda env=None, **kw: "local-container"
    work = tempfile.mkdtemp(prefix="fpflow_")
    run = os.path.join(work, "run")
    T.seed_sequencer_run(run)
    main = lambda *args: P.main(["--run", run] + list(args))
    fpj = os.path.join(run, "floorplan", "floorplan.json")

    ok(main("--utilization", "40", "--until", "floorplan") == 0, "pnr --until floorplan succeeds")
    doc40 = json.load(open(fpj))
    ok(P.validate_floorplan(doc40) == [] and os.path.isfile(os.path.join(run, "floorplan", "floorplan.lyrdb")), "floorplan.json valid, overlay written")
    ok(not os.path.exists(os.path.join(run, "pnr", "stage.json")), "the pnr stage is untouched by a floorplan-only run")
    st = json.load(open(os.path.join(run, "floorplan", "stage.json")))
    ok(st["status"] == "ok" and st["metrics"]["floorplan_digest"] == doc40["floorplan_digest"] and st["metrics"]["utilization_pct"] == 40.0, "floorplan stage.json records the digest", st["metrics"])
    ok(os.path.isdir(os.path.join(run, P.WORK_DIR, "work")), "the work tree is kept for the next run")
    ok(P.read_floorplan(run)["pnr"]["state"] == "none", "no pnr conclusion yet")

    ok(main("--utilization", "40") == 0, "the same parameters without --until: full run")
    ok(flow.runs[-1] == {"until": None, "resume": True, "util": 40.0}, "it continued from the kept floorplan", flow.runs)
    ok(not os.path.exists(os.path.join(run, P.WORK_DIR)), "kept work tree removed after the full run")
    r = P.read_floorplan(run)
    ok(r["pnr"]["state"] == "current" and r["pnr"]["recorded"] == doc40["floorplan_digest"], "pnr conclusion is current on this floorplan", r["pnr"])

    ok(main("--utilization", "30", "--until", "floorplan") == 0, "floorplan again at 30%")
    doc30 = json.load(open(fpj))
    ok(doc30["floorplan_digest"] != doc40["floorplan_digest"] and doc30["area"]["utilization_pct"] == 30.0, "digest changed, utilization 30")
    # value for value: every number in floorplan.json equals what the dump (= the ORFS floorplan report) said
    raw, orfs = fake_dump(30)
    ok(doc30["area"]["design_um2"] == 1000.0 and doc30["orfs_check"]["utilization_pct"] == doc30["area"]["utilization_pct"] == 30.0 and doc30["orfs_check"]["match"] is True,
       "floorplan.json agrees with the ORFS report line", (doc30["area"], doc30["orfs_check"]))
    ok(doc30["core"] == P.parse_floorplan_dump(raw, orfs)["core"], "core rectangle equals the dumped one")
    r = P.read_floorplan(run)
    ok(r["pnr"]["state"] == "stale" and r["pnr"]["recorded"] == doc40["floorplan_digest"] and r["pnr"]["current"] == doc30["floorplan_digest"], "the pnr conclusion is stale", r["pnr"])

    n = len(flow.runs)
    ok(main("--utilization", "35") == 0 and flow.runs[n]["resume"] is None, "changed parameters: the kept 30% floorplan is not continued")
    ok(not os.path.exists(os.path.join(run, P.WORK_DIR)), "and its work tree is dropped")
    ok(P.read_floorplan(run)["pnr"]["state"] == "current", "a full run refreshes floorplan.json too, so the pair is consistent again")
    ok(main("--utilization", "40", "--until", "floorplan", "--pdk", "sky130hd") == 0, "explicit pdk accepted")

    # CLI wrappers
    import io
    import contextlib
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = P.main(["floorplan", "read", "--run", run])
    out = json.loads(buf.getvalue())
    ok(rc == 0 and out["floorplan"]["schema"] == "floorplan/1" and out["problems"] == [] and out["pnr"]["state"] == "stale", "floorplan read prints the document and the pnr state", out["pnr"])
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = P.main(["floorplan", "read", "--run", os.path.join(work, "nope")])
    ok(rc == 1 and "no floorplan" in json.loads(buf.getvalue())["error"], "floorplan read on a run without one: exit 1 and the reason")
    n = len(flow.runs)
    ok(P.main(["floorplan", "run", "--run", run, "--utilization", "40"]) == 0 and flow.runs[n]["until"] == "floorplan", "floorplan run = --until floorplan")

    # tampered file: read reports it
    d = json.load(open(fpj))
    d["core"]["x1"] += 1
    json.dump(d, open(fpj, "w"))
    ok(P.read_floorplan(run)["problems"] != [], "a hand-edited floorplan.json is reported by read")


def main():
    for name, fn in (("parse", check_parse), ("document", check_doc), ("job + script", check_job_and_script), ("stage flow", check_flow)):
        print("== %s" % name)
        fn()
    if FAILS:
        print("FAIL pnr_floorplan: %d" % len(FAILS))
        return 1
    print("PASS pnr_floorplan")
    return 0


if __name__ == "__main__":
    sys.exit(main())
