#!/usr/bin/env python3
"""`photonics-tools.sh sandbox run` 加上只读挂载（--ro-mount），给 gLayout 用。

gLayout 的 venv（vendor/glayout-venv，约 500 MB）和它的 Python（vendor/.uv-python）在 venv 里是绝对路径软链接，必须按原路径只读挂进容器；
输入配额（64 MB）装不下，`sandbox run` 也没有对应开关（dse 里只有 Python 的 unit.run_unit(ro_mounts=…)）。本脚本只是 sandbox_run.py 的 `run` 加这一个开关，
其余契约相同：输入 / 产物 / PDK / 限额 / 退出码（124 被杀、125 拒绝、64 用法错误）/ 末行结果 JSON / runs/<ID>/unit.json。

  sandbox_ro_run.py --sandbox-dir <dse>/scripts/common/sandbox --ro-mount /host/venv [--ro-mount …] \
      --workspace WS --run-id ID [--input REL]... [--pdk ID]... [--wall-s N] [--memory 1g] -- CMD…

--ro-mount 只给宿主路径，容器里是同一路径；挂载源受 hardening_profile.json 的 forbidden_mount_sources 约束（/data、/etc 等整目录一律拒绝）。
"""
import argparse
import json
import os
import sys


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sandbox-dir", required=True)
    ap.add_argument("--ro-mount", action="append", default=[], metavar="HOSTPATH")
    ap.add_argument("--workspace", required=True)
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--input", action="append", default=[], metavar="REL")
    ap.add_argument("--pdk", action="append", default=[], metavar="ID")
    ap.add_argument("--wall-s", dest="wall_s", default=None)
    ap.add_argument("--memory", default=None)
    ap.add_argument("cmd_argv", nargs=argparse.REMAINDER)
    a = ap.parse_args(argv)
    cmd = a.cmd_argv[1:] if a.cmd_argv[:1] == ["--"] else a.cmd_argv
    if not cmd:
        print("需要 -- CMD…", file=sys.stderr)
        return 64
    sys.path.insert(0, a.sandbox_dir)
    try:
        import unit  # noqa: E402
        from safefs import UnsafePath  # noqa: E402
    except ImportError as e:
        print("沙箱拒绝：找不到 dse 的沙箱模块（%s）" % e, file=sys.stderr)
        return 125
    mounts = []
    for m in a.ro_mount:
        real = os.path.realpath(m)
        if not os.path.isabs(m) or not os.path.isdir(real):
            print("沙箱拒绝：--ro-mount 要绝对路径的目录：%s" % m, file=sys.stderr)
            return 125
        mounts.append((real, m))
    limits = {"wall_s": int(a.wall_s) if a.wall_s else None, "memory": a.memory}
    try:
        res = unit.run_unit(cmd, workspace=a.workspace, run_id=a.run_id, inputs=a.input, limits=limits, ro_mounts=mounts, pdks=a.pdk)
    except (unit.SandboxError, UnsafePath, ValueError) as e:
        print("沙箱拒绝：%s" % e, file=sys.stderr)
        return 125
    print(json.dumps({k: res[k] for k in ("run_id", "exit_code", "timed_out", "oom_killed", "killed_reason", "wall_s", "artifacts", "dropped")}, ensure_ascii=False))
    if res["killed_reason"]:
        return 124
    return int(res["exit_code"] or 0)


if __name__ == "__main__":
    sys.exit(main())
