#!/usr/bin/env python3
"""core 公共模块单测：safe_fs（不跟随链接的只读原语）、roots（根与运行目录规则）、runlog（原子 JSON、环节证据、前置检查）。

    python3 test/common/ce_core_common.py

只要标准库，秒级，不读 / 写仓库以外的任何位置（临时目录里造数据，结束即删）。没有 SKIP：任何一项不满足都是失败。
退出码：0 全过；1 有断言不过。
"""
import datetime
import json
import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
import roots  # noqa: E402
import runlog  # noqa: E402
import safe_fs  # noqa: E402

bad = 0
total = 0


def ok(cond, name, why=""):
    global bad, total
    total += 1
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)))
    bad += not cond


def raises(exc, fn, *a, **kw):
    try:
        fn(*a, **kw)
    except exc:
        return True
    except Exception as e:  # noqa: BLE001
        return "抛了 %s：%s" % (type(e).__name__, e)
    return "没抛异常"


def put(path, data=b"x", mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode())
    if mode is not None:
        os.chmod(path, mode)


def test_safe_fs(td):
    print("== safe_fs")
    ws = os.path.join(td, "ws")
    put(os.path.join(ws, "a", "b.txt"), "hello")
    put(os.path.join(ws, "big.bin"), b"0" * 100)
    put(os.path.join(ws, "run.sh"), "#!/bin/sh\n", mode=0o755)
    outside = os.path.join(td, "outside.txt")
    put(outside, "secret")
    os.symlink(outside, os.path.join(ws, "link.txt"))
    os.symlink(os.path.join(td), os.path.join(ws, "dirlink"))
    put(os.path.join(ws, "hl.bin"), "h")
    os.link(os.path.join(ws, "hl.bin"), os.path.join(ws, "hl2.bin"))
    os.mkfifo(os.path.join(ws, "fifo"))

    ok(safe_fs.read_beneath(ws, "a/b.txt") == b"hello", "read_beneath 读普通文件")
    ok(safe_fs.stat_beneath(ws, "a/b.txt").st_size == 5, "stat_beneath 给出大小")
    r = raises(FileNotFoundError, safe_fs.read_beneath, ws, "a/none.txt")
    ok(r is True, "不存在 → FileNotFoundError", r)
    r = raises(safe_fs.UnsafePath, safe_fs.read_beneath, ws, "link.txt")
    ok(r is True, "末级是符号链接 → 拒绝（不读到工作区外的 secret）", r)
    r = raises(safe_fs.UnsafePath, safe_fs.read_beneath, ws, "dirlink/outside.txt")
    ok(r is True, "路径中间一级是符号链接 → 拒绝", r)
    r = raises(safe_fs.UnsafePath, safe_fs.read_beneath, ws, "../outside.txt")
    ok(r is True, "父目录逃逸（..）→ 拒绝", r)
    r = raises(safe_fs.UnsafePath, safe_fs.read_beneath, ws, "/etc/passwd")
    ok(r is True, "绝对路径 → 拒绝", r)
    r = raises(safe_fs.UnsafePath, safe_fs.read_beneath, ws, "hl.bin")
    ok(r is True, "多个硬链接 → 拒绝", r)
    r = raises(safe_fs.UnsafePath, safe_fs.read_beneath, ws, "fifo")
    ok(r is True, "FIFO → 拒绝且不阻塞", r)
    r = raises(safe_fs.UnsafePath, safe_fs.read_beneath, ws, "big.bin", 10)
    ok(r is True, "超过 max_bytes → 拒绝", r)
    ok(len(safe_fs.read_beneath(ws, "big.bin", 100)) == 100, "恰等于 max_bytes → 通过")

    files, skipped = safe_fs.walk_beneath(ws)
    paths = [p for p, _ in files]
    ok(paths == sorted(paths) and "a/b.txt" in paths and "run.sh" in paths, "walk_beneath 列出普通文件并排序", paths)
    sk = dict(skipped)
    ok(sk.get("link.txt") == "symlink" and sk.get("dirlink") == "symlink", "walk_beneath 把符号链接记为 skipped", sk)
    ok(sk.get("fifo") == "not a regular file", "walk_beneath 把 FIFO 记为 skipped", sk)
    ok(sk.get("hl.bin") == "multiple hard links" and sk.get("hl2.bin") == "multiple hard links", "walk_beneath 跳过多硬链接文件", sk)
    sub, _ = safe_fs.walk_beneath(ws, "a")
    ok(sub == [("a/b.txt", 5)], "walk_beneath 可从子目录开始", sub)

    dst = os.path.join(td, "out", "deep", "run.sh")
    n = safe_fs.copy_file_beneath(ws, "run.sh", dst)
    ok(n == 10 and os.stat(dst).st_mode & 0o111, "copy_file_beneath 拷出并保留可执行位", n)
    ok(int(os.stat(dst).st_mtime) == int(os.stat(os.path.join(ws, "run.sh")).st_mtime), "copy_file_beneath 保留 mtime")
    r = raises(FileExistsError, safe_fs.copy_file_beneath, ws, "run.sh", dst)
    ok(r is True, "目标已存在 → 不覆盖", r)
    r = raises(safe_fs.UnsafePath, safe_fs.copy_file_beneath, ws, "link.txt", os.path.join(td, "out", "l.txt"))
    ok(r is True and not os.path.exists(os.path.join(td, "out", "l.txt")), "拷贝符号链接 → 拒绝且不落文件", r)


def test_roots(td):
    print("== roots")
    saved = os.environ.pop(roots.ENV_WORKSPACE, None)
    try:
        ok(roots.workspace() is None, "没设 ACCEL_WORKSPACE → 旧模式 None")
        ok(roots.runs_root() == os.path.join(roots.PLATFORM_ROOT, "out", "runs"), "旧模式运行目录根 = <平台根>/out/runs", roots.runs_root())
        ok(roots.PLATFORM_ROOT == os.path.realpath(ROOT), "平台根由文件位置决定", roots.PLATFORM_ROOT)

        os.environ[roots.ENV_WORKSPACE] = "relative/path"
        r = raises(roots.RootsError, roots.workspace)
        ok(r is True, "工作区必须是绝对路径", r)
        os.environ[roots.ENV_WORKSPACE] = os.path.join(td, "nope")
        r = raises(roots.RootsError, roots.workspace)
        ok(r is True, "工作区不是目录 → 拒绝", r)
        os.environ[roots.ENV_WORKSPACE] = roots.PLATFORM_ROOT
        ok(roots.workspace() is None, "工作区就是平台根 → 当旧模式")

        ws = os.path.join(td, "roots_ws")
        os.makedirs(os.path.join(ws, "runs"))
        os.environ[roots.ENV_WORKSPACE] = ws
        real = os.path.realpath(ws)
        ok(roots.workspace() == real, "工作区模式返回真实路径")
        ok(roots.runs_root() == os.path.join(real, "runs"), "工作区模式运行目录根 = <工作区>/runs")
        ok(roots.photonics_out() == os.path.join(real, "runs", "photonics"), "photonics_out 缺省落工作区 runs/photonics")
        os.environ[roots.ENV_PHOTONICS_OUT] = "/x/y"
        ok(roots.photonics_out() == "/x/y", "ACCEL_PHOTONICS_OUT 优先")
        del os.environ[roots.ENV_PHOTONICS_OUT]
        ok(roots.rel(os.path.join(ws, "runs", "r1")) == os.path.abspath(os.path.join(ws, "runs", "r1")), "工作区里的路径记绝对路径")
        ok(roots.rel(os.path.join(roots.PLATFORM_ROOT, "pic", "x")) == os.path.join("pic", "x"), "平台树里的路径记相对路径")
        ok(roots.resolve(roots.PLATFORM_ROOT, "/abs/file") == "/abs/file", "resolve 对绝对路径原样返回")
        other = os.path.join(td, "fixture")
        ok(roots.resolve(other, "a/b.json") == os.path.join(other, "a", "b.json"), "root 不是平台根 → 原样拼接")

        # check_run_path / write_run_file：工作区里的运行路径不得经符号链接
        run = os.path.join(real, "runs", "r1")
        os.makedirs(run)
        roots.check_run_path(run)
        roots.check_run_path(os.path.join(run, "not-yet", "deeper"))
        ok(True, "check_run_path：正常目录与尚不存在的下级通过")
        target = os.path.join(td, "elsewhere")
        os.makedirs(target)
        os.symlink(target, os.path.join(real, "runs", "evil"))
        r = raises(roots.RootsError, roots.check_run_path, os.path.join(real, "runs", "evil", "stage"))
        ok(r is True, "运行路径含符号链接 → 拒绝", r)
        put(os.path.join(run, "plain.txt"), "p")
        r = raises(roots.RootsError, roots.check_run_path, os.path.join(run, "plain.txt", "sub"))
        ok(r is True, "运行路径中间一级不是目录 → 拒绝", r)
        roots.write_run_file(os.path.join(run, "cfg.json"), '{"a": 1}')
        ok(open(os.path.join(run, "cfg.json"), encoding="utf-8").read() == '{"a": 1}', "write_run_file 写文本")
        secret = os.path.join(td, "secret.txt")
        put(secret, "keep")
        os.symlink(secret, os.path.join(run, "cfg-link.json"))
        r = raises(roots.RootsError, roots.write_run_file, os.path.join(run, "cfg-link.json"), "overwritten")
        ok(r is True and open(secret).read() == "keep", "目标被事先放成符号链接 → 拒绝，不写穿", r)

        # read_run_input：逐级不跟随链接
        put(os.path.join(run, "in", "x.json"), '{"k": 1}')
        data, base, rel = roots.read_run_input(run, "in/x.json", 1024)
        ok(data == b'{"k": 1}' and base == real and rel == "runs/r1/in/x.json", "read_run_input 读运行目录里的文件", (base, rel))
        os.symlink(secret, os.path.join(run, "in", "l.json"))
        r = raises(roots.RootsError, roots.read_run_input, run, "in/l.json", 1024)
        ok(r is True, "read_run_input 拒绝符号链接", r)
        r = raises(roots.RootsError, roots.read_run_input, run, "in/x.json", 3)
        ok(r is True, "read_run_input 超限 → 拒绝", r)
        r = raises(roots.RootsError, roots.read_run_input, run, "/etc/passwd", 1024)
        ok(r is True, "read_run_input 拒绝绝对路径", r)
        r = raises(roots.RootsError, roots.read_run_input, os.path.join(real, "elsewhere"), "x", 1024)
        ok(r is True, "运行目录不在 runs/ 下 → 拒绝", r)
        r = raises(FileNotFoundError, roots.read_run_input, run, "in/missing.json", 1024)
        ok(r is True, "文件不存在 → FileNotFoundError", r)

        ok(roots.run_dir("r1") == os.path.join(real, "runs", "r1"), "run_dir 拼运行目录")
        for badid in ("", "../x", "a/b", "photonics", ".hidden", "x" * 65):
            r = raises(roots.RootsError, roots.run_dir, badid)
            ok(r is True, "run_dir 拒绝不合规的运行号 %r" % badid, r)
    finally:
        os.environ.pop(roots.ENV_WORKSPACE, None)
        os.environ.pop(roots.ENV_PHOTONICS_OUT, None)
        if saved is not None:
            os.environ[roots.ENV_WORKSPACE] = saved

    t = datetime.datetime(2026, 12, 24, 8, 30, 5, tzinfo=datetime.timezone.utc)
    ok(roots.new_run_id("Ring Test!", now=t) == "20261224-083005-ring-test", "new_run_id 格式与名字规整", roots.new_run_id("Ring Test!", now=t))
    ok(roots.new_run_id("", now=t) == "20261224-083005-run", "new_run_id 空名字 → run")
    ok(roots.new_run_id("中文", now=t) == "20261224-083005-run", "new_run_id 非 ASCII 名字 → run")
    long_id = roots.new_run_id("a" * 100, now=t)
    ok(roots.RUN_ID_RE.match(long_id) and len(long_id) <= 64, "new_run_id 长名字截断后仍是合法运行号", long_id)


def test_runlog(td):
    print("== runlog")
    p = os.path.join(td, "j.json")
    runlog.write_json(p, {"k": "中文", "n": [1, 2]})
    ok(runlog.read_json(p) == {"k": "中文", "n": [1, 2]} and not os.path.exists(p + ".tmp"), "write_json 原子写、读回一致、不留 .tmp")
    ok("中文" in open(p, encoding="utf-8").read(), "write_json 不转义中文")
    ok(runlog.read_json(os.path.join(td, "none.json"), default="d") == "d", "read_json 缺文件 → default")
    put(os.path.join(td, "broken.json"), "{not json")
    ok(runlog.read_json(os.path.join(td, "broken.json")) is None, "read_json 坏 JSON → None")

    ok(runlog.stage_usable({"status": "ok"}), "stage_usable：ok 且未标 incomplete")
    ok(not runlog.stage_usable({"status": "ok", "incomplete": True}), "stage_usable：incomplete 不算")
    ok(not runlog.stage_usable({"status": "failed"}) and not runlog.stage_usable(None) and not runlog.stage_usable([]), "stage_usable：失败 / 非 dict 不算")

    sha = "a" * 64
    env = {runlog.INPUT_SHA_ENV: json.dumps({"siepic_drc": sha})}
    ok(runlog.tool_input_sha("siepic_drc", env) == sha, "tool_input_sha 取到本环节哈希")
    ok(runlog.tool_input_sha("other", env) is None, "tool_input_sha 没给本环节 → None")
    ok(runlog.tool_input_sha("x", {}) is None, "tool_input_sha 没设变量 → None")
    for name, val in (("非 JSON", "nope"), ("非对象", "[1]"), ("哈希太短", json.dumps({"x": "abc"})), ("大写哈希", json.dumps({"x": "A" * 64}))):
        r = raises(ValueError, runlog.tool_input_sha, "x", {runlog.INPUT_SHA_ENV: val})
        ok(r is True, "tool_input_sha 变量不合格（%s）→ ValueError" % name, r)

    ok(isinstance(runlog.now(), str) and runlog.now().endswith("+00:00"), "now() 是 UTC ISO 时间")
    ok(runlog.registered("no_such_stage") is None, "registered：未登记的环节 → None")
    reg = runlog.registered("siepic_drc")
    ok(reg is not None and reg["id"] == "siepic_drc", "registered：siepic_drc 在注册表里")

    # preflight：必选输入（版图）缺 → 不满足；用 param 直给 → 满足
    run = os.path.join(td, "run1")
    os.makedirs(run)
    pf = runlog.preflight(run, "siepic_drc")
    ok(pf is not None and not pf["ok"] and pf["missing"] and pf["missing"][0]["kind"] == "siepic_layout", "preflight：缺版图 → 不满足并指出缺 siepic_layout", pf)
    ok("hint" in pf["missing"][0] and "gds" in pf["missing"][0]["hint"], "preflight：提示里有可用的直给参数 gds")
    pf = runlog.preflight(run, "siepic_drc", params={"gds": "x.gds"})
    ok(pf["ok"] and pf["missing"] == [], "preflight：gds 参数直给 → 满足", pf)
    ok(runlog.preflight(run, "no_such_stage") is None, "preflight：未登记环节 → None")

    # 上游产物：只认 status=ok 且带 outputs 的环节；多环节产出同一 kind 取最后结束的
    put(os.path.join(run, "a_stage", "f.txt"), "1")
    runlog.write_json(os.path.join(run, "a_stage", "stage.json"),
                      {"status": "ok", "finished": "2026-01-01T00:00:00+00:00", "outputs": [{"kind": "siepic_layout", "file": "f.txt"}]})
    put(os.path.join(run, "b_stage", "g.txt"), "2")
    runlog.write_json(os.path.join(run, "b_stage", "stage.json"),
                      {"status": "ok", "finished": "2026-02-01T00:00:00+00:00", "outputs": [{"kind": "siepic_layout", "file": "g.txt"}]})
    put(os.path.join(run, "c_stage", "h.txt"), "3")
    runlog.write_json(os.path.join(run, "c_stage", "stage.json"),
                      {"status": "failed", "finished": "2026-03-01T00:00:00+00:00", "outputs": [{"kind": "siepic_layout", "file": "h.txt"}]})
    put(os.path.join(run, "d_stage", "i.txt"), "4")
    runlog.write_json(os.path.join(run, "d_stage", "stage.json"),
                      {"status": "ok", "incomplete": True, "finished": "2026-04-01T00:00:00+00:00", "outputs": [{"kind": "siepic_layout", "file": "i.txt"}]})
    up = runlog.upstream_outputs(run)
    ok(up == {"siepic_layout": ("b_stage", ["g.txt"])}, "upstream_outputs：忽略失败 / 半截产物，同 kind 取最后结束的", up)
    ok(runlog.upstream_outputs(run, exclude="b_stage") == {"siepic_layout": ("a_stage", ["f.txt"])}, "upstream_outputs：exclude 排除自己")
    ok(runlog.upstream_outputs(os.path.join(td, "no_run")) == {}, "upstream_outputs：运行目录不存在 → 空")
    pf = runlog.preflight(run, "siepic_drc")
    ok(pf["ok"] and pf["inputs_consumed"] and pf["inputs_consumed"][0]["stage"] == "b_stage"
       and len(pf["inputs_consumed"][0]["sha256"]) == 64, "preflight：上游产物满足输入，并记下消费的环节与 sha256", pf)
    pf2 = runlog.preflight(run, "siepic_drc", params={"gds": "x.gds"})
    ok(pf2["ok"] and pf2["inputs_consumed"] == [], "preflight：参数直给顶替上游时不记消费", pf2)
    dec = runlog.declared_outputs(os.path.join(td, "run1", "none"), "siepic_drc")
    ok(dec == [], "declared_outputs：没落盘的输出不列", dec)
    ok(runlog.declared_outputs(run, "no_such_stage") is None, "declared_outputs：未登记环节 → None")


def main():
    with tempfile.TemporaryDirectory() as td:
        test_safe_fs(td)
        test_roots(td)
        test_runlog(td)
    if bad:
        print("ce_core_common: %d / %d 项失败" % (bad, total))
        return 1
    print("ce_core_common: %d 项全部通过" % total)
    return 0


if __name__ == "__main__":
    sys.exit(main())
