#!/usr/bin/env python3
"""LightningPDS command line (pic/common/pds/pds_cli.py) and the flow stage pds_build.

    python3 test/common/ce_pds_cli.py          # LF_GDSFACTORY_PYTHON selects the interpreter that has gdsfactory

Part 1 (standard library only, no gdsfactory needed):
  - usage errors exit 64; unknown / planned methods exit 3 with an explicit message and a result.json; a missing
    interpreter exits 2 and generates nothing; `solvers` lists the backends (only gdsfactory can be ready)
  - registry <-> command line: pds_build declares --task as a json_file param, its command points to an existing entry,
    outputs are the names the stage writes
  - GPL boundary: pds_cli.py / pds_build.py import neither gdsfactory nor klayout (only a child process does)
Part 2 (real run, needs gdsfactory in LF_GDSFACTORY_PYTHON; missing -> exit 2, not a skip):
  - build writes a valid GDSII stream (records parsed here, with the standard library), .lyp, .json, result.json
  - same task twice -> same GDS bytes; ring radius changes the bounding box; an unknown template exits 1
  - the stage pds_build writes stage.json with the artifacts and metrics
Exit: 0 all passed; 1 an assertion failed; 2 environment not satisfied.
"""
import json
import os
import re
import struct
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
CLI = os.path.join(ROOT, "pic", "common", "pds", "pds_cli.py")
STAGE = os.path.join(ROOT, "pic", "common", "pds_build.py")
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
import flow_stages as FS  # noqa: E402

PY = os.environ.get("LF_GDSFACTORY_PYTHON") or sys.executable
bad = 0
total = 0


def ok(cond, name, why=""):
    global bad, total
    total += 1
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)))
    bad += not cond


def run(args, python=None, script=CLI):
    env = dict(os.environ)
    env["LF_GDSFACTORY_PYTHON"] = python or PY
    p = subprocess.run([sys.executable, script] + args, capture_output=True, text=True, env=env, timeout=600)
    return p.returncode, p.stdout, p.stderr


def wjson(path, obj):
    with open(path, "w") as f:
        json.dump(obj, f)
    return path


def gds_records(path):
    """Parse a GDSII stream into [(record type, payload)]; raises on a malformed stream."""
    data = open(path, "rb").read()
    out, i = [], 0
    while i < len(data):
        n, t = struct.unpack(">HH", data[i:i + 4])
        if n < 4 or i + n > len(data):
            raise ValueError("bad record length at %d" % i)
        out.append((t >> 8, data[i + 4:i + n]))
        i += n
    return out


TASK = {"device": "ring_a", "method": "parametric", "template": "ring_single", "params": {"radius": 10, "gap": 0.2}}


def part1(tmp):
    print("== part 1: command line contract")
    code, out, err = run([])
    ok(code == 64 and "Usage" in err, "no arguments -> 64", (code, err[:60]))
    ok(run(["--help"])[0] == 0, "--help -> 0")
    ok(run(["bogus"])[0] == 64, "unknown command -> 64")
    ok(run(["build", "--out", tmp])[0] == 64, "build without task file -> 64")
    ok(run(["build", os.path.join(tmp, "nope.json"), "--out", tmp])[0] == 64, "unreadable task file -> 64")
    ok(run(["build", wjson(os.path.join(tmp, "nodev.json"), {"method": "parametric"}), "--out", tmp])[0] == 64, "task without device -> 64")
    ok(run(["build", wjson(os.path.join(tmp, "baddev.json"), {"device": "../x"}), "--out", tmp])[0] == 64, "device name with a path -> 64")
    ok(run(["build", "x.json", "--bogus"])[0] == 64, "unknown option -> 64")

    o = os.path.join(tmp, "o_adj")
    code, _, err = run(["build", wjson(os.path.join(tmp, "adj.json"), {"device": "mmi", "method": "adjoint", "solver": "meep-adjoint"}), "--out", o])
    res = json.load(open(os.path.join(o, "result.json")))
    ok(code == 3 and "not implemented" in err and res["status"] == "not-implemented", "adjoint task -> 3, message and result.json say not implemented", (code, err))
    for m in ("surrogate", "circuit", "cloud"):
        ok(run(["build", wjson(os.path.join(tmp, m + ".json"), {"device": "d", "method": m}), "--out", os.path.join(tmp, "o_" + m)])[0] == 3, "method %s -> 3" % m)

    o = os.path.join(tmp, "o_miss")
    code, _, err = run(["build", wjson(os.path.join(tmp, "t.json"), TASK), "--out", o], python=os.path.join(tmp, "no-such-python"))
    res = json.load(open(os.path.join(o, "result.json")))
    ok(code == 2 and res["status"] == "unavailable" and "interpreter not found" in err and not os.path.exists(os.path.join(o, "ring_a", "ring_a.gds")),
       "missing interpreter -> 2, nothing generated", (code, err))
    o = os.path.join(tmp, "o_mix")
    code, _, _ = run(["build", wjson(os.path.join(tmp, "mix.json"), {"tasks": [TASK, {"device": "adj", "method": "adjoint"}]}), "--out", o], python=os.path.join(tmp, "no-such-python"))
    ok(code == 2, "mixed missing dependency + not implemented -> 2 (dependency wins)", code)

    code, out, _ = run(["solvers"], python=os.path.join(tmp, "no-such-python"))
    rows = {r["id"]: r for r in json.loads(out)}
    ok(code == 0 and rows["gdsfactory"]["state"] == "unavailable" and rows["gdsfactory"]["missing"]
       and all(r["state"] == "not-implemented" for k, r in rows.items() if k != "gdsfactory")
       and {"meep-adjoint", "fdfd-adjoint", "fno", "tidy3d", "mcp"} <= set(rows), "solvers: gdsfactory unavailable, the rest not-implemented", out[:200])

    print("== part 1: registry and boundary")
    st = next(s for s in FS.load_doc()["stages"] if s["id"] == "pds_build")
    sch = st["params_schema"]["params"]
    ok(sch["task"]["as"] == "json_file" and sch["task"]["flag"] == "--task" and st["params_schema"]["required"] == ["task"], "pds_build: --task json_file, required")
    ok(os.path.isfile(os.path.join(ROOT, re.search(r"python3 (\S+)", st["command"]).group(1))), "pds_build command points to an existing entry")
    ok([o["file"] for o in st["outputs"]] == ["layout.gds", "layout.lyp", "layout.json", "result.json"], "pds_build outputs = files the stage writes")
    props = sch["task"]["properties"]
    ok(props["method"]["enum"] == ["parametric", "adjoint", "surrogate", "circuit"] and "template" in props and "params" in props, "task schema: device / method / template / params")
    for f in (CLI, STAGE):
        src = open(f, encoding="utf-8").read()
        ok(not re.search(r"^\s*(import|from)\s+(gdsfactory|klayout|pya|kfactory)\b", src, re.M), "%s imports neither gdsfactory nor klayout" % os.path.basename(f))


def part2(tmp):
    print("== part 2: real gdsfactory run (%s)" % PY)
    probe = subprocess.run([PY, "-c", "import gdsfactory"], capture_output=True, text=True)
    if probe.returncode != 0:
        print("  gdsfactory is not importable by %s: %s" % (PY, probe.stderr.strip().split("\n")[-1]))
        return False
    o = os.path.join(tmp, "o1")
    task = wjson(os.path.join(tmp, "ring.json"), TASK)
    code, out, err = run(["build", task, "--out", o])
    ok(code == 0, "build ring_single -> 0", (code, err))
    d = os.path.join(o, "ring_a")
    gds = os.path.join(d, "ring_a.gds")
    ok(all(os.path.isfile(os.path.join(d, "ring_a" + e)) for e in (".gds", ".lyp", ".json")), "gds / lyp / json written")
    recs = gds_records(gds)
    types = [t for t, _ in recs]
    names = [p.rstrip(b"\0").decode() for t, p in recs if t == 0x06]
    ok(types[0] == 0x00 and types[-1] == 0x04 and 0x05 in types and 0x08 in types, "GDSII stream: HEADER first, ENDLIB last, has BGNLIB and BOUNDARY records", types[:3])
    ok(any(n.startswith("ring_single") for n in names), "structure named after the template", names)
    res = json.load(open(os.path.join(o, "result.json")))
    t0 = res["tasks"][0]
    ok(res["status"] == "ok" and t0["status"] == "ok" and len(t0["ports"]) == 2 and t0["bbox"][0] > 20, "result.json: ok, 2 ports, bbox", t0.get("bbox"))
    meta = json.load(open(os.path.join(d, "ring_a.json")))
    ok(meta["gds"] == "ring_a.gds" and meta["template"] == "ring_single" and meta["params"] == TASK["params"] and meta["method"] == "parametric", "build record json")
    code, _, _ = run(["build", task, "--out", os.path.join(tmp, "o2")])
    ok(code == 0 and open(gds, "rb").read() == open(os.path.join(tmp, "o2", "ring_a", "ring_a.gds"), "rb").read(), "same task -> same GDS bytes")
    big = dict(TASK, device="ring_b", params={"radius": 20, "gap": 0.2})
    code, _, _ = run(["build", wjson(os.path.join(tmp, "big.json"), big), "--out", os.path.join(tmp, "o3")])
    r3 = json.load(open(os.path.join(tmp, "o3", "result.json")))["tasks"][0]
    ok(code == 0 and r3["bbox"][0] > t0["bbox"][0] + 15, "larger radius -> larger bbox", (t0["bbox"], r3.get("bbox")))
    code, _, err = run(["build", wjson(os.path.join(tmp, "bt.json"), dict(TASK, template="no_such_cell")), "--out", os.path.join(tmp, "o4")])
    ok(code == 1 and "no_such_cell" in err, "unknown template -> 1", (code, err))
    code, out, _ = run(["solvers"])
    ok(code == 0 and json.loads(out)[0]["state"] == "ready", "solvers: gdsfactory ready")
    code, _, err = run(["build", wjson(os.path.join(tmp, "multi.json"), {"tasks": [TASK, dict(TASK, device="ring_c", params={"radius": 5})]}), "--out", os.path.join(tmp, "o5")])
    ok(code == 0 and os.path.isfile(os.path.join(tmp, "o5", "ring_c", "ring_c.gds")), "tasks list builds several devices", (code, err))

    print("== part 2: flow stage")
    r = os.path.join(tmp, "run1")
    code, _, err = run(["--run", r, "--task", task], script=STAGE)
    ok(code == 0, "pds_build stage -> 0", (code, err))
    sj = json.load(open(os.path.join(r, "pds_build", "stage.json")))
    ok(sj["status"] == "ok" and {"layout.gds", "layout.lyp", "layout.json", "result.json"} <= {a["path"] for a in sj["artifacts"]}, "stage.json ok with artifacts")
    ok(sj["metrics"]["template"] == "ring_single" and sj["metrics"]["n_ports"] == 2, "stage metrics")
    ok(open(os.path.join(r, "pds_build", "layout.gds"), "rb").read() == open(gds, "rb").read(), "stage GDS = command-line GDS")
    r2 = os.path.join(tmp, "run2")
    code, _, _ = run(["--run", r2, "--task", wjson(os.path.join(tmp, "adj2.json"), {"device": "d", "method": "adjoint"})], script=STAGE)
    sj = json.load(open(os.path.join(r2, "pds_build", "stage.json")))
    ok(code == 3 and sj["status"] == "failed", "stage with an adjoint task -> 3, stage failed", (code, sj["status"]))
    return True


def main():
    with tempfile.TemporaryDirectory() as tmp:
        part1(tmp)
        have = part2(tmp)
    print("%d checks, %d failed" % (total, bad))
    if bad:
        return 1
    if not have:
        print("environment not satisfied: gdsfactory is missing, part 2 did not run")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
