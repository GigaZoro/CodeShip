// The read side of a landing's worktree lock. A lander writes this file's source into the git dir beside the lock, and
// the git hooks run that copy: the checkout's own copy may hold conflict markers while the lander's rebase is stopped,
// and a hook that fails then also fails the `rebase --abort`. So it requires nothing but Node's own modules.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const WORKTREE_LOCK_FILE = "t3-landing-active.json";
// .vite-hooks/check-landing-lock runs this file of the git dir.
const WORKTREE_LOCK_CHECK_FILE = "t3-landing-check.cjs";
const ACTIVE_TOKEN_ENV = "T3_LANDING_ACTIVE_TOKEN";
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ZERO_OID_RE = /^0{40}(?:0{24})?$/;
// A check:changed run took 2 hours on a busy day. A turn ends this long after its take, on the wall clock, a holder's
// sleep included: other machines wait on it.
const TURN_MAX_MS = 3 * 60 * 60 * 1000;
// Age ceiling after which an uncleaned worktree lock is treated as stale even if PID/boot checks cannot prove it dead.
const WORKTREE_LOCK_MAX_AGE_MS = TURN_MAX_MS * 2;
const USAGE = "usage: worktree-lock.cjs [--ref-transaction]";

function readEnvCaseInsensitive(env, name) {
  if (!env) return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

const BOOT_ID = "/proc/sys/kernel/random/boot_id";
const BOOT_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** What /proc gives where it is missing or locked down: nothing to prove a process gone by, so leases only lapse. */
const NO_PROC = new Set(["ENOENT", "EACCES", "EPERM"]);

/**
 * This hostname, kernel boot and PID namespace, or null when /proc cannot tell the last two, including a boot id that
 * is not one. A process id recorded under another one says nothing about this one: two machines can share a hostname,
 * a clone and a namespace's inode number.
 */
function processHost() {
  try {
    const boot = fs.readFileSync(BOOT_ID, "utf8").trim();
    if (!BOOT_UUID.test(boot)) return null;
    return `${os.hostname()} ${boot} ${fs.readlinkSync("/proc/self/ns/pid")}`;
  } catch (error) {
    if (NO_PROC.has(error?.code)) return null;
    throw error;
  }
}

/**
 * Boot-scoped host identity for dirty checkout markers, or null when the OS cannot provide one.
 * Never falls back to bare hostname so a reboot or another host never passes as this boot.
 */
function dirtyMarkerHost({
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass platform.
  platform = process.platform,
  hostname = os.hostname,
  readLinuxHost = processHost,
  spawn = spawnSync,
} = {}) {
  if (platform === "linux") return readLinuxHost();
  if (platform === "darwin") {
    const result = spawn("sysctl", ["-n", "kern.boottime"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) return null;
    const match = /\bsec\s*=\s*(\d+)/.exec(result.stdout ?? "");
    return match ? `darwin:${hostname()}:${match[1]}` : null;
  }
  return null;
}

/** OS-level start-time token for `pid` (Linux /proc/<pid>/stat field 22; macOS ps lstart in UTC), or null. */
function readProcessStarted(
  pid,
  {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass platform.
    platform = process.platform,
    readFileSync = fs.readFileSync,
    spawn = spawnSync,
  } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) return null;
      const fields = stat
        .slice(close + 1)
        .trim()
        .split(/\s+/);
      const started = fields[19];
      return started && /^\d+$/.test(started) ? started : null;
    } catch (error) {
      if (NO_PROC.has(error?.code) || error?.code === "ESRCH") return null;
      throw error;
    }
  }
  if (platform === "darwin") {
    const result = spawn("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      timeout: 5000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) return null;
    const started = (result.stdout ?? "").trim();
    return started.length > 0 ? started : null;
  }
  return null;
}

function worktreeGitDir(cwd, env = process.env) {
  const fromEnv = readEnvCaseInsensitive(env, "GIT_DIR");
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return path.resolve(cwd, fromEnv.trim());
  }
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-dir"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result.status === 0 ? result.stdout.trim() || null : null;
}

function worktreeLockPath(cwd, env = process.env) {
  const gitDir = worktreeGitDir(cwd, env);
  return gitDir ? path.join(gitDir, WORKTREE_LOCK_FILE) : null;
}

function worktreeLockCheckPath(lockPath) {
  return path.join(path.dirname(lockPath), WORKTREE_LOCK_CHECK_FILE);
}

// The copy goes first: once the lock is gone, the next lander may write its own copy.
function removeWorktreeLock(lockPath) {
  fs.rmSync(worktreeLockCheckPath(lockPath), { force: true });
  fs.rmSync(lockPath, { force: true });
}

function removeWorktreeLockIfTokenMatches(lockPath, token) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.token !== token) return;
  } catch {
    return;
  }
  removeWorktreeLock(lockPath);
}

function defaultProbePid(pid) {
  try {
    // oxlint-disable-next-line t3code/no-raw-process-probe -- standalone CommonJS hook script without package imports
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    if (error?.code === "ESRCH") return "gone";
    if (error?.code === "EPERM") return "eperm";
    throw error;
  }
}

// .vite-hooks/check-landing-lock finds the lander's token by this layout, so every lock write goes through here.
function serializeLock(marker) {
  return `${JSON.stringify(marker, null, 2)}\n`;
}

function formatWorktreeLockError(marker) {
  const branchLabel = marker.branch ? `branch ${marker.branch}` : "detached HEAD";
  const headLabel = typeof marker.head === "string" ? marker.head.slice(0, 12) : "unknown";
  return `landing turn: refusing to modify worktree while a landing is active (pid ${marker.pid}, ${branchLabel}, head ${headLabel}, started ${marker.startedAt}). Wait for the landing to finish or stop it before committing or moving HEAD. If its rebase was left stopped on a conflicted hook, \`git -c core.hooksPath=/dev/null rebase --abort\` undoes it.`;
}

/**
 * Inspects a worktree's active-landing lock marker, automatically removing stale markers left behind by crashed,
 * killed, recycled, rebooted, or expired landers so a worktree is never permanently wedged.
 */
function inspectWorktreeLock({
  cwd,
  env = process.env,
  now = Date.now,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone CommonJS hook script; tests pass platform
  platform = process.platform,
  readHost,
  readStarted,
  probePid = defaultProbePid,
}) {
  const lockPath = worktreeLockPath(cwd, env);
  if (!lockPath) return { locked: false, lockPath: null };
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { locked: false, lockPath };
    throw error;
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    removeWorktreeLock(lockPath);
    return { locked: false, lockPath, clearedStale: "corrupt" };
  }
  if (
    !marker ||
    typeof marker !== "object" ||
    !Number.isInteger(marker.pid) ||
    marker.pid <= 0 ||
    typeof marker.token !== "string" ||
    marker.token.length === 0
  ) {
    removeWorktreeLock(lockPath);
    return { locked: false, lockPath, clearedStale: "corrupt" };
  }
  const envToken = readEnvCaseInsensitive(env, ACTIVE_TOKEN_ENV);
  if (typeof envToken === "string" && envToken.length > 0 && envToken === marker.token) {
    return { locked: false, lockPath, self: true, marker };
  }
  const startedMs = typeof marker.startedAt === "string" ? Date.parse(marker.startedAt) : NaN;
  const hasUpdatedAt = marker.updatedAt !== undefined;
  const updatedMs = typeof marker.updatedAt === "string" ? Date.parse(marker.updatedAt) : NaN;
  const activeAtMs = hasUpdatedAt
    ? Number.isFinite(updatedMs)
      ? Math.max(startedMs, updatedMs)
      : NaN
    : startedMs;
  if (
    !Number.isFinite(startedMs) ||
    !Number.isFinite(activeAtMs) ||
    now() - activeAtMs > WORKTREE_LOCK_MAX_AGE_MS
  ) {
    removeWorktreeLockIfTokenMatches(lockPath, marker.token);
    return { locked: false, lockPath, clearedStale: "expired" };
  }
  const here = (readHost ?? (() => dirtyMarkerHost({ platform })))();
  if (
    here !== null &&
    marker.hostScoped === true &&
    typeof marker.host === "string" &&
    marker.host !== here
  ) {
    removeWorktreeLockIfTokenMatches(lockPath, marker.token);
    return { locked: false, lockPath, clearedStale: "host-changed" };
  }
  const state = probePid(marker.pid);
  if (state === "gone") {
    removeWorktreeLockIfTokenMatches(lockPath, marker.token);
    return { locked: false, lockPath, clearedStale: "dead-pid" };
  }
  if (
    (platform === "linux" || platform === "darwin") &&
    typeof marker.started === "string" &&
    marker.started.length > 0
  ) {
    const currentStarted = (readStarted ?? ((pid) => readProcessStarted(pid, { platform })))(
      marker.pid,
    );
    if (currentStarted !== null && currentStarted !== marker.started) {
      removeWorktreeLockIfTokenMatches(lockPath, marker.token);
      return { locked: false, lockPath, clearedStale: "pid-reused" };
    }
  }
  return { locked: true, lockPath, marker };
}

function isZeroOid(value) {
  return typeof value === "string" && ZERO_OID_RE.test(value);
}

function resolveCommonGitDir(cwd, gitDir, env = process.env) {
  const fromEnv = readEnvCaseInsensitive(env, "GIT_COMMON_DIR");
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return path.resolve(cwd, fromEnv.trim());
  }
  if (!gitDir) return null;
  try {
    const rel = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (rel) return path.resolve(gitDir, rel);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return gitDir;
}

function isFilesRefBackend(gitDir, commonDir) {
  if (!gitDir) return false;
  if (fs.existsSync(path.join(gitDir, "reftable"))) return false;
  if (commonDir && fs.existsSync(path.join(commonDir, "reftable"))) return false;
  return true;
}

function readPackedRef(commonDir, refName) {
  if (!commonDir || !refName) return null;
  let content;
  try {
    content = fs.readFileSync(path.join(commonDir, "packed-refs"), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  for (const line of content.split(/\r?\n/)) {
    if (!line || line[0] === "#" || line[0] === "^") continue;
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    if (line.slice(space + 1) === refName) {
      const oid = line.slice(0, space);
      return OBJECT_ID.test(oid) ? oid : null;
    }
  }
  return null;
}

function readRefOid(commonDir, refName) {
  if (!commonDir || !refName) return null;
  try {
    const loose = fs.readFileSync(path.join(commonDir, refName), "utf8").trim();
    if (OBJECT_ID.test(loose)) return loose;
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "EISDIR") throw error;
  }
  return readPackedRef(commonDir, refName);
}

function parseRefTransactionEntries(stdin) {
  if (typeof stdin !== "string" || stdin.trim().length === 0) return [];
  const entries = [];
  for (const line of stdin.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 3) {
      entries.push({ oldOid: parts[0], newOid: parts[1], ref: parts[2] });
    } else if (parts.length > 0) {
      entries.push({ oldOid: null, newOid: null, ref: parts.at(-1) });
    }
  }
  return entries;
}

// An older git, such as 2.43, never passes a symbolic HEAD change to this hook, so `git checkout -b` gets through;
// runLanding compares the branch as well as the commit, so it stops with head-moved instead of rebasing the new branch.
function refTransactionTargetsLockedWorktree(entries, marker, context = {}) {
  const { gitDir = null, commonDir = null } = context;
  const filesBackend = isFilesRefBackend(gitDir, commonDir);
  const lockedBranchRef =
    typeof marker?.branch === "string" && marker.branch.length > 0
      ? `refs/heads/${marker.branch}`
      : null;
  const lockedHead =
    typeof marker?.head === "string" && OBJECT_ID.test(marker.head) ? marker.head : null;

  for (const rawEntry of entries) {
    const entry =
      typeof rawEntry === "string" ? { oldOid: null, newOid: null, ref: rawEntry } : rawEntry;
    if (!entry || !entry.ref) continue;
    if (entry.ref === "HEAD") {
      // `git worktree add` from a locked checkout fires `reference-transaction prepared` with the
      // invoking checkout's GIT_DIR and `0000... <target> HEAD`, locking only the new worktree's
      // HEAD.lock. On the `files` backend, any real mutation to the locked worktree's own HEAD
      // holds `<gitDir>/HEAD.lock` during `prepared`.
      if (
        filesBackend &&
        isZeroOid(entry.oldOid) &&
        !fs.existsSync(path.join(gitDir, "HEAD.lock"))
      ) {
        continue;
      }
      return true;
    }
    if (lockedBranchRef && entry.ref === lockedBranchRef) {
      // Allow no-op `git pack-refs --all` / `git gc` packing and loose-ref pruning for the locked
      // branch while still rejecting real branch deletions or moves.
      if (filesBackend && commonDir && lockedHead) {
        const packedRefsLockExists = fs.existsSync(path.join(commonDir, "packed-refs.lock"));
        if (
          isZeroOid(entry.oldOid) &&
          entry.newOid === lockedHead &&
          (packedRefsLockExists || readRefOid(commonDir, lockedBranchRef) === lockedHead)
        ) {
          continue;
        }
        if (
          entry.oldOid === lockedHead &&
          isZeroOid(entry.newOid) &&
          !packedRefsLockExists &&
          readPackedRef(commonDir, lockedBranchRef) === lockedHead
        ) {
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

function checkWorktreeLock({
  cwd,
  env = process.env,
  refTransaction = false,
  stdin = "",
  ...rest
}) {
  const state = inspectWorktreeLock({ cwd, env, ...rest });
  if (!state.locked) return { ok: true, ...state };
  if (refTransaction) {
    const entries = parseRefTransactionEntries(stdin);
    const gitDir = state.lockPath ? path.dirname(state.lockPath) : null;
    const commonDir = resolveCommonGitDir(cwd, gitDir, env);
    if (!refTransactionTargetsLockedWorktree(entries, state.marker, { gitDir, commonDir })) {
      return { ok: true, ...state, ignoredRefs: entries.map((entry) => entry.ref) };
    }
  }
  throw new Error(formatWorktreeLockError(state.marker));
}

/** The hooks' command: 0 when git may go on, 1 while a landing holds this worktree. */
function main(argv, { cwd = process.cwd(), env = process.env, stdin } = {}) {
  const refTransaction = argv[0] === "--ref-transaction";
  if (argv.length > (refTransaction ? 1 : 0)) {
    console.error(USAGE);
    return 2;
  }
  const refInput = stdin ?? (refTransaction ? fs.readFileSync(0, "utf8") : "");
  try {
    checkWorktreeLock({ cwd, env, refTransaction, stdin: refInput });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  ACTIVE_TOKEN_ENV,
  BOOT_ID,
  OBJECT_ID,
  TURN_MAX_MS,
  WORKTREE_LOCK_FILE,
  WORKTREE_LOCK_MAX_AGE_MS,
  checkWorktreeLock,
  dirtyMarkerHost,
  formatWorktreeLockError,
  inspectWorktreeLock,
  main,
  parseRefTransactionEntries,
  processHost,
  readEnvCaseInsensitive,
  readProcessStarted,
  refTransactionTargetsLockedWorktree,
  removeWorktreeLockIfTokenMatches,
  serializeLock,
  worktreeLockCheckPath,
  worktreeLockPath,
};
