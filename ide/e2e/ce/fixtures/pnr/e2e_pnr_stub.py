"""Stand-in for scripts/Netlist/pnr.py in the CE interface suite (the real stage needs a container runtime and the ORFS image).

It reproduces only what the interface reads: the preflight line on a deployment without a P&R backend, and the stage directory
(stage.json + 6_final.gds + 6_final.lyp next to it) of a finished run. Which case applies is the content of scripts/e2e_pnr_backend.txt
("none" or anything else). The GDS (gds.bin) and .lyp come from scripts/e2e_pnr_fixture/ (the suite writes them); --top big_top picks the large one.

`--until floorplan` writes <run>/floorplan/{floorplan.json,stage.json} (schema floorplan/1, numbers derived from --utilization / --aspect-ratio / --core-margin
so that the same parameters always give the same file and a lower utilization gives a larger die); a full run records the digest of the floorplan it
started from in pnr/stage.json (metrics.floorplan_digest), like the real stage.
"""
import argparse
import datetime
import hashlib
import json
import os
import shutil
import sys

HINT = "P&R is not available in this deployment. Run CE locally with Docker or Podman, or ask the operator to enable the P&R service."
HERE = os.path.dirname(os.path.abspath(__file__))



def write_json(path, obj):
    """tmp + os.replace, as the real stage writes: the suite and the interface read these files while the stage runs."""
    with open(path + ".tmp", "w") as f:
        json.dump(obj, f, indent=1)
    os.replace(path + ".tmp", path)


# ORFS platform name of the PDK the digital chip of chips.json uses (the real stage maps it the same way and never falls back to another process)
ORFS_NAME = {"sky130A": "sky130hd", "sky130B": "sky130hd", "sky130hd": "sky130hd", "ihp-sg13g2": "ihp-sg13g2", "gf180mcuD": "gf180mcuD"}


def chip_process():
    """(chip name, pdk of the ORFS platform, process_basis entry) of the first digital chip in <workspace>/chips.json, or (None, "sky130hd", None) without one.
    The real stage records process_digest (a digest including the installed PDK tree) and process_basis in stage.json; the stub records a digest of the basis."""
    try:
        cfg = json.load(open("chips.json"))
    except (OSError, ValueError):
        return None, "sky130hd", None
    chip = next((c for c in cfg.get("chips", []) if c.get("kind") == "digital"), None)
    if not chip:
        return None, "sky130hd", None
    proc = chip.get("process") if (chip.get("process") or {}).get("confirmed") else None
    entry = {"pdk": proc["pdk"] if proc else chip["pdk"], "variant": proc.get("variant") if proc else None,
             "digest": proc.get("digest") if proc else None, "pdk_digest": proc.get("pdk_digest") if proc else None}
    return chip["name"], ORFS_NAME.get(entry["pdk"], "sky130hd"), entry


CHIP, PDK, ENTRY = chip_process()
PROCESS = {"process_digest": hashlib.sha256(json.dumps({CHIP: ENTRY}, sort_keys=True).encode()).hexdigest(), "process_basis": {CHIP: ENTRY}} if ENTRY else {}
STAGE_PARAMS = {"chip": CHIP} if CHIP else {}

p = argparse.ArgumentParser()
p.add_argument("--run", required=True)
p.add_argument("--top", default="seq_top")
p.add_argument("--until")
p.add_argument("--utilization", type=float, default=40.0)
p.add_argument("--aspect-ratio", dest="aspect", type=float, default=1.0)
p.add_argument("--core-margin", dest="margin", type=float, default=2.0)
p.add_argument("--clock-period", type=float, default=10.0)
p.add_argument("--corner", default="tt")
a, _ = p.parse_known_args()

backend = open(os.path.join(HERE, "e2e_pnr_backend.txt")).read().strip()
if backend == "none":
    print("pnr: %s" % HINT, file=sys.stderr)
    sys.exit(2)

if backend == "sidecar" and a.until:       # the real stage refuses before it writes a stage.json
    print("pnr: --until needs the local-container backend (the sidecar does not keep the work tree between runs)", file=sys.stderr)
    sys.exit(2)

now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
fp_dir = os.path.join(a.run, "floorplan")
if a.until == "floorplan":
    os.makedirs(fp_dir, exist_ok=True)
    cell_area = 3846.0
    core_area = cell_area / (a.utilization / 100.0)
    cw = round((core_area / a.aspect) ** 0.5, 3)
    ch = round(core_area / cw, 3)
    die = {"x0": 0.0, "y0": 0.0, "x1": round(cw + 2 * a.margin, 3), "y1": round(ch + 2 * a.margin, 3)}
    core = {"x0": a.margin, "y0": a.margin, "x1": round(cw + a.margin, 3), "y1": round(ch + a.margin, 3)}
    doc = {"schema": "floorplan/1", "top": a.top, "pdk": PDK, "profile_digest": "stub", "params": {"utilization": a.utilization, "aspect_ratio": a.aspect, "core_margin_um": a.margin},
           "units": "um", "die": die, "core": core, "rows": {"count": int(ch / 2.72), "site": "unithd", "height_um": 2.72},
           "io_pins": [{"name": "clk", "direction": "INPUT", "x0": 0, "y0": 10, "x1": 0.28, "y1": 10.28}],
           "area": {"design_um2": 3846, "core_um2": round(cw * ch, 3), "utilization_pct": round(a.utilization), "instance_count": 445},
           "orfs_check": {"match": True, "design_area_um2": 3846, "utilization_pct": round(a.utilization)}}
    doc["floorplan_digest"] = hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    write_json(os.path.join(fp_dir, "floorplan.json"), doc)
    write_json(os.path.join(fp_dir, "stage.json"), {"schema": 1, "stage": "floorplan", "status": "ok", "started": now, "finished": now, "params": dict(doc["params"], **STAGE_PARAMS),
               "metrics": {"floorplan_digest": doc["floorplan_digest"]}, **PROCESS, "artifacts": [{"path": "floorplan.json", "kind": "json"}]})
    print("floorplan: done")
    sys.exit(0)
recorded = None
try:
    recorded = json.load(open(os.path.join(fp_dir, "floorplan.json")))["floorplan_digest"]
except (OSError, KeyError, ValueError):
    pass
out = os.path.join(a.run, "pnr")
os.makedirs(out, exist_ok=True)
src = os.path.join(HERE, "e2e_pnr_fixture", "big" if a.top == "big_top" else "small")
# The fixture GDS is stored as gds.bin so that the workspace's Layout list does not show it before the stage has run
shutil.copyfile(os.path.join(src, "gds.bin"), os.path.join(out, "6_final.gds"))
shutil.copyfile(os.path.join(src, "6_final.lyp"), os.path.join(out, "6_final.lyp"))
write_json(os.path.join(out, "stage.json"), {"schema": 1, "stage": "pnr", "status": "ok", "started": now, "finished": now,
           "params": dict({"top": a.top, "clock_period_ns": a.clock_period}, **STAGE_PARAMS), **PROCESS, "metrics": {"backend": backend, "top": a.top, "gds_bytes": os.path.getsize(os.path.join(out, "6_final.gds")),
                                                 **({"floorplan_digest": recorded} if recorded else {})},
           "artifacts": [{"path": "6_final.gds", "kind": "gds"}, {"path": "6_final.lyp", "kind": "lyp"}]})


CORNER_INFO = {"tt": {"temp_c": 25, "vdd": 1.8, "liberty": "e2e_tt.lib"}, "ff": {"temp_c": -40, "vdd": 1.95, "liberty": "e2e_ff.lib"}}


def sta_doc(period, case):
    """A stand-in for sta.json (scripts/Netlist/sta_json.py, schema 1): the same shape, numbers computed from the clock period so that
    a longer period gives more slack. The interface test reads the numbers back from this file; the real STA is covered by the design repository."""
    params = {"clock_period_ns": period, "clock_uncertainty_ns": 0, "corner": a.corner, "report_paths": 3}
    if case == "unavailable":
        return {"schema": 1, "stage": "pnr", "pdk": PDK, "status": "unavailable", "reason": "no clock constraint found in the design (no port named clk)",
                "corner": a.corner, "params": params, "report": None}

    def stages(cells):
        out, t = [], 0.0
        for i, (inst, cell, d, x, y) in enumerate(cells):
            t = round(t + d, 3)
            out.append({"pin": "%s/Q" % inst if inst else "in", "instance": inst, "cell": cell, "port": inst is None, "edge": "rise", "delay_ns": d,
                        "arrival_ns": t, "x_um": x, "y_um": y})
        return out

    def path(kind, rank, start, end, delay, slack, cells):
        return {"rank": rank, "kind": kind, "startpoint": start, "endpoint": end, "start_clock": "clk", "end_clock": "clk", "group": "clk",
                "slack_ns": round(slack, 3), "met": slack >= 0, "delay_ns": round(delay, 3), "arrival_ns": round(delay, 3), "required_ns": round(delay + slack, 3),
                "stages": stages(cells)}
    setup = [path("setup", i + 1, "r_a%d" % i, "r_z%d" % i, d, period - d - 0.1,
                  [("r_a%d" % i, "sky130_fd_sc_hd__dfxtp_1", 0.3, 5 + i, 4), ("u_n%d" % i, "sky130_fd_sc_hd__nand2_1", d - 0.5, 14 + i, 9), ("r_z%d" % i, "sky130_fd_sc_hd__dfxtp_1", 0.2, 30, 15)])
             for i, d in enumerate((3.2, 2.9, 2.5))]
    hold = [path("hold", i + 1, "r_a%d" % i, "r_z%d" % i, 0.4, 0.12 + 0.08 * i,
                 [("r_a%d" % i, "sky130_fd_sc_hd__dfxtp_1", 0.3, 5 + i, 4), ("r_z%d" % i, "sky130_fd_sc_hd__dfxtp_1", 0.1, 30, 15)]) for i in range(2)]
    ws = min(p["slack_ns"] for p in setup)
    tmin = round(period - ws, 6)
    return {"schema": 1, "stage": "pnr", "pdk": PDK, "status": "ok", "reason": None, "tool": "OpenSTA (e2e stand-in)", "corner": a.corner, "corner_info": CORNER_INFO.get(a.corner), "params": params, "time_unit": "ns",
            "setup": {"wns_ns": min(0.0, ws), "tns_ns": round(sum(p["slack_ns"] for p in setup if p["slack_ns"] < 0), 3), "worst_slack_ns": ws, "min_period_ns": tmin,
                      "fmax_mhz": round(1e3 / tmin, 3), "critical_clock": "clk"},
            "hold": {"wns_ns": 0.0, "tns_ns": 0.0, "worst_slack_ns": 0.12},
            "clocks": [{"name": "clk", "period_ns": period, "setup_worst_slack_ns": ws, "hold_worst_slack_ns": 0.12, "fmax_mhz": round(1e3 / tmin, 3)}],
            "paths": {"setup": setup, "hold": hold}, "coordinates": True, "report": None}


case_file = os.path.join(HERE, "e2e_sta_case.txt")
case = open(case_file).read().strip() if os.path.exists(case_file) else "ok"
doc = sta_doc(a.clock_period, case)
if case == "missing":                       # the stage finished but wrote no sta.json
    pass
elif case == "corrupt":                     # ... or wrote one nobody can read
    open(os.path.join(out, "sta.json"), "w").write('{"schema": 1, "status": "ok", "setup": ')
else:
    write_json(os.path.join(out, "sta.json"), doc)
# pnr.json of the real stage carries the same worst slack as sta.json (setup_ws_ns) and the verdict recomputed from it
pj = {"schema": 1, "top": a.top, "pdk": PDK, "state": "done", "period_ns": a.clock_period}
if doc["status"] == "ok":
    ws = doc["setup"]["worst_slack_ns"]
    pj.update(setup_ws_ns=ws, setup_tns_ns=doc["setup"]["tns_ns"], verdict={"timing_met": ws >= 0 and doc["setup"]["tns_ns"] == 0})
write_json(os.path.join(out, "pnr.json"), pj)
print("pnr: done")
