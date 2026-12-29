#!/usr/bin/env python3
"""光子最小 floorplan（pic/common/floorplan.py，设计 docs/design/ce-physical-design-and-pdk-layout.md §5）。

追溯（验收项 → 用例）：
  单测：参数校验（未知字段 / 重名 / 越界数 / 非网格 / 旋转 / 缺 PDK 条目 / 无框 PDK / pitch 冲突）                  test_validate
  单测：GC 间距计算（沿 y、间距 = profile 127 µm；旋转后 bbox；违规规则：越框 / 重叠 / 间距过小 / 间距不符 / 不共线）  test_geometry
  siepic-ebeam 下输出 GDS 过 siepic_drc，GC 间距与 profile 一致；json 含框 / 摆放 / GC 阵列 / profile_digest           test_real_build_drc
  故意错位（GC 间距不对）/ 越框反例被检出：构建拒绝、--allow-violations 写出后 check_gds 与 siepic_drc 都检出          test_real_counterexamples
纯逻辑用例宿主机直接跑；真构建要 photonic-analog 镜像（/photonics/venv 里有 gdsfactory / klayout / SiEPIC）与 /pdk/siepic-ebeam，没有则 SKIP：
    python3 test/common/photonic_floorplan.py
"""
import copy
import json
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "pic", "common"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
import floorplan as FP  # noqa: E402
import pdk_layout_profile as PLP  # noqa: E402

VENV_PY = "/photonics/venv/bin/python"
PDK_DIR = os.environ.get("EPDA_SIEPIC_PDK_DIR", "/pdk/siepic-ebeam")
_BAD = []
_TMP = []


class Skip(Exception):
    pass


def ok(cond, name, why=""):
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)[:600]))
    if not cond:
        _BAD.append(name)


def tmp():
    d = tempfile.mkdtemp(prefix="fp_t_", dir=os.environ.get("TMPDIR"))
    _TMP.append(d)
    return d


GOOD = {"chip": "chip1", "pdk": "siepic-ebeam", "devices": [{"name": "y1", "cell": "ebeam_y_1550", "x_um": 200, "y_um": 100, "rotation": 0}],
        "gc_array": {"n": 3, "x_um": 60, "y0_um": 40}}


def rejects(spec, code=None):
    try:
        FP.validate_spec(spec)
    except FP.FloorplanError as e:
        return code is None or e.code == code
    return False


def mod(**kw):
    s = copy.deepcopy(GOOD)
    s.update(kw)
    return s


# ---------------------------------------------------------------- 单测

def test_validate():
    print("== 参数校验")
    v = FP.validate_spec(GOOD)
    ok(v["frame_um"] == [605.0, 410.0] and v["pitch_um"] == 127.0 and v["min_spacing_um"] == 60.0 and v["axis"] == "y" and v["gc_cell"] == "GC_TE_1550_8degOxide_BB",
       "框 / GC 间距 / 轴 / GC 单元取自 profile", v)
    ok(v["profile_digest"] == PLP.digest("siepic-ebeam"), "profile_digest 与 profile 一致")
    ok(rejects(mod(extra=1)), "未知字段拒绝")
    ok(rejects(mod(chip="../x")) and rejects(mod(chip="")) and rejects({}), "chip 名非法 / 缺失拒绝")
    ok(rejects(mod(pdk="gdsfactory-generic"), "no_chip_frame"), "无芯片框的 PDK 拒绝（不回退写死值）")
    ok(rejects(mod(pdk="sky130A"), "no_chip_frame"), "电子 PDK 拒绝")
    ok(rejects(mod(pdk="nope"), "profile"), "没有 profile 条目拒绝")
    d = lambda **k: mod(devices=[dict(GOOD["devices"][0], **k)])  # noqa: E731
    ok(rejects(d(x_um=100.003), "off_grid") and rejects(d(y_um=0.0001), "off_grid"), "非网格位置拒绝")
    ok(not rejects(d(x_um=100.005)), "5 nm 网格上的位置通过")
    ok(rejects(d(rotation=45)) and rejects(d(rotation=True)) and rejects(d(rotation="90")), "旋转只取 0/90/180/270")
    ok(rejects(d(x_um=float("nan"))) and rejects(d(x_um=1e308)) and rejects(d(x_um="1")) and rejects(d(x_um=True)), "NaN / 超限 / 非数字位置拒绝")
    ok(rejects(d(name="GC1")) and rejects(d(name="a b")) and rejects(d(foo=1)), "保留名 / 非法名 / 未知字段拒绝")
    ok(rejects(mod(devices=[GOOD["devices"][0], GOOD["devices"][0]])), "器件重名拒绝")
    g = lambda **k: mod(gc_array=dict(GOOD["gc_array"], **k))  # noqa: E731
    ok(rejects(g(n=0)) and rejects(g(n=1.5)) and rejects(g(n=True)) and rejects(g(n=10 ** 6)), "GC 个数必须是 1..上限 的整数")
    ok(rejects(g(pitch_um=100), "pitch_conflict") and not rejects(g(pitch_um=127)), "pitch 只能等于 profile 值")
    ok(rejects(g(x_um=20.001), "off_grid"), "GC 起点非网格拒绝")
    ok(rejects(mod(grid_um=0.0005)) and rejects(mod(grid_um=0.3)), "grid_um 必须是 nm 整数倍且整除 1 µm")
    ok(rejects(mod(gc_array=5)) and rejects(mod(devices={})), "gc_array / devices 类型错误拒绝")
    ok(FP.validate_spec(mod(gc_array=None))["gc_array"] is None, "没有 GC 阵列也可（只摆器件）")


def test_geometry():
    print("== GC 间距计算与检查")
    p = FP.gc_positions(4, 20, 40, 127)
    ok(p == [(20, 40), (20, 167), (20, 294), (20, 421)], "沿 y 间距 127", p)
    ok(FP.gc_positions(2, 20, 40, 127, "x") == [(20, 40), (147, 40)], "沿 x 排")
    ok(abs(FP.gc_positions(3, 0, 0.1, 127)[2][1] - 254.1) < 1e-9, "浮点不累积误差")
    ok(FP.rotate_bbox([0, 0, 10, 4], 90) == [-4, 0, 0, 10] and FP.rotate_bbox([0, 0, 10, 4], 180) == [-10, -4, 0, 0] and FP.rotate_bbox([0, 0, 10, 4], 270) == [0, -10, 4, 0],
       "bbox 旋转")
    ok(FP.placed_bbox([0, 0, 10, 4], 90, 100, 50) == [96, 50, 100, 60], "旋转 + 平移")
    fr = [0, 0, 605, 410]
    gc = lambda pos: {"pitch_um": 127, "min_spacing_um": 60, "positions": pos}  # noqa: E731
    ok(FP.check_layout(fr, [], gc(p[:3])) == [], "间距 = profile -> 通过")
    r = [x["rule"] for x in FP.check_layout(fr, [], gc([(20, 40), (20, 150)]))]
    ok(r == ["gc_pitch_mismatch"], "间距 110（≥ 最小 60、≠ 127）-> pitch_mismatch", r)
    r = [x["rule"] for x in FP.check_layout(fr, [], gc([(20, 40), (20, 90)]))]
    ok(r == ["gc_spacing_below_min"], "间距 50 < 60 -> below_min", r)
    r = [x["rule"] for x in FP.check_layout(fr, [], gc([(20, 40), (25, 167)]))]
    ok(r == ["gc_not_collinear"], "GC 不在同一条线上", r)
    r = [x["rule"] for x in FP.check_layout(fr, [{"name": "a", "bbox": [590, 100, 610, 120]}], None)]
    ok(r == ["out_of_frame"], "越框（右边界）", r)
    ok([x["rule"] for x in FP.check_layout(fr, [{"name": "a", "bbox": [0, 0, 10, 10]}], None)] == [], "贴边不算越框")
    ok([x["rule"] for x in FP.check_layout(fr, [{"name": "a", "bbox": [-0.01, 0, 10, 10]}], None)] == ["out_of_frame"], "越出 10 nm 也检出")
    r = [x["rule"] for x in FP.check_layout(fr, [{"name": "a", "bbox": [0, 0, 10, 10]}, {"name": "b", "bbox": [5, 5, 20, 20]}], None)]
    ok(r == ["overlap"], "重叠", r)
    ok(FP.check_layout(fr, [{"name": "a", "bbox": [0, 0, 10, 10]}, {"name": "b", "bbox": [10, 0, 20, 10]}], None) == [], "相邻不重叠")
    # 乱序输入也按坐标排序后算间距
    ok(FP.check_layout(fr, [], gc([(20, 294), (20, 40), (20, 167)])) == [], "乱序 GC 位置不影响间距判定")


# ---------------------------------------------------------------- 真构建（photonic-analog 镜像）

def test_write_atomic():
    d = tmp()
    p = os.path.join(d, "chip.json")
    FP.write_atomic(p, {"a": 1})
    ok(json.load(open(p)) == {"a": 1}, "原子写：写出的 JSON 可读")
    try:
        FP.write_atomic(p, {"a": 2, "b": object()})   # 序列化到一半失败
    except TypeError:
        pass
    ok(json.load(open(p)) == {"a": 1}, "原子写：写到一半失败时旧文件保持原样")
    ok(os.listdir(d) == ["chip.json"], "原子写：不留临时文件", os.listdir(d))


def test_default_pdk_root():
    print("== EBeam 库的缺省目录")
    import siepic_ebeam_lib as L
    old = {k: os.environ.pop(k) for k in (L.PDK_MOUNT_ENV,) if k in os.environ}
    repo, mount, path = L.REPO, L.PDK_MOUNT_DEFAULT, list(sys.path)
    try:
        d = tmp()
        pkg = os.path.join(d, "site", "siepic_ebeam_pdk")
        os.makedirs(os.path.join(pkg, "gds", "EBeam"))
        open(os.path.join(pkg, "__init__.py"), "w").close()
        sys.path.insert(0, os.path.join(d, "site"))
        L.REPO, L.PDK_MOUNT_DEFAULT = d, os.path.join(d, "no-mount")
        ok(L.default_root() == pkg, "开源版（无登记表、无挂载点）：用装好的 siepic_ebeam_pdk", L.default_root())
        os.makedirs(os.path.join(d, "scripts", "common", "sandbox"))
        open(os.path.join(d, "scripts", "common", "sandbox", "pdk_registry.json"), "w").close()
        ok(L.default_root() == L.PDK_MOUNT_DEFAULT, "有登记表：只认挂载点")
        os.environ[L.PDK_MOUNT_ENV] = "/x"
        ok(L.default_root() == "/x", "环境变量优先")
    finally:
        os.environ.pop(L.PDK_MOUNT_ENV, None)
        os.environ.update(old)
        L.REPO, L.PDK_MOUNT_DEFAULT, sys.path[:] = repo, mount, path


def _real_ok():
    if not (os.path.isfile(VENV_PY) and os.path.isdir(os.path.join(PDK_DIR, "gds", "EBeam"))):
        raise Skip("要在 photonic-analog 镜像里跑（%s 与 %s 都要有）" % (VENV_PY, PDK_DIR))
    r = subprocess.run([VENV_PY, "-c", "import gdsfactory, klayout.db, siepic_ebeam_pdk, SiEPIC"], capture_output=True, text=True)
    if r.returncode:
        raise Skip("镜像里 gdsfactory / SiEPIC 不可 import：%s" % r.stderr[-200:])


def _fp(args, **kw):
    env = dict(os.environ, PYTHONNOUSERSITE="1", EPDA_SIEPIC_PDK_DIR=PDK_DIR)
    return subprocess.run([VENV_PY, os.path.join(ROOT, "pic", "common", "floorplan.py")] + args, capture_output=True, text=True, cwd=ROOT, env=env, **kw)


def _spec(d, spec, name="spec.json"):
    p = os.path.join(d, name)
    json.dump(spec, open(p, "w"))
    return p


def _stage_json(run, stage):
    return json.load(open(os.path.join(run, stage, "stage.json")))


def test_real_build_drc():
    print("== 真构建 + siepic_drc")
    _real_ok()
    run = tmp()
    spec = mod(devices=[{"name": "y1", "cell": "ebeam_y_1550", "x_um": 200, "y_um": 100, "rotation": 0},
                        {"name": "y2", "cell": "ebeam_y_1550", "x_um": 300, "y_um": 100, "rotation": 90}], gc_array={"n": 3, "x_um": 60, "y0_um": 40})
    r = _fp(["build", _spec(run, spec), "--out", run, "--drc"])
    ok(r.returncode == 0, "build --drc 退出码 0", r.stdout[-300:] + r.stderr[-600:])
    ok(r.stdout.startswith("{") and json.loads(r.stdout.splitlines()[0])["chip"] == "chip1", "stdout 以结果 JSON 开头（库的导入横幅不能混进来：界面按它判断有没有结果）", r.stdout[:300])
    j = os.path.join(run, "floorplan", "chip1.json")
    ok("Waveguide" in open(os.path.join(run, "floorplan", "chip1.lyp"), encoding="utf-8").read(), ".lyp 带 EBeam 层名")
    ok(os.path.isfile(j) and os.path.isfile(os.path.join(run, "floorplan", "chip1.gds")), "产出 floorplan/chip1.json 与 .gds")
    ok(sorted(n for n in os.listdir(os.path.join(run, "floorplan"))) == ["chip1.gds", "chip1.json", "chip1.lyp"], "版图旁有 .lyp；原子写：目录里没有临时文件", os.listdir(os.path.join(run, "floorplan")))
    d = json.load(open(j))
    ok(d["schema"] == "floorplan/1" and d["profile_digest"] == PLP.digest("siepic-ebeam") and d["frame"]["size_um"] == [605.0, 410.0], "json：schema / profile_digest / 框", d.get("frame"))
    ok([p["name"] for p in d["placements"]] == ["y1", "y2"] and d["placements"][1]["rotation"] == 90 and len(d["placements"][0]["bbox_um"]) == 4, "json：摆放列表")
    ok(d["gc_array"]["positions_um"] == [[60, 40], [60, 167], [60, 294]] and d["gc_array"]["pitch_um"] == 127, "json：GC 阵列与 profile 间距一致", d["gc_array"])
    ok(d["checks"]["ok"] and d["checks"]["violations"] == [] and len(d["gds"]["sha256"]) == 64, "json：检查通过、记 GDS sha256")
    sj = _stage_json(run, "siepic_drc")
    ok(sj["status"] == "ok" and sj["metrics"]["verdict"] == "pass" and sj["metrics"]["violations_total"] == 0, "siepic_drc 0 违规", sj["metrics"])
    c = _fp(["check", os.path.join(run, "floorplan", "chip1.gds")])
    ok(c.returncode == 0, "check_gds 直接读 GDS 通过", c.stdout[-300:] + c.stderr[-300:])
    o2, o3 = tmp(), tmp()
    r2, r3 = _fp(["build", _spec(run, spec), "--out", o2]), _fp(["build", _spec(run, spec), "--out", o3])
    ok(r2.returncode == 0 and r3.returncode == 0 and open(os.path.join(o2, "floorplan", "chip1.json")).read() == open(os.path.join(o3, "floorplan", "chip1.json")).read(),
       "同一 spec 两次构建的 json 逐字节相同（含 GDS sha256）", r2.stderr[-300:])
    rv = _fp(["build", _spec(run, spec), "--out", tmp(), "--verify"])
    ok(rv.returncode in (0, 1, 2) and "verify" in rv.stdout + rv.stderr, "build --verify 一键跑起 siepic_verify（EBeam 的 verify 只认 SiEPIC 波导、对 gdsfactory 摆的 GC 报什么不在这里判）", rv.stdout[-200:] + rv.stderr[-300:])


def test_real_counterexamples():
    print("== 反例：错位 / 越框")
    _real_ok()
    base = tmp()
    # 1) GC 间距不对：构建直接拒绝
    bad_gc = mod(gc_array={"n": 3, "x_um": 60, "y0_um": 40})
    # 间距只能来自 profile：用 --allow-violations 无法造出错位，所以手工把 GDS 里第 2 个 GC 挪 30 µm
    ok_run = tmp()
    r = _fp(["build", _spec(ok_run, bad_gc), "--out", ok_run])
    ok(r.returncode == 0, "基准版图构建成功", r.stderr[-300:])
    gds = os.path.join(ok_run, "floorplan", "chip1.gds")
    code = ("import sys, klayout.db as k\nly = k.Layout(); ly.read(sys.argv[1]); top = ly.top_cells()[0]\n"
            "gcs = [i for i in top.each_inst() if i.cell.name.startswith('GC_TE')]\n"
            "gcs.sort(key=lambda i: i.dcplx_trans.disp.y)\n"
            "i = gcs[1]; t = i.dcplx_trans; i.dcplx_trans = k.DCplxTrans(t.mag, t.angle, t.is_mirror(), k.DVector(t.disp.x, t.disp.y - 30))\n"
            "ly.write(sys.argv[2])\n")
    shifted = os.path.join(base, "gc_shift.gds")
    s = subprocess.run([VENV_PY, "-c", code, gds, shifted], capture_output=True, text=True, env=dict(os.environ, PYTHONNOUSERSITE="1"))
    ok(s.returncode == 0 and os.path.isfile(shifted), "造反例：把第 2 个 GC 挪 30 µm", s.stderr[-300:])
    c = _fp(["check", shifted])
    rules = sorted({v["rule"] for v in json.loads(c.stdout)["violations"]}) if c.stdout.strip() else []
    ok(c.returncode == 2 and "gc_pitch_mismatch" in rules or "gc_spacing_below_min" in rules, "check_gds 检出 GC 间距错位", c.stdout[-500:] + c.stderr[-200:])
    # 2) 越框：构建拒绝；--allow-violations 写出后 siepic_drc 的 Boundary 与 json 都检出
    # 上游 DRC 的 Boundary 规则是 Si.outside(FLOORPLAN)：只报“整块在框外”的形状，压框线的不报（这类由 floorplan 自己的 out_of_frame 检出，见下面的半越框例）
    half = mod(devices=[{"name": "y1", "cell": "ebeam_y_1550", "x_um": 600, "y_um": 100, "rotation": 0}], gc_array=None)
    r = _fp(["build", _spec(base, half, "half.json"), "--out", tmp()])
    ok(r.returncode == 2 and "out_of_frame" in r.stderr, "压框线的器件：构建拒绝并点名 out_of_frame", r.stderr[-300:])
    out_of = mod(devices=[{"name": "y1", "cell": "ebeam_y_1550", "x_um": 800, "y_um": 100, "rotation": 0}], gc_array=None)
    sp = _spec(base, out_of, "oof.json")
    r = _fp(["build", sp, "--out", tmp()])
    ok(r.returncode == 2 and '"violations"' in r.stderr and "out_of_frame" in r.stderr, "越框：构建拒绝并点名 out_of_frame", r.stderr[-400:])
    run = tmp()
    r = _fp(["build", sp, "--out", run, "--allow-violations", "--drc"])
    d = json.load(open(os.path.join(run, "floorplan", "chip1.json")))
    ok(not d["checks"]["ok"] and d["checks"]["violations"][0]["rule"] == "out_of_frame", "--allow-violations：json 记 out_of_frame", d["checks"])
    sj = _stage_json(run, "siepic_drc")
    by = {x["rule"]: x["count"] for x in sj["metrics"].get("by_rule", [])}
    ok(sj["metrics"]["verdict"] == "fail" and by.get("Boundary", 0) > 0, "siepic_drc 报 Boundary 违规", sj["metrics"])
    c = _fp(["check", os.path.join(run, "floorplan", "chip1.gds")])
    ok(c.returncode == 2 and "out_of_frame" in c.stdout, "check_gds 检出越框", c.stdout[-400:])
    # 3) 重叠 + 非网格 + 未知单元
    ov = mod(devices=[{"name": "a", "cell": "ebeam_y_1550", "x_um": 100, "y_um": 100}, {"name": "b", "cell": "ebeam_y_1550", "x_um": 105, "y_um": 100}], gc_array=None)
    r = _fp(["build", _spec(base, ov, "ov.json"), "--out", tmp()])
    ok(r.returncode == 2 and "overlap" in r.stderr, "器件重叠被拒", r.stderr[-300:])
    uc = mod(devices=[{"name": "a", "cell": "no_such_cell", "x_um": 100, "y_um": 100}], gc_array=None)
    r = _fp(["build", _spec(base, uc, "uc.json"), "--out", tmp()])
    ok(r.returncode == 2 and "unknown_cell" in r.stderr, "库里没有的单元被拒", r.stderr[-300:])
    ng = mod(devices=[{"name": "a", "cell": "ebeam_y_1550", "x_um": 100.003, "y_um": 100}], gc_array=None)
    r = _fp(["build", _spec(base, ng, "ng.json"), "--out", tmp()])
    ok(r.returncode == 2 and "off_grid" in r.stderr, "非网格位置被拒", r.stderr[-300:])


def main():
    for t in (test_validate, test_geometry, test_write_atomic, test_default_pdk_root, test_real_build_drc, test_real_counterexamples):
        try:
            t()
        except Skip as e:
            print("  [SKIP] %s：%s" % (t.__name__, e))
        except Exception as e:  # noqa: BLE001
            import traceback
            traceback.print_exc()
            ok(False, "%s 抛异常" % t.__name__, e)
    for d in _TMP:
        shutil.rmtree(d, ignore_errors=True)
    print("\nALL OK" if not _BAD else "\nFAILED: %d\n  %s" % (len(_BAD), "\n  ".join(_BAD)))
    return 1 if _BAD else 0


if __name__ == "__main__":
    sys.exit(main())
