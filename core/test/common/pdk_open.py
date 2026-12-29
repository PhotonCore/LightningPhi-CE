#!/usr/bin/env python3
"""scripts/common/pdk_open.py：上游开源 PDK 的登记 / 摘要校验 / 命令行，以及 chips.load_capabilities 在没有 PDK 登记模块时的回退。

不联网：
1. 登记表格式（id / 提交号 / 许可证 / 摘要都合法，没有重复，fetch 摘要必有）；
2. 目录摘要用小夹具：与手工算法一致、改大小 / 加文件 / 软链接都会变，命中任一登记摘要即通过；
3. 命令行：缺根 / 缺目录 -> 退出码 2，摘要不一致 -> 1，缺外部工具 -> 3，list --json 可解析；已存在目录不覆盖；
4. 能力表：没有 pdk_policy 时三个开源 PDK 出现在能力表里，installed = 目录存在且摘要对得上，缺目录 = false；传入 registry 的旧路径不变；
5. 私有仓里：登记里的 build 摘要与 sandbox/pdk_registry.json 一致（文件不在就跳过）。
用法：`PYTHONNOUSERSITE=1 python3 test/common/pdk_open.py`（标准库，秒级）。联网的 fetch 不在这里测。
"""
import hashlib
import shutil
import json
import os
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
COMMON = os.path.join(ROOT, "scripts", "common")
sys.path.insert(0, COMMON)
import pdk_open as PO   # noqa: E402

bad = 0
IDS = ["sky130A", "gf180mcuD", "ihp-sg13g2"]
ALL = IDS + ["ics55"]


def ok(cond, name, why=""):
    global bad
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)[:300]))
    if not cond:
        bad += 1


def write(path, data=b"x"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def make_fixture(top):
    write(os.path.join(top, "libs.ref", "a.lib"), b"12345")
    write(os.path.join(top, "libs.tech", "b.tcl"), b"")
    os.symlink("libs.ref/a.lib", os.path.join(top, "link"))


def expected_fixture_digest():
    rows = [["f", "libs.ref/a.lib", 5], ["f", "libs.tech/b.tcl", 0], ["l", "link", "libs.ref/a.lib"]]
    rows.sort(key=lambda r: r[1])
    h = hashlib.sha256()
    for r in rows:
        h.update(json.dumps(r, ensure_ascii=True).encode() + b"\n")
    return h.hexdigest()


def run_cli(args, env_extra=None, path=None):
    env = {k: v for k, v in os.environ.items() if k != "PDK_ROOT"}
    env["PYTHONNOUSERSITE"] = "1"
    if path is not None:
        env["PATH"] = path
    env.update(env_extra or {})
    return subprocess.run([sys.executable, os.path.join(COMMON, "pdk_open.py")] + args, capture_output=True, text=True, env=env)


print("== 登记表格式")
ok(PO.validate_registry() == [], "内置登记合法", PO.validate_registry())
ok([e["id"] for e in PO.entries()] == ALL, "四个 PDK，顺序固定", [e["id"] for e in PO.entries()])
ok(all(e["license"] == "Apache-2.0" and len(e["version"]) == 40 for e in PO.entries()), "许可证与固定提交号都有")
bad_reg = [{"id": "bad", "title": "", "upstream": "u", "upstream_url": "http://a", "version": "abc", "license": "MIT",
            "fetch": {"method": "ftp"}, "tree_digests": [{"kind": "build", "digest": "zz"}]}]
probs = PO.validate_registry(bad_reg)
ok(len(probs) >= 4 and any("fetch digest" in p or "tree_digests" in p for p in probs), "坏登记被逐项报出", probs)
dup = PO.entries() + [PO.entries()[0]]
ok(any("duplicated" in p for p in PO.validate_registry(dup)), "重复 id 被报出")
try:
    PO.get_entry("nope")
    ok(False, "未登记 id 抛错")
except PO.PdkOpenError as e:
    ok(e.code == PO.USAGE, "未登记 id 抛错（退出码 2）")

print("== 摘要夹具")
with tempfile.TemporaryDirectory() as d:
    top = os.path.join(d, "fx")
    make_fixture(top)
    dig, n, issues = PO.scan_tree(top)
    ok(dig == expected_fixture_digest() and n == 3 and not issues, "摘要与手工算法一致", (dig, n, issues))
    entry = {"id": "fx", "tree_digests": [{"kind": "build", "arch": "x86_64", "digest": "0" * 64}, {"kind": "fetch", "arch": "any", "digest": dig}]}
    v = PO.verify_dir(entry, top)
    ok(v["state"] == "ok" and v["matched"] == "fetch", "命中任一登记摘要即通过，并说明命中哪个", v)
    write(os.path.join(top, "libs.ref", "a.lib"), b"123456")
    ok(PO.verify_dir(entry, top)["state"] == "mismatch", "改文件大小 -> 不一致")
    write(os.path.join(top, "libs.ref", "a.lib"), b"12345")
    ok(PO.verify_dir(entry, top)["state"] == "ok", "改回 -> 一致")
    write(os.path.join(top, "extra.txt"))
    ok(PO.verify_dir(entry, top)["state"] == "mismatch", "多一个文件 -> 不一致")
    os.remove(os.path.join(top, "extra.txt"))
    os.remove(os.path.join(top, "link"))
    os.symlink("libs.tech/b.tcl", os.path.join(top, "link"))
    ok(PO.verify_dir(entry, top)["state"] == "mismatch", "软链接目标变了 -> 不一致")
    ok(PO.verify_dir(entry, os.path.join(d, "none"))["state"] == "missing", "目录不存在 -> missing")

print("== 命令行")
with tempfile.TemporaryDirectory() as d:
    r = run_cli(["verify"])
    ok(r.returncode == 2 and "PDK root directory" in r.stderr, "verify 没给根 -> 退出码 2", (r.returncode, r.stderr))
    r = run_cli(["verify", "--root", d])
    ok(r.returncode == 2 and "missing" in r.stderr and "ok" not in r.stdout, "根下没有任何 PDK -> 退出码 2，不输出通过", (r.returncode, r.stdout, r.stderr))
    r = run_cli(["verify", "sky130A"], env_extra={"PDK_ROOT": d})
    ok(r.returncode == 2, "根可由 PDK_ROOT 给出", r.returncode)
    make_fixture(os.path.join(d, "sky130A"))
    r = run_cli(["verify", "sky130A", "--root", d])
    ok(r.returncode == 1 and "mismatch" in r.stderr, "目录在但摘要不一致 -> 退出码 1", (r.returncode, r.stderr))
    r = run_cli(["verify", "nope", "--root", d])
    ok(r.returncode == 2 and "Unregistered PDK" in r.stderr, "未登记 id -> 退出码 2", (r.returncode, r.stderr))
    r = run_cli(["fetch", "sky130A"])
    ok(r.returncode == 2 and "target root directory" in r.stderr, "fetch 没给根 -> 退出码 2", (r.returncode, r.stderr))
    r = run_cli(["fetch", "sky130A", "--root", d])
    ok(r.returncode == 2 and "already exists" in r.stderr and os.path.isdir(os.path.join(d, "sky130A", "libs.ref")), "fetch 不覆盖已有目录", (r.returncode, r.stderr))
    empty = os.path.join(d, "emptybin")
    os.makedirs(empty)
    nociel = os.path.join(d, "nociel")     # 解释器放在没有 ciel 的目录里（运行测试的 venv 里可能装了 ciel）
    os.makedirs(nociel)
    os.symlink(sys.executable, os.path.join(nociel, "python"))
    r = subprocess.run([os.path.join(nociel, "python"), os.path.join(COMMON, "pdk_open.py"), "fetch", "gf180mcuD", "--root", d],
                       capture_output=True, text=True, env={"PATH": empty, "PYTHONNOUSERSITE": "1"})
    ok(r.returncode == 3 and "ciel" in r.stderr and not os.path.exists(os.path.join(d, "gf180mcuD")), "缺 ciel -> 退出码 3，不留半成品", (r.returncode, r.stderr))
    r = run_cli(["fetch", "ihp-sg13g2", "--root", d], path=empty)
    ok(r.returncode == 3 and "git" in r.stderr and not os.path.exists(os.path.join(d, "ihp-sg13g2")), "缺 git -> 退出码 3，不留半成品", (r.returncode, r.stderr))
    ok(not [n for n in os.listdir(d) if n.startswith(".fetch-")], "临时目录已清理", os.listdir(d))
    r = run_cli(["list", "--json", "--root", d])
    doc = json.loads(r.stdout) if r.returncode == 0 else {}
    ok(r.returncode == 0 and [p["id"] for p in doc.get("pdks", [])] == ALL, "list --json 可解析", r.stderr)
    st = {p["id"]: p["status"] for p in doc.get("pdks", [])}
    ok("mismatch" in st.get("sky130A", "") and st.get("gf180mcuD") == "not installed", "list 标出本机状态", st)
    r = run_cli(["list"])
    ok(r.returncode == 0 and all(i in r.stdout for i in ALL) and "For education, research and test tapeouts only" in r.stdout, "list 不给根也能列登记，ics55 带使用声明")

print("== ciel 的查找（解释器所在目录优先于 PATH）")
with tempfile.TemporaryDirectory() as d:
    exe_dir, path_dir = os.path.join(d, "venvbin"), os.path.join(d, "pathbin")
    os.makedirs(exe_dir)
    os.makedirs(path_dir)
    ok(PO.find_ciel(exe_dir=exe_dir, path=path_dir) is None, "两处都没有 -> None")
    write(os.path.join(path_dir, "ciel"))
    os.chmod(os.path.join(path_dir, "ciel"), 0o755)
    ok(PO.find_ciel(exe_dir=exe_dir, path=path_dir) == os.path.join(path_dir, "ciel"), "只在 PATH 上 -> 用 PATH 上的")
    write(os.path.join(exe_dir, "ciel"))
    ok(PO.find_ciel(exe_dir=exe_dir, path=path_dir) is None or PO.find_ciel(exe_dir=exe_dir, path=path_dir) == os.path.join(path_dir, "ciel"), "解释器目录里的 ciel 不可执行 -> 不用它")
    os.chmod(os.path.join(exe_dir, "ciel"), 0o755)
    ok(PO.find_ciel(exe_dir=exe_dir, path=path_dir) == os.path.join(exe_dir, "ciel"), "解释器目录里有可执行的 ciel -> 不需要放进 PATH，且优先")
    ok(PO.find_ciel(exe_dir=exe_dir, path="") == os.path.join(exe_dir, "ciel"), "PATH 为空也找得到")

print("== IHP 的 versions.txt：fetch 一并取回，不进 tree_digest，缺失时 verify 警告")
ihp = PO.get_entry("ihp-sg13g2")
ok(ihp["fetch"].get("root_files") == ["versions.txt"], "登记里 ihp-sg13g2 带 root_files=[versions.txt]", ihp["fetch"])
ok(not any(e["fetch"].get("root_files") for e in PO.entries() if e["id"] != "ihp-sg13g2"), "其它 PDK 没有 root_files")
ok(PO.validate_registry([dict(ihp, fetch=dict(ihp["fetch"], root_files=["../x"]))]) != [], "root_files 里的路径不合法被报出")
if subprocess.run(["git", "--version"], capture_output=True).returncode == 0:
    with tempfile.TemporaryDirectory() as d:
        up = os.path.join(d, "up.git")                   # 本地假上游：<d>/up.git，_fetch_git 取 upstream_url + ".git"
        g = ["git", "-c", "user.email=t@t", "-c", "user.name=t", "-C", up]
        os.makedirs(up)
        subprocess.run(["git", "init", "-q", up], check=True)
        subprocess.run(g + ["config", "uploadpack.allowFilter", "true"], check=True)
        subprocess.run(g + ["config", "uploadpack.allowAnySHA1InWant", "true"], check=True)
        write(os.path.join(up, "ihp-sg13g2", "libs.tech", "a.txt"), b"abc")
        write(os.path.join(up, "versions.txt"), b"klayout 0.30.5\n")
        write(os.path.join(up, "README.md"), b"top")
        subprocess.run(g + ["add", "-A"], check=True)
        subprocess.run(g + ["commit", "-q", "-m", "x"], check=True)
        sha = subprocess.run(g + ["rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        root = os.path.join(d, "root")
        os.makedirs(root)
        e = dict(ihp, upstream_url="file://" + up[:-4], version=sha)
        PO._fetch_git(e, root)
        ok(os.path.isfile(os.path.join(root, "ihp-sg13g2", "libs.tech", "a.txt")), "PDK 目录取到了")
        ok(open(os.path.join(root, "versions.txt"), "rb").read() == b"klayout 0.30.5\n", "versions.txt 放到了 <root>/versions.txt")
        ok(not os.path.exists(os.path.join(root, "ihp-sg13g2", "versions.txt")) and not os.path.exists(os.path.join(root, "ihp-sg13g2", "README.md")), "PDK 目录里没有 versions.txt / 根目录其它文件（tree_digest 不变）")
        ok(not [n for n in os.listdir(root) if n.startswith(".")], "没有残留的临时文件", os.listdir(root))
        dig = PO.tree_digest(os.path.join(root, "ihp-sg13g2"))
        e2 = dict(e, tree_digests=[{"kind": "fetch", "arch": "any", "digest": dig}])
        ok(PO.root_file_problems(e2, root) == [], "文件齐全 -> 没有缺失项")
        os.remove(os.path.join(root, "versions.txt"))
        ok(PO.root_file_problems(e2, root) == ["versions.txt"], "versions.txt 被删 -> 报缺失")
        v = PO.verify_dir(e2, os.path.join(root, "ihp-sg13g2"))
        ok(v["state"] == "ok", "缺 versions.txt 不影响目录摘要校验", v)
        # 经命令行：登记里的摘要换成夹具的，verify 退出码 0 且 stderr 有警告
        probe = ("import sys; sys.path.insert(0, %r); import pdk_open as P; "
                 "P.REGISTRY[2]['tree_digests'] = [{'kind': 'fetch', 'arch': 'any', 'digest': %r}]; "
                 "sys.exit(P.main(['verify', 'ihp-sg13g2', '--root', %r]))" % (COMMON, dig, root))
        r = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True)
        ok(r.returncode == 0 and "versions.txt" in r.stderr and "warning" in r.stderr and r.stdout.startswith("ok:"), "verify：目录摘要一致 -> 退出码 0，并警告缺 versions.txt", (r.returncode, r.stdout, r.stderr))
        write(os.path.join(root, "versions.txt"), b"klayout 0.30.5\n")
        r = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True)
        ok(r.returncode == 0 and r.stderr == "", "versions.txt 在 -> 无警告", (r.stdout, r.stderr))
else:
    print("  （没有 git，跳过）")

print("== ics55 登记（git_release 取数）")
e = PO.get_entry("ics55")
ok(e["fetch"]["method"] == "git_release" and e["license"] == "Apache-2.0" and len(e["version"]) == 40, "ics55：固定提交 + 发布包取数，Apache-2.0")
ok(e["notice"] == "For education, research and test tapeouts only; see upstream notice.", "ics55 带 notice 字段", e.get("notice"))
ok(len(e["fetch"]["assets"]) == 6 and all(len(a["sha256"]) == 64 for a in e["fetch"]["assets"]), "六个发布包（三档 Vt 的 liberty / GDS）各带 SHA-256")
ok(not any(PO.get_entry(i).get("notice") for i in IDS), "其它三个 PDK 没有 notice（行为不变）")
ok(PO.registry("/nonexistent")["ics55"]["notice"] == e["notice"], "能力表视图带 notice")
badrel = PO.get_entry("ics55")
badrel["fetch"]["assets"][0]["dest"] = "../x"
badrel["fetch"]["assets"][1]["sha256"] = "zz"
badrel["fetch"]["sparse"] = []
pr = PO.validate_registry([badrel])
ok(len(pr) >= 3, "git_release 坏登记（dest 越界 / SHA-256 / sparse）逐项报出", pr)

import io, tarfile   # noqa: E402


def make_tar(path, members):
    with tarfile.open(path, "w:bz2") as t:
        for name, data, kind in members:
            ti = tarfile.TarInfo(name)
            if kind == "file":
                ti.size = len(data)
                t.addfile(ti, io.BytesIO(data))
            elif kind == "link":
                ti.type, ti.linkname = tarfile.SYMTYPE, data
                t.addfile(ti)
            else:
                ti.type = tarfile.DIRTYPE
                t.addfile(ti)


with tempfile.TemporaryDirectory() as d:
    good, evil = os.path.join(d, "good.tar.bz2"), os.path.join(d, "evil.tar.bz2")
    make_tar(good, [("gds", b"", "dir"), ("gds/a.gds", b"GDS", "file")])
    PO._safe_extract(good, os.path.join(d, "out"))
    ok(open(os.path.join(d, "out", "gds", "a.gds"), "rb").read() == b"GDS", "安全解包：正常包解到目标目录")
    for tag, mem in (("路径越界", [("../esc.txt", b"x", "file")]), ("绝对路径", [("/tmp/esc.txt", b"x", "file")]), ("软链接", [("l", "/etc/passwd", "link")])):
        make_tar(evil, mem)
        try:
            PO._safe_extract(evil, os.path.join(d, "out2"))
            ok(False, "安全解包拒绝 " + tag)
        except PO.PdkOpenError as ex:
            ok(ex.code == PO.MISMATCH and not os.path.exists(os.path.join(d, "esc.txt")), "安全解包拒绝 " + tag, ex)
    try:
        PO._download("http://example.com/x.tar.bz2", os.path.join(d, "x"), "0" * 64)
        ok(False, "非 https 下载被拒")
    except PO.PdkOpenError as ex:
        ok(ex.code == PO.FETCH_FAILED and "non-https" in str(ex), "非 https 下载被拒")

if shutil.which("git"):
    # 离线端到端：本地 git 仓库当上游，发布包用本地文件替身（_download 替换成拷贝 + 同样的 SHA-256 核对）
    with tempfile.TemporaryDirectory() as d:
        up = os.path.join(d, "up.git")      # 登记的 upstream_url = <目录去掉 .git>，取数时补回 .git
        os.makedirs(os.path.join(up, "prtech"))
        os.makedirs(os.path.join(up, "techfile"))
        os.makedirs(os.path.join(up, "docs"))
        write(os.path.join(up, "prtech", "t.lef"), b"LEF")
        write(os.path.join(up, "techfile", "x.layermap"), b"MET1 drawing 81 1\n")
        write(os.path.join(up, "docs", "big.pdf"), b"NOT FETCHED")
        g = lambda *a: subprocess.run(["git", "-C", up, "-c", "user.name=t", "-c", "user.email=t@t"] + list(a), check=True, capture_output=True, text=True)
        g("init", "-q")
        g("config", "uploadpack.allowFilter", "true")
        g("config", "uploadpack.allowAnySHA1InWant", "true")
        g("add", "-A")
        g("commit", "-qm", "init")
        head = g("rev-parse", "HEAD").stdout.strip()
        arch = os.path.join(d, "a.tar.bz2")
        make_tar(arch, [("gds", b"", "dir"), ("gds/c.gds", b"G", "file")])
        sha = hashlib.sha256(open(arch, "rb").read()).hexdigest()
        ent = {"id": "fx55", "upstream_url": up[:-len(".git")], "version": head,
               "fetch": {"method": "git_release", "sparse": ["prtech", "techfile"], "release_tag": "v1",
                         "assets": [{"name": "a.tar.bz2", "dest": "IP/cell", "sha256": sha}]}}
        orig = PO._download

        def fake_download(url, dest, sha256, bad=False):
            shutil.copyfile(arch, dest)
            if hashlib.sha256(open(dest, "rb").read()).hexdigest() != sha256:
                os.remove(dest)
                raise PO.PdkOpenError("%s: SHA-256 mismatch" % url, PO.MISMATCH)
        PO._download = fake_download
        try:
            root = os.path.join(d, "root")
            os.makedirs(root)
            PO._fetch_git_release(ent, root)
            t = os.path.join(root, "fx55")
            ok(os.path.isfile(os.path.join(t, "prtech", "t.lef")) and os.path.isfile(os.path.join(t, "IP", "cell", "gds", "c.gds"))
               and os.path.isfile(os.path.join(t, "techfile", "x.layermap")), "git_release：描述文件 + 发布包内容都在")
            ok(not os.path.exists(os.path.join(t, "docs")) and not os.path.exists(os.path.join(t, ".git")), "git_release：不在稀疏清单里的目录与 .git 都不进目录")
            ok(not [n for n in os.listdir(root) if n.startswith(".fetch-")], "git_release：临时目录已清理", os.listdir(root))
            shutil.rmtree(t)
            ent["fetch"]["assets"][0]["sha256"] = "1" * 64     # 发布包 SHA-256 对不上：不留半成品
            try:
                PO._fetch_git_release(ent, root)
                ok(False, "发布包 SHA-256 不符时拒绝")
            except PO.PdkOpenError as ex:
                ok(ex.code == PO.MISMATCH and not os.path.exists(os.path.join(root, "fx55")) and not os.listdir(root), "发布包 SHA-256 不符 -> 退出码 1，不留半成品", (ex, os.listdir(root)))
            ent["version"] = "0" * 40                             # 上游给的提交与登记的不一致
            ent["fetch"]["assets"][0]["sha256"] = sha
            try:
                PO._fetch_git_release(ent, root)
                ok(False, "提交号对不上时拒绝")
            except PO.PdkOpenError as ex:
                ok(ex.code in (PO.FETCH_FAILED, PO.MISMATCH) and not os.path.exists(os.path.join(root, "fx55")), "登记的提交取不到 / 对不上 -> 拒绝，不留半成品", ex)
        finally:
            PO._download = orig
else:
    print("  （没有 git，跳过）")

print("== 能力表回退")
PROBE = r'''
import json, os, sys
sys.path.insert(0, sys.argv[1])
sys.modules["pdk_policy"] = None          # 模拟没有 PDK 登记模块（import 抛 ImportError）
import chips, pdk_open
mode = sys.argv[2]
if mode == "fixture":                      # 把 sky130A 的登记摘要换成夹具的，才好在不联网时造出"已装"
    fx = os.environ["PDK_ROOT"] + "/sky130A"
    pdk_open.REGISTRY[0]["tree_digests"] = [{"kind": "fetch", "arch": "any", "digest": pdk_open.tree_digest(fx)}]
caps = chips.load_capabilities(path=os.path.join(os.environ.get("TMPDIR", "/tmp"), "no-such-capabilities.json"))
print(json.dumps(caps))
'''


def probe(mode, pdk_root=None):
    env = {k: v for k, v in os.environ.items() if k not in ("PDK_ROOT", "ACCEL_PDK_INSTALLED", "ACCEL_PDK_CAPABILITIES")}
    env["PYTHONNOUSERSITE"] = "1"
    if pdk_root:
        env["PDK_ROOT"] = pdk_root
    r = subprocess.run([sys.executable, "-c", PROBE, COMMON, mode], capture_output=True, text=True, env=env)
    if r.returncode != 0:
        return None, r.stderr
    return {c["id"]: c for c in json.loads(r.stdout)}, ""


with tempfile.TemporaryDirectory() as d:
    caps, err = probe("plain")
    ok(caps is not None and set(caps) == set(ALL) | {"gdsfactory-generic"}, "四个开源 PDK 都在能力表里", err or sorted(caps or {}))
    if caps:
        ok(not any(caps[i]["installed"] for i in ALL) and caps["gdsfactory-generic"]["installed"] is True, "没有 PDK_ROOT：四者 installed=false，gdsfactory-generic 照旧")
        ok(caps["ihp-sg13g2"]["fabricable"] is True and [v["id"] for v in caps["ihp-sg13g2"]["variants"]] == ["bicmos", "cmos"], "ihp-sg13g2 的内置能力 / 变体保留")
        ok(caps["sky130A"]["tree_digest"] == "sha256:" + PO.get_entry("sky130A")["tree_digests"][0]["digest"], "未装时 tree_digest 取 fetch 摘要")
    caps, err = probe("plain", d)
    ok(caps is not None and not any(caps[i]["installed"] for i in ALL), "PDK_ROOT 下缺目录 -> installed=false", err)
    os.makedirs(os.path.join(d, "sky130A", "libs.ref"))
    write(os.path.join(d, "sky130A", "libs.ref", "a.lib"), b"1")
    caps, err = probe("plain", d)
    ok(caps is not None and caps["sky130A"]["installed"] is False, "目录在但摘要对不上 -> installed=false", err)
    caps, err = probe("fixture", d)
    ok(caps is not None and caps["sky130A"]["installed"] is True and caps["gf180mcuD"]["installed"] is False, "目录在且摘要对得上 -> installed=true，其它仍 false", err)
    if caps:
        ok(caps["sky130A"]["tree_digest"] == "sha256:" + PO.tree_digest(os.path.join(d, "sky130A")), "已装时 tree_digest = 本机目录摘要")

print("== 传入登记（原有路径）不变")
import chips   # noqa: E402
caps = {c["id"]: c for c in chips.load_capabilities(path=os.path.join(tempfile.gettempdir(), "no-such-capabilities.json"), registry={"ihp-sg13g2": {"path": None}})}
ok(set(caps) == {"ihp-sg13g2", "gdsfactory-generic"}, "给了 registry 就只用它，不合并开源登记", sorted(caps))

print("== 与私有登记对拍（仅私有仓）")
REG = os.path.join(COMMON, "sandbox", "pdk_registry.json")
if os.path.isfile(REG):
    with open(REG, encoding="utf-8") as f:
        priv = {p["id"]: p for p in json.load(f)["pdks"]}
    for e in [e for e in PO.entries() if e["id"] in IDS]:
        p = priv.get(e["id"])
        build = next((t["digest"] for t in e["tree_digests"] if t["kind"] == "build"), None)
        ok(p is not None and p["tree_digest"] == build and e["version"] in p["source"], "%s 的 build 摘要 / 提交号与 pdk_registry.json 一致" % e["id"], p)
else:
    print("  （没有 sandbox/pdk_registry.json，跳过）")

print("FAIL %d" % bad if bad else "PASS")
sys.exit(1 if bad else 0)
