#!/usr/bin/env python3
"""
Give Surfer's side panel (Scopes / Variables) the same background as its waveform canvas.

Inside the IDE, Surfer's side panel sits right next to Theia's side bar and, in the themes the IDE selects
(light+ / dark+ / the two high-contrast ones), both have the same grey, so the boundary between the Simulation
view and the Surfer tab disappears. Surfer's web build only selects themes by name (no custom theme files), so
this edits the built-in theme text embedded in surfer_bg.wasm: a same-length hex colour replacement in the data
segment, nothing else moves. Idempotent; run after scripts/fetch-plugins.sh has unpacked Surfer.

    scripts/patch-surfer-theme.py [path/to/surfer_bg.wasm]
"""
import re
import sys
from pathlib import Path

WASM = Path(sys.argv[1]) if len(sys.argv) > 1 else \
    Path(__file__).resolve().parent.parent / 'plugins' / 'surfer-project.surfer' / 'surfer' / 'surfer_bg.wasm'
THEMES = ['dark+', 'light+', 'dark-high-contrast', 'light-high-contrast']
# the Surfer colour pair used for the side panel background
PANEL_KEY = b'primary_ui_color'

data = bytearray(WASM.read_bytes())
changed = []
for name in THEMES:
    start = data.find(name.encode() + b'#')
    if start < 0:
        raise SystemExit(f'theme {name} not found in {WASM}')
    block = bytes(data[start:start + 3000])
    canvas = re.search(rb'canvas_colors = \{ background = "([0-9a-fA-F]{6})"', block)
    panel = re.search(PANEL_KEY + rb' = \{ background = "([0-9a-fA-F]{6})"', block)
    if not canvas or not panel:
        raise SystemExit(f'theme {name}: canvas / panel colour not found')
    if panel.group(1) != canvas.group(1):
        at = start + panel.start(1)
        data[at:at + 6] = canvas.group(1)
        changed.append(f'{name}: {PANEL_KEY.decode()} {panel.group(1).decode()} -> {canvas.group(1).decode()}')
if changed:
    WASM.write_bytes(bytes(data))
print('\n'.join(changed) or 'already patched')
