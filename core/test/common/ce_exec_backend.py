#!/usr/bin/env python3
"""Generic execution backend (the client that is shipped in every edition): configuration, submit / status / cancel / failure paths.

No real Slurm, no container runtime, no sshd: the target is this machine as the login node (`host: localhost`), and fake `sbatch` /
`squeue` / `scancel` / `docker` / `podman` programs sit first on PATH. What is real: epda-remote, remote_job, accel_slurm, exec_backend,
the server scripts (epda-job-run.sh, accel-slurm-lib.sh, hardening.py) and the job directory protocol.

  A  configuration: new fields (scheduler / runtime / shared_fs / local_login) are validated; unknown or bad values are refused (rc 2)
  B  fail closed: no configuration / unknown target / request above the target limits -> rc 2; unreachable host -> rc 99, never local
  C  slurm target on the local login node: deploy, check (selectable), run (inputs in, outputs back, no rsync), exit codes 0 / n / 124 / 125
  D  runtime = podman: the job uses podman and never docker
  E  scheduler = ssh (no job scheduler): a container is started directly, time limit -> 124, cancel removes the container, sbatch is never used
  F  cancel of a queued / running slurm job: SIGTERM to the client -> scancel
  G  no execution backend configured: the client lists only the local backend and refuses to run
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
COMMON = os.path.join(ROOT, "scripts", "common")
SLURM = os.path.join(COMMON, "slurm")
CLI = os.path.join(SLURM, "epda-remote")
sys.path.insert(0, COMMON)
import exec_backend as EB  # noqa: E402

IMG = "epda-tool-test@sha256:" + "a" * 64
FAILS = []


def check(name, ok, detail=""):
    print("  [%s] %s" % ("ok " if ok else "FAIL", name))
    if not ok:
        print("        %s" % (str(detail)[-500:],))
        FAILS.append(name)


FAKE_SBATCH = r'''
D="%(d)s"
n=$(( $(cat "$D/sbatch.n" 2>/dev/null || echo 1000) + 1 )); echo $n > "$D/sbatch.n"
echo "ARGS: $*" >> "$D/sbatch.log"
out=/dev/null; err=/dev/null; script=
for a in "$@"; do case "$a" in --output=*) out=${a#--output=};; --error=*) err=${a#--error=};; --*) ;; *) script=$a;; esac; done
echo $n > "$D/queued"
if [ -f "$D/hold" ]; then echo "$n" > "$D/held-id"
  # queued: stays in the queue while the hold flag is there; a scancel takes it out without running it
  (while [ -f "$D/hold" ] && [ ! -f "$D/scancelled" ]; do sleep 0.2; done
   [ -f "$D/scancelled" ] || SLURM_JOB_ID=$n bash "$script" >"$out" 2>"$err"; rm -f "$D/queued") >/dev/null 2>&1 &
elif [ ! -f "$D/fake-timeout" ]; then SLURM_JOB_ID=$n bash "$script" >"$out" 2>"$err"; rm -f "$D/queued"
else rm -f "$D/queued"; fi
echo $n
'''
FAKE_SQUEUE = r'''
D="%(d)s"
[ -f "$D/queued" ] && [ ! -f "$D/scancelled" ] && echo RUNNING
exit 0
'''
FAKE_SCANCEL = r'''
D="%(d)s"
echo "$*" >> "$D/scancel.log"; touch "$D/scancelled"; rm -f "$D/queued"; exit 0
'''
FAKE_SINFO = r'''
echo "e2e-part*|1-00:00:00"
exit 0
'''
# one script serves as docker and as podman; the log file is named after the program
FAKE_RUNTIME = r'''
D="%(d)s"; me="$(basename "$0")"
echo "$*" >> "$D/$me.log"
case "$1" in
  info) case "$*" in
      *DockerRootDir*) echo /var/lib/docker;;
      *DriverStatus*) echo '[["driver-type","io.containerd.snapshotter.v1"]]';;
    esac; exit 0;;
  image) if [ "$2" = inspect ]; then ref="${@: -1}"; grep -qxF "$ref" "$D/images" 2>/dev/null || exit 1; echo sha256:feedface; exit 0; fi; exit 0;;
  pull) [ -f "$D/pull-fail" ] && exit 1; echo "${@: -1}" >> "$D/images"; exit 0;;
  images) exit 0;;
  ps) exit 0;;
  rm) echo "$*" >> "$D/removed.log"; exit 0;;
  run)
    args=("$@"); out=""; inn=""
    for ((i=0;i<${#args[@]};i++)); do
      if [ "${args[i]}" = -v ]; then case "${args[i+1]}" in *:/work/out) out=${args[i+1]%%:/work/out};; *:/work/in:ro) inn=${args[i+1]%%:/work/in:ro};; esac; fi
    done
    case "$*" in *epda-selfcheck-ok*) echo epda-selfcheck-ok;; esac
    case "$*" in *produce-output*) echo hello > "$out/result.txt"; ls "$inn" > "$out/seen-in.txt"; echo job-stdout;; esac
    if [ -f "$D/run-sleep" ]; then touch "$D/running"; trap 'exit 143' TERM; sleep "$(cat "$D/run-sleep")" & wait $!; fi
    [ -f "$D/run-rc" ] && exit "$(cat "$D/run-rc")"
    exit 0;;
esac
exit 0
'''


#: Containers on the node never run as root (the hardening arguments refuse it), and neither does the client's login: when the test itself
#: is started as root (a clean container, a CI runner image), the client and the fake node commands run as this unprivileged user.
UNPRIV = (12345, 12345)


def _demote():
    os.setgroups([])
    os.setgid(UNPRIV[1])
    os.setuid(UNPRIV[0])


class Env:
    def __init__(self):
        self.root = os.geteuid() == 0
        if self.root:
            os.umask(0)         # files made by this process must stay writable for the unprivileged client
        self.tmp = tempfile.mkdtemp(prefix="ce_exec_backend_", dir=os.environ.get("TMPDIR") or None)
        self.d = os.path.join(self.tmp, "fake")
        self.bin = os.path.join(self.d, "bin")
        os.makedirs(self.bin)
        self.creds = os.path.join(self.tmp, "creds")
        os.makedirs(self.creds, mode=0o700)
        with open(os.path.join(self.creds, "cred-x"), "w") as f:
            f.write("not a real key\n")
        os.chmod(os.path.join(self.creds, "cred-x"), 0o600)
        for name, body in (("sbatch", FAKE_SBATCH), ("squeue", FAKE_SQUEUE), ("scancel", FAKE_SCANCEL), ("sinfo", FAKE_SINFO),
                           ("docker", FAKE_RUNTIME), ("podman", FAKE_RUNTIME)):
            self.sh(os.path.join(self.bin, name), body % {"d": self.d})
        self.cfg = os.path.join(self.tmp, "execution-backends.json")
        self.env = dict(os.environ, PATH=self.bin + os.pathsep + os.environ["PATH"], EPDA_EXEC_BACKENDS=self.cfg,
                        EPDA_EXEC_BACKEND_SELECTION=os.path.join(self.tmp, "selection.json"),
                        EPDA_EXEC_BACKEND_CHECKS=os.path.join(self.tmp, "checks.json"), EPDA_CREDENTIALS_DIR=self.creds,
                        XDG_CONFIG_HOME=os.path.join(self.tmp, "xdg"), PYTHONNOUSERSITE="1", TMPDIR=os.path.join(self.tmp, "tmp"))
        os.makedirs(self.env["TMPDIR"])
        for k in ("EPDA_EXEC_BACKEND", "ACCEL_LOCAL", "ACCEL_SLURM_TIME", "ACCEL_WORKSPACE"):
            self.env.pop(k, None)
        self.env["EPDA_CONTAINERD_CONF"] = os.path.join(self.tmp, "containerd.toml")
        open(self.env["EPDA_CONTAINERD_CONF"], "w").write("version = 2\n")
        self.images = os.path.join(self.d, "images")
        open(self.images, "w").write(IMG + "\n")      # the image is already on the node
        if self.root:
            os.chmod(self.tmp, 0o777)
            for dp, dns, fns in os.walk(self.tmp):
                for n in dns + fns:
                    os.chown(os.path.join(dp, n), *UNPRIV)
            os.chown(self.tmp, *UNPRIV)
            self.env["HOME"] = self.tmp

    @staticmethod
    def sh(path, body):
        with open(path, "w") as f:
            f.write("#!/usr/bin/env bash\n" + body)
        os.chmod(path, 0o755)

    def target(self, tid, **kw):
        t = dict(id=tid, display_name="Target " + tid, host="localhost", ssh_user="ce", credential_ref="cred-x", partition="e2e-part",
                 workdir=os.path.join(self.tmp, "work-" + tid), limits={"cpus": 2, "mem": "2G", "max_time": "00:10:00"})
        t.update(kw)
        return t

    def write_cfg(self, *targets, **top):
        with open(self.cfg, "w") as f:
            json.dump(dict({"schema": 1, "targets": list(targets)}, **top), f)

    def flag(self, name, text=""):
        open(os.path.join(self.d, name), "w").write(text)

    def unflag(self, *names):
        for n in names:
            try:
                os.remove(os.path.join(self.d, n))
            except FileNotFoundError:
                pass

    def log(self, name):
        p = os.path.join(self.d, name)
        return open(p).read() if os.path.exists(p) else ""

    def cli(self, *args, timeout=120, popen=False):
        cmd = [sys.executable, CLI] + list(args)
        if popen:
            return subprocess.Popen(cmd, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=ROOT, preexec_fn=_demote if self.root else None)
        r = subprocess.run(cmd, env=self.env, capture_output=True, text=True, timeout=timeout, cwd=ROOT, preexec_fn=_demote if self.root else None)
        return r.returncode, r.stdout, r.stderr

    def run_job(self, tid, *extra, cmd=("produce-output",), image=IMG, cpus="1", mem="1G", time="00:02:00", **kw):
        return self.cli("run", tid, "--image", image, "--cpus", cpus, "--mem", mem, "--time", time, "--wait", "0", *extra, "--", *cmd, **kw)

    def deploy_and_check(self, tid):
        rc, out, err = self.cli("deploy", tid, "--image", "test=" + IMG, "--no-pull", "--min-free-gb", "0.1")
        return rc, out + err


def wait_for(pred, secs=20):
    t0 = time.time()
    while time.time() - t0 < secs:
        if pred():
            return True
        time.sleep(0.2)
    return False


def test_config(e):
    print("== A configuration ==")
    base = e.target("a")
    ok_doc = lambda **kw: EB.validate({"schema": 1, "targets": [e.target("a", **kw)]})  # noqa: E731
    check("a plain target is valid (new fields are optional)", ok_doc() == [], ok_doc())
    check("scheduler / runtime / shared_fs / local_login accepted", ok_doc(scheduler="ssh", runtime="podman", shared_fs=True, local_login=True) == [], ok_doc(scheduler="ssh", runtime="podman", shared_fs=True, local_login=True))
    for k, v in (("scheduler", "lsf"), ("runtime", "apptainer"), ("shared_fs", "yes"), ("local_login", 1)):
        check("%s=%r is refused" % (k, v), any(k in x for x in ok_doc(**{k: v})), ok_doc(**{k: v}))
    check("unknown field is refused", any("nosuch" in x for x in ok_doc(nosuch=1)))
    check("missing required field is refused", any("partition" in x for x in EB.validate({"schema": 1, "targets": [{k: v for k, v in base.items() if k != "partition"}]})))
    t = EB.Target(e.target("a", host="localhost"))
    check("host localhost = local login node, shared file system implied", t.local_login and t.shared_fs and t.scheduler == "slurm" and t.runtime == "docker")
    t2 = EB.Target(e.target("b", host="login.example.org", shared_fs=True))
    check("remote host with shared_fs: ssh, but no rsync", not t2.local_login and t2.shared_fs)
    t3 = EB.Target(e.target("c", host="login.example.org"))
    check("remote host default: not local, not shared", not t3.local_login and not t3.shared_fs)
    env = EB.Target(e.target("a", runtime="podman", scheduler="ssh")).server_env()
    check("server env carries a non-default runtime and scheduler", env.get("ACCEL_RUNTIME") == "podman" and env.get("ACCEL_SCHEDULER") == "ssh", env)
    check("server env omits the defaults", "ACCEL_RUNTIME" not in EB.Target(e.target("a")).server_env())
    check("list view hides host / path", "localhost" not in json.dumps(EB.Target(e.target("a")).public()) and e.tmp not in json.dumps(EB.Target(e.target("a")).public()))


def test_fail_closed(e):
    print("== B fail closed ==")
    e.write_cfg(e.target("loc"), e.target("far", host="nonexistent.invalid", limits={"cpus": 2, "mem": "2G", "max_time": "00:10:00"}))
    rc, out, err = e.run_job("nosuch")
    check("unknown target: rc 2", rc == 2, (rc, out, err))
    rc, out, err = e.run_job("loc", cpus="64")
    check("cpus above the target limit: rc 2, nothing submitted", rc == 2 and not e.log("sbatch.log"), (rc, out, err))
    rc, out, err = e.run_job("loc", mem="64G")
    check("mem above the target limit: rc 2", rc == 2, (rc, out, err))
    rc, out, err = e.run_job("loc", time="99:00:00")
    check("time above the target limit: rc 2", rc == 2, (rc, out, err))
    rc, out, err = e.run_job("loc", image="epda-tool-test:latest")
    check("tag instead of digest: rc 2", rc == 2, (rc, out, err))
    rc, out, err = e.run_job("far")
    check("unreachable host: rc 99, and it did not run locally", rc == 99 and not e.log("docker.log") and not e.log("sbatch.log"), (rc, out, err))
    check("a failed submit leaves no temporary directories behind", os.listdir(e.env["TMPDIR"]) == [], os.listdir(e.env["TMPDIR"]))
    with open(e.cfg, "w") as f:
        f.write('{"schema": 1, "targets": [{"id": "x"}]}')
    rc, out, err = e.cli("list")
    check("broken configuration: rc 2 (not treated as 'no remote')", rc == 2, (rc, out, err))


def test_slurm_local(e, runtime="docker"):
    print("== C slurm target on the local login node (runtime %s) ==" % runtime)
    for n in ("docker.log", "podman.log", "sbatch.log", "removed.log"):
        e.unflag(n)
    e.write_cfg(e.target("loc", runtime=runtime))
    rc, text = e.deploy_and_check("loc")
    check("deploy installs the scripts and the check passes", rc == 0 and "[ok ] selfcheck" in text and "passed: selectable" in text and "[FAIL]" not in text, (rc, text))
    rc, out, err = e.cli("list")
    check("text list is English", rc == 0 and "check:ok" in out and "selectable" in out and out.isascii(), (rc, out, err))
    rc, out, err = e.cli("list", "--json")
    st = {b["id"]: b for b in json.loads(out)["backends"]}.get("loc", {}) if rc == 0 else {}
    check("after the check the target is selectable", st.get("selectable") is True, st)
    names = set(os.listdir(os.path.join(e.tmp, "work-loc", "bin")))
    check("only the generic scripts are on the node", names == {"accel-slurm-lib.sh", "epda-job-run.sh", "diskspace.py", "hardening.py", "hardening_profile.json"}
          or {"epda-job-run.sh", "accel-slurm-lib.sh", "hardening.py"} <= names, sorted(names))
    inp = os.path.join(e.tmp, "in-" + runtime)
    os.makedirs(inp, exist_ok=True)
    open(os.path.join(inp, "a.txt"), "w").write("x")
    outd = os.path.join(e.tmp, "out-" + runtime)
    e.unflag("sbatch.log")
    open(os.path.join(e.d, "sbatch.log"), "w").close()
    rc, out, err = e.run_job("loc", "--in", inp, "--out", outd)
    got = lambda n: open(os.path.join(outd, n)).read() if os.path.exists(os.path.join(outd, n)) else None  # noqa: E731
    check("run: rc 0, stdout comes back", rc == 0 and "job-stdout" in out, (rc, out, err))
    check("run: results are copied back (shared file system, no rsync)", got("out/result.txt") == "hello\n" or got("result.txt") == "hello\n", os.listdir(outd) if os.path.isdir(outd) else None)
    check("run: the input directory was visible to the job", "a.txt" in (open(os.path.join(outd, "out", "seen-in.txt")).read() if os.path.exists(os.path.join(outd, "out", "seen-in.txt")) else ""), os.listdir(outd))
    prov = os.path.join(outd, "provenance.json")
    pj = json.load(open(prov)) if os.path.exists(prov) else {}
    check("provenance.json is written next to the results (target, job, image, limits)", pj.get("target") == "loc" and pj.get("params", {}).get("image") == IMG and pj.get("rc") == 0
          and pj.get("params", {}).get("time") == "00:02:00" and os.path.exists(os.path.join(outd, "job.json")), pj)
    sb = e.log("sbatch.log")
    check("one sbatch with the target partition and the requested size", sb.count("ARGS") == 1 and "--partition=e2e-part" in sb and "--cpus-per-task=1" in sb and "--mem=1G" in sb and "--time=00:02:00" in sb, sb)
    prog = runtime
    other = "podman" if runtime == "docker" else "docker"
    runs = [l for l in e.log(prog + ".log").splitlines() if l.startswith("run ")]
    check("the container is started with %s and the hardening arguments" % prog, runs and all(x in runs[-1] for x in ("--cap-drop ALL", "--read-only", "--network none", "no-new-privileges", "--cpus 1", "--memory 1G")), runs[-1:] or e.log(prog + ".log"))
    check("the other runtime is never used", not e.log(other + ".log"), e.log(other + ".log"))
    if runtime != "docker":
        return
    e.flag("run-rc", "3")
    rc, out, err = e.run_job("loc")
    check("the command's own return code is passed through (3)", rc == 3, (rc, out, err))
    e.unflag("run-rc")
    e.flag("fake-timeout")
    rc, out, err = e.run_job("loc")
    check("killed by the Slurm time limit: rc 124", rc == 124 and "cluster time limit" in out + err, (rc, out, err))
    e.unflag("fake-timeout")
    e.unflag("images")
    e.flag("pull-fail")
    rc, out, err = e.run_job("loc")
    check("image missing on the node and the pull fails: rc 125, not 124", rc == 125, (rc, out, err))
    e.unflag("pull-fail")
    open(e.images, "w").write(IMG + "\n")
    rc, out, err = e.run_job("loc", "--env", "BADNAME=1" if False else "ACCEL_X=1")
    check("allowed environment passes", rc == 0, (rc, out, err))
    rc, out, err = e.run_job("loc", "--env", "LD_PRELOAD=/x.so")
    check("an environment variable outside the allow-list is refused by the node", rc != 0 and "LD_PRELOAD" in (out + err), (rc, out, err))


def test_ssh_scheduler(e):
    print("== E scheduler = ssh (no job scheduler) ==")
    e.write_cfg(e.target("raw", scheduler="ssh"))
    open(os.path.join(e.d, "sbatch.log"), "w").close()
    rc, text = e.deploy_and_check("raw")
    check("check passes without any Slurm command being looked at", rc == 0 and "scheduler-cmds" not in text and "scheduler-partition" not in text, (rc, text))
    rc, out, err = e.run_job("raw")
    check("run: rc 0 and the output is back", rc == 0 and "job-stdout" in out, (rc, out, err))
    check("sbatch is never used", e.log("sbatch.log") == "", e.log("sbatch.log"))
    runs = [l for l in e.log("docker.log").splitlines() if l.startswith("run ")]
    check("the container is named after the direct job", runs and "--name epda-job-ssh-" in runs[-1], runs[-1:])
    e.flag("run-sleep", "30")
    rc, out, err = e.run_job("raw", time="00:00:02")
    check("time limit: rc 124 (enforced by the node script)", rc == 124, (rc, out, err))
    e.unflag("running")
    p = e.run_job("raw", popen=True)
    check("the container started", wait_for(lambda: os.path.exists(os.path.join(e.d, "running"))))
    p.send_signal(signal.SIGTERM)
    try:
        p.communicate(timeout=30)
        gone = True
    except subprocess.TimeoutExpired:
        p.kill()
        gone = False
    check("cancel: the client exits after SIGTERM", gone)
    check("cancel: the job container is removed", wait_for(lambda: "epda-job-ssh-" in e.log("removed.log")), e.log("removed.log"))
    e.unflag("run-sleep", "running")


def test_cancel_slurm(e):
    print("== F cancel of a slurm job ==")
    e.write_cfg(e.target("loc"))
    rc, text = e.deploy_and_check("loc")
    check("(deploy)", rc == 0, text)
    for n in ("scancel.log", "scancelled", "queued"):
        e.unflag(n)
    e.flag("hold")
    p = e.run_job("loc", popen=True)
    check("the job was submitted", wait_for(lambda: os.path.exists(os.path.join(e.d, "queued"))))
    p.send_signal(signal.SIGTERM)
    try:
        p.communicate(timeout=60)
        gone = True
    except subprocess.TimeoutExpired:
        p.kill()
        gone = False
    check("the client exits after SIGTERM", gone)
    check("the queued job is scancelled on the server side", wait_for(lambda: e.log("scancel.log").strip() != "", 30), e.log("scancel.log"))
    e.unflag("hold", "scancelled", "queued")


def test_none(e):
    print("== G nothing configured ==")
    if os.path.exists(e.cfg):
        os.remove(e.cfg)
    time.sleep(2)       # leftovers of the cancel test (its fake sbatch runs the job in the background) must be done first
    before = e.log("docker.log")
    e.env.pop("EPDA_EXEC_BACKENDS")
    rc, out, err = e.cli("list", "--json")
    ids = [b["id"] for b in json.loads(out)["backends"]] if rc == 0 else None
    check("only the local backend is listed", ids == ["local"], (rc, out, err))
    rc, out, err = e.run_job("anything")
    check("run without a configuration: rc 2, not run locally", rc == 2 and e.log("docker.log") == before, (rc, out, err))


def main():
    e = Env()
    try:
        test_config(e)
        test_fail_closed(e)
        test_slurm_local(e)
        test_slurm_local(e, "podman")
        test_ssh_scheduler(e)
        test_cancel_slurm(e)
        test_none(e)
    finally:
        shutil.rmtree(e.tmp, ignore_errors=True)
    print("ce_exec_backend: %s" % ("all ok" if not FAILS else "%d failed: %s" % (len(FAILS), "; ".join(FAILS))))
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
