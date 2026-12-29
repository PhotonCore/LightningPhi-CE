"""gdsfactory component helper used by pds_cli.py (runs in an interpreter that has gdsfactory installed).

  gf_lib.py list                         -> JSON: [{name, doc, params: [{name, default, kind}]}]
  gf_lib.py build NAME PARAMS_JSON DIR [STEM]
                                         -> JSON: {gds, lyp, bbox, ports}  (writes DIR/STEM.gds, or DIR/NAME[_hash].gds,
                                            and a same-named .lyp; ports: name, center, width, orientation)

Uses the generic PDK of gdsfactory (MIT). Only parameters whose defaults are plain JSON values (numbers, strings,
booleans, null, flat lists of numbers) are editable; the rest keep their defaults.
gdsfactory is imported lazily so that `import gf_lib` itself needs nothing beyond the standard library.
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

gf = None
PDK = None


def load():
    """Import gdsfactory and activate the generic PDK (once)."""
    global gf, PDK
    if gf is None:
        import gdsfactory
        from gdsfactory.gpdk import get_generic_pdk
        gf = gdsfactory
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
    load()
    out = []
    for name, func in sorted(PDK.cells.items()):
        d = describe(name, func)
        if d:
            out.append(d)
    return out


def build_cell(name, params_json, out_dir, stem=None):
    load()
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


if __name__ == "__main__":
    if sys.argv[1:2] == ["list"]:
        print(json.dumps(cell_list()))
    elif sys.argv[1:2] == ["build"] and len(sys.argv) in (5, 6):
        print(json.dumps(build_cell(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5] if len(sys.argv) == 6 else None)))
    else:
        raise SystemExit(__doc__)
