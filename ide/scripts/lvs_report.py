#!/usr/bin/env python3
"""把 KLayout LVS 的结果（.lvsdb）整理成 IDE 用的两份文件：

  lvs.json   不匹配列表：每个电路的状态和说明，不匹配的网络、器件（含参数差异）、引脚、子电路实例
  lvs.lyrdb  标记库：不匹配的网络（版图上的全部图形）和器件（包围盒），Layout 视图的 kweb 按 rdb 显示，和 DRC 报告一样

用法（在模拟工具容器里，需要 klayout Python 模块）：lvs_report.py <lvsdb> <out.json> <out.lyrdb>
"""
import json
import re
import sys

import klayout.db as kdb
import klayout.rdb as krdb

X = kdb.NetlistCrossReference
STATUS = {X.Match: 'match', X.MatchWithWarning: 'warning', X.Mismatch: 'mismatch', X.NoMatch: 'nomatch', X.Skipped: 'skipped', X.None_: 'none'}
# 比较参数时的相对容差（和 LVS 自己的比较不一定一致，只用来指出是哪个参数不同）
REL_TOL = 1e-6


def name(obj):
    if obj is None:
        return None
    try:
        return obj.expanded_name()
    except AttributeError:
        return obj.name


def circuit_messages(text):
    """lvsdb 的交叉比对段 Z( X(布局电路 原理图电路 状态 L( M(级别 B('说明')) ...) ...) )：API 取不到这些说明，从文本里取"""
    out = {}
    z = text.find('\nZ(')
    if z < 0:
        return out
    for m in re.finditer(r"^\s*X\((\S+) (\S+)[^\n]*\n\s*L\(\n((?:\s*M\([^\n]*\)\n)*)", text[z:], re.M):
        msgs = re.findall(r"M\((\w) B\('((?:[^'\\]|\\.)*)'\)\)", m.group(3))
        out[(m.group(1), m.group(2))] = [{'level': lv, 'text': t.replace("\\'", "'")} for lv, t in msgs]
    return out


def tag(kind, layout, schematic):
    """kweb 的 RDB 页里显示的标签名，形如 net.A_vs_A、sg13_lv_pmos.$2_vs_P0（对面没有时是 none）。
    KLayout 存盘时给含字母、数字、_ . $ 以外字符的标签加引号，kweb 原样显示，所以只用这些字符"""
    text = f"{kind}.{layout or 'none'}_vs_{schematic or 'none'}"
    return re.sub(r'[^A-Za-z0-9_.$]', '_', text)


def param_diff(a, b):
    """两边都有的器件：不同的参数 {名字: [版图, 原理图]}"""
    diff = {}
    if a is None or b is None:
        return diff
    for p in a.device_class().parameter_definitions():
        if not p.is_primary:
            continue
        va, vb = a.parameter(p.name), b.parameter(p.name)
        if abs(va - vb) > REL_TOL * max(abs(va), abs(vb), 1e-30):
            diff[p.name] = [va, vb]
    return diff


def main(lvsdb, out_json, out_rdb):
    lvs = kdb.LayoutVsSchematic()
    lvs.read(lvsdb)
    xref = lvs.xref()
    text = open(lvsdb, encoding='utf-8', errors='replace').read()
    messages = circuit_messages(text)
    layout = lvs.internal_layout()
    dbu = layout.dbu
    layers = [lvs.layer_by_name(n) for n in lvs.layer_names()]

    rdb = krdb.ReportDatabase('LVS')
    rdb.top_cell_name = lvs.internal_top_cell().name
    cats = {k: rdb.create_category(label) for k, label in
            [('net', 'Nets'), ('device', 'Devices'), ('pin', 'Pins'), ('subcircuit', 'Subcircuits')]}

    circuits = []
    ok = True
    for cp in xref.each_circuit_pair():
        a, b = cp.first(), cp.second()
        st = STATUS.get(cp.status(), 'none')
        if st not in ('match', 'warning', 'skipped'):
            ok = False
        cell = rdb.create_cell(a.name) if a is not None else None
        items = []

        def add(kind, pair, extra=None):
            s = STATUS.get(pair.status(), 'none')
            if s == 'match':
                return None
            item = {'kind': kind, 'layout': name(pair.first()), 'schematic': name(pair.second()), 'status': s}
            if extra:
                item.update(extra)
            items.append(item)
            return item

        for np in xref.each_net_pair(cp):
            item = add('net', np)
            net = np.first()
            if item and net is not None and cell is not None:
                region = kdb.Region()
                for li in layers:
                    region += lvs.shapes_of_net(net, li, True)
                if not region.is_empty():
                    r = rdb.create_item(cell.rdb_id(), cats['net'].rdb_id())
                    # kweb 的 RDB 页按标签列条目：每项一个带名字的标签，列表里才能逐项点
                    r.add_tag(rdb.tag_id(tag("net", item["layout"], item["schematic"])))
                    r.add_value(f"{item['layout']} ({item['status']})" + (f" vs {item['schematic']}" if item['schematic'] else ' — no counterpart in the schematic'))
                    for poly in region.merged().each():
                        r.add_value(poly.to_dtype(dbu))
        for dp in xref.each_device_pair(cp):
            dev_a, dev_b = dp.first(), dp.second()
            cls = (dev_a or dev_b).device_class().name if (dev_a or dev_b) else None
            diff = param_diff(dev_a, dev_b)
            item = add('device', dp, {'class': cls, 'params': diff} if diff else {'class': cls})
            if item and dev_a is not None and cell is not None:
                ci = dev_a.device_abstract.cell_index
                trans = dev_a.trans
                box = layout.cell(ci() if callable(ci) else ci).dbbox().transformed(trans() if callable(trans) else trans)
                r = rdb.create_item(cell.rdb_id(), cats['device'].rdb_id())
                r.add_tag(rdb.tag_id(tag(cls, item["layout"], item["schematic"])))
                what = ', '.join(f"{k} {v[0]:g} vs {v[1]:g}" for k, v in diff.items())
                r.add_value(f"{item['layout']} {cls} ({item['status']})" + (f": {what}" if what else '') + (f" vs {item['schematic']}" if item['schematic'] else ' — no counterpart in the schematic'))
                r.add_value(box)
        for pp in xref.each_pin_pair(cp):
            add('pin', pp)
        for sp in xref.each_subcircuit_pair(cp):
            add('subcircuit', sp)
        circuits.append({
            'layout': name(a), 'schematic': name(b), 'status': st,
            'messages': messages.get((a.name if a is not None else '()', b.name if b is not None else '()'), []),
            'items': items,
        })

    rdb.save(out_rdb)
    with open(out_json, 'w') as f:
        json.dump({'status': 'pass' if ok else 'fail', 'top': lvs.internal_top_cell().name, 'circuits': circuits}, f, indent=1)


if __name__ == '__main__':
    main(*sys.argv[1:4])
