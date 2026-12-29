#!/usr/bin/env python3
"""综合 / 签核流程的 PDK 描述：每个 PDK 一份 JSON，这里是唯一的读取入口。

此前 sky130 的库路径、单元名正则、触发器时序常数、DONT_USE 清单、LEF / 站点 / 线 RC 散在
synth.py、5 个 OpenROAD tcl 和 slurm 脚本里。现在这些事实各只写一处：

  <pdk>.json   库、单元名、FF 常数、SDC 数字、DONT_USE、使用限制
  <pdk>.tcl    OpenROAD 平台：读 LEF、线 RC、布图 / 布轨 / 引脚、DONT_USE（tcl 里的事不进 JSON）

名字：`sky130hd`；只给 pnr 环节用的 `gf180mcuD`、`ihp-sg13g2`（`pnr_names()`，不进 `names()`）；ICsprout55 按 Vt 分三档 `ics55-rvt` / `ics55-lvt` / `ics55-hvt`。

命令行（服务端脚本用）：
    pdk.py show NAME            解析后的描述（JSON）
    pdk.py shell NAME           `eval` 用的 shell 变量（PDK_NAME / PDK_LIB / PDK_MOUNTS）
    pdk.py envfile NAME PATH    写容器的 --env-file（tcl 读 $env(PDK_*)）
    pdk.py restriction NAME     使用限制原文（没有则无输出）
    pdk.py orfs-prepenv NAME PATH   写 ORFS prep 环节的 --env-file（tie / 缓冲单元、techmap）
    pdk.py orfs-platform NAME DIR   在 DIR/<NAME>/ 生成 ORFS 自定义平台（config.mk + 5 个 tcl）；
                                    sky130hd 用镜像自带平台，不生成（退出码 3）
    pdk.py list
"""

import hashlib
import json
import os
import re
import shlex
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
#: 容器内挂 pdk/ 目录的位置；tcl 里 `source /pdk/...`。
CONTAINER_PDK_DIR = "/pdk"


class PdkError(RuntimeError):
    pass


#: 服务端工作目录：服务端路径（liberty、ICS55 数据根）都写成相对它的路径（pdks/…），不在描述里内置任何绝对路径。
#: 客户端经 ssh 传入（来自执行后端配置，scripts/common/exec_backend.py 的 workdir）；没设时服务端路径解析不出来，
#: 只做描述用途（show / restriction / 本地 libs）不受影响，要服务端路径的命令（shell / envfile / orfs-platform）报错，不猜。
ENV_ROOT = "ACCEL_ROOT"


def server_root():
    v = os.environ.get(ENV_ROOT)
    return v.rstrip("/") if v else None


def _server_path(rel):
    root = server_root()
    return os.path.join(root, rel) if root else None


def need_server_paths(d):
    """要服务端路径的用法（shell / envfile / orfs-platform）调用：解析不出来就报错。"""
    if d.get("liberty_server") is None or (d.get("data_root_rel") and not d.get("data_root")):
        raise PdkError(f"{d['name']} 的服务端路径需要环境变量 {ENV_ROOT}（执行后端的工作目录；由客户端经 ssh 传入）"
                       + (f"，或 {d['data_root_env']} 指到工艺数据根" if d.get("data_root_env") else "") + "，没设置")


def _read(name):
    with open(os.path.join(HERE, name)) as f:
        return json.load(f)


#: 只有 pnr 环节（ORFS 整流程）用的 PDK：用镜像自带的 ORFS 平台，没有为综合 / STA / 功耗流程标定（库、FF 常数、SDC 数字），
#: 所以不进 names()（综合脚本的 --pdk 选项取 names()），进 pnr_names()。
PNR_ONLY = ("gf180mcuD", "ihp-sg13g2")


#: ics55 的 pnr 选项：生成平台（不是镜像自带），数据来自 pdk_open.py 登记的 ics55；只开放端到端跑过的 RVT（LVT / HVT 同一生成器，没跑过）。
PNR_ICS55 = ("ics55-rvt",)


def _ics55_variants():
    """ics55.json 的 Vt 档；这份描述不在的发布（开源版不带 ICsprout55）里没有这些档，不当错误。"""
    return _read("ics55.json")["variants"] if os.path.isfile(os.path.join(HERE, "ics55.json")) else {}


def names():
    out = ["sky130hd"]
    out += [f"ics55-{v}" for v in _ics55_variants()]
    return out


def pnr_names():
    """pnr 环节可选的 PDK：综合流程认的 sky130hd + 只给 pnr 用的 PNR_ONLY。"""
    return ["sky130hd"] + list(PNR_ONLY) + [n for n in PNR_ICS55 if n[6:] in _ics55_variants()]


def _expand(obj, vars_):
    """把 `{V}` / `{vt_name}` 展开到字符串里（只展开已给的键，别的花括号原样）。"""
    if isinstance(obj, str):
        for k, v in vars_.items():
            obj = obj.replace("{" + k + "}", v)
        return obj
    if isinstance(obj, dict):
        return {k: _expand(v, vars_) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_expand(v, vars_) for v in obj]
    return obj


def load(name):
    """解析后的描述。ICS55 的 `{V}` 模板按 Vt 展开，路径拼上数据根目录。"""
    if name == "sky130hd":
        d = _read("sky130hd.json")
        d["libs"] = d["liberty"]["local_candidates"]
        d["liberty_server"] = _server_path(d["liberty"]["server_rel"])
        d["known_liberty"] = {h: i for h, i in d["liberty"]["known"].items()}
        d["data_root"] = d["data_root_rel"] = None
        d["dont_use_cells"] = list(d["dont_use"])
        d["dont_use_regex"] = None
        d["tech_lef"] = d["sc_lef"] = None
    elif name in PNR_ONLY:
        d = _read(name + ".json")
        d["libs"] = []
        d["liberty_server"] = d["tech_lef"] = d["sc_lef"] = None
        d["known_liberty"] = {}
        d["data_root"] = d["data_root_rel"] = None
        d["dont_use_cells"] = []
        d["dont_use_regex"] = None
    elif name.startswith("ics55-") and name[6:] in _ics55_variants():
        raw = _read("ics55.json")
        var = name[6:]
        vv = raw["variants"][var]
        d = _expand({k: v for k, v in raw.items() if k not in ("variants", "known_sha256")},
                    {k: v for k, v in vv.items() if isinstance(v, str)})
        if "ff" in vv:      # 各档触发器常数；没写的档共用顶层 ff
            d["ff"] = dict(vv["ff"])
        # 数据根：环境变量显式指（绝对路径）> 服务端工作目录 / data_root_rel；都没有则为 None（路径只作相对写法）
        root = os.environ.get(d["data_root_env"]) or _server_path(d["data_root_rel"])
        d["data_root"] = root
        rel = d["liberty"]["rel_path"]
        base = root or d["data_root_rel"]
        d["libs"] = [os.path.join(base, rel)]
        d["liberty_server"] = os.path.join(root, rel) if root else None
        d["known_liberty"] = {raw["known_sha256"][var]: d["liberty"]["known_info"]}
        d["dont_use_cells"] = []
        oo = d["openroad"]
        d["tech_lef"] = os.path.join(base, oo["tech_lef"])
        d["sc_lef"] = os.path.join(base, oo["sc_lef"])
        g = d["orfs"].get("gds")
        d["gds_file"] = os.path.join(root, g["std_cell_rel"]) if root and g else None
        d["layermap"] = os.path.join(root, g["layermap_rel"]) if root and g else None
    else:
        raise PdkError(f"未知 PDK {name!r}（可选：{', '.join(names())}）")
    d["name"] = name
    d["orfs"] = d.get("orfs") or {}
    d["platform_tcl"] = d["openroad"]["platform_tcl"]
    d["banner"] = banner(d)
    return d


def gds_problem(d):
    """出 GDS 缺什么（None = 齐全）。数据根下要有标准单元 GDS 和上游层映射；缺了不猜、不拿别的凑。"""
    if not (d.get("orfs") or {}).get("gds"):
        return None if d["name"] == "sky130hd" else f"{d['name']} 的描述里没有 GDS 项"
    if not d.get("data_root"):
        return f"{d['name']} 的数据根未设置（{d.get('data_root_env')} 或 {ENV_ROOT}）"
    miss = [f for f in (d["gds_file"], d["layermap"]) if not os.path.isfile(f)]
    if miss:
        return ("缺少 " + "、".join(miss) + "：数据根不是 pdk_open 登记的 ics55（固定提交 + 发布包），"
                "用 `pdk_open.py fetch ics55 --root R` 取，再把 ACCEL_ICS55_PDK 指到 R/ics55")
    return None


def banner(d):
    """每份报告 / 平台描述首页要写的限制（没有限制的 PDK 返回空串）。"""
    r = d.get("restriction")
    if not r:
        return ""
    st = d.get("data_status")
    return f"[PDK 使用限制] {d['name']}：{r}" + (f" 本流程数字一律标「{st}」。" if st else "")


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def liberty_cells(path):
    """liberty 里的单元名（按出现顺序）。"""
    out = []
    pat = re.compile(r'^\s*cell\s*\(\s*"?([^")\s]+)"?\s*\)')
    with open(path, errors="replace") as f:
        for ln in f:
            m = pat.match(ln)
            if m:
                out.append(m.group(1))
    return out


def dont_use(d, liberty_path=None):
    """要从综合 / 修复里排除的单元名。清单型直接给；正则型从 liberty 的单元名里挑。"""
    cells = list(d["dont_use_cells"])
    if d.get("dont_use_regex"):
        lib = liberty_path or d["libs"][0]
        rx = re.compile(d["dont_use_regex"])
        cells += [c for c in liberty_cells(lib) if rx.search(c)]
    return cells


def container_mounts(d):
    """跑 OpenROAD 容器要的 `-v`（pdk/ 目录与工艺数据根，都只读、原路径）。"""
    a = ["-v", f"{HERE}:{CONTAINER_PDK_DIR}:ro"]
    if d.get("data_root_rel"):
        need_server_paths(d)
    if d["data_root"]:
        a += ["-v", f"{d['data_root']}:{d['data_root']}:ro"]
    return a


def container_env(d):
    """容器环境变量（tcl 读 `$env(PDK_*)`）。经 `docker run --env-file` 传，值里的空格 / 中文
    标点不必过 shell 引号。"""
    e = {"PDK_NAME": d["name"], "PDK_PLATFORM": d["platform_tcl"]}
    if d["banner"]:
        e["PDK_BANNER"] = d["banner"]
    if d.get("data_root_rel"):
        need_server_paths(d)
    if d["data_root"]:
        e["PDK_TECH_LEF"], e["PDK_SC_LEF"] = d["tech_lef"], d["sc_lef"]
    if d["openroad"]["set_dont_use"] and d.get("dont_use_regex"):
        e["PDK_DONT_USE_RE"] = d["dont_use_regex"]
    wr = d.get("wire_rc")
    if wr:
        e["PDK_SIGNAL_LAYER"], e["PDK_CLOCK_LAYER"] = wr["signal_layer"], wr["clock_layer"]
    # 线 RC 的覆盖（敏感性实验用），只在调用者环境里设了才传：层名，或显式 "R C"（kΩ/µm pF/µm，
    # liberty 单位；优先于层名）。
    for k in ("PDK_SIGNAL_LAYER", "PDK_CLOCK_LAYER", "PDK_SIGNAL_RC", "PDK_CLOCK_RC"):
        if os.environ.get("ACCEL_" + k):
            e[k] = os.environ["ACCEL_" + k]
    return e


def write_env_file(d, path):
    with open(path, "w") as f:
        for k, v in container_env(d).items():
            f.write(f"{k}={v}\n")


def orfs_prep_env(d):
    """ORFS prep 环节（orfs/prep.tcl）的环境变量：tie / 缓冲单元与 techmap。"""
    o = d["orfs"]
    e = {
        "ACCEL_TIEHI_CELL": o["tie_hi"]["cell"], "ACCEL_TIEHI_PORT": o["tie_hi"]["pin"],
        "ACCEL_TIELO_CELL": o["tie_lo"]["cell"], "ACCEL_TIELO_PORT": o["tie_lo"]["pin"],
        "ACCEL_BUF_CELL": o["min_buf"]["cell"], "ACCEL_BUF_IN": o["min_buf"]["in"],
        "ACCEL_BUF_OUT": o["min_buf"]["out"],
    }
    if o.get("lpflow_map"):
        e["ACCEL_LPFLOW_MAP"] = "/work/" + o["lpflow_map"]
    return e


def write_orfs_prep_env(d, path):
    with open(path, "w") as f:
        for k, v in orfs_prep_env(d).items():
            f.write(f"{k}={v}\n")


def _gds_lines(d):
    """GDS_FILES / KLAYOUT_TECH_FILE / GDS_LAYER_MAP 三行（数据齐全时）；没有则空串（平台只到布线 + 报告）。"""
    if not d["orfs"].get("gds") or gds_problem(d):
        return ""
    return (f"export GDS_FILES ?= {d['gds_file']}\n"
            "export KLAYOUT_TECH_FILE ?= $(PLATFORM_DIR)/ics55.lyt\n"
            "export GDS_LAYER_MAP ?= $(PLATFORM_DIR)/ics55_edi2gds.layermap\n")


def _orfs_config_mk(d, dont_use_cells):
    o = d["orfs"]
    r = o["routing_layers"]
    vdd = d["liberty"]["known_info"]["vdd"]
    du = " \\\n    ".join(dont_use_cells)
    return f"""# 由 scripts/Netlist/pdk/pdk.py orfs-platform 生成，不要手改：改 {d['name'].split('-')[0]}.json。
# {d['banner']}
# 沙箱数据 / 未验证。没有 DRC / LVS 签核卡 / RCX 规则；GDS 由 pdk_open 取的数据出，见 pdk/README.md。
export PROCESS = {o['process']}

export TECH_LEF ?= {d['tech_lef']}
export SC_LEF ?= {d['sc_lef']}
export LIB_FILES ?= {d['liberty_server']}
{_gds_lines(d)}
export DONT_USE_CELLS += \\
    {du}
export FILL_CELLS ?= {' '.join(o['fill_cells'])}

export TIEHI_CELL_AND_PORT = {o['tie_hi']['cell']} {o['tie_hi']['pin']}
export TIELO_CELL_AND_PORT = {o['tie_lo']['cell']} {o['tie_lo']['pin']}
export MIN_BUF_CELL_AND_PORTS = {o['min_buf']['cell']} {o['min_buf']['in']} {o['min_buf']['out']}
export ABC_DRIVER_CELL = {o['abc_driver_cell']}
export ABC_LOAD_IN_FF = 5

export PLACE_SITE = {o['site']}
export IO_PLACER_H ?= {o['io_layers']['h']}
export IO_PLACER_V ?= {o['io_layers']['v']}
export PDN_TCL ?= $(PLATFORM_DIR)/pdn.tcl
export TAP_CELL_NAME = {o['tap_cell']}
export TAPCELL_TCL ?= $(PLATFORM_DIR)/tapcell.tcl
export MACRO_PLACE_HALO ?= 40 40

export PLACE_DENSITY ?= {o['place_density']}

export MIN_ROUTING_LAYER ?= {r['min']}
export MIN_CLK_ROUTING_LAYER ?= {r['min_clk']}
export MAX_ROUTING_LAYER ?= {r['max']}
export FASTROUTE_TCL ?= $(PLATFORM_DIR)/fastroute.tcl

export PWR_NETS_VOLTAGES ?= VDD {vdd}
export GND_NETS_VOLTAGES ?= VSS 0.0
export IR_DROP_LAYER ?= {o['pdn']['rail']['layer']}
"""


def _orfs_pdn_tcl(d):
    p = d["orfs"]["pdn"]
    lines = [
        "add_global_connection -net {VDD} -inst_pattern {.*} -pin_pattern {^VDD$} -power",
        "add_global_connection -net {VSS} -inst_pattern {.*} -pin_pattern {^VSS$} -ground",
        "global_connect",
        "set_voltage_domain -name {CORE} -power {VDD} -ground {VSS}",
        f"define_pdn_grid -name {{grid}} -voltage_domains {{CORE}} -pins {{{p['pin_layer']}}}",
        f"add_pdn_stripe -grid {{grid}} -layer {{{p['rail']['layer']}}} -width {{{p['rail']['width_um']}}} -followpins",
    ]
    for st in p["straps"]:
        lines.append(f"add_pdn_stripe -grid {{grid}} -layer {{{st['layer']}}} -width {{{st['width_um']}}} "
                     f"-pitch {{{st['pitch_um']}}} -offset {{{st['offset_um']}}}")
    chain = [p["rail"]["layer"]] + [st["layer"] for st in p["straps"]]
    for a, b in zip(chain, chain[1:]):
        lines.append(f"add_pdn_connect -grid {{grid}} -layers {{{a} {b}}}")
    return "# 由 pdk.py orfs-platform 生成。沙箱数据 / 未验证：straps 是假设值。\n" + "\n".join(lines) + "\n"


def orfs_platform_files(d, dont_use_cells):
    """自定义 ORFS 平台的文件名 -> 内容。线 RC / 布轨回调 /pdk 下的 ics55.tcl（单一来源）。"""
    plat = "source /pdk/common.tcl\nsource /pdk/%s\n" % d["platform_tcl"]
    return {
        "config.mk": _orfs_config_mk(d, dont_use_cells),
        "setRC.tcl": "# 由 pdk.py orfs-platform 生成；顺带把使用限制打进每个环节的日志\n" + plat + "pdk_banner\npdk_wire_rc\n",
        "make_tracks.tcl": "# 由 pdk.py orfs-platform 生成\n" + plat + "pdk_make_tracks\n",
        "pdn.tcl": _orfs_pdn_tcl(d),
        "tapcell.tcl": ("# 由 pdk.py orfs-platform 生成\n"
                        f"tapcell -distance {d['orfs']['tap_distance_um']} "
                        '-tapcell_master "$::env(TAP_CELL_NAME)"\n'),
        "fastroute.tcl": ("# 由 pdk.py orfs-platform 生成；层范围同 sky130hd 平台的写法\n"
                          "set_global_routing_layer_adjustment $::env(MIN_ROUTING_LAYER)-$::env(MAX_ROUTING_LAYER) 0.2\n"
                          "set_routing_layers -clock $::env(MIN_CLK_ROUTING_LAYER)-$::env(MAX_ROUTING_LAYER)\n"
                          "set_routing_layers -signal $::env(MIN_ROUTING_LAYER)-$::env(MAX_ROUTING_LAYER)\n"),
    }


def write_orfs_platform(d, outdir, liberty_path=None):
    """在 outdir/<name>/ 写平台；返回目录。DONT_USE 按 liberty 单元名展开（服务端视角的 liberty）。"""
    if d["orfs"].get("builtin_platform"):
        raise PdkError(f"{d['name']} 用 ORFS 镜像自带平台，不生成")
    need_server_paths(d)
    o = d["orfs"]
    # ORFS 按名字直接用的单元（tie / tap / filler）不进 DONT_USE：dont_use 只管 resizer 与综合挑选，
    # 同名单元按名插入本不受影响，列进去只会让 tie / tap / fill 的查找多一层失败面（sky130hd 平台也不列）。
    named = {o["tie_hi"]["cell"], o["tie_lo"]["cell"], o["tap_cell"], *o["fill_cells"]}
    cells = [c for c in dont_use(d, liberty_path or d["liberty_server"]) if c not in named]
    pdir = os.path.join(outdir, d["name"])
    os.makedirs(pdir, exist_ok=True)
    for fn, text in orfs_platform_files(d, cells).items():
        with open(os.path.join(pdir, fn), "w") as f:
            f.write(text)
    if o.get("gds") and not gds_problem(d):
        if HERE not in sys.path:
            sys.path.insert(0, HERE)
        import ics55_layout
        try:
            ics55_layout.generate(d["layermap"], pdir, d["tech_lef"])
        except (ics55_layout.LayoutError, OSError) as e:
            raise PdkError(f"{d['name']} 的版图描述文件生成失败：{e}")
    return pdir


def shell_vars(d):
    """服务端 shell 脚本 `eval` 的变量。路径取服务端视角（liberty_server）。"""
    q = shlex.quote
    need_server_paths(d)
    return "\n".join([
        f"PDK_NAME={q(d['name'])}",
        f"PDK_LIB={q(d['liberty_server'])}",
        f"PDK_MOUNTS={q(' '.join(shlex.quote(x) for x in container_mounts(d)))}",
    ])


def image_liberty(d):
    """工具镜像自带的 liberty（本地后端用）。没有的 PDK（ICS55：数据不进镜像、也不挂进容器）直接报错。"""
    p = d["liberty"].get("image_path")
    if not p:
        raise PdkError(f"本地后端只支持 ORFS 镜像自带的 PDK，{d['name']} 的库不在镜像里")
    return p


def main(argv):
    if len(argv) >= 2 and argv[1] == "list":
        print("\n".join(names()))
        return 0
    if argv[1:2] == ["envfile"] and len(argv) == 4:
        try:
            write_env_file(load(argv[2]), argv[3])
        except PdkError as e:
            print(f"pdk.py: {e}", file=sys.stderr)
            return 2
        return 0
    if argv[1:2] in (["orfs-prepenv"], ["orfs-platform"]) and len(argv) == 4:
        try:
            d = load(argv[2])
            if argv[1] == "orfs-prepenv":
                write_orfs_prep_env(d, argv[3])
            else:
                print(write_orfs_platform(d, argv[3]))
        except PdkError as e:
            print(f"pdk.py: {e}", file=sys.stderr)
            return 3 if "自带平台" in str(e) else 2
        return 0
    if len(argv) != 3 or argv[1] not in ("show", "shell", "restriction", "image-liberty"):
        print(__doc__, file=sys.stderr)
        return 2
    try:
        d = load(argv[2])
    except PdkError as e:
        print(f"pdk.py: {e}", file=sys.stderr)
        return 2
    if argv[1] == "show":
        print(json.dumps(d, indent=1, ensure_ascii=False))
    elif argv[1] == "image-liberty":
        try:
            print(image_liberty(d))
        except PdkError as e:
            print(f"pdk.py: {e}", file=sys.stderr)
            return 2
    elif argv[1] == "shell":
        try:
            print(shell_vars(d))
        except PdkError as e:
            print(f"pdk.py: {e}", file=sys.stderr)
            return 2
    elif d["banner"]:
        print(d["banner"])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
