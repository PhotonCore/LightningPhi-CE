#!/usr/bin/env python3
"""ring / MZI 示例读 PDK 版图配置画芯片框（pic/common/siepic/example_ring.py / example_mzi.py；设计 §3.5 / §6.2）。

要 KLayout + SiEPIC（photonic-analog 镜像的 /photonics/venv）；没有则 SKIP。
- siepic-ebeam：ring.gds / MZI 的 99/0 包围盒 = 605 x 410 µm（与改前一致）；
- gdsfactory-generic（chip_frame.required: false）：不画框（没有 99/0 形状）；
- profile 里删掉条目：明确报错（ProfileError），不回退写死值；
- 环节入口 example_ring 与独立脚本给同一份 GDS（字节相同，缺省 r / g 不变）。
    PYTHONNOUSERSITE=1 /photonics/venv/bin/python test/common/pdk_layout_profile_examples.py
"""
import copy
import hashlib
import json
import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
sys.path.insert(0, os.path.join(ROOT, "pic", "common", "siepic"))
bad = 0


def ok(cond, name, why=""):
    global bad
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)[:400]))
    if not cond:
        bad += 1


def frame_bbox(path):
    import pya
    ly = pya.Layout()
    ly.read(path)
    li = ly.find_layer(99, 0)
    if li is None:
        return None
    r = pya.Region()
    for c in ly.top_cells():
        r.insert(c.begin_shapes_rec(li))
    if r.is_empty():
        return None
    b = r.bbox()
    return (b.left * ly.dbu, b.bottom * ly.dbu, b.right * ly.dbu, b.top * ly.dbu)


def main():
    try:
        import pya  # noqa: F401
        import siepic_ebeam_pdk  # noqa: F401
        import example_ring
        import example_mzi
    except Exception as e:  # noqa: BLE001
        print("  [SKIP] 没有 KLayout / SiEPIC：%s" % e)
        return 0
    import pdk_layout_profile as P
    d = tempfile.mkdtemp(prefix="plp_ex_")
    ring, mzi = os.path.join(d, "ring.gds"), os.path.join(d, "mzi.gds")
    example_ring.build(ring)
    example_mzi.build(mzi)
    ok(frame_bbox(ring) == (0.0, 0.0, 605.0, 410.0), "ring.gds 的 99/0 包围盒 = 605 x 410 µm", frame_bbox(ring))
    ok(frame_bbox(mzi) == (0.0, 0.0, 605.0, 410.0), "MZI 的 99/0 包围盒 = 605 x 410 µm", frame_bbox(mzi))
    ring2 = os.path.join(d, "ring2.gds")
    example_ring.main([ring2])
    ok(hashlib.sha256(open(ring, "rb").read()).hexdigest() == hashlib.sha256(open(ring2, "rb").read()).hexdigest(), "命令行入口与 build() 同字节")
    gring = os.path.join(d, "gring.gds")
    example_ring.build(gring, pdk="gdsfactory-generic")
    ok(frame_bbox(gring) is None, "gdsfactory-generic：不画芯片框", frame_bbox(gring))
    with open(P.PATH, encoding="utf-8") as f:
        doc = json.load(f)
    doc2 = copy.deepcopy(doc)
    del doc2["profiles"]["siepic-ebeam"]
    tmp = os.path.join(d, "profiles.json")
    json.dump(doc2, open(tmp, "w"))
    old = P.PATH
    P.PATH = tmp
    try:
        for name, fn in (("example_ring", lambda: example_ring.build(os.path.join(d, "x.gds"))), ("example_mzi", lambda: example_mzi.build(os.path.join(d, "y.gds")))):
            try:
                fn()
                ok(False, "%s：profile 条目删掉后应报错" % name)
            except P.ProfileError as e:
                ok("siepic-ebeam" in str(e) and "does not exist" in str(e), "%s：删掉条目报明确错误、不回退" % name, e)
    finally:
        P.PATH = old
    if bad:
        print("%d 项失败" % bad)
        return 1
    print("pdk_layout_profile_examples: 全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
