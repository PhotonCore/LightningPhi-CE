"""平台侧读不可信目录树（用户工作区、复制来源的平台根）的只读原语：逐级 openat（O_NOFOLLOW），不按路径字符串跟随符号链接，
不受检查后被换成链接的竞态影响；只收普通文件（open 后 fstat 判型，FIFO 不阻塞，多个硬链接拒绝）。

底层（路径校验、逐级开目录、开普通文件）与沙箱 U 共用 `sandbox/safefs.py`，本模块只在其上加 stat / 读 / 遍历 / 拷出，
不再自己实现一份（docs/mlir/05-antipatterns.md A1）。链接、设备、FIFO 一律不读（walk 报告为 skipped）。
"""
import os
import sys

sys.path.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), "sandbox"))
import safefs as _sb  # noqa: E402

UnsafePath = _sb.UnsafePath
split_rel = _sb.validate_rel
_open_dir_at = _sb._open_dir_at
_open_regular_at = _sb._open_regular_at


def _walk_to_parent(root, rel):
    """打开 rel 的父目录：返回 (父目录 fd, 末级名)。root 本身由调用方负责可信，其下每一级都不跟随链接。"""
    parts = split_rel(rel)
    root_fd = _sb.open_root(root)
    try:
        return _sb.walk_dir(root_fd, parts[:-1]), parts[-1]
    finally:
        os.close(root_fd)


def stat_beneath(root, rel):
    """lstat 语义的逐级检查：返回 os.stat_result；任一级是符号链接即 UnsafePath；不存在抛 FileNotFoundError。"""
    pfd, name = _walk_to_parent(root, rel)
    try:
        return os.stat(name, dir_fd=pfd, follow_symlinks=False)
    finally:
        os.close(pfd)


def _read_all(fd, rel, max_bytes):
    st = os.fstat(fd)
    if max_bytes is not None and st.st_size > max_bytes:
        raise UnsafePath("%r size %d exceeds the limit %d" % (rel, st.st_size, max_bytes))
    chunks, n = [], 0
    while True:
        b = os.read(fd, 1 << 20)
        if not b:
            return b"".join(chunks)
        n += len(b)
        if max_bytes is not None and n > max_bytes:
            raise UnsafePath("%r size exceeds the limit %d" % (rel, max_bytes))
        chunks.append(b)


def read_beneath(root, rel, max_bytes=None):
    """读 root 下的普通文件内容；max_bytes 非 None 时超过即 UnsafePath（读到超限立即停，文件在 stat 之后变大也挡得住）。"""
    pfd, name = _walk_to_parent(root, rel)
    try:
        fd = _open_regular_at(pfd, name)
    finally:
        os.close(pfd)
    try:
        return _read_all(fd, rel, max_bytes)
    finally:
        os.close(fd)


def walk_beneath(root, rel=""):
    """递归列出 root（或其下 rel 目录）里的全部普通文件，不跟随任何链接。

    返回 (files, skipped)：files = [(相对 root 的路径, 大小)]，按路径排序；skipped = [(路径, 原因)]（符号链接 / 设备 / FIFO / socket）。"""
    files, skipped = [], []

    def rec(fd, prefix, depth):
        if depth > _sb.MAX_DEPTH:
            skipped.append((prefix.rstrip("/"), "nested too deeply"))
            return
        with os.scandir(fd) as it:
            entries = sorted(it, key=lambda e: e.name)
        for e in entries:
            path = prefix + e.name
            if e.is_symlink():
                skipped.append((path, "symlink"))
            elif e.is_dir(follow_symlinks=False):
                try:
                    sub = _open_dir_at(fd, e.name)
                except UnsafePath:
                    skipped.append((path, "symlink"))
                    continue
                try:
                    rec(sub, path + "/", depth + 1)
                finally:
                    os.close(sub)
            elif e.is_file(follow_symlinks=False):
                st = e.stat(follow_symlinks=False)
                if st.st_nlink > 1:
                    skipped.append((path, "multiple hard links"))
                else:
                    files.append((path, st.st_size))
            else:
                skipped.append((path, "not a regular file"))

    root_fd = _sb.open_root(root)
    try:
        start = _sb.walk_dir(root_fd, split_rel(rel)) if rel else os.dup(root_fd)
    finally:
        os.close(root_fd)
    try:
        rec(start, rel + "/" if rel else "", 0)
    finally:
        os.close(start)
    return files, skipped


def copy_file_beneath(root, rel, dst, max_bytes=None):
    """把 root 下的普通文件 rel 拷到本地路径 dst（dst 不得已存在；父目录自动建）。保留可执行位与 mtime。返回字节数。"""
    pfd, name = _walk_to_parent(root, rel)
    try:
        fd = _open_regular_at(pfd, name)
    finally:
        os.close(pfd)
    try:
        st = os.fstat(fd)
        if max_bytes is not None and st.st_size > max_bytes:
            raise UnsafePath("%r size %d exceeds the limit %d" % (rel, st.st_size, max_bytes))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        mode = 0o755 if st.st_mode & 0o111 else 0o644
        out = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, mode)
        n = 0
        with os.fdopen(out, "wb") as o:
            while True:
                b = os.read(fd, 1 << 20)
                if not b:
                    break
                n += len(b)
                if max_bytes is not None and n > max_bytes:
                    raise UnsafePath("%r size exceeds the limit %d" % (rel, max_bytes))
                o.write(b)
        os.utime(dst, ns=(st.st_atime_ns, st.st_mtime_ns))
        return n
    finally:
        os.close(fd)
