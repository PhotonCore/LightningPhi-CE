#!/usr/bin/env python3
"""用户可见文字里不出现 Slurm（ 余项）：对外统一说 remote cluster / 远程集群。

只查用户会看到的输出：环节注册表 envs 与各环节的 label / description、flow.py 的 --help 环节说明、
服务端 / 客户端脚本里的 echo / die / log / print / argparse help 字符串。
内部标识符（环境变量 ACCEL_SLURM_*、字段 slurm_job、env 值 "slurm"、路径 scripts/*/slurm/、注释）不在范围内（归）。
只要标准库，秒级。
"""
import glob
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
bad = 0


def check(cond, name, why=""):
    global bad
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  -> " + str(why)[:300]))
    if not cond:
        bad += 1


def visible(line):
    """去掉标识符 / 路径形态的 slurm，剩下的命中才算用户可见。"""
    s = re.sub(r"[A-Za-z_]*SLURM[A-Z_]*|slurm_[a-z_]+|[a-z_-]*slurm[a-z_-]*[./]|accel-slurm[-a-z.]*|slurm\.(id|log)|[\"']slurm[\"']|slurm-(cmds|partition)|kind=slurm_job", "", line)
    return re.search(r"slurm", s, re.I) is not None


reg = json.load(open(os.path.join(ROOT, "scripts/common/flow-stages.json"), encoding="utf8"))
texts = []
for k, e in reg["envs"].items():
    texts += [(f"envs.{k}.label", e.get("label", "")), (f"envs.{k}.description", e.get("description", ""))]
for st in reg["stages"]:
    texts += [(f"stage {st['id']}.label", st.get("label", "")), (f"stage {st['id']}.description", st.get("description", ""))]
check(not [n for n, t in texts if re.search("slurm", t, re.I)], "注册表 envs / 环节的 label、description 无 Slurm",
      [n for n, t in texts if re.search("slurm", t, re.I)])

fl = open(os.path.join(ROOT, "scripts/flow.py"), encoding="utf8").read()
doc = fl.split('"""')[1]
check("slurm" not in doc.lower(), "flow.py 的 --help 环节说明无 Slurm")

MSG = re.compile(r"\becho\b|\bdie\b|\bntfy\b|\blog\(|\bprint\(|_print\(|help=|description=|SystemExit|raise \w+\(|\.log\(")
hits = []
files = glob.glob(os.path.join(ROOT, "scripts/*/slurm/accel-*")) + glob.glob(os.path.join(ROOT, "scripts/common/slurm/*.py")) \
    + glob.glob(os.path.join(ROOT, "scripts/common/*.sh")) + glob.glob(os.path.join(ROOT, "scripts/*.sh")) \
    + glob.glob(os.path.join(ROOT, "scripts/common/xz_compare/*.py"))
for f in files:
    for i, l in enumerate(open(f, encoding="utf8", errors="replace"), 1):
        if l.lstrip().startswith("#") or not MSG.search(l):
            continue
        if visible(l):
            hits.append("%s:%d" % (os.path.relpath(f, ROOT), i))
check(not hits, "脚本里 echo / die / log / print / help 的字符串无 Slurm", hits[:8])
# 写进结果报告的说明文字（开源版导出树里没有这份结果时跳过该文件）
reports = glob.glob(os.path.join(ROOT, "scripts/common/photonics/*/compare.result.json"))
noisy = [os.path.relpath(f, ROOT) for f in reports if visible(open(f, encoding="utf8").read())]
check(not noisy, "结果报告里的说明文字无 Slurm", noisy)
eng = [n for n, t in texts if re.search("[\u4e00-\u9fff]", t) and n.startswith("envs.")]
check(not eng, "注册表 envs 的英文描述里没有混入中文", eng)
sys.exit(1 if bad else 0)
