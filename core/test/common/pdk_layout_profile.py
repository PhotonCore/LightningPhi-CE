#!/usr/bin/env python3
"""PDK 版图配置（pic/common/pdk_layout_profiles.json、scripts/common/pdk_layout_profile.py；设计 docs/design/ce-physical-design-and-pdk-layout.md §3 / §6.2）。

1. 数据：条目齐（siepic-ebeam / gdsfactory-generic / sky130A / gf180mcuD / ihp-sg13g2）、schema 合格、layers_ref 指向 pdk_layer_maps.json 里真有的 PDK、每个事实字段带 source.verified；
   siepic-ebeam 的光栅耦合器间距 / 标注模式已核（doc），未核的值 fact() 拒绝当事实；chip_frame 取值与 pdk_layer_maps 的 FLOORPLAN 层一致；
2. 门禁：profile 里不得出现 ICS55 / 保密 PDK（正例：现有文件 0 命中；反例：注入后命中且加载拒绝）；
3. 缺条目 / 坏文件明确报错，不回退写死值；frame_size_um：siepic-ebeam = 605 x 410，gdsfactory-generic（required: false）= 不画；
4. process.json 快照：已确认的 process 块增 profile_digest，旧版配置（legacy）与无 profile 的 PDK 快照不变；chip_digest 并入 profile_digest，旧快照的摘要不变，profile 变 -> 摘要变；
5. process_check：流片目标 + 版图无芯片框 -> 该 PDK 要求框时 gap，不要求时 pass。（需求检查记 profile 摘要那一档在专业侧的 pdk_layout_profile_pro.py。）
标准库。
"""
import copy
import hashlib
import json
import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
import chips as C  # noqa: E402
import pdk_layout_profile as P  # noqa: E402
import process_check as PC  # noqa: E402

bad = 0
PROFILES = os.path.join(ROOT, "pic", "common", "pdk_layout_profiles.json")
LAYER_MAPS = os.path.join(ROOT, "pic", "common", "pdk_layer_maps.json")
WANT = ["gdsfactory-generic", "gf180mcuD", "ihp-sg13g2", "sky130A", "siepic-ebeam"]


def ok(cond, name, why=""):
    global bad
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)[:400]))
    if not cond:
        bad += 1


def raises(fn, exc=P.ProfileError):
    try:
        fn()
    except exc as e:
        return str(e)
    return None


def tmp_profiles(doc):
    fd, path = tempfile.mkstemp(suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(doc, f)
    return path


def caps():
    return [{"id": "siepic-ebeam", "installed": True, "fabricable": True, "tree_digest": "sha256:" + "a1" * 32, "variants": [], "devices": {}},
            {"id": "gdsfactory-generic", "installed": True, "fabricable": False, "tree_digest": None, "variants": [], "devices": {}}]


def main():
    with open(PROFILES, encoding="utf-8") as f:
        doc = json.load(f)
    print("1. 数据")
    ok(P.validate(doc) == [], "schema 合格", P.validate(doc))
    ok(sorted(doc["profiles"]) == sorted(WANT), "条目 = 五个 PDK", sorted(doc["profiles"]))
    with open(LAYER_MAPS, encoding="utf-8") as f:
        maps = json.load(f)["pdks"]
    for pid, e in doc["profiles"].items():
        ref, _, rid = e["layers_ref"].partition("#")
        if ref == "pdk_layer_maps":
            ok(rid in maps, "%s: layers_ref 指向 pdk_layer_maps 里的 %s" % (pid, rid), e["layers_ref"])
        else:
            ok(ref == "pdk_open" and rid == pid, "%s: 电子 PDK 的 layers_ref 指向 pdk_open 登记" % pid, e["layers_ref"])
    se = doc["profiles"]["siepic-ebeam"]
    ok(se["chip_frame"]["layer"] == "FLOORPLAN" and tuple(maps["siepic-ebeam"]["layers"]["FLOORPLAN"]) == (99, 0), "siepic-ebeam 芯片框在 FLOORPLAN 99/0")
    gc = se["io"]["grating_coupler"]
    ok((gc["pitch_um"], gc["min_spacing_um"], gc["array_axis"]) == (127, 60, "y") and gc["source"]["verified"] == "doc", "光栅耦合器间距 127 / 最小 60 µm 已按 DFT.xml 核（doc）", gc)
    ok(se["annotations"]["source"]["verified"] == "doc" and se["drc"]["source"]["verified"] == "repo", "标注模式 doc、DRC 套件名 repo")
    ok(P.fact(se["io"]["grating_coupler"]) is not None, "已核字段可当事实引用")
    ok(raises(lambda: P.fact(doc["profiles"]["sky130A"]["floorplan_defaults"])) is not None, "未核字段（verified=false）fact() 拒绝")
    ok(all(doc["profiles"][i]["pnr"]["platform"] for i in ("sky130A", "gf180mcuD", "ihp-sg13g2")), "电子 PDK 有 pnr.platform")
    ok(doc["profiles"]["sky130A"]["pnr"]["platform"] == "sky130hd", "sky130A -> sky130hd")

    print("2. 门禁：无 ICS55 / 保密 PDK")
    ok(P.forbidden_hits(doc) == [], "现有文件 0 命中", P.forbidden_hits(doc))
    for name in ("ICS55", "ics55", "ICsprout55"):
        d2 = copy.deepcopy(doc)
        d2["profiles"][name] = copy.deepcopy(d2["profiles"]["sky130A"])
        ok(P.forbidden_hits(d2) != [] and P.validate(d2) != [], "反例：注入键 %s 命中" % name)
        pth = tmp_profiles(d2)
        ok(raises(lambda: P.get("sky130A", pth)) is not None, "反例：含 %s 的文件加载被拒" % name)
        os.unlink(pth)
    d3 = copy.deepcopy(doc)
    d3["profiles"]["sky130A"]["pnr"]["platform"] = "ics55"
    ok(P.forbidden_hits(d3) != [], "反例：值里出现 ics55 也命中")

    print("3. 缺条目 / 坏文件 / 芯片框")
    d4 = copy.deepcopy(doc)
    del d4["profiles"]["siepic-ebeam"]
    pth = tmp_profiles(d4)
    m = raises(lambda: P.frame_size_um("siepic-ebeam", pth))
    ok(m is not None and "does not exist" in m and "siepic-ebeam" in m, "删掉条目：明确报错、不回退", m)
    ok(P.digest("siepic-ebeam", pth) is None and P.summary("siepic-ebeam", pth) is None, "digest / summary 对没有条目的 PDK 返回 None")
    os.unlink(pth)
    pth = tmp_profiles({"schema": "x", "profiles": {}})
    ok(raises(lambda: P.get("siepic-ebeam", pth)) is not None, "schema 不对：拒绝")
    os.unlink(pth)
    ok(raises(lambda: P.get("siepic-ebeam", "/nonexistent/x.json")) is not None, "文件读不到：报错")
    ok(P.frame_size_um("siepic-ebeam") == (605, 410), "siepic-ebeam 芯片框 605 x 410")
    ok(P.frame_size_um("gdsfactory-generic") is None, "gdsfactory-generic（required: false）不画框")
    ok(P.frame_size_um("sky130A") is None, "sky130A 不画框（die 由流程决定）")
    d5 = copy.deepcopy(doc)
    d5["profiles"]["siepic-ebeam"]["chip_frame"]["default_um"] = None
    ok(any("default_um" in x for x in P.validate(d5)), "required 为 true 却没有尺寸：校验不过")
    ok(P.digest("siepic-ebeam") == hashlib.sha256(P.canonical(doc["profiles"]["siepic-ebeam"]).encode()).hexdigest(), "digest = 条目规范化 JSON 的 sha256")
    d6 = copy.deepcopy(doc)
    d6["profiles"]["siepic-ebeam"]["chip_frame"]["default_um"] = [600, 400]
    pth = tmp_profiles(d6)
    ok(P.digest("siepic-ebeam", pth) != P.digest("siepic-ebeam") and P.digest("sky130A", pth) == P.digest("sky130A"), "改一个条目只改它自己的摘要")
    os.unlink(pth)
    s = P.summary("siepic-ebeam")
    ok(s["chip_frame"]["default_um"] == [605, 410] and s["profile_digest"] == P.digest("siepic-ebeam") and "pnr_platform" not in s, "summary 内容", s)
    ok(P.summary("sky130A")["pnr_platform"] == "sky130hd", "电子 PDK 的 summary 带 pnr_platform")

    print("4. 快照与摘要")
    pdk = "siepic-ebeam"
    blk = {"pdk": pdk, "variant": None, "allow": {}, "options": {}, "basis_ref": None, "confirmed": {"by": "user", "at": "2026-12-20T08:00:00Z", "rev": 1}, "pdk_digest": "sha256:" + "a1" * 32}
    blk["digest"] = C.process_digest(blk)
    cfg = {"schema": 2, "chips": [{"name": "c1", "kind": "pic", "pdk": pdk, "paths": ["c1/**"], "process": blk}]}
    r = C.parse_chips(json.dumps(cfg), caps())
    snap = C.build_snapshot(r["config"], r["errors"], r["warnings"], caps())
    ent = snap["chips"]["c1"]
    ok(ent["source"] == "confirmed" and ent.get("profile_digest") == P.digest(pdk), "已确认的 process 块：快照有 profile_digest", ent)
    legacy = C.build_snapshot(C.parse_chips(json.dumps({"schema": 1, "chips": [{"name": "c1", "kind": "pic", "pdk": pdk, "paths": ["c1/**"]}]}), caps())["config"], [], [], caps())
    ok("profile_digest" not in legacy["chips"]["c1"], "旧版配置（无 process 块）：快照没有 profile_digest", legacy["chips"]["c1"])
    ok(legacy["chips"]["c1"] == {"pdk": pdk, "variant": None, "allow": {}, "pdk_digest": "sha256:" + "a1" * 32, "digest": None, "source": "legacy", "confirmed": False, "hand_edited": False, "stale": False},
       "旧版配置快照逐键不变")
    old = {k: v for k, v in ent.items() if k != "profile_digest"}
    ref = hashlib.sha256(C.canonical_json({"process": old["digest"], "tree_digest": "sha256:" + "a1" * 32}).encode()).hexdigest()
    ok(PC.chip_digest(old, caps()) == ref, "没有 profile_digest 的快照条目：chip_digest 与此前公式逐位相同")
    ok(PC.chip_digest(ent, caps()) != ref, "有 profile_digest：并入摘要")
    ent2 = dict(ent, profile_digest="0" * 64)
    ok(PC.chip_digest(ent2, caps()) != PC.chip_digest(ent, caps()), "profile 变 -> 环节摘要变（依赖它的环节判过期）")
    ok(C.profile_fields("nonexistent-pdk") == {}, "没有 profile 的 PDK：不加键")

    print("5. process_check")
    ck = PC.evaluate("siepic-ebeam", None, {"chip_frame_present": False}, "shuttle_tapeout", caps())
    c = [x for x in ck if x["id"] == "process:chip_frame"]
    ok(len(c) == 1 and c[0]["status"] == "gap" and c[0]["alternative"] and c[0]["values"]["chip_frame_required"] is True, "流片 + 无框 + 要框：gap 带替代做法", c)
    ck = PC.evaluate("gdsfactory-generic", None, {"chip_frame_present": False}, "shuttle_tapeout", caps())
    c = [x for x in ck if x["id"] == "process:chip_frame"]
    ok(len(c) == 1 and c[0]["status"] == "pass", "profile 不要求框：pass", c)
    ck = PC.evaluate("siepic-ebeam", None, {"chip_frame_present": False}, "simulation_only", caps())
    ok(not [x for x in ck if x["id"] == "process:chip_frame"], "只仿真：不判框")
    ck = PC.evaluate("siepic-ebeam", None, {"chip_frame_present": True}, "shuttle_tapeout", caps())
    ok(not [x for x in ck if x["id"] == "process:chip_frame"], "版图有框：不出条目")
    ck = PC.evaluate("siepic-ebeam", None, {}, "shuttle_tapeout", caps())
    ok(not [x for x in ck if x["id"] == "process:chip_frame"], "没给 chip_frame_present：不出条目（既有请求输出不变）")
    ck = PC.evaluate("sky130A", None, {"chip_frame_present": False}, "shuttle_tapeout", caps() + [{"id": "sky130A", "fabricable": True}])
    ok([x for x in ck if x["id"] == "process:chip_frame"][0]["status"] == "pass", "电子 PDK 不要求框：pass")
    if bad:
        print("%d 项失败" % bad)
        return 1
    print("pdk_layout_profile: 全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
