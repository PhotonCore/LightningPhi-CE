#!/usr/bin/env python3
"""一个目标从配置到布局后签核的完整流程；每个环节的输出都落盘（scripts/common/runlog.py），供前端 UI 读。

    scripts/flow.py [--design <设计点>] [--target programmable/nn-v1 | --spec <规格文件>]
                    [--set 键=值 ...] [--stages 环节,...] [--run 目录]

输入是一个**设计点**：`--design` 指定，缺省用探索规格的基线设计点（规格的 `baseline`）。
`--design dse` = 用本次 dse 环节选定的设计点（`<运行目录>/dse/selected.json`）。解析一次之后每个环节
都显式拿同一个设计点文件，中途换基线不影响这次运行。dse 环节扫的是探索规格的空间。

**探索规格**：`--target <变体>/<workload>` 指缺省规格
`arch/<arch>/targets/<变体>/<workload>.json`；`--spec <路径>` 指任意一份（同一 variant / workload 可以
有多份，如 IDE 每个需求会话一份）。`--spec` 的文件在运行开始时**原样拷进运行目录**（保留文件名），
这次运行的各环节都用这份拷贝——容器读得到，后来原文件被改写也不影响这次运行；`run.json` 记原路径与
sha256，续跑时按记下的拷贝走。只给 `--spec` 时基线设计点必须属于这份规格（内容相同），否则报错；
规格没写 `baseline` 时只能跑 dse，或 `--design dse`。

环节（按顺序；`--stages` 选其中几个，缺省全跑）：

    dse      第 1 层设计空间扫描：按探索规格扫，候选写成设计点（scripts/dse_cnn.py）  容器
             选定点 opu=1 时另出 PIC spec（dse/pic/<名>.pic.json，kind pic_spec）；opu=0 不出，metrics.pic_spec=null 并写原因
    config   设计点 + 探索规格 + schema 缺省 -> 完整配置、配置属性、约束、平台        主机
    sim      第 2 / 3 / 4 层整网仿真：拍数、逐 bit（scripts/HW/net_sim.py；第 3 层只有片上 sequencer 的整网有）  容器
    rtl      第 5 层（verilator）：与第 2 层比数值、与第 4 层比拍数                  容器 + 执行后端（远程集群）
             （容器备输入 -> 主机送算力机 -> 容器读结果，scripts/RTL/net_rtl.py）
    export   第 4 层 -> SV + 存储描述（scripts/Netlist/net_export.py）                容器
    synth    yosys 0.68 + ABC + OpenSTA + OpenROAD repair       执行后端（远程集群）
    place    布局后签核                                        执行后端（远程集群）
    power    每帧能耗（**缺省不跑**，`--stages power` 显式要）：第 5 层开翻转计数重跑一次，翻转率标到
             布局后网表上，OpenROAD 报功耗；加 SRAM / 片外的访问能耗
             （scripts/Netlist/power_energy.py）                                       容器 + 执行后端（远程集群）
    report   本次运行实测的拍数 × fmax -> 每核 FPS，对照探索规格的约束              主机

**tpu**：`--target tpu/programmable/resnet8-cifar10` 目前只接 config / sim / report——
sim 走 scripts/HW/tpu_net.py（第 1 / 2 / 4 层，无第 3 层）；dse / rtl / export / synth / place / power
只写了 cnn，要这些环节时当场拒绝。不给 `--stages` 时 tpu 缺省跑这三个。

环节清单（顺序、哪些 arch 接通、缺省跑哪些）来自 `scripts/common/flow-stages.json`，不在本文件里再写一遍。
这里是编排，不含模型：每个数都来自某个环节落下的文件，报表只做乘除与比较。

**在主机上跑**：综合 / 布局要 ssh 到算力机。需要编译器的环节（dse / sim / export）在
accel-dse-opt 不在 PATH 上时进开发容器以 host 用户身份跑（容器：`--container` > 环境变量 ACCEL_DEV_CONTAINER >
工作区模式下从 devbox 清单找挂了工作树和工作区的，找不到 / 多个报错、不回落；旧模式（没设 ACCEL_WORKSPACE）才缺省旧版开发容器），
输出落在同一个运行目录（容器把工作树映射进去，路径按挂载点换算）。容器用 `scripts/common/devbox.py start <N>`
起（`dse2-wt<N>`，只读挂共享 Python 依赖并由本脚本设 PYTHONPATH）；缺依赖时本脚本直接报错并指向它。

`--run` 给已有的运行目录时接着跑：已是 ok 的环节跳过（`--force` 重跑）。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "common", "slurm"))
import drv_seq_flow  # noqa: E402
import heavy_gate  # noqa: E402
import roots  # noqa: E402
import flow_stages  # noqa: E402
import runlog  # noqa: E402

# 可缺省的钩子：开发容器（devbox）与工具镜像（tool_image_run）只在完整仓里有。缺省 = 空实现：
# 没有开发容器管理、不是发布清单模式，数字环节只剩序列发生器目标。
try:
    import devbox  # noqa: E402
except ImportError:
    devbox = None
try:
    import tool_image_run  # noqa: E402
except ImportError:
    tool_image_run = None
ENV_CONTAINER = devbox.ENV_CONTAINER if devbox else "ACCEL_DEV_CONTAINER"

#: 环节清单来自注册表 scripts/common/flow-stages.json（docs/mlir/03-layout.md §11.6，A1）：只取 digital 的；
#: 光子 / 模拟环节在注册表里登记，但不进这里——flow.py 只管数字环节。
#: 数字域里有的环节自带入口（命令不是 flow.py，如 pnr → scripts/Netlist/pnr.py）：登记在册，但不归 flow.py 派发（flow_py_only）。
STAGES = flow_stages.stage_ids("digital", flow_py_only=True)
#: 缺省跑的环节：power 要多跑一遍第 5 层与一次 OpenROAD，显式要才跑（注册表里 default = false）
DEFAULT_STAGES = flow_stages.stage_ids("digital", default_only=True, flow_py_only=True)
#: tpu 目前接通的环节：config 是架构无关的，sim 走 scripts/HW/tpu_net.py（第 1 / 2 / 4 层）。
#: dse（dse_cnn.py）、rtl / export（cnn 的整网脚本）、综合以后的环节还没有 tpu 的版本。
TPU_STAGES = flow_stages.stage_ids("digital", arch="tpu", flow_py_only=True)
SLURM = os.path.join(ROOT, "scripts", "Netlist", "slurm")


#: 旧模式（没设 ACCEL_WORKSPACE）下 --container 与 ACCEL_DEV_CONTAINER 都没给时的容器
LEGACY_CONTAINER = "accel-dev"


class Container:
    """需要编译器的环节在哪跑：本机 PATH 上有 accel-dse-opt 就本机，否则进开发容器。"""

    def __init__(self, name=None):
        self.name = None
        self.root = ROOT
        self.pythonpath = None
        self.mounts = []
        if shutil.which("accel-dse-opt"):
            return
        if not shutil.which("docker"):
            sys.exit("accel-dse-opt is not on PATH and there is no docker on PATH either, so stages that need a compiler have nowhere to run")
        name = name or os.environ.get(ENV_CONTAINER)
        if not name and roots.workspace() and devbox:
            try:
                name = devbox.pick_container(roots.PLATFORM_ROOT, roots.workspace())
            except ValueError as e:
                sys.exit(str(e))
        name = name or LEGACY_CONTAINER
        r = subprocess.run(["docker", "inspect", name, "--format", "{{json .Mounts}}"],
                           capture_output=True, text=True)
        if r.returncode:
            sys.exit("accel-dse-opt is not on PATH and development container %s cannot be found either" % name)
        mounts = json.loads(r.stdout)
        for m in mounts:
            if os.path.realpath(m["Source"]) == os.path.realpath(ROOT):
                self.name, self.root = name, m["Destination"]
                break
        else:
            sys.exit("Development container %s does not mount the work tree %s" % (name, ROOT))
        # 工作树排第一（工作区在工作树里时按工作树算，与旧模式一致），其余挂载（工作区）在后
        self.mounts = [(os.path.realpath(ROOT), self.root)] + [
            (os.path.realpath(m["Source"]), m["Destination"]) for m in mounts
            if os.path.realpath(m["Source"]) != os.path.realpath(ROOT)]
        # 共享只读依赖（devbox.py）：容器挂了就设 PYTHONPATH；没挂也可能镜像里自带，import 一遍再定
        if devbox and any(m["Destination"] == devbox.MOUNT for m in mounts):
            self.pythonpath = devbox.MOUNT
        probe = self._exec(["python3", "-c", "import %s" % ", ".join(devbox.REQUIRED_MODULES)], {}, capture=True) if devbox else None
        if probe is not None and probe.returncode:
            sys.exit("In development container %s, import of %s failed: %s"
                     % (name, "/".join(devbox.REQUIRED_MODULES), devbox.missing_hint()))

    def path(self, p):
        """宿主路径 -> 本环节进程看到的路径。工作树之外的路径（工作区运行目录）只在容器挂了它时才换算得出来。"""
        p = os.path.abspath(p)
        if self.name is None:
            return p
        rp = os.path.realpath(p)
        for src, dst in self.mounts:
            if rp == src or rp.startswith(src + os.sep):
                return os.path.join(dst, os.path.relpath(rp, src))
        sys.exit("Development container %s does not mount %s: in workspace mode, container stages need the workspace (or run directory) mounted into it, "
                 "or must run on a host where accel-dse-opt is on PATH" % (self.name, p))

    def _exec(self, argv, env, capture=False):
        # 以 host 用户身份进容器：root 写出的文件会挡住主机侧的环节（综合 / 布局回传）。
        inner = "cd %s && export PATH=%s/build/bin:$PATH && exec %s" % (
            self.root, self.root, " ".join("'%s'" % a for a in argv))
        env = dict(env)
        ws = roots.workspace()
        if ws and "ACCEL_WORKSPACE" not in env:
            env["ACCEL_WORKSPACE"] = self.path(ws)      # 容器里 roots 也走工作区模式，否则 provenance 写成 ../ 路径
        if self.pythonpath:
            env["PYTHONPATH"] = os.pathsep.join([self.pythonpath, env["PYTHONPATH"]] if "PYTHONPATH" in env
                                                else [self.pythonpath])
        cmd = ["docker", "exec", "-u", "%d:%d" % (os.getuid(), os.getgid()), "-e", "HOME=/tmp",
               "-e", "%s=1" % heavy_gate.HELD_ENV]     # 名额由 run() 在主机侧占着，容器里的脚本不再占
        for k, v in env.items():
            cmd += ["-e", "%s=%s" % (k, v)]
        return subprocess.run(cmd + [self.name, "bash", "-c", inner], capture_output=capture, text=capture)

    def run(self, argv, env=None):
        # 编译器 / 仿真环节（dse / sim / export / 第 5 层备料）是本机重任务：占一个本机名额，满了排队
        env = env or {}
        tag = "flow " + os.path.basename(next((x for x in argv if x.endswith(".py")), argv[0]))
        try:
            with heavy_gate.acquire(tag):
                if self.name is None:
                    return subprocess.run(argv, env=heavy_gate.child_env(dict(os.environ, **env))).returncode
                return self._exec(argv, env).returncode
        except heavy_gate.HeavyGateTimeout as e:
            sys.exit("[heavy-gate] %s" % e)


def sta_flags(a):
    """The STA parameters the user gave, as flags of the synth / place submit scripts (none given -> no flags, the command is unchanged)."""
    out = []
    for flag, v in (("--clock-period", a.clock_period), ("--clock-uncertainty", a.clock_uncertainty), ("--corner", a.corner),
                    ("--report-paths", a.report_paths), ("--io-delay", a.io_delay)):
        if v is not None:
            out += [flag, str(v)]
    return out + (["--report-io-paths"] if a.report_io_paths else [])


def work_dir(run, stage):
    """第 5 层备料的工作目录（十几 MB）。旧模式在 out/tmp/<run_id>-<环节>；工作区模式只许写 <工作区>/runs/<run_id>，放 <run>/work/<环节>（跑完删）。"""
    if roots.workspace():
        return os.path.join(run.dir, "work", stage)
    return os.path.join(ROOT, "out", "tmp", "%s-%s" % (run.id, stage))


def drop_work(work):
    shutil.rmtree(work, ignore_errors=True)
    if roots.workspace():
        try:
            os.rmdir(os.path.dirname(work))      # <run>/work 空了就一并删
        except OSError:
            pass


def stage_config(run, a):
    import arch_spec as AS
    import targets as T
    des = T.load_design(a.design)
    cfg = des.config(**a.over)
    attr = getattr(AS, des.arch)(**cfg).attr
    with run.stage("config", params=dict(design=roots.rel(des.path, ROOT), set=a.over,
                                         spec=roots.rel(des.spec.path, ROOT),
                                         spec_sha256=des.spec.sha256())) as st:
        # 两个输入原样留一份：这次运行到底用的是什么，不随仓库里的文件后来改动而变。
        shutil.copy(des.path, st.file("design.json"))
        st.add("design.json", desc="design point as given")
        shutil.copy(des.spec.path, st.file("spec.json"))
        st.add("spec.json", desc="exploration spec as given")
        st.save_json("config.json", dict(
            arch=des.arch, variant=des.variant, workload=des.workload,
            design=roots.rel(des.path, ROOT), spec=roots.rel(des.spec.path, ROOT),
            spec_sha256=des.spec.sha256(), design_stale=des.stale, provenance=des.provenance,
            attr=attr, params=cfg, full=des.full(**a.over), overrides=a.over,
            dse=des.spec.dse, platform=des.platform, constraints=des.constraints))
        st.metrics.update(attr=attr, design=des.name, design_stale=des.stale,
                          constraints=des.constraints, dse_dims=len(des.spec.dse))
        print("Design point %s (%s)%s" % (roots.rel(des.path, ROOT), des.provenance["source"],
                                 "  **stale: the exploration spec changed and the design point was not re-confirmed**" if des.stale else ""))
        print("%s\nConstraints %s" % (attr, des.constraints))


def stage_report(run, a):
    """本次运行实测的数 -> 每核 FPS 与约束判定。缺哪个环节就如实记缺，不拿别处的数补。"""
    def m(name):
        d = runlog.read_json(os.path.join(run.dir, name, "stage.json"), {})
        return d.get("metrics", {}) if runlog.stage_usable(d) else None

    with run.stage("report") as st:
        cfgm = runlog.read_json(os.path.join(run.dir, "config", "config.json"), {})
        cons = cfgm.get("constraints", {})
        sim, dse, syn, plc, rtl = m("sim"), m("dse"), m("synth"), m("place"), m("rtl")
        rep = dict(design=cfgm.get("design"), attr=cfgm.get("attr"), constraints=cons, sources={})
        # 拍数：第 5 层（RTL）实测优先，其次第 4 层，再次第 1 层（只在设计点就是 DSE 选定的那个时）。
        if rtl and rtl.get("tier5_cycles"):
            rep["cycles"], rep["sources"]["cycles"] = rtl["tier5_cycles"], "rtl: layer 5"
            rep["bit_exact"] = rtl.get("bit_exact")
            rep["tier5_equals_tier4"] = rtl.get("tier5_equals_tier4")
        elif sim and sim.get("tier4_cycles"):
            rep["cycles"], rep["sources"]["cycles"] = sim["tier4_cycles"], "sim: layer 4"
            rep["bit_exact"] = sim.get("bit_exact")
        elif dse and dse.get("selected_cycles") and cfgm.get("design", "").endswith("dse/selected.json"):
            rep["cycles"], rep["sources"]["cycles"] = dse["selected_cycles"], "dse: layer 1"
        rep["tiers"] = {k: v for k, v in (
            ("tier1", (sim or {}).get("tier1_cycles")), ("tier2", (sim or {}).get("tier2_cycles")),
            ("tier4", (sim or {}).get("tier4_cycles")), ("tier5", (rtl or {}).get("tier5_cycles")))
            if v is not None}
        # fmax：布局后签核优先，其次无布局签核（repair），都没有就不给——不用常数补。
        top = None
        if syn and syn.get("tops"):
            top = next(iter(syn["tops"]))
            t = syn["tops"][top]
            rep["synth"] = dict(top=top, abc_mhz=t.get("stime_inv_mhz"), area_um2=t.get("area_um2"),
                                signoff=t.get("signoff"))
        if plc and plc.get("signoff"):
            s = plc["signoff"]
            rep["fmax_mhz"], rep["sources"]["fmax"] = s["fmax_mhz"], "place: after placement, before CTS"
            rep["logic_area_um2"] = s["area_post_um2"]
        elif rep.get("synth", {}).get("signoff"):
            s = rep["synth"]["signoff"]
            rep["fmax_mhz"], rep["sources"]["fmax"] = s["fmax_mhz"], "synth: repair, no placement"
            rep["logic_area_um2"] = s["area_post_um2"]
        if rep.get("cycles") and rep.get("fmax_mhz"):
            rep["fps_per_core"] = rep["fmax_mhz"] * 1e6 / rep["cycles"]
        # OPU / EO / OE：不综合，面积与能耗取第 1 层的模型（文献量级的占位值），
        # 与数字逻辑的面积分开记——不加进 logic_area_um2。综合那边记着被当成黑盒的模块。
        if sim and sim.get("opu_model"):
            rep["opu"] = dict(sim["opu_model"])
            if syn and syn.get("tops"):
                rep["opu"]["synth_blackboxes"] = next(iter(syn["tops"].values())).get("analog_modules")
        chk = {}
        if cons.get("fmax_mhz_min") is not None and rep.get("fmax_mhz"):
            chk["fmax_mhz_min"] = rep["fmax_mhz"] >= cons["fmax_mhz_min"]
        if cons.get("fps_per_core_min") is not None and rep.get("fps_per_core"):
            chk["fps_per_core_min"] = rep["fps_per_core"] >= cons["fps_per_core_min"]
        rep["checks"] = chk
        rep["missing"] = [k for k in ("cycles", "fmax_mhz") if k not in rep]
        rep["constraints_met"] = (all(chk.values()) and len(chk) == sum(
            cons.get(k) is not None for k in ("fmax_mhz_min", "fps_per_core_min"))) if chk else None
        st.save_json("report.json", rep)
        st.metrics.update({k: rep.get(k) for k in ("cycles", "fmax_mhz", "fps_per_core",
                                                   "logic_area_um2", "constraints_met", "missing")})
        print("Cycles %s (%s)" % (rep.get("cycles"), rep["sources"].get("cycles", "missing")))
        print("fmax %s MHz（%s）" % (rep.get("fmax_mhz"), rep["sources"].get("fmax", "missing")))
        if rep.get("fps_per_core"):
            print("%.1f FPS per core" % rep["fps_per_core"])
        if rep.get("opu"):
            o = rep["opu"]
            print("OPU / EO / OE (layer 1 model, not included in the logic area): power %.1f W, %.1f µJ per inference (TX / RX channels + "
                  "DAC / ADC + laser source; laser counted as in opu_laser_on), %s MVMs; area %.3f mm2 (placeholder)"
                  % ((o.get("power_mw") or 0) / 1e3,
                     (o.get("frame_energy_pj") or o.get("energy_pj") or 0) / 1e6, o.get("mvms"),
                     (o.get("area_um2") or 0) / 1e6))
            if o.get("prog_events"):
                print("OPU reuse (%s layers share one OPU): reprogrammed %s times, %s cycles and %.1f nJ in total (already included in the cycles and energy)"
                      % (o.get("layers"), o["prog_events"], o.get("prog_cycles"), (o.get("prog_pj") or 0) / 1e3))
        print("Constraints %s -> %s" % (cons, chk or "cannot be judged (data missing)"))


def _user_arg(kind, value):
    """工作区模式下 --spec / --design 的值 → 可信路径：平台仓库 arch/ 下的文件（只读）原样放行，其余必须过 roots.user_input_rel。"""
    real = os.path.realpath(value)
    if real.startswith(os.path.join(ROOT, "arch") + os.sep):
        return os.path.abspath(value)
    try:
        return roots.user_input_rel(kind, value)
    except roots.RootsError as e:
        sys.exit(str(e))


def run_seq(ap, a):
    """序列发生器目标：设计点是链路的通道数加错开间隔 / 分频，不走 targets / arch 那一套（drv_seq_flow.py）。"""
    if a.spec or a.design not in (None, "dse") or a.set:
        sys.exit("Target %s does not take --spec / --design / --set: the channel count comes from the link configuration (--link); use --stagger-ticks / --div for stagger and clock division" % drv_seq_flow.TARGET)
    want = [s.strip() for s in (a.stages or ",".join(drv_seq_flow.STAGES)).split(",") if s.strip()]
    bad = [s for s in want if s not in drv_seq_flow.STAGES]
    if bad:
        sys.exit("Target %s does not support stage %s yet (synthesis / placement / power are not wired)" % (drv_seq_flow.TARGET, ",".join(bad)))
    run = runlog.Run.open(a.run, name="drv-stagger", target=drv_seq_flow.TARGET)
    print("Run directory %s" % run.dir)
    return drv_seq_flow.run_flow(a, want, run)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--target", default=None,
                   help="Exploration spec [<arch>/]<variant>/<workload> (default spec <workload>.json): dse sweeps its space, "
                        "and the default design point is its baseline (default programmable/nn-v1; when continuing an existing "
                        "run directory, the one recorded by that run)")
    g.add_argument("--spec", default=None,
                   help="Exploration spec file (any path): another spec for the same variant / workload")
    ap.add_argument("--design", help="Design point file (arch/<arch>/designs/... or a candidate in the run directory); "
                                     "dse = the one selected by this run's dse stage")
    ap.add_argument("--jobs", type=int, default=4,
                    help="Number of parallel processes of the dse stage (the local heavy-job gate caps it at <= %d)" % heavy_gate.MAX_SLOTS)
    ap.add_argument("--set", action="append", default=[], metavar="key=value",
                    help="Override target values (used by config / sim / export)")
    ap.add_argument("--stages", default=None,
                    help="Default: cnn runs %s; tpu only accepts %s (the remaining stages are only implemented for cnn)"
                         % (",".join(DEFAULT_STAGES), ",".join(TPU_STAGES)))
    ap.add_argument("--run", help="Run directory; by default a new one is created under out/runs/")
    ap.add_argument("--force", action="store_true", help="Re-run stages that are already ok")
    ap.add_argument("--container", default=None,
                    help="Development container name; default: environment variable %s, then in workspace mode looked up from the devbox list, in legacy mode %s"
                         % (ENV_CONTAINER, LEGACY_CONTAINER))
    ap.add_argument("--lcu", default="kogge_stone")
    ap.add_argument("--pdk", default="sky130hd",
                    help="PDK for the synthesis stage (scripts/Netlist/pdk/); numbers from research / simulation PDKs are sandbox data and unverified; placement / power reuse the PDK used for synthesis")
    ap.add_argument("--clock-period", type=float, help="synth / place: clock period in ns (default: synth 10, place keeps the synthesis constraints)")
    ap.add_argument("--clock-uncertainty", type=float, help="synth / place: clock uncertainty in ns (default: synth 0.3, place keeps the synthesis constraints)")
    ap.add_argument("--corner", help="synth / place: liberty corner of the timing analysis (default tt; only corners of the PDK)")
    ap.add_argument("--report-paths", type=int, help="synth / place: number of worst setup / hold paths in sta.json (default 5)")
    ap.add_argument("--io-delay", type=float, help="synth / place: input and output delay in ns on every non-clock port (default: ports unconstrained)")
    ap.add_argument("--report-io-paths", action="store_true", help="synth / place: also list paths from input ports / to output ports in sta.json")
    ap.add_argument("--util", type=int, default=65)
    ap.add_argument("--def", dest="write_def", action="store_true", help="Export DEF in the placement stage")
    ap.add_argument("--link", help="Sequencer target (%s): link configuration JSON, the channel count is taken from its grid.n" % drv_seq_flow.TARGET)
    ap.add_argument("--stagger-ticks", type=int, help="Sequencer target: number of ticks between adjacent channels (1 / 2 / 4)")
    ap.add_argument("--div", type=int, help="Sequencer target: clk_ref / 1 MHz")
    a = ap.parse_args()
    a.over = {k: int(v) for k, v in (kv.split("=") for kv in a.set)}
    installed = tool_image_run.release_mode(ROOT) if tool_image_run else False
    prev_target = (runlog.read_json(os.path.join(a.run, "run.json")) or {}).get("target") if a.run else None
    if a.target is None and a.spec is None and a.design in (None, "dse") and (
            prev_target == drv_seq_flow.TARGET or (installed and (not prev_target or prev_target.startswith("photonic/")))):
        a.target = drv_seq_flow.TARGET
    if a.target == drv_seq_flow.TARGET:
        return run_seq(ap, a)
    if installed:
        sys.exit("CNN / TPU targets are not supported in this installation; the digital stages only accept the sequencer (--target %s)" % drv_seq_flow.TARGET)
    try:
        import targets as T
    except ImportError:
        sys.exit("This distribution only contains the sequencer target: use --target %s" % drv_seq_flow.TARGET)
    if roots.workspace():
        # 工作区模式（stage_run 起的）：--spec / --design 只收用户输入目录里的文件（roots.user_input 校验，违规直接退出，不回落）
        # 和平台仓库 arch/ 下的只读文件。
        if a.spec:
            a.spec = _user_arg("spec", a.spec)
        if a.design and a.design != "dse":
            a.design = _user_arg("design", a.design)
    # **接着跑已有的运行目录**：设计点以那次运行记下的为准。此前这里不看 run.json，没给 --design
    # 就退回缺省 target（nn-v1），把另一个设计点的结果写进了这个运行目录（2026-09-28 实测：
    # ResNet-8 的运行目录续跑 rtl，跑成了 nn-v1）。给了与记录不同的设计点也当场报——一个运行目录
    # 只属于一个设计点。
    prev = runlog.read_json(os.path.join(a.run, "run.json")) if a.run else None
    if prev and prev.get("spec_file") and roots.workspace():
        # 工作区模式：记下的规格拷贝按运行目录解析（只取文件名，不信 run.json 里的路径指到别处）；这次又给了 --spec 的，内容必须与拷贝一致。
        cp = os.path.join(os.path.abspath(a.run), os.path.basename(prev["spec_file"]))
        if not os.path.isfile(cp):
            sys.exit("Run directory %s recorded spec copy %s, which is gone" % (a.run, os.path.basename(cp)))
        if a.spec and T.sha256(a.spec) != T.sha256(cp):
            sys.exit("Run directory %s recorded spec %s, which differs from the --spec given now - a run directory belongs to one spec only" % (a.run, os.path.basename(cp)))
        if a.target is None:
            a.spec = cp
    if prev and a.target is None and a.spec is None and prev.get("spec_file"):
        # 接着跑用 --spec 起的运行：按那次拷进运行目录的规格走，不退回缺省。
        a.spec = os.path.join(ROOT, prev["spec_file"])
    if prev and prev.get("design"):
        rec = prev["design"]
        if a.design is None and a.target is None and (a.spec is None or prev.get("spec_file")):
            # "dse" = 那次只跑了 dse、还没解析选定的设计点：接着按 selected.json 走
            a.design = "dse" if rec == "dse" else os.path.join(ROOT, rec)
            if rec.endswith(os.path.join("dse", "selected.json")) and not prev.get("spec_file"):
                a.target = prev.get("target")
        elif a.design not in (None, "dse") and os.path.realpath(a.design) != os.path.realpath(
                os.path.join(ROOT, rec)):
            sys.exit("Run directory %s recorded design point %s, but %s was given now - a run directory belongs to one design point only"
                     % (a.run, rec, a.design))
    # **规格与覆盖也以那次运行记下的为准**（与设计点同一条规矩）。此前续跑不带 --target 就退回缺省
    # nn-v1、不带 --set 就把记下的覆盖清空——前面的环节带着 opu = 1 跑完，续跑的 export / synth 按
    # 不带 OPU 的配置导出、综合了另一个核，run.json 也被改写成另一个设计点（2026-09-29 实测）。
    if prev and a.target is None and a.spec is None and prev.get("target"):
        a.target = prev["target"]
    if prev and prev.get("overrides") is not None:
        rec = {k: int(v) for k, v in prev["overrides"].items()}
        if not a.set:
            a.over = rec
        elif a.over != rec:
            sys.exit("Run directory %s recorded override %s, but %s was given now - a run directory belongs to one design point only"
                     % (a.run, rec, a.over))
    if roots.workspace() and a.target is None and a.spec is None and a.design and a.design != "dse":
        # 只给了设计点：规格取它自己引用的那份，不退回缺省 target（否则用户设计点的结果记在 nn-v1 名下）。
        a.spec = T.load_design(a.design).spec.path
    if a.target is None and a.spec is None:
        a.target = "programmable/nn-v1"
    spec = T.spec_of(a.target, a.spec)
    if a.stages is None:
        a.stages = ",".join(DEFAULT_STAGES if spec.arch == "cnn" else TPU_STAGES)
    want = [s.strip() for s in a.stages.split(",") if s.strip()]
    bad = [s for s in want if s not in STAGES]
    if bad:
        ap.error("Unknown stage %s (choose from %s)" % (bad, ",".join(STAGES)))
    if spec.arch != "cnn" and set(want) - set(TPU_STAGES):
        ap.error("For %s only %s is accepted, not %s" % (spec.arch, ",".join(TPU_STAGES),
                                              ",".join(sorted(set(want) - set(TPU_STAGES)))))
    from_dse = a.design == "dse"
    if from_dse:
        des, a.design = None, None       # dse 环节跑完再解析（selected.json）
    elif a.design:
        des = T.load_design(a.design)
        if a.spec and json.load(open(des.spec.path)) != json.load(open(spec.path)):
            sys.exit("Design point %s belongs to spec %s, not to the --spec %s given now (different content)"
                     % (roots.rel(des.path, ROOT), roots.rel(des.spec.path, ROOT), a.spec))
    elif set(want) <= {"dse"}:
        des = None                       # 只跑 dse：不需要设计点
    elif spec.baseline:
        try:
            des = spec.baseline_design()     # 必须属于这份规格，否则报错
        except T.TargetError as e:
            sys.exit(str(e))
    else:
        sys.exit("Spec %s has no baseline: only the dse stage can run, or give --design / --design dse"
                 % roots.rel(spec.path, ROOT))
    if des:
        a.design = des.path
    a.target = spec.id   # <变体>/<文件名去 .json>：带标签的规格（<workload>.<标签>.json）不能被还原成缺省规格
    if spec.arch != "cnn":
        a.target = spec.arch + "/" + a.target   # 省掉 arch 的写法按 cnn 解析（targets.spec_of）
    # 运行目录先在主机上建好（属主是 host 用户），容器里的环节再往里写。
    name = ("cnn-dse-" + spec.id.replace("/", "-")) if des is None else "%s-%s" % (des.arch, des.name)
    meta = dict(target=a.target, spec_id=spec.id,
                design=roots.rel(des.path, ROOT) if des else "dse", overrides=a.over)
    if not (prev and prev.get("spec_file")):
        # 规格的原始路径与哈希只在开运行时记（续跑时 spec 指的是运行目录里的拷贝，不改写这两项）。
        meta.update(spec=roots.rel(spec.path, ROOT), spec_sha256=spec.sha256())
    run = runlog.Run.open(a.run, name=name, **meta)
    if a.spec and not (prev and prev.get("spec_file")):
        # 规格原样拷进运行目录：容器读得到（工作区可能不在挂载里），原文件后来被改写也不影响这次运行。
        cp = os.path.join(run.dir, os.path.basename(spec.path))   # 保留文件名：规格的标识就是它
        if os.path.exists(cp):
            sys.exit("The spec file name %s clashes with an existing file in the run directory, choose another name" % os.path.basename(cp))
        shutil.copy(spec.path, cp)
        a.spec = cp
        runlog.Run.open(run.dir, spec_file=roots.rel(cp, ROOT))
    print("Run directory %s" % run.dir)
    box = None
    sets = sum((["--set", "%s=%s" % kv] for kv in a.over.items()), [])   # 续跑时是记下的那份

    for s in STAGES:
        if s not in want:
            continue
        cur = runlog.read_json(os.path.join(run.dir, s, "stage.json"), {})
        if runlog.stage_usable(cur) and not a.force:
            print("== %s: already done, skipping" % s)
            continue
        if s != "dse" and a.design is None:
            sel = os.path.join(run.dir, "dse", "selected.json")
            if roots.workspace() and os.path.dirname(os.path.realpath(run.dir)) == os.path.realpath(roots.runs_root()):
                try:
                    sel = roots.run_design("dse", os.path.basename(os.path.realpath(run.dir)))
                except roots.RootsError as e:
                    sys.exit("--design dse：%s" % e)
            if not os.path.exists(sel):
                sys.exit("--design dse needs a design point selected by the dse stage first (%s)" % sel)
            des = T.load_design(sel)
            a.design = des.path
            runlog.Run.open(run.dir, design=roots.rel(sel, ROOT))
        try:
            runlog.require(run, s, given={"design": a.design} if a.design else None)
        except runlog.MissingInput as e:
            raise e.exit()
        print("== %s" % s, flush=True)
        if s == "config":
            stage_config(run, a)
            continue
        if s == "report":
            stage_report(run, a)
            continue
        if s in ("dse", "sim", "export"):
            box = box or Container(a.container)
            dz = box.path(a.design) if a.design else None
            which = ["--spec", box.path(a.spec)] if a.spec else ["--target", a.target]
            script = {"dse": ["scripts/dse_cnn.py"] + which + ["--jobs", str(a.jobs)],
                      "sim": ["scripts/HW/net_sim.py", "--design", dz] + sets,
                      "export": ["scripts/Netlist/net_export.py", "--design", dz] + sets}[s]
            rc = box.run(["python3", "-u"] + script + ["--run", box.path(run.dir)])
        elif s == "rtl":
            box = box or Container(a.container)
            dz = box.path(a.design)
            # 工作目录（SV、存储模型、testbench、DDR 初值，十几 MB）不进运行目录；跑完只把结果与
            # 日志落进 rtl/，工作目录删掉。
            work = work_dir(run, "rtl")
            os.makedirs(work, exist_ok=True)
            argv = ["python3", "-u", "scripts/HW/net_sim.py", "--tier5", "--design", dz,
                    "--work", box.path(work), "--run", box.path(run.dir)] + sets
            rc = box.run(argv)
            # 片上 sequencer 的整网一轮就够（一个核）；host 逐层定序时第 k + 1 层的输入要等第 k 层
            # 跑完才有，所以一层一轮：备输入 -> 送算力机 -> 再备，直到不再 pending。
            rounds = 0
            while rc == 3 and rounds < 256:
                rounds += 1
                run.event("progress", stage="rtl", msg="Round %d: inputs ready, sending to the execution backend for compilation and simulation" % rounds)
                rc = subprocess.run(["python3", os.path.join(ROOT, "scripts", "RTL", "net_rtl.py"),
                                     "exec", work]).returncode
                rc = box.run(argv) if rc == 0 else rc
            if rc == 0:
                drop_work(work)
        if rc:
            run.event("run_end", status="failed", stage=s)
            sys.exit("Stage %s failed (exit code %d), see %s/%s/stage.log" % (s, rc, run.dir, s))
    run.event("run_end", status="ok")
    print("Done: %s" % run.dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
