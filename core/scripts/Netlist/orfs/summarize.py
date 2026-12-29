#!/usr/bin/env python3
"""解析 ORFS 提交脚本的 --collect 回传的 ORFS 结果目录，写 summary.json 并打印摘要。

读：stage_times.tsv、status、pdk.name、work/logs|reports/<pdk>/<top>/base/*、constraints.sdc、prep_stat.txt、
final_files.txt。缺什么就标「未验证」，不猜。

PDK（pdk.name，缺省 sky130hd）有使用限制时（ICS55）：首行打印限制，summary.json 的 pdk 块带限制与
「沙箱数据 / 未验证」，且没有 GDS / 签核 DRC / LVS / RCX 的环节明说「该 PDK 无此项」而不是留空。

fmax 口径与布局前 / 布局后两档一致：最短周期 = 约束周期 − min(WNS, 0)，fmax = 1e3 / 最短周期。
ORFS 自己的 report_clock_min_period 也记下，两者并列，不互相替代。
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "pdk"))
import pdk as pdklib  # noqa: E402

UNVERIFIED = "未验证"
STAGES = ["prep", "synth", "floorplan", "place", "cts", "route", "finish"]


def num(d, k):
    v = d.get(k)
    return v if isinstance(v, (int, float)) else None


def hms(sec):
    sec = int(sec)
    return "%d:%02d:%02d" % (sec // 3600, sec % 3600 // 60, sec % 60)


def parse_elapsed(text):
    """ORFS 日志里的 `Elapsed time: 0:39.91[h:]min:sec` -> 秒（取最后一处）。"""
    ms = re.findall(r"Elapsed time: (?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\[", text)
    if not ms:
        return None
    h, m, s = ms[-1]
    return int(h or 0) * 3600 + int(m) * 60 + float(s)


def drt_passes(text):
    """详细布线日志 -> 每遍 [{iterations, final_violations}]。ORFS 的布线后天线修复会让 detailed_route 重跑整遍。"""
    out = []
    for part in text.split("[INFO DRT-0194] Start detail routing.")[1:]:
        v = [int(x) for x in re.findall(r"DRT-0199\]\s+Number of violations = (\d+)", part)]
        if v:
            out.append({"iterations": len(v), "final_violations": v[-1], "complete": "DRT-0198" in part})
    return out


def load_json(p):
    try:
        return json.load(open(p))
    except (OSError, ValueError):
        return {}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("dir")
    ap.add_argument("--top", default="cnn_net_core")
    ap.add_argument("--pdk", default=None, help="缺省取 <dir>/pdk.name，再缺省 sky130hd")
    a = ap.parse_args()
    D = a.dir
    pdk = a.pdk
    if not pdk:
        try:
            pdk = open(os.path.join(D, "pdk.name")).read().strip() or "sky130hd"
        except OSError:
            pdk = "sky130hd"
    pd = pdklib.load(pdk)
    base = os.path.join("work", "%s", pdk, a.top, "base")
    logs = os.path.join(D, base % "logs")
    reps = os.path.join(D, base % "reports")

    def rd(p):
        try:
            return open(p, errors="replace").read()
        except OSError:
            return ""

    sv = rd(os.path.join(D, "status")).strip()
    sq = rd(os.path.join(D, "squeue.txt")).strip()
    times = {}
    for ln in rd(os.path.join(D, "stage_times.tsv")).splitlines():
        n, rc, s = ln.split("\t")
        times[n] = {"rc": int(rc), "wall_s": int(s)}

    state = sv or ("RUNNING: " + sq if sq else UNVERIFIED + "（无 status 文件）")
    res = {"top": a.top, "state": state, "stages": {}, "orfs_log_elapsed_s": {}}
    res["pdk"] = {"name": pdk, "restriction": pd.get("restriction"), "data_status": pd.get("data_status"),
                  "banner": pd["banner"] or None}
    if pd.get("notice"):
        res["pdk"]["notice"] = pd["notice"]
    if pd["orfs"].get("unavailable"):
        res["pdk"]["unavailable"] = pd["orfs"]["unavailable"]
    for s in STAGES:
        res["stages"][s] = dict(times[s], wall_hms=hms(times[s]["wall_s"])) if s in times else UNVERIFIED
    if os.path.isdir(logs):
        for f in sorted(os.listdir(logs)):
            if f.endswith(".log"):
                e = parse_elapsed(rd(os.path.join(logs, f)))
                if e is not None:
                    res["orfs_log_elapsed_s"][f[:-4]] = round(e, 1)

    rt = load_json(os.path.join(logs, "5_2_route.json"))
    drc = num(rt, "detailedroute__route__drc_errors")
    res["route"] = {
        "drc_errors": drc if drc is not None else UNVERIFIED,
        "drc_iterations": [rt[k] for k in sorted((k for k in rt if "drc_errors__iter" in k),
                                                 key=lambda k: int(k.rsplit(":", 1)[1]))],
        "wirelength_um": num(rt, "detailedroute__route__wirelength") or UNVERIFIED,
        "antenna_violating_nets": num(rt, "detailedroute__antenna__violating__nets"),
    }

    rlog = ""
    for f in ("5_2_route.log", "5_2_route.tmp.log", "5_2_route.cancelled.log"):
        rlog = rd(os.path.join(logs, f))
        if rlog:
            res["route"]["log_file"] = f
            break
    res["route"]["passes"] = drt_passes(rlog)
    ant = {"net_violations": None, "pin_violations": None}
    # antenna checker messages: "[INFO <module>-0002] Found N net violations", "...-0001] Found N pin violations"
    for k, code in (("net_violations", "0002"), ("pin_violations", "0001")):
        m = re.findall(r"-%s\] Found (\d+) %s" % (code, k.split("_")[0]), rlog)
        ant[k] = int(m[-1]) if m else UNVERIFIED
    n_diode = num(rt, "detailedroute__antenna_diodes_count")
    ant["post_drt_repair"] = (UNVERIFIED if n_diode is None else
                              "跳过（SKIP_ANTENNA_REPAIR_POST_DRT=1）" if n_diode < 0 else "已做，插入 %d 个二极管" % n_diode)
    res["route"]["antenna"] = ant

    cts = load_json(os.path.join(logs, "4_1_cts.json"))
    cws = num(cts, "cts__timing__setup__ws")
    res["timing_post_cts"] = {
        "note": "CTS 后、布线前，仅作参照，不是布线后",
        "wns_ns": cws if cws is not None else UNVERIFIED,
        "tns_ns": num(cts, "cts__timing__setup__tns") if num(cts, "cts__timing__setup__tns") is not None else UNVERIFIED,
        "setup_violation_count": cts.get("cts__timing__drv__setup_violation_count", UNVERIFIED),
        "fmax_mhz": round(cts["cts__timing__fmax"] / 1e6, 2) if num(cts, "cts__timing__fmax") else UNVERIFIED,
        "stdcell_um2": cts.get("cts__design__instance__area__stdcell", UNVERIFIED),
        "instance_count": cts.get("cts__design__instance__count", UNVERIFIED)}

    fin = load_json(os.path.join(logs, "6_report.json"))
    period = None
    m = re.search(r"create_clock\b.*?-period\s+([0-9.]+)", rd(os.path.join(D, "constraints.sdc")))
    if m:
        period = float(m.group(1))
    else:  # SDC 里周期是变量（如 ORFS 内置设计）：取 ORFS 自己落的 clock_period.txt（ns）
        cp = rd(os.path.join(D, "work", "results", pdk, a.top, "base", "clock_period.txt")).strip()
        period = float(cp) if re.fullmatch(r"[0-9.]+", cp) else None
    ws, tns = num(fin, "finish__timing__setup__ws"), num(fin, "finish__timing__setup__tns")
    t = {"period_ns": period if period is not None else UNVERIFIED,
         "wns_ns": ws if ws is not None else UNVERIFIED,
         "tns_ns": tns if tns is not None else UNVERIFIED,
         "hold_ws_ns": num(fin, "finish__timing__hold__ws") if num(fin, "finish__timing__hold__ws") is not None else UNVERIFIED,
         "setup_violation_count": fin.get("finish__timing__drv__setup_violation_count", UNVERIFIED),
         "hold_violation_count": fin.get("finish__timing__drv__hold_violation_count", UNVERIFIED)}
    if ws is not None and period is not None:
        tmin = period - min(ws, 0.0)
        t["min_period_ns"] = round(tmin, 3)
        t["fmax_mhz"] = round(1e3 / tmin, 2)
    else:
        t["min_period_ns"] = t["fmax_mhz"] = UNVERIFIED
    fm = num(fin, "finish__timing__fmax")
    t["orfs_report_clock_min_period_fmax_mhz"] = round(fm / 1e6, 2) if fm else UNVERIFIED
    res["timing_post_route"] = t

    um = lambda k: (round(fin[k], 1) if num(fin, k) is not None else UNVERIFIED)
    res["area"] = {"stdcell_um2": um("finish__design__instance__area__stdcell"),
                   "core_um2": um("finish__design__core__area"), "die_um2": um("finish__design__die__area"),
                   "utilization": fin.get("finish__design__instance__utilization", UNVERIFIED),
                   "instance_count": fin.get("finish__design__instance__count", UNVERIFIED),
                   "stdcell_mm2": round(fin["finish__design__instance__area__stdcell"] / 1e6, 3)
                   if num(fin, "finish__design__instance__area__stdcell") is not None else UNVERIFIED}
    res["power_w"] = fin.get("finish__power__total", UNVERIFIED)

    ff = rd(os.path.join(D, "final_files.txt"))
    srv = rd(os.path.join(D, "server_dir.txt")).strip()
    rdir = "%s/work/results/%s/%s/base" % (srv, pdk, a.top)
    nogds = None if "6_final.gds" in ff else pdklib.gds_problem(pd)     # 出了 GDS 就给路径；这个 PDK 的 GDS 数据不齐才写「无此项」
    res["artifacts"] = {
        "6_final.gds": (rdir + "/6_final.gds" if "6_final.gds" in ff else "该 PDK 无此项：" + nogds if nogds else UNVERIFIED),
        "6_finish.rpt": "%s/work/reports/%s/%s/base/6_finish.rpt" % (srv, pdk, a.top)
        if os.path.isfile(os.path.join(reps, "6_finish.rpt")) else UNVERIFIED,
        "final_files": ff.strip().splitlines()}
    json.dump(res, open(os.path.join(D, "summary.json"), "w"), indent=1, ensure_ascii=False)

    if pd["banner"]:
        print(pd["banner"])
    print("PDK: %s" % pdk)
    print("状态: %s" % state)
    print("%-10s %-6s %s" % ("环节", "退出码", "墙钟"))
    for s in STAGES:
        v = res["stages"][s]
        print("%-10s %-6s %s" % (s, v["rc"], v["wall_hms"]) if isinstance(v, dict) else "%-10s %-6s %s" % (s, "-", v))
    print("route DRC: %s（迭代 %s）；详细布线各遍 %s；天线 %s" % (
        res["route"]["drc_errors"], res["route"]["drc_iterations"], res["route"]["passes"], res["route"]["antenna"]))
    c = res["timing_post_cts"]
    print("post-CTS（布线前，仅参照）: WNS %s ns, TNS %s ns, 违例 %s, fmax %s MHz, stdcell %s um2, 实例 %s"
          % (c["wns_ns"], c["tns_ns"], c["setup_violation_count"], c["fmax_mhz"], c["stdcell_um2"], c["instance_count"]))
    print("post-route: 周期 %s ns, WNS %s, TNS %s, 最短周期 %s ns = %s MHz；ORFS report_clock_min_period %s MHz"
          % (t["period_ns"], t["wns_ns"], t["tns_ns"], t["min_period_ns"], t["fmax_mhz"],
             t["orfs_report_clock_min_period_fmax_mhz"]))
    print("面积: stdcell %s um2 (%s mm2), 核心 %s, 利用率 %s, 实例 %s"
          % (res["area"]["stdcell_um2"], res["area"]["stdcell_mm2"], res["area"]["core_um2"],
             res["area"]["utilization"], res["area"]["instance_count"]))
    print("GDS: %s\n6_finish.rpt: %s" % (res["artifacts"]["6_final.gds"], res["artifacts"]["6_finish.rpt"]))
    return 0 if sv == "DONE" else 2


if __name__ == "__main__":
    sys.exit(main())
