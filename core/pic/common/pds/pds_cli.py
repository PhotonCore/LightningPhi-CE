#!/usr/bin/env python3
"""LightningPDS command line (community edition): files in, files out. Wraps gf_lib.py (gdsfactory parametric layout).

  pds_cli.py build <task.json> --out <dir> [--python <path>]
  pds_cli.py solvers [--python <path>]

This file uses only the standard library. gdsfactory (and the KLayout it pulls in) is used only inside a child
process that runs gf_lib.py, so the command line itself stays free of those imports; point LF_GDSFACTORY_PYTHON
(or --python) at an interpreter that has gdsfactory installed. Only the "parametric" method can run in this edition.
"""
from __future__ import annotations

import datetime
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "gf_lib.py")

OK, FAILED, UNAVAILABLE, NOT_IMPLEMENTED, USAGE = 0, 1, 2, 3, 64

HELP = """Usage:
  pds_cli.py build <task.json> --out <dir> [--python <path>]
  pds_cli.py solvers [--python <path>]
  pds_cli.py --help

build   Read a PDS task (JSON) and generate the layout with the gdsfactory parametric backend.
        The task is one object with "device", "method": "parametric", "template" and "params",
        or {"tasks": [ ... ]} with several of them.
        Writes <dir>/<device>/<device>.gds (+ .lyp, .json) and <dir>/result.json.
solvers List solver backends and their state (only "gdsfactory" can run in this edition).

Environment: LF_GDSFACTORY_PYTHON (Python with gdsfactory; default: the current interpreter).

Exit codes:
  0   success
  1   task or build failed
  2   a required dependency is missing (gdsfactory Python / helper script); nothing was generated
  3   the task needs a backend that is not implemented in this edition
  64  bad command line or task file"""

DEVICE_NAME = re.compile(r"^[A-Za-z][\w.-]*$")
TEMPLATE_NAME = re.compile(r"^[A-Za-z_]\w*$")
#: methods that exist in the data model but have no backend here
PLANNED = {
    "adjoint": "adjoint inverse design (FDFD / Meep / Tidy3D)",
    "surrogate": "FNO surrogate",
    "circuit": "circuit-level generation",
}
MISSING_DEP = re.compile(r"No module named|ModuleNotFoundError|interpreter not found|helper script not found")
SOLVERS = [
    ("gdsfactory", ["parametric"]),
    ("meep-adjoint", ["adjoint"]),
    ("fdfd-adjoint", ["adjoint"]),
    ("fno", ["surrogate"]),
    ("tidy3d", ["adjoint"]),
    ("mcp", ["adjoint", "surrogate"]),
]


def python_of(opt=None):
    return opt or os.environ.get("LF_GDSFACTORY_PYTHON") or sys.executable


def missing(python):
    """What is missing for the gdsfactory backend; an empty list means it can run."""
    out = []
    if not (os.path.isfile(python) and os.access(python, os.X_OK)):
        out.append("gdsfactory Python interpreter not found at %s (set LF_GDSFACTORY_PYTHON or --python)" % python)
    elif subprocess.run([python, "-c", "import gdsfactory"], capture_output=True, text=True).returncode != 0:
        out.append("gdsfactory is not importable by %s (pip install gdsfactory)" % python)
    if not os.path.isfile(SCRIPT):
        out.append("layout helper script not found at %s" % SCRIPT)
    return out


def gf_build(python, name, params, out_dir, stem):
    """Run `gf_lib.py build`; returns {gds, lyp, bbox, ports} or {error}."""
    if not TEMPLATE_NAME.match(name) or not re.match(r"^[\w.-]+$", stem):
        return {"error": "bad component name or file name"}
    if not (os.path.isfile(python) and os.access(python, os.X_OK)):
        return {"error": "gdsfactory Python interpreter not found at %s (set LF_GDSFACTORY_PYTHON or --python)" % python}
    if not os.path.isfile(SCRIPT):
        return {"error": "helper script not found at %s" % SCRIPT}
    try:
        p = subprocess.run([python, SCRIPT, "build", name, json.dumps(params), os.path.abspath(out_dir), stem],
                           capture_output=True, text=True, timeout=300)
    except subprocess.TimeoutExpired:
        return {"error": "gdsfactory build timed out after 300 s"}
    if p.returncode != 0:
        lines = [x for x in p.stderr.strip().split("\n") if x and "Warning" not in x]
        return {"error": lines[-1] if lines else "gf_lib exited with %d" % p.returncode}
    try:
        return json.loads(p.stdout.strip().split("\n")[-1])
    except ValueError:
        return {"error": "gf_lib produced no result"}


def build_task(task, out_dir, python=None, stem=None):
    """Build one task into out_dir (created). Returns an outcome dict: device / status (ok | failed | not-implemented | unavailable) / ..."""
    python = python_of(python)
    device = task["device"]
    method = task.get("method")
    if method != "parametric":
        what = PLANNED.get(method, "unknown method")
        return {"device": device, "status": "not-implemented",
                "error": 'method "%s" (%s) is not implemented in this edition; only "parametric" (gdsfactory) is supported' % (method, what)}
    if not task.get("template"):
        return {"device": device, "status": "failed", "error": 'a parametric task needs a "template" (gdsfactory component name)'}
    params = task.get("params") or {}
    if not isinstance(params, dict):
        return {"device": device, "status": "failed", "error": '"params" must be an object'}
    miss = missing(python)
    if miss:
        return {"device": device, "status": "unavailable", "error": "missing dependency: " + "; ".join(miss)}
    stem = stem or device
    os.makedirs(out_dir, exist_ok=True)
    r = gf_build(python, task["template"], params, out_dir, stem)
    if "error" in r or not r.get("gds"):
        err = r.get("error", "gdsfactory produced no GDS")
        return {"device": device, "status": "unavailable" if MISSING_DEP.search(err) else "failed", "error": err}
    meta = {"gds": os.path.basename(r["gds"]), "lyp": os.path.basename(r["lyp"]) if r.get("lyp") else None, "bbox": r.get("bbox"),
            "ports": r.get("ports"), "built": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
            "method": method, "template": task["template"], "params": params}
    meta_path = os.path.join(out_dir, stem + ".json")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
        f.write("\n")
    return {"device": device, "status": "ok", "gds": r["gds"], "lyp": r.get("lyp"), "meta": os.path.abspath(meta_path),
            "bbox": r.get("bbox"), "ports": r.get("ports")}


def overall(outcomes):
    """Priority: unavailable > not-implemented > failed."""
    has = lambda s: any(o["status"] == s for o in outcomes)  # noqa: E731
    return "unavailable" if has("unavailable") else "not-implemented" if has("not-implemented") else "failed" if has("failed") else "ok"


CODES = {"ok": OK, "failed": FAILED, "unavailable": UNAVAILABLE, "not-implemented": NOT_IMPLEMENTED}


def load_tasks(path):
    with open(path, encoding="utf-8") as f:
        raw = json.load(f)
    lst = raw["tasks"] if isinstance(raw, dict) and isinstance(raw.get("tasks"), list) else [raw]
    if not lst:
        raise ValueError("no tasks")
    for t in lst:
        d = t.get("device") if isinstance(t, dict) else None
        if not isinstance(d, str) or not DEVICE_NAME.match(d):
            raise ValueError('each task needs a valid "device" name (got %s)' % json.dumps(d))
    return lst


def parse_args(argv):
    a = {"help": False, "bad": None, "out": None, "python": None}
    rest = []
    i = 0
    while i < len(argv):
        v = argv[i]
        if v in ("--help", "-h"):
            a["help"] = True
        elif v in ("--out", "--python"):
            i += 1
            if i >= len(argv):
                a["bad"] = "%s needs a value" % v
            else:
                a[v[2:]] = argv[i]
        elif v.startswith("-"):
            a["bad"] = "unknown option %s" % v
        else:
            rest.append(v)
        i += 1
    a["cmd"], a["file"] = (rest + [None, None])[:2]
    if len(rest) > 2:
        a["bad"] = "unexpected argument %s" % rest[2]
    return a


def main(argv=None, out=None, err=None):
    out = out or sys.stdout.write
    err = err or sys.stderr.write
    a = parse_args(sys.argv[1:] if argv is None else argv)
    if a["help"] or not a["cmd"]:
        (out if a["help"] else err)(HELP + "\n")
        return OK if a["help"] else USAGE
    if a["bad"]:
        err("error: %s\n" % a["bad"])
        return USAGE
    python = python_of(a["python"])
    if a["cmd"] == "solvers":
        miss = missing(python)
        rows = []
        for sid, methods in SOLVERS:
            if sid == "gdsfactory":
                rows.append({"id": sid, "methods": methods, "state": "unavailable" if miss else "ready", **({"missing": miss} if miss else {})})
            else:
                rows.append({"id": sid, "methods": methods, "state": "not-implemented"})
        out(json.dumps(rows, indent=2) + "\n")
        return OK
    if a["cmd"] != "build":
        err("error: unknown command %s\n" % a["cmd"])
        return USAGE
    if not a["file"] or not a["out"]:
        err("error: build needs <task.json> and --out <dir>\n")
        return USAGE
    try:
        tasks = load_tasks(a["file"])
    except (OSError, ValueError, AttributeError) as e:
        err("error: cannot read task file %s: %s\n" % (a["file"], e))
        return USAGE
    root = os.path.abspath(a["out"])
    os.makedirs(root, exist_ok=True)
    outcomes = [build_task(t, os.path.join(root, t["device"]), python) for t in tasks]
    status = overall(outcomes)
    with open(os.path.join(root, "result.json"), "w", encoding="utf-8") as f:
        json.dump({"status": status, "tasks": outcomes}, f, indent=2)
        f.write("\n")
    for o in outcomes:
        if o["status"] == "ok":
            out("%s: ok -> %s\n" % (o["device"], o["gds"]))
        else:
            err("%s: %s: %s\n" % (o["device"], o["status"], o["error"]))
    return CODES[status]


if __name__ == "__main__":
    sys.exit(main())
