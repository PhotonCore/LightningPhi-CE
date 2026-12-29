#!/usr/bin/env python3
"""工艺判据与“工艺已变，结论过期”判定（设计稿 pdk-selection-and-siepic.md §2.2 / §2.3）。无 LLM、无网络、确定性。

1. 判据：`evaluate()` 读规则表 `process_rules.json`，对所选 PDK（能力表条目）与变体逐条给出 {id, status, formula, values, message}，
   status = pass | gap | violated | unknown（含义见规则表 doc）。需求核对类环节调它；能力表的数值只在能力表一份，规则表只引用字段名（A1）。
2. 过期：依赖工艺的环节（规则表 `process_dependent_stages`）在 stage.json 顶层记 `process_digest`
   = sha256(规范化 JSON {process 块摘要或旧版 PDK 名, 已装 PDK 的 tree_digest})；环节只记自己用到的芯片（params.chip，没写 = 全部芯片）。
   `stale_stages()` 把当前工作区 chips.json 重新算出的摘要与各环节记的比：不一致 = 该环节过期，依赖它的下游（stage.json.inputs_consumed 里引用过期环节）一并过期。
   过期结论与旧产物不删、不改写；重跑（环节开始时刷新运行目录 process.json 并重记摘要）后摘要更新。没有 chips.json / 没有快照 = 不判过期（行为与此前一致）。

    python3 scripts/common/process_check.py stale <运行目录> [--workspace <工作区>]    打印过期环节 JSON；有过期 exit 1
"""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import chips  # noqa: E402
import pdk_layout_profile as PLP  # noqa: E402

RULES_PATH = os.path.join(HERE, "process_rules.json")
RULES_PRO_PATH = os.path.join(HERE, "process_rules_pro.json")   # 专业规则 / 专业环节，可缺省（社区版没有）
STALE_REASON = "process changed, conclusion is stale"
STATUSES = ("pass", "gap", "violated", "unknown")
TARGETS = ("simulation_only", "shuttle_tapeout")
_RULES = None


def _registered_stage_ids():
    """注册表里实际存在的环节 id；注册表读不了 = None（不过滤）。"""
    try:
        import flow_stages
        return {s["id"] for s in flow_stages.load_doc()["stages"]}
    except Exception:
        return None


def load_rules():
    """基础规则表 + 可缺省的专业规则表（process_rules_pro.json）。process_dependent_stages 按注册表现有环节过滤（导出的社区版注册表只有部分环节）。"""
    global _RULES
    if _RULES is None:
        with open(RULES_PATH, encoding="utf-8") as f:
            rules = json.load(f)
        assert rules.get("schema") == 1
        if os.path.isfile(RULES_PRO_PATH):
            with open(RULES_PRO_PATH, encoding="utf-8") as f:
                pro = json.load(f)
            rules["rules"] = list(rules["rules"]) + list(pro.get("rules") or [])
            rules["process_dependent_stages"] = list(rules["process_dependent_stages"]) + list(pro.get("process_dependent_stages") or [])
        ids = _registered_stage_ids()
        if ids is not None:
            rules["process_dependent_stages"] = [s for s in rules["process_dependent_stages"] if s in ids]
        _RULES = rules
    return _RULES


def dependent(stage):
    return stage in load_rules()["process_dependent_stages"]


# ---------------------------------------------------------------- 判据

def _chk(rule, status, formula, values, message, alternative=None):
    c = {"id": "process:" + rule, "kind": "process", "status": status, "formula": formula, "values": values, "message": message}
    if alternative and status in ("gap", "violated"):
        c["alternative"] = alternative
    return c


def _limit(cap, key, variant, kinds):
    """(值, 条目, 缺什么)：同变体的 limit 优先，其次不分变体的；kind 不在 kinds 里（assumed 等）不当事实。"""
    ents = [e for e in cap.get("limits") or [] if e.get("key") == key]
    ent = next((e for e in ents if e.get("variant") == variant), None) or next((e for e in ents if e.get("variant") is None), None)
    if ent is None:
        return None, None, "capability table: %s has no %s limit for %s" % (cap["id"], "variant " + variant if variant else "default variant", key)
    if ent.get("kind") not in kinds:
        return None, ent, "capability table: the %s limit of %s is marked %s (only %s is accepted)" % (cap["id"], key, ent.get("kind"), "/".join(kinds))
    return ent["value"], ent, None


def evaluate(pdk, variant, needs=None, fabrication_target=None, capabilities=None):
    """所选工艺 vs 需求 -> checks 列表。capabilities = 能力表条目列表（缺省 chips.load_capabilities()）。
    needs = {"devices": [器件名…], <限值类规则的 need 键>: 所需数值}，都可省（省 = 该判据不适用，不出条目）。"""
    rules = {r["id"]: r for r in load_rules()["rules"]}
    caps = capabilities if capabilities is not None else chips.load_capabilities()
    cap = next((c for c in caps if c.get("id") == pdk), None)
    needs = needs or {}
    out = []
    if cap is None:
        return [_chk("pdk", "unknown", "PDK in capability table", {"pdk": pdk}, "PDK %s is not in the capability table; without its devices / limits / fabricable, none of the process criteria can be evaluated" % pdk)]
    r = rules.get("device_available")
    for dev in (needs.get("devices") or []) if r else []:
        have = (cap.get("devices") or {}).get(dev)
        v = {"pdk": pdk, "device": dev, "capability": "devices." + dev, "value": have}
        f = "required device in capability table %s" % r["capability"]
        if have is None:
            out.append(_chk(r["id"], "unknown", f, v, "capability table: %s has no devices.%s, so it cannot be determined whether this process has %s" % (pdk, dev, dev)))
        elif have:
            out.append(_chk(r["id"], "pass", f, v, "%s has %s" % (pdk, dev)))
        else:
            out.append(_chk(r["id"], r["on_false"], f, v, "%s has no %s" % (pdk, dev), r["alternative"]))
    for r in rules.values():   # 限值类规则（kind = limit）：专业规则表提供，可缺省
        key = str(r.get("need", "")).split(".", 1)[-1]
        if r.get("kind") != "limit" or needs.get(key) is None:
            continue
        need = needs[key]
        lim, ent, missing = _limit(cap, r["limit_key"], variant, r["limit_kinds"])
        v = {"pdk": pdk, "variant": variant, "need_v": need, "limit_key": r["limit_key"], "limit_v": lim,
             "limit_kind": ent.get("kind") if ent else None, "limit_source": ent.get("source") if ent else None}
        f = "required drive swing <= capability table %s (only %s)" % (r["limit_key"], "/".join(r["limit_kinds"]))
        if missing:
            out.append(_chk(r["id"], "unknown", f, v, missing))
        elif need <= lim + 1e-12:
            out.append(_chk(r["id"], "pass", f, v, "required swing %g V <= %s limit of %g V (%s)" % (need, pdk, lim, ent["kind"])))
        else:
            out.append(_chk(r["id"], r["on_exceed"], f, v, "required swing %g V exceeds the %s%s limit of %g V (%s)" % (
                need, pdk, ":" + variant if variant else "", lim, ent["kind"]), r["alternative"]))
    r = rules.get("chip_frame")   # 读 PDK 版图配置的 chip_frame.required：流片目标 + 该 PDK 要求芯片框 + 需求说明版图里没有框 -> gap
    if r and fabrication_target == r["when_target"] and needs.get("chip_frame_present") is False:
        try:
            req = PLP.chip_frame(pdk)["required"]
        except PLP.ProfileError as e:
            out.append(_chk(r["id"], "unknown", "when fabrication_target = %s and the layout has no chip frame, the PDK layout profile chip_frame.required decides" % r["when_target"], {"pdk": pdk}, str(e)))
        else:
            v = {"pdk": pdk, "fabrication_target": fabrication_target, "chip_frame_required": req, "chip_frame_present": False}
            f = "when fabrication_target = %s and the layout has no chip frame, PDK layout profile chip_frame.required must be false" % r["when_target"]
            if req:
                out.append(_chk(r["id"], r["on_missing"], f, v, "%s requires a chip frame (layout profile chip_frame.required), but the layout has none" % pdk, r["alternative"]))
            else:
                out.append(_chk(r["id"], "pass", f, v, "%s does not require a chip frame" % pdk))
    r = rules.get("fabricable")
    if r and fabrication_target is not None:
        v = {"pdk": pdk, "fabrication_target": fabrication_target, "fabricable": cap.get("fabricable")}
        f = "when fabrication_target = %s, capability table %s must be true" % (r["when_target"], r["capability"])
        if fabrication_target not in TARGETS:
            out.append(_chk(r["id"], "unknown", f, v, "fabrication_target %r is not recognized (accepted: %s)" % (fabrication_target, ", ".join(TARGETS))))
        elif fabrication_target != r["when_target"]:
            out.append(_chk(r["id"], "pass", f, v, "simulation only, fabricability not required"))
        elif cap.get("fabricable") is None:
            out.append(_chk(r["id"], "unknown", f, v, "capability table: %s has no fabricable, so it cannot be determined whether it can be fabricated" % pdk))
        elif cap["fabricable"]:
            out.append(_chk(r["id"], "pass", f, v, "%s is fabricable" % pdk))
        else:
            out.append(_chk(r["id"], r["on_false"], f, v, "fabrication required (%s), but %s is a theoretical-model PDK and cannot be fabricated" % (fabrication_target, pdk), r["alternative"]))
    return out


# ---------------------------------------------------------------- 摘要与过期

def _tree_digest(entry, caps):
    cap = next((c for c in caps or [] if c.get("id") == entry.get("pdk")), None)
    return (cap or {}).get("tree_digest") or entry.get("pdk_digest")


def chip_digest(entry, caps=None):
    """一颗芯片的工艺摘要：process 块摘要（旧版配置没有块，用 PDK 名）+ 已装 PDK 的 tree_digest。"""
    doc = {"process": entry["digest"] if entry.get("digest") else {"legacy_pdk": entry.get("pdk")},
           "tree_digest": _tree_digest(entry, caps)}
    hy = chips.hybrid_fields(entry)   # 手改 chips.json 加 / 去混合而没更新 digest 也要判过期；非混合不加键，已有环节的摘要不变
    if entry.get("profile_digest"):   # 版图配置变了依赖它的环节判过期；快照没有该键（旧版配置、无 profile 的 PDK）不加，已有环节的摘要不变
        doc["profile_digest"] = entry["profile_digest"]
    if hy:
        doc["hybrid"] = {k: hy[k] for k in ("theory_devices", "device_sources")}
    return hashlib.sha256(chips.canonical_json(doc).encode("utf-8")).hexdigest()


def stage_digest(snapshot, chip=None, caps=None):
    """环节的 process_digest：只含它用到的芯片（chip 给了且在快照里）否则全部芯片；快照没有芯片返回 None。"""
    cs = (snapshot or {}).get("chips") or {}
    names = [chip] if chip in cs else sorted(cs)
    if not names:
        return None
    if len(names) == 1:
        return chip_digest(cs[names[0]], caps)
    return hashlib.sha256(chips.canonical_json({n: chip_digest(cs[n], caps) for n in names}).encode("utf-8")).hexdigest()


def stage_basis(snapshot, chip=None):
    """环节开始时各芯片的工艺（stage.json 的 process_basis，与 process_digest 取同一批芯片）：{芯片: {pdk, variant, digest, pdk_digest}}。
    只给界面做“为什么过期”的比对（换了哪个 PDK / 变体）；过期的权威判定仍是 process_digest。快照没有芯片返回 None。"""
    cs = (snapshot or {}).get("chips") or {}
    names = [chip] if chip in cs else sorted(cs)
    if not names:
        return None
    return {n: {"pdk": cs[n].get("pdk"), "variant": cs[n].get("variant"), "digest": cs[n].get("digest"), "pdk_digest": cs[n].get("pdk_digest")} for n in names}


def current_snapshot(workspace, caps=None):
    """工作区当前 chips.json -> 快照 dict（不写盘）；没有 chips.json / 有解析错误 = None。"""
    try:
        with open(os.path.join(workspace, chips.CHIPS_FILE), encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return None
    r = chips.parse_chips(text, caps)
    snap = chips.build_snapshot(r["config"], r["errors"], r["warnings"], caps)
    return None if snap["errors"] else snap


def stale_stages(run_dir, workspace, caps=None):
    """{环节: {reason, own, upstream, recorded, current}}。own = 自己记的摘要与当前不同；upstream = 依赖的过期环节（传递）。"""
    if caps is None and workspace:   # 环节记摘要时用的是已装 PDK 的能力表（旧版配置的 pdk_digest 取自它）；比较时不传就会处处判成过期
        try:
            caps = chips.load_capabilities()
        except Exception:  # noqa: BLE001
            caps = None
    snap = current_snapshot(workspace, caps) if workspace else None
    if snap is None:
        return {}
    info = {}
    for n in sorted(os.listdir(run_dir)):
        try:
            with open(os.path.join(run_dir, n, "stage.json"), encoding="utf-8") as f:
                info[n] = json.load(f)
        except (OSError, ValueError):
            pass
    out = {}
    for n, d in info.items():
        rec = d.get("process_digest")
        if rec is None:
            continue
        cur = stage_digest(snap, (d.get("params") or {}).get("chip"), caps)
        if cur is not None and cur != rec:
            out[n] = {"reason": STALE_REASON, "own": True, "upstream": [], "recorded": rec, "current": cur}
    changed = True
    while changed:
        changed = False
        for n, d in info.items():
            ups = sorted({c["stage"] for c in d.get("inputs_consumed") or [] if c.get("stage") in out and c["stage"] != n})
            if ups and (n not in out or sorted(out[n]["upstream"]) != ups):
                if n not in out:
                    out[n] = {"reason": STALE_REASON, "own": False, "upstream": ups, "recorded": d.get("process_digest"), "current": None}
                    changed = True
                elif out[n]["upstream"] != ups:
                    out[n]["upstream"] = ups
                    changed = True
    return out


def pdk_refusal(supported, snapshot, chip=None):
    """环节只接受 `supported` 里的 PDK（flow-stages.json 的 `pdk`）。返回 (拒绝原因 | None, 取用的芯片名 | None)。
    快照（运行目录 process.json）没有 = 没有 chips.json，不知道芯片工艺，不拦（与此前行为一致，由调用方显式给的输入负责）；
    快照有解析错误 = 拒绝（带着错误的配置不能确认芯片用的工艺）；chip 给了：它必须在配置里且 PDK 在 supported 里；
    没给：恰好一颗符合的芯片就取它，没有符合的拒绝并列出现有芯片的 PDK，多颗符合要求指定 chip。"""
    if snapshot is None:
        return None, None
    names = ", ".join(supported)
    if snapshot.get("errors"):
        return "chips.json has errors, so the process used by the chip cannot be confirmed: %s" % "; ".join(str(e) for e in snapshot["errors"][:3]), None
    cs = snapshot.get("chips") or {}
    if chip:
        if chip not in cs:
            return "chips.json has no chip %s (has: %s)" % (chip, ", ".join(sorted(cs)) or "none"), None
        pdk = cs[chip]["pdk"]
        if pdk not in supported:
            return "chip %s uses process %s; this stage only accepts %s layouts and will not silently run through other processes" % (chip, pdk, names), None
        return None, chip
    ok = sorted(n for n, c in cs.items() if c["pdk"] in supported)
    if not cs:
        return None, None
    if not ok:
        return "no chip with process %s (existing: %s); this stage only accepts %s layouts and will not silently run through other processes" % (
            names, ", ".join("%s=%s" % (n, c["pdk"]) for n, c in sorted(cs.items())), names), None
    if len(ok) > 1:
        return "several chips use process %s (%s); specify one with chip" % (names, ", ".join(ok)), None
    return None, ok[0]


def main(argv):
    ws = None
    args = list(argv[1:])
    if "--workspace" in args:
        i = args.index("--workspace")
        ws = args[i + 1]
        del args[i:i + 2]
    if len(args) != 2 or args[0] != "stale":
        print(__doc__.split("\n\n")[-1], file=sys.stderr)
        return 2
    if ws is None:
        sys.path.insert(0, HERE)
        import roots
        ws = roots.workspace()
    res = stale_stages(args[1], ws)
    print(json.dumps(res, ensure_ascii=False, indent=1, sort_keys=True))
    return 1 if res else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
