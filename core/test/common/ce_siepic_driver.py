#!/usr/bin/env python3
"""SiEPIC 环节驱动的离线单测：不需要 klayout / SiEPIC（那些由 ce_ring_smoke.py 真跑）。

    python3 test/common/ce_siepic_driver.py

断言：
  1. 驱动与 runner 公共层不 import klayout / pya / SiEPIC / opics（GPL 边界：驱动只经文件与子进程）；
  2. 四个环节的命令行解析与注册表 params_schema 声明的 flag 一一对得上（注册表写了的 flag 驱动都认，必填项一致）；
  3. 注册表里四个环节的命令指向存在的入口脚本，入口只做一件事（交给 driver.main）；
  4. runner 公共层 rt.main 的退出码与结果文件约定：成功 0、用户可理解的失败 3、自身出错 1，错误结果都带 code / message；
  5. 版图层映射表 pdk_layer_maps.json 是合法 JSON，结构完整。
只要标准库，秒级。没有 SKIP。退出码：0 全过；1 有断言不过。
"""
import json
import os
import re
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SIEPIC = os.path.join(ROOT, "pic", "common", "siepic")
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
sys.path.insert(0, SIEPIC)
import flow_stages as FS  # noqa: E402

bad = 0
total = 0
STAGES = ("siepic_drc", "siepic_verify", "siepic_netlist", "siepic_sim")


def ok(cond, name, why=""):
    global bad, total
    total += 1
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)))
    bad += not cond


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return f.read()


def test_boundary():
    print("== GPL 边界")
    pat = re.compile(r"^\s*(import|from)\s+(pya|klayout|SiEPIC|siepic|siepic_ebeam_pdk|opics)\b", re.M)
    for rel in ("pic/common/siepic/driver.py",) + tuple("pic/common/%s.py" % s for s in STAGES):
        ok(not pat.search(read(rel)), "%s 没有 import pya / klayout / SiEPIC / opics" % rel)
    import driver  # noqa: F401
    heavy = [m for m in ("pya", "klayout", "SiEPIC", "siepic_ebeam_pdk", "opics") if m in sys.modules]
    ok(not heavy, "import driver 不会带进 klayout / SiEPIC", heavy)


def test_registry_vs_parser():
    print("== 注册表 ↔ 命令行")
    import driver
    doc = FS.load_doc()
    by = {s["id"]: s for s in doc["stages"]}
    for st in STAGES:
        reg = by.get(st)
        ok(reg is not None, "%s 已登记" % st)
        if reg is None:
            continue
        ap = driver.parser(st)
        opts = {o: a for a in ap._actions for o in a.option_strings}
        ok("--run" in opts and opts["--run"].required, "%s 解析器要求 --run" % st)
        schema = reg.get("params_schema", {}).get("params", {})
        flags = {p["flag"]: n for n, p in schema.items() if "flag" in p}
        missing = [f for f in flags if f not in opts]
        ok(not missing, "%s：注册表声明的 flag 驱动都认" % st, missing)
        for f, n in flags.items():
            if f in opts and schema[n].get("type") == "integer":
                ok(opts[f].type is int, "%s 的 %s 在注册表是整数，驱动按 int 解析" % (st, f), opts[f].type)
        # 用户给的必选输入（没有上游环节可取）对应一个必填 flag；上游环节产出的输入（如网表）可缺省取上游，flag 非必填
        for i in reg["inputs"]:
            if i["need"] == "required" and "param" in i and doc["artifacts"][i["kind"]]["origin"] == "user":
                f = schema[i["param"]]["flag"]
                ok(f in opts and opts[f].required, "%s：必选输入 %s 对应必填 %s" % (st, i["kind"], f))
        script = "pic/common/%s.py" % st
        ok(script in reg["command"] and os.path.isfile(os.path.join(ROOT, script)), "%s 的命令指向存在的入口 %s" % (st, script), reg["command"])
        ok('driver.main("%s")' % st in read(script), "%s 入口把自己的环节 id 交给 driver.main" % st)

    a = driver.parser("siepic_drc").parse_args(["--run", "r", "--gds", "x.gds", "--offprocess-cells", "A,B"])
    ok(a.run == "r" and a.gds == "x.gds" and a.offprocess_cells == "A,B" and a.timeout_s == 600, "drc 解析：缺省超时 600 s")
    a = driver.parser("siepic_sim").parse_args(["--run", "r", "--lambda-min-nm", "1500.5", "--n-points", "2000"])
    ok(a.lambda_min_nm == 1500.5 and a.n_points == 2000 and a.netlist is None, "sim 解析：波长按浮点、点数按整数、网表缺省 None")
    try:
        driver.parser("siepic_verify").parse_args(["--run", "r"])
        ok(False, "verify 缺 --gds 应被拒")
    except SystemExit as e:
        ok(e.code == 2, "verify 缺 --gds → 解析器退出码 2", e.code)
    ok(driver._sha256_bytes(b"abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "_sha256_bytes 与标准向量一致")
    r = driver.Rejected("m", code="c")
    ok(r.code == "c" and driver.Rejected("m").code == "rejected", "Rejected 带 code，缺省 rejected")


def test_rt_main():
    print("== runner 公共层 rt.main")
    import rt

    def run(fn):
        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, "res.json")
            saved = sys.argv
            sys.argv = ["x", json.dumps({"result": out, "k": 7})]
            try:
                code = rt.main(fn)
            finally:
                sys.argv = saved
            with open(out, encoding="utf-8") as f:
                return code, json.load(f), os.path.exists(out + ".tmp")

    code, res, tmp = run(lambda a: {"echo": a["k"], "中文": True})
    ok(code == 0 and res == {"echo": 7, "中文": True} and not tmp, "成功：退出码 0，结果落盘，不留 .tmp", (code, res))

    def user_err(a):
        raise rt.UserError("cell_not_found", "没有单元")
    code, res, _ = run(user_err)
    ok(code == 3 and res == {"error": {"code": "cell_not_found", "message": "没有单元"}}, "UserError：退出码 3，带 code / message", (code, res))

    def qmsg(a):
        raise AttributeError("'NoneType' object has no attribute 'QMessageBox'")
    code, res, _ = run(qmsg)
    ok(code == 3 and res["error"]["code"] == "layout_precondition" and "opt_in" in res["error"]["message"], "SiEPIC 弹窗类错误还原成版图前置条件（退出码 3）", (code, res))

    def other_attr(a):
        raise AttributeError("nope")
    code, res, _ = run(other_attr)
    ok(code == 1 and res["error"]["code"] == "siepic_internal" and "AttributeError" in res["error"]["message"], "其它 AttributeError 记为内部错误（退出码 1）", (code, res))

    def boom(a):
        raise RuntimeError("boom")
    code, res, _ = run(boom)
    ok(code == 1 and res["error"]["code"] == "siepic_internal" and "boom" in res["error"]["message"] and "trace" in res["error"], "未知异常：退出码 1，带 trace", (code, res))
    ok(os.environ.get("PIP_NO_INDEX") == "1", "rt 保持离线：PIP_NO_INDEX=1")


def test_layer_maps():
    print("== 版图层映射")
    d = json.loads(read("pic/common/pdk_layer_maps.json"))
    ok(isinstance(d.get("pdks"), (dict, list)) and d["pdks"], "pdk_layer_maps.json 有 pdks", list(d))
    pdks = d["pdks"] if isinstance(d["pdks"], list) else list(d["pdks"].values())
    ok(all(isinstance(p, dict) and p for p in pdks), "每个 PDK 的条目是非空对象")


def main():
    test_boundary()
    test_registry_vs_parser()
    test_rt_main()
    test_layer_maps()
    if bad:
        print("ce_siepic_driver: %d / %d 项失败" % (bad, total))
        return 1
    print("ce_siepic_driver: %d 项全部通过" % total)
    return 0


if __name__ == "__main__":
    sys.exit(main())
