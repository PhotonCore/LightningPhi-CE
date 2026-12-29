#!/usr/bin/env python3
"""
Analog cell library for the Layout view, built on gLayout (OpenFASOC).

    glayout_cells.py list  <pdk>                              -> {"cells": [...], "notes": [...]}
    glayout_cells.py build <pdk> <cell> <params-json> <out.gds> -> {"gds", "netlist", "top", "bbox", "params"}

Runs in the gLayout venv (scripts/install-glayout.sh) inside the analog tools container. <pdk> is the PDK
directory name used by chips.json (ihp-sg13g2, sky130A, gf180mcuD). build writes <out>.gds with the top cell
named after the file stem, and next to it <stem>.spice: a flat LVS reference netlist (M devices, SI units,
subcircuit = top cell) that the Layout view's LVS picks up by name. Pin labels are placed on the metal
pin / label layers so the extracted netlist has named pins.
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'glayout'))

from lf_netlist import lvs_netlist  # noqa: E402
from lf_pdks import PDKS  # noqa: E402

from glayout.primitives.fet import nmos, pmos  # noqa: E402
from glayout.cells.elementary.diff_pair.diff_pair import diff_pair  # noqa: E402
from glayout.cells.elementary.current_mirror.current_mirror import current_mirror  # noqa: E402
from glayout.cells.composite.diffpair_cmirror_bias.diff_pair_cmirrorbias import diff_pair_ibias  # noqa: E402
from glayout.util.comp_utils import align_comp_to_port  # noqa: E402
import klayout.db as kdb  # noqa: E402
from gdsfactory.components import rectangle  # noqa: E402

# PDK layers that must not be written. SG13G2: gLayout maps its n+ implant to nSD (7/0), but in SG13G2 plain
# NMOS / n-taps carry no nSD (n-type Activ is Activ without pSD) and the LVS deck excludes any MOS touching nSD.
STRIP_LAYERS = {'ihp-sg13g2': [(7, 0)]}

# How each PDK's KLayout LVS deck wants the reference netlist (see lf_netlist.lvs_netlist)
LVS_STYLE = {
    'ihp-sg13g2': {'unit': 'u', 'combine': True},
    'gf180mcuD': {'unit': 'u', 'combine': False},
    'sky130A': {'unit': 'u', 'combine': True, 'nfet_bulk': 'sky130_gnd'},
}


def P(name, label, kind, default, unit=None, choices=None, minimum=None):
    p = {'name': name, 'label': label, 'kind': kind, 'default': default, 'unit': unit}
    if choices:
        p['choices'] = [{'value': c, 'label': c} for c in choices]
    if minimum is not None:
        p['min'] = minimum
    return p


FET_PARAMS = [
    P('width', 'Finger width', 'number', 2.0, 'um'),
    P('length', 'Channel length (0 = minimum)', 'number', 0.0, 'um'),
    P('fingers', 'Fingers', 'int', 4, minimum=1),
    P('multipliers', 'Multipliers (rows)', 'int', 1, minimum=1),
    P('with_dummy', 'Dummy fingers at both ends', 'bool', True),
]


def _len(v):
    return None if not v else float(v)


def _metal_of(pdk, layer):
    """The gLayout metal whose drawing layer a port sits on (for its pin / label layers)."""
    for g in ('met1', 'met2', 'met3', 'met4', 'met5'):
        try:
            if tuple(pdk.get_glayer(g)) == tuple(layer):
                return g
        except Exception:
            pass
    return 'met1'


def label_pins(comp, pdk, pins):
    """A pin rectangle + text label at each (text, port) on that port's metal. The rectangle sits on the
    inside of the port edge and is no wider than the port: SG13G2 requires pin shapes fully inside the drawn
    metal (Pin.e / Pin.f), and a label off the metal is not picked up by LVS. (gLayout's own add_*_labels
    place the square outside the edge.)"""
    comp.unlock()
    inward = {0: ('l', 'c'), 90: ('c', 'b'), 180: ('r', 'c'), 270: ('c', 't')}
    for text, port in pins:
        prt = comp.ports[port]
        metal = _metal_of(pdk, prt.layer)
        side = pdk.snap_to_2xgrid(min(0.27, prt.width))
        rect = rectangle(layer=pdk.get_glayer(f'{metal}_pin'), size=(side, side), centered=True).copy()
        rect.add_label(text=text, layer=pdk.get_glayer(f'{metal}_label'))
        comp.add(align_comp_to_port(rect, prt, alignment=inward.get(round(prt.orientation) % 360, ('c', 'c'))))
    return comp.flatten()


def _fet(kind):
    def build(pdk, p, pdk_name):
        args = dict(width=p['width'], fingers=int(p['fingers']), multipliers=int(p['multipliers']), length=_len(p['length']),
                    with_dummy=bool(p['with_dummy']), with_tie=True, with_substrate_tap=False)
        if kind == 'nfet':
            # no deep n-well in a library cell (SG13G2's mapping has no such layer at all)
            c = nmos(pdk, with_dnwell=False, **args)
        else:
            c = pmos(pdk, **args)
        net = c.info['netlist']
        c = label_pins(c, pdk, [('D', 'multiplier_0_drain_N'), ('G', 'multiplier_0_gate_S'), ('S', 'multiplier_0_source_S'), ('B', 'tie_N_top_met_N')])
        c.info['netlist'] = net
        return c
    return build


def _diff_pair(pdk, p, pdk_name):
    c = diff_pair(pdk, width=p['width'], fingers=int(p['fingers']), length=_len(p['length']), n_or_p_fet=p['device'] == 'nfet', dum_net='B')
    net = c.info['netlist']
    # same ports as gLayout's add_df_labels
    c = label_pins(c, pdk, [('VTAIL', 'bl_multiplier_0_source_S'), ('VDD1', 'tl_multiplier_0_drain_N'), ('VDD2', 'tr_multiplier_0_drain_N'),
                            ('B', 'tap_N_top_met_S'), ('VP', 'br_multiplier_0_gate_S'), ('VN', 'bl_multiplier_0_gate_S')])
    c.info['netlist'] = net
    return c


def _current_mirror(pdk, p, pdk_name):
    c = current_mirror(pdk, numcols=int(p['numcols']), device=p['device'], width=p['width'], length=_len(p['length']))
    net = c.info['netlist']
    # same ports as gLayout's add_cm_labels
    c = label_pins(c, pdk, [('VSS', 'fet_A_source_E'), ('VREF', 'fet_A_drain_N'), ('VOUT', 'fet_B_drain_N'), ('B', 'welltie_S_top_met_S')])
    c.info['netlist'] = net
    return c


def _dpibias(pdk, p, pdk_name):
    return diff_pair_ibias(pdk, half_diffpair_params=(p['dp_width'], _len(p['dp_length']) or pdk.get_grule('poly')['min_width'], int(p['dp_fingers'])),
                           diffpair_bias=(p['bias_width'], _len(p['bias_length']) or 1.0, int(p['bias_cols'])))


CELLS = {
    'nmos': {'label': 'NMOS', 'doc': 'Multi-finger NMOS with dummies and a substrate tie ring. Pins D, G, S, B.',
             'params': FET_PARAMS, 'build': _fet('nfet')},
    'pmos': {'label': 'PMOS', 'doc': 'Multi-finger PMOS in an n-well with dummies and a well tie ring. Pins D, G, S, B.',
             'params': FET_PARAMS, 'build': _fet('pfet')},
    'diff_pair': {'label': 'Differential pair', 'doc': 'Common-centroid differential pair (two rows, shared source), dummies and tap ring. Pins VP, VN, VDD1, VDD2, VTAIL, B.',
                  'params': [P('device', 'Device', 'string', 'nfet', choices=['nfet', 'pfet']), P('width', 'Finger width', 'number', 2.0, 'um'),
                             P('length', 'Channel length (0 = minimum)', 'number', 0.0, 'um'), P('fingers', 'Fingers per device', 'int', 4, minimum=2)],
                  'build': _diff_pair},
    'current_mirror': {'label': 'Current mirror', 'doc': 'Interdigitated two-transistor current mirror (reference A, mirror B) with dummies and tie. Pins VREF, VOUT, VSS, B.',
                       'params': [P('device', 'Device', 'string', 'nfet', choices=['nfet', 'pfet']), P('numcols', 'Columns (fingers per device)', 'int', 3, minimum=1),
                                  P('width', 'Finger width', 'number', 2.0, 'um'), P('length', 'Channel length (0 = minimum)', 'number', 0.0, 'um')],
                       'build': _current_mirror},
    'diff_pair_ibias': {'label': 'Differential pair + tail current mirror', 'doc': 'NMOS differential pair biased by an interdigitated current-mirror tail source. Pins VP, VN, VDD1, VDD2, IBIAS, VSS, B.',
                        'params': [P('dp_width', 'Pair: finger width', 'number', 2.0, 'um'), P('dp_length', 'Pair: length (0 = minimum)', 'number', 0.0, 'um'),
                                   P('dp_fingers', 'Pair: fingers', 'int', 4, minimum=2), P('bias_width', 'Tail: finger width', 'number', 2.0, 'um'),
                                   P('bias_length', 'Tail: length', 'number', 1.0, 'um'), P('bias_cols', 'Tail: columns', 'int', 4, minimum=1)],
                        'build': _dpibias},
}


def cmd_list(pdk_name):
    if pdk_name not in PDKS:
        raise SystemExit(f'no gLayout mapping for PDK {pdk_name}; supported: {", ".join(PDKS)}')
    cells = [{'lib': 'gLayout', 'name': k, 'label': v['label'], 'doc': v['doc'], 'params': v['params']} for k, v in CELLS.items()]
    notes = ['IHP SG13G2 uses a patched gLayout mapping (contact / via enclosures, 5 nm grid, no nSD).'] if pdk_name == 'ihp-sg13g2' else []
    print(json.dumps({'cells': cells, 'notes': notes}))


def cmd_build(pdk_name, cell, params_json, out_gds):
    pdk = PDKS[pdk_name]
    spec = CELLS[cell]
    params = {p['name']: p['default'] for p in spec['params']}
    params.update(json.loads(params_json or '{}'))
    stem = re.sub(r'\.gds$', '', os.path.basename(out_gds))
    pdk.activate()
    comp = spec['build'](pdk, params, pdk_name)
    netlist = comp.info['netlist'].generate_netlist()
    comp.name = stem
    for layer in STRIP_LAYERS.get(pdk_name, []):
        comp = comp.remove_layers(layers=[layer]) or comp
    os.makedirs(os.path.dirname(out_gds), exist_ok=True)
    comp.write_gds(out_gds)
    # gdsfactory renames a top cell whose name is taken by a cell gLayout built on the way (current_mirror ->
    # "current_mirror$1"); LVS looks the top cell up by the file stem, so force the name
    layout = kdb.Layout()
    layout.read(out_gds)
    top = layout.top_cell()
    if top.name != stem:
        clash = layout.cell(stem)
        if clash is not None:
            clash.name = f'{stem}_sub'
        top.name = stem
        layout.write(out_gds)
    top_net = re.findall(r'^\.subckt\s+(\S+)', netlist, re.M | re.I)[-1]
    models = {pdk.models['nfet'], pdk.models['pfet']}
    style = LVS_STYLE.get(pdk_name, {})
    nfet_bulk = {pdk.models['nfet']: style['nfet_bulk']} if style.get('nfet_bulk') else None
    ref = lvs_netlist(netlist, stem, models, aliases={'DUM': 'B'}, unit=style.get('unit', 'u'), combine=style.get('combine', True), bulk=nfet_bulk)
    spice = re.sub(r'\.gds$', '.spice', out_gds)
    with open(spice, 'w') as f:
        f.write(ref)
    # gLayout's own (hierarchical) netlist, for reference; not a netlist extension so the LVS dialog does not offer it
    with open(re.sub(r'\.gds$', '.glayout.txt', out_gds), 'w') as f:
        f.write(netlist)
    bb = comp.bbox
    print(json.dumps({'gds': out_gds, 'netlist': spice, 'top': stem, 'source_top': top_net,
                      'bbox': [round(bb[1][0] - bb[0][0], 3), round(bb[1][1] - bb[0][1], 3)], 'params': params}))


if __name__ == '__main__':
    if len(sys.argv) >= 3 and sys.argv[1] == 'list':
        cmd_list(sys.argv[2])
    elif len(sys.argv) >= 6 and sys.argv[1] == 'build':
        cmd_build(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    else:
        raise SystemExit(__doc__)
