"""平台侧读写用户工作区的安全访问器（设计 v2 §2「软链接 / `..`」）。

用户（沙箱 S 里的任意进程）能往工作区放软链接、硬链接、FIFO、超深目录、改名竞争。平台侧一律经本模块：
逐级 `openat`（O_NOFOLLOW | O_DIRECTORY，等价 openat2 RESOLVE_NO_SYMLINKS）从已打开的根目录 fd 往下走，从不按路径字符串跟随；
读入时只收普通文件（open 后 fstat 再判型，防 stat/open 间被换成软链或 FIFO）；写出时 O_EXCL | O_NOFOLLOW。
"""
import errno
import os
import stat
import subprocess

NAME_MAX = 255
MAX_DEPTH = 32


class UnsafePath(Exception):
    """路径不合规（绝对 / `..` / 软链接 / 非普通文件 / 超限）。消息可直接给用户看，不含宿主路径。"""


def validate_rel(rel):
    if not isinstance(rel, str) or not rel or "\x00" in rel:
        raise UnsafePath("path is empty or contains NUL")
    if rel.startswith("/") or "\\" in rel:
        raise UnsafePath("only workspace-relative paths are accepted: %r" % rel)
    parts = rel.split("/")
    if len(parts) > MAX_DEPTH:
        raise UnsafePath("path is too deep: %r" % rel)
    for p in parts:
        if p in ("", ".", "..") or len(p.encode()) > NAME_MAX:
            raise UnsafePath("path contains an illegal component %r: %r" % (p, rel))
    return parts


def open_root(path):
    """打开工作区根目录。根本身由平台（broker / 调用方）给定并信任；其下一切都不信任。"""
    return os.open(os.path.realpath(path), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)


def _open_dir_at(dfd, name, create=False, mode=0o755):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        return os.open(name, flags, dir_fd=dfd)
    except FileNotFoundError:
        if not create:
            raise
        os.mkdir(name, mode, dir_fd=dfd)
        return os.open(name, flags, dir_fd=dfd)
    except OSError as e:
        if e.errno in (errno.ELOOP, errno.ENOTDIR):
            raise UnsafePath("%r is not a directory or is a symlink" % name)
        raise


def walk_dir(root_fd, parts, create=False, mode=0o755):
    """从 root_fd 沿 parts 逐级打开目录（不跟随软链接）。返回新 fd，调用方关闭。"""
    fd = os.dup(root_fd)
    try:
        for p in parts:
            nfd = _open_dir_at(fd, p, create=create, mode=mode)
            os.close(fd)
            fd = nfd
        return fd
    except BaseException:
        os.close(fd)
        raise


def utf8_ok(name):
    """文件名是不是合法 UTF-8（os 接口把非法字节记成代理字符，写不进 unit.json / HTTP 响应）。"""
    try:
        name.encode()
    except UnicodeEncodeError:
        return False
    return True


def printable(name):
    """含非法字节的文件名 → 可写进 JSON 的形式（非法字节显示成 \\xNN）。"""
    return name.encode("utf-8", "surrogateescape").decode("utf-8", "backslashreplace")


def remove_tree(name, dir_fd=None, ignore_errors=False):
    """删掉内容不可信的目录树。用 `rm -rf`：任意深度都能删（shutil.rmtree 逐层递归，超深目录抛 RecursionError），不跟随软链接。
    dir_fd 给定时 name 是它下面的单个条目名（经 /proc/self/fd 定位，父目录不按路径字符串解析）。"""
    target = name if dir_fd is None else "/proc/self/fd/%d/%s" % (dir_fd, name)
    r = subprocess.run(["rm", "-rf", "--", target], capture_output=True, pass_fds=() if dir_fd is None else (dir_fd,))
    if r.returncode and not ignore_errors:
        raise OSError("failed to delete the directory tree: %s" % printable(name))


#: 发布给会话用户的产物用的创建模式。工作区卷根有 default ACL（租户与 broker 组 rwx），新条目的实际权限 = ACL ∧ 创建模式，
#: 组位就是 ACL mask：给 0755 / 0644 会把会话用户压成只读，同一运行重试时写不了。没有 default ACL 时仍由进程 umask 收窄。
SHARED_DIR, SHARED_FILE = 0o775, 0o664


class Budget:
    def __init__(self, max_bytes, max_files=20000):
        self.left = max_bytes
        self.files_left = max_files

    def take_file(self, label):
        self.files_left -= 1
        if self.files_left < 0:
            raise UnsafePath("too many files (%s)" % label)

    def take_bytes(self, n, label):
        self.left -= n
        if self.left < 0:
            raise UnsafePath("total size exceeds the limit (%s)" % label)


def _copy_fd_to_file(src_fd, dst_fd, name, budget, label, cap=None, mode=0o644):
    out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode, dir_fd=dst_fd)
    n = 0
    try:
        while True:
            b = os.read(src_fd, 1 << 20)
            if not b:
                break
            n += len(b)
            if cap is not None and n > cap:
                raise UnsafePath("%s exceeds the per-file limit of %d bytes" % (label, cap))
            budget.take_bytes(len(b), label)
            view = memoryview(b)
            while view:
                view = view[os.write(out, view):]
    except BaseException:
        try:
            os.unlink(name, dir_fd=dst_fd)
        except OSError:
            pass
        raise
    finally:
        os.close(out)


def _open_regular_at(dfd, name):
    """O_NOFOLLOW | O_NONBLOCK 打开后 fstat 判型：软链接 / FIFO / 设备 / 硬链接多于 1 都拒绝。"""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dfd)
    except OSError as e:
        if e.errno == errno.ELOOP:
            raise UnsafePath("%r is a symlink; refusing to read" % name)
        if e.errno in (errno.ENXIO, errno.EACCES, errno.EPERM):
            raise UnsafePath("%r is unreadable or a special file" % name)
        raise
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        raise UnsafePath("%r is not a regular file (FIFO / device / socket)" % name)
    if st.st_nlink > 1:
        os.close(fd)
        raise UnsafePath("%r has multiple hard links; refusing to read" % name)
    return fd


def _copy_tree_in(src_dfd, dst_dfd, budget, label, depth=0):
    if depth > MAX_DEPTH:
        raise UnsafePath("directory nested too deeply: %s" % label)
    for ent in sorted(os.listdir(src_dfd)):
        if ent in (".", ".."):
            continue
        st = os.stat(ent, dir_fd=src_dfd, follow_symlinks=False)
        sub = label + "/" + ent
        if stat.S_ISDIR(st.st_mode):
            budget.take_file(sub)
            os.mkdir(ent, 0o755, dir_fd=dst_dfd)
            s2 = _open_dir_at(src_dfd, ent)
            d2 = os.open(ent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dst_dfd)
            try:
                _copy_tree_in(s2, d2, budget, sub, depth + 1)
            finally:
                os.close(s2)
                os.close(d2)
        else:
            budget.take_file(sub)
            sfd = _open_regular_at(src_dfd, ent)
            try:
                _copy_fd_to_file(sfd, dst_dfd, ent, budget, sub)
            finally:
                os.close(sfd)


def copy_in(root_fd, rels, dst_dir, budget, max_file_bytes=None):
    """把工作区里的 rels（文件或目录）拷到宿主私有暂存目录 dst_dir（保持相对布局）。任何软链接 / 特殊文件 / `..` 直接抛 UnsafePath。
    max_file_bytes：rels 里普通文件的单文件上限（开文件后先看 fstat 大小，再在读的过程中按实际字节数卡，文件边读边长也越不过去）；
    超限抛 UnsafePath，已写出的半截文件删掉。"""
    dst_root = os.open(dst_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for rel in rels:
            parts = validate_rel(rel)
            pfd = walk_dir(root_fd, parts[:-1])
            try:
                try:
                    st = os.stat(parts[-1], dir_fd=pfd, follow_symlinks=False)
                except FileNotFoundError:
                    raise UnsafePath("input does not exist: %s" % rel)
                if stat.S_ISLNK(st.st_mode):
                    raise UnsafePath("input %s is a symlink; rejected" % rel)
                ddfd = walk_dir(dst_root, parts[:-1], create=True)
                try:
                    budget.take_file(rel)
                    if stat.S_ISDIR(st.st_mode):
                        try:
                            os.mkdir(parts[-1], 0o755, dir_fd=ddfd)
                        except FileExistsError:
                            pass
                        s2 = _open_dir_at(pfd, parts[-1])
                        d2 = os.open(parts[-1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=ddfd)
                        try:
                            _copy_tree_in(s2, d2, budget, rel)
                        finally:
                            os.close(s2)
                            os.close(d2)
                    else:
                        sfd = _open_regular_at(pfd, parts[-1])
                        try:
                            if max_file_bytes is not None and os.fstat(sfd).st_size > max_file_bytes:
                                raise UnsafePath("%s exceeds the per-file limit of %d bytes" % (rel, max_file_bytes))
                            _copy_fd_to_file(sfd, ddfd, parts[-1], budget, rel, cap=max_file_bytes)
                        finally:
                            os.close(sfd)
                finally:
                    os.close(ddfd)
            except (FileNotFoundError, NotADirectoryError):
                # 会话沙箱可写工作区：listdir / stat 之后条目可能已被改名或删除
                raise UnsafePath("input was renamed or deleted during the copy: %s" % rel)
            finally:
                os.close(pfd)
    finally:
        os.close(dst_root)


def prepare_run_dir(root_fd, parts, overwrite=True):
    """在工作区下建 parts（如 ["runs", run_id]）：逐级 openat 不跟随软链接。已存在的最后一级先整体删除（经 dir_fd 的 rmtree，不跟随链接）。返回目录 fd。"""
    pfd = walk_dir(root_fd, parts[:-1], create=True)
    try:
        try:
            st = os.stat(parts[-1], dir_fd=pfd, follow_symlinks=False)
        except FileNotFoundError:
            st = None
        if st is not None:
            if not overwrite:
                raise UnsafePath("%s already exists" % "/".join(parts))
            if stat.S_ISDIR(st.st_mode):
                remove_tree(parts[-1], dir_fd=pfd)
            else:
                os.unlink(parts[-1], dir_fd=pfd)
        os.mkdir(parts[-1], SHARED_DIR, dir_fd=pfd)
        return os.open(parts[-1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=pfd)
    finally:
        os.close(pfd)


def copy_out(src_dir, dst_dfd, budget, reserved=(), reject=None, dir_mode=0o755, file_mode=0o644):
    """把沙箱产物目录 src_dir（内容完全不可信）拷到工作区目录 fd。只拷普通文件和目录；软链接、硬链接多于 1、设备、FIFO 一律丢弃并记录。
    顶层同名 reserved 的条目（平台自己写的 unit.json 等）也丢弃。
    reject：`f(已打开的源文件 fd) -> 丢弃原因 | None`，在拷贝前对同一个 fd 调用（内容闸）；它读过的偏移会复位。返回 (产物相对路径列表, 被丢弃条目列表)。"""
    kept, dropped = [], []
    src_root = os.open(src_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)

    def rec(sfd, dfd, prefix, depth):
        if depth > MAX_DEPTH:
            dropped.append(prefix + " (nested too deeply)")
            return
        for ent in sorted(os.listdir(sfd)):
            rel = prefix + ent
            if not utf8_ok(ent):
                dropped.append("%s (file name is not valid UTF-8)" % printable(rel))
                continue
            if depth == 0 and ent in reserved:
                dropped.append("%s (platform-reserved name)" % rel)
                continue
            try:
                st = os.stat(ent, dir_fd=sfd, follow_symlinks=False)
            except OSError:
                dropped.append(rel + " (stat failed)")
                continue
            if stat.S_ISDIR(st.st_mode):
                s2 = _open_dir_at(sfd, ent)
                try:
                    os.mkdir(ent, dir_mode, dir_fd=dfd)
                    d2 = os.open(ent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd)
                    try:
                        rec(s2, d2, rel + "/", depth + 1)
                    finally:
                        os.close(d2)
                finally:
                    os.close(s2)
            elif stat.S_ISREG(st.st_mode):
                try:
                    f = _open_regular_at(sfd, ent)
                except UnsafePath as e:
                    dropped.append("%s (%s)" % (rel, e))
                    continue
                try:
                    why = reject(f) if reject else None
                    if why:
                        dropped.append("%s (%s)" % (rel, why))
                        continue
                    os.lseek(f, 0, os.SEEK_SET)
                    budget.take_file(rel)
                    _copy_fd_to_file(f, dfd, ent, budget, rel, mode=file_mode)
                    kept.append(rel)
                except UnsafePath as e:
                    try:
                        os.unlink(ent, dir_fd=dfd)
                    except OSError:
                        pass
                    dropped.append("%s (%s)" % (rel, e))
                finally:
                    os.close(f)
            else:
                dropped.append("%s (%s)" % (rel, "symlink" if stat.S_ISLNK(st.st_mode) else "special file"))

    try:
        rec(src_root, dst_dfd, "", 0)
    finally:
        os.close(src_root)
    return kept, dropped


#: tree_size_ex 最多下钻的层数。再深的目录不数，按“数不清”记，调用方按超配额处理（它只限单次采样的耗时，不占 fd）。
SCAN_MAX_DEPTH = 4096
#: 竞争中条目消失或被换了类型：本次采样不数它（容器停后的终检看到的是静止的树）。
_RACE_ERRNOS = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP)


def tree_size_ex(path):
    """(目录占用字节数, 数不清的条目数)。不跟随软链接。

    逐级按 dir_fd 打开，从不拼绝对路径，所以超过 PATH_MAX 的目录照样数得到。任何深度只占 2 个 fd（回上一级走 `..` 并核对
    dev / inode，）。读不进、stat 不了、超过 SCAN_MAX_DEPTH、遍历中目录被挪走或别的任何错误都计入第二个返回值：
    这时第一个值只是下界，调用方必须按超限处理。
    """
    total, blind = 0, 0
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC

    def miss(ex):
        nonlocal blind
        blind += ex.errno not in _RACE_ERRNOS

    def ident(fd):
        st = os.fstat(fd)
        return st.st_dev, st.st_ino

    def scan(fd):
        nonlocal total
        subs = []
        try:
            with os.scandir(fd) as it:
                for e in it:
                    try:
                        st = e.stat(follow_symlinks=False)
                    except OSError as ex:
                        miss(ex)
                        continue
                    if stat.S_ISDIR(st.st_mode):
                        subs.append(e.name)
                    else:
                        total += st.st_blocks * 512
        except OSError as ex:
            miss(ex)
        return subs

    try:
        cur = os.open(path, flags)
    except OSError as ex:
        miss(ex)
        return total, blind
    stack = [(None, scan(cur))]  # [(上一级目录的 (dev, ino), 本级尚未下钻的子目录名)]
    try:
        while True:
            subs = stack[-1][1]
            if subs and len(stack) >= SCAN_MAX_DEPTH:
                blind += 1
                subs.clear()
            elif subs:
                try:
                    child = os.open(subs.pop(), flags, dir_fd=cur)
                except OSError as ex:
                    miss(ex)
                    continue
                below = scan(child)
                if below:  # 只有还要往下走才换当前目录：这时 child 一定有 x 权限（子条目 stat 得到），回得来
                    stack.append((ident(cur), below))
                    cur, child = child, cur
                os.close(child)
            else:
                parent = stack.pop()[0]
                if not stack:
                    break
                try:
                    up = os.open("..", flags, dir_fd=cur)
                except OSError:
                    blind += 1
                    break
                os.close(cur)
                cur = up
                if ident(cur) != parent:
                    blind += 1
                    break
    finally:
        os.close(cur)
    return total, blind


def tree_size(path):
    return tree_size_ex(path)[0]
