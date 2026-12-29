#!/usr/bin/env python3
"""只读 gdsfactory 组件库 `siepic_ebeam`（设计 docs/design/pdk-selection-and-siepic.md §5.3）。

从 /pdk/siepic-ebeam/gds/EBeam（白名单子集，只读）读固定单元的 GDS，按 PinRec（1/10 的 100 nm 短线 + 同位置文字）生成端口。
- 只读 GDS：不 import SiEPIC，不用 KLayout PCell，不装 / 不依赖第三方 PDK 包；PCell 的 Python 实现不在运行路径里。
- 图层不转换：单元保持 EBeam 层号（见 pdk_layer_maps.json 的 siepic-ebeam）；端口层 = EBeam 的 WG（1/0），不是 gdsfactory generic 的层表。
- 端口名取 PinRec 文字（opt1、opt2、…，与 SiEPIC / opics 网表同名）；朝向 = 引脚在器件框（DevRec 68/0）上所在的那条边的外法线；
  PinRecM（1/11）的电学引脚作 electrical 端口。读不出端口（缺文字 / 不在器件框边上）的单元记入 skipped 并给原因，不放进库。
- 启动先核对挂载子集的 tree_digest 与 pdk_registry.json 登记一致（check_digest=True），不一致 / 没挂载拒绝。
运行：<gdsfactory 环境的 python> pic/common/siepic_ebeam_lib.py list|export [--pdk-dir DIR] [--out DIR]
"""
import argparse
import hashlib
import importlib.util
import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
import pdk_layer_map as PLM  # noqa: E402

PDK_ID = "siepic-ebeam"
PDK_MOUNT_ENV = "EPDA_SIEPIC_PDK_DIR"
PDK_MOUNT_DEFAULT = "/pdk/siepic-ebeam"
LIB_SUBDIR = os.path.join("gds", "EBeam")
PIN_LEN_NM = 100
TOL_NM = 100   # 引脚中心与名字文字的最大偏差：上游个别单元的文字有 20 nm 级偏移（ebeam_splitter_swg_assist_te1550 的 opt3）；一对一按距离最近匹配
EDGE_TOL_NM = 100
MODEL_SOURCE = "SiEPIC EBeam PDK (opics_ebeam)"
_CACHE = {}


class LibraryError(Exception):
    def __init__(self, msg, code="rejected"):
        super().__init__(msg)
        self.code = code


def _registry_entry():
    p = os.path.join(REPO, "scripts", "common", "sandbox", "pdk_registry.json")
    with open(p, encoding="utf-8") as f:
        return next(e for e in json.load(f)["pdks"] if e["id"] == PDK_ID)


def default_root():
    """EPDA_SIEPIC_PDK_DIR，其次挂载点 /pdk/siepic-ebeam。没有登记表的发布（开源版）里挂载点不存在时，用本 Python 里装的
    siepic_ebeam_pdk 包（依赖脚本装的就是它）；有登记表的发布只认挂载点（要核对摘要）。"""
    env = os.environ.get(PDK_MOUNT_ENV)
    if env:
        return env
    if os.path.isdir(PDK_MOUNT_DEFAULT) or os.path.isfile(os.path.join(REPO, "scripts", "common", "sandbox", "pdk_registry.json")):
        return PDK_MOUNT_DEFAULT
    spec = importlib.util.find_spec("siepic_ebeam_pdk")
    for d in (spec.submodule_search_locations or []) if spec else []:
        if os.path.isdir(os.path.join(d, LIB_SUBDIR)):
            return d
    return PDK_MOUNT_DEFAULT


def check_pdk(root):
    """挂载的子集与登记一致才放行；返回 tree_digest。"""
    if not os.path.isdir(root):
        raise LibraryError("PDK %s is not mounted at %s" % (PDK_ID, root), "pdk_not_mounted")
    if not os.path.isfile(os.path.join(REPO, "scripts", "common", "sandbox", "pdk_registry.json")):
        return None   # 没有登记表的发布（开源版）：库是使用者自己装的，没有登记的摘要可比；有登记表时仍严格核对
    sys.path.insert(0, os.path.join(REPO, "scripts", "common", "sandbox"))
    import pdk_policy
    got = pdk_policy.tree_digest(root)
    want = _registry_entry()["tree_digest"]
    if got != want:
        raise LibraryError("The mounted %s subset does not match the registered one (tree_digest %s... != %s...)" % (PDK_ID, got[:12], want[:12]), "pdk_digest_mismatch")
    return got


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def _extract_ports(comp, lm):
    """从 PinRec / PinRecM 与 DevRec 读端口：返回 (ports, problems)。单位 nm（dbu = 1 nm）。"""
    lay = comp.kcl.layout
    if abs(lay.dbu - 0.001) > 1e-12:
        return [], ["dbu is not 1 nm (%g µm)" % lay.dbu]
    top = comp.kdb_cell
    pin_l, pinm_l, dev_l = (lm.layer(n) for n in ("PINREC", "PINRECM", "DEVREC"))

    def shapes(ld):
        ix = lay.find_layer(*ld)
        out = []
        if ix is not None:
            it = top.begin_shapes_rec(ix)
            while not it.at_end():  # 迭代器是原地更新的：当场取出形状与变换，不能先 list() 再读
                out.append((it.shape(), it.trans()))
                it.next()
        return out

    # DevRec 器件框 = 该层所有几何（文字除外）的包围盒
    box = None
    for s, tr in shapes(dev_l):
        if s.is_text():
            continue
        bb = s.bbox().transformed(tr)
        box = bb if box is None else box + bb
    if box is None:
        return [], ["No DevRec (68/0) device outline"]
    ports, problems = [], []
    for ld, ptype in ((pin_l, "optical"), (pinm_l, "electrical")):
        paths, texts = [], []
        for s, tr in shapes(ld):
            if s.is_text():
                t = s.text.transformed(tr)
                texts.append((t.string, t.x, t.y))
            elif s.is_path():
                pts = [tr * p for p in s.path.each_point()]
                paths.append((pts, int(s.path.width)))
            elif s.is_box():
                pass
        cand = []
        for i, (pts, w) in enumerate(paths):
            if len(pts) != 2:
                problems.append("%s pin is not a two-point short line" % ptype)
                continue
            cx, cy = (pts[0].x + pts[1].x) / 2.0, (pts[0].y + pts[1].y) / 2.0
            for j, (n, tx, ty) in enumerate(texts):
                d = math.hypot(cx - tx, cy - ty)
                if d <= TOL_NM:
                    cand.append((d, i, j))
        used_p, used_t, pair = set(), set(), {}
        for d, i, j in sorted(cand):
            if i not in used_p and j not in used_t:
                used_p.add(i)
                used_t.add(j)
                pair[i] = texts[j][0]
        for i, (pts, w) in enumerate(paths):
            if len(pts) != 2:
                continue
            (x0, y0), (x1, y1) = (pts[0].x, pts[0].y), (pts[1].x, pts[1].y)
            cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
            if i not in pair:
                problems.append("%s pin (%g,%g) has no name text within %d nm" % (ptype, cx, cy, TOL_NM))
                continue
            name = pair[i]
            if abs(y1 - y0) <= TOL_NM and abs(x1 - x0) > 0:
                horiz = True
            elif abs(x1 - x0) <= TOL_NM and abs(y1 - y0) > 0:
                horiz = False
            else:
                problems.append("Pin %s is not a horizontal / vertical short line" % name)
                continue
            d = {"E": abs(cx - box.right), "W": abs(cx - box.left), "N": abs(cy - box.top), "S": abs(cy - box.bottom)}
            side = min(((d["E"], "E"), (d["W"], "W")) if horiz else ((d["N"], "N"), (d["S"], "S")))
            if side[0] > EDGE_TOL_NM:
                problems.append("Pin %s is %g nm from the device outline edge (> %d nm)" % (name, side[0], EDGE_TOL_NM))
                continue
            ori = {"E": 0, "N": 90, "W": 180, "S": 270}[side[1]]
            ports.append({"name": name, "type": ptype, "x_nm": int(round(cx)), "y_nm": int(round(cy)), "width_nm": w, "orientation": ori})
    names = [p["name"] for p in ports]
    if len(set(names)) != len(names):
        problems.append("Duplicate port name: %s" % sorted({n for n in names if names.count(n) > 1}))
    if not ports and not problems:
        problems.append("No PinRec pins")
    return sorted(ports, key=lambda p: p["name"]), problems


def _top_cells(path):
    import klayout.db as kdb
    lay = kdb.Layout()
    lay.read(path)
    return sorted(c.name for c in lay.top_cells())


class Library:
    """siepic_ebeam 组件库：names() / get(name) / report。组件是 gdsfactory Component（EBeam 层号，端口来自 PinRec）。"""

    def __init__(self, pdk_dir=None, check_digest=True):
        self.root = pdk_dir or default_root()
        self.pdk_digest = check_pdk(self.root) if check_digest else None
        self.layer_map = PLM.load(PDK_ID)
        self.gds_dir = os.path.join(self.root, LIB_SUBDIR)
        if not os.path.isdir(self.gds_dir):
            raise LibraryError("%s is not in the PDK subset" % LIB_SUBDIR, "pdk_layout")
        self._comps = {}
        self.skipped = []
        self.meta = {}
        self._load()

    def _load(self):
        import gdsfactory as gf
        try:
            gf.get_active_pdk()
        except ValueError:  # add_port 要有已激活的 PDK 才解析层号；只在没有任何 PDK 时才激活 generic（层号不被改写，单元仍是 EBeam 层号）
            from gdsfactory.gpdk import get_generic_pdk
            get_generic_pdk().activate()
        wg = self.layer_map.layer("WG")
        files = sorted(f for f in os.listdir(self.gds_dir) if f.lower().endswith(".gds"))
        for fn in files:
            path = os.path.join(self.gds_dir, fn)
            rel = os.path.join(LIB_SUBDIR, fn)
            sha = _sha256(path)
            try:
                tops = _top_cells(path)
            except Exception as e:
                self.skipped.append({"file": rel, "reason": "Failed to read GDS: %s" % e})
                continue
            for cell in tops:
                self._add(gf, path, rel, sha, cell, wg)

    def _add(self, gf, path, rel, sha, cell, wg):
        if True:
            key = (os.path.realpath(path), sha, cell)
            if key in _CACHE:
                comp, ports, probs = _CACHE[key]
            else:
                try:
                    comp = gf.import_gds(path, cellname=cell)
                except Exception as e:  # 单个单元读不了不拖垮整库
                    self.skipped.append({"file": rel, "cell": cell, "reason": "Failed to read GDS: %s" % e})
                    return
                ports, probs = _extract_ports(comp, self.layer_map)
                if not probs:
                    for p in ports:
                        comp.add_port(name=p["name"], center=(p["x_nm"] / 1000.0, p["y_nm"] / 1000.0), width=p["width_nm"] / 1000.0,
                                      orientation=p["orientation"], layer=wg if p["type"] == "optical" else self.layer_map.layer("HEATER"),
                                      port_type=p["type"])
                _CACHE[key] = (comp, ports, probs)
            if probs:
                self.skipped.append({"file": rel, "cell": comp.name, "reason": "; ".join(probs)})
                return
            name = comp.name
            self._comps[name] = comp
            bb = comp.dbbox()
            self.meta[name] = {"cell": name, "file": rel, "sha256": sha, "ports": ports,
                               "bbox_um": [bb.left, bb.bottom, bb.right, bb.top], "model_source": MODEL_SOURCE}
            comp.info["pdk"] = PDK_ID
            comp.info["siepic_component"] = name
            comp.info["model_source"] = MODEL_SOURCE

    def names(self):
        return sorted(self._comps)

    def get(self, name):
        if name not in self._comps:
            raise KeyError("%s is not in the siepic_ebeam library (%d cells available)" % (name, len(self._comps)))
        return self._comps[name]

    def unknown_layers(self, name):
        """该单元里出现、但不在 siepic-ebeam 图层表里的层（正常为空）。"""
        comp = self._comps[name]
        known = {tuple(v) for v in self.layer_map.layers().values()}
        lay = comp.kcl.layout
        out = []
        for ix in lay.layer_indexes():
            info = lay.get_info(ix)
            ld = (info.layer, info.datatype)
            if ld in known:
                continue
            if not comp.kdb_cell.begin_shapes_rec(ix).at_end():
                out.append(ld)
        return sorted(out)

    def report(self):
        return {"schema": "siepic_ebeam_lib/1", "pdk": PDK_ID, "pdk_digest": self.pdk_digest, "n_components": len(self._comps),
                "components": [self.meta[n] for n in self.names()], "skipped": self.skipped,
                "layer_map": {k: list(v) for k, v in self.layer_map.layers().items()}}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("cmd", choices=["list", "export"])
    ap.add_argument("--pdk-dir")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    try:
        lib = Library(a.pdk_dir)
    except LibraryError as e:
        print(json.dumps({"error": str(e), "code": e.code}, ensure_ascii=False), file=sys.stderr)
        return 2
    rep = lib.report()
    if a.cmd == "list":
        for n in lib.names():
            m = lib.meta[n]
            print("%-60s %s" % (n, " ".join("%s@%d°" % (p["name"], p["orientation"]) for p in m["ports"])))
        for s in lib.skipped:
            print("Skipped %s: %s" % (s["file"], s["reason"]), file=sys.stderr)
        return 0
    out = a.out or "."
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "siepic_ebeam_library.json"), "w", encoding="utf-8") as f:
        json.dump(rep, f, ensure_ascii=False, indent=1, sort_keys=True)
    print(json.dumps({"n_components": rep["n_components"], "skipped": len(rep["skipped"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
