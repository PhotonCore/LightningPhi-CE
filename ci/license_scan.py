#!/usr/bin/env python3
"""许可证清单扫描：列出已装 Python 包与 npm 锁文件里每个包的许可证，按 ci/license-policy.json 判定。

用法：python3 ci/license_scan.py [--python] [--npm ide/package-lock.json] [--out 清单.json]
  --python 扫当前解释器环境（用 CI 装好的 venv 的 python 跑）；--npm 读 package-lock.json 里的 license 字段（不联网）。
判定：许可证在 allowed 里 → 通过；包在 reviewed 里（逐个写明理由与许可证）→ 通过但清单里标出；
其余（含许可证缺失 / 无法识别）→ 失败。退出码：0 通过；1 有未审条目；2 扫描没跑成。
清单只含包名、版本、许可证，不含路径与主机信息。
"""
import argparse
import importlib.metadata as md
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

# 分类器 → 许可证名（包没有 License-Expression / License 字段时用）
CLASSIFIER = re.compile(r"^License :: (?:OSI Approved :: )?(.+)$")
NORMALIZE = {
    "apache software license": "Apache-2.0", "apache 2.0": "Apache-2.0", "apache-2.0": "Apache-2.0", "apache license 2.0": "Apache-2.0",
    "apache license, version 2.0": "Apache-2.0",
    "mit license": "MIT", "mit": "MIT", "bsd license": "BSD", "bsd": "BSD", "isc license (iscl)": "ISC", "isc": "ISC",
    "bsd-3-clause": "BSD-3-Clause", "bsd-2-clause": "BSD-2-Clause", "3-clause bsd license": "BSD-3-Clause",
    "python software foundation license": "PSF-2.0", "psf-2.0": "PSF-2.0",
    "gnu general public license v3 (gplv3)": "GPL-3.0", "gnu general public license v3 or later (gplv3+)": "GPL-3.0-or-later",
    "gnu general public license v2 (gplv2)": "GPL-2.0", "gnu lesser general public license v3 (lgplv3)": "LGPL-3.0",
    "mozilla public license 2.0 (mpl 2.0)": "MPL-2.0", "mpl-2.0": "MPL-2.0", "the unlicense (unlicense)": "Unlicense",
}


def canon(name):
    n = " ".join(str(name).split())
    return NORMALIZE.get(n.lower(), n)


def python_license(dist):
    meta = dist.metadata
    expr = (meta.get("License-Expression") or "").strip()
    if expr:
        return canon(expr)
    lic = (meta.get("License") or "").strip()
    if lic and "\n" not in lic and len(lic) <= 80 and lic.upper() != "UNKNOWN":
        return canon(lic)
    cls = [canon(m.group(1)) for c in meta.get_all("Classifier") or [] if (m := CLASSIFIER.match(c))]
    return " OR ".join(sorted(set(cls))) if cls else None


def scan_python():
    out = {}
    for d in md.distributions():
        name = (d.metadata.get("Name") or "").lower().replace("_", "-")
        if name and name not in ("pip", "setuptools", "wheel"):
            out[name] = {"ecosystem": "python", "name": name, "version": d.version, "license": python_license(d)}
    return out


def scan_npm(lock_path):
    with open(lock_path, encoding="utf-8") as f:
        pk = json.load(f).get("packages")
    if not pk:
        raise ValueError("%s 不是 lockfileVersion ≥ 2 的 package-lock.json（没有 packages 段）" % lock_path)
    out = {}
    for path, v in pk.items():
        if not path or v.get("link"):  # 空路径是根包；link 是工作区软链，指向的包已单独列出
            continue
        name = v.get("name") or path.split("node_modules/")[-1]
        lic = v.get("license")
        if isinstance(lic, dict):
            lic = lic.get("type")
        if isinstance(lic, list):
            lic = " OR ".join(str(x.get("type") if isinstance(x, dict) else x) for x in lic)
        out["npm:%s@%s" % (name, v.get("version"))] = {"ecosystem": "npm", "name": name, "version": v.get("version"),
                                                      "license": canon(lic) if lic else None, "dev": bool(v.get("dev"))}
    return out


def judge(entries, policy):
    allowed = set(policy["allowed"])
    reviewed = policy["reviewed"]
    bad, flagged = [], []
    for key, e in sorted(entries.items()):
        parts = [p for p in re.split(r"\s+(?:OR|AND)\s+|[()]", e["license"] or "") if p.strip()]
        ok = bool(parts) and all(p.strip() in allowed for p in parts) if " AND " in (e["license"] or "") else \
            bool(parts) and any(p.strip() in allowed for p in parts)
        rv = reviewed.get(e["name"])
        if ok:
            e["verdict"] = "allowed"
        elif rv and (rv["license"] == e["license"]):
            e["verdict"], e["review"] = "reviewed", rv["reason"]
            flagged.append(e)
        else:
            e["verdict"] = "unreviewed"
            bad.append(e)
    return bad, flagged


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--python", action="store_true")
    ap.add_argument("--npm", action="append", default=[], metavar="package-lock.json")
    ap.add_argument("--policy", default=os.path.join(HERE, "license-policy.json"))
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    if not a.python and not a.npm:
        ap.error("至少给 --python 或 --npm")
    try:
        with open(a.policy, encoding="utf-8") as f:
            policy = json.load(f)
        entries = scan_python() if a.python else {}
        for lock in a.npm:
            entries.update(scan_npm(lock))
        if not entries:
            raise ValueError("没有扫到任何包")
    except (OSError, ValueError, KeyError) as e:
        print("许可证扫描未能执行：%s" % e, file=sys.stderr)
        return 2
    bad, flagged = judge(entries, policy)
    rows = sorted(entries.values(), key=lambda e: (e["ecosystem"], e["name"], e["version"] or ""))
    if a.out:
        with open(a.out, "w", encoding="utf-8", newline="\n") as f:
            json.dump({"packages": rows}, f, indent=1, ensure_ascii=False)
            f.write("\n")
    for e in flagged:
        print("需留意\t%s %s\t%s\t%s" % (e["name"], e["version"], e["license"], e["review"]))
    for e in bad:
        print("未审\t%s %s\t%s" % (e["name"], e["version"], e["license"] or "（缺失）"))
    print("共 %d 个包；通过 %d，已审并标出 %d，未审 %d" % (len(rows), len(rows) - len(bad) - len(flagged), len(flagged), len(bad)), file=sys.stderr)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
