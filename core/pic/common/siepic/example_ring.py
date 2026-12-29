"""裁出的 EBeam 双总线环示例版图（一个环：2 个 ebeam_dc_halfring_straight + 4 个 GC_TE_1550_8degOxide_BB + 4 根波导；缺省 r=10 µm、g=0.2 µm）。
改写自 SiEPIC EBeam PDK 的 Ring_resonator_sweep.py 示例（MIT，Lukas Chrostowski）：只留一个参数点，去掉故意引入的错位。opt_in 标签在子单元 RingResonator 里。
用法（独立进程，加载 KLayout / SiEPIC）：python3 example_ring.py <out.gds> [--r <环半径 µm>] [--g <耦合间隙 µm>]
不带 --r / --g 时出的版图与此前完全相同（r=10、g=0.2）。"""
import argparse
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "scripts", "common"))
import pdk_layout_profile as _PLP  # noqa: E402

PDK_ID = "siepic-ebeam"

R_DEFAULT_UM = 10
G_DEFAULT_UM = 0.2


def _draw_frame(floorplan, cell, pdk):
    """芯片框尺寸取自 PDK 的版图配置（pic/common/pdk_layout_profiles.json）：没有条目报错、不回退写死值；profile 说不要框就不画。"""
    size = _PLP.frame_size_um(pdk)
    if size is not None:
        floorplan(cell, size[0] * 1e3, size[1] * 1e3)


def build(path, r=R_DEFAULT_UM, g=G_DEFAULT_UM, pdk=PDK_ID):
    """r：环半径（µm）；g：环与总线的耦合间隙（µm）。两者缺省取原示例的值。pdk：取芯片框的 PDK 版图配置（缺省 siepic-ebeam）。"""
    r = int(r) if float(r).is_integer() else float(r)   # 整数半径保持 int，与原示例的 PCell 参数一致
    import pya
    from pya import Trans, CellInstArray, Text
    import siepic_ebeam_pdk  # noqa: F401
    from SiEPIC.extend import to_itype
    from SiEPIC.scripts import connect_cell, connect_pins_with_waveguide
    from SiEPIC.utils.layout import new_layout, floorplan

    top, ly = new_layout("EBeam", "top", GUI=False, overwrite=True)
    _draw_frame(floorplan, top, pdk)
    dbu = ly.dbu
    text_li = ly.layer(ly.TECHNOLOGY["Text"])
    cell = ly.create_cell("RingResonator")
    top.insert(CellInstArray(cell.cell_index(), Trans(Trans.R0, 40 / dbu, 14 / dbu)))
    gc = ly.create_cell2("GC_TE_1550_8degOxide_BB", "EBeam")
    wg_bend_radius, pitch, x = 5, 127, 0
    gcs = [cell.insert(CellInstArray(gc.cell_index(), Trans(Trans.R0, to_itype(x, dbu), i * pitch / dbu))) for i in range(4)]
    label = Text("opt_in_TE_1550_device_RingDoubleTEr%gg%d" % (r, round(g * 1000)), Trans(Trans.R90, to_itype(x, dbu), to_itype(pitch * 2, dbu)))
    label.halign = 1
    cell.shapes(text_li).insert(label).text_size = 5 / dbu
    dc = ly.create_cell("ebeam_dc_halfring_straight", "EBeam", {"r": r, "w": 0.5, "g": g, "bustype": 0})
    dc1 = cell.insert(CellInstArray(dc.cell_index(), Trans(Trans.R270, to_itype(x + wg_bend_radius, dbu), to_itype(pitch * 3 / 2, dbu))))
    dc2 = connect_cell(dc1, "pin2", dc, "pin4")
    wg = "Strip TE 1550 nm, w=500 nm"
    connect_pins_with_waveguide(gcs[1], "opt1", dc1, "pin3", waveguide_type=wg)
    connect_pins_with_waveguide(gcs[2], "opt1", dc1, "pin1", waveguide_type=wg)
    connect_pins_with_waveguide(gcs[0], "opt1", dc2, "pin1", waveguide_type=wg)
    connect_pins_with_waveguide(gcs[3], "opt1", dc2, "pin3", waveguide_type=wg)
    opt = pya.SaveLayoutOptions()
    opt.format = "GDS2"
    opt.gds2_write_timestamps = False
    ly.write(path, opt)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("out", help="output GDS path")
    ap.add_argument("--r", type=float, default=R_DEFAULT_UM, help="ring radius in µm (default %g)" % R_DEFAULT_UM)
    ap.add_argument("--g", type=float, default=G_DEFAULT_UM, help="coupling gap in µm (default %g)" % G_DEFAULT_UM)
    a = ap.parse_args(argv)
    if not (a.r > 0 and a.g > 0):
        ap.error("--r / --g must be positive")
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    build(a.out, a.r, a.g)
    return 0


if __name__ == "__main__":
    sys.exit(main())
