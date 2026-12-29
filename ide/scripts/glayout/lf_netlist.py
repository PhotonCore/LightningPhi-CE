"""
Turn a gLayout netlist into an LVS reference netlist.

gLayout writes transistors as subcircuit instances of the PDK model (`XMAIN1 D G S B sg13_lv_nmos l=0.13 w=2`,
lengths in um without unit) nested in per-cell subcircuits. The PDKs' KLayout LVS decks expect MOS devices
(`M... D G S B sg13_lv_nmos W=2u L=0.13u`). This flattens the hierarchy into one subcircuit named after the
top cell and rewrites the PDK devices as M lines.
"""
import re

UNIT_PARAMS = {'l', 'w'}


def _parse(text):
    subckts, cur = {}, None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith('*'):
            continue
        tok = line.split()
        head = tok[0].lower()
        if head == '.subckt':
            pins = [t for t in tok[2:] if '=' not in t]
            defaults = dict(t.split('=', 1) for t in tok[2:] if '=' in t)
            cur = {'name': tok[1], 'pins': pins, 'defaults': defaults, 'items': []}
            subckts[tok[1].lower()] = cur
        elif head == '.ends':
            cur = None
        elif cur is not None and head[0] == 'x':
            args = [t for t in tok[1:] if '=' not in t]
            params = dict(t.split('=', 1) for t in tok[1:] if '=' in t)
            cur['items'].append({'name': tok[0], 'nodes': args[:-1], 'model': args[-1], 'params': params})
    return subckts


def _si(key, value, unit='u'):
    if key.lower() in UNIT_PARAMS and re.fullmatch(r'-?[\d.]+(e-?\d+)?', value):
        return f'{float(value):g}{unit}'
    return value


def _combine(devices):
    """Merge parallel devices of the same model and length (drain / source interchangeable), summing W,
    the way the extractor reports a multi-finger transistor."""
    merged = {}
    order = []
    for d in devices:
        dn, g, sn, b = d['nodes']
        key = (d['model'], d['params'].get('L'), g, b, tuple(sorted((dn, sn))))
        if key in merged:
            merged[key]['w'] += d['w']
        else:
            merged[key] = {**d, 'w': d['w']}
            order.append(key)
    return [merged[k] for k in order]


def lvs_netlist(text, top, models, top_pins=None, aliases=None, unit='u', combine=True, bulk=None):
    """models: the PDK device model names (e.g. {'sg13_lv_nmos', 'sg13_lv_pmos'}); top: subcircuit to flatten;
    aliases: nets that the layout ties together (e.g. {'DUM': 'B'}: gLayout ties dummy transistors to the bulk).
    The PDKs' LVS decks differ, so the style is a parameter:
      unit    -- suffix for W / L ('u' for all three PDKs in use)
      combine -- merge parallel fingers into one device (SG13G2, SKY130 extract a multi-finger MOS as one device;
                 GF180 extracts one device per finger)
      bulk    -- {model: net} to force a device's bulk (SKY130 puts every NMOS on the global substrate net sky130_gnd)"""
    bulk = bulk or {}
    aliases = {k.lower(): v for k, v in (aliases or {}).items()}
    subckts = _parse(text)
    root = subckts.get(top.lower()) or list(subckts.values())[-1]
    devices = []
    top_pins = set()

    def walk(sub, conn, prefix):
        for it in sub['items']:
            nodes = [conn.get(n, n if n.lower() in ('0', 'gnd') else f'{prefix}{n}') for n in it['nodes']]
            nodes = [aliases.get(n.lower(), n) for n in nodes]
            if it['model'] in models:
                p = {k.lower(): v for k, v in it['params'].items()}
                d, g, src, body = nodes[:4]
                # dummy transistor (drain = gate = source on an internal net): gLayout ties dummies to the bulk
                if d == g == src and d not in top_pins:
                    d = g = src = body
                body = bulk.get(it['model'], body)
                name = f'M{prefix.replace(".", "_")}{it["name"]}'
                w, m = float(p.get('w', '0')), int(float(p.get('m', '1')))
                for k in range(1 if combine else m):
                    devices.append({'name': name if combine or m == 1 else f'{name}_{k}', 'nodes': [d, g, src, body], 'model': it['model'],
                                    'params': {'L': _si('l', p.get('l', '0'), unit)}, 'w': w * m if combine else w})
            else:
                child = subckts.get(it['model'].lower())
                if child is None:
                    raise ValueError(f'unknown subcircuit or model {it["model"]}')
                devices_conn = dict(zip(child['pins'], nodes))
                walk(child, devices_conn, f'{prefix}{it["name"]}.')

    pins = [p for p in (top_pins or root['pins']) if p.lower() not in aliases]
    top_pins = set(pins)
    walk(root, {p: aliases.get(p.lower(), p) for p in root['pins']}, '')
    used = {d['nodes'][3] for d in devices}
    pins += [n for n in dict.fromkeys(bulk.values()) if n in used and n not in pins]
    lines = [f'{d["name"]} {" ".join(d["nodes"])} {d["model"]} L={d["params"]["L"]} W={d["w"]:g}{unit}' for d in (_combine(devices) if combine else devices)]
    return '\n'.join([f'* LVS reference netlist generated from the gLayout netlist of {root["name"]}',
                      f'.SUBCKT {top} {" ".join(pins)}', *lines, f'.ENDS {top}', ''])
