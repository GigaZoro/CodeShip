// @effect-diagnostics nodeBuiltinImport:off -- Setup runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeUtil from "node:util";
import { checkError, type CheckFix } from "./check-error.ts";

const runFile = NodeUtil.promisify(NodeChildProcess.execFile);
const inspectorTimeoutMs = 180_000;
const inspectorPath = "/usr/bin/python3";
const timedOut = "POSIX metadata inspection timed out";

// Keep the system inspector in the bundled CLI as well as in a source checkout. Use one
// descriptor-based walk per scan. A missing native facility only withholds release evidence.
const inspect = String.raw`
import array, contextlib, ctypes, errno, fcntl, hashlib, itertools, json, os, signal, stat, struct, sys
spec = json.loads(sys.argv[1])
digest = hashlib.sha256()
count = 0
current_path = b"."
current_file = None
on_saved_copy = False
tracked_mask = tracked_owner = None
class MetadataHold(Exception):
    # fix: the CheckFix a refusal of this file offers when stopping its writers is not enough.
    def __init__(self, reason, link=None, **fix):
        super().__init__(reason)
        self.link = link
        self.fix = fix
def require(ok, reason="metadata could not be verified", **fix):
    if not ok:
        raise MetadataHold(reason, **fix)
@contextlib.contextmanager
def saved_copy():
    # Stays set when a step fails, so the report blames the copy instead of the checkout's file.
    global on_saved_copy
    on_saved_copy = True
    yield
    on_saved_copy = False
def exact(path):
    # A remedy names a path only in full.
    display = json.dumps(os.fsdecode(path), ensure_ascii=True)
    return display if len(display) <= 360 else None
def shown(path):
    # Paths may have newlines, undecodable bytes, or many components.
    raw = path if len(path) <= 720 else path[:360] + b"..." + path[-360:]
    display = json.dumps(os.fsdecode(raw), ensure_ascii=True)
    return display if len(display) <= 360 else display[:140] + "..." + display[-217:]
def report_hold(kind, error, trace):
    fix = {}
    if isinstance(error, MetadataHold):
        reason = str(error)
        fix = error.fix
    elif isinstance(error, OSError) and error.errno:
        code = errno.errorcode.get(error.errno, "OS error")
        reason = code + ": " + os.strerror(error.errno)
        fix = {"code": code}
    else:
        reason = "inspector could not read the Git index or filesystem metadata"
        fix = {"tool": "${inspectorPath}"}
    # Never print native command arguments, attribute values, or a traceback into the
    # user's cleanup report.
    if spec.get("files"):
        # The caller has the exact paths, so its place in that list names the file.
        report = {"file": current_file, "onSavedCopy": on_saved_copy, "reason": reason, "fix": fix}
        print(json.dumps(report), file=sys.stderr)
        return
    report = {"path": shown(current_path), "reason": reason}
    if isinstance(error, MetadataHold) and error.link:
        other, folder = (exact(name) for name in error.link)
        if other and folder:
            report.update(other=other, folder=folder)
    if reason == "nonstandard permissions" and tracked_mask is not None:
        report["umask"] = tracked_mask
    if reason == "unexpected owner or group" and tracked_owner is not None:
        report["owner"] = tracked_owner
    print(json.dumps(report), file=sys.stderr)
if spec.get("tracked") or spec.get("modeFiles") or spec.get("files"):
    sys.excepthook = report_hold
    def timed_out(signum, frame):
        # Several stops can arrive, and a second error would interrupt the removal of a partial copy.
        for stop in (signal.SIGALRM, signal.SIGTERM, signal.SIGINT):
            signal.signal(stop, lambda signum, frame: None)
        raise MetadataHold("${timedOut}")
    # Return the current relative path before the parent's hard deadline kills the inspector.
    signal.signal(signal.SIGALRM, timed_out)
    if spec.get("copyTo"):
        # Raising also removes a partial copy. Ctrl-C in a terminal reaches this process as well.
        signal.signal(signal.SIGTERM, timed_out)
        signal.signal(signal.SIGINT, timed_out)
    signal.alarm(int(sys.argv[2]))
def record(value):
    digest.update(struct.pack(">I", len(value)))
    digest.update(value)

if sys.platform == "darwin":
    libc = ctypes.CDLL(None, use_errno=True)
    libc.acl_get_fd_np.restype = ctypes.c_void_p
    libc.acl_free.argtypes = [ctypes.c_void_p]
    libc.flistxattr.restype = libc.fgetxattr.restype = ctypes.c_ssize_t
    names = ctypes.create_string_buffer(256)
    value = ctypes.create_string_buffer(256)
    attr = b"com.apple.provenance"
    def metadata(fd, st):
        require(st.st_flags == 0, "file flags", clearing="file flags")
        acl = libc.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED
        if acl:
            libc.acl_free(acl)
            raise MetadataHold("extended ACL", clearing="access control list")
        require(ctypes.get_errno() == errno.ENOENT, "could not inspect the ACL", clearing="access control list")
        # Include normally hidden compression attributes. Every other attribute, including
        # a resource fork, holds the tree without loading its payload.
        size = libc.flistxattr(fd, names, len(names), 0x20)
        if size == 0:
            return b""
        require(size >= 0, "extended attributes could not be listed", clearing="extended attributes")
        require(b"com.apple.ResourceFork" not in names.raw[:size].split(b"\0"), "resource fork", clearing="resource fork")
        require(size == len(attr) + 1 and names.raw[:size] == attr + b"\0", "extended attributes", clearing="extended attributes")
        size = libc.fgetxattr(fd, attr, value, len(value), 0, 0x20)
        require(0 < size <= len(value), "provenance could not be read", code="EIO")
        return value.raw[:size]
elif sys.platform == "linux":
    flags = array.array("l", [0])
    getflags = 0x80006601 | (flags.itemsize << 16)  # FS_IOC_GETFLAGS
    def metadata(fd, st):
        # Includes POSIX access/default ACLs and named user/security attributes.
        require(not os.listxattr(fd), "extended attributes or ACL", clearing="access control list and extended attributes")
        flags[0] = 0
        fcntl.ioctl(fd, getflags, flags, True)
        # Extent format and a directory's kernel-managed hash index can change with layout.
        layout = 0x80000 | (0x1000 if stat.S_ISDIR(st.st_mode) else 0)
        require(flags[0] & ~layout == 0, "file flags", clearing="file flags")
        return b""
else:
    raise MetadataHold("unsupported filesystem metadata inspector", code="ENOTSUP")

@contextlib.contextmanager
def opened(name, parent, directory):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK |
                 (os.O_DIRECTORY if directory else 0), dir_fd=parent)
    try:
        st = os.fstat(fd)
        require(stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode), "unexpected file type")
        if parent is not None and not spec.get("tracked"):
            require(st.st_dev == root_st.st_dev, "on another filesystem", code="EXDEV")
        yield fd, st
        after = os.stat(name, dir_fd=parent, follow_symlinks=False)
        require(os.path.samestat(st, after), "entry replaced during inspection")
        if spec.get("tracked"):
            require(st.st_ctime_ns == after.st_ctime_ns, "entry changed during inspection")
    finally:
        os.close(fd)

def stable_metadata(fd, st):
    value = metadata(fd, st)
    after = os.fstat(fd)
    if st.st_ctime_ns != after.st_ctime_ns:
        # A pnpm alias may have changed while reading. Require a stable identical reread.
        require(metadata(fd, after) == value and os.fstat(fd).st_ctime_ns == after.st_ctime_ns,
                "metadata changed during inspection")
    return value

def tracked_entries():
    global current_path
    # The server already bounded and validated Git's output. Keep path bytes and delimiters
    # intact, including tabs and newlines, without putting a whole index in argv.
    limit = 64 * 1024 * 1024
    data = sys.stdin.buffer.read(limit + 1)
    require(len(data) <= limit, "Git index exceeds inspection limit")
    offset = 0
    allow_flagged = bool(spec.get("allowFlagged"))
    while offset < len(data):
        end = data.index(b"\0", offset)
        header, name = data[offset:end].split(b"\t", 1)
        before, current_path = current_path, name
        require(b"\xef\xbf\xbd" not in name, "undecodable Git path")
        tag, mode, oid, stage = header.split(b" ")
        require(
            (tag in (b"H", b"h", b"S") if allow_flagged else tag == b"H")
            and stage == b"0"
            and mode in (b"100644", b"100755", b"120000", b"160000")
        )
        require(len(oid) in (40, 64) and all(c in b"0123456789abcdef" for c in oid))
        parts = name.split(b"/")
        require(len(parts) <= 128 and all(p and p not in (b".", b"..") and p.lower() != b".git" for p in parts))
        current_path = before
        yield parts, mode, tag, oid
        offset = end + 1

def verify_blob(fd, st, oid):
    h = hashlib.new("sha1" if len(oid) == 40 else "sha256")
    h.update(b"blob %d\0" % st.st_size)
    remaining = st.st_size
    while remaining:
        data = os.read(fd, min(remaining, 128 * 1024))
        require(data, "incomplete tracked file")
        h.update(data)
        remaining -= len(data)
    require(h.hexdigest().encode("ascii") == oid, "tracked bytes differ from Git blob")
    require(st.st_ctime_ns == os.fstat(fd).st_ctime_ns, "tracked file changed")
    os.lseek(fd, 0, os.SEEK_SET)

directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK
@contextlib.contextmanager
def inside(fd, parts):
    # Opens each folder without following a symlink and keeps only the innermost one open.
    owned = None
    try:
        for part in parts:
            fd = os.open(part, directory_flags, dir_fd=fd)
            if owned is not None:
                os.close(owned)
            owned = fd
        yield fd
    finally:
        if owned is not None:
            os.close(owned)
def under(fd, parts):
    # The entry, and the folder holding it, which no symlink led to.
    try:
        with inside(fd, parts[:-1]) as folder:
            return os.fstat(folder), os.stat(parts[-1], dir_fd=folder, follow_symlinks=False)
    except OSError:
        return None
# A folder that cannot be listed adds no name, so a link it would explain still holds.
def folders(fd, parts):
    try:
        with inside(fd, parts) as folder, os.scandir(folder) as entries:
            return [os.fsencode(entry.name) for entry in entries if entry.is_dir(follow_symlinks=False)]
    except OSError:
        return []
def counted(found, st, seen):
    # Every name tried ends in the tracked file's own name, so it is another link only in
    # another folder. A folder reached twice, as through a rename during the search, counts once.
    if not found or not os.path.samestat(found[1], st) or (found[0].st_dev, found[0].st_ino) in seen:
        return False
    seen.add((found[0].st_dev, found[0].st_ino))
    return True

pnpm_packages = backups = None
def pnpm_linked(root):
    # A pnpm file: dependency hard-links a tracked package folder into the checkout's own
    # virtual store. Only those package folders are searched, so a check repeated every
    # minute stays cheap.
    global pnpm_packages
    if pnpm_packages is None:
        pnpm_packages = []
        store = (b"node_modules", b".pnpm")
        for name in folders(root, store):
            if b"@file+" not in name:
                continue
            modules = store + (name, b"node_modules")
            for package in folders(root, modules):
                if package.startswith(b"@"):
                    pnpm_packages += [modules + (package, scoped) for scoped in folders(root, modules + (package,))]
                else:
                    pnpm_packages.append(modules + (package,))
    return pnpm_packages
def saved_copies(aliases, st, wanted, seen):
    # A release backup mirrors the checkout's paths in its own saved-* folder, and a requeued
    # release keeps the backup of the request it replaced. Backups that held a copy are tried
    # first for the next file, so the checkout's own are found without trying every other one.
    global backups
    if backups is None:
        backups = (None, [])
        if spec.get("backups"):
            try:
                fd = os.open(spec["backups"], directory_flags)
            except OSError:
                pass
            else:
                backups = (fd, [name for name in folders(fd, ()) if name.startswith(b"saved-")])
    fd, names = backups
    found = 0
    hits = []
    for name in names:
        for alias in aliases:
            if counted(under(fd, (name,) + alias), st, seen):
                found += 1
                if name not in hits:
                    hits.append(name)
        if found >= wanted:
            break
    names[:] = hits + [name for name in names if name not in hits]
    return found
def verify_links(root, parent, st):
    # Setup recreates the checkout's pnpm aliases, and release backups keep their copies.
    # Any other name, or one reached through a symlink, holds the tracked file.
    parts = current_path.split(b"/")
    folder_st = os.fstat(parent)
    seen = {(folder_st.st_dev, folder_st.st_ino)}
    aliases = []
    folder = None
    for package in pnpm_linked(root):
        for depth in range(1, len(parts)):
            alias = package + tuple(parts[depth:])
            if counted(under(root, alias), st, seen):
                aliases.append(alias)
                folder = folder or b"/".join(parts[:depth])
    others = st.st_nlink - 1 - len(aliases)
    if aliases and others > 0:
        others -= saved_copies(aliases, st, others, seen)
    if not aliases or others != 0:
        raise MetadataHold("unverified hard links", (b"/".join(aliases[0]), folder) if aliases else None)

saved_modes = []
def inspect_tracked(root, root_st):
    global current_path, tracked_mask, tracked_owner
    mask = os.umask(0)
    os.umask(mask)
    mask = tracked_mask = spec.get("serverUmask", mask)
    current_path = b".git"
    git_st = os.stat(".git", dir_fd=root, follow_symlinks=False)
    if stat.S_ISLNK(git_st.st_mode):
        if sys.platform == "darwin":
            fd = os.open(".git", 0x200000 | os.O_NONBLOCK, dir_fd=root)
            try:
                st = os.fstat(fd)
                require(os.path.samestat(git_st, st))
                provenance = stable_metadata(fd, st)
            finally:
                os.close(fd)
        else:
            provenance = b""
    else:
        with opened(".git", root, stat.S_ISDIR(git_st.st_mode)) as (marker, st):
            # OS-assigned provenance must agree with Git's own checkout marker. A foreign stamp
            # cannot be recreated by checking out the blob.
            provenance = stable_metadata(marker, st)
    current_path = b"."
    group = os.stat("..", dir_fd=root).st_gid if sys.platform == "darwin" else os.getegid()
    tracked_owner = "%d:%d" % (os.geteuid(), group)
    def plain(st, mode, value, parent=None):
        require(st.st_uid == os.geteuid() and st.st_gid == group, "unexpected owner or group")
        require(stat.S_IMODE(st.st_mode) == mode, "nonstandard permissions")
        if not stat.S_ISDIR(st.st_mode) and st.st_nlink != 1:
            verify_links(root, parent, st)
        require(not value or value == provenance, "foreign provenance")
    def walk(parent, entries, depth):
        global current_path
        for name, related in itertools.groupby(entries, lambda entry: entry[0][depth]):
            first = next(related)
            parts, mode, tag, oid = first
            current_path = b"/".join(parts[:depth + 1])
            if len(parts) > depth + 1:
                group = [first, *related]
                if all(entry[2] == b"S" for entry in group):
                    try:
                        os.stat(name, dir_fd=parent, follow_symlinks=False)
                    except (FileNotFoundError, NotADirectoryError):
                        continue
                with opened(name, parent, True) as (directory, st):
                    plain(st, 0o777 & ~mask, stable_metadata(directory, st))
                    walk(directory, group, depth + 1)
                    current_path = b"/".join(parts[:depth + 1])
                continue
            require(next(related, None) is None)
            if mode == b"120000":
                try:
                    before = os.stat(name, dir_fd=parent, follow_symlinks=False)
                except (FileNotFoundError, NotADirectoryError):
                    if tag == b"S":
                        continue
                    raise
                if spec.get("symlinks") is False and stat.S_ISREG(before.st_mode):
                    with opened(name, parent, False) as (fd, st):
                        plain(st, 0o666 & ~mask, stable_metadata(fd, st), parent)
                else:
                    require(stat.S_ISLNK(before.st_mode))
                    if sys.platform == "darwin":
                        # Darwin's O_SYMLINK opens the link itself, including a dangling link.
                        fd = os.open(name, 0x200000 | os.O_NONBLOCK, dir_fd=parent)
                        try:
                            st = os.fstat(fd)
                            require(os.path.samestat(before, st))
                            plain(st, 0o777 & ~mask, stable_metadata(fd, st), parent)
                        finally:
                            os.close(fd)
                    else:
                        # Linux cannot list xattrs via an O_PATH symlink descriptor. Anchor
                        # llistxattr at the pinned parent and verify the link's change time.
                        require(not os.listxattr(b"/proc/self/fd/%d/" % parent + name, follow_symlinks=False),
                                "extended attributes or ACL")
                        plain(before, 0o777, b"", parent)
                    after = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    require(os.path.samestat(before, after) and before.st_ctime_ns == after.st_ctime_ns)
            else:
                if tag == b"S":
                    try:
                        os.stat(name, dir_fd=parent, follow_symlinks=False)
                    except (FileNotFoundError, NotADirectoryError):
                        continue
                directory = mode == b"160000"
                if not directory:
                    before = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    if stat.S_ISREG(before.st_mode):
                        require(before.st_mode & 0o400, "nonstandard permissions")
                with opened(name, parent, directory) as (fd, st):
                    perms = 0o666 if mode == b"100644" else 0o777
                    expected = perms & ~mask
                    actual = stat.S_IMODE(st.st_mode)
                    capture = spec.get("captureModes")
                    if capture and not directory and (actual != expected or capture == "all"):
                        # Read is needed to verify the blob and execute is tracked by Git;
                        # a missing write bit can be restored after copying the verified blob.
                        require(actual & ~expected == 0 and (actual ^ expected) & 0o500 == 0,
                                "nonstandard permissions")
                        plain(st, actual, stable_metadata(fd, st), parent)
                        require(st.st_dev == root_st.st_dev and st.st_ino)
                        verify_blob(fd, st, oid)
                        saved_modes.append(dict(path=current_path.decode("utf8"), blob=oid.decode("ascii"),
                            mode=actual, uid=st.st_uid, gid=st.st_gid, source="%d/%d" % (st.st_ino, st.st_ctime_ns)))
                    else:
                        plain(st, expected, stable_metadata(fd, st), parent)
    plain(root_st, 0o777 & ~mask, stable_metadata(root, root_st))
    walk(root, tracked_entries(), 0)
    current_path = b"."

def record_identity(fields):
    legacy = spec.get("legacyDevice")
    if legacy is not None:
        fields = (int(legacy),) + fields
    record(str(fields).encode("ascii"))

def scan(fd, st, path, is_dir, skipped, depth):
    global count
    require(depth <= 128)
    record(path)
    record_identity((st.st_ino,))
    record(stable_metadata(fd, st))
    if is_dir:
        names = []
        with os.scandir(fd) as entries:
            for entry in entries:
                count += 1
                require(count <= 2_000_000)
                if entry.name not in skipped:
                    names.append(os.fsencode(entry.name))
        for child in sorted(names):
            mode = os.stat(child, dir_fd=fd, follow_symlinks=False).st_mode
            # Symlink metadata changes are already bound by the main proof's lstat ctime.
            if stat.S_ISLNK(mode):
                continue
            directory = stat.S_ISDIR(mode)
            require(directory or stat.S_ISREG(mode))
            with opened(child, fd, directory) as (child_fd, info):
                scan(child_fd, info, path + b"/" + child, directory, (), depth + 1)

def write_sparse(target, data):
    if not data.strip(b"\0"):
        os.lseek(target, len(data), os.SEEK_CUR)
        return
    # A disk that fills up first writes short. Only the next write names the error.
    while data:
        data = data[os.write(target, data):]

def copy_file(source, st, parent, name, provenance, mode=None):
    # Node's utimes loses sub-microsecond precision. Create exclusively under pinned directories
    # and set the original timestamp through the descriptor, never through a replaceable name.
    require(not (st.st_mode & 0o7000), "setuid, setgid or sticky bit", clearing="setuid, setgid and sticky bits")
    with saved_copy():
        target = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=parent)
    try:
        # The folder can pass its own group on to a copy.
        new = os.fstat(target)
        require((st.st_uid, st.st_gid) == (new.st_uid, new.st_gid), "owned by another account or group",
                owner="%d:%d" % (new.st_uid, new.st_gid), currentOwner="%d:%d" % (st.st_uid, st.st_gid))
        remaining = st.st_size
        while remaining:
            data = os.read(source, min(remaining, 128 * 1024))
            require(data, "changed while it was copied")
            remaining -= len(data)
            with saved_copy():
                write_sparse(target, data)
        with saved_copy():
            os.ftruncate(target, st.st_size)
            os.fchmod(target, stat.S_IMODE(st.st_mode) if mode is None else mode)
            os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns))
            os.fsync(target)
            copied = stable_metadata(target, os.fstat(target))
            require(os.path.samestat(os.fstat(target), os.stat(name, dir_fd=parent, follow_symlinks=False)),
                    "replaced while it was written")
        # macOS stamps the copy itself, so clearing the original's stamp cannot make them match.
        require(copied == provenance, "provenance could not be copied", code="ENOTSUP")
        require(os.fstat(source).st_ctime_ns == st.st_ctime_ns, "changed while it was copied")
    except BaseException:
        # A short write can leave an unrecorded exclusive target. Keep a replacement
        # or a possible last copy if the source changed while we were writing.
        partial = os.fstat(target)
        if (partial.st_nlink == 1 and os.fstat(source).st_ctime_ns == st.st_ctime_ns and
                os.path.samestat(partial, os.stat(name, dir_fd=parent, follow_symlinks=False))):
            os.unlink(name, dir_fd=parent)
        raise
    finally:
        os.close(target)

def restore_modes(root, destination):
    global current_path
    limit = 4 * 1024 * 1024
    data = sys.stdin.buffer.read(limit + 1)
    require(len(data) <= limit, "permission record exceeds inspection limit")
    files = json.loads(data)
    # Git staged the trial files under the CLI's mask. Only this private copy runs
    # under the server's mask, the same one used when restoring a released checkout.
    stage_mask = os.umask(0)
    mask = spec.get("serverUmask", stage_mask)
    os.umask(mask)
    with opened(destination, None, True) as (target, ts):
        require(ts.st_dev == root_st.st_dev and not os.path.samestat(ts, root_st))
        require(ts.st_uid == os.geteuid(), "unexpected checkout owner")
        require(stat.S_IMODE(ts.st_mode) in (0o700, 0o777 & ~mask), "nonstandard permissions")
        stable_metadata(target, ts)
        for item in files:
            current_path = item["path"].encode("utf8")
            parts = current_path.split(b"/")
            require(len(parts) <= 128 and all(p and p not in (b".", b"..") and p.lower() != b".git" for p in parts))
            mode = item["mode"]
            base = 0o777 if mode & 0o100 else 0o666
            expected = base & ~mask
            require(mode & ~expected == 0 and (mode ^ expected) & 0o500 == 0, "nonstandard permissions")
            require(item["uid"] == os.geteuid() and item["gid"] == ts.st_gid, "unexpected owner or group")
            with contextlib.ExitStack() as stack:
                src, dst = root, target
                for part in parts[:-1]:
                    src, _ = stack.enter_context(opened(part, src, True))
                    try:
                        os.mkdir(part, dir_fd=dst)
                    except FileExistsError:
                        pass
                    dst, ds = stack.enter_context(opened(part, dst, True))
                    require(ds.st_uid == item["uid"] and ds.st_gid == item["gid"] and ds.st_dev == ts.st_dev)
                    require(stat.S_IMODE(ds.st_mode) == 0o777 & ~mask)
                    stable_metadata(dst, ds)
                name = parts[-1]
                oid = item["blob"].encode("ascii")
                with opened(name, src, False) as (fd, st):
                    require(st.st_nlink == 1 and st.st_gid == item["gid"] and stat.S_IMODE(st.st_mode) == base & ~stage_mask)
                    verify_blob(fd, st, oid)
                    copy_file(fd, st, dst, name, stable_metadata(fd, st), mode)
                with opened(name, dst, False) as (fd, st):
                    require(st.st_nlink == 1 and st.st_uid == item["uid"] and st.st_gid == item["gid"])
                    require(stat.S_IMODE(st.st_mode) == mode, "restored permissions differ")
                    verify_blob(fd, st, oid)

def inspect_files(root, destination):
    global current_file
    limit = 64 * 1024 * 1024
    data = sys.stdin.buffer.read(limit + 1)
    require(len(data) <= limit, "the list of files exceeds the inspection limit", code="E2BIG")
    require(data.endswith(b"\0"))
    fields = data[:-1].split(b"\0")
    require(len(fields) == 2 if destination else len(fields) % 2 == 0)
    for current_file, (path, expected) in enumerate(zip(fields[::2], fields[1::2])):
        parts = path.split(b"/")
        require(len(parts) <= 128 and all(p and p not in (b".", b"..") and p.lower() != b".git" for p in parts),
                "path cannot be inspected", code="ENAMETOOLONG")
        with contextlib.ExitStack() as stack:
            def parent(fd):
                for part in parts[:-1]:
                    fd, _ = stack.enter_context(opened(part, fd, True))
                return fd
            with opened(parts[-1], parent(root), False) as (fd, st):
                if sys.platform == "linux":
                    # A read lease fails if a writer has any alias open, even before its first write.
                    try:
                        fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_RDLCK)
                    except BlockingIOError:
                        raise MetadataHold("open for writing in another program")
                    fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_UNLCK)
                provenance = stable_metadata(fd, st)
                if destination:
                    with saved_copy():
                        saved, ds = stack.enter_context(opened(destination, None, True))
                        require(ds.st_dev == root_st.st_dev, "on another filesystem", code="EXDEV")
                        require(not os.path.samestat(ds, root_st))
                        folder = parent(saved)
                    copy_file(fd, st, folder, parts[-1], provenance)
                    digest.update(provenance)
                else:
                    # A legacy receipt without a fingerprint was only issued for unstamped files.
                    require(hashlib.sha256(provenance).hexdigest().encode("ascii") == expected
                            if expected else not provenance, "file provenance changed")

with opened(".", None, True) as (root, root_st):
    if spec.get("tracked"):
        inspect_tracked(root, root_st)
    elif spec.get("modeFiles"):
        restore_modes(root, spec["destination"])
    elif spec.get("files"):
        inspect_files(root, spec.get("copyTo"))
    elif "modules" in spec:
        for name, skipped in sorted(spec["modules"].items()):
            with contextlib.ExitStack() as stack:
                fd = root
                for part in name.split("/"):
                    require(part not in ("", ".", "..", ".git"))
                    fd, st = stack.enter_context(opened(part, fd, True))
                scan(fd, st, os.fsencode(name), True, skipped, 0)
    else:
        with opened(".t3", root, True) as (directory, ds):
            with opened(spec["marker"], directory, False) as (fd, fs):
                dmeta, fmeta = stable_metadata(directory, ds), stable_metadata(fd, fs)
                # An existing marker directory must be plain, or bear the exact provenance
                # of our newly created running marker. Never adopt an unrelated stamp.
                require(not dmeta or dmeta == fmeta)
                require(ds.st_mode & 0o7000 == 0 and fs.st_nlink == 1)
                record_identity((ds.st_ino, ds.st_mode, ds.st_uid, ds.st_gid))
                record(str((fs.st_mode, fs.st_uid, fs.st_gid)).encode("ascii"))
                record(dmeta)
                record(fmeta)
print(json.dumps(saved_modes) if spec.get("captureModes") else digest.hexdigest())
`;

interface TrackedMetadataIssue {
  readonly reason: string;
  readonly path: string;
  readonly other?: string;
  readonly folder?: string;
  readonly umask?: number;
  readonly owner?: string;
}

const ownCopy = "with its own copy (cp -p it to a new name, then move the copy over it)";

/** Whether this account can give a file the group of `owner`, a `uid:gid`. Only root can use a group it is not in. */
export const canGiveGroup = (owner: string) =>
  process.geteuid?.() === 0 || process.getgroups?.().includes(Number(owner.split(":")[1])) === true;

export const octalMode = (mode: number) => mode.toString(8).padStart(4, "0");

// The release refusal and every report of it (CLI, cleanup report, doctor) print this text,
// so each reason names the step that removes it.
const trackedMetadataRemedy: Record<string, (issue: TrackedMetadataIssue) => string | undefined> = {
  // Folders are inspected before what they hold, so the folder of a refused entry has the group.
  "unexpected owner or group": ({ owner }) =>
    owner &&
    (canGiveGroup(owner)
      ? `Change its owner and group to ${owner} with chown -h.`
      : `Its owner and group must be ${owner}, and only root can give it that group. A new copy gets it from its folder: cp -R it to a new name beside it, delete the original, then rename the copy.`),
  "nonstandard permissions": ({ umask }) =>
    umask === undefined
      ? undefined
      : `Under umask ${octalMode(umask)}, Git creates tracked files as ${octalMode(0o666 & ~umask)} (${octalMode(0o777 & ~umask)} when executable) and folders as ${octalMode(0o777 & ~umask)}: set those permissions with chmod.`,
  // Breaking a link changes the other name's metadata, which a setup proof records.
  "unverified hard links": ({ other, folder }) =>
    other && folder
      ? `Its other name is ${other}: pnpm linked the package folder ${folder} into node_modules. Replace each tracked file in that folder ${ownCopy}. That changes the setup output, so release with --save-ignored.`
      : `Another name links to the same data: replace it ${ownCopy}. If find -samefile shows that name is an ignored file in the checkout, release with --save-ignored.`,
  "foreign provenance": () =>
    "If it holds no change you need, delete it and restore it with git checkout run from a CodeShip chat, so it carries the checkout's provenance.",
};

/** A tracked-metadata refusal whose message names the step that removes it. */
// @effect-diagnostics-next-line extendsNativeError:off - runs before workspace dependencies are installed without an Effect runtime.
export class TrackedMetadataRefusal extends Error {}

function trackedMetadataError(issue: TrackedMetadataIssue): Error {
  const refusal = `${issue.reason} at ${issue.path}`;
  const remedy = trackedMetadataRemedy[issue.reason]?.(issue);
  return remedy ? new TrackedMetadataRefusal(`${refusal}. ${remedy}`) : new Error(refusal);
}

const displayedPath = (value: unknown) =>
  typeof value === "string" && /^"[\x20-\x7e]{0,360}"$/.test(value);
const optional = (valid: (value: unknown) => boolean) => (value: unknown) =>
  value === undefined || valid(value);
type FieldChecks<Report> = Record<keyof Report, (value: unknown) => boolean>;
const sentence = (value: unknown) =>
  typeof value === "string" && /^[\x20-\x7e]{1,160}$/.test(value);
const issueFields: FieldChecks<TrackedMetadataIssue> = {
  reason: sentence,
  path: displayedPath,
  other: optional(displayedPath),
  folder: optional(displayedPath),
  umask: optional(
    (value) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 0o777,
  ),
  owner: optional((value) => typeof value === "string" && /^\d{1,10}:\d{1,10}$/.test(value)),
};

/** `file` is the refused file's place in the list given to the inspector. */
interface FileIssue {
  readonly reason: string;
  readonly fix: CheckFix;
  readonly file: number | null;
  readonly onSavedCopy: boolean;
}
const fixNames: readonly string[] = [
  "clearing",
  "owner",
  "currentOwner",
  "tool",
  "code",
] satisfies (keyof CheckFix)[];
const fileIssueFields: FieldChecks<FileIssue> = {
  reason: sentence,
  fix: (value) =>
    value instanceof Object &&
    Object.entries(value).every(([name, text]) => fixNames.includes(name) && sentence(text)),
  file: (value) => value === null || Number.isSafeInteger(value),
  onSavedCopy: (value) => typeof value === "boolean",
};

const reportedIssue = <Issue>(cause: unknown, fields: FieldChecks<Issue>): Issue | undefined => {
  if (!(cause instanceof Error && "stderr" in cause && typeof cause.stderr === "string"))
    return undefined;
  try {
    const issue = JSON.parse(cause.stderr) as Record<string, unknown> | null;
    const checks = Object.entries(fields) as [string, (value: unknown) => boolean][];
    return issue && checks.every(([key, valid]) => valid(issue[key]))
      ? (issue as Issue)
      : undefined;
  } catch {
    // Startup failures have no structured report. Their caller exposes only the process status.
    return undefined;
  }
};

// Node marks only a child it killed at the time limit. A copy catches that signal to remove its
// partial file, so the signal itself is not part of the error.
const killedByTimeout = (cause: unknown) =>
  cause instanceof Error && "killed" in cause && cause.killed === true;

// A timed-out inspection says nothing about the files, so callers must not read it as a mismatch.
const inspectionTimeout = () => new DOMException(timedOut, "TimeoutError");

/** The file a failed inspection blames, and whether its saved copy is the one at fault. */
export interface InspectedEntry {
  readonly entryPath?: string;
  readonly onSavedCopy?: boolean;
}

async function fileInspectionError(
  cause: unknown,
  files: readonly string[],
): Promise<Error & InspectedEntry> {
  const issue = reportedIssue(cause, fileIssueFields);
  if (!issue) return inspectorFailure(cause);
  const { reason, fix, file, onSavedCopy } = issue;
  const entryPath = file === null ? undefined : files[file];
  return Object.assign(
    reason === timedOut ? inspectionTimeout() : checkError(reason, fix),
    entryPath === undefined ? {} : { entryPath, onSavedCopy },
  );
}

async function trackedInspectionError(cause: unknown): Promise<Error> {
  const issue = reportedIssue(cause, issueFields);
  return issue ? trackedMetadataError(issue) : inspectorFailure(cause);
}

/** Says why the inspector itself failed, from its process status alone. */
async function inspectorFailure(cause: unknown): Promise<Error> {
  const tool = inspectorPath;
  if (cause instanceof Error) {
    if (killedByTimeout(cause)) return inspectionTimeout();
    if (
      "code" in cause &&
      typeof cause.code === "string" &&
      /^[A-Z][A-Z0-9_]{1,48}$/.test(cause.code)
    ) {
      if (cause.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        return checkError("The tracked metadata report exceeds the inspection limit.", { tool });
      if (cause.code === "ENOENT") {
        const available = await NodeFSP.access(inspectorPath).then(
          () => true,
          () => false,
        );
        return available
          ? checkError("ENOENT: POSIX metadata inspector could not start in the checkout directory")
          : checkError(`ENOENT: POSIX metadata inspector ${tool} is unavailable`, { tool });
      }
      return checkError(`POSIX metadata inspector failed (${cause.code})`, { tool });
    }
  }
  return checkError("POSIX metadata inspector exited without a valid report", { tool });
}

type SetupSelection =
  | { modules: Record<string, string[]> }
  | { marker: "setup-running" | "setup-done" };
type ReleaseSelection =
  | {
      files: readonly string[];
      copyTo?: string;
      provenance?: ReadonlyMap<string, string | undefined>;
    }
  | {
      tracked: string;
      allowFlagged?: boolean;
      symlinks?: boolean;
      captureModes?: true | "all";
      serverUmask?: number | undefined;
      /** The release backups folder, whose saved copies of pnpm aliases count as known links. */
      backups?: string | undefined;
    }
  | { modeFiles: readonly object[]; destination: string; serverUmask?: number | undefined };

/** Setup metadata that cannot be inspected is absent. A release fails with what refused it. */
export async function inspectPosixMetadata(
  cwd: string,
  selection: ReleaseSelection,
  signal: AbortSignal,
): Promise<string>;
export async function inspectPosixMetadata(
  cwd: string,
  selection: SetupSelection,
  signal: AbortSignal,
  legacyDevice?: string,
): Promise<string | undefined>;
export async function inspectPosixMetadata(
  cwd: string,
  selection: SetupSelection | ReleaseSelection,
  signal: AbortSignal,
  legacyDevice?: string,
): Promise<string | undefined> {
  try {
    const command = runFile(
      inspectorPath,
      [
        "-I",
        "-S",
        "-c",
        inspect,
        JSON.stringify(
          "tracked" in selection
            ? {
                tracked: true,
                captureModes: selection.captureModes,
                serverUmask: selection.serverUmask,
                ...(selection.backups ? { backups: selection.backups } : {}),
                ...(selection.allowFlagged ? { allowFlagged: true } : {}),
                ...(selection.symlinks === undefined ? {} : { symlinks: selection.symlinks }),
              }
            : "modeFiles" in selection
              ? {
                  modeFiles: true,
                  destination: selection.destination,
                  serverUmask: selection.serverUmask,
                }
              : "files" in selection
                ? { files: true, copyTo: selection.copyTo }
                : { ...selection, legacyDevice },
        ),
        String(inspectorTimeoutMs / 1000 - 1),
      ],
      {
        cwd,
        signal,
        timeout: inspectorTimeoutMs,
        // A hold report carries up to three escaped 360-character paths.
        maxBuffer: "tracked" in selection && selection.captureModes ? 4 * 1024 * 1024 : 4096,
        encoding: "utf8",
      },
    );
    const [processResult, inputResult] = await Promise.allSettled([
      command,
      "tracked" in selection
        ? NodeStreamPromises.pipeline([selection.tracked], command.child.stdin!)
        : "modeFiles" in selection
          ? NodeStreamPromises.pipeline([JSON.stringify(selection.modeFiles)], command.child.stdin!)
          : "files" in selection
            ? NodeStreamPromises.pipeline(
                [
                  selection.files
                    .map((name) => `${name}\0${selection.provenance?.get(name) ?? ""}\0`)
                    .join(""),
                ],
                command.child.stdin!,
              )
            : undefined,
    ]);
    if (processResult.status === "rejected") throw processResult.reason;
    if (inputResult.status === "rejected") throw inputResult.reason;
    const { stdout, stderr } = processResult.value;
    if (!stderr && "tracked" in selection && selection.captureModes && stdout.endsWith("]\n"))
      return stdout;
    if (!stderr && /^[a-f0-9]{64}\n$/.test(stdout)) return stdout.slice(0, -1);
  } catch (error) {
    signal.throwIfAborted();
    if ("tracked" in selection || "modeFiles" in selection)
      throw await trackedInspectionError(error);
    if ("files" in selection) throw await fileInspectionError(error, selection.files);
    if (killedByTimeout(error)) throw inspectionTimeout();
  }
  const incomplete = "POSIX metadata inspector returned an incomplete report";
  if ("tracked" in selection || "modeFiles" in selection) throw new Error(incomplete);
  if ("files" in selection) throw checkError(incomplete, { tool: inspectorPath });
  return undefined;
}
