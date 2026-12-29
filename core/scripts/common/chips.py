#!/usr/bin/env python3
"""chips.json schema 2 的 Python 侧读取、校验与运行目录快照 process.json（设计稿 pdk-selection-and-siepic.md §2.4 / §3）。

与 TS 侧 `parseChips`（epda-ui lightningphi-ext/src/common/chips.ts）是同一份契约的两个实现，对拍
`scripts/common/chips-schema2.snapshot.json`（从 epda-ui 的 chips-schema2.snapshot.json 原样复制；两边必须逐字节一致）。

- process 块摘要：digest = sha256(规范化 JSON(process 去掉 "digest" 键))；规范化 = json.dumps(sort_keys, ensure_ascii=False, (",", ":"))；
  块里只允许字符串 / 整数 / 布尔 / null / 数组 / 对象（小数、超过 2**53-1 的整数拒绝，免得两侧写法不一致）。
- 校验（给了能力表才做）：PDK 在能力表且已装、allow 键合法、variant 与 allow 的 *_variant 取值在 variants 内；
  pdk_digest 与已装 PDK 的 tree_digest 不一致只告警（PDK 被换过，按过期处理），不算错误。
- 没有 process 块（schema 1 / 缺省 / schema 2 里未写）= 旧版配置：快照里 source="legacy"、confirmed=false、allow={}，不加任何限制。
- 没有 chips.json：不写 process.json，行为与此前完全一致。

快照 runs/<id>/process.json：每芯片 pdk / variant / allow / pdk_digest / digest / source / confirmed，只含摘要，不含 PDK 内容。

命令行：chips.py snapshot <工作区> <运行目录>   写快照（无 chips.json 不写）；有解析错误 exit 1（快照里 errors 非空，chips 为空）
        chips.py check <chips.json>          用本机已装 PDK 的能力表校验；打印 errors / warnings，有 errors exit 1
"""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pdk_layout_profile as PLP  # noqa: E402
CHIPS_FILE = "chips.json"
SNAPSHOT_FILE = "process.json"
SNAPSHOT_SCHEMA = 1
MAX_SAFE_INT = 2 ** 53 - 1
CHIP_KEYS = ("name", "kind", "pdk", "paths", "note", "process")
PROCESS_KEYS = ("pdk", "variant", "allow", "options", "basis_ref", "confirmed", "pdk_digest", "digest",
                "hybrid", "theory_devices", "device_sources")
# 混合结构：光子 PDK 缺有源器件时这些器件用理论模型。字段名与含义同 epda-ui 写的 chips.json process 块。
HYBRID_NOTICE = "hybrid: active devices are theoretical models, not fabricable"
THEORY_SOURCE = "theory:ring_flow"
HYBRID_KEYS = ("hybrid", "hybrid_notice", "theory_devices", "device_sources")


# ---------------------------------------------------------------- 摘要

def _check_canonical(v):
    if isinstance(v, bool) or v is None or isinstance(v, str):
        return
    if isinstance(v, int):
        if abs(v) > MAX_SAFE_INT:
            raise ValueError("non-integer number %s is not allowed in a process block" % v)
        return
    if isinstance(v, float):
        raise ValueError("non-integer number %r is not allowed in a process block" % v)
    if isinstance(v, list):
        for x in v:
            _check_canonical(x)
        return
    if isinstance(v, dict):
        for x in v.values():
            _check_canonical(x)
        return
    raise ValueError("unsupported value of type %s" % type(v).__name__)


def canonical_json(v):
    _check_canonical(v)
    return json.dumps(v, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def process_digest(block):
    """process 块摘要：去掉 "digest" 键后规范化再 sha256（小写十六进制）。"""
    rest = {k: v for k, v in block.items() if k != "digest"}
    return hashlib.sha256(canonical_json(rest).encode("utf-8")).hexdigest()


def _norm_digest(d):
    return d[7:] if isinstance(d, str) and d.startswith("sha256:") else d


# ---------------------------------------------------------------- 解析

def _is_obj(v):
    return isinstance(v, dict)


def _scalar(x):
    return x is None or isinstance(x, (str, bool, int, float))


def _unknown(o, known):
    rest = {k: v for k, v in o.items() if k not in known}
    return rest or None


def _parse_process(where, chip, p, caps, errors, warnings):
    if not _is_obj(p):
        errors.append('%s: "process" must be an object' % where)
        return None
    n = len(errors)
    pdk = p.get("pdk")
    if not isinstance(pdk, str) or not pdk:
        errors.append("%s: process.pdk is required" % where)
    elif pdk != chip.get("pdk"):
        errors.append('%s: process.pdk "%s" differs from pdk "%s" (the two must stay in sync)' % (where, pdk, chip.get("pdk")))
    variant = p.get("variant")
    if variant is not None and not isinstance(variant, str):
        errors.append("%s: process.variant must be a string or null" % where)
    allow = {}
    if p.get("allow") is not None:
        if not _is_obj(p["allow"]):
            errors.append("%s: process.allow must be an object" % where)
        else:
            for k, v in p["allow"].items():
                if not isinstance(v, list) or not v or not all(_scalar(x) for x in v):
                    errors.append("%s: process.allow.%s must be a non-empty list of scalars" % (where, k))
                else:
                    allow[k] = v
    if p.get("options") is not None and not _is_obj(p["options"]):
        errors.append("%s: process.options must be an object" % where)
    if p.get("basis_ref") is not None and not isinstance(p["basis_ref"], str):
        errors.append("%s: process.basis_ref must be a string" % where)
    confirmed = None
    c = p.get("confirmed")
    if c is not None:
        if (not _is_obj(c) or not isinstance(c.get("by"), str) or not c["by"] or not isinstance(c.get("at"), str)
                or not c["at"] or not isinstance(c.get("rev"), int) or isinstance(c.get("rev"), bool)):
            errors.append('%s: process.confirmed must be {"by": string, "at": string, "rev": integer} or null' % where)
        else:
            confirmed = {"by": c["by"], "at": c["at"], "rev": c["rev"]}
    for k in ("pdk_digest", "digest"):
        val = p.get(k)
        if val is not None and not isinstance(val, str):
            errors.append("%s: process.%s must be a string" % (where, k))
    if p.get("hybrid") is not None and not isinstance(p["hybrid"], bool):
        errors.append("%s: process.hybrid must be a boolean" % where)
    td = p.get("theory_devices")
    if td is not None and (not isinstance(td, list) or not all(isinstance(x, str) and x for x in td)):
        errors.append("%s: process.theory_devices must be a list of device names" % where)
    ds = p.get("device_sources")
    if ds is not None and (not _is_obj(ds) or not all(isinstance(v, str) and v for v in ds.values())):
        errors.append("%s: process.device_sources must be an object of device -> PDK id or \"%s\"" % (where, THEORY_SOURCE))
    stale = False
    if caps is not None and isinstance(pdk, str) and pdk:
        cap = next((x for x in caps if x.get("id") == pdk), None)
        if cap is None:
            errors.append('%s: PDK "%s" is not registered in the PDK capability table' % (where, pdk))
        else:
            if cap.get("installed") is False:
                errors.append('%s: PDK "%s" is registered but not installed' % (where, pdk))
            variants = cap.get("variants")
            vids = [v.get("id") for v in variants] if variants is not None else None
            if isinstance(variant, str) and vids is not None and variant not in vids:
                errors.append("%s: variant \"%s\" is not one of %s's variants (%s)" % (where, variant, pdk, ", ".join(vids) or "none"))
            if cap.get("allow_keys") is not None:
                for k in allow:
                    if k not in cap["allow_keys"]:
                        errors.append('%s: allow key "%s" is not supported by PDK "%s"' % (where, k, pdk))
            if vids is not None:
                for k, vs in allow.items():
                    if k.endswith("_variant"):
                        bad = [v for v in vs if v not in vids]
                        if bad:
                            errors.append("%s: allow.%s value %s is not one of %s's variants" % (where, k, ", ".join('"%s"' % b for b in bad), pdk))
            if isinstance(p.get("pdk_digest"), str) and cap.get("tree_digest") and _norm_digest(p["pdk_digest"]) != _norm_digest(cap["tree_digest"]):
                stale = True
                warnings.append('%s: pdk_digest does not match the installed PDK "%s" (PDK content changed; conclusions depending on it are stale)' % (where, pdk))
    if len(errors) > n:
        return None
    hand_edited = True
    if isinstance(p.get("digest"), str):
        try:
            hand_edited = process_digest(p) != p["digest"]
        except ValueError as e:
            errors.append("%s: process block is not canonicalisable: %s" % (where, e))
            return None
    else:
        try:
            canonical_json(p)
        except ValueError as e:
            errors.append("%s: process block is not canonicalisable: %s" % (where, e))
            return None
    if hand_edited:
        warnings.append("%s: process block was edited by hand (digest missing or not matching)" % where)
    return {
        "pdk": pdk, "variant": variant if isinstance(variant, str) else None, "allow": allow,
        "options": p["options"] if _is_obj(p.get("options")) else {},
        "basis_ref": p.get("basis_ref"), "confirmed": confirmed,
        "pdk_digest": p.get("pdk_digest"), "digest": p.get("digest"),
        "hand_edited": hand_edited, "stale": stale, "extra": _unknown(p, PROCESS_KEYS),
        **hybrid_fields(p),
    }


def hybrid_fields(block):
    """process 块（或快照条目）里的混合标识：hybrid 为 true 才返回 {hybrid, hybrid_notice, theory_devices, device_sources}，否则 {}（非混合不带任何标识）。"""
    if not _is_obj(block) or block.get("hybrid") is not True:
        return {}
    td = block.get("theory_devices")
    ds = block.get("device_sources")
    return {"hybrid": True, "hybrid_notice": HYBRID_NOTICE,
            "theory_devices": list(td) if isinstance(td, list) else [],
            "device_sources": dict(ds) if _is_obj(ds) else {}}


def chip_hybrid(snapshot, chip=None):
    """运行目录快照里某颗芯片的混合标识（chip 缺省且只有一颗芯片时取它；多颗芯片又没指定 = 取所有混合芯片的并集）；非混合 = {}。"""
    cs = (snapshot or {}).get("chips") or {}
    names = [chip] if chip in cs else sorted(cs)
    if chip not in cs and len(names) == 1:
        return hybrid_fields(cs[names[0]])
    out = {}
    for n in names:
        h = hybrid_fields(cs[n])
        if not h:
            continue
        if not out:
            out = {"hybrid": True, "hybrid_notice": HYBRID_NOTICE, "theory_devices": [], "device_sources": {}}
        out["theory_devices"] = sorted(set(out["theory_devices"]) | set(h["theory_devices"]))
        out["device_sources"].update(h["device_sources"])
    return out


def stamp_hybrid(path, marks):
    """把混合标识写进一个 JSON 产物的顶层（报告 / 版图元数据）；非 dict 或读不了的文件不动。已有同样内容不重写。"""
    if not marks:
        return False
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return False
    if not isinstance(d, dict) or all(d.get(k) == v for k, v in marks.items()):
        return False
    d.update(marks)
    tmp = path + ".tmp.%d" % os.getpid()
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
        f.write("\n")
    os.replace(tmp, path)
    return True


def parse_chips(text, capabilities=None):
    """解析 chips.json 文本。返回 {"config": {...}|None, "errors": [...], "warnings": [...]}（与 TS parseChips 同判定、同消息）。
    config = {"schema": 1|2, "chips": [{name, kind, pdk, paths, note, process?(解析后), extra?}]}；
    capabilities = 能力表条目列表（见 load_capabilities），None = 只做结构校验。"""
    errors, warnings = [], []
    try:
        d = json.loads(text)
    except ValueError as e:
        return {"config": None, "errors": ["%s: %s" % (CHIPS_FILE, e)], "warnings": warnings}
    if not _is_obj(d) or not isinstance(d.get("chips"), list):
        return {"config": None, "errors": ['%s: expected {"schema": 2, "chips": [...]}' % CHIPS_FILE], "warnings": warnings}
    sch = d.get("schema")
    if isinstance(sch, (int, float)) and not isinstance(sch, bool) and sch > 2:
        return {"config": None, "errors": ["%s: schema %s is newer than this version understands (1 or 2)" % (CHIPS_FILE, sch)], "warnings": warnings}
    schema = 2 if sch == 2 and not isinstance(sch, bool) else 1
    chips, names = [], set()
    for i, c in enumerate(d["chips"]):
        where = "%s chips[%d]" % (CHIPS_FILE, i)
        if not _is_obj(c) or not isinstance(c.get("name"), str) or not c["name"]:
            errors.append('%s: missing "name"' % where)
            continue
        name = c["name"]
        if name in names:
            errors.append('%s: duplicate name "%s"' % (where, name))
        names.add(name)
        if c.get("kind") not in ("digital", "analog", "pic"):
            errors.append('%s (%s): "kind" must be digital, analog or pic' % (where, name))
        if not isinstance(c.get("pdk"), str) or not c["pdk"]:
            errors.append('%s (%s): missing "pdk"' % (where, name))
        paths = [p for p in c["paths"] if isinstance(p, str)] if isinstance(c.get("paths"), list) else []
        if not paths:
            errors.append('%s (%s): "paths" needs at least one glob' % (where, name))
        chip = {"name": name, "kind": c.get("kind"), "pdk": c.get("pdk"), "paths": paths,
                "note": c["note"] if isinstance(c.get("note"), str) else None}
        if "process" in c:
            if schema != 2:
                errors.append('%s (%s): "process" needs "schema": 2' % (where, name))
            else:
                proc = _parse_process("%s (%s)" % (where, name), c, c["process"], capabilities, errors, warnings)
                if proc:
                    chip["process"] = proc
        if schema == 2:
            extra = _unknown(c, CHIP_KEYS)
            if extra:
                chip["extra"] = extra
        chips.append(chip)
    return {"config": {"schema": schema, "chips": chips}, "errors": errors, "warnings": warnings}


# ---------------------------------------------------------------- 能力表

# pdk-capabilities.json（设计稿 §2.1）落地前的内置缺省：chips 校验要用的 variants / allow_keys，以及 process_rules.json 判据读的
# kinds / fabricable / devices / limits。落地后以那份文件为准（load_capabilities 优先读它），这里整段删除；规则表只引用字段名，不抄数值（A1）。
_BUILTIN_VARIANTS = {
    "ihp-sg13g2": ([{"id": "bicmos"}, {"id": "cmos"}], ["drv_variant", "tia_variant"]),
}
_BUILTIN_CAPS = {
    "ihp-sg13g2": {
        "kinds": ["analog", "digital", "pic-electronics"], "fabricable": True,
        "devices": {"hbt": True, "nmos_lv": True, "pn_modulator": False, "photodetector": False, "heater": False},
        "limits": [],   # 实测限值属专业内容，在 chips_pro.py（可缺省），见 _load_pro_caps
    },
    "gdsfactory-generic": {
        "kinds": ["pic"], "fabricable": False,
        "devices": {"pn_modulator": True, "photodetector": True, "heater": True}, "limits": [],
    },
}


def _load_pro_caps():
    """专业能力数据（实测限值等）：同目录 chips_pro.py 的 PRO_CAPS = {pdk_id: {"limits": [...]}}。文件不存在 = 没有专业数据（社区版），基础功能照常。"""
    try:
        import chips_pro
    except ModuleNotFoundError as e:
        if e.name != "chips_pro":
            raise
        return {}
    return getattr(chips_pro, "PRO_CAPS", {})


def _builtin_caps(pid):
    base = dict(_BUILTIN_CAPS.get(pid, {}))
    extra = _load_pro_caps().get(pid, {})
    if extra.get("limits"):
        base["limits"] = list(base.get("limits") or []) + list(extra["limits"])
    return base


def _open_registry():
    """没有 PDK 登记模块时的回退：sky130A / gf180mcuD / ihp-sg13g2 的公开登记（同目录 pdk_open.py）；installed = <PDK_ROOT>/<id> 存在且摘要对得上。
    pdk_open 也缺（精简分发）则为空表，能力表只剩 gdsfactory-generic。"""
    if HERE not in sys.path:
        sys.path.append(HERE)
    try:
        import pdk_open
    except ImportError:
        return {}
    return pdk_open.registry()


def load_capabilities(path=None, registry=None):
    """PDK 能力表条目列表。优先读 `scripts/common/sandbox/pdk-capabilities.json`（有就以它为准，ACCEL_PDK_CAPABILITIES 可换）；
    没有时由 pdk_registry.json + 本机 PDK 根现状推出：已登记且目录存在 = installed，tree_digest = 清单摘要（前缀 sha256:），
    再加不依赖安装的 gdsfactory-generic（没有 pdk_policy 时，登记取 pdk_open 的上游开源 PDK）。
    ACCEL_PDK_INSTALLED（逗号分隔的 id，平台工具服务设）里列出的也算已装：驱动环节与它的容器里只看得到自己声明的 PDK，按目录判断会把装了的判成未装。"""
    path = path or os.environ.get("ACCEL_PDK_CAPABILITIES") or os.path.join(HERE, "sandbox", "pdk-capabilities.json")
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
        return doc["pdks"] if isinstance(doc, dict) else doc
    sb = os.path.join(HERE, "sandbox")
    if sb not in sys.path:
        sys.path.append(sb)
    if registry is not None:
        reg = registry
    else:
        try:
            import pdk_policy   # 可缺省：没有 PDK 登记模块时用 pdk_open 的上游开源 PDK 登记
        except ImportError:
            reg = _open_registry()
        else:
            reg = pdk_policy.load_registry()
    listed = set(os.environ.get("ACCEL_PDK_INSTALLED", "").split(","))
    caps = []
    for pid, e in reg.items():
        variants, keys = _BUILTIN_VARIANTS.get(pid, ([], []))
        base = e.get("path")
        installed = e["installed"] if "installed" in e else bool(base and os.path.isdir(base))   # pdk_open 的登记已按摘要判过
        caps.append({"id": pid, "installed": pid in listed or installed, "variants": variants, "allow_keys": keys,
                     "tree_digest": "sha256:" + e["tree_digest"] if e.get("tree_digest") else None,
                     **({"notice": e["notice"]} if e.get("notice") else {}),     # 上游使用声明要点（ics55）：选这个 PDK 时界面照原文显示
                     **_builtin_caps(pid)})
    caps.append({"id": "gdsfactory-generic", "installed": True, "variants": [], "allow_keys": [], "tree_digest": None,
                 **_builtin_caps("gdsfactory-generic")})
    return caps


# ---------------------------------------------------------------- 快照

def profile_fields(pdk):
    """已确认 process 的芯片：PDK 的版图配置摘要（pdk_layout_profile.digest）。该 PDK 没有 profile 条目 / 读不了 -> 不加键（旧版配置与无 profile 的 PDK 快照不变）。"""
    try:
        d = PLP.digest(pdk)
    except PLP.ProfileError:
        return {}
    return {"profile_digest": d} if d else {}


def build_snapshot(config, errors=(), warnings=(), capabilities=None):
    """chips 配置 -> process.json 内容。errors 非空时 chips 为空（不带任何限制地继续会掩盖配置错误，由调用方决定是否中止）。"""
    out = {"schema": SNAPSHOT_SCHEMA, "chips": {}, "errors": list(errors), "warnings": list(warnings)}
    if errors or not config:
        return out
    for chip in config["chips"]:
        proc = chip.get("process")
        if proc and proc["confirmed"] is not None:
            out["chips"][chip["name"]] = {
                "pdk": proc["pdk"], "variant": proc["variant"], "allow": proc["allow"],
                "pdk_digest": proc["pdk_digest"], "digest": proc["digest"],
                "source": "confirmed", "confirmed": True,
                "hand_edited": proc["hand_edited"], "stale": proc["stale"],
                **hybrid_fields(proc),
                **profile_fields(proc["pdk"]),
            }
        else:
            # 旧版配置（含 schema 2 里尚未确认的 process 块）：PDK 取旧 pdk 字段，不加任何限制
            cap = next((x for x in capabilities or [] if x.get("id") == chip["pdk"]), None)
            out["chips"][chip["name"]] = {
                "pdk": chip["pdk"], "variant": None, "allow": {},
                "pdk_digest": cap.get("tree_digest") if cap else None, "digest": None,
                "source": "legacy", "confirmed": False, "hand_edited": False, "stale": False,
            }
    return out


def write_snapshot(workspace, run_dir, capabilities=None):
    """DSE 启动时调用：读 <workspace>/chips.json，写 <run_dir>/process.json（原子写）。
    没有 chips.json 返回 None（不写文件）；其余返回快照 dict。能力表读不出来时只做结构校验。"""
    src = os.path.join(workspace, CHIPS_FILE)
    try:
        with open(src, encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        return None
    if capabilities is None:
        try:
            capabilities = load_capabilities()
        except Exception:
            capabilities = None
    r = parse_chips(text, capabilities)
    snap = build_snapshot(r["config"], r["errors"], r["warnings"], capabilities)
    dst = os.path.join(run_dir, SNAPSHOT_FILE)
    tmp = dst + ".tmp.%d" % os.getpid()
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(snap, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write("\n")
    os.replace(tmp, dst)
    return snap


def read_snapshot(run_dir):
    """环节读快照；没有 = None（旧运行 / 无 chips.json，按无限制处理）。"""
    try:
        with open(os.path.join(run_dir, SNAPSHOT_FILE), encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return None


def main(argv):
    if len(argv) == 4 and argv[1] == "snapshot":
        snap = write_snapshot(argv[2], argv[3])
        if snap is None:
            print("no %s in %s: nothing written" % (CHIPS_FILE, argv[2]))
            return 0
        for m in snap["warnings"]:
            print("warning:", m)
        for m in snap["errors"]:
            print("error:", m)
        return 1 if snap["errors"] else 0
    if len(argv) == 3 and argv[1] == "check":
        with open(argv[2], encoding="utf-8") as f:
            r = parse_chips(f.read(), load_capabilities())
        for m in r["warnings"]:
            print("warning:", m)
        for m in r["errors"]:
            print("error:", m)
        return 1 if r["errors"] else 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
