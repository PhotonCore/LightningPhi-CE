#!/usr/bin/env python3
"""从 liberty 的触发器单元取 ABC 预算用的 FF 常数。

    ff_const.py LIBERTY [--cell DFFQX1H7R] [--load-pf 0.0083]

综合侧（`yosys/synth.py`）给 ABC 的组合逻辑预算是 时钟周期 - 不确定度 - setup - clk-to-q，
setup / clk-to-q 两个数写在 `<pdk>.json` 的 `ff`。这里把它们从库里算出来，口径固定：

- **setup**：`D` 脚、`timing_type : setup_rising`、related `CK` 的 rise / fall 约束表，取
  （D 转换、CK 转换）都在最小档（`[0][0]`）的 max(rise, fall)；
- **clk-to-q**：`Q` 脚、`timing_type : rising_edge`、related `CK` 的 cell_rise / cell_fall 表，取
  CK 转换最小档、输出负载 `--load-pf`（缺省 0.0083 pF，约十个触发器 D 脚的负载；三种 Vt 的负载轴不同，
  所以按**绝对负载**在轴上线性插值，不按列号）的 max(rise, fall)；
- 取整到 0.01 ns（四舍五入）。

这个口径把 RVT 的 DFFQX1H7R 算成 setup 0.0331 / clk-to-q 0.1508 ns，与此前 `ics55.json` 里
RVT 的 0.04 / 0.15 吻合（setup 差 0.007 ns，RVT 保留已发布的 0.04，见 README）。
"""
import argparse
import json
import re
import sys

_TOK = re.compile(r"\s*(?:(\w+)\s*\(([^()]*)\)\s*(\{|;)|(\w+)\s*:\s*([^;]*);|(\}))")


class Group:
    def __init__(self, name, args):
        self.name, self.args = name, args
        self.attrs, self.complex, self.kids = {}, {}, []

    def find(self, name, **attrs):
        for k in self.kids:
            if k.name == name and all(k.attrs.get(a) == v for a, v in attrs.items()):
                yield k


def _unq(s):
    return s.strip().strip('"')


def parse(text):
    """liberty 文本 -> 顶层 Group 列表（只认 group / 简单属性 / 复合属性，够取时序表）。"""
    text = re.sub(r"\\\s*\n", " ", text)
    root = Group("<root>", "")
    stack, pos = [root], 0
    while True:
        m = _TOK.match(text, pos)
        if not m:
            if text[pos:].strip():
                pos += len(text[pos:]) - len(text[pos:].lstrip())
                nxt = re.compile(r"[;{}]").search(text, pos)
                if not nxt:
                    break
                pos = nxt.end()
                continue
            break
        pos = m.end()
        if m.group(1):
            if m.group(3) == "{":
                g = Group(m.group(1), _unq(m.group(2)))
                stack[-1].kids.append(g)
                stack.append(g)
            else:
                stack[-1].complex[m.group(1)] = m.group(2)
        elif m.group(4):
            stack[-1].attrs[m.group(4)] = _unq(m.group(5))
        else:
            if len(stack) > 1:
                stack.pop()
    return root


def cell_text(path, cell):
    """只取 `cell (NAME) { ... }` 一块（整个库 80 MB，不全读进解析器）。"""
    pat = re.compile(r'^\s*cell\s*\(\s*"?%s"?\s*\)\s*\{' % re.escape(cell))
    out, depth = [], 0
    with open(path, errors="replace") as f:
        for ln in f:
            if not out:
                if not pat.match(ln):
                    continue
            out.append(ln)
            depth += ln.count("{") - ln.count("}")
            if depth <= 0:
                return "".join(out)
    raise ValueError(f"{path} 里没有单元 {cell}")


def _rows(g):
    vals = g.complex["values"]
    return [[float(x) for x in r.split(",")] for r in re.findall(r'"([^"]*)"', vals)]


def _index(g, n):
    return [float(x) for x in _unq(g.complex[f"index_{n}"]).split(",")]


def _timing(pin, ttype, related="CK"):
    for t in pin.find("timing"):
        if t.attrs.get("timing_type") == ttype and t.attrs.get("related_pin") == related:
            return t
    raise ValueError(f"{pin.args} 脚没有 timing_type={ttype} related={related}")


def _interp(xs, ys, x):
    for i in range(len(xs) - 1):
        if xs[i] <= x <= xs[i + 1]:
            return ys[i] + (ys[i + 1] - ys[i]) * (x - xs[i]) / (xs[i + 1] - xs[i])
    raise ValueError(f"负载 {x} pF 不在轴 {xs[0]}..{xs[-1]} 内")


def extract(path, cell, load_pf=0.0083, data_pin="D", out_pin="Q"):
    root = parse(cell_text(path, cell))
    c = next(root.find("cell"))
    pins = {p.args: p for p in c.find("pin")}
    st = _timing(pins[data_pin], "setup_rising")
    setup = {k: _rows(next(st.find(k + "_constraint")))[0][0] for k in ("rise", "fall")}
    cq = _timing(pins[out_pin], "rising_edge")
    cq_rise, cq_fall = next(cq.find("cell_rise")), next(cq.find("cell_fall"))
    clk_q = {"rise": _interp(_index(cq_rise, 2), _rows(cq_rise)[0], load_pf),
             "fall": _interp(_index(cq_fall, 2), _rows(cq_fall)[0], load_pf)}
    return {"cell": cell,
            "corner": {"setup": "D / CK 转换均取最小档 [0][0]",
                       "clk_q": "CK 转换最小档 %.4g ns，负载 %.4g pF（轴上线性插值）" % (
                           _index(cq_rise, 1)[0], load_pf)},
            "setup_raw_ns": setup, "clk_q_raw_ns": clk_q,
            "setup_ns": round(max(setup.values()), 2), "clk_q_ns": round(max(clk_q.values()), 2)}


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("liberty")
    ap.add_argument("--cell", default="DFFQX1H7R")
    ap.add_argument("--load-pf", type=float, default=0.0083)
    a = ap.parse_args(argv[1:])
    print(json.dumps(extract(a.liberty, a.cell, a.load_pf), indent=1, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
