"""siepic_netlist runner：版图 → SPICE 网表（含波导长度）与器件 / 网络 JSON。
参数：gds、out_spi、out_json、result、cell（可选）、opt_in（可选；版图里有多个 opt_in 标签时必须指定）。
器件的 in_pdk：该单元在 EBeam 的 opics 紧凑模型里有模型 = true；调制器 / 探测器等不在 PDK 内的器件 = false，model_source 标 "theory (not in PDK)"。"""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rt  # noqa: E402

THEORY = "theory (not in PDK)"
EBEAM = "SiEPIC EBeam PDK (opics_ebeam)"


def _model_names():
    import siepic_ebeam_pdk
    sys.path.append(os.path.join(os.path.dirname(siepic_ebeam_pdk.__file__), "pymacros"))
    import opics_ebeam as lib
    return set(lib.component_factory) | {"ebeam_dc_halfring_straight"}


def run(a):
    ly = rt.load_layout(a["gds"])
    top = rt.pick_top(ly, a.get("cell"))
    labels = rt.opt_in_labels(ly, top)
    sel = a.get("opt_in")
    if sel:
        if sel not in labels:
            raise rt.UserError("opt_in_not_found", "No opt_in label %r in the layout (available: %s)" % (sel, ", ".join(labels) or "none"))
    elif len(labels) == 1:
        sel = labels[0]
    elif not labels:
        raise rt.UserError("opt_in_missing", "The layout has no opt_in label (no text starting with opt_in on the Text layer of top cell %s); netlist extraction needs it to mark the optical-input grating coupler" % top.name)
    else:
        raise rt.UserError("opt_in_ambiguous", "The layout has several opt_in labels (%s); specify one with the opt_in parameter" % ", ".join(labels))
    text, main, ndet, dets = top.spice_netlist_export(verbose=False, opt_in_selection_text=[sel])
    if not text:
        raise rt.UserError("netlist_empty", "No netlist was extracted: check the layout connectivity and component recognition with siepic_verify first")
    full = text + main
    with open(a["out_spi"], "w", encoding="utf-8") as f:
        f.write(full)
    models = _model_names()
    comps = []
    for c in top.find_components():
        name = c.component
        inpdk = name in models or name.replace("ebeam_", "") in models
        comps.append({"component": name, "idx": c.idx, "params": c.params, "in_pdk": inpdk,
                      "model_source": EBEAM if inpdk else THEORY})
    lens = [float(m) for m in re.findall(r"wg_length=([0-9.eE+-]+)", full)]
    nets = sorted(set(re.findall(r"N\$\d+", full)))
    off = sorted({c["component"] for c in comps if not c["in_pdk"]})
    return {"top_cell": top.name, "opt_in": sel, "n_components": len(comps), "n_nets": len(nets), "n_detectors": int(ndet),
            "total_wg_length_um": round(sum(lens) * 1e6, 3), "wg_lengths_um": [round(x * 1e6, 3) for x in lens],
            "components": comps, "offprocess_components": off}


if __name__ == "__main__":
    sys.exit(rt.main(run))
