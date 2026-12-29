"""runner 侧公共（独立子进程；这里才加载 KLayout / SiEPIC）。约定：argv[1] = JSON 参数，必含 result（结果 JSON 路径）。
退出码：0 成功（result 是结果）；3 用户可理解的失败（result = {"error": {"code", "message"}}）；1 runner 自身出错（result 同上，code=siepic_internal）。"""
import json
import os
import re
import sys
import traceback

# 沙箱保持离线：SiEPIC 导入时会去 pypi 查版本，离线只打印不致命；这里不放开任何联网。
os.environ.setdefault("PIP_NO_INDEX", "1")


class UserError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
        f.write("\n")
    os.replace(tmp, path)


def main(fn):
    """fn(args) -> 结果 dict。把异常映射成可读错误并落 result。"""
    args = json.loads(sys.argv[1])
    out = args["result"]
    try:
        res = fn(args)
    except UserError as e:
        write_json(out, {"error": {"code": e.code, "message": e.message}})
        return 3
    except AttributeError as e:
        # SiEPIC 的错误路径直接 pya.QMessageBox().…，headless 下是 AttributeError：把它还原成“要弹窗告诉用户的问题”
        if "QMessageBox" in str(e) or "QMessageBox" in traceback.format_exc():
            write_json(out, {"error": {"code": "layout_precondition", "message":
                                       "The layout does not meet SiEPIC's preconditions (common causes: missing opt_in label, opt_in too far from the grating coupler, DFT not satisfied); SiEPIC cannot show a dialog in a headless environment. Original error: %s" % e}})
            return 3
        write_json(out, {"error": {"code": "siepic_internal", "message": "%s: %s" % (type(e).__name__, e), "trace": traceback.format_exc()[-1500:]}})
        return 1
    except Exception as e:  # noqa: BLE001
        write_json(out, {"error": {"code": "siepic_internal", "message": "%s: %s" % (type(e).__name__, e), "trace": traceback.format_exc()[-1500:]}})
        return 1
    write_json(out, res)
    return 0


def tech():
    """EBeam 技术对象（headless：get_technology() 只能 GUI，手工按名取）。"""
    import siepic_ebeam_pdk  # noqa: F401  注册 EBeam 技术
    from SiEPIC.utils import get_technology_by_name
    return get_technology_by_name("EBeam")


def load_layout(gds):
    """读 GDS / OAS，设 EBeam 技术；含 DFT= 标签的版图拒绝（SiEPIC 看到它会运行时 pip install，沙箱无网）。"""
    import pya
    ly = pya.Layout()
    ly.technology_name = "EBeam"
    ly.read(gds)
    ly.TECHNOLOGY = tech()
    for cell in ly.each_cell():
        for li in ly.layer_indexes():
            for sh in cell.shapes(li).each(pya.Shapes.STexts):
                if sh.text.string.strip().upper().startswith("DFT="):
                    raise UserError("dft_label_unsupported",
                                    "The layout contains a DFT label (%r, cell %s): SiEPIC would install a DFT rule package over the network at run time, which is not available in the sandbox; remove the label and retry" % (sh.text.string, cell.name))
    return ly


def pick_top(ly, name=None):
    if name:
        c = ly.cell(name)
        if c is None:
            raise UserError("cell_not_found", "No cell %r in the layout (top cells: %s)" % (name, ", ".join(t.name for t in ly.top_cells())))
        return c
    tops = list(ly.top_cells())
    if len(tops) != 1:
        raise UserError("top_cell_ambiguous", "The layout has %d top cells (%s); specify one with the cell parameter" % (len(tops), ", ".join(t.name for t in tops) or "none"))
    return tops[0]


def opt_in_labels(ly, top):
    import pya
    li = ly.layer(ly.TECHNOLOGY["Text"])
    cells = [top] + [ly.cell(i) for i in sorted(top.called_cells())]   # 标签常在子单元里（如环示例的 RingResonator）
    return [sh.text.string for c in cells for sh in c.shapes(li).each(pya.Shapes.STexts) if sh.text.string.startswith("opt_in")]



#: 默认视图里收起的辅助层（EBeam.lyp 的层名）：DevRec / PinRec / PinRecM 上有一串串 PCell 参数与引脚名文本，叠在器件上面看不清；图层面板里能随时打开
VIEW_HIDDEN_LAYERS = ("DevRec", "PinRec", "PinRecM")
#: FloorPlan 外框在 EBeam.lyp 里 5 px 宽，示例版图上压过器件，收细一点
VIEW_FLOORPLAN_WIDTH = 2


def write_view_lyp(out):
    """写一份查看用的 KLayout 图层属性（.lyp）：取 siepic_ebeam_pdk 包里的 EBeam.lyp（层名、配色、填充样式照旧），
    只改默认可见性与外框线宽（VIEW_HIDDEN_LAYERS / VIEW_FLOORPLAN_WIDTH）。没有 .lyp 时查看器按层号自动配色、一律斜线填充，
    99/0 的 FloorPlan 是一个整幅大框，会把整个画面盖住。只影响显示，不进任何检查。"""
    import siepic_ebeam_pdk
    import klayout.lay as lay
    src = os.path.join(os.path.dirname(os.path.abspath(siepic_ebeam_pdk.__file__)), "EBeam.lyp")
    if not os.path.isfile(src):
        raise UserError("pdk_incomplete", "EBeam.lyp is missing from the siepic_ebeam_pdk package (%s)" % src)
    # 包里的 EBeam.lyp 有 <width>0.0</width> 这样的写法，新版 KLayout（0.30.14）的 .lyp 解析器只收整数：先改成整数再读
    with open(src, encoding="utf-8") as f:
        text = re.sub(r"<width>\s*(-?\d+)\.0*\s*</width>", r"<width>\1</width>", f.read())
    tmp_in = out + ".src.tmp"
    with open(tmp_in, "w", encoding="utf-8") as f:
        f.write(text)
    view = lay.LayoutView()
    try:
        view.load_layer_props(tmp_in)
    finally:
        os.remove(tmp_in)
    it = view.begin_layers()
    while not it.at_end():
        node = it.current()
        if node.name in VIEW_HIDDEN_LAYERS:
            node.visible = False
            view.set_layer_properties(it, node)
        elif node.name == "FloorPlan":
            node.width = VIEW_FLOORPLAN_WIDTH
            view.set_layer_properties(it, node)
        it.next()
    tmp = out + ".tmp"
    view.save_layer_props(tmp)
    os.replace(tmp, out)
