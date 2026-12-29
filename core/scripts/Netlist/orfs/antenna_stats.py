#!/usr/bin/env python3
"""统计 ORFS 详细布线后的 drt_antennas.log：违例的层 / 类型分布，以及超限倍数
（面积比 / 允许比）的累计分布。看残余违例是「差一点」还是「差很多」。

用法：antenna_stats.py <drt_antennas.log> [--json]
"""
import collections
import json
import re
import statistics
import sys

THRESHOLDS = (1.05, 1.1, 1.2, 1.3, 1.5, 2, 3, 5)


def parse(lines):
    net = pin = layer = None
    ratio = None
    viol = []
    for line in lines:
        s = line.strip()
        if s.startswith("Net:"):
            net = s[4:].strip()
        elif s.startswith("Pin:"):
            pin = s[4:].strip().split()[0]
        elif s.startswith("Layer:"):
            layer = s.split()[1]
        else:
            m = re.match(r"(Partial|Cumulative) area ratio:\s+([\d.]+)", s)
            if m:
                ratio = float(m.group(2))
                continue
            m = re.match(r"Required ratio:\s+([\d.]+) \((.*?)\)\s*\(VIOLATED\)", s)
            if m and ratio is not None:
                viol.append((net, pin, layer, m.group(2), ratio, float(m.group(1))))
    return viol


def stats(viol):
    pin_ex, net_ex = {}, {}
    for net, pin, _layer, _kind, ratio, req in viol:
        f = ratio / req if req else float("inf")
        pin_ex[(net, pin)] = max(pin_ex.get((net, pin), 0), f)
        net_ex[net] = max(net_ex.get(net, 0), f)

    def cdf(vals):
        vals = sorted(vals)
        return {str(t): round(100.0 * sum(1 for v in vals if v <= t) / len(vals), 1) for t in THRESHOLDS} if vals else {}

    return {
        "net_violations": len(net_ex),
        "pin_violations": len(pin_ex),
        "by_layer_kind": {"%s %s" % k: n for k, n in collections.Counter((v[2], v[3]) for v in viol).most_common()},
        "pin_excess_median": round(statistics.median(pin_ex.values()), 2) if pin_ex else None,
        "pin_within_pct": cdf(pin_ex.values()),
        "net_within_pct": cdf(net_ex.values()),
    }


def main(argv):
    args = [a for a in argv[1:] if not a.startswith("--")]
    if len(args) != 1:
        print(__doc__)
        return 2
    with open(args[0]) as f:
        st = stats(parse(f))
    if "--json" in argv:
        print(json.dumps(st, ensure_ascii=False, indent=1))
        return 0
    print("net %d / pin %d 个违例；超限倍数中位数（pin）%s" % (st["net_violations"], st["pin_violations"], st["pin_excess_median"]))
    for k, n in st["by_layer_kind"].items():
        print("  %-18s %d" % (k, n))
    for what in ("pin", "net"):
        print("超限不超过 X 倍的 %s 占比：" % what + "  ".join("<=%s: %s%%" % (t, p) for t, p in st[what + "_within_pct"].items()))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
