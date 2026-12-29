"""siepic_sim runner：SPICE 网表 → opics（SiEPIC 自带的 opics_ebeam 紧凑模型数据）→ S 参数。
参数：netlist、out_json、out_npz、result、lambda_min_nm / lambda_max_nm / n_points（可选，缺省用网表里 SiEPIC 写的波长扫描）、work（可写目录）、
lut_exact（可选，缺省 false：见下）。

查表修正：SiEPIC.opics.utils.LUT_reader 的数据查找对 XML 里的字符串与参数数值比较，永远不相等，**总是返回表里最后一项**（源码注释自己写了 "Look-up is not working. returns the last one each time"）。
所以缺省下半环耦合器（ebeam_dc_halfring_straight）的 S 参数与网表里的 r、g 无关（总是表里最后一项：r=10 µm、g=0.2 µm、耦合长度 4 µm）。
lut_exact = true 时改成按数值精确匹配（相对容差 1e-6）：匹配不到抛 UserError lut_no_match（列出表里的数据点），不做插值 / 就近取值。只对半环耦合器的查表（EXACT_LUTS）生效，其它器件的查表保持原行为。缺省行为与输出不变。

只读挂载 / 只读 venv 下 opics 首次仿真要往 CML 数据目录写 .npz 缓存：把 siepic_ebeam_pdk 包复制到 work 下并置于 sys.path 最前（不写镜像里的包，也不写 /pdk）。
opics_ebeam 缺 ebeam_dc_halfring_straight（只有 DC_halfring）：在 component_factory 里加别名。"""
import importlib
import importlib.util
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rt  # noqa: E402

ENGINE = "opics"
EXACT_LUTS = ("te_ebeam_dc_halfring_straight.xml",)
ALIASES = {"ebeam_dc_halfring_straight": "DC_halfring"}


class LutNoMatch(Exception):
    pass


def _install_exact_lut():
    """把 SiEPIC.opics.utils.LUT_reader 换成按数值精确匹配的版本（只在本进程内；见模块文档）。"""
    import SiEPIC.opics.utils as U

    def close(a, b):
        return abs(a - b) <= 1e-6 * max(abs(a), abs(b), 1e-12)

    orig = U.LUT_reader

    def exact(filedir, lutfilename, lutdata):
        if lutfilename not in EXACT_LUTS:   # 其它器件（波导的查表参数含 length 等非表内键）保持原行为
            return orig(filedir, lutfilename, lutdata)
        xml = U.parse(filedir / lutfilename)
        want = {k: float(v) for k, v in lutdata}
        table = []
        for node in xml.getroot().iter("association"):
            row = {v.attrib["name"]: v.text for v in node.iter("value")}
            if all(k in row and close(float(row[k]), w) for k, w in want.items()):
                return list(row.values())[-1].split(";"), xml, node
            table.append({k: row[k] for k in want if k in row})
        raise LutNoMatch("Parameter %s is not among the data points of %s (%d points: %s); no interpolation, no nearest-point substitution" % (want, lutfilename, len(table), table))
    U.LUT_reader = exact


def _writable_pdk(work):
    spec = importlib.util.find_spec("siepic_ebeam_pdk")
    src = os.path.dirname(spec.origin)
    dst = os.path.join(work, "pylib")
    os.makedirs(dst, exist_ok=True)
    shutil.copytree(src, os.path.join(dst, "siepic_ebeam_pdk"), dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
    # NetlistProcessor 每次 reload(opics_ebeam)，运行时给模块打别名会被冲掉：别名写进这份临时副本的 opics_ebeam/__init__.py 末尾（只改副本，不碰镜像里的包）
    init = os.path.join(dst, "siepic_ebeam_pdk", "pymacros", "opics_ebeam", "__init__.py")
    if not os.path.isfile(init):
        raise rt.UserError("pdk_layout_changed", "siepic_ebeam_pdk has no pymacros/opics_ebeam/__init__.py (did the PDK version change?), cannot add the alias for opics")
    with open(init, "a", encoding="utf-8") as f:
        f.write("\n# epda: opics_ebeam lacks ebeam_dc_halfring_straight (only DC_halfring exists)\n")
        for k, v in ALIASES.items():
            f.write("component_factory.setdefault(%r, component_factory[%r])\n" % (k, v))
    sys.path.insert(0, dst)
    importlib.invalidate_caches()
    return dst


def run(a):
    import numpy as np
    _writable_pdk(a["work"])
    lut_exact = bool(a.get("lut_exact"))
    import siepic_ebeam_pdk
    sys.path.append(os.path.join(os.path.dirname(siepic_ebeam_pdk.__file__), "pymacros"))
    import opics_ebeam  # noqa: F401  （只为确认可 import；别名在副本里）
    from SiEPIC.opics import libraries
    from SiEPIC.opics.network import Network
    from SiEPIC.opics.utils import netlistParser, NetlistProcessor
    from SiEPIC.opics.globals import C
    if lut_exact:
        _install_exact_lut()
    spi = a["netlist"]
    data = netlistParser(spi).readfile()
    try:
        sub = NetlistProcessor(spi, Network, libraries, C, data, verbose=False)
        lam_override = None
        if a.get("lambda_min_nm") is not None:
            n = int(a.get("n_points") or 2000)
            lam_override = np.linspace(a["lambda_min_nm"] * 1e-9, a["lambda_max_nm"] * 1e-9, n)
            sub.f = C / lam_override
        sub.simulate_network()
    except LutNoMatch as e:
        raise rt.UserError("lut_no_match", "The EBeam compact model (lut_exact) has no data point for these parameters: %s" % e)
    except Exception as e:  # noqa: BLE001  缺模型等
        if "Missing OPICS compact model" in str(e) or "compact model" in str(e):
            raise rt.UserError("model_missing", "The netlist contains components for which opics has no compact model: %s. They are outside the EBeam process (modulators / detectors etc.); simulate them with a theory-model stage" % e)
        raise
    res = sub.sim_result.get_data()
    lam = C / sub.f
    order = np.argsort(lam)
    lam = lam[order]
    pairs, db_arrays, npz = {}, {}, {"lam": lam}
    for k, v in res.items():
        if not k.startswith("S_"):
            continue
        v = np.asarray(v)[order]
        # get_data() 已是 dB（对拍用例核对过）；复数则按 20log10|S|
        db = 20 * np.log10(np.abs(v) + 1e-30) if np.iscomplexobj(v) else v.astype(float)
        db = np.clip(db, -200.0, None)
        i, j = k.split("_")[1:3]
        pairs[k] = {"i": int(i), "j": int(j), "max_db": round(float(db.max()), 4), "min_db": round(float(db.min()), 4),
                    "at_1550nm_db": round(float(db[int(np.argmin(abs(lam - 1.55e-6)))]), 4), "t_db": [round(float(x), 4) for x in db]}
        npz[k] = db
    np.savez(a["out_npz"], **npz)
    return {"schema": "siepic_sparams/1", "engine": ENGINE, "engine_version": getattr(sys.modules.get("SiEPIC.opics"), "__version__", None),
            "model_set": "SiEPIC.opics + opics_ebeam (EBeam CML source_data)", "lut_mode": "exact" if lut_exact else "legacy (always the last table entry)", "unit": "dB (power transmission 20*log10|S|)",
            "n_points": int(len(lam)), "wavelength_nm": [round(float(x) * 1e9, 5) for x in lam],
            "wavelength_range_nm": [round(float(lam.min()) * 1e9, 4), round(float(lam.max()) * 1e9, 4)],
            "n_ports": int(sub.sim_result.nports), "pairs": pairs}


if __name__ == "__main__":
    sys.exit(rt.main(run))
