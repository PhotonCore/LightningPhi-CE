#!/usr/bin/env python3
"""基础 / 专业拆分（社区版导出前提）：chips_pro.py 与 process_rules_pro.json 是专业文件，删掉后基础功能仍可用。

1. 有专业文件（私有仓）：能力表含专业限值、对应判据规则在、依赖工艺的环节清单完整（专业文件里的具体数值由 ce_kb_split_pro.py 验，不导出）；
2. 无专业文件（复制 scripts/common 并删掉两份专业文件，子进程里跑）：能力表 devices / fabricable 在、limits 为空、
   device_available / fabricable 判据照常、专业判据不出条目、依赖工艺的环节清单为空、专业环节不在清单里；
3. 清单按注册表过滤：注册表里没有的环节不进 process_dependent_stages。
用法：`PYTHONNOUSERSITE=1 python3 test/common/ce_kb_split.py`（标准库，秒级）。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
COMMON = os.path.join(ROOT, "scripts", "common")
PRO_FILES = ("chips_pro.py", "process_rules_pro.json")
PRO_RULES_PATH = os.path.join(COMMON, "process_rules_pro.json")
bad = 0


def ok(cond, name, why=""):
    global bad
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)[:300]))
    if not cond:
        bad += 1


PROBE = r'''
import json, os, sys
sys.path.insert(0, os.getcwd())
import chips, process_check as PC
caps = chips.load_capabilities(registry={"ihp-sg13g2": {"path": None}})
cap = {c["id"]: c for c in caps}
out = {"ihp_limits": cap["ihp-sg13g2"]["limits"], "ihp_fab": cap["ihp-sg13g2"]["fabricable"], "gf_fab": cap["gdsfactory-generic"]["fabricable"],
       "ihp_devices": cap["ihp-sg13g2"]["devices"]}
PRO = json.loads(os.environ.get("CE_PRO_NAMES") or "{}")   # 专业规则的 need 键与环节名（无专业文件时为空）
needs = {"devices": ["pn_modulator", "hbt"]}
if PRO.get("need_key"):
    needs[PRO["need_key"]] = 3.92
r = PC.evaluate("ihp-sg13g2", "bicmos", needs, "shuttle_tapeout", caps)
out["checks"] = [(c["id"], c["status"]) for c in r]
out["rule_ids"] = [x["id"] for x in PC.load_rules()["rules"]]
out["dep"] = {s: PC.dependent(s) for s in list(PRO.get("stages") or []) + ["sim"]}
out["dep_all"] = list(PC.load_rules()["process_dependent_stages"])
print(json.dumps(out))
'''


def pro_names():
    """专业规则表里的 need 键、限值键、环节名；没有专业文件 = 空。"""
    if not os.path.isfile(PRO_RULES_PATH):
        return {}
    with open(PRO_RULES_PATH, encoding="utf-8") as f:
        pro = json.load(f)
    lim = next((r for r in pro.get("rules") or [] if r.get("kind") == "limit"), None)
    return {"need_key": lim["need"].split(".", 1)[-1] if lim else None, "rule_id": lim["id"] if lim else None,
            "limit_key": lim["limit_key"] if lim else None, "stages": list(pro.get("process_dependent_stages") or [])}


def probe(common_dir, names):
    env = dict(os.environ, PYTHONNOUSERSITE="1", CE_PRO_NAMES=json.dumps(names))
    env.pop("ACCEL_PDK_CAPABILITIES", None)
    p = subprocess.run([sys.executable, "-c", PROBE], cwd=common_dir, env=env, capture_output=True, text=True,
                       timeout=60)   # 探针在 common_dir 里跑，模块从那里 import
    if p.returncode != 0:
        return None, p.stderr
    return json.loads(p.stdout.strip().splitlines()[-1]), ""


def main():
    names = pro_names()
    if names:
        print("私有仓（专业文件在）")
        ok(all(os.path.isfile(os.path.join(COMMON, f)) for f in PRO_FILES), "专业文件存在")
        full, err = probe(COMMON, names)
        ok(full is not None, "探针可运行", err)
        if full is None:
            return 1
        ok(full["ihp_limits"] and full["ihp_limits"][0]["key"] == names["limit_key"], "实测限值在", full["ihp_limits"])
        ok(("process:" + names["rule_id"], "gap") in [tuple(c) for c in full["checks"]], "专业判据在（gap）", full["checks"])
        ok(all(full["dep"][s] for s in names["stages"]) and not full["dep"]["sim"], "依赖工艺的环节清单完整", full["dep"])
    else:
        print("SKIP 私有仓（专业文件在）的用例：没有专业文件（导出版）")

    print("删除专业文件后（社区版形态）")
    tmp = tempfile.mkdtemp(prefix="ce-kb-")
    try:
        dst = os.path.join(tmp, "common")
        shutil.copytree(COMMON, dst, ignore=shutil.ignore_patterns(*PRO_FILES, "__pycache__", "ext_store", "xz_*", "train_client", "release_*"))
        ok(not any(os.path.exists(os.path.join(dst, f)) for f in PRO_FILES), "专业文件已删")
        base, err = probe(dst, names)
        ok(base is not None, "探针可运行", err)
        if base is None:
            return 1
        ok(base["ihp_limits"] == [], "没有实测限值", base["ihp_limits"])
        ok(base["ihp_fab"] is True and base["gf_fab"] is False and base["ihp_devices"].get("hbt") is True, "器件有无 / 可流片仍在")
        got = [tuple(c) for c in base["checks"]]
        ok(("process:device_available", "gap") in got and ("process:device_available", "pass") in got and ("process:fabricable", "pass") in got,
           "device_available / fabricable 判据照常", got)
        if names:
            ok(not any(c[0] == "process:" + names["rule_id"] for c in got), "专业判据不出条目", got)
        ok(base["rule_ids"] == ["device_available", "chip_frame", "fabricable"], "规则表只有基础三条（含 chip_frame）", base["rule_ids"])
        ok(base["dep_all"] == [] and not any(base["dep"].values()), "依赖工艺的环节清单为空（专业环节不在其中）", base["dep"])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print("FAIL %d" % bad if bad else "ALL OK")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
