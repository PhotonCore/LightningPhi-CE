#!/usr/bin/env python3
"""平台凭据库：ssh 私钥、模型密钥等只存在这里，别处的配置只写引用名（设计 docs/deployment/container-images.md 第 6.2 / 6.7 节，G10）。

库 = 控制面一侧的一个目录，一个引用名 = 一个文件（内容即凭据）。执行后端配置里的 `credential_ref`、agent 容器的 `EPDA_API_KEY_REF` / `OPENAI_API_KEY_REF`
都只是文件名；凭据本体不进配置、不进工作区、不进会话沙箱 S / 执行沙箱 U 的环境与挂载、不进日志。

不变式（test/common/credentials.py 逐条覆盖）：
1. 缺库 / 缺引用 / 引用名不合法 / 权限过宽 / 软链接逃出库 / 库在用户工作区里：一律 CredentialError，**不回落**到 ~/.ssh 默认密钥或环境变量里的值。
2. 本模块的输出（stdout / stderr / 异常）从不包含凭据内容；`list` 只给引用名、大小、权限。
3. 库目录 0700、文件 0600、属主是当前用户；写入是原子的（O_EXCL 临时文件 → rename），缺省不覆盖已有引用。
4. 默认只有文件后端（目录）。真正的外部密钥库（Vault / KMS 等）接在 `path()` 之后即可：调用方只依赖「引用名 → 一个只读文件路径」。

库目录查找顺序：EPDA_CREDENTIALS_DIR（设了就必须存在）> /etc/epda/credentials > ${XDG_CONFIG_HOME:-~/.config}/epda/credentials；都没有 = 没有库。

CLI：put REF (--from-file F | --stdin) [--kind ssh|secret] [--force] [--skip-keygen] | rm REF | list | check REF... | path REF | leak-scan [--ref R]... ROOT...
退出码：0 成功；1 leak-scan 发现泄漏；2 用法 / 库 / 引用错误（原因在 stderr 的 JSON error 字段）。
"""
import argparse
import json
import os
import re
import stat
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

ENV_DIR = "EPDA_CREDENTIALS_DIR"
SYSTEM_DIR = "/etc/epda/credentials"
#: 引用名：文件名安全（无路径分隔符、不以 . 或 - 开头），与 execution-backends.json 的 credential_ref 同一规则（exec_backend._NAME_RE）
REF_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@-]{0,126}$")
MAX_BYTES = 64 * 1024
#: leak-scan 单个文件的读取上限（超过的文件按前缀扫；凭据只会出现在小文件里）
SCAN_MAX_BYTES = 8 * 1024 * 1024


class CredentialError(RuntimeError):
    """code：no-store / bad-ref / no-credential / insecure / store-in-workspace / exists / bad-credential。"""
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


def user_config_dir():
    return os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "epda")


def store_dir():
    """库目录的真实路径。没有库抛 no-store（调用方不得改用别处的密钥）；库在用户工作区里抛 store-in-workspace。"""
    p = os.environ.get(ENV_DIR)
    if p:
        if not os.path.isdir(p):
            raise CredentialError("no-store", "%s=%s 指向的凭据库目录不存在" % (ENV_DIR, p))
    else:
        for c in (SYSTEM_DIR, os.path.join(user_config_dir(), "credentials")):
            if os.path.isdir(c):
                p = c
                break
        else:
            raise CredentialError("no-store", "没有配置平台凭据库（%s 未设置，也没有 %s 或 %s）。凭据只来自平台凭据库，不使用 ~/.ssh 默认密钥或环境变量里的值。"
                                  % (ENV_DIR, SYSTEM_DIR, os.path.join(user_config_dir(), "credentials")))
    real = os.path.realpath(p)
    _reject_in_workspace(real)
    return real


def _reject_in_workspace(real):
    import roots
    try:
        ws = roots.workspace()
    except roots.RootsError:
        ws = None
    if ws and (real == ws or real.startswith(ws + os.sep)):
        raise CredentialError("store-in-workspace", "平台凭据库 %s 位于用户工作区内：凭据属于控制面，不得放进工作区" % real)


def _check_ref(ref):
    if not isinstance(ref, str) or not REF_RE.match(ref):
        raise CredentialError("bad-ref", "凭据引用名不合法：%r（只允许 字母数字 _ . @ -，不以 . 或 - 开头，不含路径分隔符）" % (ref,))


def _check_dir_mode(d):
    st = os.stat(d)
    if st.st_uid != os.getuid():
        raise CredentialError("insecure", "凭据库 %s 的属主不是当前用户" % d)
    if st.st_mode & 0o077:
        raise CredentialError("insecure", "凭据库 %s 权限过宽（%o），需要 0700（chmod 700）；不放行" % (d, stat.S_IMODE(st.st_mode)))


def path(ref, *, check_mode=True):
    """引用名 → 库内凭据文件的路径（只读使用）。缺库 / 缺引用 / 权限过宽 / 逃出库都抛错，没有回落。"""
    _check_ref(ref)
    d = store_dir()
    if check_mode:
        _check_dir_mode(d)
    p = os.path.join(d, ref)
    real = os.path.realpath(p)
    if os.path.dirname(real) != d:
        raise CredentialError("insecure", "凭据 %r 指向库之外（软链接逃逸），不放行" % ref)
    if not os.path.isfile(real):
        raise CredentialError("no-credential", "凭据 %r 不在平台凭据库里（%s）；不使用默认密钥，请管理员用 credentials.py put 登记" % (ref, d))
    st = os.stat(real)
    if check_mode and (st.st_uid != os.getuid() or st.st_mode & 0o077):
        raise CredentialError("insecure", "凭据 %r 权限过宽或属主不对（%o），需要 0600；不放行" % (ref, stat.S_IMODE(st.st_mode)))
    return p


#: state() 的取值：ok + CredentialError.code 里 check 会给出的 + unknown（check 之外的异常，不可判定）
STATES = ("ok", "no-store", "bad-ref", "no-credential", "insecure", "store-in-workspace", "unknown")


def state(ref):
    """`check` 同一判定（path()）的只读结论：只有枚举值，不带报错文本（文本里有库目录 / 引用名），可以给用户视图。"""
    try:
        path(ref)
    except CredentialError as e:
        return e.code if e.code in STATES else "unknown"
    except Exception:
        return "unknown"
    return "ok"


def read(ref):
    """凭据内容（字节）。只给平台侧进程在进程内使用，不要打印、不要写盘。"""
    with open(path(ref), "rb") as f:
        return f.read()


def _validate_kind(kind, data, ref, keygen=True):
    if not data.strip():
        raise CredentialError("bad-credential", "凭据 %r 内容为空" % ref)
    if len(data) > MAX_BYTES:
        raise CredentialError("bad-credential", "凭据 %r 超过 %d 字节上限" % (ref, MAX_BYTES))
    if kind == "ssh":
        # ssh 私钥必须是 ssh-keygen 能解析的无口令私钥（BatchMode 下带口令的钥匙用不了）；ssh-keygen 缺失时只做头部检查
        if not data.lstrip().startswith(b"-----BEGIN"):
            raise CredentialError("bad-credential", "凭据 %r 不像 PEM / OpenSSH 私钥" % ref)
        if not keygen:
            return
        try:
            with tempfile.TemporaryDirectory(prefix="credchk-") as t:
                f = os.path.join(t, "k")
                fd = os.open(f, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "wb") as w:
                    w.write(data if data.endswith(b"\n") else data + b"\n")
                r = subprocess.run(["ssh-keygen", "-y", "-P", "", "-f", f], capture_output=True, timeout=30)
        except FileNotFoundError:
            return
        if r.returncode != 0:
            raise CredentialError("bad-credential", "凭据 %r 不是可用的无口令 ssh 私钥（ssh-keygen 无法解析）" % ref)
    elif kind != "secret":
        raise CredentialError("bad-credential", "未知凭据类型 %r（ssh | secret）" % kind)


def validate(ref, kind, data):
    """put 写入前的同一判定（引用名 + 内容）；只校验不写，不通过抛 CredentialError。"""
    _check_ref(ref)
    _validate_kind(kind, data, ref)


def put(ref, data, *, kind="secret", force=False, keygen=True):
    """登记凭据：库目录缺则以 0700 建；文件 0600 原子写入；已有同名引用缺省拒绝覆盖。返回库内路径。"""
    _check_ref(ref)
    _validate_kind(kind, data, ref, keygen)
    try:
        d = store_dir()
    except CredentialError as e:
        if e.code != "no-store" or os.environ.get(ENV_DIR):
            raise
        d = os.path.realpath(os.path.join(user_config_dir(), "credentials"))
        _reject_in_workspace(d)
        os.makedirs(d, mode=0o700, exist_ok=True)
    _check_dir_mode(d)
    dest = os.path.join(d, ref)
    if os.path.lexists(dest) and not force:
        raise CredentialError("exists", "凭据 %r 已存在；要替换请加 --force" % ref)
    fd, tmp = tempfile.mkstemp(prefix=".put-", dir=d)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as w:
            w.write(data if (kind != "ssh" or data.endswith(b"\n")) else data + b"\n")
        os.replace(tmp, dest)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    return dest


def remove(ref):
    _check_ref(ref)
    p = path(ref, check_mode=False)
    os.unlink(p)


def listing():
    """引用名、大小、权限；不含内容。"""
    d = store_dir()
    _check_dir_mode(d)
    out = []
    for n in sorted(os.listdir(d)):
        if n.startswith(".") or not REF_RE.match(n):
            continue
        st = os.lstat(os.path.join(d, n))
        if stat.S_ISREG(st.st_mode):
            out.append({"ref": n, "bytes": st.st_size, "mode": "%o" % stat.S_IMODE(st.st_mode)})
    return out


def _needles(data):
    """凭据在别处出现的指纹：全文，以及多行凭据（PEM）里每一行足够长的正文行。"""
    full = data.strip()
    out = {full} if full else set()
    for line in data.splitlines():
        line = line.strip()
        if len(line) >= 16 and not line.startswith(b"-----"):
            out.add(line)
    return out


def leak_scan(roots, refs=None):
    """在 roots 下的所有文件（含文件名）里找库中凭据的内容与库目录路径。返回 [(文件, 引用名 | '<store-path>')]；不返回内容。"""
    d = store_dir()
    names = list(refs) if refs else [x["ref"] for x in listing()]
    needles = []
    for n in names:
        for nd in _needles(read(n)):
            needles.append((n, nd))
    hits = []
    for root in roots:
        for dp, dns, fns in os.walk(root, followlinks=False):
            for fn in fns:
                p = os.path.join(dp, fn)
                if os.path.islink(p) or not os.path.isfile(p):
                    continue
                if d.encode() in p.encode():
                    hits.append((p, "<store-path>"))
                try:
                    with open(p, "rb") as f:
                        blob = f.read(SCAN_MAX_BYTES)
                except OSError:
                    continue
                if d.encode() in blob:
                    hits.append((p, "<store-path>"))
                seen = set()
                for ref, nd in needles:
                    if ref not in seen and nd in blob:
                        hits.append((p, ref))
                        seen.add(ref)
    return hits


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("put")
    p.add_argument("ref")
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--from-file")
    g.add_argument("--stdin", action="store_true")
    p.add_argument("--kind", default="secret", choices=("ssh", "secret"))
    p.add_argument("--force", action="store_true")
    p.add_argument("--skip-keygen", action="store_true", help="只跳过 ssh-keygen 解析（宿主上没有该 uid 的 passwd 记录时 ssh-keygen 无法运行）；调用方须已用 validate() 判定过内容")
    sub.add_parser("rm").add_argument("ref")
    sub.add_parser("list")
    sub.add_parser("check").add_argument("refs", nargs="+")
    sub.add_parser("path").add_argument("ref")
    p = sub.add_parser("leak-scan")
    p.add_argument("--ref", action="append")
    p.add_argument("roots", nargs="+")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "put":
            if a.stdin:
                data = sys.stdin.buffer.read()
            else:
                with open(a.from_file, "rb") as f:
                    data = f.read()
            dest = put(a.ref, data, kind=a.kind, force=a.force, keygen=not a.skip_keygen)
            print(json.dumps({"ok": True, "ref": a.ref, "path": dest}))
        elif a.cmd == "rm":
            remove(a.ref)
            print(json.dumps({"ok": True, "removed": a.ref}))
        elif a.cmd == "list":
            print(json.dumps({"store": store_dir(), "credentials": listing()}, ensure_ascii=False))
        elif a.cmd == "check":
            for r in a.refs:
                path(r)
            print(json.dumps({"ok": True, "refs": a.refs}))
        elif a.cmd == "path":
            print(path(a.ref))
        elif a.cmd == "leak-scan":
            hits = leak_scan(a.roots, a.ref)
            print(json.dumps({"ok": not hits, "hits": [{"file": f, "ref": r} for f, r in hits]}, ensure_ascii=False))
            return 1 if hits else 0
    except CredentialError as e:
        print(json.dumps({"ok": False, "code": e.code, "error": str(e)}, ensure_ascii=False), file=sys.stderr)
        return 2
    except OSError as e:
        print(json.dumps({"ok": False, "code": "io", "error": "%s: %s" % (type(e).__name__, e.strerror or e)}, ensure_ascii=False), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
