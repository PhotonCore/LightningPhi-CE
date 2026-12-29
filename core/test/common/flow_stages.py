#!/usr/bin/env python3
"""环节注册表 scripts/common/flow-stages.json（docs/mlir/03-layout.md §11.6）。

## 这条测试在验什么

1. 入库的注册表过 schema 校验；字段、枚举、`{run}` 占位、`requires` 不跨 domain 且与 `after` 合起来无环；
2. 校验器会拒绝坏注册表（缺字段、未知字段、坏枚举、重复 id、缺 / 多余占位、悬空引用、自引用、环、跨 domain 硬依赖）；
3. `flow.py` 的 STAGES / DEFAULT_STAGES / TPU_STAGES 由注册表派生，值与改前逐项相同（钉死的字面量）；
   光子 / 模拟环节登记在注册表里但不在 flow.py 的 STAGES 里；
4. 与实现对得上（A6）：光子环节的 `produces` 都是 manifest 的合法 kind，模拟四环节的入口存在且用同名 `run_stage`，环节 id 与写 `stage.json` 的代码一致，
   命令里的脚本存在，数字环节命令的 `--stages` 就是该环节 id，`requires` 与注册表 inputs 推出的前置一致，flow.py 走 `runlog.require`；
5. `env` 是执行类别而非位置（container-images.md G4）：顶层 `envs` 表给出各类别是否经执行后端 / 是否要批准 / 落哪类镜像，校验器拒绝坏表；
   钉死现状分类（批准集合与 epda-ui 的 approvalPolicyOf 一致），`env_class` / `stage_env_class` 读同一张表；
6. `backends` / 仅远程（container-images.md §6.5）：缺省两者都支持；`["remote"]` 必带 `remote_only_reason` 与 `remote_only_issue`，其它写法不许带，`local` 类环节不许标仅远程；
   `remote_only_stages` / `remote_only_info` 读它，入库注册表里没有仅远程环节；
7. 03-layout.md §11.6 里「手动按顺序跑」的命令清单与注册表的渲染逐字相同。

只要标准库，秒级。

登记内容的逐项断言（具体环节清单、分类、与实现对得上、文档清单）在 `test/common/flow_stages_registry.py`（只在完整仓跑）。
"""
import copy
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common", "photonics"))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import flow_stages as FS  # noqa: E402
try:
    from release_tools import inventory as invmod  # noqa: E402
except ImportError:      # 源码发行版没有发布工具
    invmod = None

#: 完整仓（有发布清单）里跑全部断言；源码发行版里注册表是子集、没有发布清单，只跑与具体环节无关的部分
FULL = invmod is not None and os.path.isfile(os.path.join(ROOT, "release", "inventory.json"))

bad = 0


def ok(cond, name, why=""):
    global bad
    print("  [%s] %s%s" % ("ok " if cond else "FAIL", name, "" if cond else "  -- " + str(why)))
    bad += not cond


def read(rel):
    return open(os.path.join(ROOT, rel), encoding="utf-8").read()


def main():
    doc = json.load(open(FS.PATH, encoding="utf-8"))
    probs = FS.validate(doc)
    ok(not probs, "入库注册表合格", probs)
    by = {s["id"]: s for s in doc["stages"]}

    # ---- 校验器会拒绝坏注册表
    def mut(fn):
        d = copy.deepcopy(doc)
        fn(d["stages"], d)
        return FS.validate(d)

    phot = lambda s: [x["id"] for x in s if x["domain"] == "photonic"]   # 光子环节 id（文件顺序）

    def rejects(name, fn, needle):
        p = mut(fn)
        ok(any(needle in x for x in p), "拒绝：" + name, p)

    rejects("缺字段", lambda s, d: s[0].pop("env"), "is missing field env")
    rejects("未知字段", lambda s, d: s[0].update(foo=1), "has unknown field foo")
    rejects("坏 env", lambda s, d: s[0].update(env="cloud"), "env must be")
    rejects("坏 domain", lambda s, d: s[0].update(domain="rf"), "domain must be")
    rejects("坏 id", lambda s, d: s[0].update(id="Bad Id"), "id must match")
    rejects("重复 id", lambda s, d: s[1].update(id=s[0]["id"]), "id is duplicated")
    rejects("command 缺 {run}", lambda s, d: s[0].update(command="python3 x.py"), "missing the {run}")
    rejects("command 多余占位", lambda s, d: s[0].update(command="x {run} {design}"), "unregistered placeholder")
    rejects("command 占位语法错", lambda s, d: s[0].update(command="x {run"), "placeholder syntax error")
    rejects("produces 空", lambda s, d: s[0].update(produces=[]), "produces must not be empty")
    rejects("needs_design 非布尔", lambda s, d: s[0].update(needs_design="yes"), "needs_design must be a boolean")
    rejects("requires 悬空", lambda s, d: s[0].update(requires=["nope"]), "nonexistent stage nope")
    rejects("requires 自引用", lambda s, d: s[0].update(requires=[s[0]["id"]]), "references itself")
    if FULL:
        rejects("requires 成环", lambda s, d: (s[0].update(requires=["export"]), by_id(s, "export").update(requires=["dse"])),
                "dependency cycle")
    if FULL:
        rejects("after 与 requires 合成环", lambda s, d: by_id(s, phot(s)[0]).update(after=[phot(s)[1]]), "dependency cycle")
    if FULL:
        rejects("跨 domain 硬依赖", lambda s, d: by_id(s, phot(s)[1]).update(requires=[phot(s)[0], "config"]), "crosses domains")
    if FULL:
        rejects("光子环节带 archs", lambda s, d: by_id(s, phot(s)[0]).update(archs=["cnn"]), "only for digital")
    rejects("schema 版本", lambda s, d: d.update(schema=2), "schema must be")
    rejects("缺 envs 表", lambda s, d: d.pop("envs"), "envs must be an object")
    rejects("envs 少一类", lambda s, d: d["envs"].pop("slurm"), "the keys of envs must be exactly")
    rejects("envs 多一类", lambda s, d: d["envs"].update(cloud=dict(d["envs"]["slurm"])), "the keys of envs must be exactly")
    rejects("envs 缺字段", lambda s, d: d["envs"]["local"].pop("approval"), "envs.local is missing field approval")
    rejects("envs 未知字段", lambda s, d: d["envs"]["local"].update(where="here"), "envs.local has unknown field where")
    rejects("envs approval 非布尔", lambda s, d: d["envs"]["slurm"].update(approval="yes"), "approval must be a boolean")
    rejects("envs 坏 image_role", lambda s, d: d["envs"]["slurm"].update(image_role="host"), "image_role must be")
    rejects("不经后端却落工具镜像", lambda s, d: d["envs"]["local"].update(image_role="tool"), "cannot be placed on a tool image")
    rejects("不经后端却要批准", lambda s, d: d["envs"]["local"].update(approval=True), "needs no approval")

    # ---- 执行类别别名 cluster == slurm（设计稿 §10）
    def as_cluster(d, table=False):
        for x in d["stages"]:
            if x["env"] == "slurm":
                x["env"] = "cluster"
        if table:
            d["envs"]["cluster"] = d["envs"].pop("slurm")
        return d
    base = copy.deepcopy(doc)
    if not any(x["env"] == "slurm" for x in base["stages"]):
        base["stages"].append(dict(copy.deepcopy(base["stages"][0]), id="synthetic_slurm", env="slurm", requires=[], after=[]))
    for table in (False, True):
        alias = as_cluster(copy.deepcopy(base), table)
        ok(FS.validate(alias) == FS.validate(base), "别名：env=cluster 与 slurm 校验结果相同（envs 表键改名=%s）" % table, FS.validate(alias))
        for a, b in zip(base["stages"], alias["stages"]):
            ok(FS.env_entry(base["envs"], a["env"]) == FS.env_entry(alias["envs"], b["env"]), "别名：%s 的类别含义（含是否批准）相同" % a["id"])
    ok(FS.env_class("cluster") == FS.env_class("slurm") and FS.env_class("cluster")["approval"] is True, "env_class(cluster) == env_class(slurm)，需要批准")
    rejects("envs 同时有 slurm 与 cluster", lambda s, d: d["envs"].update(cluster=dict(d["envs"]["slurm"])), "the keys of envs must be exactly")
    rejects("env 坏值", lambda s, d: s[0].update(env="clusters"), "env must be")

    # stage_tools 的 doctor / list / describe 对别名不抛错
    import tempfile
    import stage_tools as ST
    with tempfile.TemporaryDirectory() as d:
        reg = os.path.join(d, "flow-stages.json")
        with open(reg, "w", encoding="utf-8") as f:
            json.dump(as_cluster(copy.deepcopy(doc)), f)
        ts = ST.Toolset(registry=reg, workspace=d)
        rows = ts.list_stages()["stages"]
        cl = [r["id"] for r in rows if r["env"] == "cluster"]
        ok(len(rows) == len(doc["stages"]), "别名：stage_tools list 不抛错")
        ok(all(ts.describe_stage(i)["env_meaning"] == FS.env_class("slurm")["label"] for i in cl), "别名：stage_tools describe（含预检）与 slurm 同义", cl)

    # ---- backends / 仅远程（container-images.md §6.5）
    def remote_only(s, **kw):
        s.update(backends=["remote"], remote_only_reason="没有本地实现", remote_only_issue=1981)
        s.update(kw)
    def of_env(s, env):
        """取该执行类别的环节；注册表是子集、没有这一类时，用首个环节复制一份改类别补上（校验规则只看字段，不看具体环节）。"""
        for x in s:
            if x["env"] == env:
                return x
        x = copy.deepcopy(s[0])
        x.update(id="synthetic_" + env, env=env, requires=[], after=[])
        s.append(x)
        return x
    cont = lambda s: of_env(s, "container")
    loc = lambda s: of_env(s, "local")
    d_ok = copy.deepcopy(doc)
    remote_only(cont(d_ok["stages"]))
    ok(FS.validate(d_ok) == [], "接受：container 环节标仅远程（带原因与 issue）", FS.validate(d_ok))
    d_ok = copy.deepcopy(doc)
    cont(d_ok["stages"]).update(backends=["local", "remote"])
    ok(FS.validate(d_ok) == [], "接受：显式写缺省 backends=[local, remote]", FS.validate(d_ok))
    d_ok = copy.deepcopy(doc)
    remote_only(of_env(d_ok["stages"], "slurm"))
    ok(FS.validate(d_ok) == [], "接受：slurm 环节标仅远程")
    rejects("仅远程缺 reason", lambda s, d: remote_only(cont(s)) or cont(s).pop("remote_only_reason"), "must carry remote_only_reason")
    rejects("仅远程 reason 为空白", lambda s, d: remote_only(cont(s), remote_only_reason="  "), "must carry remote_only_reason")
    rejects("仅远程 reason 过长", lambda s, d: remote_only(cont(s), remote_only_reason="x" * 201), "must carry remote_only_reason")
    rejects("仅远程 reason 含控制字符", lambda s, d: remote_only(cont(s), remote_only_reason="a\nb"), "must carry remote_only_reason")
    rejects("仅远程缺 issue", lambda s, d: remote_only(cont(s)) or cont(s).pop("remote_only_issue"), "must carry remote_only_issue")
    rejects("仅远程 issue 非正", lambda s, d: remote_only(cont(s), remote_only_issue=0), "must carry remote_only_issue")
    rejects("仅远程 issue 是字符串", lambda s, d: remote_only(cont(s), remote_only_issue="1981"), "must carry remote_only_issue")
    rejects("仅远程 issue 是布尔", lambda s, d: remote_only(cont(s), remote_only_issue=True), "must carry remote_only_issue")
    rejects("backends 空数组", lambda s, d: cont(s).update(backends=[]), "backends must be")
    rejects("backends 只写 local", lambda s, d: cont(s).update(backends=["local"]), "backends must be")
    rejects("backends 未知后端", lambda s, d: cont(s).update(backends=["remote", "cloud"]), "backends must be")
    rejects("backends 不是数组", lambda s, d: cont(s).update(backends="remote"), "backends must be")
    rejects("非仅远程却带 reason", lambda s, d: cont(s).update(remote_only_reason="x"), "is only written for stages whose backends is")
    rejects("非仅远程却带 issue", lambda s, d: cont(s).update(remote_only_issue=1), "is only written for stages whose backends is")
    rejects("显式两者都支持却带 reason", lambda s, d: cont(s).update(backends=["local", "remote"], remote_only_reason="x"), "is only written for stages whose backends is")
    if any(x["env"] == "local" for x in doc["stages"]):
        rejects("local 类环节不能标仅远程", lambda s, d: remote_only(loc(s)), "cannot be marked remote-only")
    ok(FS.remote_only_stages() == [], "入库注册表里没有仅远程环节（§6.5：本次不加例外）", FS.remote_only_stages())
    ok(all(FS.stage_backends(s) == ("local", "remote") for s in FS.load()), "缺省 backends = 本地与远程都支持")
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        d_ro = copy.deepcopy(doc)
        cid = cont(d_ro["stages"])["id"]
        remote_only(cont(d_ro["stages"]))
        p_ro = os.path.join(td, "flow-stages.json")
        json.dump(d_ro, open(p_ro, "w", encoding="utf-8"), ensure_ascii=False)
        ok(FS.remote_only_stages(p_ro) == [{"id": cid, "reason": "没有本地实现", "issue": 1981}], "remote_only_stages 列出标了的环节", FS.remote_only_stages(p_ro))
        ok(FS.remote_only_info(cid, p_ro) == {"id": cid, "reason": "没有本地实现", "issue": 1981}, "remote_only_info 返回原因与 issue")
        other = next(x["id"] for x in d_ro["stages"] if x["id"] != cid)
        ok(FS.remote_only_info(other, p_ro) is None, "remote_only_info 对普通环节返回 None")
        try:
            FS.remote_only_info("nope", p_ro)
            ok(False, "remote_only_info 对未知环节抛 KeyError")
        except KeyError:
            ok(True, "remote_only_info 对未知环节抛 KeyError")
        ok(", remote only" in FS.render_markdown(p_ro), "手动命令清单里标出仅远程的环节")
    ok("remote only" not in FS.render_markdown(), "入库注册表的命令清单没有仅远程标记（03-layout.md 逐字相同）")
    rejects("envs 空描述", lambda s, d: d["envs"]["container"].update(description=""), "description must be a non-empty string")
    ok(FS.validate({"schema": 1, "stages": []}) != [], "拒绝：空 stages")
    for name, v in (("0", 0), ("负数", -1), ("字符串", "50"), ("布尔", True), ("NaN", float("nan")), ("inf", float("inf"))):
        rejects("expected_s 为%s" % name, lambda s, d, v=v: s[0].update(expected_s=v), "expected_s must be a positive number")
    if FULL:
        ok(not mut(lambda s, d: by_id(s, phot(s)[0]).update(expected_s=1.5)), "接受：任意 domain 的 expected_s 正数（含小数）")
    for name, v in (("0", 0), ("负数", -1), ("字符串", "2"), ("布尔", True), ("NaN", float("nan")), ("inf", float("inf"))):
        rejects("expected_peak_gb 为%s" % name, lambda s, d, v=v: s[0].update(expected_peak_gb=v), "expected_peak_gb must be a positive number")
    if FULL:
        ok(not mut(lambda s, d: by_id(s, "synth").update(expected_peak_gb=0.5)), "接受：expected_peak_gb 正数（含小数）")
    ok(not any("expected_peak_gb" in s for s in FS.load()), "expected_peak_gb 不凭空填：没有实测的环节不写（缺则起跑前按作业配额检查）")

    if not FULL:
        # 源码发行版：注册表是子集，没有 flow.py 与发布清单，下面的逐环节钉死断言只在完整仓里跑
        ok(len(FS.stages()) > 0, "注册表非空")
        for st in FS.stages():
            ok("{run}" in st["command"], "环节 %s 的命令带 {run} 占位" % st["id"], st["command"])
        return finish()

    return finish()


def finish():
    if bad:
        print("%d 项失败" % bad)
        return 1
    print("flow_stages: 全部通过")
    return 0


def by_id(stages, i):
    return next(s for s in stages if s["id"] == i)


if __name__ == "__main__":
    sys.exit(main())
