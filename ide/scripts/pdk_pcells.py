#!/usr/bin/env python3
"""PDK 自带的 KLayout PCell 库：在模拟工具容器里跑（要 klayout Python 模块和 PDK 的依赖）。

  pdk_pcells.py list  PDK_ROOT PDK
      -> JSON {libraries: [{name, cells: [{name, params: [{name, label, kind, default, unit, choices}]}]}], notes}
  pdk_pcells.py build PDK_ROOT PDK LIB CELL PARAMS_JSON OUT_GDS
      -> JSON {gds, bbox, params}（params 是 PDK 回调重算后的参数；写一个以 OUT_GDS 文件名为名的顶层单元，里面放一个 PCell 实例）

有的 PCell（gf180 基于 gdsfactory 的那些）会在当前目录写临时文件：调用方要在可写的临时目录里运行。
参数只列出界面能编辑的：数值、整数、布尔、字符串（含下拉选项），隐藏和只读的不列；图层、形状类参数保持缺省。
"""
import json
import os
import sys

import pya

T = pya.PCellParameterDeclaration
# 只给 PDK 自己的编辑界面用的参数（sg13g2 的 CDF 版本号、显示方式），不列
SKIP_PARAMS = {'cdf_version', 'Display'}


def load_sg13g2(root):
    base = os.path.join(root, 'ihp-sg13g2', 'libs.tech', 'klayout', 'python')
    sys.path += [base, os.path.join(base, 'pycell4klayout-api', 'source', 'python')]
    import sg13g2_pycell_lib  # noqa: F401  导入时注册 SG13_dev 等库


def load_sky130(root):
    sys.path.insert(0, os.path.join(root, 'sky130A', 'libs.tech', 'klayout', 'python'))
    from cells import sky130
    sky130()


def load_gf180(root):
    os.environ.setdefault('GF_PDK_OPTION', 'D')
    sys.path.insert(0, os.path.join(root, 'gf180mcuD', 'libs.tech', 'klayout', 'tech', 'pymacros'))
    notes = []
    try:
        from cells import gf180mcu
        gf180mcu()
    except Exception as e:  # 基于 gdsfactory 的那部分依赖 gdsfactory 的版本
        notes.append(f'gf180mcu gdsfactory-based PCells not loaded: {e}')
    from klayout_api_cells import gf180mcu_klayoutapi
    gf180mcu_klayoutapi()
    return notes


LOADERS = {'ihp-sg13g2': load_sg13g2, 'sky130A': load_sky130, 'gf180mcuD': load_gf180}


def load(root, pdk):
    """加载 PDK 的 PCell 库，返回新注册的库和说明"""
    if pdk not in LOADERS:
        raise SystemExit(f'no PCell loader for PDK {pdk!r}')
    before = set(pya.Library.library_ids())
    notes = LOADERS[pdk](root) or []
    libs = [pya.Library.library_by_id(i) for i in pya.Library.library_ids() if i not in before]
    return [lib for lib in libs if lib.layout().pcell_names()], notes


def kind_of(p):
    if p.type in (T.TypeDouble,):
        return 'number'
    if p.type == T.TypeInt:
        return 'int'
    if p.type == T.TypeBoolean:
        return 'bool'
    if p.type == T.TypeString:
        return 'string'
    return None


def describe(lib, name):
    decl = lib.layout().pcell_declaration(name)
    params = []
    for p in decl.get_parameters():
        kind = kind_of(p)
        if not kind or p.hidden or p.readonly or p.name in SKIP_PARAMS:
            continue
        default = p.default
        if kind == 'bool':
            default = bool(default)
        if kind in ('number', 'int') and isinstance(default, str):
            try:
                default = float(default)
            except ValueError:
                pass
        entry = {'name': p.name, 'label': p.description or p.name, 'kind': kind, 'default': default, 'unit': p.unit or None}
        values = list(p.choice_values())
        if values:
            entry['choices'] = [{'value': v, 'label': str(d).strip("'")} for v, d in zip(values, p.choice_descriptions())]
        params.append(entry)
    return {'name': name, 'params': params}


def cmd_list(root, pdk):
    libs, notes = load(root, pdk)
    out = []
    for lib in libs:
        cells = []
        for name in sorted(lib.layout().pcell_names(), key=str.lower):
            try:
                cells.append(describe(lib, name))
            except Exception as e:
                notes.append(f'{lib.name()}.{name}: {e}')
        out.append({'name': lib.name(), 'cells': cells})
    print(json.dumps({'libraries': out, 'notes': notes}))


def cmd_build(root, pdk, lib_name, cell, params_json, out_gds):
    libs, _ = load(root, pdk)
    lib = next((lib for lib in libs if lib.name() == lib_name), None)
    if lib is None:
        raise SystemExit(f'library {lib_name!r} not found in {pdk}')
    decl = lib.layout().pcell_declaration(cell)
    if decl is None:
        raise SystemExit(f'PCell {cell!r} not found in {lib_name}')
    kinds = {p.name: kind_of(p) for p in decl.get_parameters()}
    params = {}
    for k, v in json.loads(params_json or '{}').items():
        params[k] = int(v) if kinds.get(k) == 'int' else float(v) if kinds.get(k) == 'number' and not isinstance(v, str) else v
    layout = pya.Layout()
    layout.dbu = lib.layout().dbu
    top = layout.create_cell(os.path.splitext(os.path.basename(out_gds))[0])
    # 先按声明顺序拼出完整的参数表，再走一遍 PCell 的 coerce_parameters：GUI 里改参数时会调用它（sg13g2 靠它按 W / L 重算其余参数），API 生成时不会
    decls = decl.get_parameters()
    values = [params.get(p.name, p.default) for p in decls]
    try:
        values = decl.coerce_parameters(layout, values)
    except Exception as e:
        print(f'coerce_parameters failed: {e}', file=sys.stderr)
    # 直接用库对象：按名字找库（create_cell(名字, 库名, …)）还要对上技术名，独立运行时没有注册技术
    ci = layout.add_pcell_variant(lib, lib.layout().pcell_id(cell), {p.name: v for p, v in zip(decls, values)})
    top.insert(pya.CellInstArray(ci, pya.Trans()))
    bb = top.dbbox()
    if bb.empty():
        # PCell 自己的异常 KLayout 只打到 stderr，不抛出来
        raise SystemExit(f'{lib_name}.{cell} produced no shapes with these parameters (see the log)')
    os.makedirs(os.path.dirname(out_gds), exist_ok=True)
    layout.write(out_gds)
    # PDK 按回调重算过的参数（例如 sg13g2 的 cmim 按 W / L 算出的 C），界面回填
    editable = {p.name for p in decls if kind_of(p) and not p.hidden and not p.readonly and p.name not in SKIP_PARAMS}
    final = {p.name: v for p, v in zip(decls, values) if p.name in editable and isinstance(v, (int, float, str, bool))}
    print(json.dumps({'gds': out_gds, 'bbox': [bb.width(), bb.height()], 'params': final}))


if __name__ == '__main__':
    if sys.argv[1:2] == ['list'] and len(sys.argv) == 4:
        cmd_list(sys.argv[2], sys.argv[3])
    elif sys.argv[1:2] == ['build'] and len(sys.argv) == 8:
        cmd_build(*sys.argv[2:8])
    else:
        raise SystemExit(__doc__)
