"""siepic_drc runner：SiEPIC_EBeam_DRC.lydrc（包内）→ 抽出脚本、补 source / report → `klayout -b`，判定读 .lyrdb（有违规退出码仍为 0）。
参数：gds、out_lyrdb、result、cell（可选）、offprocess_cells（可选，工艺外器件单元名：DRC 前清空其 Si / 金属等几何，只留 PinRec / DevRec / Text，使其不报 DRC）。"""
import hashlib
import os
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rt  # noqa: E402

#: 判定口径（原样写进结果，界面 / 报告不得说成代工厂签核）
SCOPE = ("A rule subset of SiEPIC_EBeam_DRC.lydrc (about 12 rules: Si width / spacing, metal, boundary, etc.; items such as PinRec alignment and DevRec overlap are commented out upstream); "
         "this is a layout self-check, not foundry sign-off")


def _blank_offprocess(gds, cells, work):
    import pya
    ly = rt.load_layout(gds)
    keep = {(1, 10), (68, 0), (10, 0)}  # PinRec / DevRec / Text：工艺外器件只留端口与器件框
    done = []
    for name in cells:
        c = ly.cell(name)
        if c is None:
            raise rt.UserError("cell_not_found", "Cell %r in offprocess_cells is not in the layout" % name)
        for li in ly.layer_indexes():
            info = ly.get_info(li)
            if (info.layer, info.datatype) not in keep:
                c.shapes(li).clear()
        done.append(name)
    out = os.path.join(work, "drc_input.gds")
    ly.write(out)
    return out, done


def run(a):
    import siepic_ebeam_pdk
    pdk = os.path.dirname(siepic_ebeam_pdk.__file__)
    deck = os.path.join(pdk, "drc", "SiEPIC_EBeam_DRC.lydrc")
    gds, out = os.path.abspath(a["gds"]), os.path.abspath(a["out_lyrdb"])
    work = a.get("work") or os.path.dirname(out)
    off = [c for c in (a.get("offprocess_cells") or []) if c]
    ly = rt.load_layout(gds)
    top = rt.pick_top(ly, a.get("cell"))
    top_name = top.name
    if off:
        gds, _ = _blank_offprocess(gds, off, work)
    text = ET.parse(deck).getroot().find("text").text
    wrapped = re.sub(r"^report\(.*\)\s*$", 'report("SiEPIC-EBeam-PDK DRC", $report)', text, flags=re.M)
    if wrapped == text:
        raise rt.UserError("drc_deck_unrecognized", "The DRC rule file has no report(...) line, so the report cannot be redirected (did the PDK version change?)")
    script = os.path.join(work, "drc_deck.drc")
    with open(script, "w", encoding="utf-8") as f:
        f.write("source($input, %s)\n" % ('"%s"' % top_name) + wrapped)
    r = subprocess.run(["klayout", "-b", "-r", script, "-rd", "input=" + gds, "-rd", "report=" + out],
                       capture_output=True, text=True, timeout=a.get("timeout_s", 600))
    os.remove(script)
    if not os.path.isfile(out):
        raise rt.UserError("drc_no_report", "KLayout produced no report (exit code %d): %s" % (r.returncode, (r.stderr or r.stdout)[-400:]))
    with open(out, encoding="utf-8") as f:   # 报告里的 <generator> 带临时脚本路径，换成固定文字（同一版图两次跑字节相同）
        txt = f.read()
    with open(out, "w", encoding="utf-8") as f:
        f.write(re.sub(r"<generator>.*?</generator>", "<generator>drc: SiEPIC_EBeam_DRC.lydrc (siepic_drc)</generator>", txt, flags=re.S))
    root = ET.parse(out).getroot()
    cats = {c.findtext("name"): c.findtext("description") for c in root.find("categories")}
    cnt = {}
    for it in root.find("items"):
        k = (it.findtext("category") or "").strip("'")
        cnt[k] = cnt.get(k, 0) + 1
    return {"klayout_exit": r.returncode, "top_cell": top_name, "violations_total": sum(cnt.values()),
            "by_rule": [{"rule": k, "count": v, "description": cats.get(k)} for k, v in sorted(cnt.items())],
            "rules_sha": hashlib.sha256(open(deck, "rb").read()).hexdigest(), "scope": SCOPE, "offprocess_cells": off,
            "rules_total": len(cats)}


if __name__ == "__main__":
    sys.exit(rt.main(run))
