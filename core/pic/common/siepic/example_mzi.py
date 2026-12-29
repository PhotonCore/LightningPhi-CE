"""裁出的 EBeam MZI 示例版图（只用 EBeam 库单元：GC_TE_1550_8degOxide_BB / ebeam_y_1550 / Waveguide；8 个器件）。
改写自 SiEPIC EBeam PDK 的 MZI.py 示例（MIT，Lukas Chrostowski）：去掉第 2、3 个 MZI（用 EBeam-Dream / EBeam_Beta 单元，我们的子集里没有）与 DFT 标签（SiEPIC 遇到它会运行时联网 pip install）。
用法（独立进程，加载 KLayout / SiEPIC）：python3 example_mzi.py <out.gds> [--variant ok|drc_bad|verify_bad|no_opt_in|dft]
  no_opt_in：没有 opt_in 标签；dft：带 DFT= 标签（沙箱不支持）。
  ok：0 DRC 违规、0 verify 错误；drc_bad：多一条 40 nm 宽 Si 条与一块 floorplan 外的 Si（Si_width / Boundary 各 1）；verify_bad：删一根波导（断开）。"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "scripts", "common"))
import pdk_layout_profile as _PLP  # noqa: E402

PDK_ID = "siepic-ebeam"


def _draw_frame(floorplan, cell, pdk):
    """芯片框尺寸取自 PDK 的版图配置（pic/common/pdk_layout_profiles.json）：没有条目报错、不回退写死值；profile 说不要框就不画。"""
    size = _PLP.frame_size_um(pdk)
    if size is not None:
        floorplan(cell, size[0] * 1e3, size[1] * 1e3)


def build(path, variant="ok", pdk=PDK_ID):
    import pya
    from pya import Trans
    import siepic_ebeam_pdk  # noqa: F401
    from SiEPIC.scripts import connect_cell, connect_pins_with_waveguide
    from SiEPIC.utils.layout import new_layout, floorplan

    cell, ly = new_layout("EBeam", "EBeam_Example_MZI", GUI=False, overwrite=True)
    _draw_frame(floorplan, cell, pdk)
    wg = "Strip TE 1550 nm, w=500 nm"
    gc = ly.create_cell2("GC_TE_1550_8degOxide_BB", "EBeam")
    y = ly.create_cell2("ebeam_y_1550", "EBeam")
    x0, y0 = 60000, 15000
    gc1 = cell.insert(pya.CellInstArray(gc.cell_index(), Trans(Trans.R0, x0, y0)))
    t2 = Trans(Trans.R0, x0, y0 + 127000)
    gc2 = cell.insert(pya.CellInstArray(gc.cell_index(), t2))
    if variant != "no_opt_in":
        text = pya.Text("opt_in_TE_1550_device_Example_MZI1", t2)
        cell.shapes(ly.layer(ly.TECHNOLOGY["Text"])).insert(text).text_size = 5 / ly.dbu
    if variant == "dft":
        cell.shapes(ly.layer(ly.TECHNOLOGY["Text"])).insert(pya.Text("DFT=DFT_Phot1x", Trans(Trans.R0, 0, 410000)))
    y1 = cell.insert(pya.CellInstArray(y.cell_index(), Trans.from_s("r0 %s, %s" % (x0 + 20000, y0))))
    y2 = connect_cell(gc2, "opt1", y, "opt1")
    y2.transform(Trans(20000, -10000))
    connect_pins_with_waveguide(gc1, "opt1", y1, "opt1", waveguide_type=wg)
    connect_pins_with_waveguide(gc2, "opt1", y2, "opt1", waveguide_type=wg)
    w1 = connect_pins_with_waveguide(y1, "opt2", y2, "opt3", waveguide_type=wg)
    connect_pins_with_waveguide(y1, "opt3", y2, "opt2", waveguide_type=wg, turtle_B=[25, -90])
    if variant == "drc_bad":
        li = ly.layer(1, 0)
        cell.shapes(li).insert(pya.DBox(300, 300, 300.04, 305))
        cell.shapes(li).insert(pya.DBox(700, 100, 710, 110))
    elif variant == "verify_bad":
        w1.delete()
    opt = pya.SaveLayoutOptions()
    opt.format = "GDS2"
    opt.gds2_write_timestamps = False  # 同一份版图每次字节相同（自检的本地 / 远程对等要比 sha256）
    ly.write(path, opt)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    v = sys.argv[sys.argv.index("--variant") + 1] if "--variant" in sys.argv else "ok"
    os.makedirs(os.path.dirname(os.path.abspath(sys.argv[1])), exist_ok=True)
    build(sys.argv[1], v)
