// Unified remote-landing liveness, ownership verification, exclusive registration teardown, and O(N+M) sweep.
// Required directly by landing-turn.cjs for local sweeps and bundled via base64 for POSIX remote hosts so local
// sweep, detached remote sweep, remote cleanup, and remote stop enforce the exact same policy.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { GIT_OUTPUT_MAX_BYTES } = require("./git-history.cjs");
const {
  TURN_MAX_MS,
  WORKTREE_LOCK_FILE,
  WORKTREE_LOCK_MAX_AGE_MS,
  dirtyMarkerHost,
  readProcessStarted,
} = require("./worktree-lock.cjs");

const REMOTE_RUN_PREFIX = "t3-remote-land-";
const REMOTE_RUN_NAME_RE = new RegExp(`^${REMOTE_RUN_PREFIX}[A-Za-z0-9-]+$`);
// Matches both current run folders and pre-AB#8993 `mktemp -d t3-remote-land-XXXXXX` folders.
const REMOTE_WORKTREE_RUN_DIR_RE = new RegExp(`^${REMOTE_RUN_PREFIX}[A-Za-z0-9._-]+$`);
const REMOTE_BRANCH_RE = /^remote-land-[A-Za-z0-9-]+$/;
const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const REMOTE_UUID_BRANCH_RE = new RegExp(`^remote-land-${UUID_PATTERN}$`);
const REMOTE_TMP_REF_PREFIX = "refs/tmp/remote-land-";
const REMOTE_RUN_KEEP_DAYS = 2;
const REMOTE_RUN_KEEP_MS = REMOTE_RUN_KEEP_DAYS * 24 * 60 * 60 * 1000;
const REMOTE_RUN_STARTUP_GRACE_MS = 60 * 1000;
const REMOTE_ORPHAN_REF_GRACE_MS = 5 * 60 * 1000;
const CLEANUP_GIT_TIMEOUT_MS = 15 * 1000;
const CLEANUP_LOCK_WAIT_MS = 15 * 1000;
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };
const META_FILE = "meta.json";
const META_KIND = "t3-remote-land";
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_PRESERVED = 2;
const SQLITE_BUSY = 5;
const SQLITE_CANTOPEN = 14;
const ALLOWED_RUN_DIR_FILES = new Set([
  "pid",
  "pid.launch.tmp",
  "pid.run.tmp",
  "remote-dir",
  "remote-dir.tmp",
  META_FILE,
  `${META_FILE}.tmp`,
  "out.log",
  "err.log",
  "exit",
  "exit.tmp",
]);

function isRemoteLandingWorktree(worktree) {
  const base = path.basename(worktree);
  const parentName = path.basename(path.dirname(worktree));
  if (base === "worktree" && REMOTE_WORKTREE_RUN_DIR_RE.test(parentName)) return true;
  return REMOTE_BRANCH_RE.test(base) && parentName === `t3-${base}`;
}

/** Resolves symlinks on the deepest existing ancestor so missing leaves still compare equal across /tmp symlinks. */
function resolveCanonicalPath(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length === 0 ? real : path.join(real, ...tail.toReversed());
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return path.resolve(target);
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function samePath(a, b) {
  return path.relative(resolveCanonicalPath(a), resolveCanonicalPath(b)) === "";
}

function isInsideDir(target, parentDir) {
  const rel = path.relative(resolveCanonicalPath(parentDir), resolveCanonicalPath(target));
  return (
    rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

function isInsideAnyDir(target, dirs) {
  return dirs.some((dir) => isInsideDir(target, dir));
}

function statMtimeMs(file) {
  return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? null;
}

function readTrimmedFile(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function defaultProbePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // oxlint-disable-next-line t3code/no-raw-process-probe -- standalone CommonJS helper without package imports
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function runGit(cwd, args, { timeoutMs = CLEANUP_GIT_TIMEOUT_MS } = {}) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
  });
  const timedOut = result.error?.code === "ETIMEDOUT";
  const ok = !result.error && result.status === 0;
  const stderr = timedOut
    ? `git ${args[0]} timed out after ${timeoutMs}ms`
    : (result.error?.message ?? result.stderr ?? "").trim();
  return { ok, timedOut, status: result.status, stdout: (result.stdout ?? "").trim(), stderr };
}

function resolveCommonGitDir(dir, cache) {
  if (!dir) return null;
  const key = resolveCanonicalPath(dir);
  if (cache?.has(key)) return cache.get(key);
  const shown = runGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  let resolved = null;
  if (shown.ok && shown.stdout) {
    try {
      resolved = fs.realpathSync.native(shown.stdout);
    } catch {
      resolved = path.resolve(shown.stdout);
    }
  }
  cache?.set(key, resolved);
  return resolved;
}

function isSqliteCode(error, code) {
  return typeof error?.errcode === "number" && (error.errcode & 0xff) === code;
}

function cleanupLockPath(commonDir) {
  return path.join(commonDir, "t3-landing", "remote-cleanup.lock");
}

function acquireCleanupLock(
  commonDir,
  {
    waitMs = 0,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone CommonJS helper; tests pass platform
    platform = process.platform,
  } = {},
) {
  const lockPath = cleanupLockPath(commonDir);
  const lockDir = path.dirname(lockPath);
  fs.mkdirSync(lockDir, { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  let db = null;
  try {
    db = new DatabaseSync(lockPath);
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(waitMs))}; BEGIN EXCLUSIVE;`);
    return db;
  } catch (error) {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    if (
      isSqliteCode(error, SQLITE_BUSY) ||
      (platform === "win32" && isSqliteCode(error, SQLITE_CANTOPEN) && fs.existsSync(lockDir))
    ) {
      return null;
    }
    throw error;
  }
}

function releaseCleanupLock(db) {
  if (!db) return;
  try {
    db.exec("COMMIT;");
  } catch {
    // Closing releases the transaction lock regardless.
  }
  try {
    db.close();
  } catch {
    // Already closed.
  }
}

function readRunMeta(runDir) {
  const file = path.join(runDir, META_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.kind !== META_KIND ||
      typeof parsed.remoteDir !== "string" ||
      parsed.remoteDir.length === 0 ||
      typeof parsed.commonDir !== "string" ||
      parsed.commonDir.length === 0
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeRunMeta({ remoteDir, runDir, branch, tmpRef }) {
  const commonDir = resolveCommonGitDir(remoteDir);
  if (!commonDir) return null;
  const meta = {
    version: 1,
    kind: META_KIND,
    runName: path.basename(runDir),
    remoteDir: resolveCanonicalPath(remoteDir),
    commonDir,
    worktreeName: branch,
    branch,
    tmpRef,
  };
  const tmpFile = path.join(runDir, `${META_FILE}.tmp`);
  const target = path.join(runDir, META_FILE);
  fs.writeFileSync(tmpFile, `${JSON.stringify(meta)}\n`);
  fs.renameSync(tmpFile, target);
  return meta;
}

function readWorktreeGitdirPointer(wtPath) {
  const dotGit = path.join(wtPath, ".git");
  let stat;
  try {
    stat = fs.lstatSync(dotGit);
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid" };
  }
  if (!stat.isFile()) return { kind: "invalid" };
  let text;
  try {
    text = fs.readFileSync(dotGit, "utf8");
  } catch {
    return { kind: "invalid" };
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return { kind: "invalid" };
  return { kind: "file", target: resolveCanonicalPath(path.resolve(wtPath, match[1].trim())) };
}

function readRegistration(entryDir) {
  const entryName = path.basename(entryDir);
  let gitdirState = "complete";
  let gitdir = null;
  let wtPath = null;
  try {
    const rawGitdir = fs.readFileSync(path.join(entryDir, "gitdir"), "utf8");
    if (!rawGitdir.endsWith("\n")) {
      gitdirState = "incomplete";
    } else {
      const realEntry = fs.realpathSync.native(entryDir);
      const named = resolveCanonicalPath(path.resolve(realEntry, rawGitdir.trimEnd()));
      if (path.basename(named) !== ".git") {
        gitdirState = "invalid";
      } else {
        gitdir = named;
        wtPath = path.dirname(named);
      }
    }
  } catch (error) {
    gitdirState = error?.code === "ENOENT" ? "missing" : "error";
  }
  const head = readTrimmedFile(path.join(entryDir, "HEAD"));
  const headBranch = head.startsWith("ref: refs/heads/")
    ? head.slice("ref: refs/heads/".length)
    : null;
  let lockState = "none";
  try {
    const lockedText = fs.readFileSync(path.join(entryDir, "locked"), "utf8");
    if (lockedText.trim() === "initializing") {
      lockState = "initializing";
    } else if (lockedText.length === 0 || "initializing\n".startsWith(lockedText)) {
      lockState = "initializing-prefix";
    } else {
      lockState = "user";
    }
  } catch (error) {
    if (error?.code !== "ENOENT") lockState = "error";
  }
  return { entryName, entryDir, gitdirState, gitdir, wtPath, headBranch, lockState };
}

function isUserLockedRegistration(reg) {
  if (reg.lockState === "none" || reg.lockState === "initializing") return false;
  // An empty `locked` file on a complete registration is `git worktree lock` with no reason; only an incomplete
  // `gitdir` can hold an interrupted initialization lock prefix.
  if (reg.lockState === "initializing-prefix") {
    return reg.gitdirState !== "missing" && reg.gitdirState !== "incomplete";
  }
  return true;
}

/** Fail-closed read-only check of a worktree's active landing lock (`t3-landing-active.json`). */
function isWorktreeLandingActive(entryDir, { nowMs, probePid, platform, readHost, readStarted }) {
  if (!entryDir) return false;
  const lockPath = path.join(entryDir, WORKTREE_LOCK_FILE);
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    return true;
  }
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    return true;
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    return stat.mtimeMs >= nowMs - WORKTREE_LOCK_MAX_AGE_MS;
  }
  if (
    !marker ||
    typeof marker !== "object" ||
    !Number.isInteger(marker.pid) ||
    marker.pid <= 0 ||
    typeof marker.token !== "string" ||
    marker.token.length === 0
  ) {
    return stat.mtimeMs >= nowMs - WORKTREE_LOCK_MAX_AGE_MS;
  }
  const startedMs = typeof marker.startedAt === "string" ? Date.parse(marker.startedAt) : NaN;
  if (!Number.isFinite(startedMs) || nowMs - startedMs > WORKTREE_LOCK_MAX_AGE_MS) return false;
  let here = null;
  try {
    here = (readHost ?? (() => dirtyMarkerHost({ platform })))();
  } catch {
    here = null;
  }
  if (
    here !== null &&
    marker.hostScoped === true &&
    typeof marker.host === "string" &&
    marker.host !== here
  ) {
    return false;
  }
  if (!probePid(marker.pid)) return false;
  if (
    (platform === "linux" || platform === "darwin") &&
    typeof marker.started === "string" &&
    marker.started.length > 0
  ) {
    let currentStarted = null;
    try {
      currentStarted = (readStarted ?? ((pid) => readProcessStarted(pid, { platform })))(
        marker.pid,
      );
    } catch {
      currentStarted = null;
    }
    if (currentStarted !== null && currentStarted !== marker.started) return false;
  }
  return true;
}

function findRunWorktreeSubdirs(runDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(runDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() && (entry.name === "worktree" || REMOTE_BRANCH_RE.test(entry.name)),
    )
    .map((entry) => path.join(runDir, entry.name));
}

function inspectRemoteRunDir(
  runDir,
  {
    nowMs = Date.now(),
    keepMs = REMOTE_RUN_KEEP_MS,
    probePid = defaultProbePid,
    entryDirs = [],
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone CommonJS helper; tests pass platform
    platform = process.platform,
    readHost,
    readStarted,
  } = {},
) {
  const dirMtime = statMtimeMs(runDir);
  if (dirMtime === null) return { state: "missing", hasLogs: false, expired: false };

  const lockOpts = { nowMs, probePid, platform, readHost, readStarted };
  const checkedEntries = new Set();
  for (const entryDir of entryDirs) {
    if (!entryDir) continue;
    const key = resolveCanonicalPath(entryDir);
    if (checkedEntries.has(key)) continue;
    checkedEntries.add(key);
    if (isWorktreeLandingActive(entryDir, lockOpts)) {
      return { state: "alive", hasLogs: true, expired: false };
    }
  }
  for (const wtPath of findRunWorktreeSubdirs(runDir)) {
    const ptr = readWorktreeGitdirPointer(wtPath);
    if (ptr.kind === "file" && !checkedEntries.has(ptr.target)) {
      checkedEntries.add(ptr.target);
      if (isWorktreeLandingActive(ptr.target, lockOpts)) {
        return { state: "alive", hasLogs: true, expired: false };
      }
    }
  }

  const exitMtime = statMtimeMs(path.join(runDir, "exit"));
  const outMtime = statMtimeMs(path.join(runDir, "out.log"));
  const errMtime = statMtimeMs(path.join(runDir, "err.log"));
  const pidMtime = statMtimeMs(path.join(runDir, "pid"));
  const hasLogs = exitMtime !== null || outMtime !== null || errMtime !== null;
  const latestMtime = Math.max(
    dirMtime,
    exitMtime ?? -Infinity,
    outMtime ?? -Infinity,
    errMtime ?? -Infinity,
    pidMtime ?? -Infinity,
  );
  const expired = latestMtime < nowMs - keepMs;
  if (exitMtime !== null) return { state: "ended", hasLogs: true, expired };
  if (pidMtime !== null) {
    const pid = Number(readTrimmedFile(path.join(runDir, "pid")));
    if (Number.isInteger(pid) && pid > 0) {
      if (!probePid(pid)) return { state: "ended", hasLogs, expired: expired || !hasLogs };
      if (expired) return { state: "ended", hasLogs, expired: true };
      return { state: "alive", hasLogs, expired: false };
    }
    if (latestMtime >= nowMs - REMOTE_RUN_STARTUP_GRACE_MS) {
      return { state: "alive", hasLogs, expired: false };
    }
    return { state: "ended", hasLogs, expired: expired || !hasLogs };
  }
  if (hasLogs) {
    if (latestMtime >= nowMs - REMOTE_RUN_STARTUP_GRACE_MS) {
      return { state: "alive", hasLogs: true, expired: false };
    }
    return { state: "ended", hasLogs: true, expired };
  }
  let latestWtGit = -Infinity;
  for (const wtPath of findRunWorktreeSubdirs(runDir)) {
    const m = statMtimeMs(path.join(wtPath, ".git"));
    if (m !== null && m > latestWtGit) latestWtGit = m;
  }
  if (Math.max(dirMtime, latestWtGit) >= nowMs - TURN_MAX_MS) {
    return { state: "alive", hasLogs: false, expired: false };
  }
  return { state: "ended", hasLogs: false, expired: true };
}

function removeRunDirSafe(runDir, { warn = () => {} } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(runDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return EXIT_OK;
    warn(`read remote run folder ${runDir}: ${error?.message ?? error}`);
    return EXIT_FAILED;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && (entry.name === "worktree" || REMOTE_BRANCH_RE.test(entry.name))) {
      return EXIT_PRESERVED;
    }
    if (entry.isDirectory() || !ALLOWED_RUN_DIR_FILES.has(entry.name)) {
      return EXIT_PRESERVED;
    }
  }
  try {
    fs.rmSync(runDir, RM_OPTIONS);
    if (fs.existsSync(runDir)) {
      warn(`remove remote run folder ${runDir}: directory still exists`);
      return EXIT_FAILED;
    }
    return EXIT_OK;
  } catch (error) {
    warn(`remove remote run folder ${runDir}: ${error?.message ?? error}`);
    return EXIT_FAILED;
  }
}

/**
 * Removes a verified registration entry and its worktree while the caller holds `remote-cleanup.lock`.
 * Re-reads registration state under the lock so a concurrent replacement checkout is never harmed.
 */
function removeVerifiedRegistrationLocked(
  entryDir,
  {
    expectedGitdir = null,
    expectedEntryName,
    expectedHeadBranch,
    allowMissingDotGit = false,
    lockOpts,
  },
) {
  if (!fs.existsSync(entryDir)) return { status: "removed" };
  const current = readRegistration(entryDir);
  if (expectedGitdir !== null) {
    if (current.gitdirState !== "complete" || !samePath(current.gitdir, expectedGitdir)) {
      return { status: "skipped-changed" };
    }
    if (expectedHeadBranch !== undefined && current.headBranch !== expectedHeadBranch) {
      return { status: "skipped-changed" };
    }
  } else {
    if (
      current.entryName !== expectedEntryName ||
      (current.gitdirState !== "missing" && current.gitdirState !== "incomplete")
    ) {
      return { status: "skipped-changed" };
    }
  }
  if (isUserLockedRegistration(current)) return { status: "preserved-locked" };
  if (isWorktreeLandingActive(entryDir, lockOpts)) return { status: "preserved-active" };

  const wtPath = current.wtPath;
  if (wtPath && fs.existsSync(wtPath)) {
    const ptr = readWorktreeGitdirPointer(wtPath);
    if (ptr.kind === "file") {
      if (!samePath(ptr.target, entryDir)) return { status: "preserved-foreign" };
    } else if (ptr.kind === "invalid" || !allowMissingDotGit) {
      return { status: "preserved-foreign" };
    }
    fs.rmSync(wtPath, RM_OPTIONS);
    if (fs.existsSync(wtPath)) throw new Error(`worktree ${wtPath} still exists after removal`);
  }

  // Delete non-gitdir files first, then gitdir, then rmdir so an interrupted removal remains identifiable.
  let files;
  try {
    files = fs.readdirSync(entryDir);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "removed" };
    throw error;
  }
  for (const file of files) {
    if (file !== "gitdir") fs.rmSync(path.join(entryDir, file), RM_OPTIONS);
  }
  fs.rmSync(path.join(entryDir, "gitdir"), { force: true });
  fs.rmdirSync(entryDir);
  return { status: "removed" };
}

function listRepoRefs(cwd, warn = () => {}) {
  const listed = runGit(cwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/heads",
    "refs/tmp",
  ]);
  if (!listed.ok) {
    warn(`list remote landing refs in ${cwd}: ${listed.stderr || `exit ${listed.status}`}`);
    return null;
  }
  const refs = new Map();
  for (const line of listed.stdout.split("\n")) {
    if (!line) continue;
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    refs.set(line.slice(0, space), line.slice(space + 1));
  }
  return refs;
}

function refExists(repoDir, ref) {
  return runGit(repoDir, ["show-ref", "--verify", "--quiet", ref]).ok;
}

function deleteRefChecked(repoDir, ref, { isBranch, expectedOid, existingRefs, warn = () => {} }) {
  if (existingRefs && !existingRefs.has(ref)) return true;
  if (!existingRefs && !refExists(repoDir, ref)) return true;
  const args = expectedOid
    ? ["update-ref", "-d", ref, expectedOid]
    : isBranch
      ? ["branch", "-D", ref.slice("refs/heads/".length)]
      : ["update-ref", "-d", ref];
  const res = runGit(repoDir, args);
  if (res.ok) {
    existingRefs?.delete(ref);
    return true;
  }
  const current = runGit(repoDir, ["rev-parse", "--verify", "--quiet", ref]);
  if (!current.ok) {
    existingRefs?.delete(ref);
    return true;
  }
  if (expectedOid && current.stdout && current.stdout !== expectedOid) {
    return true;
  }
  warn(`delete ${ref}: ${res.stderr || `exit ${res.status}`}`);
  return false;
}

function indexRegistrations(commonDir) {
  const wtRoot = path.join(commonDir, "worktrees");
  const all = [];
  const byGitdir = new Map();
  const byEntryName = new Map();
  let names = [];
  try {
    names = fs.readdirSync(wtRoot);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return { all, byGitdir, byEntryName };
  }
  for (const name of names) {
    const entryDir = path.join(wtRoot, name);
    let stat;
    try {
      stat = fs.statSync(entryDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const reg = readRegistration(entryDir);
    all.push(reg);
    byEntryName.set(reg.entryName, reg);
    if (reg.gitdirState === "complete" && reg.gitdir) {
      byGitdir.set(resolveCanonicalPath(reg.gitdir), reg);
    }
  }
  return { all, byGitdir, byEntryName };
}

function defaultTmpDirs(platform) {
  return dedupeDirs([os.tmpdir(), ...(platform === "win32" ? [] : ["/tmp"])]);
}

function dedupeDirs(dirs) {
  const unique = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir) continue;
    const key = resolveCanonicalPath(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(dir);
  }
  return unique;
}

function isFreshRef(commonDir, ref, nowMs, graceMs, packedRefsMtime) {
  const looseMtime = statMtimeMs(path.join(commonDir, ...ref.split("/")));
  if (looseMtime !== null) return looseMtime >= nowMs - graceMs;
  const packedMtime =
    packedRefsMtime !== undefined
      ? packedRefsMtime
      : statMtimeMs(path.join(commonDir, "packed-refs"));
  if (packedMtime !== null) return packedMtime >= nowMs - graceMs;
  return false;
}

function teardownRemoteRun({
  remoteDir = "",
  runDir,
  branch = "",
  tmpRef = "",
  removeRunDir = false,
  now = Date.now,
  probePid = defaultProbePid,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone CommonJS helper; tests pass platform
  platform = process.platform,
  readHost,
  readStarted,
  warn = (msg) => process.stderr.write(`landing: could not ${msg}\n`),
} = {}) {
  const nowMs = now();
  const meta = readRunMeta(runDir);
  const resolvedRemote =
    remoteDir || meta?.remoteDir || readTrimmedFile(path.join(runDir, "remote-dir"));
  const worktreeSubdirs = findRunWorktreeSubdirs(runDir);
  const common = resolveCommonGitDir(resolvedRemote);

  // Fail closed whenever a worktree directory exists inside `runDir` and we cannot inspect its repository locks.
  if (worktreeSubdirs.length > 0 && (!resolvedRemote || !common)) {
    warn(`verify remote worktree locks for ${runDir}: repository path unavailable`);
    return EXIT_FAILED;
  }

  if (!common) {
    return removeRunDir ? removeRunDirSafe(runDir, { warn }) : EXIT_OK;
  }

  const derivedBranch = path.basename(runDir).replace(/^t3-/, "");
  const effectiveBranch =
    branch || meta?.branch || (REMOTE_BRANCH_RE.test(derivedBranch) ? derivedBranch : "");
  const effectiveTmpRef =
    tmpRef ||
    meta?.tmpRef ||
    (effectiveBranch
      ? `${REMOTE_TMP_REF_PREFIX}${effectiveBranch.slice("remote-land-".length)}`
      : "");
  const candidateWtNames = new Set(
    [
      meta?.worktreeName,
      effectiveBranch,
      "worktree",
      ...worktreeSubdirs.map((wt) => path.basename(wt)),
    ].filter(Boolean),
  );
  const candidateGitdirs = new Set(
    [...candidateWtNames].map((name) => resolveCanonicalPath(path.join(runDir, name, ".git"))),
  );

  const lock = acquireCleanupLock(common, { waitMs: CLEANUP_LOCK_WAIT_MS, platform });
  if (!lock) {
    warn(`acquire remote cleanup lock for ${runDir}`);
    return EXIT_FAILED;
  }

  let preserved = false;
  let failed = false;
  const ownedBranches = new Set();
  if (effectiveBranch && REMOTE_BRANCH_RE.test(effectiveBranch)) ownedBranches.add(effectiveBranch);
  const lockOpts = { nowMs, probePid, platform, readHost, readStarted };

  try {
    const { all } = indexRegistrations(common);
    for (const reg of all) {
      let matches = false;
      let expectedGitdir = null;
      if (
        reg.gitdirState === "complete" &&
        reg.gitdir &&
        candidateGitdirs.has(resolveCanonicalPath(reg.gitdir))
      ) {
        matches = true;
        expectedGitdir = reg.gitdir;
      } else if (
        (reg.gitdirState === "missing" || reg.gitdirState === "incomplete") &&
        effectiveBranch &&
        reg.entryName === effectiveBranch
      ) {
        matches = true;
      }
      if (!matches) continue;
      if (reg.headBranch && REMOTE_BRANCH_RE.test(reg.headBranch))
        ownedBranches.add(reg.headBranch);
      try {
        const res = removeVerifiedRegistrationLocked(reg.entryDir, {
          expectedGitdir,
          expectedEntryName: reg.entryName,
          expectedHeadBranch: reg.headBranch,
          allowMissingDotGit: true,
          lockOpts,
        });
        if (
          res.status === "preserved-locked" ||
          res.status === "preserved-active" ||
          res.status === "preserved-foreign"
        ) {
          preserved = true;
        }
      } catch (error) {
        failed = true;
        warn(`remove remote worktree registration ${reg.entryDir}: ${error?.message ?? error}`);
      }
    }

    if (!preserved && !failed) {
      for (const wtPath of findRunWorktreeSubdirs(runDir)) {
        const ptr = readWorktreeGitdirPointer(wtPath);
        if (ptr.kind === "file" && isWorktreeLandingActive(ptr.target, lockOpts)) {
          preserved = true;
          continue;
        }
        if (
          ptr.kind === "invalid" ||
          (ptr.kind === "file" && (fs.existsSync(ptr.target) || !isInsideDir(ptr.target, common)))
        ) {
          preserved = true;
          continue;
        }
        try {
          fs.rmSync(wtPath, RM_OPTIONS);
          if (fs.existsSync(wtPath)) {
            failed = true;
            warn(`remove remote worktree ${wtPath}: directory still exists`);
          }
        } catch (error) {
          failed = true;
          warn(`remove remote worktree ${wtPath}: ${error?.message ?? error}`);
        }
      }
    }

    if (!preserved && !failed) {
      for (const b of ownedBranches) {
        if (!deleteRefChecked(resolvedRemote, `refs/heads/${b}`, { isBranch: true, warn })) {
          failed = true;
        }
        const tmpForBranch = `${REMOTE_TMP_REF_PREFIX}${b.slice("remote-land-".length)}`;
        if (!deleteRefChecked(resolvedRemote, tmpForBranch, { isBranch: false, warn })) {
          failed = true;
        }
      }
      if (effectiveTmpRef && effectiveTmpRef.startsWith(REMOTE_TMP_REF_PREFIX)) {
        if (!deleteRefChecked(resolvedRemote, effectiveTmpRef, { isBranch: false, warn })) {
          failed = true;
        }
      }
    }
  } finally {
    releaseCleanupLock(lock);
  }

  if (failed) return EXIT_FAILED;
  if (preserved) return EXIT_PRESERVED;
  return removeRunDir ? removeRunDirSafe(runDir, { warn }) : EXIT_OK;
}

/**
 * Single-pass O(N+M) sweep of dead/dangling remote-land worktrees, their verified Git registrations,
 * positively owned or corroborated orphan `remote-land-*` refs, and expired clone-owned run folders.
 */
function sweepRemoteLandings({
  cwd,
  remoteDir,
  tmpDirs,
  selfRunName = "",
  now = Date.now,
  keepMs = REMOTE_RUN_KEEP_MS,
  probePid = defaultProbePid,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone CommonJS helper; tests pass platform
  platform = process.platform,
  readHost,
  readStarted,
  allowUnownedExpiredLogSweep = false,
  warn = (msg) => process.stderr.write(`landing: could not ${msg}\n`),
} = {}) {
  const repoDir = remoteDir || cwd;
  const commonDirCache = new Map();
  const common = resolveCommonGitDir(repoDir, commonDirCache);
  if (!common) {
    warn(`resolve repository paths for remote landing sweep in ${repoDir}`);
    return EXIT_FAILED;
  }
  let selfTop = null;
  if (cwd) {
    const topRes = runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (topRes.ok && topRes.stdout) selfTop = resolveCanonicalPath(topRes.stdout);
  }
  const lock = acquireCleanupLock(common, { waitMs: 0, platform });
  if (!lock) return EXIT_OK;

  const nowMs = now();
  const lockOpts = { nowMs, probePid, platform, readHost, readStarted };
  const scanTmpDirs = dedupeDirs(tmpDirs ?? defaultTmpDirs(platform));
  const protectedBranches = new Set();
  const positivelyOwnedBranches = new Set();
  const positivelyOwnedTmpRefs = new Set();
  const handledRunDirs = new Set();
  let hadFailure = false;

  try {
    const rootHead = readTrimmedFile(path.join(common, "HEAD"));
    if (rootHead.startsWith("ref: refs/heads/")) {
      protectedBranches.add(rootHead.slice("ref: refs/heads/".length));
    }

    const { all: registrations, byEntryName } = indexRegistrations(common);
    const refsMap = listRepoRefs(repoDir, warn);
    if (refsMap === null) hadFailure = true;

    // Pass 1: inspect worktree registrations once.
    for (const reg of registrations) {
      if (reg.gitdirState === "error" || reg.gitdirState === "invalid") {
        if (reg.headBranch) protectedBranches.add(reg.headBranch);
        continue;
      }

      // Case 1b: missing or incomplete gitdir (interrupted `git worktree add`).
      // Only touch uniquely identifiable UUID `remote-land-<uuid>` entries; never ambiguous `worktree*` entries.
      if (reg.gitdirState === "missing" || reg.gitdirState === "incomplete") {
        if (reg.headBranch) protectedBranches.add(reg.headBranch);
        if (!REMOTE_UUID_BRANCH_RE.test(reg.entryName)) continue;
        const expectedRunName = `t3-${reg.entryName}`;
        if (selfRunName && expectedRunName === selfRunName) {
          protectedBranches.add(reg.entryName);
          continue;
        }
        let matchingRunDir = null;
        for (const tmpDir of scanTmpDirs) {
          const candidate = path.join(tmpDir, expectedRunName);
          if (fs.existsSync(candidate)) {
            matchingRunDir = candidate;
            break;
          }
        }
        if (matchingRunDir) {
          const info = inspectRemoteRunDir(matchingRunDir, {
            nowMs,
            keepMs,
            probePid,
            entryDirs: [reg.entryDir],
            platform,
            readHost,
            readStarted,
          });
          if (info.state === "alive") {
            protectedBranches.add(reg.entryName);
            handledRunDirs.add(resolveCanonicalPath(matchingRunDir));
            continue;
          }
          handledRunDirs.add(resolveCanonicalPath(matchingRunDir));
        } else {
          const entryMtime = statMtimeMs(reg.entryDir);
          if (entryMtime !== null && entryMtime >= nowMs - REMOTE_RUN_STARTUP_GRACE_MS) {
            protectedBranches.add(reg.entryName);
            continue;
          }
        }
        try {
          const res = removeVerifiedRegistrationLocked(reg.entryDir, {
            expectedGitdir: null,
            expectedEntryName: reg.entryName,
            allowMissingDotGit: true,
            lockOpts,
          });
          if (res.status === "removed") {
            positivelyOwnedBranches.add(reg.entryName);
            positivelyOwnedTmpRefs.add(
              `${REMOTE_TMP_REF_PREFIX}${reg.entryName.slice("remote-land-".length)}`,
            );
            if (matchingRunDir) {
              const wtPath = path.join(matchingRunDir, reg.entryName);
              const ptr = readWorktreeGitdirPointer(wtPath);
              if (
                fs.existsSync(wtPath) &&
                (ptr.kind === "missing" ||
                  (ptr.kind === "file" && samePath(ptr.target, reg.entryDir)))
              ) {
                fs.rmSync(wtPath, RM_OPTIONS);
              }
            }
          } else if (res.status !== "skipped-changed") {
            protectedBranches.add(reg.entryName);
          }
        } catch (error) {
          hadFailure = true;
          protectedBranches.add(reg.entryName);
          warn(
            `sweep interrupted remote worktree registration ${reg.entryDir}: ${error?.message ?? error}`,
          );
        }
        continue;
      }

      // Case 1a: complete gitdir registration.
      const wtPath = reg.wtPath;
      const wtName = path.basename(wtPath);
      const runDir = path.dirname(wtPath);
      const runName = path.basename(runDir);
      const isNewLayout = REMOTE_BRANCH_RE.test(wtName) && runName === `t3-${wtName}`;
      const isLegacyLayout = wtName === "worktree" && REMOTE_WORKTREE_RUN_DIR_RE.test(runName);
      if (!isNewLayout && !isLegacyLayout) {
        if (reg.headBranch) protectedBranches.add(reg.headBranch);
        continue;
      }

      // Corroborate landing ownership before touching any checkout or directory.
      const meta = readRunMeta(runDir);
      const hasMatchingMeta =
        meta !== null &&
        samePath(meta.commonDir, common) &&
        (!meta.worktreeName || meta.worktreeName === wtName);
      const legacyRemoteDir = !meta ? readTrimmedFile(path.join(runDir, "remote-dir")) : "";
      const hasMatchingLegacyRemote =
        legacyRemoteDir.length > 0 &&
        (() => {
          const ownerCommon = resolveCommonGitDir(legacyRemoteDir, commonDirCache);
          return ownerCommon !== null && samePath(ownerCommon, common);
        })();
      const inTmpDir = isInsideAnyDir(runDir, scanTmpDirs);
      const hasUuidBranch = reg.headBranch !== null && REMOTE_UUID_BRANCH_RE.test(reg.headBranch);
      const hasUuidEntry =
        isNewLayout && REMOTE_UUID_BRANCH_RE.test(reg.entryName) && reg.entryName === wtName;
      const runDirMissing = !fs.existsSync(runDir);
      const corroborated =
        hasMatchingMeta ||
        (hasMatchingLegacyRemote &&
          reg.headBranch !== null &&
          REMOTE_BRANCH_RE.test(reg.headBranch)) ||
        (inTmpDir && (hasUuidBranch || (runDirMissing && hasUuidEntry)));

      if (!corroborated) {
        if (reg.headBranch) protectedBranches.add(reg.headBranch);
        continue;
      }

      const runDirKey = resolveCanonicalPath(runDir);
      handledRunDirs.add(runDirKey);
      const protect = () => {
        if (reg.headBranch) protectedBranches.add(reg.headBranch);
        if (meta?.branch) protectedBranches.add(meta.branch);
        if (isNewLayout) protectedBranches.add(wtName);
      };

      if ((selfTop && samePath(wtPath, selfTop)) || (selfRunName && runName === selfRunName)) {
        protect();
        continue;
      }

      const info = inspectRemoteRunDir(runDir, {
        nowMs,
        keepMs,
        probePid,
        entryDirs: [reg.entryDir],
        platform,
        readHost,
        readStarted,
      });
      if (info.state === "alive") {
        protect();
        continue;
      }

      try {
        const res = removeVerifiedRegistrationLocked(reg.entryDir, {
          expectedGitdir: reg.gitdir,
          expectedEntryName: reg.entryName,
          expectedHeadBranch: reg.headBranch,
          allowMissingDotGit: hasMatchingMeta,
          lockOpts,
        });
        if (res.status !== "removed") {
          protect();
          continue;
        }
        if (reg.headBranch && REMOTE_BRANCH_RE.test(reg.headBranch)) {
          positivelyOwnedBranches.add(reg.headBranch);
          positivelyOwnedTmpRefs.add(
            `${REMOTE_TMP_REF_PREFIX}${reg.headBranch.slice("remote-land-".length)}`,
          );
        }
        if (meta?.branch && REMOTE_BRANCH_RE.test(meta.branch)) {
          positivelyOwnedBranches.add(meta.branch);
        }
        if (meta?.tmpRef && meta.tmpRef.startsWith(REMOTE_TMP_REF_PREFIX)) {
          positivelyOwnedTmpRefs.add(meta.tmpRef);
        }
        if (info.state === "ended" && (info.expired || !info.hasLogs)) {
          const rmStatus = removeRunDirSafe(runDir, { warn });
          if (rmStatus === EXIT_FAILED) hadFailure = true;
        }
      } catch (error) {
        hadFailure = true;
        protect();
        warn(`sweep remote landing worktree ${wtPath}: ${error?.message ?? error}`);
      }
    }

    // Pass 2: sweep remaining clone-owned run folders (already unregistered or expired logs) in O(N).
    for (const tmpDir of scanTmpDirs) {
      let entries = [];
      try {
        entries = fs.readdirSync(tmpDir, { withFileTypes: true });
      } catch (error) {
        if (error?.code !== "ENOENT")
          warn(`list remote landing runs in ${tmpDir}: ${error?.message ?? error}`);
        continue;
      }
      for (const dirent of entries) {
        if (!dirent.isDirectory() || !REMOTE_WORKTREE_RUN_DIR_RE.test(dirent.name)) continue;
        if (selfRunName && dirent.name === selfRunName) continue;
        const runDir = path.join(tmpDir, dirent.name);
        const runDirKey = resolveCanonicalPath(runDir);
        if (handledRunDirs.has(runDirKey)) continue;

        const worktreeSubdirs = findRunWorktreeSubdirs(runDir);
        if (selfTop && worktreeSubdirs.some((wt) => samePath(wt, selfTop))) continue;

        const meta = readRunMeta(runDir);
        const legacyOwner = !meta ? readTrimmedFile(path.join(runDir, "remote-dir")) : "";
        let ownedByThisClone = false;
        if (meta) {
          ownedByThisClone = samePath(meta.commonDir, common);
          if (!ownedByThisClone) continue;
        } else if (legacyOwner) {
          const ownerCommon = resolveCommonGitDir(legacyOwner, commonDirCache);
          if (!ownerCommon || !samePath(ownerCommon, common)) continue;
          ownedByThisClone = true;
        } else if (!allowUnownedExpiredLogSweep || worktreeSubdirs.length > 0) {
          continue;
        }

        const info = inspectRemoteRunDir(runDir, {
          nowMs,
          keepMs,
          probePid,
          platform,
          readHost,
          readStarted,
        });
        if (info.state === "alive") {
          if (meta?.branch) protectedBranches.add(meta.branch);
          const derived = dirent.name.replace(/^t3-/, "");
          if (REMOTE_BRANCH_RE.test(derived)) protectedBranches.add(derived);
          continue;
        }

        if (!ownedByThisClone) {
          if (info.state === "ended" && info.expired) {
            const rmStatus = removeRunDirSafe(runDir, { warn });
            if (rmStatus === EXIT_FAILED) hadFailure = true;
          }
          continue;
        }

        // Fast O(1) skip for already-clean retained log-only folders belonging to this clone.
        const metaBranch = meta?.branch && REMOTE_BRANCH_RE.test(meta.branch) ? meta.branch : null;
        const metaTmpRef =
          meta?.tmpRef && meta.tmpRef.startsWith(REMOTE_TMP_REF_PREFIX) ? meta.tmpRef : null;
        const derived = dirent.name.replace(/^t3-/, "");
        const candidateBranch = metaBranch ?? (REMOTE_BRANCH_RE.test(derived) ? derived : null);
        const candidateTmpRef =
          metaTmpRef ??
          (candidateBranch
            ? `${REMOTE_TMP_REF_PREFIX}${candidateBranch.slice("remote-land-".length)}`
            : null);
        const hasPendingRef =
          refsMap !== null &&
          ((candidateBranch !== null && refsMap.has(`refs/heads/${candidateBranch}`)) ||
            (candidateTmpRef !== null && refsMap.has(candidateTmpRef)));
        const hasPendingReg = candidateBranch !== null && byEntryName.has(candidateBranch);
        if (
          worktreeSubdirs.length === 0 &&
          !hasPendingRef &&
          !hasPendingReg &&
          !info.expired &&
          info.hasLogs
        ) {
          continue;
        }

        let preservedDir = false;
        for (const wtPath of worktreeSubdirs) {
          const ptr = readWorktreeGitdirPointer(wtPath);
          if (ptr.kind === "file" && isWorktreeLandingActive(ptr.target, lockOpts)) {
            preservedDir = true;
            continue;
          }
          if (
            ptr.kind === "invalid" ||
            (ptr.kind === "file" && (fs.existsSync(ptr.target) || !isInsideDir(ptr.target, common)))
          ) {
            preservedDir = true;
            continue;
          }
          if (ptr.kind === "missing" && !meta) {
            preservedDir = true;
            continue;
          }
          try {
            fs.rmSync(wtPath, RM_OPTIONS);
            if (fs.existsSync(wtPath)) {
              hadFailure = true;
              preservedDir = true;
              warn(`remove unregistered remote worktree ${wtPath}: directory still exists`);
            }
          } catch (error) {
            hadFailure = true;
            preservedDir = true;
            warn(`remove unregistered remote worktree ${wtPath}: ${error?.message ?? error}`);
          }
        }
        if (preservedDir) {
          if (candidateBranch) protectedBranches.add(candidateBranch);
          continue;
        }
        if (metaBranch) positivelyOwnedBranches.add(metaBranch);
        if (metaTmpRef) positivelyOwnedTmpRefs.add(metaTmpRef);
        if (!meta && candidateBranch && REMOTE_UUID_BRANCH_RE.test(candidateBranch)) {
          positivelyOwnedBranches.add(candidateBranch);
          positivelyOwnedTmpRefs.add(
            `${REMOTE_TMP_REF_PREFIX}${candidateBranch.slice("remote-land-".length)}`,
          );
        }
        if (info.state === "ended" && (info.expired || !info.hasLogs)) {
          const rmStatus = removeRunDirSafe(runDir, { warn });
          if (rmStatus === EXIT_FAILED) hadFailure = true;
        }
      }
    }

    // Pass 3: delete positively owned refs and strictly corroborated UUID orphan refs.
    if (refsMap !== null) {
      // Snapshot packed-refs mtime before deleting packed refs, because Git rewrites packed-refs on each delete.
      const packedRefsMtime = statMtimeMs(path.join(common, "packed-refs"));
      let originMainExists;
      for (const [ref, oid] of refsMap) {
        if (ref.startsWith("refs/heads/")) {
          const branch = ref.slice("refs/heads/".length);
          if (protectedBranches.has(branch)) continue;
          if (positivelyOwnedBranches.has(branch)) {
            if (!deleteRefChecked(repoDir, ref, { isBranch: true, existingRefs: refsMap, warn })) {
              hadFailure = true;
            }
            continue;
          }
          if (!REMOTE_UUID_BRANCH_RE.test(branch)) continue;
          if (isFreshRef(common, ref, nowMs, REMOTE_ORPHAN_REF_GRACE_MS, packedRefsMtime)) continue;
          const matchingTmpRef = `${REMOTE_TMP_REF_PREFIX}${branch.slice("remote-land-".length)}`;
          const matchingTmpOid = refsMap.get(matchingTmpRef);
          const sameAsStaleTmp =
            matchingTmpOid !== undefined &&
            matchingTmpOid === oid &&
            !isFreshRef(common, matchingTmpRef, nowMs, REMOTE_ORPHAN_REF_GRACE_MS, packedRefsMtime);
          let alreadyOnMain = false;
          if (!sameAsStaleTmp) {
            originMainExists ??= refExists(repoDir, "refs/remotes/origin/main");
            alreadyOnMain =
              originMainExists &&
              runGit(repoDir, ["merge-base", "--is-ancestor", oid, "refs/remotes/origin/main"]).ok;
          }
          if (!sameAsStaleTmp && !alreadyOnMain) continue;
          if (
            !deleteRefChecked(repoDir, ref, {
              isBranch: true,
              expectedOid: oid,
              existingRefs: refsMap,
              warn,
            })
          ) {
            hadFailure = true;
          }
        }
      }
      for (const [ref, oid] of refsMap) {
        if (!ref.startsWith(REMOTE_TMP_REF_PREFIX)) continue;
        const branch = ref.slice("refs/tmp/".length);
        if (protectedBranches.has(branch)) continue;
        if (positivelyOwnedTmpRefs.has(ref)) {
          if (!deleteRefChecked(repoDir, ref, { isBranch: false, existingRefs: refsMap, warn })) {
            hadFailure = true;
          }
          continue;
        }
        if (!REMOTE_UUID_BRANCH_RE.test(branch)) continue;
        if (refsMap.has(`refs/heads/${branch}`)) continue;
        if (isFreshRef(common, ref, nowMs, REMOTE_ORPHAN_REF_GRACE_MS, packedRefsMtime)) continue;
        if (
          !deleteRefChecked(repoDir, ref, {
            isBranch: false,
            expectedOid: oid,
            existingRefs: refsMap,
            warn,
          })
        ) {
          hadFailure = true;
        }
      }
    }
  } finally {
    releaseCleanupLock(lock);
  }
  return hadFailure ? EXIT_FAILED : EXIT_OK;
}

function cli(args) {
  const [mode, ...rest] = args;
  if (mode === "init") {
    const [
      remoteDir = "",
      runDir = "",
      branch = "",
      tmpRef = "",
      tmpBase = "",
      selfRunName = "",
      keepRaw = "",
    ] = rest;
    writeRunMeta({ remoteDir, runDir, branch, tmpRef });
    const keepMs = Number(keepRaw) || REMOTE_RUN_KEEP_MS;
    return sweepRemoteLandings({
      remoteDir,
      tmpDirs: tmpBase ? [tmpBase] : undefined,
      selfRunName,
      keepMs,
      allowUnownedExpiredLogSweep: true,
    });
  }
  if (mode === "one") {
    const [remoteDir = "", runDir = "", branch = "", tmpRef = ""] = rest;
    return teardownRemoteRun({ remoteDir, runDir, branch, tmpRef, removeRunDir: false });
  }
  if (mode === "stop-dead") {
    const [remoteDir = "", runDir = ""] = rest;
    return teardownRemoteRun({ remoteDir, runDir, removeRunDir: true });
  }
  if (mode === "remove-dir") {
    const [runDir = ""] = rest;
    return removeRunDirSafe(runDir, {
      warn: (msg) => process.stderr.write(`landing: could not ${msg}\n`),
    });
  }
  if (mode === "sweep") {
    const [remoteDir = "", tmpBase = "", selfRunName = "", keepRaw = ""] = rest;
    const keepMs = Number(keepRaw) || REMOTE_RUN_KEEP_MS;
    return sweepRemoteLandings({
      remoteDir,
      tmpDirs: tmpBase ? [tmpBase] : undefined,
      selfRunName,
      keepMs,
      allowUnownedExpiredLogSweep: true,
    });
  }
  process.stderr.write(`landing: unknown remote cleanup mode ${JSON.stringify(mode)}\n`);
  return EXIT_FAILED;
}

module.exports = {
  CLEANUP_GIT_TIMEOUT_MS,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_PRESERVED,
  META_FILE,
  REMOTE_BRANCH_RE,
  REMOTE_ORPHAN_REF_GRACE_MS,
  REMOTE_RUN_KEEP_DAYS,
  REMOTE_RUN_KEEP_MS,
  REMOTE_RUN_NAME_RE,
  REMOTE_RUN_PREFIX,
  REMOTE_RUN_STARTUP_GRACE_MS,
  REMOTE_TMP_REF_PREFIX,
  REMOTE_UUID_BRANCH_RE,
  REMOTE_WORKTREE_RUN_DIR_RE,
  acquireCleanupLock,
  cleanupLockPath,
  cli,
  inspectRemoteRunDir,
  isRemoteLandingWorktree,
  releaseCleanupLock,
  removeRunDirSafe,
  resolveCanonicalPath,
  sweepRemoteLandings,
  teardownRemoteRun,
  writeRunMeta,
};
