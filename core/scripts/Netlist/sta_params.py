#!/usr/bin/env python3
"""STA parameters shared by the `pnr`, `synth` and `place` stages (same names, same meaning).

The registry (scripts/common/flow-stages.json) carries the schema text; `schema_params()` is the single source of it and
test/Netlist/sta_json.py checks the registry against it. Defaults differ per stage because they equal what each stage
hard-coded before these parameters existed (see STAGE_DEFAULTS); a parameter that is not given changes nothing.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "pdk"))

PARAMS = ("clock_period_ns", "clock_uncertainty_ns", "corner", "report_paths", "io_delay_ns", "report_io_paths")
RANGES = {"clock_period_ns": (0.1, 10000), "clock_uncertainty_ns": (0, 1000), "report_paths": (1, 100), "io_delay_ns": (0, 10000)}
CORNERS_ALL = ("tt", "ff")       # union over the PDK profiles (scripts/Netlist/pdk/*.json "sta.corners"); the PDK narrows it further

# What each stage did before the parameters existed. None = "not set": the stage keeps its own behaviour.
STAGE_DEFAULTS = {
    "synth": {"clock_period_ns": 10.0, "clock_uncertainty_ns": 0.3, "corner": "tt", "report_paths": 5, "io_delay_ns": None, "report_io_paths": False},
    # place reads the constraints synth wrote: unset period / uncertainty mean "as in that SDC"
    "place": {"clock_period_ns": None, "clock_uncertainty_ns": None, "corner": "tt", "report_paths": 5, "io_delay_ns": None, "report_io_paths": False},
    "pnr": {"clock_period_ns": 10.0, "clock_uncertainty_ns": 0.0, "corner": "tt", "report_paths": 5, "io_delay_ns": None, "report_io_paths": False},
}


class StaParamError(ValueError):
    pass


def corners(pdk):
    """Corners the PDK profile supports (liberty shipped for them): {name: info}."""
    import pdk as pdklib
    d = pdklib.load(pdk)
    sta = d.get("sta") or {}
    return dict(sta.get("corners") or {})


def normalize(params, stage, pdk):
    """Fill the stage defaults and validate against the ranges and the PDK's corners. Returns a new dict (all six keys)."""
    p = dict(params or {})
    unknown = sorted(set(p) - set(PARAMS))
    if unknown:
        raise StaParamError("unknown STA parameter(s): %s" % ", ".join(unknown))
    out = dict(STAGE_DEFAULTS[stage])
    ok = corners(pdk)
    if "corner" not in {k for k, v in p.items() if v is not None} and out["corner"] not in ok and ok:
        out["corner"] = next(iter(ok))          # the first corner the PDK lists (gf180: tt), not a corner it does not have
    out.update({k: v for k, v in p.items() if v is not None})
    for k, (lo, hi) in RANGES.items():
        v = out[k]
        if v is None:
            continue
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not lo <= v <= hi:
            raise StaParamError("%s must be a number in [%g, %g]" % (k, lo, hi))
    if out["report_paths"] is not None and not isinstance(out["report_paths"], int):
        raise StaParamError("report_paths must be an integer")
    if not isinstance(out["report_io_paths"], bool):
        raise StaParamError("report_io_paths must be a boolean")
    if out["corner"] not in ok:
        raise StaParamError("corner %r is not available for PDK %s (available: %s)" % (out["corner"], pdk, ", ".join(sorted(ok)) or "none"))
    return out


def schema_params():
    """The params_schema entries (in registry order) of the six parameters."""
    return {
        "clock_period_ns": {"type": "number", "minimum": 0.1, "maximum": 10000, "flag": "--clock-period", "label": "Clock period (ns)",
                            "description": "Period of the clock constraint (ns). Default: 10 for synth and pnr; place keeps the period of the synthesis constraints."},
        "clock_uncertainty_ns": {"type": "number", "minimum": 0, "maximum": 1000, "flag": "--clock-uncertainty", "label": "Clock uncertainty (ns)",
                                 "description": "Setup and hold margin subtracted from every clocked path (ns). Default: 0.3 for synth, 0 for pnr; place keeps the synthesis constraints."},
        "corner": {"type": "string", "enum": list(CORNERS_ALL), "flag": "--corner", "label": "Process corner",
                   "description": "Process corner of the timing analysis (default tt). For pnr on gf180mcuD it also selects the corner of the whole flow (liberty and RC rules: tt 25 °C / 5.0 V, ff -40 °C / 5.5 V). Only the corners the PDK provides are accepted."},
        "report_paths": {"type": "integer", "minimum": 1, "maximum": 100, "flag": "--report-paths", "label": "Critical paths reported",
                         "description": "Number of worst setup paths and of worst hold paths listed in sta.json (default 5)."},
        "io_delay_ns": {"type": "number", "minimum": 0, "maximum": 10000, "flag": "--io-delay", "label": "I/O delay (ns)",
                        "description": "Input and output delay applied to every non-clock port, relative to the clock (ns). Default: not set, ports are unconstrained."},
        "report_io_paths": {"type": "boolean", "flag": "--report-io-paths", "label": "Report I/O paths",
                            "description": "List paths that start at an input port or end at an output port in sta.json (default off: register-to-register only). WNS, TNS and fmax always count every constrained path."},
    }


# ---------------------------------------------------------------- shell side: validate early, pass only what was given
ENV_NAMES = {"clock_period_ns": "STA_CLOCK_NS", "clock_uncertainty_ns": "STA_UNCERTAINTY_NS", "corner": "STA_CORNER",
             "report_paths": "STA_PATH_COUNT", "io_delay_ns": "STA_IO_DELAY_NS", "report_io_paths": "STA_REPORT_IO"}


def env_tokens(given, stage, pdk):
    """Validate `given` (only the parameters the user set) and return the `NAME=value` tokens for exactly those. A stage run without
    any of the parameters gets no token, so nothing in the script path changes."""
    normalize(given, stage, pdk)
    out = []
    for k in PARAMS:
        v = given.get(k)
        if v is None or (k == "report_io_paths" and not v):
            continue
        out.append("%s=%s" % (ENV_NAMES[k], "1" if v is True else "%g" % v if isinstance(v, float) else v))
    return out


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description="print the environment tokens of the given STA parameters (validated)")
    ap.add_argument("stage", choices=sorted(STAGE_DEFAULTS))
    ap.add_argument("pdk")
    ap.add_argument("--clock-period", type=float)
    ap.add_argument("--clock-uncertainty", type=float)
    ap.add_argument("--corner")
    ap.add_argument("--report-paths", type=int)
    ap.add_argument("--io-delay", type=float)
    ap.add_argument("--report-io-paths", action="store_true")
    a = ap.parse_args(argv)
    given = {"clock_period_ns": a.clock_period, "clock_uncertainty_ns": a.clock_uncertainty, "corner": a.corner,
             "report_paths": a.report_paths, "io_delay_ns": a.io_delay, "report_io_paths": a.report_io_paths or None}
    try:
        print(" ".join(env_tokens({k: v for k, v in given.items() if v is not None}, a.stage, a.pdk)))
    except StaParamError as e:
        print("STA parameters: %s" % e, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
