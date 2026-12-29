#!/usr/bin/env python3
"""Turn the raw output of opensta/sta_dump.tcl into sta.json.

    sta_json.py <raw file> <out sta.json> --stage pnr --pdk sky130hd --params '{"report_paths": 5, ...}' [--report reports/6_sta.rpt]

The path text in the raw file is the OpenSTA `report_checks -format full -digits 3` text, parsed here, so the numbers in
sta.json are the numbers of the text report (the text is kept next to it). Failure convention: when STA did not run, has
no clock / no constraints or no liberty, status is "unavailable" with a reason; no number is ever replaced by 0 or [].
"""
import argparse
import json
import os
import re
import sys

SCHEMA = 1
NUM = r"-?\d+(?:\.\d+)?(?:e[+-]?\d+)?"
STAGE_RE = re.compile(r"^\s*((?:%s\s+)+)([\^v])\s+(\S+)(?:\s+\((\S+)\))?\s*$" % NUM)
SLACK_RE = re.compile(r"^\s*(%s)\s+slack \((MET|VIOLATED)\)" % NUM)
TIME_RE = re.compile(r"^\s*(%s)\s+(data arrival time|data required time)" % NUM)
POINT_RE = re.compile(r"^(Startpoint|Endpoint): (\S+) \((.*?)(?: clocked by (\S+))?\)\s*$")
POINT_NAME_RE = re.compile(r"^(Startpoint|Endpoint): (\S+)\s*$")           # long names wrap: the "(kind clocked by clk)" part is on the next line
POINT_KIND_RE = re.compile(r"^\s+\((.*?)(?: clocked by (\S+))?\)\s*$")
PORT_CELLS = ("in", "out", "inout")


def parse_paths(text):
    """The `report_checks -format full` text -> [path dict]."""
    paths, cur, in_data, pending = [], None, False, None
    for ln in text.splitlines():
        m = POINT_RE.match(ln)
        if m is None and pending is not None:
            k = POINT_KIND_RE.match(ln)
            if k:
                m = POINT_RE.match("%s: %s (%s%s)" % (pending[0], pending[1], k.group(1), " clocked by " + k.group(2) if k.group(2) else ""))
        pending = None
        if m is None:
            n = POINT_NAME_RE.match(ln)
            if n:
                pending = (n.group(1), n.group(2))
                continue
        if m:
            kind, name, what, clk = m.groups()
            if kind == "Startpoint":
                cur = {"startpoint": name, "start_kind": what, "start_clock": clk, "stages": []}
                paths.append(cur)
                in_data = False
            elif cur is not None:
                cur.update(endpoint=name, end_kind=what, end_clock=clk)
            continue
        if cur is None:
            continue
        if ln.startswith("Path Group:"):
            cur["group"] = ln.split(":", 1)[1].strip()
        elif ln.startswith("Path Type:"):
            in_data = True
        m = TIME_RE.match(ln)
        if m:
            key = "arrival_ns" if m.group(2).endswith("arrival time") else "required_ns"
            if key not in cur:                      # the first one of each (the second is the slack calculation's repeat)
                cur[key] = float(m.group(1))
            in_data = False if key == "arrival_ns" else in_data
            continue
        m = SLACK_RE.match(ln)
        if m:
            cur["slack_ns"] = float(m.group(1))
            cur["met"] = m.group(2) == "MET"
            continue
        m = STAGE_RE.match(ln) if in_data and "arrival_ns" not in cur else None
        if m:
            nums = [float(x) for x in m.group(1).split()]
            pin, cell = m.group(3), m.group(4)
            port = cell in PORT_CELLS
            inst = None if port or "/" not in pin else pin.rsplit("/", 1)[0]
            cur["stages"].append({"pin": pin, "instance": inst, "cell": None if port else cell, "port": port,
                                  "edge": "rise" if m.group(2) == "^" else "fall",
                                  "delay_ns": nums[-2], "arrival_ns": nums[-1]})
    return [p for p in paths if "slack_ns" in p and "endpoint" in p]


def parse_raw(text):
    """Split the raw file into sections. Returns dict(metrics, clocks, paths{setup,hold}, coords{inst: [x0,y0,x1,y1]}, unavailable)."""
    out = {"metrics": {}, "clocks": [], "paths": {}, "coords": {}, "unavailable": None}
    sect, buf = None, []
    for ln in text.splitlines():
        if sect is not None:
            if ln.startswith("@@END"):
                out["paths"][sect] = parse_paths("\n".join(buf))
                sect, buf = None, []
            else:
                buf.append(ln)
            continue
        if ln.startswith("@@UNAVAILABLE "):
            out["unavailable"] = ln[len("@@UNAVAILABLE "):].strip()
        elif ln.startswith("@@METRIC "):
            _, k, v = ln.split()
            out["metrics"][k] = float(v)
        elif ln.startswith("@@CLOCK "):
            f = ln.split()
            out["clocks"].append({"name": f[1], "period_ns": float(f[2]),
                                  "setup": None if f[3] == "none" else float(f[3]), "hold": None if f[4] == "none" else float(f[4])})
        elif ln.startswith("@@PATHS "):
            sect, buf = ln.split()[1], []
        elif ln.startswith("@@COORD "):
            f = ln.split()
            out["coords"][f[1]] = [float(x) for x in f[2:6]]
    return out


def _center(bb):
    return {"x_um": round((bb[0] + bb[2]) / 2, 4), "y_um": round((bb[1] + bb[3]) / 2, 4), "bbox_um": bb}


def unavailable(stage, pdk, params, reason, report=None):
    return {"schema": SCHEMA, "stage": stage, "pdk": pdk, "status": "unavailable", "reason": reason,
            "corner": (params or {}).get("corner"), "params": params, "report": report}


def corner_info(pdk, corner):
    """{temp_c, vdd, liberty} of the corner the STA used, from the PDK description (None when it does not say)."""
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import sta_params
        c = sta_params.corners(pdk).get(corner) or {}
    except Exception:
        return None
    if not c:
        return None
    return {"temp_c": c.get("temp_c"), "vdd": c.get("vdd"), "liberty": c.get("liberty_name") or (os.path.basename(c["liberty_image_path"]) if c.get("liberty_image_path") else None)}


def build(raw_text, stage, pdk, params, report=None, tool=None):
    """The sta.json dict from the raw text (None / empty raw -> unavailable)."""
    if not raw_text or not raw_text.strip():
        return unavailable(stage, pdk, params, "STA did not produce a result", report)
    r = parse_raw(raw_text)
    if r["unavailable"]:
        return unavailable(stage, pdk, params, r["unavailable"], report)
    m = r["metrics"]
    if "setup_worst_slack" not in m or not r["clocks"]:
        return unavailable(stage, pdk, params, "STA result is incomplete (no setup slack or no clock)", report)
    n = params.get("report_paths")
    for kind in ("setup", "hold"):
        # report_checks counts per path group (one per clock + the asynchronous group): merge, order by slack, keep the N worst
        r["paths"][kind] = sorted(r["paths"].get(kind, []), key=lambda p: p["slack_ns"])[:n or None]
        for i, p in enumerate(r["paths"].get(kind, []), 1):
            p["rank"], p["kind"] = i, kind
            # path delay = data arrival minus the time of the launch point (clock latency / external delay are not part of the path)
            p["delay_ns"] = round(p["arrival_ns"] - p["stages"][0]["arrival_ns"], 6) if p["stages"] and "arrival_ns" in p else None
            for s in p["stages"]:
                bb = r["coords"].get(s["instance"]) if s["instance"] else None
                s["x_um"], s["y_um"] = (_center(bb)["x_um"], _center(bb)["y_um"]) if bb else (None, None)
            for end, name in (("start", p["startpoint"]), ("end", p["endpoint"])):
                bb = r["coords"].get(name)
                p[end + "_xy"] = _center(bb) if bb else None
    clocks = []
    for c in r["clocks"]:
        fm = None
        if c["setup"] is not None and c["period_ns"] - c["setup"] > 0:
            fm = round(1e3 / (c["period_ns"] - c["setup"]), 3)
        clocks.append({"name": c["name"], "period_ns": c["period_ns"], "setup_worst_slack_ns": c["setup"],
                       "hold_worst_slack_ns": c["hold"], "fmax_mhz": fm})
    crit = min((c for c in r["clocks"] if c["setup"] is not None), key=lambda c: c["setup"], default=None)
    ws = m["setup_worst_slack"]
    tmin = (crit["period_ns"] - crit["setup"]) if crit else None
    res = {"schema": SCHEMA, "stage": stage, "pdk": pdk, "status": "ok", "reason": None, "tool": tool,
           "corner": params.get("corner"), "corner_info": corner_info(pdk, params.get("corner")), "params": params, "time_unit": "ns",
           "setup": {"wns_ns": min(0.0, ws), "tns_ns": m.get("setup_tns"), "worst_slack_ns": ws,
                     "min_period_ns": None if tmin is None else round(tmin, 6),
                     "fmax_mhz": None if not tmin or tmin <= 0 else round(1e3 / tmin, 3),
                     "critical_clock": crit["name"] if crit else None},
           "hold": ({"wns_ns": min(0.0, m["hold_worst_slack"]), "tns_ns": m.get("hold_tns"), "worst_slack_ns": m["hold_worst_slack"]}
                    if "hold_worst_slack" in m else None),
           "clocks": clocks,
           "paths": {"setup": r["paths"].get("setup", []), "hold": r["paths"].get("hold", [])},
           "coordinates": bool(r["coords"]), "report": report}
    return res


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("raw")
    ap.add_argument("out")
    ap.add_argument("--stage", required=True)
    ap.add_argument("--pdk", required=True)
    ap.add_argument("--params", default="{}")
    ap.add_argument("--report")
    ap.add_argument("--tool")
    ap.add_argument("--reason", help="write an `unavailable` result with this reason (STA did not run)")
    a = ap.parse_args(argv)
    params = json.loads(a.params)
    try:
        raw = open(a.raw, errors="replace").read()
    except OSError:
        raw = ""
    doc = unavailable(a.stage, a.pdk, params, a.reason, a.report) if a.reason else build(raw, a.stage, a.pdk, params, a.report, a.tool)
    with open(a.out, "w") as f:
        json.dump(doc, f, indent=1, ensure_ascii=False)
    print("sta.json: %s%s" % (doc["status"], "" if doc["status"] == "ok" else " (%s)" % doc["reason"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
