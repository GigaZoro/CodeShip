// Runs in the submitting clone and on an SSH host which may still have an older main checkout.
// Both paths use Git's worktree inventory under the same per-clone lock.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { REAL_HISTORY_ENV } = require("./git-history.cjs");
const { GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");
const { TURN_MAX_MS, WORKTREE_LOCK_FILE } = require("./worktree-lock.cjs");

const REMOTE_RUN_PREFIX = "t3-remote-land-";
const REMOTE_RUN_NAME_RE = /^t3-remote-land-[A-Za-z0-9-]+$/;
const UUID_BRANCH = /^remote-land-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OLD_RUN = /^t3-remote-land-[A-Za-z0-9._-]{6}$/;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REMOTE_RUN_KEEP_MS = 2 * 24 * 60 * 60 * 1000;
const REMOTE_RUN_STARTUP_GRACE_MS = 60_000;
const REMOTE_RUN_DIR_ENV = "T3_LANDING_REMOTE_RUN_DIR";
const ORPHAN_GRACE_MS = 5 * 60_000;
const GIT_TIMEOUT_MS = 15_000;
const LOCK_WAIT_MS = 15_000;
// Deleting any ref, a worktree's own included, locks the packed-refs file all worktrees share. Git waits one second
// for it by default, and a fetch, gc or branch deletion in another worktree can hold it longer.
const PACKED_REFS_WAIT_MS = 30_000;
const SQLITE_BUSY = 5;
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_PRESERVED = 2;
// Written once a run's own cleanup has removed its checkout and refs.
const CLEANED_FILE = "cleaned";
const RUN_FILES = new Set([
  "pid",
  "pid.launch.tmp",
  "pid.run.tmp",
  "meta.json",
  "meta.json.tmp",
  "out.log",
  "err.log",
  "exit",
  "exit.tmp",
  "rebased",
  "rebased.tmp",
  CLEANED_FILE,
]);

function isRemoteLandingWorktree(worktree) {
  const parent = path.basename(path.dirname(worktree));
  const name = path.basename(worktree);
  if (name === "worktree") return OLD_RUN.test(parent) || REMOTE_RUN_NAME_RE.test(parent);
  return REMOTE_RUN_NAME_RE.test(parent) && parent === `t3-${name}`;
}

function warnLanding(message) {
  process.stderr.write(`landing: could not ${message}\n`);
}

function runGit(cwd, args, { packedRefsWaitMs = 0 } = {}) {
  const config = packedRefsWaitMs ? ["-c", `core.packedRefsTimeout=${packedRefsWaitMs}`] : [];
  const result = spawnSync("git", ["-C", cwd, ...config, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...REAL_HISTORY_ENV, GIT_OPTIONAL_LOCKS: "0" },
    timeout: GIT_TIMEOUT_MS + packedRefsWaitMs,
    killSignal: "SIGKILL",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr:
      result.error?.message || result.stderr?.trim() || result.signal || `exit ${result.status}`,
  };
}

function checkedGit(execGit, cwd, args, action) {
  const result = execGit(cwd, args);
  if (!result.ok) throw new Error(`${action}: ${result.stderr}`);
  return result.stdout;
}

function commonDir(repo, execGit) {
  return fs.realpathSync.native(
    checkedGit(
      execGit,
      repo,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      "locate Git directory",
    ).trimEnd(),
  );
}

function acquireCleanupLock(common, { waitMs = 0 } = {}) {
  const { DatabaseSync } = require("node:sqlite");
  const dir = path.join(common, "t3-landing");
  fs.mkdirSync(dir, { recursive: true });
  // The kernel drops the lock even if the wrapper or sweep is killed.
  const db = new DatabaseSync(path.join(dir, "remote-cleanup.lock"));
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}; BEGIN EXCLUSIVE;`);
    return db;
  } catch (error) {
    db.close();
    if ((error.errcode & 0xff) === SQLITE_BUSY) return null;
    throw error;
  }
}

function releaseCleanupLock(db) {
  db.close();
}

function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function readFile(file) {
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile()) throw new Error(`expected a regular file at ${file}`);
  return fs.readFileSync(file, "utf8");
}

function entries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function writeRunMeta({ remoteDir, runDir, branch, tmpRef, tip }) {
  const meta = {
    common: commonDir(remoteDir, runGit),
    branch,
    tmpRef,
    tip,
  };
  const file = path.join(runDir, "meta.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(meta), { flag: "wx" });
  fs.renameSync(`${file}.tmp`, file);
}

function readRunMeta(runDir, common, branch) {
  const raw = readFile(path.join(runDir, "meta.json"));
  if (raw === null) return null;
  const meta = JSON.parse(raw);
  // Never use a file found in a temp directory to choose a repository, a checkout or a ref.
  if (
    meta?.common !== common ||
    meta.branch !== branch ||
    meta.tmpRef !== `refs/tmp/${branch}` ||
    (meta.tip !== undefined && !OBJECT_ID.test(meta.tip))
  )
    return false;
  return meta;
}

// The worker records each head its own rebase creates, so cleanup can tell that commit from someone else's.
function recordRebasedHead(runDir, head) {
  if (!OBJECT_ID.test(head)) throw new Error(`rebased head is not an object id: ${head}`);
  const file = path.join(runDir, "rebased");
  fs.writeFileSync(`${file}.tmp`, head);
  fs.renameSync(`${file}.tmp`, file);
}

function readRebasedHead(runDir) {
  const file = path.join(runDir, "rebased");
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile()) return false;
  const raw = fs.readFileSync(file, "utf8");
  return OBJECT_ID.test(raw) ? raw : false;
}

function removeRunDirSafe(runDir) {
  const dir = stat(runDir);
  if (!dir) return EXIT_OK;
  if (!dir.isDirectory()) return EXIT_PRESERVED;
  const files = entries(runDir);
  if (files.some((file) => !file.isFile() || !RUN_FILES.has(file.name))) return EXIT_PRESERVED;
  // A late writer must make rmdir fail, never lose its files to a recursive removal.
  try {
    for (const { name } of files) fs.unlinkSync(path.join(runDir, name));
    fs.rmdirSync(runDir);
    return EXIT_OK;
  } catch (error) {
    if (error.code === "ENOENT" && !stat(runDir)) return EXIT_OK;
    throw new Error(`remove remote run folder ${runDir}: ${error.message}`, { cause: error });
  }
}

function running(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    // oxlint-disable-next-line t3code/no-raw-process-probe -- remote bootstrap runs before packages exist.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function pastLogWindow(lastWrite, now) {
  return now - lastWrite > REMOTE_RUN_KEEP_MS;
}

function runState(runDir, now) {
  const dir = stat(runDir);
  if (!dir) return { expired: true };
  if (!dir.isDirectory()) return { live: true };
  const pid = readFile(path.join(runDir, "pid"));
  const logs = ["exit", "out.log", "err.log"].map((name) => stat(path.join(runDir, name)));
  const latest = Math.max(dir.mtimeMs, ...logs.map((log) => log?.mtimeMs ?? 0));
  if (!logs[0]) {
    if (pid !== null) {
      if (running(Number(pid))) return { live: true, wrapper: true, pid: pid.trim(), latest };
    } else {
      // An old mktemp run has no PID or logs. A new wrapper writes its PID just after mkdir.
      const grace = logs.some(Boolean) ? REMOTE_RUN_STARTUP_GRACE_MS : TURN_MAX_MS;
      if (now - latest < grace) return { live: true, latest };
    }
  }
  return { expired: !logs.some(Boolean) || pastLogWindow(latest, now), latest };
}

// Another local account can create a lookalike folder in a shared /tmp: only this user's own folder speaks for a run.
function ownedRunDir(info) {
  if (typeof process.getuid !== "function") return true;
  return info.uid === process.getuid() && (info.mode & 0o002) === 0;
}

function listWorktreesPorcelain(repo, { execGit = runGit } = {}) {
  const output = checkedGit(
    execGit,
    repo,
    ["worktree", "list", "--porcelain", "-z"],
    "list worktrees",
  );
  const byWtPath = new Map();
  const checkedOutBranches = new Set();
  for (const block of output.split("\0\0")) {
    if (!block) continue;
    const fields = block.split("\0");
    const field = (prefix) => fields.find((line) => line.startsWith(prefix))?.slice(prefix.length);
    const wt = field("worktree ");
    if (!wt) throw new Error("read worktree identity");
    const branch = field("branch refs/heads/");
    if (branch) checkedOutBranches.add(branch);
    const key = path.resolve(wt);
    if (byWtPath.has(key)) throw new Error(`disambiguate worktree ${wt}`);
    byWtPath.set(key, { branch, oid: field("HEAD ") });
  }
  return { byWtPath, checkedOutBranches };
}

function listRefs(repo, execGit, ...patterns) {
  const output = checkedGit(
    execGit,
    repo,
    ["for-each-ref", "--format=%(refname) %(objectname) %(symref)", "--", ...patterns],
    "list remote landing refs",
  );
  const refs = new Map();
  for (const line of output.split("\n")) {
    if (!line) continue;
    const [name, oid, symref] = line.split(" ");
    refs.set(name, !symref && OBJECT_ID.test(oid) ? oid : null);
  }
  return refs;
}

function onMain(ctx, oid) {
  if (!oid || !ctx.refs.get("refs/remotes/origin/main")) return false;
  const result = ctx.execGit(ctx.repo, [
    "merge-base",
    "--is-ancestor",
    oid,
    "refs/remotes/origin/main",
  ]);
  if (result.ok) return true;
  if (result.status === 1) return false;
  throw new Error(`check ancestry of ${oid}: ${result.stderr}`);
}

function deleteRefChecked(repo, ref, { expectedOid, checkedOutBranches, execGit = runGit }) {
  const branch = ref.startsWith("refs/heads/") && ref.slice("refs/heads/".length);
  if (branch && (!checkedOutBranches || checkedOutBranches.has(branch))) {
    return { ok: true, status: "preserved-checked-out" };
  }
  if (!OBJECT_ID.test(expectedOid)) return { ok: true, status: "preserved-changed" };
  const result = execGit(repo, ["update-ref", "--no-deref", "-d", ref, expectedOid], {
    packedRefsWaitMs: PACKED_REFS_WAIT_MS,
  });
  if (result.ok) return { ok: true, status: "removed" };
  let after;
  try {
    after = listRefs(repo, execGit, ref);
  } catch (error) {
    throw new Error(`verify ${ref} after delete failure (${result.stderr}): ${error.message}`, {
      cause: error,
    });
  }
  if (!after.has(ref)) return { ok: true, status: "removed" };
  if (after.get(ref) !== expectedOid) return { ok: true, status: "preserved-changed" };
  throw new Error(`delete ${ref}: ${result.stderr}`);
}

// No timestamp is available for an individual reftable ref. A missing timestamp proves no age.
function isFreshRef(common, ref, now, grace, packed = stat(path.join(common, "packed-refs"))) {
  if (stat(path.join(common, "reftable"))) return true;
  const info = stat(path.join(common, ref)) ?? packed;
  return !info?.isFile() || now - info.mtimeMs < grace;
}

function dropRefs(ctx, branch) {
  const head = `refs/heads/${branch}`;
  const tmp = `refs/tmp/${branch}`;
  // Git may have moved the checkout while the sweep ran. Include the main worktree and reftable repos.
  if (ctx.refs.has(head)) {
    ctx.holders ??= listWorktreesPorcelain(ctx.repo, ctx).checkedOutBranches;
    if (ctx.holders.has(branch)) return EXIT_PRESERVED;
  }
  for (const ref of [head, tmp]) {
    if (!ctx.refs.has(ref)) continue;
    const result = deleteRefChecked(ctx.repo, ref, {
      expectedOid: ctx.refs.get(ref),
      checkedOutBranches: ctx.holders,
      execGit: ctx.execGit,
    });
    if (result.status !== "removed") return EXIT_PRESERVED;
    ctx.refs.delete(ref);
  }
  return EXIT_OK;
}

// Git writes an initialization lock before it finishes writing the path back to the checkout.
// Only the UUID-based layout identifies a run if that write was interrupted.
function registrations(common) {
  const byPath = new Map();
  const partial = new Map();
  const root = path.join(common, "worktrees");
  for (const item of entries(root)) {
    if (!item.isDirectory()) continue;
    const dir = path.join(root, item.name);
    const backlink = readFile(path.join(dir, "gitdir"));
    if (!backlink?.endsWith("\n")) {
      if (UUID_BRANCH.test(item.name)) partial.set(item.name, dir);
      continue;
    }
    const file = path.resolve(dir, backlink.trimEnd());
    if (path.basename(file) !== ".git") continue;
    const wt = path.dirname(file);
    if (!isRemoteLandingWorktree(wt)) continue;
    if (byPath.has(wt)) throw new Error(`disambiguate registration for ${wt}`);
    byPath.set(wt, dir);
  }
  return { byPath, partial };
}

function oldInitialization(entry, now) {
  const cutoff = now - REMOTE_RUN_STARTUP_GRACE_MS;
  return (
    stat(entry)?.mtimeMs < cutoff &&
    entries(entry).every(({ name }) => stat(path.join(entry, name))?.mtimeMs < cutoff)
  );
}

const UNFINISHED_REGISTRATION = "Git did not finish registering its checkout";

function removePartial(entry, now) {
  // A normal lock (including an empty one) on a completed checkout belongs to the user.
  const lock = readFile(path.join(entry, "locked"));
  if (lock === null || !"initializing\n".startsWith(lock) || !oldInitialization(entry, now))
    return false;
  const files = entries(entry);
  if (files.some((file) => !file.isFile() || !["locked", "gitdir"].includes(file.name)))
    return false;
  if (readFile(path.join(entry, "gitdir"))?.endsWith("\n")) return false;
  for (const { name } of files) fs.unlinkSync(path.join(entry, name));
  fs.rmdirSync(entry);
  return true;
}

function checkoutBusy(entry, now) {
  const marker = readFile(path.join(entry, WORKTREE_LOCK_FILE));
  if (marker !== null && running(JSON.parse(marker)?.pid)) return true;
  const lock = readFile(path.join(entry, "locked"));
  return lock !== null && (lock.trimEnd() !== "initializing" || !oldInitialization(entry, now));
}

// Removes a run's own unchanged checkout and returns null, or returns why it stays.
function removeCheckout(ctx, wt, branch, oid) {
  const entry = ctx.registrations.byPath.get(wt);
  const known = ctx.worktrees.byWtPath.get(wt);
  if (!entry || !known) return "its checkout is not registered in this clone";
  if (known.branch !== branch) return `its checkout is no longer on ${branch}`;
  if (!oid || known.oid !== oid) return "its branch was deleted or moved away from its checkout";
  if (wt === ctx.self) return "this process runs in its checkout";
  if (checkoutBusy(entry, ctx.now)) return "its checkout is locked or in use";
  const present = stat(wt);
  if (present) {
    const replaced = "its checkout is not the one this clone registered";
    if (!present.isDirectory()) return replaced;
    const pointer = path.join(wt, ".git");
    if (!stat(pointer)?.isFile()) return replaced;
    const target = /^gitdir: (.+)$/.exec(readFile(pointer).trimEnd());
    if (!target || path.resolve(wt, target[1]) !== entry) return replaced;
    const status = checkedGit(
      ctx.execGit,
      wt,
      [
        "status",
        "--porcelain",
        "--untracked-files=normal",
        ...(!ctx.finishing ? ["--ignored=matching"] : []),
      ],
      "inspect remote checkout",
    );
    if (status) return "its checkout has changes or files its landing did not commit";
  }
  // With the parent folder gone, Git for Windows finds a checkout only by the slashes it lists.
  const listed = wt.split(path.sep).join("/");
  // Re-read both sides after the status check. A different checkout can reuse an admin name.
  const changed = "its checkout changed during the cleanup";
  const back = readFile(path.join(entry, "gitdir"));
  if (!back || path.resolve(entry, back.trimEnd()) !== path.join(wt, ".git")) return changed;
  const current = listWorktreesPorcelain(ctx.repo, ctx).byWtPath.get(wt);
  if (current?.branch !== branch || current.oid !== oid || checkoutBusy(entry, ctx.now))
    return changed;
  if (readFile(path.join(entry, "locked")) !== null) {
    checkedGit(
      ctx.execGit,
      ctx.repo,
      ["worktree", "unlock", "--", listed],
      "unlock stale initialization",
    );
  }
  // Git checks for edits again, refuses locked worktrees and removes just this registration.
  checkedGit(
    ctx.execGit,
    ctx.repo,
    ["worktree", "remove", "--", listed],
    `remove remote checkout ${wt}`,
  );
  ctx.holders = undefined;
  return null;
}

function collectRuns(ctx, bases) {
  const runs = new Set();
  for (const wt of ctx.registrations.byPath.keys()) {
    const run = path.dirname(wt);
    if (bases.has(path.dirname(run))) runs.add(run);
  }
  for (const base of bases) {
    for (const item of entries(base)) {
      if (!item.isDirectory() || !REMOTE_RUN_NAME_RE.test(item.name)) continue;
      runs.add(path.join(base, item.name));
    }
  }
  return runs;
}

// A sweep names each run of this clone it keeps past the log window, so a person reclaims it.
function warnKept(ctx, run, why, lastWrite) {
  if (ctx.direct || !pastLogWindow(lastWrite, ctx.now)) return;
  const days = REMOTE_RUN_KEEP_MS / 86_400_000;
  ctx.warn(
    `clean remote run ${run}: ${why}; kept for over ${days} days, inspect it and remove it by hand`,
  );
}

function cleanRun(ctx, runDir, { branch: requested, tmpRef, tip, removeRunDir } = {}) {
  const name = path.basename(runDir);
  const derived = name.slice("t3-".length);
  const legacyWt = path.join(runDir, "worktree");
  const legacy = ctx.worktrees.byWtPath.get(legacyWt);
  const branch = OLD_RUN.test(name) && legacy ? legacy.branch : derived;
  ctx.protected.add(derived);
  if (legacy?.branch) ctx.protected.add(legacy.branch);
  if (name === ctx.selfRunName) return EXIT_PRESERVED;

  const { byPath, partial: partials } = ctx.registrations;
  const entry = byPath.get(path.join(runDir, derived)) ?? byPath.get(legacyWt);
  const dirInfo = stat(runDir);
  // Every way to keep the run goes through `keep`, so none is silent. A folder that nothing in this clone or its own
  // record ties to this clone is another clone's to report.
  let ours = Boolean(entry) && (UUID_BRANCH.test(derived) || OLD_RUN.test(name));
  let lastWrite = (dirInfo ?? (entry && stat(entry)))?.mtimeMs;
  const keep = (why) => {
    if (ours) warnKept(ctx, runDir, why, lastWrite);
    return EXIT_PRESERVED;
  };
  if (
    !branch ||
    (!UUID_BRANCH.test(branch) && !requested) ||
    (requested && requested !== branch) ||
    (tmpRef && tmpRef !== `refs/tmp/${branch}`)
  )
    return keep("its checkout is not on a remote landing branch");
  // Ownership comes before any read inside the folder: another account's files must not fail or steer the sweep.
  if (dirInfo && (!dirInfo.isDirectory() || !ownedRunDir(dirInfo)))
    return keep("its folder is not one only this account can write");
  const headRef = `refs/heads/${branch}`;
  const stagedRef = `refs/tmp/${branch}`;
  const partial = partials.get(branch);
  ours ||= ctx.refs.has(headRef) || ctx.refs.has(stagedRef) || Boolean(partial);
  const state = runState(runDir, ctx.now);
  lastWrite = state.latest ?? lastWrite;
  if (state.live && (!ctx.direct || (!ctx.finishing && state.wrapper)))
    return keep(`process ${state.pid} from its pid file still runs`);
  const meta = readRunMeta(runDir, ctx.common, branch);
  ours ||= Boolean(meta);
  if (meta === false || (tip && meta?.tip && tip !== meta.tip))
    return keep("its meta.json does not describe this run");

  const wt = path.join(runDir, branch);
  const registered = byPath.has(wt);
  const known = registered || stat(wt);
  const old = byPath.has(legacyWt) || stat(legacyWt);
  if (legacy && legacy.branch !== branch) return keep("its checkout is on another branch");
  if (old && (known || meta)) return keep("it holds checkouts of two layouts");
  const head = ctx.refs.get(headRef);
  const tmp = ctx.refs.get(stagedRef);
  const expected = tip ?? meta?.tip ?? tmp;
  if (head === null || tmp === null || (tmp && expected !== tmp))
    return keep("its refs do not match the commit it was given");
  // Git itself must back the record with the run's registered checkout or staging ref; a folder alone never authorizes a delete.
  const rebased = (tip || meta?.tip) && (tmp || registered) ? readRebasedHead(runDir) : null;
  if (rebased === false) return keep("its rebased-head record is malformed");
  // The branch may hold the submitted tip or the run's own rebase of it; any other commit not on main is someone's work.
  if (head && head !== expected && head !== rebased && !onMain(ctx, head)) {
    return keep(`its branch holds ${head}, a commit the run did not record`);
  }
  if (partial) {
    if (known || old || !removePartial(partial, ctx.now)) return keep(UNFINISHED_REGISTRATION);
    partials.delete(branch);
  }
  const unrecorded = "nothing records the commit it was given";
  if (known || old) {
    const refused = removeCheckout(ctx, old ? legacyWt : wt, branch, head);
    if (refused) return keep(refused);
  } else if (!meta && !requested) {
    // Unclaimed log-only folders include a stop that arrived before its launch.
    if (!state.expired || !ctx.sweepOldLogs || head || tmp || !stat(path.join(runDir, "exit"))) {
      return keep(unrecorded);
    }
    return removeRunDirSafe(runDir);
  }
  if ((head || tmp) && !known && !old && !tip && !meta?.tip) return keep(unrecorded);
  if (dropRefs(ctx, branch) !== EXIT_OK)
    return keep("another worktree holds its branch, or its refs just changed");
  if (ctx.finishing && dirInfo) fs.writeFileSync(path.join(runDir, CLEANED_FILE), "");
  if (!(ctx.direct ? removeRunDir : state.expired)) return EXIT_OK;
  return removeRunDirSafe(runDir) === EXIT_OK
    ? EXIT_OK
    : keep("its folder holds files no landing writes");
}

function sweepOrphans(ctx) {
  // A ref deletion can rewrite packed-refs. Snapshot its time before the first orphan is removed.
  const packed = stat(path.join(ctx.common, "packed-refs")) ?? null;
  const fresh = (ref) => isFreshRef(ctx.common, ref, ctx.now, ORPHAN_GRACE_MS, packed);
  const candidates = new Set();
  for (const ref of ctx.refs.keys()) {
    const branch = ref.split("/").at(-1);
    if (UUID_BRANCH.test(branch)) candidates.add(branch);
  }
  for (const branch of candidates) {
    if (ctx.protected.has(branch) || ctx.worktrees.checkedOutBranches.has(branch)) continue;
    const head = `refs/heads/${branch}`;
    const tmp = `refs/tmp/${branch}`;
    if ((ctx.refs.has(head) && fresh(head)) || (ctx.refs.has(tmp) && fresh(tmp))) continue;
    const oid = ctx.refs.get(head);
    const staged = ctx.refs.get(tmp);
    if (oid === null || staged === null) continue;
    if (oid && oid !== staged && !onMain(ctx, oid)) continue;
    dropRefs(ctx, branch);
  }
}

function sweep(ctx, tmpDirs) {
  const bases = new Set(
    tmpDirs.filter((dir) => stat(dir)).map((dir) => fs.realpathSync.native(dir)),
  );
  let result = EXIT_OK;
  for (const run of collectRuns(ctx, bases)) {
    try {
      cleanRun(ctx, run);
    } catch (error) {
      ctx.warn(`clean remote run ${run}: ${error.message}`);
      result = EXIT_FAILED;
    }
  }
  for (const [branch, entry] of ctx.registrations.partial) {
    if (ctx.protected.has(branch) || removePartial(entry, ctx.now)) continue;
    ctx.protected.add(branch);
    warnKept(ctx, entry, UNFINISHED_REGISTRATION, stat(entry)?.mtimeMs);
  }
  sweepOrphans(ctx);
  return result;
}

function cleanup(options) {
  const { cwd, remoteDir, runDir, now = Date.now, execGit = runGit, warn = warnLanding } = options;
  const repo = remoteDir || cwd;
  const direct = Boolean(runDir);
  if (!repo) {
    warn("verify remote worktree locks: repository path unavailable");
    return EXIT_FAILED;
  }
  try {
    const common = commonDir(repo, execGit);
    const lock = acquireCleanupLock(common, { waitMs: direct ? LOCK_WAIT_MS : 0 });
    if (!lock) {
      if (!direct) return EXIT_OK;
      throw new Error("acquire remote cleanup lock");
    }
    try {
      const ctx = {
        repo,
        common,
        execGit,
        warn,
        direct,
        now: now(),
        finishing: direct && !options.removeRunDir,
        selfRunName: options.selfRunName,
        self: cwd ? fs.realpathSync.native(cwd) : undefined,
        sweepOldLogs: options.sweepOldLogs,
        registrations: registrations(common),
        worktrees: listWorktreesPorcelain(repo, { execGit }),
        refs: listRefs(
          repo,
          execGit,
          "refs/heads/remote-land-*",
          "refs/tmp/remote-land-*",
          "refs/remotes/origin/main",
        ),
        protected: new Set(),
      };
      if (direct) return cleanRun(ctx, runDir, options);
      // oxlint-disable-next-line t3code/no-global-process-runtime -- remote bootstrap runs without package imports.
      const roots = process.platform === "win32" ? [os.tmpdir()] : [os.tmpdir(), "/tmp"];
      return sweep(ctx, options.tmpDirs ?? roots);
    } finally {
      releaseCleanupLock(lock);
    }
  } catch (error) {
    warn(`clean remote landings in ${repo}: ${error.message}`);
    return EXIT_FAILED;
  }
}

function cli([mode, remoteDir, runDir, branch, tmpRef, tip]) {
  try {
    if (mode === "remove-dir") {
      // A run whose own cleanup did not finish left a checkout or refs: a later sweep needs its records to remove them.
      const unfinished =
        stat(path.join(runDir, "meta.json")) && !stat(path.join(runDir, CLEANED_FILE));
      return unfinished ? EXIT_PRESERVED : removeRunDirSafe(runDir);
    }
    if (mode === "init") {
      writeRunMeta({ remoteDir, runDir, branch, tmpRef, tip });
      return cleanup({
        remoteDir,
        tmpDirs: [path.dirname(runDir)],
        selfRunName: path.basename(runDir),
        sweepOldLogs: true,
      });
    }
    if (mode === "one" || mode === "stop-dead") {
      const root = fs.realpathSync.native(path.dirname(runDir));
      return cleanup({
        remoteDir,
        runDir: path.join(root, path.basename(runDir)),
        branch,
        tmpRef,
        tip,
        removeRunDir: mode === "stop-dead",
      });
    }
    throw new Error(`unknown remote cleanup mode ${mode}`);
  } catch (error) {
    warnLanding(error.message);
    return EXIT_FAILED;
  }
}

module.exports = {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_PRESERVED,
  PACKED_REFS_WAIT_MS,
  REMOTE_RUN_DIR_ENV,
  REMOTE_RUN_NAME_RE,
  REMOTE_RUN_PREFIX,
  REMOTE_RUN_STARTUP_GRACE_MS,
  acquireCleanupLock,
  releaseCleanupLock,
  cli,
  isRemoteLandingWorktree,
  isFreshRef,
  listWorktreesPorcelain,
  deleteRefChecked,
  recordRebasedHead,
  runGit,
  sweepRemoteLandings: cleanup,
  teardownRemoteRun: cleanup,
  writeRunMeta,
};
