"""example_ring runner：按 (r, g) 出裁出的 EBeam 双总线环示例版图（example_ring.build），再读回来核对并汇总。
参数：out_gds、r_um、g_um、result。输出 GDS 不带时间戳（同一 (r, g) 两次字节相同）。"""
import hashlib
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rt  # noqa: E402
import example_ring  # noqa: E402


def run(a):
    out = os.path.abspath(a["out_gds"])
    r, g = float(a["r_um"]), float(a["g_um"])
    if not (r > 0 and g > 0):
        raise rt.UserError("bad_param", "r_um / g_um must be positive")
    try:
        example_ring.build(out, r, g)
    except Exception as e:  # noqa: BLE001  SiEPIC 对不合法的 (r, g)（如半径小于波导弯曲半径）会在画 PCell 时抛错
        if isinstance(e, rt.UserError):
            raise
        raise rt.UserError("layout_failed", "Cannot draw a layout for (r=%g µm, g=%g µm): %s: %s" % (r, g, type(e).__name__, e))
    if not os.path.isfile(out) or os.path.getsize(out) == 0:
        raise rt.UserError("layout_failed", "No GDS was produced")
    lyp = os.path.splitext(out)[0] + ".lyp"   # 查看用的图层属性：ring.gds 旁边的同名 .lyp，Layout 视图打开 ring.gds 时自动带上
    rt.write_view_lyp(lyp)
    ly = rt.load_layout(out)
    top = rt.pick_top(ly, None)
    with open(out, "rb") as f:
        sha = hashlib.sha256(f.read()).hexdigest()
    return {"top_cell": top.name, "n_cells": ly.cells(), "bytes": os.path.getsize(out), "gds_sha256": sha, "r_um": r, "g_um": g, "opt_in": rt.opt_in_labels(ly, top),
            "bbox_um": [round(v, 3) for v in (top.dbbox().left, top.dbbox().bottom, top.dbbox().right, top.dbbox().top)]}


if __name__ == "__main__":
    sys.exit(rt.main(run))
