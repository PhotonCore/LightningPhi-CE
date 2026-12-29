#!/usr/bin/env python3
"""
Make commit messages show up in the Source Control graph.

vscode.git 1.95.3 (the newest version on Open VSX) describes a history item with `message`; the SCM API of the
Theia version we ship reads the row text from `subject`, so every row showed only the author. This adds `subject`
(first line of the message) next to `message` in the extension bundle. Idempotent; run after
scripts/fetch-plugins.sh has unpacked vscode.git, fails if the bundle no longer looks as expected.

    scripts/patch-git-history-subject.py [path/to/vscode.git/dist/main.js]
"""
import re
import sys
from pathlib import Path

MAIN = Path(sys.argv[1]) if len(sys.argv) > 1 else \
    Path(__file__).resolve().parent.parent / 'plugins' / 'vscode.git' / 'dist' / 'main.js'
ITEM = re.compile(r'message:\(0,(\w+)\.emojify\)\((\w+)\.message\),(?=author:)')
MARK = '.message.split("\\n")[0]),'

text = MAIN.read_text(encoding='utf-8')
if MARK in text:
    print(f'skip {MAIN.name} (already patched)')
    sys.exit(0)
text, count = ITEM.subn(lambda m: f'{m[0]}subject:(0,{m[1]}.emojify)({m[2]}{MARK}', text)
if not count:
    raise SystemExit(f'history item not found in {MAIN}: vscode.git changed, check whether this patch is still needed')
MAIN.write_text(text, encoding='utf-8')
print(f'patched {MAIN.name}: {count} history item(s) got a subject')
