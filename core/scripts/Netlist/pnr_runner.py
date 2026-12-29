#!/usr/bin/env python3
"""P&R service runner (the `sidecar` backend): runs inside the ORFS image, next to CE.

CE never gets a container socket. It writes jobs to a shared volume and this service picks them up:

    <jobs>/<id>/job.json, in/...      written by CE (state "queued" in status.json)
    <jobs>/<id>/status.json           queued -> running -> done | failed | cancelled   (written here)
    <jobs>/<id>/cancel                created by CE: stop the job
    <jobs>/<id>/pnr.json, 6_final.gds, ...                     results, same files as the local-container backend
    <jobs>/.runner.heartbeat          touched every few seconds while this service is alive

The flow itself is `pnr.run_job` with backend `sidecar`: the same job contract, the same ORFS script, the same pnr.json.
Jobs run one at a time, oldest first. The service ships read-only with CE (scripts/Netlist/ is mounted into the image):

    python3 /opt/epda/scripts/Netlist/pnr_runner.py --jobs /jobs

Environment: PNR_JOBS_DIR (instead of --jobs), PNR_RUNNER_IMAGE (the digest reference of the image this container runs; when set,
jobs that name another image are rejected), PNR_JOB_TTL_H (finished job directories are removed after this many hours, default 24),
PNR_KEEP_WORK, NUM_CORES (ORFS threads; default: the CPUs the container may use).
"""
import argparse
import json
import os
import shutil
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pnr as P  # noqa: E402

BEAT_S = 10          # heartbeat period; the client treats anything older than P.HEARTBEAT_MAX_AGE_S as "no service"
TTL_H = 24


def beat(jobs):
    path = os.path.join(jobs, P.HEARTBEAT)
    try:
        with open(path, "a"):
            os.utime(path, None)
        os.chmod(path, 0o666)
    except OSError as e:
        print("pnr-runner: heartbeat failed: %s" % e, file=sys.stderr, flush=True)


class Heartbeat(threading.Thread):
    """Touches the heartbeat file while a job runs (the main thread is busy waiting for ORFS)."""

    def __init__(self, jobs):
        super().__init__(daemon=True)
        self.jobs, self.stop = jobs, threading.Event()

    def run(self):
        while not self.stop.wait(BEAT_S):
            beat(self.jobs)


def job_dirs(jobs):
    for name in sorted(os.listdir(jobs)):
        d = os.path.join(jobs, name)
        if os.path.isdir(d) and not name.startswith("."):
            yield d


def pending(jobs):
    """Queued job directories, oldest first (by job.json mtime)."""
    out = []
    for d in job_dirs(jobs):
        st = P.read_status(d)
        if st and st.get("state") == "queued" and os.path.isfile(os.path.join(d, "job.json")):
            out.append((os.path.getmtime(os.path.join(d, "job.json")), d))
    return [d for _, d in sorted(out)]


def recover(jobs):
    """At start-up nothing of ours is running: a job still marked running belongs to a runner that died."""
    for d in job_dirs(jobs):
        st = P.read_status(d)
        if st and st.get("state") == "running":
            P.write_status(d, "failed", error="the P&R service restarted while this job was running")
            P.open_permissions(d)


def sweep(jobs, ttl_h, now=None):
    """Remove finished job directories older than the TTL (the client normally deletes its own job after collecting it)."""
    now = time.time() if now is None else now
    n = 0
    for d in job_dirs(jobs):
        st = P.read_status(d)
        if st and st.get("state") in P.TERMINAL and now - st.get("updated", now) > ttl_h * 3600:
            shutil.rmtree(d, ignore_errors=True)
            n += 1
    return n


def serve_one(d, env, executor=None):
    """Run one job directory. Never raises: whatever happens ends in a terminal status.json."""
    want = env.get("PNR_RUNNER_IMAGE")
    try:
        if want:
            try:
                job = json.load(open(os.path.join(d, "job.json")))
            except (OSError, ValueError):
                job = {}
            if job.get("orfs_image") != want:
                msg = "job asks for image %s but this service runs %s" % (job.get("orfs_image"), want)
                P.write_status(d, "failed", error=msg)
                print("pnr-runner: %s: %s" % (os.path.basename(d), msg), flush=True)
                return
        res = P.run_job(d, "sidecar", env=env, runner=executor)
        print("pnr-runner: %s: %s" % (os.path.basename(d), res.get("state")), flush=True)
    except P.PnrError as e:        # JobRejected, cancelled, ...: run_job already wrote the status
        st = P.read_status(d) or {}
        if st.get("state") not in P.TERMINAL:
            P.write_status(d, "failed", error=str(e))
        print("pnr-runner: %s: %s" % (os.path.basename(d), e), flush=True)
    except Exception as e:         # noqa: BLE001 - the service must survive a bad job
        P.write_status(d, "failed", error="runner error: %s: %s" % (type(e).__name__, e))
        print("pnr-runner: %s: runner error %r" % (os.path.basename(d), e), file=sys.stderr, flush=True)
    finally:
        P.open_permissions(d)


def serve(jobs, env=None, once=False, poll_s=2.0, executor=None):
    env = dict(os.environ if env is None else env)
    ttl = float(env.get("PNR_JOB_TTL_H") or TTL_H)
    if not os.path.isdir(jobs):
        raise SystemExit("pnr-runner: jobs directory %s does not exist" % jobs)
    os.umask(0o002)
    recover(jobs)
    beat(jobs)
    last_sweep = 0.0
    while True:
        beat(jobs)
        queue = pending(jobs)
        if queue:
            hb = Heartbeat(jobs)
            hb.start()
            try:
                serve_one(queue[0], env, executor)
            finally:
                hb.stop.set()
            if once:
                return 0
            continue
        if once:
            return 0
        if time.time() - last_sweep > 600:
            sweep(jobs, ttl)
            last_sweep = time.time()
        time.sleep(poll_s)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--jobs", default=os.environ.get(P.ENV_JOBS), help="shared jobs volume (default: $PNR_JOBS_DIR)")
    ap.add_argument("--once", action="store_true", help="run at most one queued job and exit (tests)")
    a = ap.parse_args(argv)
    if not a.jobs:
        ap.error("--jobs or PNR_JOBS_DIR is required")
    print("pnr-runner: serving %s" % a.jobs, flush=True)
    return serve(a.jobs, once=a.once)


if __name__ == "__main__":
    sys.exit(main())
