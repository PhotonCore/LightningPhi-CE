#!/usr/bin/env python3
"""上游开源 PDK（sky130A / gf180mcuD / ihp-sg13g2 / ics55）的公开登记：拉取 + 校验 + 登记。

不随仓分发任何 PDK 数据本体：数据从上游取（fetch，需联网），按 tree_digest 校验（verify）。
纯标准库；除登记表与目录摘要外不含其它逻辑。

  python3 scripts/common/pdk_open.py list   [--root R] [--json]
  python3 scripts/common/pdk_open.py fetch  ID [ID ...] --root R [--force]
  python3 scripts/common/pdk_open.py verify [ID ...] --root R [--json]

--root 缺省读环境变量 PDK_ROOT；PDK 落在 <root>/<id>。
退出码：0 成功；1 校验不一致；2 用法错 / 目标目录或文件缺失；3 取数据失败（缺网络、缺外部工具、上游报错）。
任何失败都明确报错，不输出"假通过"的结果。
ciel 先在当前 Python 解释器所在目录（venv 的 bin）里找，再按 PATH 找，所以不必先激活 venv。
ics55 的 fetch = 上游仓库固定提交的稀疏检出（techLEF / 层映射 / 标准单元 LEF 等描述文件）+ 同一发布 tag 下标准单元的 liberty / GDS 发布包；
每个发布包按登记的 SHA-256 逐个核对后才解开（上游 v1 发布没有校验清单，登记值是登记时对发布资产自算的，见 license_note）。
ihp-sg13g2 的 fetch 另把上游仓库根目录的 versions.txt 放到 <root>/versions.txt（IHP 的 KLayout DRC / LVS 脚本从那里读最低 KLayout 版本）；
它在 <root>/<id> 之外，不进 tree_digest，登记的摘要不变；verify 在它缺失时给出警告（不改变退出码）。

tree_digest：目录内文件与软链接的（相对路径, 大小或链接目标）按路径排序后的 sha256（不跟随软链接）。
每个 PDK 登记的摘要不止一个，verify 命中任意一个即通过，并说明命中的是哪一个：
  - fetch   本模块 fetch 的产物（上游预编译发布 / 上游固定提交的目录），内容与架构无关，可复现；
  - build   另一种构建方式的产物（来源不同，文件集合不同，摘要也不同），只在 x86_64 构建；
            ihp-sg13g2 的 build 摘要含本地编译的 .osdi / .so，换架构必然不同。
"""
import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
DIGEST_RE = re.compile(r"^[0-9a-f]{64}$")

OK, MISMATCH, USAGE, FETCH_FAILED = 0, 1, 2, 3

OPEN_PDKS_URL = "https://github.com/RTimothyEdwards/open_pdks"
OPEN_PDKS_COMMIT = "1689ac3f2dc763876eaf967227c7dfe831b031ae"
CIEL_VERSION = "3.3.0"
IHP_URL = "https://github.com/IHP-GmbH/IHP-Open-PDK"
IHP_COMMIT = "c271a7e97a7bab201c1d0a399215969d2ee19573"

ICS55_URL = "https://github.com/openecos-projects/icsprout55-pdk"
ICS55_COMMIT = "e0b1122fb928ca465e3abcb592a79eb4db69af63"
ICS55_TAG = "v1.10.103"
_ICS55_STD = "IP/STD_cell/ics55_LLSC_H7C_V1p10C100/ics55_LLSC_H7C"
# 7-track 标准单元三档 Vt（R / L / H）的 liberty 与 GDS 发布包；解开到 <id>/<dest>/（包内顶层目录是 liberty/ 或 gds/）
ICS55_SHA = {
    ('R', 'liberty'): "6c6b9c2102a7efd885558dd60892fdb6d2f9dad81a63ec872c06e398ab262fbf",
    ('R', 'gds'): "525a7a486e15e36888e4ce08887c946cd16c60dc2c90819fb493d865ed38cc2b",
    ('L', 'liberty'): "5b064b347aabe1cf1da1406ad6be59fd505bcc83601d6b40cb13196fb87a6e79",
    ('L', 'gds'): "9a643ae864d178f45fec4aa59dc98f0420894760d8a431ce0fd640b97e1c2f68",
    ('H', 'liberty'): "9c06a04e52af68163ec027b6f0054e3c896b0f18a9cac699aad1813b7b65e481",
    ('H', 'gds'): "6268684fdd0784087adc1a972125f9001bc9761c3142ab954d2a9eade53d5490",
}
ICS55_ASSETS = [
    {"name": "ics55_LLSC_H7C%s_%s.tar.bz2" % (v, kind), "dest": _ICS55_STD + v, "sha256": ICS55_SHA[(v, kind)]}
    for v in "RLH" for kind in ("liberty", "gds")
]

# 公开登记。version = 上游固定提交；fetch.method：ciel = 上游预编译发布（pip 包 ciel 取），git = 固定提交的稀疏检出。
REGISTRY = [
    {
        "id": "sky130A", "title": "SkyWater sky130A (130 nm)",
        "upstream": "open_pdks", "upstream_url": OPEN_PDKS_URL, "version": OPEN_PDKS_COMMIT,
        "license": "Apache-2.0",
        "license_note": "The PDK as a whole is Apache-2.0; a few bundled third-party files carry their own licenses (e.g. libs.tech/xschem is ECL-2.0); the file headers in the tree are authoritative",
        "fetch": {"method": "ciel", "family": "sky130", "ciel_version": CIEL_VERSION},
        "tree_digests": [
            {"kind": "fetch", "arch": "any", "digest": "40d311952335473b2bd5c8359ed2df7ee1f59fb4a22e08d84e8a65bba0139ce4"},
            {"kind": "build", "arch": "x86_64", "digest": "cea2dfafdcdbf643b74e25bb7c6bb3fcbac8236a77356eca68d931ac4b324b49"},
        ],
    },
    {
        "id": "gf180mcuD", "title": "GlobalFoundries gf180mcuD (180 nm)",
        "upstream": "open_pdks", "upstream_url": OPEN_PDKS_URL, "version": OPEN_PDKS_COMMIT,
        "license": "Apache-2.0",
        "license_note": "The PDK as a whole is Apache-2.0; a few bundled third-party files carry their own licenses; the file headers in the tree are authoritative",
        "fetch": {"method": "ciel", "family": "gf180mcu", "ciel_version": CIEL_VERSION},
        "tree_digests": [
            {"kind": "fetch", "arch": "any", "digest": "d9def1a444c9ff3bf4186e25167b812b9a86048af586e236694a37e527919ceb"},
            {"kind": "build", "arch": "x86_64", "digest": "31ab79df82304a0a3c44c9f149df255e4385bd51fc458c80586d62e1ef3b7f60"},
        ],
    },
    {
        "id": "ihp-sg13g2", "title": "IHP SG13G2 (130 nm SiGe BiCMOS)",
        "upstream": "IHP-Open-PDK", "upstream_url": IHP_URL, "version": IHP_COMMIT,
        "license": "Apache-2.0",
        "license_note": "The PDK as a whole is Apache-2.0; libs.tech/verilog-a/r3_cmc is ECL-2.0, and some documents and Verilog-A model file headers are AGPL-3.0-or-later or multi-licensed; the file headers in the tree are authoritative",
        "fetch": {"method": "git", "subdir": "ihp-sg13g2", "root_files": ["versions.txt"]},
        "build_note": "fetch only takes the upstream source files; the .osdi / Xyce plugins used for simulation have to be compiled locally (OpenVAF etc.), after which the directory no longer matches the fetch digest",
        "tree_digests": [
            {"kind": "fetch", "arch": "any", "digest": "f73e162fbdebd74ff8fb62bf9fc541d1e0eb728c33bcb61a1d142ed8061a715b"},
            {"kind": "build", "arch": "x86_64", "digest": "84dc8dc911932b232268b93ae7c057abd0b7fe99e9e610d9b6ec5f61a2b364ec"},
        ],
    },
    {
        "id": "ics55", "title": "ICsprout55 (55 nm CMOS, H7C 7-track standard cells, v1)",
        "upstream": "icsprout55-pdk", "upstream_url": ICS55_URL, "version": ICS55_COMMIT,
        "license": "Apache-2.0",
        "license_note": "The repository is Apache-2.0. The upstream README adds a usage statement: the PDK is a preview, not for commercial mass-production tapeouts; small-batch test tapeouts for education and research only. The release archives of the pinned tag publish no checksum list: the registered SHA-256 values were computed over the downloaded release assets when this entry was registered and equal the digests GitHub shows for them (not given by the upstream authors)",
        "notice": "For education, research and test tapeouts only; see upstream notice.",
        "fetch": {"method": "git_release", "sparse": ["prtech", "techfile", "IP/STD_cell"], "release_tag": ICS55_TAG, "assets": ICS55_ASSETS},
        "tree_digests": [
            {"kind": "fetch", "arch": "any", "digest": "901d6d30d8ab929da3c1180b8dbfac753bc348e6fb837a31a756f19146d08b77"},
        ],
    },
]


class PdkOpenError(Exception):
    def __init__(self, msg, code=USAGE):
        super().__init__(msg)
        self.code = code


# ---------------------------------------------------------------- 登记

def entries():
    """登记条目（深拷贝）。"""
    return json.loads(json.dumps(REGISTRY))


def get_entry(pid):
    for e in REGISTRY:
        if e["id"] == pid:
            return json.loads(json.dumps(e))
    raise PdkOpenError("Unregistered PDK: %s (available: %s)" % (pid, ", ".join(e["id"] for e in REGISTRY)))


def validate_registry(reg=None):
    """登记表格式问题列表（空 = 合法）。"""
    problems, seen = [], set()
    for e in REGISTRY if reg is None else reg:
        pid = e.get("id")
        if not isinstance(pid, str) or not ID_RE.match(pid):
            problems.append("invalid id: %r" % (pid,))
            continue
        if pid in seen:
            problems.append("%s is duplicated" % pid)
        seen.add(pid)
        for k in ("title", "upstream", "upstream_url", "version", "license"):
            if not isinstance(e.get(k), str) or not e[k].strip():
                problems.append("%s is missing %s" % (pid, k))
        if not str(e.get("upstream_url", "")).startswith("https://"):
            problems.append("%s: upstream_url must be https" % pid)
        if not re.fullmatch(r"[0-9a-f]{40}", str(e.get("version", ""))):
            problems.append("%s: version must be a 40-character commit id" % pid)
        if (e.get("fetch") or {}).get("method") not in ("ciel", "git", "git_release"):
            problems.append("%s: fetch.method must be ciel, git or git_release" % pid)
        if "notice" in e and not (isinstance(e["notice"], str) and e["notice"].strip()):
            problems.append("%s: notice must be a non-empty string" % pid)
        if (e.get("fetch") or {}).get("method") == "git_release":
            problems += ["%s: %s" % (pid, m) for m in _release_problems(e["fetch"])]
        tds = e.get("tree_digests")
        if not isinstance(tds, list) or not tds:
            problems.append("%s is missing tree_digests" % pid)
            continue
        for t in tds:
            if not isinstance(t, dict) or not DIGEST_RE.match(str(t.get("digest", ""))) or t.get("kind") not in ("fetch", "build"):
                problems.append("%s: invalid tree_digests entry: %r" % (pid, t))
        rf = (e.get("fetch") or {}).get("root_files", [])
        if not isinstance(rf, list) or any(not isinstance(n, str) or not re.fullmatch(r"[A-Za-z0-9._-]+", n) for n in rf):
            problems.append("%s: fetch.root_files must be a list of plain file names" % pid)
        if not any(isinstance(t, dict) and t.get("kind") == "fetch" for t in tds):
            problems.append("%s has no fetch digest" % pid)
    return problems


def _release_problems(f):
    """git_release 取数项的格式问题：sparse 目录、release_tag、assets（文件名 / 解开位置 / SHA-256）。"""
    out = []
    plain = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*$")
    sp = f.get("sparse")
    if not (isinstance(sp, list) and sp and all(isinstance(x, str) and plain.match(x) for x in sp)):
        out.append("fetch.sparse must be a non-empty list of relative directories")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", str(f.get("release_tag", ""))):
        out.append("fetch.release_tag is invalid")
    assets = f.get("assets")
    if not (isinstance(assets, list) and assets):
        return out + ["fetch.assets must be a non-empty list"]
    names = set()
    for a in assets:
        if not (isinstance(a, dict) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.bz2", str(a.get("name", "")))
                and plain.match(str(a.get("dest", ""))) and DIGEST_RE.match(str(a.get("sha256", "")))):
            out.append("invalid fetch.assets entry: %r" % (a,))
        elif a["name"] in names:
            out.append("fetch.assets: %s is duplicated" % a["name"])
        else:
            names.add(a["name"])
    return out


# ---------------------------------------------------------------- 目录摘要

def scan_tree(root):
    """(tree_digest, 文件数, 问题列表)；算法见模块说明。问题：setuid / setgid 文件、设备 / 管道 / 套接字。"""
    rows, issues = [], []
    top = os.path.realpath(root)
    for dp, dns, fns in os.walk(top, followlinks=False):
        for n in dns + fns:
            p = os.path.join(dp, n)
            rel = os.path.relpath(p, top)
            st = os.lstat(p)
            if stat.S_ISLNK(st.st_mode):
                rows.append(("l", rel, os.readlink(p)))
            elif stat.S_ISREG(st.st_mode):
                rows.append(("f", rel, st.st_size))
                if st.st_mode & (stat.S_ISUID | stat.S_ISGID):
                    issues.append("%s has setuid/setgid" % rel)
            elif not stat.S_ISDIR(st.st_mode):
                issues.append("%s is a special file (%o)" % (rel, stat.S_IFMT(st.st_mode)))
    rows.sort(key=lambda r: r[1].encode("utf-8", "surrogateescape"))
    h = hashlib.sha256()
    for r in rows:
        h.update(json.dumps(list(r), ensure_ascii=True).encode() + b"\n")
    return h.hexdigest(), len(rows), issues


def tree_digest(root):
    return scan_tree(root)[0]


def root_file_problems(entry, root):
    """登记要求放在 PDK 根目录下的文件（fetch.root_files）里缺的那些；不影响 tree_digest 校验结果。"""
    return [n for n in (entry.get("fetch") or {}).get("root_files", []) if not os.path.isfile(os.path.join(root, n))]


def verify_dir(entry, path):
    """校验目录。返回 {id, path, state, digest, matched, files, issues}：
    state = ok（命中某个登记摘要）/ mismatch / missing（目录不存在或不是目录）。不抛异常。"""
    out = {"id": entry["id"], "path": path, "state": "missing", "digest": None, "matched": None, "files": 0, "issues": []}
    if not path or not os.path.isdir(path):
        return out
    dig, n, issues = scan_tree(path)
    out.update(digest=dig, files=n, issues=issues)
    hit = next((t for t in entry["tree_digests"] if t["digest"] == dig), None)
    if hit and not issues:
        out.update(state="ok", matched=hit["kind"])
    else:
        out["state"] = "mismatch"
    return out


# ---------------------------------------------------------------- 根目录

def resolve_root(root=None):
    r = root or os.environ.get("PDK_ROOT")
    return os.path.abspath(r) if r else None


def entry_path(pid, root):
    return os.path.join(root, pid)


def registry(root=None):
    """与能力表对接的登记视图：{id: {id, path, classification, source, tree_digest, installed, license, ...}}。
    installed = 目录存在且 tree_digest 对得上登记；root 缺省读 PDK_ROOT，都没有则全部未装（path 为 None）。
    tree_digest = 已装时为命中的那个，否则为 fetch 摘要。"""
    root = resolve_root(root)
    out = {}
    for e in REGISTRY:
        path = entry_path(e["id"], root) if root else None
        v = verify_dir(e, path) if path else {"state": "missing"}
        fetch_digest = next(t["digest"] for t in e["tree_digests"] if t["kind"] == "fetch")
        out[e["id"]] = {
            "id": e["id"], "path": path, "classification": "public",
            "source": "%s %s" % (e["upstream"], e["version"]), "license": e["license"],
            "tree_digest": v.get("digest") if v["state"] == "ok" else fetch_digest,
            "installed": v["state"] == "ok",
        }
        if e.get("notice"):
            out[e["id"]]["notice"] = e["notice"]
    return out


# ---------------------------------------------------------------- fetch

def _run(cmd, what, **kw):
    try:
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, **kw)
    except FileNotFoundError:
        raise PdkOpenError("Missing external tool: %s (%s)" % (cmd[0], what), FETCH_FAILED)
    if r.returncode != 0:
        tail = "\n".join((r.stdout or "").strip().splitlines()[-8:])
        raise PdkOpenError("%s failed (exit code %d):\n%s" % (what, r.returncode, tail), FETCH_FAILED)
    return r.stdout


def find_ciel(exe_dir=None, path=None):
    """ciel 的路径：先在当前 Python 解释器所在目录（venv 的 bin，不必放进 PATH）里找，再按 PATH 找；都没有返回 None。"""
    d = exe_dir if exe_dir is not None else os.path.dirname(sys.executable)
    cand = os.path.join(d, "ciel")
    if d and os.path.isfile(cand) and os.access(cand, os.X_OK):
        return cand
    return shutil.which("ciel", path=path)


def _fetch_ciel(e, root):
    ciel = find_ciel()
    if not ciel:
        raise PdkOpenError("ciel is missing: install it with pip install ciel==%s and retry (it downloads the prebuilt PDK from the upstream release page)" % e["fetch"]["ciel_version"], FETCH_FAILED)
    _run([ciel, "enable", "--pdk-root", root, "--pdk-family", e["fetch"]["family"], e["version"]],
         "ciel fetching %s (network required)" % e["id"])
    if not os.path.isdir(entry_path(e["id"], root)):
        raise PdkOpenError("ciel finished but there is no %s under %s" % (root, e["id"]), FETCH_FAILED)


def _fetch_git(e, root):
    if not shutil.which("git"):
        raise PdkOpenError("Missing external tool: git", FETCH_FAILED)
    sub = e["fetch"]["subdir"]
    tmp = tempfile.mkdtemp(prefix=".fetch-%s-" % e["id"], dir=root)
    try:
        g = ["git", "-C", tmp]
        _run(g + ["init", "-q"], "git init")
        _run(g + ["remote", "add", "origin", e["upstream_url"] + ".git"], "git remote")
        _run(g + ["sparse-checkout", "set", "--cone", sub], "git sparse-checkout")
        _run(g + ["fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", e["version"]], "git fetch %s (network required)" % e["upstream_url"])
        _run(g + ["checkout", "-q", "FETCH_HEAD"], "git checkout")
        head = _run(g + ["rev-parse", "HEAD"], "git rev-parse").strip()
        if head != e["version"]:
            raise PdkOpenError("The commit returned by upstream (%s) does not match the registered one (%s)" % (head, e["version"]), MISMATCH)
        src = os.path.join(tmp, sub)
        if not os.path.isdir(src):
            raise PdkOpenError("The upstream commit has no directory %s" % sub, FETCH_FAILED)
        os.rename(src, entry_path(e["id"], root))
        # PDK 根目录下的文件（IHP 的 KLayout 脚本从 <PDK_ROOT>/versions.txt 读最低 KLayout 版本）；不在 <root>/<id> 里，不进 tree_digest
        for name in e["fetch"].get("root_files", []):
            f = os.path.join(tmp, name)
            if not os.path.isfile(f):
                raise PdkOpenError("The upstream commit has no file %s" % name, FETCH_FAILED)
            part = os.path.join(root, ".%s.part" % name)
            shutil.copyfile(f, part)
            os.replace(part, os.path.join(root, name))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _download(url, dest, sha256):
    """下载到 dest，边下边算 SHA-256；不一致删掉并报 MISMATCH。只接受 https。"""
    if not url.startswith("https://"):
        raise PdkOpenError("refusing a non-https download URL: %s" % url, FETCH_FAILED)
    h, last = hashlib.sha256(), None
    for attempt in range(5):
        if attempt:
            time.sleep(2 * attempt)
        h = hashlib.sha256()
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "pdk-open"})
            with urllib.request.urlopen(req, timeout=120) as r, open(dest, "wb") as f:
                for chunk in iter(lambda: r.read(1 << 20), b""):
                    h.update(chunk)
                    f.write(chunk)
            break
        except OSError as e:
            last = e
    else:
        raise PdkOpenError("download failed (%s): %s" % (url, last), FETCH_FAILED)
    if h.hexdigest() != sha256:
        os.remove(dest)
        raise PdkOpenError("%s: SHA-256 mismatch: got %s, registered %s" % (url, h.hexdigest(), sha256), MISMATCH)


def _safe_extract(archive, dest):
    """解开 .tar.bz2 到 dest：只收普通文件与目录，拒绝绝对路径、.. 、链接、设备。"""
    os.makedirs(dest, exist_ok=True)
    top = os.path.realpath(dest)
    with tarfile.open(archive, "r:bz2") as t:
        members = t.getmembers()
        for m in members:
            tgt = os.path.realpath(os.path.join(top, m.name))
            if os.path.isabs(m.name) or not (tgt == top or tgt.startswith(top + os.sep)) or not (m.isfile() or m.isdir()):
                raise PdkOpenError("%s: unsafe member %r in the archive" % (os.path.basename(archive), m.name), MISMATCH)
        for m in members:
            m.mode = 0o755 if m.isdir() else 0o644
        t.extractall(top, members=members)


def _fetch_git_release(e, root):
    """固定提交的稀疏检出（描述文件）+ 同一发布 tag 的标准单元发布包；发布包逐个按登记的 SHA-256 核对后才解开。"""
    if not shutil.which("git"):
        raise PdkOpenError("Missing external tool: git", FETCH_FAILED)
    f = e["fetch"]
    tmp = tempfile.mkdtemp(prefix=".fetch-%s-" % e["id"], dir=root)
    try:
        src = os.path.join(tmp, "tree")
        os.mkdir(src)
        g = ["git", "-C", src]
        _run(g + ["init", "-q"], "git init")
        _run(g + ["remote", "add", "origin", e["upstream_url"] + ".git"], "git remote")
        _run(g + ["sparse-checkout", "set", "--cone"] + f["sparse"], "git sparse-checkout")
        for attempt in range(4):        # 上游偶发连不上：重试，仍失败才报错
            try:
                _run(g + ["fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", e["version"]], "git fetch %s (network required)" % e["upstream_url"])
                _run(g + ["checkout", "-q", "FETCH_HEAD"], "git checkout")
                break
            except PdkOpenError:
                if attempt == 3:
                    raise
                time.sleep(5 * (attempt + 1))
        head = _run(g + ["rev-parse", "HEAD"], "git rev-parse").strip()
        if head != e["version"]:
            raise PdkOpenError("The commit returned by upstream (%s) does not match the registered one (%s)" % (head, e["version"]), MISMATCH)
        shutil.rmtree(os.path.join(src, ".git"))
        for a in f["assets"]:
            arc = os.path.join(tmp, a["name"])
            _download("%s/releases/download/%s/%s" % (e["upstream_url"], f["release_tag"], a["name"]), arc, a["sha256"])
            _safe_extract(arc, os.path.join(src, a["dest"]))
            os.remove(arc)
        os.rename(src, entry_path(e["id"], root))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def fetch(pid, root, force=False):
    """从上游取到 <root>/<id>，随后校验。返回 verify_dir 结果；摘要对不上抛 PdkOpenError(MISMATCH)。"""
    e = get_entry(pid)
    if not root:
        raise PdkOpenError("fetch needs a target root directory: --root or the PDK_ROOT environment variable")
    root = os.path.abspath(root)
    os.makedirs(root, exist_ok=True)
    dest = entry_path(pid, root)
    if os.path.lexists(dest):
        if not force:
            raise PdkOpenError("%s already exists; run verify first, add --force to fetch again" % dest)
        if os.path.islink(dest) or os.path.isfile(dest):
            os.remove(dest)
        else:
            shutil.rmtree(dest)
    {"ciel": _fetch_ciel, "git": _fetch_git, "git_release": _fetch_git_release}[e["fetch"]["method"]](e, root)
    v = verify_dir(e, dest)
    if v["state"] != "ok":
        raise PdkOpenError("%s: digest mismatch after fetching: got %s (%d files); registered fetch digest %s. The upstream content differs from the registered one, or a different set of libraries was fetched"
                           % (pid, v["digest"], v["files"], e["tree_digests"][0]["digest"]), MISMATCH)
    return v


# ---------------------------------------------------------------- 命令行

def _status_line(e, root):
    if not root:
        return "no root given"
    v = verify_dir(e, entry_path(e["id"], root))
    return {"ok": "installed, digest matches (%s)" % v["matched"], "missing": "not installed", "mismatch": "directory present but digest mismatch"}[v["state"]]


def cmd_list(args):
    root = resolve_root(args.root)
    rows = []
    for e in REGISTRY:
        r = {k: e[k] for k in ("id", "title", "upstream", "upstream_url", "version", "license", "license_note", "tree_digests")}
        if e.get("notice"):
            r["notice"] = e["notice"]
        r["status"] = _status_line(e, root)
        rows.append(r)
    if args.json:
        print(json.dumps({"root": root, "pdks": rows}, ensure_ascii=False, indent=1))
    else:
        for r in rows:
            print("%-12s %-12s %s  %s  [%s]" % (r["id"], r["license"], r["upstream"], r["version"][:12], r["status"]))
            if r.get("notice"):
                print("             notice: %s" % r["notice"])
    return OK


def cmd_verify(args):
    root = resolve_root(args.root)
    if not root:
        raise PdkOpenError("verify needs a PDK root directory: --root or the PDK_ROOT environment variable")
    ids = args.ids or [e["id"] for e in REGISTRY]
    results, code = [], OK
    for pid in ids:
        e = get_entry(pid)
        v = verify_dir(e, entry_path(pid, root))
        if v["state"] == "ok":
            v["missing_root_files"] = root_file_problems(e, root)
        results.append(v)
        if v["state"] == "missing":
            code = max(code, USAGE)
        elif v["state"] == "mismatch":
            code = max(code, MISMATCH)
    if args.json:
        print(json.dumps(results, ensure_ascii=False, indent=1))
    for v in results:
        if v["state"] == "ok":
            msg = "ok: %s digest matches (%s, %d files)" % (v["id"], v["matched"], v["files"])
            if v["missing_root_files"]:
                print("warning: %s is missing from %s (needed by the %s scripts); run fetch %s --force to restore it"
                      % (", ".join(v["missing_root_files"]), root, v["id"], v["id"]), file=sys.stderr)
        elif v["state"] == "missing":
            msg = "missing: %s is not a directory" % v["path"]
        else:
            e = get_entry(v["id"])
            msg = "mismatch: %s digest %s (%d files); registered %s" % (v["id"], v["digest"], v["files"], ", ".join("%s=%s" % (t["kind"], t["digest"][:12]) for t in e["tree_digests"]))
            if v["issues"]:
                msg += "; issues: " + "; ".join(v["issues"][:3])
            if platform.machine() != "x86_64" and any(t["arch"] == "x86_64" for t in e["tree_digests"]):
                msg += " (this machine is %s; the build digest only applies to x86_64 builds)" % platform.machine()
        print(msg, file=sys.stdout if v["state"] == "ok" else sys.stderr)
    return code


def cmd_fetch(args):
    root = resolve_root(args.root)
    for pid in args.ids:
        v = fetch(pid, root, force=args.force)
        print("ok: %s fetched to %s (%s, %d files)" % (pid, v["path"], v["matched"], v["files"]))
    return OK


def main(argv=None):
    ap = argparse.ArgumentParser(description="Registry, fetch and verification of upstream open-source PDKs (sky130A / gf180mcuD / ihp-sg13g2 / ics55)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list", help="list the registry and the local status")
    p.add_argument("--root")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_list)
    p = sub.add_parser("fetch", help="fetch from upstream (network required)")
    p.add_argument("ids", nargs="+")
    p.add_argument("--root")
    p.add_argument("--force", action="store_true")
    p.set_defaults(fn=cmd_fetch)
    p = sub.add_parser("verify", help="verify against tree_digest; no id = all")
    p.add_argument("ids", nargs="*")
    p.add_argument("--root")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_verify)
    args = ap.parse_args(argv)
    try:
        return args.fn(args)
    except PdkOpenError as e:
        print("error: %s" % e, file=sys.stderr)
        return e.code


if __name__ == "__main__":
    sys.exit(main())
