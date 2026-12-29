"""siepic_verify runner：SiEPIC.verification.layout_check（无界面），产出 lyrdb 与分类计数。
参数：gds、out_lyrdb、result、cell（可选）。"""
import os
import sys
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rt  # noqa: E402


def run(a):
    from SiEPIC.verification import layout_check
    ly = rt.load_layout(a["gds"])
    top = rt.pick_top(ly, a.get("cell"))
    out = os.path.abspath(a["out_lyrdb"])
    n = layout_check(cell=top, verbose=False, GUI=False, file_rdb=out)
    cats = {}
    if os.path.isfile(out):
        for it in ET.parse(out).getroot().find("items"):
            k = (it.findtext("category") or "").strip("'")
            cats[k] = cats.get(k, 0) + 1
    comps = top.find_components()
    return {"top_cell": top.name, "errors_total": int(n), "by_category": [{"category": k, "count": v} for k, v in sorted(cats.items())],
            "components": len(comps), "connectivity_ok": int(n) == 0,
            "component_names": sorted({c.component for c in comps})}


if __name__ == "__main__":
    sys.exit(rt.main(run))
