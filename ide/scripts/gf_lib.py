"""gdsfactory component library helper for the IDE's Layout view (runs in vendor/gdsfactory-venv).

  gf_lib.py list                         -> JSON: [{name, doc, params: [{name, default, kind}]}]
  gf_lib.py build NAME PARAMS_JSON DIR [STEM]
                                         -> JSON: {gds, lyp, bbox, ports}  (writes DIR/STEM.gds, or DIR/NAME[_hash].gds,
                                            and a same-named .lyp; ports: name, center, width, orientation)
  gf_lib.py request FILE                 -> sandbox mode (tools.sock "python" tool): FILE is JSON {cmd: list|build, name, params, stem};
                                            writes $ACCEL_WORK_OUT/result.json (and the GDS / lyp, paths relative to that directory)

Uses the generic PDK. Only parameters whose defaults are plain JSON values (numbers, strings, booleans, null,
flat lists of numbers) are editable; the rest keep their defaults.
"""
import hashlib
import inspect
import json
import os
import sys
import warnings

warnings.filterwarnings("ignore")
# the one-shot sandbox runs as a uid with no passwd entry; gdsfactory's import calls getpass.getuser()
os.environ.setdefault("USER", "designer")

import gdsfactory as gf  # noqa: E402
from gdsfactory.gpdk import get_generic_pdk  # noqa: E402

PDK = get_generic_pdk()
PDK.activate()


def kind_of(value):
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if value is None:
        return "null"
    if isinstance(value, (list, tuple)) and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in value):
        return "numbers"
    return None


def describe(name, func):
    try:
        sig = inspect.signature(func)
    except (TypeError, ValueError):
        return None
    params = []
    for p in sig.parameters.values():
        if p.kind in (p.VAR_POSITIONAL, p.VAR_KEYWORD) or p.default is inspect.Parameter.empty:
            continue
        kind = kind_of(p.default)
        if kind:
            params.append({"name": p.name, "default": list(p.default) if kind == "numbers" else p.default, "kind": kind})
    doc = (inspect.getdoc(func) or "").strip().split("\n")[0]
    return {"name": name, "doc": doc, "params": params}


def cell_list():
    out = []
    for name, func in sorted(PDK.cells.items()):
        d = describe(name, func)
        if d:
            out.append(d)
    return out


def build_cell(name, params_json, out_dir, stem=None):
    params = json.loads(params_json or "{}")
    if name not in PDK.cells:
        raise SystemExit(f"unknown component {name!r}")
    c = gf.get_component(name, **params)
    os.makedirs(out_dir, exist_ok=True)
    suffix = ("_" + hashlib.sha1(json.dumps(params, sort_keys=True).encode()).hexdigest()[:8]) if params else ""
    stem = os.path.join(out_dir, stem or f"{name}{suffix}")
    c.write_gds(stem + ".gds")
    PDK.get_layer_views().to_lyp(stem + ".lyp")
    bb = c.dbbox()
    ports = [{"name": p.name, "center": [float(p.center[0]), float(p.center[1])], "width": float(p.width),
              "orientation": float(p.orientation)} for p in c.ports]
    return {"gds": stem + ".gds", "lyp": stem + ".lyp", "bbox": [bb.width(), bb.height()], "ports": ports}


def cmd_request(path):
    with open(path) as f:
        req = json.load(f)
    out_dir = os.environ["ACCEL_WORK_OUT"]
    if req["cmd"] == "list":
        result = cell_list()
    else:
        result = build_cell(req["name"], json.dumps(req.get("params") or {}), out_dir, req.get("stem"))
        result.update(gds=os.path.basename(result["gds"]), lyp=os.path.basename(result["lyp"]))
    with open(os.path.join(out_dir, "result.json"), "w") as f:
        json.dump(result, f)


if __name__ == "__main__":
    if sys.argv[1:2] == ["list"]:
        print(json.dumps(cell_list()))
    elif sys.argv[1:2] == ["build"] and len(sys.argv) in (5, 6):
        print(json.dumps(build_cell(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5] if len(sys.argv) == 6 else None)))
    elif sys.argv[1:2] == ["request"] and len(sys.argv) == 3:
        cmd_request(sys.argv[2])
    else:
        raise SystemExit(__doc__)
