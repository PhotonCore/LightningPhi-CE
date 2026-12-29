#!/usr/bin/env python3
"""epda-remote: one-step deployment and preflight check for remote execution targets ( design docs/deployment/container-images.md section 6.2).

    epda-remote list                         targets defined by the administrator and their check state (no host names / paths)
    epda-remote deploy TARGET [options]      create the directories on the target, install the product server scripts (server_scripts.json), pull the digest-pinned images, then check
    epda-remote check  TARGET [options]      preflight check: ssh reachability, cluster partition and time limit, docker and image digests, disk, rsync, server scripts match this version, one selfcheck run in a container
    epda-remote run    TARGET --image REF --cpus N --mem M --time T [options] -- COMMAND   generic job: run one command in a digest-pinned image (epda-job-run.sh); --pdk ID mounts a public PDK read-only at /pdk/<ID>
    epda-remote pdk-sync TARGET ID [ID...]   (Professional edition) sync PDKs that are public in the manifest and pass digest verification to <workdir>/pdks/<ID> on the target (jobs mount it read-only; the server recomputes the digest from the actual content before every job)

TARGET is a target id defined by the administrator in execution-backends.json, not a host name. The check result is written to the check record (exec_backend.record_check):
a target that failed, was never checked, or whose configuration changed after the check cannot be selected (exec_backend.select refuses it).
Images: give them explicitly with --image ID=REF (repeatable); on a development machine use --dev-images (only tool images that have a development pin are verified); without either, all released tool images in the inventory
(stage_role=tool) are used, with references from release/manifest.json (development pins when EPDA_IMAGE_MODE=dev); an image that cannot be resolved fails the check, it is not skipped.

Exit codes: 0 success; 1 check / deploy / job orchestration failed; 2 usage / configuration error (including unknown target and requests above the target limits); 99 target unreachable (no local fallback); 124 job killed by the cluster time limit; 125 / 126 job failed before the container started (125 image pull failed, 126 hardening arguments could not be generated; see stderr, and prestart_failed in job.json tells them apart).
The command's own return code is passed through by run (any rc other than 0, 99 and 124 is returned unchanged).
"""
import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "sandbox"))
import accel_slurm as S  # noqa: E402
import exec_backend as EB  # noqa: E402
import remote_job as RJ  # noqa: E402
import server_scripts as SS  # noqa: E402
try:        # Professional edition only: PDK mounts and the docker storage-root policy. Without these two files the matching subcommands / checks do not exist
    import docker_roots as DR  # noqa: E402
    import pdk_policy as PP  # noqa: E402
except ImportError:
    DR = PP = None

RC_UNREACHABLE = 99
RC_TIMEOUT = 124
MIN_FREE_GB = 15            # same threshold as the local backend default (exec_backend.LOCAL_DEFAULTS.min_free_gb) and the disk gate of the server scripts


def _print(*a):
    print(*a, flush=True)


def tool_images(explicit=None, dev=False):
    """Images to deploy / check as {id: reference}, plus the list of resolution errors. explicit = ['ID=REF', ...].
    dev=True (--dev-images, development machine): only tool images with a development pin (dev_ref) in the inventory, resolved in development mode; images without one are not listed,
    not verified and not pretended to be verified."""
    refs, errs = {}, []
    if explicit:
        for kv in explicit:
            k, sep, v = kv.partition("=")
            if not sep or not k or not v:
                raise S.ConfigError("--image expects ID=REF: %r" % kv)
            refs[k] = v
        return refs, errs
    try:
        from release_tools import image_ref, inventory as invmod
    except ImportError:         # no release inventory: images come from --image ID=REF, or the target declares image_digest
        return refs, errs
    for im in invmod.load()["images"]:
        if im.get("deliverable") and im.get("stage_role") == "tool":
            try:
                refs[im["id"]] = image_ref.resolve(im["id"])
            except image_ref.ImageRefError as e:
                errs.append("%s: %s" % (im["id"], e))
    return refs, errs


# Collect all facts in one ssh session (connecting in BatchMode has a cost); all judgement is in python, which is easy to test.
PROBE = r'''
set +e
for c in sbatch squeue sinfo "$RT" rsync python3; do p="$(command -v $c 2>/dev/null)"; echo "cmd $c ${p:-MISSING}"; done
echo "uid $(id -u)"
echo "part $(sinfo -h -p "$PART" -o '%P|%l' 2>/dev/null | head -1)"
if $RT info >/dev/null 2>&1; then echo "dockerinfo ok"; else echo "dockerinfo fail"; fi
echo "droot $($RT info --format '{{.DockerRootDir}}' 2>/dev/null)"
echo "dstat $($RT info --format '{{json .DriverStatus}}' 2>/dev/null)"
if [ -z "$CTCONF" ]; then echo "ctconf none"; elif [ ! -e "$CTCONF" ]; then echo "ctconf none"; elif [ -r "$CTCONF" ]; then echo "ctconf $(sed '/^\[/,$d' "$CTCONF" | grep -E '^[[:space:]]*root[[:space:]]*=' | head -1 | tr -s ' \t' ' ')"; else echo "ctconf unreadable"; fi
for r in $IMAGES; do if $RT image inspect "$r" >/dev/null 2>&1; then echo "image ok $r"; else echo "image missing $r"; fi; done
for d in $DIGESTS; do if $RT images --digests --format '{{.Digest}}' 2>/dev/null | grep -qx "$d"; then echo "digest ok $d"; else echo "digest missing $d"; fi; done
if [ -f "$WORKDIR/bin/diskspace.py" ]; then python3 "$WORKDIR/bin/diskspace.py" check "$WORKDIR" --min-gb "$MINGB" >/dev/null 2>&1; echo "disk rc$?"; else echo "disk nogate"; fi
if [ -d "$WORKDIR" ] && [ -w "$WORKDIR" ]; then echo "writable ok"; else echo "writable fail"; fi
for f in $BINLIST; do h="$(sha256sum "$WORKDIR/bin/$f" 2>/dev/null | cut -d' ' -f1)"; echo "bin $f ${h:-MISSING}"; done
'''


def _probe(tgt, refs, digests, bin_names, min_free_gb):
    dest = tgt.ssh_dest
    env = {"PART": tgt.partition, "WORKDIR": tgt.workdir, "IMAGES": " ".join(refs), "DIGESTS": " ".join(digests), "BINLIST": " ".join(bin_names), "MINGB": str(min_free_gb), "CTCONF": DR.CONTAINERD_CONF if DR else "", "RT": tgt.runtime}
    cmd = " ".join("%s=%s" % (k, shlex.quote(v)) for k, v in env.items()) + " bash -c " + shlex.quote(PROBE)
    r = S.ssh(dest, cmd, check=False, capture=True)
    if r.returncode:
        raise S.RemoteError("preflight probe failed rc=%d: %s" % (r.returncode, (r.stderr or "").strip()[-300:]))
    facts = {"cmd": {}, "image": {}, "digest": {}, "bin": {}}
    for line in r.stdout.splitlines():
        p = line.split(None, 2)
        if len(p) < 2:
            continue
        k = p[0]
        if k == "cmd":
            facts["cmd"][p[1]] = p[2] if len(p) > 2 else ""
        elif k in ("image", "digest"):
            facts[k][p[2]] = p[1]
        elif k == "bin":
            facts["bin"][p[1]] = p[2] if len(p) > 2 else "MISSING"
        else:
            facts[k] = line.split(None, 1)[1] if len(p) > 1 else ""
    return facts


def _c(name, ok, detail=""):
    return {"name": name, "ok": bool(ok), "detail": detail}


def judge(tgt, facts, refs, ref_errs, min_free_gb, want_bin):
    """Turn the probed facts into per-item results [{name, ok, detail}]."""
    out = []
    slurm = tgt.scheduler == "slurm"
    missing = [c for c in ("sbatch", "squeue", "sinfo") if facts["cmd"].get(c, "MISSING") == "MISSING"] if slurm else []
    if slurm:
        out.append(_c("scheduler-cmds", not missing, "missing %s" % ", ".join(missing) if missing else "sbatch / squeue / sinfo found"))
    part = facts.get("part", "").strip()
    if not slurm:
        pass            # scheduler = ssh: no partition or time limit to query; the job time limit is enforced by timeout on the server
    elif not part:
        out.append(_c("scheduler-partition", False, "partition %s does not exist on the target (sinfo printed nothing)" % tgt.partition))
    else:
        lim = part.split("|", 1)[1] if "|" in part else ""
        try:
            lim_s = None if lim.lower() in ("infinite", "unlimited") else RJ.time_seconds(lim)
        except S.RemoteError:
            lim_s = -1
        need = RJ.time_seconds(tgt.limits["max_time"])
        if lim_s == -1:
            out.append(_c("scheduler-partition", False, "partition %s: cannot parse time limit %r" % (tgt.partition, lim)))
        elif lim_s is not None and lim_s < need:
            out.append(_c("scheduler-partition", False, "partition %s time limit %s is below the target max_time %s: the remote cluster would reject jobs" % (tgt.partition, lim, tgt.limits["max_time"])))
        else:
            out.append(_c("scheduler-partition", True, "partition %s time limit %s >= max_time %s" % (tgt.partition, lim, tgt.limits["max_time"])))
    rt = tgt.runtime
    out.append(_c("docker", facts.get("dockerinfo") == "ok" and facts["cmd"].get(rt, "MISSING") != "MISSING",
                  "%s info succeeded" % rt if facts.get("dockerinfo") == "ok" else "%s is not usable (not installed, or the current user has no access)" % rt))
    if DR:
        ctconf = facts.get("ctconf", "").strip()
        bad = DR.evaluate(facts.get("droot", "").strip(), facts.get("dstat", "").strip(), None if ctconf == "unreadable" else ("" if ctconf in ("", "none") else ctconf))
        out.append(_c("docker-roots", not bad, "docker / containerd storage roots are on neutral paths" if not bad else "; ".join(bad) + ". " + DR.HINT))
    out.append(_c("non-root", facts.get("uid", "0").strip() != "0", "ssh user uid=%s (containers run as the job user's uid:gid; root is not allowed)" % facts.get("uid", "?").strip()))
    if ref_errs:
        out.append(_c("images-resolve", False, "; ".join(ref_errs)))
    if not refs and not ref_errs and not tgt.image_digest:
        out.append(_c("images-resolve", False, "no image to verify: pass --image ID=REF (<name>@sha256:<digest>) or set image_digest in the target configuration (not skipped)"))
    for iid, ref in sorted(refs.items()):
        if "@sha256:" not in ref:
            out.append(_c("image:%s" % iid, False, "reference %s is not digest-pinned (only @sha256: is accepted)" % ref))
        else:
            ok = facts["image"].get(ref) == "ok"
            out.append(_c("image:%s" % iid, ok, "%s is present on the target" % ref if ok else "%s is missing on the target (epda-remote deploy pulls it)" % ref))
    if tgt.image_digest:
        ok = facts["digest"].get(tgt.image_digest) == "ok"
        out.append(_c("target-digest", ok, "image digest %s declared by the target is %s" % (tgt.image_digest, "present on the target" if ok else "not on the target")))
    disk = facts.get("disk", "").strip()
    if facts.get("writable") != "ok":
        out.append(_c("disk", False, "work directory %s does not exist or is not writable (epda-remote deploy creates it)" % tgt.workdir))
    elif disk == "nogate":
        out.append(_c("disk", False, "bin/diskspace.py is missing on the target, free space cannot be measured (epda-remote deploy installs it)"))
    else:
        out.append(_c("disk", disk == "rc0", "free space on the work directory disk is %s %s GB (diskspace.py check on the target, same rule as the server scripts)" % (">=" if disk == "rc0" else "below", min_free_gb)))
    if tgt.shared_fs:
        out.append(_c("rsync", True, "shared file system (shared_fs): inputs and results are accessed directly, rsync is not used"))
    else:
        rs_remote = facts["cmd"].get("rsync", "MISSING") != "MISSING"
        out.append(_c("rsync", rs_remote and shutil.which("rsync") is not None,
                      "rsync found on both ends" if rs_remote and shutil.which("rsync") else "rsync is missing (target: %s, this machine: %s)" % ("yes" if rs_remote else "no", "yes" if shutil.which("rsync") else "no")))
    local = SS.fingerprint()
    stale = sorted(n for n, h in local.items() if facts["bin"].get(n) != h)
    out.append(_c("scripts", not stale, "server scripts match this version (%d files)" % len(local) if not stale else "server scripts missing or different from this version: %s (run epda-remote deploy)" % ", ".join(stale)))
    return out


def selfcheck(tgt, ref):
    """Start one container on the target through the generic job script (entrypoint sh -c): confirms non-root, read-only root, and that it starts."""
    sc = SS.load()["selfcheck"]
    try:
        r = RJ.run_job(ref, sc["argv"], backend=tgt.id, entrypoint=sc["entrypoint"], cpus=min(sc["cpus"], tgt.limits["cpus"]),
                       mem=sc["mem"] if RJ.mem_bytes(sc["mem"]) <= RJ.mem_bytes(tgt.limits["mem"]) else tgt.limits["mem"],
                       time_limit=sc["time"] if RJ.time_seconds(sc["time"]) <= RJ.time_seconds(tgt.limits["max_time"]) else tgt.limits["max_time"], name="selfcheck")
    except S.RemoteError as e:
        return _c("selfcheck", False, "the job did not run: %s" % e), None
    ok = r["rc"] == 0 and sc["expect"] in r["stdout"] and not r["timed_out"]
    why = "selfcheck in the container passed (%s, rc=0)" % ref if ok else "rc=%s timed_out=%s stdout=%r stderr=%r" % (r["rc"], r["timed_out"], r["stdout"][-200:], r["stderr"][-200:])
    return _c("selfcheck", ok, why), r


def run_checks(tgt, refs, ref_errs, min_free_gb=MIN_FREE_GB, wait=0):
    """The whole check; returns (results, exit code). If ssh is unreachable that is the only item (nothing else can be probed), exit code 99."""
    pf = S.preflight(tgt.ssh_dest)
    if not pf["ok"]:
        return [_c("ssh", False, "target unreachable (%s): %s. There is no local fallback" % (pf["reason"], pf["hint"]))], RC_UNREACHABLE
    res = [_c("ssh", True, "reachable (%.1f s)" % pf["seconds"])]
    facts = _probe(tgt, sorted(refs.values()), [], sorted(SS.fingerprint()), min_free_gb)
    if tgt.image_digest:
        facts = _probe(tgt, sorted(refs.values()), [tgt.image_digest], sorted(SS.fingerprint()), min_free_gb)
    res += judge(tgt, facts, refs, ref_errs, min_free_gb, None)
    prereq = {c["name"] for c in res if not c["ok"]} & {"scheduler-cmds", "scheduler-partition", "docker", "non-root", "scripts"}
    ref = sorted(refs.values())[0] if refs else None
    if ref is None:
        res.append(_c("selfcheck", False, "no image to start (see images-resolve)"))
    elif prereq or facts["image"].get(ref) != "ok":
        res.append(_c("selfcheck", False, "prerequisites failed (%s), no container was started" % ", ".join(sorted(prereq) or ["image not on the target"])))
    else:
        c, _ = selfcheck(tgt, ref)
        res.append(c)
    rc = 0 if all(c["ok"] for c in res) else 1
    if any(c["name"] == "selfcheck" and not c["ok"] and "timed_out=True" in c["detail"] for c in res):
        rc = RC_TIMEOUT if rc else rc
    return res, rc


def cmd_check(a):
    tgt = S.target(a.target)
    refs, errs = tool_images(a.image, a.dev_images)
    res, rc = run_checks(tgt, refs, errs, min_free_gb=a.min_free_gb)
    failed = [c["name"] for c in res if not c["ok"]]
    EB.record_check(tgt, not failed, failed=failed)
    if a.json:
        _print(json.dumps({"target": tgt.id, "ok": not failed, "checks": res}, ensure_ascii=False))
    else:
        for c in res:
            _print("  [%s] %-16s %s" % ("ok " if c["ok"] else "FAIL", c["name"], c["detail"]))
        _print("target %s check %s" % (tgt.id, "passed: selectable" if not failed else "failed (%s): not selectable" % ", ".join(failed)))
    return rc


def deploy_scripts(tgt, force=False, dry_run=False):
    """Install the server script list (default scope of server_scripts.json) into <workdir>/bin/ on the target. A file that differs is not overwritten without force (rc 1);
    local login node / shared_fs targets are copied directly, others use rsync. Returns 0 on success."""
    dest = tgt.ssh_dest
    paths = SS.abs_files()
    for f in paths:
        if not os.path.isfile(f):
            _print("listed file %s does not exist" % f)
            return 2
    if not force:
        for f in paths:
            r = S.ssh(dest, "cat %s 2>/dev/null || true" % shlex.quote("%s/%s" % (tgt.bin_dir, os.path.basename(f))), check=False, capture=True)
            if r.stdout and r.stdout != open(f, encoding="utf-8", errors="replace").read():
                _print("%s/%s on the server differs from this version; make sure this version is right, then add --force to overwrite." % (tgt.bin_dir, os.path.basename(f)))
                return 1
    if dry_run:
        _print("[dry-run] would install %d server scripts into %s" % (len(paths), tgt.bin_dir))
        return 0
    if S._shared_fs_target(dest):       # the work directory is visible on this machine: copy directly
        for f in paths:
            shutil.copy2(f, os.path.join(tgt.bin_dir, os.path.basename(f)))
            os.chmod(os.path.join(tgt.bin_dir, os.path.basename(f)), 0o755)
        return 0
    S.rsync_files(paths, "%s:%s/" % (dest, tgt.bin_dir), ["--chmod=F755"])
    return 0


def cmd_deploy(a):
    tgt = S.target(a.target)
    dest = tgt.ssh_dest
    S.require_remote(dest, wait=a.wait)
    refs, errs = tool_images(a.image, a.dev_images)
    if errs and not a.dry_run:
        raise S.ConfigError("cannot resolve image references, not deploying: %s" % "; ".join(errs))
    dirs = " ".join(shlex.quote(p) for p in (tgt.bin_dir, tgt.in_root, tgt.out_root, tgt.cache_dir))
    if a.dry_run:
        _print("[dry-run] would create on %s: %s; install the product scripts; pull %d images" % (tgt.id, dirs, len(refs)))
    else:
        S.ssh(dest, "mkdir -p " + dirs)
    rc = deploy_scripts(tgt, force=a.force, dry_run=a.dry_run)
    if rc:
        _print("server script deployment failed (rc=%d); add --force to overwrite files on the target that differ from this version" % rc)
        return 1
    if not a.dry_run and not a.no_pull:
        for iid, ref in sorted(refs.items()):
            if "@sha256:" not in ref:
                raise S.ConfigError("image %s: reference %s is not digest-pinned, not pulling" % (iid, ref))
            _print("pulling %s (%s) ..." % (iid, ref))
            if S.ssh(dest, "%s pull -q %s >/dev/null" % (tgt.runtime, shlex.quote(ref)), check=False, stream=True):
                _print("pull failed on the target: %s (the target must be able to reach the registry)" % ref)
                return 1
    if a.dry_run or a.no_check:
        return 0
    return cmd_check(argparse.Namespace(target=a.target, image=a.image, dev_images=a.dev_images, json=False, min_free_gb=a.min_free_gb))


def cmd_list(a):
    out = EB.listing()
    for b in out["backends"]:
        if b["id"] == EB.LOCAL:
            b["display_name"] = "This machine (local)"
    if a.json:
        _print(json.dumps(out, ensure_ascii=False))
    else:
        for b in out["backends"]:
            _print("%s %-16s %-24s check:%-9s %s" % ("*" if b["id"] == out["selected"] else " ", b["id"], b["display_name"], b["check"], "selectable" if b["selectable"] else "not selectable"))
    return 0


def _pdk_mounts(ids):
    """Requested PDK ids -> verified mounts (id, host path, tree_digest). Non-public, unlisted or digest-mismatching PDKs are refused (S.ConfigError)."""
    if PP is None:
        if ids:
            raise S.ConfigError("this edition has no PDK mounts (--pdk / pdk-sync are in the Professional edition only)")
        return []
    try:
        return PP.mount_set(ids)
    except PP.PdkRefused as e:
        raise S.ConfigError("PDK refused: %s" % e)


def cmd_pdk_sync(a):
    tgt = S.target(a.target)
    mounts = _pdk_mounts(a.ids)
    if tgt.shared_fs:
        raise S.ConfigError("shared_fs targets do not use pdk-sync: put the PDK directory at %s/<ID>" % tgt.pdks_dir)
    S.require_remote(tgt.ssh_dest, wait=a.wait)
    S.ssh(tgt.ssh_dest, "mkdir -p " + shlex.quote(tgt.pdks_dir))
    for m in mounts:
        S.rsync(m["host"].rstrip("/") + "/", "%s:%s/%s/" % (tgt.ssh_dest, tgt.pdks_dir, m["id"]),
                ["--delete", "--chmod=Dgo+rx,Fgo+r", "--rsync-path=mkdir -p %s && rsync" % shlex.quote("%s/%s" % (tgt.pdks_dir, m["id"]))])
        _print("synced %s (tree_digest %s...)" % (m["id"], m["tree_digest"][:12]))
    return 0


def cmd_run(a):
    argv = a.command
    if not argv and not a.entrypoint:
        raise S.ConfigError("no command: epda-remote run TARGET --image REF ... -- CMD")
    env = {}
    for kv in a.env:
        k, sep, v = kv.partition("=")
        if not sep:
            raise S.ConfigError("--env expects K=V: %r" % kv)
        env[k] = v
    r = RJ.run_job(a.image, argv, backend=a.target, entrypoint=a.entrypoint or (), env=env, cpus=a.cpus, mem=a.mem, time_limit=a.time,
                   in_dir=a.in_dir, out_dir=a.out_dir, keep=a.keep, wait=a.wait, provenance=True,
                   pdks=[{"id": m["id"], "tree_digest": m["tree_digest"]} for m in _pdk_mounts(a.pdk)])
    sys.stdout.write(r["stdout"])
    sys.stderr.write(r["stderr"])
    if r["prestart_failed"]:
        why = {"pull": "the image is not on the node and the pull failed (check registry reachability, credentials, and that the digest exists)", "hardening": "container hardening arguments could not be generated (check hardening.py / hardening_profile.json on the server)"}
        _print("[epda-remote] job %s did not start a container: %s; not the cluster time limit, exit code %s" % (r["job"], why.get(r["prestart_failed"], r["prestart_failed"]), r["rc"]))
        return r["rc"]
    if r["timed_out"]:
        _print("[epda-remote] job %s was killed: exceeded the cluster time limit %s" % (r["job"], a.time))
        return RC_TIMEOUT
    return r["rc"]


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list")
    p.add_argument("--json", action="store_true")
    for name in ("deploy", "check"):
        p = sub.add_parser(name)
        p.add_argument("target")
        p.add_argument("--image", action="append", metavar="ID=REF", help="image to use (repeatable); default: all tool images in the inventory")
        p.set_defaults(dev_images=False)
        p.add_argument("--min-free-gb", type=float, default=MIN_FREE_GB)
        if name == "check":
            p.add_argument("--json", action="store_true")
        else:
            p.add_argument("--force", action="store_true", help="overwrite server scripts even if they differ from this version")
            p.add_argument("--dry-run", action="store_true")
            p.add_argument("--no-pull", action="store_true")
            p.add_argument("--no-check", action="store_true")
            p.add_argument("--wait", type=float, default=0, help="retry budget in seconds when the target is unreachable; default: try once")
    p = sub.add_parser("run")
    p.add_argument("target")
    p.add_argument("--image", required=True, help="<name>@sha256:<digest>")
    p.add_argument("--cpus", type=int, required=True)
    p.add_argument("--mem", required=True)
    p.add_argument("--time", required=True)
    p.add_argument("--in", dest="in_dir")
    p.add_argument("--out", dest="out_dir")
    p.add_argument("--env", action="append", default=[])
    p.add_argument("--entrypoint", nargs="+")
    p.add_argument("--keep", action="store_true", help="keep the job directory on the server")
    p.add_argument("--wait", type=float, default=0)
    p.add_argument("--pdk", action="append", default=[], metavar="ID", help="mount a public PDK from the manifest read-only at /pdk/<ID> (needs pdk-sync on the target); repeatable")
    p = sub.add_parser("pdk-sync")
    p.add_argument("target")
    p.add_argument("ids", nargs="+", metavar="ID")
    p.add_argument("--wait", type=float, default=0)
    argv = list(sys.argv[1:] if argv is None else argv)
    command = []
    if "--" in argv:
        i = argv.index("--")
        argv, command = argv[:i], argv[i + 1:]
    a = ap.parse_args(argv)
    a.command = command
    try:
        return {"list": cmd_list, "deploy": cmd_deploy, "check": cmd_check, "run": cmd_run, "pdk-sync": cmd_pdk_sync}[a.cmd](a)
    except S.ConfigError as e:
        print("[epda-remote] %s" % e, file=sys.stderr)
        return 2
    except S.RemoteError as e:
        print("[epda-remote] %s" % e, file=sys.stderr)
        # accel_slurm marks unreachable targets with this word (Chinese for "unreachable")
        return RC_UNREACHABLE if "\u4e0d\u53ef\u8fbe" in str(e) else 1
    except EB.BackendError as e:
        print(json.dumps({"ok": False, "code": e.code, "error": str(e)}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
