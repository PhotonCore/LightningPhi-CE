#!/usr/bin/env python3
"""公开仓自检门禁：扫一棵目录，命中即失败。只输出“文件<TAB>规则名”，不回显命中内容。

覆盖：密钥与凭据形态、内部命令名、禁止的文件类型（版图 / 模型 / 压缩包等）、二进制、超大文件、符号链接。
（发布前的内部词表检查在私有侧做，不随本仓公开。）
用法：python3 ci/public_gate.py [目录，默认当前目录]
退出码：0 无命中；1 有命中；2 没跑成。
"""
import fnmatch
import json
import os
import re
import sys

SKIP_DIRS = {".git", "node_modules", ".venv", "lib", "dist", "__pycache__"}
FORBIDDEN_EXT = {".gds", ".oas", ".pdf", ".spice", ".sp", ".onnx", ".gz", ".zip", ".tar", ".npz"}
MAX_BYTES = 1048576
# 唯一允许的二进制：PNG（文件头校验通过），且只在两处：文档插图 docs/img/、界面端到端套件的截图基线 ide/e2e/ce/screenshots/（Playwright 生成，几 KB）
BINARY_ALLOWED = ("docs/img/*.png", "ide/e2e/ce/screenshots/*.png")
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
# 规则里的“-----BEGIN”等字样拆开写，免得本文件自己命中自己
_B = "-" * 5 + "BEGIN"
RULES = {
    "secret-private-key": r"%s [A-Z ]*PRIVATE KEY(?: BLOCK)?%s" % (_B, "-" * 5),
    "secret-aws": r"(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])",
    "secret-github": r"(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})",
    "secret-api-sk": r"(?<![A-Za-z0-9_+/-])sk-[A-Za-z0-9_-]{20,}",
    "secret-google": r"(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}",
    "secret-slack": r"(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}",
    "secret-jwt": r"eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
    "secret-url-credential": r"\b[a-z][a-z0-9+.-]*://[^\s/:@'\"{}$<>]+:[^\s/@'\"{}$<>]{6,}@",
}
FLAGS = {"secret-assignment": re.I}
RULES["secret-assignment"] = r"(?:api[_-]?key|secret|token|passwd|password)[\"']?\s*[:=]\s*[\"'][A-Za-z0-9_+/=.-]{16,}[\"']"
# 内部命令 / 容器名不得出现在公开树里（写法拆开，免得本文件自己命中自己）
RULES["internal-command"] = r"accel-[a-z]+-submit|dse2[-]dev"
COMPILED = {k: re.compile(v, FLAGS.get(k, 0)) for k, v in RULES.items()}


def scan(tree):
    hits = set()
    count = 0

    def fail(err):
        raise err

    for root, dirs, files in os.walk(tree, onerror=fail):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files + [d for d in dirs if os.path.islink(os.path.join(root, d))]:
            path = os.path.join(root, name)
            rel = os.path.relpath(path, tree).replace(os.sep, "/")
            count += 1
            if os.path.islink(path):
                hits.add((rel, "symlink"))
                continue
            with open(path, "rb") as f:
                data = f.read()
            if os.path.splitext(name)[1].lower() in FORBIDDEN_EXT:
                hits.add((rel, "forbidden-file-type"))
            if b"\0" in data and not (data.startswith(PNG_MAGIC) and any(fnmatch.fnmatchcase(rel, q) for q in BINARY_ALLOWED)):
                hits.add((rel, "binary-file"))
            if len(data) > MAX_BYTES:
                hits.add((rel, "large-file"))
            text = data.decode("utf-8", "replace")
            for rule, rx in COMPILED.items():
                if rx.search(text):
                    hits.add((rel, rule))
    if not count:
        raise ValueError("目录是空的：%s" % tree)
    return sorted(hits)


def main(argv=None):
    tree = (argv if argv is not None else sys.argv[1:]) or ["."]
    try:
        hits = scan(tree[0])
    except (OSError, ValueError) as e:
        print("门禁未能执行：%s" % e, file=sys.stderr)
        return 2
    for rel, rule in hits:
        print("%s\t%s" % (rel, rule))
    print("命中 %d 条，涉及 %d 个文件" % (len(hits), len({h[0] for h in hits})), file=sys.stderr)
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main())
