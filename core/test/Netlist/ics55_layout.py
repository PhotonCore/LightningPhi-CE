#!/usr/bin/env python3
"""ICS55 出 GDS 的版图描述：层映射 -> .lyp / .lyt / GDS_LAYER_MAP 生成器，以及 pdk.py orfs-platform 的 GDS 项。不连算力机。

1. 生成器：上游层映射的解析（坏行 / 空文件 / 重复 GDS 层报错），edi2gds 对每个布线 / 过孔层映射到 drawing 的层号，缺 drawing 报错，
   .lyp 每个映射项一个条目且是合法 XML、辅助用途默认隐藏，.lyt 是合法 XML 且带 <lef-files> / <map-file/> 占位；
2. 平台：数据根下有标准单元 GDS + 层映射时，orfs-platform 多出 GDS_FILES / KLAYOUT_TECH_FILE / GDS_LAYER_MAP 与三个生成文件；
   缺文件时 gds_problem 说明缺什么、平台不带 GDS 项（旧版 v1 检出的行为不变）；
3. 描述文件里没有 GDS 层号 / 层映射内容（层号只来自数据根下的上游文件），生成文件标 generated；
4. pnr 的 PDK 校验：没装数据 / 摘要对不上 -> pdk_problem 给出英文原因，不给 GDS。
用法：`PYTHONNOUSERSITE=1 python3 test/Netlist/ics55_layout.py`
"""
import json
import os
import re
import sys
import tempfile
import xml.dom.minidom

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NL = os.path.join(ROOT, "scripts", "Netlist")
sys.path.insert(0, os.path.join(NL, "pdk"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
sys.path.insert(0, NL)
os.environ.setdefault("ACCEL_ROOT", "/srv/accel")
import ics55_layout as L  # noqa: E402
import pdk as pdklib  # noqa: E402

bad = 0


def ok(cond, name, why=""):
    global bad
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)[:300]))
    bad += not cond


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)


# 与上游同格式的小层映射（层号是编的，不是 ICS55 的真实层号：描述文件 / 测试里都不放真数据）
MAP = "".join("%s\t%s\t%d\t%d\n" % r for r in [
    ("ZERO", "drawing", 1, 1), ("CT", "drawing", 10, 1), ("MET1", "drawing", 11, 1), ("MET1", "dm", 11, 2), ("MET1", "mark", 11, 9),
    ("VIA1", "drawing", 12, 1), ("MET2", "drawing", 13, 1), ("OVERLAP", "drawing", 14, 1)])
LEF = """LAYER OVERLAP
  TYPE MASTERSLICE ;
END OVERLAP
LAYER CT
  TYPE CUT ;
END CT
LAYER MET1
  TYPE ROUTING ;
END MET1
LAYER VIA1
  TYPE CUT ;
END VIA1
LAYER MET2
  TYPE ROUTING ;
END MET2
"""

print("== 解析")
rows = L.parse_layermap(MAP)
ok(len(rows) == 8 and rows[2] == ("MET1", "drawing", 11, 1), "解析：四列一行一项", rows[:3])
for tag, text in (("坏行", "MET1 drawing 11\n"), ("空文件", "# only a comment\n"), ("重复 GDS 层", "A drawing 1 1\nB drawing 1 1\n")):
    try:
        L.parse_layermap(text)
        ok(False, "解析拒绝 " + tag)
    except L.LayoutError as e:
        ok(True, "解析拒绝 " + tag, e)
ok(L.parse_layermap("# c\n\nA drawing 1 1\n")[0][0] == "A", "注释 / 空行跳过")
ok(L.tech_lef_layers(LEF) == ["CT", "MET1", "VIA1", "MET2"], "techLEF 的布线 / 过孔层按块解析（MASTERSLICE 不算）", L.tech_lef_layers(LEF))

print("== 生成")
with tempfile.TemporaryDirectory() as d:
    lm, lef = os.path.join(d, "x.layermap"), os.path.join(d, "t.lef")
    write(lm, MAP)
    write(lef, LEF)
    out = L.generate(lm, os.path.join(d, "o"), lef)
    emap = open(out["gds_layer_map"]).read()
    body = [ln.split("\t") for ln in emap.splitlines() if ln and not ln.startswith("#")]
    ok({r[0] for r in body} == {"CT", "MET1", "VIA1", "MET2"}, "GDS_LAYER_MAP 只含 techLEF 的布线 / 过孔层", {r[0] for r in body})
    ok(all(len(r) == 4 for r in body) and len(body) == 4 * len(L.EDI_TYPES), "每层每种 LEF/DEF 对象类型一行")
    ok(("MET1", "PIN", "11", "1") in {tuple(r) for r in body} and ("VIA1", "VIA", "12", "1") in {tuple(r) for r in body}, "对象类型都映射到该层 drawing 的 GDS 层号 / 数据类型")
    ok("generated" in emap.splitlines()[0], "生成文件首行标 generated")
    lyp = xml.dom.minidom.parse(out["lyp"])
    props = lyp.getElementsByTagName("properties")
    names = [p.getElementsByTagName("name")[0].firstChild.data for p in props]
    ok(len(props) == 8 and "MET1.drawing - 11/1" in names and "MET1.dm - 11/2" in names, ".lyp：每个映射项一个条目，名字带层号", names)
    vis = {p.getElementsByTagName("name")[0].firstChild.data: p.getElementsByTagName("visible")[0].firstChild.data for p in props}
    ok(vis["MET1.drawing - 11/1"] == "true" and vis["MET1.dm - 11/2"] == "false" and vis["MET1.mark - 11/9"] == "false", ".lyp：drawing 可见，辅助 / 标记用途默认隐藏", vis)
    lyt = xml.dom.minidom.parse(out["lyt"])
    ok(lyt.getElementsByTagName("layer-properties_file")[0].firstChild.data == "ics55.lyp" and lyt.getElementsByTagName("map-file") and lyt.getElementsByTagName("lef-files"),
       ".lyt：合法 XML，指向 ics55.lyp，带 <map-file/> / <lef-files> 占位")
    # 缺 drawing
    write(lm, "CT drawing 10 1\nMET1 dm 11 2\nVIA1 drawing 12 1\nMET2 drawing 13 1\n")
    try:
        L.generate(lm, os.path.join(d, "o2"), lef)
        ok(False, "缺 drawing 映射时报错")
    except L.LayoutError as e:
        ok("MET1" in str(e), "缺 drawing 映射时报错并点名该层", e)
    ok(L.main([os.path.join(d, "none.layermap"), os.path.join(d, "o3")]) == 2, "命令行：层映射不存在 -> 退出码 2")

print("== pdk.py orfs-platform 的 GDS 项")
FAKE = ["BUFX2H7R", "BUFX4H7R", "TIEHIH7R", "TIELOH7R", "FILLTAPH7R", "FILLER1H7R", "DFFQX1H7R"]
with tempfile.TemporaryDirectory() as d:
    root = os.path.join(d, "ics55")
    lib = os.path.join(d, "fake.lib")
    write(lib, "library (x) {\n" + "".join('  cell ("%s") {\n  }\n' % c for c in FAKE) + "}\n")
    os.environ["ACCEL_ICS55_PDK"] = root
    dd = pdklib.load("ics55-rvt")
    miss = pdklib.gds_problem(dd)
    ok(miss and "pdk_open.py fetch ics55" in miss, "数据根里什么都没有：gds_problem 说明怎么取", miss)
    pdir = pdklib.write_orfs_platform(dd, os.path.join(d, "p0"), liberty_path=lib)
    cfg = open(os.path.join(pdir, "config.mk")).read()
    ok(not re.search(r"^export (GDS_FILES|KLAYOUT_TECH_FILE|GDS_LAYER_MAP)", cfg, re.M) and not os.path.exists(os.path.join(pdir, "ics55.lyt")),
       "没有 GDS / 层映射数据：平台不带 GDS 项（旧版 v1 检出行为不变）")
    write(os.path.join(root, dd["orfs"]["gds"]["layermap_rel"]), MAP)
    ok("缺少" in (pdklib.gds_problem(dd) or ""), "只有层映射、没有标准单元 GDS：仍报缺什么", pdklib.gds_problem(dd))
    write(dd["gds_file"], "GDS")
    write(dd["tech_lef"], LEF)
    ok(pdklib.gds_problem(dd) is None, "GDS 与层映射齐全：gds_problem 为空")
    pdir = pdklib.write_orfs_platform(dd, os.path.join(d, "p1"), liberty_path=lib)
    cfg = open(os.path.join(pdir, "config.mk")).read()
    ok("export GDS_FILES ?= %s" % dd["gds_file"] in cfg and "KLAYOUT_TECH_FILE ?= $(PLATFORM_DIR)/ics55.lyt" in cfg
       and "GDS_LAYER_MAP ?= $(PLATFORM_DIR)/ics55_edi2gds.layermap" in cfg, "config.mk 带 GDS_FILES / KLAYOUT_TECH_FILE / GDS_LAYER_MAP", cfg[-700:])
    ok({"ics55.lyp", "ics55.lyt", "ics55_edi2gds.layermap"} <= set(os.listdir(pdir)), "平台目录多出三个生成文件", sorted(os.listdir(pdir)))
    ok("沙箱数据 / 未验证" in cfg and "没有 DRC / LVS 签核卡" in cfg, "平台头仍标「沙箱数据 / 未验证」，写明没有 DRC / LVS 签核卡")
    ok({"drc_lvs", "rcx"} <= set(dd["orfs"]["unavailable"]) and "gds" not in dd["orfs"]["unavailable"], "unavailable 只剩 DRC·LVS / RCX")
    ok("Calibre" in dd["orfs"]["unavailable"]["drc_lvs"], "写明上游只有 Calibre 卡（无签核卡）")

print("== 描述文件里不带数据")
for fn in ("ics55.json", "ics55.tcl", "ics55_layout.py"):
    text = open(os.path.join(NL, "pdk", fn)).read()
    ok(not re.search(r"^\s*[A-Z][A-Z0-9_]*\s+(drawing|dm|res|mark|text)\s+\d+\s+\d+\s*$", text, re.M), "%s 没有成行的「层名 用途 GDS 层号 数据类型」" % fn)
ok(not os.path.exists(os.path.join(NL, "pdk", "ics55.lyp")) and not os.path.exists(os.path.join(NL, "pdk", "ics55.lyt")), "仓里没有生成的 .lyp / .lyt")
j = json.load(open(os.path.join(NL, "pdk", "ics55.json")))
ok(j["notice"] == "For education, research and test tapeouts only; see upstream notice." and j["pdk_open_id"] == "ics55", "ics55.json 带 notice 与 pdk_open_id")

print("== pnr 的 PDK 校验")
import pnr as P  # noqa: E402
with tempfile.TemporaryDirectory() as d:
    why = P.pdk_problem("ics55-rvt", {})
    ok(why and "not installed" in why and "pdk_open.py fetch ics55" in why, "没设数据根：英文原因，指向 fetch", why)
    os.makedirs(os.path.join(d, "ics55"))
    why = P.pdk_problem("ics55-rvt", {"PDK_ROOT": d})
    ok(why and "not installed" not in why.split(":")[0] and "digest" in why, "目录在但摘要对不上：说明与登记不同", why)
    ok(P.pdk_problem("sky130hd", {}) is None, "sky130hd 不受影响")
ok("ics55-rvt" in P.PDKS and P.PDKS[0] == "sky130hd" and P.pdk_digest("ics55-rvt") == P.sha256_file(os.path.join(NL, "pdk", "ics55.json")), "runner 的 PDK 列表含 ics55-rvt；ics55 的 pdk_digest = ics55.json 的摘要")

print("FAIL %d" % bad if bad else "PASS ics55_layout")
sys.exit(1 if bad else 0)
