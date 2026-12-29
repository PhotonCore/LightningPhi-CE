#!/usr/bin/env python3
"""服务端脚本清单（server_scripts.json）的读取与校验。

    server_scripts.py list [--scope ce|product|dev|all] [--clients]  每行一个仓库根相对路径（accel-tools-deploy 用）
    server_scripts.py check                                         清单自洽：文件都在、bin/ 下文件名不重复、各范围不交叉

范围：ce = 通用子集（社区版只有它）；product = ce + 专业版的服务端件（`extends: ce`）；dev = 只有开发期用。

fingerprint(scope) 是 scope 内全部文件内容的哈希：epda-remote check 用它判断服务端脚本是否就是这份仓库版本。
"""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
PATH = os.path.join(HERE, "server_scripts.json")
SCOPES = ("ce", "product", "dev")


def load(path=PATH):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    sc = d.get("scopes")
    if d.get("schema") != 1 or not isinstance(sc, dict) or not (set(sc) in ({"ce"}, {"ce", "product", "dev"})):
        raise ValueError("server_scripts.json 结构不对（schema=1，scopes 只有 ce，或 ce / product / dev 三个都有）")
    return d


def default_scope(doc=None):
    """部署与预检缺省取的范围：有 product 就是 product（完整仓），否则 ce。"""
    return "product" if "product" in (doc or load())["scopes"] else "ce"


def _scope_list(d, s, key):
    """范围 s 的 key 列表；product 的 files / clients 在 ce 之上追加（extends）。"""
    own = d["scopes"][s].get(key, [])
    base = d["scopes"][s].get("extends")
    return (_scope_list(d, base, key) if base else []) + own


def channel(name, doc=None):
    """dev 范围里登记的仅远程通道 {reason, issue, client}（container-images.md §6.5）；未登记（含没有 dev 范围的社区版）抛 KeyError。"""
    return (doc or load())["scopes"].get("dev", {}).get("channels", {})[name]


def files(scope=None, clients=False, doc=None):
    """scope 内的服务端脚本（仓库根相对路径）；scope=all 含全部范围；clients=True 再加客户端入口。缺省取 default_scope()。"""
    d = doc or load()
    scope = scope or default_scope(d)
    out = []
    if scope == "all":      # 每个范围只取自己的文件（product 的 extends 不再重复带 ce）
        for s in (x for x in SCOPES if x in d["scopes"]):
            out += d["scopes"][s].get("files", []) + (d["scopes"][s].get("clients", []) if clients else [])
        return out
    out += _scope_list(d, scope, "files")
    if clients:
        out += _scope_list(d, scope, "clients")
    return out


def abs_files(scope=None, root=ROOT):
    return [os.path.join(root, f) for f in files(scope)]


def fingerprint(scope=None, root=ROOT):
    """{文件名: sha256}：部署后服务端 bin/<文件名> 的内容哈希应与它一致。"""
    out = {}
    for f in files(scope):
        with open(os.path.join(root, f), "rb") as fh:
            out[os.path.basename(f)] = hashlib.sha256(fh.read()).hexdigest()
    return out


def check(root=ROOT, doc=None):
    """返回问题列表（空 = 自洽）。"""
    d = doc or load()
    errs, seen = [], {}
    for s in (x for x in SCOPES if x in d["scopes"]):
        if d["scopes"][s].get("extends") not in (None, "ce") or (s == "ce" and "extends" in d["scopes"][s]):
            errs.append("%s.extends 只能是 ce（ce 自己不能有）" % s)
        for f in d["scopes"][s].get("files", []) + d["scopes"][s].get("clients", []):
            if not os.path.isfile(os.path.join(root, f)):
                errs.append("%s 清单里的 %s 不存在" % (s, f))
            if f in seen:
                errs.append("%s 在 %s 与 %s 里重复" % (f, seen[f], s))
            seen[f] = s
    dev = d["scopes"].get("dev", {})
    for name, c in dev.get("channels", {}).items():
        if not (isinstance(c, dict) and set(c) == {"reason", "issue", "client"}):
            errs.append("dev.channels.%s 须恰有 reason / issue / client" % name)
            continue
        if not (isinstance(c["reason"], str) and c["reason"].strip()):
            errs.append("dev.channels.%s reason 须是非空字符串" % name)
        if not (isinstance(c["issue"], int) and not isinstance(c["issue"], bool) and c["issue"] > 0):
            errs.append("dev.channels.%s issue 须是正整数（跟踪 issue 号）" % name)
        if c["client"] not in dev.get("clients", []):
            errs.append("dev.channels.%s 的 client %s 不在 dev.clients 里（仅远程通道必须是不进发布包的开发客户端）" % (name, c["client"]))
    names = {}
    for f in [x for s in d["scopes"] for x in d["scopes"][s].get("files", [])]:
        b = os.path.basename(f)
        if b in names:
            errs.append("部署后 bin/%s 会被 %s 和 %s 覆盖（文件名重复）" % (b, names[b], f))
        names[b] = f
    return errs


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list")
    p.add_argument("--scope", choices=SCOPES + ("all",), default=None, help="缺省：有 product 取 product，否则 ce")
    p.add_argument("--clients", action="store_true")
    p.add_argument("--abs", action="store_true", help="输出绝对路径")
    sub.add_parser("check")
    a = ap.parse_args(argv)
    if a.cmd == "list":
        for f in files(a.scope, a.clients):
            print(os.path.join(ROOT, f) if a.abs else f)
        return 0
    errs = check()
    for e in errs:
        print(e, file=sys.stderr)
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main())
