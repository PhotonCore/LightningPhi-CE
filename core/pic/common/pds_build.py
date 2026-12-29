#!/usr/bin/env python3
"""Flow stage pds_build: one parametric device layout through the LightningPDS command line (pds/pds_cli.py).

    scripts/photonics-tools.sh exec python3 pic/common/pds_build.py --run <run dir> --task <task.json>

The task is one PDS task object: {"device": ..., "method": "parametric", "template": <gdsfactory component>, "params": {...}}.
Outputs in the stage directory: layout.gds, layout.lyp, layout.json (build record), result.json (same shape as pds_cli.py).
Exit codes: 0 success; 1 build failed; 2 a dependency is missing (gdsfactory); 3 backend not implemented; 64 bad task file.
Standard library only; gdsfactory runs in a child process (see pds/pds_cli.py).
"""
from __future__ import annotations

import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "scripts", "common"))
sys.path.insert(0, os.path.join(HERE, "pds"))
import pds_cli  # noqa: E402
import runlog  # noqa: E402

STAGE = "pds_build"
STEM = "layout"


class Failed(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


def run_stage(a):
    try:
        tasks = pds_cli.load_tasks(a.task)
    except (OSError, ValueError, AttributeError) as e:
        raise Failed(pds_cli.USAGE, "cannot read task file %s: %s" % (a.task, e))
    if len(tasks) != 1:
        raise Failed(pds_cli.USAGE, "this stage takes exactly one task (use pds_cli.py build for several)")
    task = tasks[0]
    run = runlog.Run.open(a.run, name="pds-build", target="photonic/" + STAGE)
    with run.stage(STAGE, params={"task": a.task}) as st:
        o = pds_cli.build_task(task, st.dir, stem=STEM)
        if o["status"] == "ok":
            # paths in the stage record are relative to the stage directory
            o.update(gds=os.path.basename(o["gds"]), lyp=os.path.basename(o["lyp"]) if o.get("lyp") else None, meta=STEM + ".json")
        st.save_json("result.json", {"status": "ok" if o["status"] == "ok" else o["status"], "tasks": [o]})
        if o["status"] != "ok":
            raise Failed(pds_cli.CODES[o["status"]], "%s: %s" % (o["status"], o["error"]))
        for f in (STEM + ".gds", STEM + ".lyp", STEM + ".json"):
            if os.path.isfile(os.path.join(st.dir, f)):
                st.add(f)
        st.metrics.update(device=o["device"], method=task["method"], template=task["template"], bbox_um=o["bbox"], n_ports=len(o["ports"] or []),
                          scope_note="deterministic gdsfactory generic-PDK parametric layout; no DRC / signoff")
        print("pds_build: %s -> %s" % (o["device"], o["gds"]))
    return o


def main(argv=None):
    ap = argparse.ArgumentParser(prog=STAGE, description=__doc__.split("\n")[0])
    ap.add_argument("--run", required=True, help="run directory")
    ap.add_argument("--task", required=True, help="PDS task file (JSON)")
    a = ap.parse_args(argv)
    try:
        run_stage(a)
    except Failed as e:
        print("%s: %s" % (STAGE, e), file=sys.stderr)
        return e.code
    except runlog.StageRefused as e:
        raise e.exit()
    except Exception as e:  # noqa: BLE001  the stage is already recorded as failed
        print("%s: %s" % (STAGE, e), file=sys.stderr)
        return pds_cli.FAILED
    return pds_cli.OK


if __name__ == "__main__":
    sys.exit(main())
