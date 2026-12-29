#!/usr/bin/env python3
"""Stand-in for accel-dse pic/common/floorplan.py (same command line, same exit codes, same stderr JSON line) so the interface suite
needs no gdsfactory / SiEPIC library. It applies the frame rule and the GC pitch rule on the spec numbers only; the real tool is covered by
the design repository tests (test/common/photonic_floorplan.py) and by the P2 acceptance suite."""
import json, os, sys

FRAME = (605.0, 410.0)
a = sys.argv[1:]
if a[0] != 'build':
    sys.exit(2)
spec = json.load(open(a[1]))
out = a[a.index('--out') + 1]
viol = []
for d in spec.get('devices', []):
    if not (0 <= d['x_um'] <= FRAME[0] - 10 and 0 <= d['y_um'] <= FRAME[1] - 10):
        viol.append({"code": "out_of_frame", "message": "%s is outside the chip frame" % d['name']})
g = spec.get('gc_array')
if g and g['y0_um'] + 127 * (g['n'] - 1) > FRAME[1]:
    viol.append({"code": "out_of_frame", "message": "GC%d is outside the chip frame" % (g['n'] - 1)})
if viol and '--allow-violations' not in a:
    sys.stderr.write(json.dumps({"error": "Floorplan check failed (%d)" % len(viol), "code": "violations", "violations": viol}) + "\n")
    sys.exit(2)
fp = os.path.join(out, 'floorplan')
os.makedirs(fp, exist_ok=True)
open(os.path.join(fp, spec['chip'] + '.gds'), 'wb').write(b'stub')
pos = [[g['x_um'], g['y0_um'] + 127 * i] for i in range(g['n'])] if g else []
doc = {"schema": 1, "chip": spec['chip'], "pdk": spec['pdk'], "profile_digest": "stub",
       "frame": {"layer": "FLOORPLAN", "size_um": list(FRAME), "bbox_um": [0, 0, FRAME[0], FRAME[1]]},
       "placements": [dict(d, bbox_um=[d['x_um'], d['y_um'], d['x_um'] + 10, d['y_um'] + 10], ports=[]) for d in spec.get('devices', [])],
       "gc_array": {"cell": "GC_TE_1550_8degOxide_BB", "axis": "y", "n": g['n'], "pitch_um": 127, "min_spacing_um": 60, "x_um": g['x_um'], "y0_um": g['y0_um'], "positions_um": pos} if g else None,
       "checks": {"ok": not viol, "violations": viol}, "gds": {"file": "floorplan/%s.gds" % spec['chip'], "sha256": "stub", "top_cell": "floorplan_" + spec['chip']}}
json.dump(doc, open(os.path.join(fp, spec['chip'] + '.json'), 'w'))
print(json.dumps({"chip": spec['chip'], "ok": not viol}))
