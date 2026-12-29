#!/usr/bin/env python3
"""光子最小 floorplan（设计 docs/design/ce-physical-design-and-pdk-layout.md §5）：芯片框 + 器件摆放 + 光栅耦合器（GC）阵列间距检查。
不做自动布线、不做自动布局、不做 tiling。

输入 spec（JSON）：
  {"chip": "chip1", "pdk": "siepic-ebeam", "grid_um": 0.005,
   "devices": [{"name": "y1", "cell": "ebeam_y_1550", "x_um": 100, "y_um": 200, "rotation": 0}],
   "gc_array": {"n": 4, "x_um": 20, "y0_um": 40}}
- 芯片框、GC 单元、GC 间距都取自 PDK 的版图配置（pic/common/pdk_layout_profiles.json，scripts/common/pdk_layout_profile.py）：没有条目 / 字段未核报错，不回退写死值；
  spec 里不能改框与 GC 间距（给了 pitch_um 也只能等于 profile 的值，否则拒绝）。
- 位置单位 µm，必须落在 grid_um 的整数倍上（缺省 0.005，是本仓库的缺省假设，不是代工值）；rotation 只取 0 / 90 / 180 / 270。
- GC 阵列沿 profile 的 array_axis 排（siepic-ebeam：y），n 个、间距 = profile.pitch_um；起点 (x_um, y0_um)。
- 器件单元取自只读组件库 siepic_ebeam（pic/common/siepic_ebeam_lib.py，要 gdsfactory 与 /pdk/siepic-ebeam）。

产出（--out 目录下）：floorplan/<chip>.json（schema floorplan/1：框、摆放列表、GC 阵列、profile 摘要与 profile_digest、检查结果、GDS 的 sha256）与 floorplan/<chip>.gds（gdsfactory 组件写出的 GDS）。
检查：不越框、GC 间距 = profile 间距（且 ≥ min_spacing）、器件之间不重叠。检出问题时默认拒绝写出（退出码 2）；--allow-violations 仍写出并在 json 里记 violations（用于反例）。
`check_gds()` 直接读 GDS 复核框与 GC 位置（与 json 无关，所以能抓到 GDS 被改过）。
一键：--drc / --verify 把 --out 当运行目录，依次跑 siepic_drc / siepic_verify（同一解释器、同一运行目录）。

    python3 pic/common/floorplan.py build <spec.json> --out <dir> [--allow-violations] [--drc] [--verify]
    python3 pic/common/floorplan.py check <floorplan.gds> --pdk siepic-ebeam
"""
import argparse
import contextlib
import hashlib
import json
import math
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "scripts", "common"))
import pdk_layout_profile as PLP  # noqa: E402

SCHEMA = "floorplan/1"
GRID_DEFAULT_UM = 0.005
ROTATIONS = (0, 90, 180, 270)
CHIP_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
EPS = 1e-6
LIMIT_UM = 100000.0   # 位置的绝对值上限（防 1e308 之类）
MAX_DEVICES = 1000
MAX_GC = 1000


class FloorplanError(ValueError):
    """输入不合法 / profile 不支持 / 检出违规（allow_violations 为 false）。code 机器可读。"""

    def __init__(self, msg, code="bad_input", violations=None):
        super().__init__(msg)
        self.code = code
        self.violations = violations or []


# ---------------------------------------------------------------- 纯几何与校验（不依赖 gdsfactory）

def _num(v, what, lo=None, hi=None):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise FloorplanError("%s must be a finite number, got %r" % (what, v))
    if lo is not None and v < lo or hi is not None and v > hi:
        raise FloorplanError("%s must be in [%s, %s], got %r" % (what, lo, hi, v))
    return float(v)


def on_grid(v, grid):
    """v 是否落在 grid 的整数倍上（容差 1e-6 grid）。"""
    k = v / grid
    return abs(k - round(k)) <= 1e-6


def snap_err(v, grid):
    k = v / grid
    return abs(k - round(k)) * grid


def gc_positions(n, x_um, y0_um, pitch_um, axis="y"):
    """GC 阵列各 GC 的位置（µm）。axis = y：沿 y 方向、间距 pitch。"""
    if axis not in ("x", "y"):
        raise FloorplanError("array_axis must be x or y, got %r" % (axis,))
    out = []
    for i in range(int(n)):
        d = round(i * pitch_um, 6)
        out.append((round(x_um, 6), round(y0_um + d, 6)) if axis == "y" else (round(x_um + d, 6), round(y0_um, 6)))
    return out


def rotate_bbox(bbox, rot):
    """单元 bbox [x0, y0, x1, y1]（相对单元原点）绕原点旋转 rot（逆时针）后的 bbox。"""
    x0, y0, x1, y1 = bbox
    pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    q = {0: lambda x, y: (x, y), 90: lambda x, y: (-y, x), 180: lambda x, y: (-x, -y), 270: lambda x, y: (y, -x)}[rot]
    r = [q(x, y) for x, y in pts]
    return [min(p[0] for p in r), min(p[1] for p in r), max(p[0] for p in r), max(p[1] for p in r)]


def placed_bbox(bbox, rot, x, y):
    b = rotate_bbox(bbox, rot)
    return [round(b[0] + x, 6), round(b[1] + y, 6), round(b[2] + x, 6), round(b[3] + y, 6)]


def _overlap(a, b):
    return min(a[2], b[2]) - max(a[0], b[0]) > EPS and min(a[3], b[3]) - max(a[1], b[1]) > EPS


def check_layout(frame, items, gc, axis="y"):
    """几何检查 -> 违规列表（空 = 通过）。
    frame: [x0, y0, x1, y1]；items: [{name, kind, bbox}]（已含旋转与平移）；
    gc: {pitch_um, min_spacing_um, positions: [(x, y)...]}，positions 取自 json 或 GDS。"""
    v = []
    for it in items:
        b = it["bbox"]
        if b[0] < frame[0] - EPS or b[1] < frame[1] - EPS or b[2] > frame[2] + EPS or b[3] > frame[3] + EPS:
            v.append({"rule": "out_of_frame", "item": it["name"], "bbox_um": b, "frame_um": frame,
                      "message": "%s lies outside the chip frame" % it["name"]})
    for i in range(len(items)):
        for j in range(i + 1, len(items)):
            if _overlap(items[i]["bbox"], items[j]["bbox"]):
                v.append({"rule": "overlap", "items": [items[i]["name"], items[j]["name"]],
                          "message": "%s overlaps %s" % (items[i]["name"], items[j]["name"])})
    if gc:
        pos = sorted(gc["positions"], key=lambda p: (p[1], p[0]) if axis == "y" else (p[0], p[1]))
        k = 1 if axis == "y" else 0   # 阵列方向的坐标
        o = 0 if axis == "y" else 1   # 垂直方向（必须同一条线）
        for i in range(1, len(pos)):
            if abs(pos[i][o] - pos[0][o]) > EPS:
                v.append({"rule": "gc_not_collinear", "index": i, "message": "GC #%d is off the array line (%s=%g, first GC %g)" % (i, "x" if o == 0 else "y", pos[i][o], pos[0][o])})
            d = pos[i][k] - pos[i - 1][k]
            if d < gc["min_spacing_um"] - EPS:
                v.append({"rule": "gc_spacing_below_min", "index": i, "spacing_um": round(d, 6), "min_spacing_um": gc["min_spacing_um"],
                          "message": "GC #%d is %g um from the previous one, below the minimum %g um" % (i, d, gc["min_spacing_um"])})
            elif abs(d - gc["pitch_um"]) > EPS:
                v.append({"rule": "gc_pitch_mismatch", "index": i, "spacing_um": round(d, 6), "pitch_um": gc["pitch_um"],
                          "message": "GC #%d is %g um from the previous one, the profile pitch is %g um" % (i, d, gc["pitch_um"])})
    return v


# ---------------------------------------------------------------- spec 校验

def _profile(pdk):
    """取 profile 里 floorplan 要用的字段；缺 / 未核 -> FloorplanError。"""
    try:
        e = PLP.get(pdk)
        frame = e["chip_frame"]
        if not frame["required"] or not frame.get("default_um"):
            raise FloorplanError("PDK %r has no chip frame in its layout profile (chip_frame.required is false); the minimal floorplan needs a frame" % pdk, "no_chip_frame")
        PLP.fact(frame)
        io = e.get("io") or {}
        g = io.get("grating_coupler")
        if not g:
            raise FloorplanError("PDK %r has no grating_coupler entry in its layout profile" % pdk, "no_grating_coupler")
        PLP.fact(g)
        digest = PLP.digest(pdk)
    except PLP.ProfileError as ex:
        raise FloorplanError(str(ex), "profile")
    return {"frame": frame, "gc": g, "digest": digest, "layers_ref": e["layers_ref"]}


def validate_spec(spec):
    """校验并规范化 spec -> dict（带 profile 取值）。不碰 gdsfactory。"""
    if not isinstance(spec, dict):
        raise FloorplanError("spec must be a JSON object")
    unknown = sorted(set(spec) - {"chip", "pdk", "grid_um", "devices", "gc_array"})
    if unknown:
        raise FloorplanError("Unknown spec field(s): %s" % ", ".join(unknown))
    chip = spec.get("chip")
    if not isinstance(chip, str) or not CHIP_RE.match(chip):
        raise FloorplanError("chip must be a name made of letters, digits, '_', '.', '-' (got %r)" % (chip,))
    pdk = spec.get("pdk", "siepic-ebeam")
    if not isinstance(pdk, str):
        raise FloorplanError("pdk must be a string")
    prof = _profile(pdk)
    grid = _num(spec.get("grid_um", GRID_DEFAULT_UM), "grid_um", 0.001, 1.0)
    if not on_grid(1.0, grid) or not on_grid(grid, 0.001):
        raise FloorplanError("grid_um must be a multiple of 1 nm that divides 1 um, got %r" % grid)
    fw, fh = (float(x) for x in prof["frame"]["default_um"])
    if not (on_grid(fw, grid) and on_grid(fh, grid)):
        raise FloorplanError("The profile chip frame %gx%g um is not on the %g um grid" % (fw, fh, grid))
    gcp = prof["gc"]
    pitch, minsp, axis = float(gcp["pitch_um"]), float(gcp["min_spacing_um"]), gcp.get("array_axis", "y")
    if not on_grid(pitch, grid):
        raise FloorplanError("The profile GC pitch %g um is not on the %g um grid" % (pitch, grid))
    devs = spec.get("devices", [])
    if not isinstance(devs, list) or len(devs) > MAX_DEVICES:
        raise FloorplanError("devices must be a list of at most %d entries" % MAX_DEVICES)
    names, out = set(), []
    for i, d in enumerate(devs):
        if not isinstance(d, dict):
            raise FloorplanError("devices[%d] must be an object" % i)
        extra = sorted(set(d) - {"name", "cell", "x_um", "y_um", "rotation"})
        if extra:
            raise FloorplanError("devices[%d]: unknown field(s): %s" % (i, ", ".join(extra)))
        name, cell = d.get("name"), d.get("cell")
        if not isinstance(name, str) or not NAME_RE.match(name):
            raise FloorplanError("devices[%d].name must be a name made of letters, digits, '_', '.', '-' (got %r)" % (i, name))
        if name in names or name.startswith("GC"):
            raise FloorplanError("devices[%d].name %r is a duplicate or uses the reserved prefix GC (the GC array owns GC<index>)" % (i, name))
        names.add(name)
        if not isinstance(cell, str) or not cell:
            raise FloorplanError("devices[%d].cell must be a library cell name" % i)
        x, y = _num(d.get("x_um"), "devices[%d].x_um" % i, -LIMIT_UM, LIMIT_UM), _num(d.get("y_um"), "devices[%d].y_um" % i, -LIMIT_UM, LIMIT_UM)
        for what, val in (("x_um", x), ("y_um", y)):
            if not on_grid(val, grid):
                raise FloorplanError("devices[%d].%s = %g is not on the %g um grid (off by %g um)" % (i, what, val, grid, snap_err(val, grid)), "off_grid")
        rot = d.get("rotation", 0)
        if isinstance(rot, bool) or rot not in ROTATIONS:
            raise FloorplanError("devices[%d].rotation must be one of %s" % (i, "/".join(str(r) for r in ROTATIONS)))
        out.append({"name": name, "cell": cell, "x_um": x, "y_um": y, "rotation": int(rot)})
    gca = spec.get("gc_array")
    gcs = None
    if gca is not None:
        if not isinstance(gca, dict):
            raise FloorplanError("gc_array must be an object")
        extra = sorted(set(gca) - {"n", "x_um", "y0_um", "pitch_um"})
        if extra:
            raise FloorplanError("gc_array: unknown field(s): %s" % ", ".join(extra))
        n = gca.get("n")
        if isinstance(n, bool) or not isinstance(n, int) or not 1 <= n <= MAX_GC:
            raise FloorplanError("gc_array.n must be an integer in 1-%d" % MAX_GC)
        if "pitch_um" in gca and abs(_num(gca["pitch_um"], "gc_array.pitch_um", 0, LIMIT_UM) - pitch) > EPS:
            raise FloorplanError("gc_array.pitch_um=%g conflicts with the profile pitch %g um; the pitch comes from the profile and cannot be changed here" % (gca["pitch_um"], pitch), "pitch_conflict")
        gx, gy = _num(gca.get("x_um"), "gc_array.x_um", -LIMIT_UM, LIMIT_UM), _num(gca.get("y0_um"), "gc_array.y0_um", -LIMIT_UM, LIMIT_UM)
        for what, val in (("x_um", gx), ("y0_um", gy)):
            if not on_grid(val, grid):
                raise FloorplanError("gc_array.%s = %g is not on the %g um grid (off by %g um)" % (what, val, grid, snap_err(val, grid)), "off_grid")
        gcs = {"n": n, "x_um": gx, "y0_um": gy}
    return {"chip": chip, "pdk": pdk, "grid_um": grid, "frame_um": [fw, fh], "frame_layer": prof["frame"].get("layer"),
            "frame_origin": prof["frame"].get("origin"), "pitch_um": pitch, "min_spacing_um": minsp, "axis": axis, "gc_cell": gcp["cell"],
            "profile_digest": prof["digest"], "layers_ref": prof["layers_ref"], "devices": out, "gc_array": gcs}


# ---------------------------------------------------------------- 构建（要 gdsfactory + siepic_ebeam 库）

def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def build(spec, out_dir, pdk_dir=None, allow_violations=False, lib=None):
    """摆放并写出 <out_dir>/floorplan/<chip>.{gds,json}；返回 floorplan 文档（dict）。
    lib：已加载的 siepic_ebeam_lib.Library（缺省现建）。违规且不允许 -> FloorplanError(code=violations)。"""
    s = validate_spec(spec)
    if s["pdk"] != "siepic-ebeam":
        raise FloorplanError("The minimal floorplan only has a component library for siepic-ebeam, not %r" % s["pdk"], "pdk_not_supported")
    import siepic_ebeam_lib as L
    import pdk_layer_map as PLM
    try:
        lib = lib or L.Library(pdk_dir)
    except L.LibraryError as e:
        raise FloorplanError(str(e), e.code)
    lm = PLM.load(s["pdk"])
    fw, fh = s["frame_um"]
    frame = [0.0, 0.0, fw, fh]
    items, placements = [], []
    for d in s["devices"]:
        if d["cell"] not in lib.names():
            raise FloorplanError("devices %r: cell %r is not in the siepic_ebeam library" % (d["name"], d["cell"]), "unknown_cell")
        bb = lib.meta[d["cell"]]["bbox_um"]
        pb = placed_bbox(bb, d["rotation"], d["x_um"], d["y_um"])
        items.append({"name": d["name"], "kind": "device", "bbox": pb})
        placements.append(dict(d, bbox_um=pb, ports=[p["name"] for p in lib.meta[d["cell"]]["ports"]]))
    gc_doc = None
    if s["gc_array"]:
        if s["gc_cell"] not in lib.names():
            raise FloorplanError("The profile GC cell %r is not in the siepic_ebeam library" % s["gc_cell"], "unknown_cell")
        g = s["gc_array"]
        pos = gc_positions(g["n"], g["x_um"], g["y0_um"], s["pitch_um"], s["axis"])
        gbb = lib.meta[s["gc_cell"]]["bbox_um"]
        for i, (x, y) in enumerate(pos):
            items.append({"name": "GC%d" % i, "kind": "gc", "bbox": placed_bbox(gbb, 0, x, y)})
        gc_doc = {"cell": s["gc_cell"], "axis": s["axis"], "n": g["n"], "pitch_um": s["pitch_um"], "min_spacing_um": s["min_spacing_um"],
                  "x_um": g["x_um"], "y0_um": g["y0_um"], "positions_um": [list(p) for p in pos]}
    viol = check_layout(frame, items, {"pitch_um": s["pitch_um"], "min_spacing_um": s["min_spacing_um"], "positions": gc_doc["positions_um"]} if gc_doc else None, s["axis"])
    if viol and not allow_violations:
        raise FloorplanError("Floorplan check failed (%d): %s" % (len(viol), "; ".join(v["message"] for v in viol[:3])), "violations", viol)

    import gdsfactory as gf
    import klayout.db as kdb
    comp = gf.Component()
    comp.name = "floorplan_" + re.sub(r"[^A-Za-z0-9_]", "_", s["chip"])
    fl = lm.layer("FLOORPLAN")
    comp.shapes(comp.kcl.layer(fl[0], fl[1])).insert(kdb.DBox(0, 0, fw, fh))
    for d in s["devices"]:
        ref = comp.add_ref(lib.get(d["cell"]), name=d["name"])
        if d["rotation"]:
            ref.drotate(d["rotation"])
        ref.dmove((d["x_um"], d["y_um"]))
    if gc_doc:
        for i, (x, y) in enumerate(gc_doc["positions_um"]):
            comp.add_ref(lib.get(s["gc_cell"]), name="GC%d" % i).dmove((x, y))
    fp_dir = os.path.join(out_dir, "floorplan")
    os.makedirs(fp_dir, exist_ok=True)
    gds = os.path.join(fp_dir, s["chip"] + ".gds")
    tmp_gds = os.path.join(fp_dir, ".%s.tmp.gds" % s["chip"])   # 保留 .gds 后缀：写出格式按后缀判
    comp.write_gds(tmp_gds)
    doc = {"schema": SCHEMA, "chip": s["chip"], "pdk": s["pdk"], "profile_digest": s["profile_digest"], "layers_ref": s["layers_ref"], "grid_um": s["grid_um"],
           "frame": {"layer": s["frame_layer"], "layer_gds": list(fl), "origin": s["frame_origin"], "size_um": s["frame_um"], "bbox_um": frame},
           "placements": placements, "gc_array": gc_doc,
           "checks": {"ok": not viol, "violations": viol, "rules": ["out_of_frame", "overlap", "gc_pitch_mismatch", "gc_spacing_below_min", "gc_not_collinear"]},
           "gds": {"file": "floorplan/%s.gds" % s["chip"], "sha256": _sha256(tmp_gds), "top_cell": comp.name},
           "pdk_digest": lib.pdk_digest,
           "scope": "Geometry self-check of frame / placement / GC array only (not foundry sign-off); run siepic_drc for the EBeam rule subset."}
    # 界面与下游环节可能正在读：两个文件都先写临时文件再原子换名，不让人读到空的或半个文件
    write_atomic(os.path.join(fp_dir, s["chip"] + ".json"), doc)
    os.replace(tmp_gds, gds)
    _write_view_lyp(os.path.join(fp_dir, s["chip"] + ".lyp"))
    return doc


def _write_view_lyp(path):
    """版图旁同名的 .lyp（层名与配色，与单环示例同一函数）：只影响 Layout 视图的显示，写不出来只告警、不让构建失败。"""
    try:
        sys.path.insert(0, os.path.join(HERE, "siepic"))
        with contextlib.redirect_stdout(sys.stderr):    # siepic_ebeam_pdk 导入时打横幅；stdout 只放结果 JSON（界面按它判断有没有结果）
            import rt
            rt.write_view_lyp(path)
    except Exception as e:  # noqa: BLE001
        print("floorplan: no layer properties file (%s)" % e, file=sys.stderr)


def write_atomic(path, doc):
    """doc -> path（JSON）：临时文件 + os.replace；写失败时旧文件保持原样，不留临时文件。"""
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=1, sort_keys=True)
            f.write("\n")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


# ---------------------------------------------------------------- 直接读 GDS 复核

def check_gds(gds, pdk="siepic-ebeam", cell=None):
    """读 GDS（需 klayout）：FLOORPLAN 层框、GC 单元实例位置 -> 与 profile 对照 -> 违规列表。不依赖 json。"""
    import klayout.db as kdb
    import pdk_layer_map as PLM
    prof = _profile(pdk)
    lm = PLM.load(pdk)
    ly = kdb.Layout()
    ly.read(gds)
    tops = ly.top_cells()
    top = ly.cell(cell) if cell else (tops[0] if len(tops) == 1 else None)
    if top is None:
        raise FloorplanError("The layout has %d top cells; give --cell" % len(tops))
    fl = lm.layer("FLOORPLAN")
    li = ly.find_layer(fl[0], fl[1])
    box = None
    if li is not None:
        bb = top.dbbox_per_layer(li)
        box = None if bb.empty() else bb
    if box is None:
        return [{"rule": "no_chip_frame", "message": "No chip frame on layer %d/%d" % tuple(fl)}]
    frame = [box.left, box.bottom, box.right, box.top]
    want = [float(x) for x in prof["frame"]["default_um"]]
    v = []
    if abs((frame[2] - frame[0]) - want[0]) > EPS or abs((frame[3] - frame[1]) - want[1]) > EPS:
        v.append({"rule": "frame_size_mismatch", "frame_um": frame, "profile_um": want,
                  "message": "Chip frame is %gx%g um, the profile says %gx%g um" % (frame[2] - frame[0], frame[3] - frame[1], want[0], want[1])})
    items, pos = [], []
    gcn = prof["gc"]["cell"]
    n = 0
    for inst in top.each_inst():
        c = inst.cell
        b = inst.dbbox()
        nm = c.name
        is_gc = nm == gcn
        items.append({"name": "%s#%d" % (nm, n), "kind": "gc" if is_gc else "device", "bbox": [b.left, b.bottom, b.right, b.top]})
        if is_gc:
            t = inst.dcplx_trans
            pos.append((round(t.disp.x, 6), round(t.disp.y, 6)))
        n += 1
    gc = {"pitch_um": float(prof["gc"]["pitch_um"]), "min_spacing_um": float(prof["gc"]["min_spacing_um"]), "positions": pos} if pos else None
    return v + check_layout(frame, items, gc, prof["gc"].get("array_axis", "y"))


# ---------------------------------------------------------------- 命令行

def _run_stage(script, run, rel_gds):
    r = subprocess.run([sys.executable, os.path.join(HERE, script), "--run", run, "--gds", rel_gds], capture_output=True, text=True)
    sys.stdout.write(r.stdout)
    sys.stderr.write(r.stderr)
    return r.returncode


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("spec")
    b.add_argument("--out", required=True, help="output directory (floorplan/<chip>.json and .gds are written under it); with --drc / --verify this is the run directory")
    b.add_argument("--pdk-dir")
    b.add_argument("--allow-violations", action="store_true")
    b.add_argument("--drc", action="store_true", help="run siepic_drc on the GDS afterwards (--out is used as the run directory)")
    b.add_argument("--verify", action="store_true", help="run siepic_verify on the GDS afterwards (--out is used as the run directory)")
    c = sub.add_parser("check")
    c.add_argument("gds")
    c.add_argument("--pdk", default="siepic-ebeam")
    c.add_argument("--cell")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "check":
            v = check_gds(a.gds, a.pdk, a.cell)
            print(json.dumps({"ok": not v, "violations": v}, ensure_ascii=False, indent=1))
            return 0 if not v else 2
        with open(a.spec, encoding="utf-8") as f:
            spec = json.load(f)
        doc = build(spec, a.out, a.pdk_dir, a.allow_violations)
    except FloorplanError as e:
        print(json.dumps({"error": str(e), "code": e.code, "violations": e.violations}, ensure_ascii=False), file=sys.stderr)
        return 2
    except (OSError, ValueError) as e:
        print(json.dumps({"error": "Cannot read the spec: %s" % e, "code": "bad_input"}), file=sys.stderr)
        return 2
    print(json.dumps({"chip": doc["chip"], "gds": doc["gds"], "ok": doc["checks"]["ok"], "violations": len(doc["checks"]["violations"])}))
    rc = 0
    for want, script in ((a.drc, "siepic_drc.py"), (a.verify, "siepic_verify.py")):
        if want:
            rc = max(rc, _run_stage(script, a.out, doc["gds"]["file"]))
    return rc


if __name__ == "__main__":
    sys.exit(main())
