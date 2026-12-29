#!/usr/bin/env python3
"""PDK 版图配置（profile）读取：每个 PDK 一条，数据在 pic/common/pdk_layout_profiles.json（设计 docs/design/ce-physical-design-and-pdk-layout.md §3）。

profile 只放数据：芯片框 / die、标注与 I/O 约定、DRC 套件、floorplan 缺省值、电子 PDK 到 ORFS 平台的映射。图层与规则仍在 pdk_layer_maps.json（layers_ref 引用，不复制）。
纯标准库。没有条目 / 字段不合法 -> ProfileError，调用方报明确错误，不回退到写死值。
每个陈述事实的字段带 source.verified（repo | doc | false）；verified 为 false 的值不得当事实引用（fact() 拒绝）。

    python3 scripts/common/pdk_layout_profile.py list
    python3 scripts/common/pdk_layout_profile.py show <pdk id>
    python3 scripts/common/pdk_layout_profile.py digest <pdk id>
"""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(os.path.dirname(os.path.dirname(HERE)), "pic", "common", "pdk_layout_profiles.json")
SCHEMA = "pdk_layout_profiles/1"
KINDS = ("pic", "digital")
VERIFIED = ("repo", "doc", False)
# 保密 PDK / 不进 CE 的 PDK 不得出现在 profile 里（oss-export 门禁同口径）
FORBIDDEN = ("ics55", "icsprout")


class ProfileError(ValueError):
    pass


def _doc(path=None):
    try:
        with open(path or PATH, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError) as e:
        raise ProfileError("PDK layout profiles cannot be read (%s): %s" % (path or PATH, e))


def forbidden_hits(doc):
    """文档里（键与字符串值）出现的禁用名；门禁与加载共用。"""
    hits = []

    def walk(v, where):
        if isinstance(v, dict):
            for k, x in v.items():
                walk(k, where + "/" + str(k))
                walk(x, where + "/" + str(k))
        elif isinstance(v, list):
            for i, x in enumerate(v):
                walk(x, "%s[%d]" % (where, i))
        elif isinstance(v, str):
            low = v.lower()
            if any(f in low for f in FORBIDDEN):
                hits.append(where)
    walk(doc, "")
    return sorted(set(hits))


def validate(doc):
    """文档级校验 -> 问题列表（空 = 合格）。"""
    p = []
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA:
        return ["schema must be %s" % SCHEMA]
    profs = doc.get("profiles")
    if not isinstance(profs, dict) or not profs:
        return ["profiles must be a non-empty object"]
    for pid, e in profs.items():
        if not isinstance(e, dict):
            p.append("%s: entry must be an object" % pid)
            continue
        if e.get("kind") not in KINDS:
            p.append("%s: kind must be one of %s" % (pid, "/".join(KINDS)))
        if not isinstance(e.get("layers_ref"), str) or "#" not in e["layers_ref"]:
            p.append("%s: layers_ref must look like <file>#<id>" % pid)
        cf = e.get("chip_frame")
        if not isinstance(cf, dict) or not isinstance(cf.get("required"), bool):
            p.append("%s: chip_frame.required must be a boolean" % pid)
        else:
            d = cf.get("default_um")
            if d is not None and not (isinstance(d, list) and len(d) == 2 and all(isinstance(x, (int, float)) and not isinstance(x, bool) and x > 0 for x in d)):
                p.append("%s: chip_frame.default_um must be null or [width, height] > 0" % pid)
            if cf["required"] and d is None:
                p.append("%s: chip_frame.required is true but default_um is null" % pid)
        _sources(pid, e, p)
    for w in forbidden_hits(doc):
        p.append("forbidden PDK name at %s" % w)
    return p


def _sources(pid, e, p):
    for k, v in e.items():
        if isinstance(v, dict) and "source" in v:
            s = v["source"]
            if not isinstance(s, dict) or s.get("verified", False) not in VERIFIED:
                p.append("%s.%s: source.verified must be repo | doc | false" % (pid, k))


def pdk_ids(path=None):
    return sorted(_doc(path)["profiles"])


def get(pdk, path=None):
    """profile 条目（深拷贝）；没有条目 -> ProfileError（不回退）。"""
    doc = _doc(path)
    bad = validate(doc)
    if bad:
        raise ProfileError("PDK layout profiles are invalid: %s" % "; ".join(bad[:3]))
    e = doc["profiles"].get(pdk)
    if e is None:
        raise ProfileError("PDK layout profile %r does not exist (available: %s); add the entry to pic/common/pdk_layout_profiles.json instead of relying on built-in values" % (pdk, ", ".join(sorted(doc["profiles"]))))
    return json.loads(json.dumps(e))


def canonical(v):
    return json.dumps(v, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def digest(pdk, path=None):
    """profile 条目的规范化 JSON 摘要（sha256 小写十六进制）。没有条目 -> None（不是错误：该 PDK 没有版图配置）。"""
    try:
        e = get(pdk, path)
    except ProfileError:
        if pdk in _safe_ids(path):
            raise
        return None
    return hashlib.sha256(canonical(e).encode("utf-8")).hexdigest()


def _safe_ids(path=None):
    try:
        return pdk_ids(path)
    except ProfileError:
        return []


def chip_frame(pdk, path=None):
    """{layer, required, default_um, origin}；字段原样取自 profile。"""
    cf = get(pdk, path)["chip_frame"]
    return {"layer": cf.get("layer"), "required": cf["required"], "default_um": cf.get("default_um"), "origin": cf.get("origin")}


def frame_size_um(pdk, path=None):
    """要画的芯片框尺寸 (宽, 高) µm；profile 说不要框（chip_frame.required 为 false）-> None。没有条目 / 要框却没给尺寸 -> ProfileError。"""
    cf = chip_frame(pdk, path)
    if not cf["required"]:
        return None
    if not cf["default_um"]:
        raise ProfileError("PDK layout profile %r requires a chip frame but gives no default_um" % pdk)
    return (cf["default_um"][0], cf["default_um"][1])


def fact(entry_field):
    """字段（带 source 的子对象）能否当事实引用：verified 为 repo / doc 才返回字段，否则 ProfileError。"""
    s = (entry_field or {}).get("source") or {}
    if s.get("verified", False) not in ("repo", "doc"):
        raise ProfileError("This profile field is not verified (source.verified=%r); it must not be quoted as a fact" % s.get("verified", False))
    return entry_field


def summary(pdk, path=None):
    """给 pdk_list / 需求检查用的摘要：不含 PDK 文件内容，只含 profile 自己的字段。没有条目 -> None。"""
    try:
        e = get(pdk, path)
    except ProfileError:
        if pdk in _safe_ids(path):
            raise
        return None
    cf = e["chip_frame"]
    out = {"kind": e["kind"], "layers_ref": e["layers_ref"], "profile_digest": digest(pdk, path),
           "chip_frame": {"required": cf["required"], "default_um": cf.get("default_um"), "layer": cf.get("layer"),
                          "verified": (cf.get("source") or {}).get("verified", False)}}
    if e.get("pnr"):
        out["pnr_platform"] = e["pnr"].get("platform")
        if e["pnr"].get("corners"):
            out["pnr_corners"] = {"default": e["pnr"]["corners"].get("default"), "available": sorted(e["pnr"]["corners"].get("available") or {})}
    if e.get("drc"):
        out["drc"] = {"tool": e["drc"].get("tool"), "deck": e["drc"].get("deck"), "signoff": e["drc"].get("signoff")}
    return out


def main(argv):
    if len(argv) >= 1 and argv[0] == "list":
        for i in pdk_ids():
            print(i)
        return 0
    if len(argv) == 2 and argv[0] in ("show", "digest"):
        try:
            print(json.dumps(get(argv[1]), indent=1, ensure_ascii=False) if argv[0] == "show" else digest(argv[1]))
        except ProfileError as e:
            print("error: %s" % e, file=sys.stderr)
            return 2
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
