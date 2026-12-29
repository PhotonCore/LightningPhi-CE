"""
gLayout mapped PDKs used by the LightningPhi analog cell library.

sky130 and gf180 are used as shipped. The IHP SG13G2 mapping shipped with gLayout 0.2.0 fails the PDK's own
KLayout DRC: its rule table is mostly a copy of sky130 with every contact / via enclosure set to 0.0, and it
writes GDS with a 1 nm database unit while SG13G2 requires every shape on a 5 nm grid. This module patches the
mapping in-process (site-packages stay untouched). Values come from the PDK's
libs.tech/klayout/tech/drc/rule_decks/sg13g2_tech_default.json; where a rule has a normal and an end-cap value
(e.g. V1.c 0.01 / V1.c1 0.05) the larger one is used on all sides, since gLayout has a single enclosure per pair.
"""
import copy
import os

os.environ.setdefault('PDK_ROOT', '/data/pdks')

from glayout.pdk import gf180_mapped_pdk, ihp130_mapped_pdk, sky130_mapped_pdk  # noqa: E402

# (glayer1, glayer2) -> rules; written in both key orders because gLayout's cells look them up either way
IHP_RULES = {
    # Cnt.c / Cnt.d: Activ and GatPoly enclosure of Cont >= 0.07
    ('active_diff', 'mcon'): {'min_enclosure': 0.07},
    ('active_tap', 'mcon'): {'min_enclosure': 0.07},
    ('poly', 'mcon'): {'min_enclosure': 0.07, 'min_separation': 0.11},   # Cnt.f: Cont on Activ to GatPoly >= 0.11
    # M1.c / M1.c1: Metal1 enclosure of Cont 0.0, end cap 0.05
    ('mcon', 'met1'): {'min_enclosure': 0.05},
    # V1.c / V1.c1 and Vn.c / Vn.c1, Mn.c: metal enclosure of vias 0.01 / 0.005, end cap 0.05
    ('met1', 'via1'): {'min_enclosure': 0.05},
    ('via1', 'met2'): {'min_enclosure': 0.05},
    ('met2', 'via2'): {'min_enclosure': 0.05},
    ('via2', 'met3'): {'min_enclosure': 0.05},
    ('met3', 'via3'): {'min_enclosure': 0.05},
    ('via3', 'met4'): {'min_enclosure': 0.05},
    ('met4', 'via4'): {'min_enclosure': 0.05},
    ('via4', 'met5'): {'min_enclosure': 0.05},
    # pSD.c / pSD.d: pSD enclosure of p+ Activ and space to n+ Activ >= 0.18
    ('p+s/d', 'active_diff'): {'min_enclosure': 0.18, 'min_separation': 0.18},
    ('p+s/d', 'active_tap'): {'min_enclosure': 0.18, 'min_separation': 0.18},
    ('n+s/d', 'active_diff'): {'min_enclosure': 0.18, 'min_separation': 0.18},
    ('n+s/d', 'active_tap'): {'min_enclosure': 0.18, 'min_separation': 0.18},
    ('p+s/d', 'p+s/d'): {'min_width': 0.31, 'min_separation': 0.31},    # pSD.a / pSD.b
    ('n+s/d', 'n+s/d'): {'min_width': 0.31, 'min_separation': 0.31},
    # NW.a / NW.b; NW.c: NWell enclosure of p+ Activ 0.31; NW.e: of the n+ well tie 0.24
    ('nwell', 'nwell'): {'min_width': 0.62, 'min_separation': 0.62},
    ('nwell', 'active_diff'): {'min_enclosure': 0.31},
    ('nwell', 'active_tap'): {'min_enclosure': 0.24},
    # Act.a / Act.b; Gat.d: GatPoly space to Activ 0.07; Gat.c: end cap over Activ 0.18 (keep gLayout's 0.25)
    ('active_diff', 'active_diff'): {'min_width': 0.15, 'min_separation': 0.21},
    ('active_tap', 'active_tap'): {'min_width': 0.15, 'min_separation': 0.21},
    ('active_diff', 'active_tap'): {'min_separation': 0.21},
    ('active_diff', 'poly'): {'overhang': 0.25, 'min_separation': 0.07},
    # M1.b 0.18, Mn.b 0.21: one grid step of margin, because gLayout places at the exact spacing and the
    # 5 nm snapping on GDS write can take 5 nm off it (seen as M3.b 0.205 on the differential pair)
    ('met1', 'met1'): {'min_width': 0.16, 'min_separation': 0.19},
    ('met2', 'met2'): {'min_width': 0.20, 'min_separation': 0.22},
    ('met3', 'met3'): {'min_width': 0.20, 'min_separation': 0.22},
    ('met4', 'met4'): {'min_width': 0.20, 'min_separation': 0.22},
    ('met5', 'met5'): {'min_width': 0.20, 'min_separation': 0.22},
}


def _patch_ihp130(pdk):
    rules = copy.deepcopy(pdk.grules)
    for (a, b), r in IHP_RULES.items():
        rules[a][b] = {**(rules[a].get(b) or {}), **r}
        rules[b][a] = {**(rules[b].get(a) or {}), **r}
    pdk.grules = rules
    # SG13G2: all shapes on a 5 nm grid (as gLayout already does for sky130 and gf180)
    pdk.gds_write_settings.precision = 5e-9
    return pdk


PDKS = {
    'ihp-sg13g2': _patch_ihp130(ihp130_mapped_pdk),
    'sky130A': sky130_mapped_pdk,
    'gf180mcuD': gf180_mapped_pdk,
}

