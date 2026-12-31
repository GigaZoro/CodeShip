// The landing turn for origin's main. `land` rebases onto main and checks before it waits, then takes a lease on the
// remote (refs/heads/landing-lease/main) and renews it while it holds the turn, so a dead lander frees main within
// LEASE_TTL_MS; under the turn it checks again only if main moved. Main moves only in the atomic push that gives back
// the lander's lease commit. Others wait in a first-come, first-served queue; the pre-push hook (`verify`) checks too.
const LANDING_COMMANDS = ["land", "land-rebased"];
const REMOTE_WORKER_ENV = "T3_LANDING_REMOTE_WORKER";
const REMOTE_REVIEW_ENV = "T3_LANDING_REMOTE_REVIEW";

/**
 * Reports a landing that ended with `code`. The initiating host owns the command receipt, even when the worker dies
 * before printing a result.
 */
function reportLandingEnd(code, outcome) {
  if (code === 0 || process.env[REMOTE_WORKER_ENV] === "1") return;
  if (!LANDING_COMMANDS.includes(process.argv[2])) return;
  require("./required-operation.cjs").reportRequiredOutcome("landing", code, undefined, {
    outcome,
  });
}

if (require.main === module) {
  const wrongNode = require("./pinned-node.cjs").usePinnedNode();
  // Only a landing stops: it would fail part way, while a push hook or a status read on this Node can still answer.
  if (wrongNode !== null && LANDING_COMMANDS.includes(process.argv[2])) {
    console.error(`landing: ${wrongNode}`);
    reportLandingEnd(1);
    process.exit(1);
  }
}

const { execFile, spawn, spawnSync } = require("node:child_process");
const { isDeepStrictEqual, promisify } = require("node:util");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { isIP } = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { pathToFileURL } = require("node:url");
const zlib = require("node:zlib");
const {
  CHECKOUTS_FOLDER,
  DEFAULT_WARM_CHECKOUTS: KEPT_CHECKOUTS,
  WARM_CHECKOUTS_ENV,
  checkNicePrefix,
  CHECK_CPU_WEIGHTS,
  CPU_WEIGHTS_ENV,
  cpuWeightsActive,
  checkScopePrefix,
  parseCpuPressure,
  landingCheckoutsRoot,
  landingCheckPolicyProblem,
  landingCheckSlots,
  machineBudgetSlots,
  readMachineCheckPolicy,
} = require("../../packages/shared/src/machineCheckPolicy.ts");
const {
  claimWorkspaceCapacity,
  estimateCheckoutBytes,
  workspaceDemand,
} = require("../../packages/shared/src/workspaceCapacity.ts");
const { awakeNow } = require("./awake-clock.cjs");
const { TIMED_OUT_STATUS } = require("./bounded-git.cjs");
const { REAL_HISTORY_ENV, markedFiles } = require("./git-history.cjs");
const { GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");
const {
  REMOTE_FALLBACKS,
  checkFailureOf,
  failedChecksOf,
  landingPassed,
  recordLandingPass,
  startLandingRecord,
} = require("./landing-record.cjs");
const { parseTestFailures } = require("./check-test-failures.cjs");
const { checkReleaseNotes, readNotesAt } = require("./release-notes.cjs");
const { QUEUE_STALE_MS, createQueueWaiter, machineTag } = require("./lease-queue.cjs");
const { STOP_TREE_MS, endGroup, probeGroup, spawnChild, spawnTree } = require("./process-tree.cjs");
const {
  WindowsRunUnwanted,
  dispatchWindowsCheck,
  prePushWindowsCheckPlan,
  resolveGitHubToken,
  windowsCheckPassed,
} = require("./windows-check.cjs");
const {
  ACTIVE_TOKEN_ENV,
  OBJECT_ID,
  TURN_MAX_MS,
  WORKTREE_LOCK_FILE,
  dirtyMarkerHost,
  formatWorktreeLockError,
  inspectWorktreeLock,
  processHost,
  readEnvCaseInsensitive,
  readProcessStarted,
  removeWorktreeLockIfTokenMatches,
  serializeLock,
  worktreeLockCheckPath,
  worktreeLockPath,
} = require("./worktree-lock.cjs");
const {
  PACKED_REFS_WAIT_MS,
  REMOTE_RUN_DIR_ENV,
  REMOTE_RUN_NAME_RE,
  REMOTE_RUN_PREFIX,
  isRemoteLandingWorktree,
  recordRebasedHead,
  sweepRemoteLandings,
} = require("./remote-landing-cleanup.cjs");

// Read as this process loads, beside the requires above: the landing's rebase rewrites these files on disk.
const WORKTREE_LOCK_CHECK_SOURCE = fs.readFileSync(require.resolve("./worktree-lock.cjs"), "utf8");
const REMOTE_CLEANUP_SOURCE = fs.readFileSync(
  require.resolve("./remote-landing-cleanup.cjs"),
  "utf8",
);
const LEASE_REF = "refs/heads/landing-lease/main";
const CANDIDATE_REF = "refs/heads/landing-lease/candidate";
/** The upstream sync's lease: while it is live, other pushes to main keep off the paths it names. */
const SYNC_LEASE_REF = "refs/heads/landing-lease/sync";
// The sync renews between its steps; one that dies frees those paths this long after its last renewal.
const SYNC_LEASE_TTL_MS = 90 * 60 * 1000;
// How far a claimant's clock may run ahead: a lease expiring later than a fresh one would came from a wrong clock.
const SYNC_LEASE_SKEW_MS = 10 * 60 * 1000;
// How long `land` waits awake outside main's queue for an overlapping sync lease to clear before returning sync-lease.
const SYNC_WAIT_MAX_MS = 4 * 60 * 60 * 1000;
// Staging refs live outside refs/heads/landing-lease/ so lease/queue scans stay strictly scoped.
const STAGING_REF_PREFIX = "refs/heads/landing-staging/";
// Temporary branch pushed for pre-push Windows check:changed runs; deleted as soon as the check settles.
const WIN_CHECK_REF_PREFIX = "refs/heads/landing-win-check/";
// .gitattributes names this driver. Only a landing's own rebase configures it; a manual one merges the file as text.
const BUDGET_MERGE_DRIVER = "agent-context-budget";
const BUDGET_MERGE_CONFIG = [
  [
    `merge.${BUDGET_MERGE_DRIVER}.driver`,
    "node .github/scripts/landing-turn.cjs merge-budget %O %A %B",
  ],
];
const TURN_ENV = "T3_LANDING_TURN";
// What a landing's relaunch after its rebase gets of the first process's record.
const RECORD_ENV = "T3_LANDING_RECORD";
const REMOTE_HOST_ENV = "T3_LANDING_REMOTE_HOST";
const REMOTE_DIR_ENV = "T3_LANDING_REMOTE_DIR";
const REMOTE_HOST_GIT_CONFIG = "t3.landingRemoteHost";
const REMOTE_DIR_GIT_CONFIG = "t3.landingRemoteDir";
const REMOTE_HOST_RE = /^[A-Za-z0-9._@%+\-[\]:]+$/;
const PROBE_CONNECT_TIMEOUT_SEC = 10;
const PROBE_TIMEOUT_MS = 15 * 1000;
// A dropped packet or a host waking up fails one probe; a second one a moment later tells a blip from an outage.
const PROBE_RETRY_MS = 2000;
const TRANSIENT_FALLBACKS = new Set(["unreachable", "timeout"]);
const PROBE_OUTPUT_MAX_BYTES = 1024 * 1024;
const TEST_STEP_MAX_ENV = "CHECK_CHANGED_TEST_STEP_MAX";
const CHECK_TIMEOUT_ENV = "CHECK_CHANGED_TIMEOUT";
const CHECK_METRICS_FILE_ENV = "CHECK_CHANGED_METRICS_FILE";
const CHECK_FAIL_FAST_ENV = "CHECK_CHANGED_FAIL_FAST";
// Names a file the landing creates when its turn reaches a check that already runs, which then takes test slots first.
const CHECK_PROMOTION_FILE_ENV = "CHECK_CHANGED_PROMOTION_FILE";
const CHECK_MODES = new Set(["fail-fast", "full"]);
const WORKTREE_LOCK_ACQUIRE_ATTEMPTS = 5;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const PRE_TURN_TEST_STEP_MAX_SECONDS = Math.floor(TURN_MAX_MS / 1000);
// The holder renews its lease three times per lease, so a holder that dies frees main within LEASE_TTL_MS, and a
// renewal origin did not answer is tried again before the lease runs out.
const LEASE_TTL_MS = 10 * 60 * 1000;
const LEASE_RENEW_MS = LEASE_TTL_MS / 3;
// What a landing keeps back from its turn for the checks that are not the test step, and for the push.
const LEASE_RESERVE_MS = 20 * 60 * 1000;
const POLL_MS = 5000;
// How often a landing that runs its checks, or follows its relaunch, asks whether the process that started it ended: a
// landing nobody waits for still holds a check slot and keeps the landers queued behind it waiting.
const STARTER_POLL_MS = 5000;
// A wait polls origin thousands of times, and one poll can meet a passing DNS or credential failure. Failures that go
// on this long while the machine is awake end the wait, so a remote that cannot be reached is not tried for hours.
const FAILING_MS = 10 * 60 * 1000;
// One lease or queue call; a remote that stops answering must not hold a wait past its limits.
const LEASE_CALL_MS = 60 * 1000;
// A wait ends once nothing moved for this long awake: neither the first entry of its queue nor, for the first waiter,
// the lease's holder. A working queue moves within a whole turn, a dead holder's lease running out and a dead first
// waiter's entry going stale.
const MAX_WAIT_MS = TURN_MAX_MS + LEASE_TTL_MS + QUEUE_STALE_MS + LEASE_CALL_MS;
// One fetch or push of main. Renewals go on through it, so a call that hangs would otherwise hold main until the
// turn's end.
const MAIN_CALL_MS = 10 * 60 * 1000;
// A step under the turn other than a check, such as a fetch, rebase with its install, or push, ends well within this.
// A landing that reports no progress for this long while it holds the turn has stalled, and gives the turn back: an
// await nothing settles held main for 2h20m (AB#13452).
const TURN_STEP_MAX_MS = 30 * 60 * 1000;
// How long a landing may go on once it lost its turn before the turn is given back without it.
const LOST_TURN_GRACE_MS = 5 * 60 * 1000;
// A check slot is the scarcest thing landers share, and a third run of code that failed check:changed twice almost
// always fails again: the lander fixes it first.
const CHECK_FAILURES_MAX = 2;
// What a check:changed metrics file may name, so a mangled one cannot fill the landing record.
const FAILED_STEPS_MAX = 20;
const STEP_NAME_MAX = 200;
const FAILED_OUTCOMES = new Set(["FAIL", "TIMEOUT"]);
const BOUNDED_GIT = path.join(__dirname, "bounded-git.cjs");
// How long past a call's limit the landing waits for bounded-git.cjs to end the call: its stop's limit, and the start
// of its processes. A bounded-git.cjs it ends after that still has the call's processes ended.
const STOP_GRACE_MS = STOP_TREE_MS + 5 * 1000;
// A fetch of named objects that leaves tags and FETCH_HEAD, which the checkout's other fetches use, alone.
const FETCH_OBJECTS = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head"];

// Active worktree landing tokens owned by this process, keyed by normalized worktree path.
const activeWorktreeTokens = new Map();

function normalizeLockKey(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

function activeTokenForCwd(cwd) {
  if (activeWorktreeTokens.size === 0 || !cwd) return undefined;
  return activeWorktreeTokens.get(normalizeLockKey(cwd));
}

function hasEnvKeyCaseInsensitive(env, name) {
  if (!env) return false;
  if (Object.hasOwn(env, name)) return true;
  const upper = name.toUpperCase();
  return Object.keys(env).some((key) => key.toUpperCase() === upper);
}

function withoutEnvKeys(source, names) {
  const blocked = new Set(names.map((name) => name.toUpperCase()));
  const cleaned = {};
  if (!source) return cleaned;
  for (const [key, value] of Object.entries(source)) {
    if (!blocked.has(key.toUpperCase())) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

function gitCommand(cwd, args, { env, config = [] }) {
  // git detaches its automatic maintenance from the call, still holding the call's output; a stop that freezes it
  // mid-detach left it stopped for good, holding the output and its lock (AB#11346). Other git use maintains the repo.
  const flags = [["maintenance.auto", "false"], ...config].flatMap(([key, value]) => [
    "-c",
    `${key}=${value}`,
  ]);
  const activeToken = activeTokenForCwd(cwd);
  const hasCallerToken = hasEnvKeyCaseInsensitive(env, ACTIVE_TOKEN_ENV);
  const baseEnv =
    activeToken || hasCallerToken ? withoutEnvKeys(process.env, [ACTIVE_TOKEN_ENV]) : process.env;
  const mergedEnv = {
    ...baseEnv,
    ...REAL_HISTORY_ENV,
    ...(activeToken && !hasCallerToken ? { [ACTIVE_TOKEN_ENV]: activeToken } : {}),
    ...env,
  };
  return [["-C", cwd, ...flags, ...args], { env: mergedEnv, windowsHide: true }];
}

function gitResult(args, { status, stdout, stderr, timeoutMs, allowFailure, trimOutput = true }) {
  // A call that ran out of time is a failed one; like any failed push, it may still have changed origin.
  const timedOut = timeoutMs !== undefined;
  const ok = !timedOut && status === 0;
  const message = timedOut ? `did not finish within ${timeoutMs / 1000} seconds.` : stderr.trim();
  if (!ok && !allowFailure) throw new Error(`git ${args[0]} failed: ${message}`);
  // NUL-separated output keeps its edges: an entry may begin with a space.
  return { ok, timedOut, status, stdout: trimOutput ? stdout.trim() : stdout, stderr: message };
}

function git(
  cwd,
  args,
  { allowFailure = false, timeoutMs, input, trimOutput, localRead = false, ...options } = {},
) {
  // The overlap scan can read hundreds of worktrees. Local reads without helpers or transports
  // need only a direct kill, avoiding two extra Node processes per diff.
  if (localRead) options.env = { ...options.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  const [argv, spawnOptions] = gitCommand(cwd, args, options);
  const bounded = timeoutMs !== undefined && !localRead;
  const result = spawnSync(
    bounded ? process.execPath : "git",
    bounded ? [BOUNDED_GIT, String(timeoutMs), ...argv] : argv,
    {
      ...spawnOptions,
      input,
      encoding: "utf8",
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      timeout: bounded ? timeoutMs + STOP_GRACE_MS : timeoutMs,
      ...(localRead && { killSignal: "SIGKILL" }),
    },
  );
  const timedOut =
    result.error?.code === "ETIMEDOUT" || (bounded && result.status === TIMED_OUT_STATUS);
  // A git that exits before reading its stdin breaks the pipe (EPIPE, or EOF on Windows); its exit and stderr say why.
  const unreadInput = input !== undefined && result.status !== null;
  if (result.error && !timedOut && !unreadInput) throw result.error;
  const bound = timedOut ? timeoutMs : undefined;
  return gitResult(args, { ...result, timeoutMs: bound, allowFailure, trimOutput });
}

/** Runs `run` once `ms` passed; the function it returns cancels that. */
function runAfter(ms, run) {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

/**
 * `git` that leaves the event loop free, so the lease's renewals go on through a long fetch, rebase or push. A call
 * given `timeoutMs` is stopped once that passed, with every process it started, such as its transport to origin;
 * `after` schedules that stop. Its output has git's shared limit, as `git`'s has.
 */
async function gitAsync(
  cwd,
  args,
  {
    allowFailure = false,
    timeoutMs,
    after = runAfter,
    trackChild,
    signal,
    input,
    trimOutput,
    ...options
  } = {},
) {
  if (signal?.aborted) {
    if (allowFailure) {
      return { ok: false, timedOut: false, status: null, stdout: "", stderr: "aborted" };
    }
    throw new Error(`git ${args[0]} aborted`);
  }
  const [argv, spawnOptions] = gitCommand(cwd, args, options);
  const limited = timeoutMs !== undefined;
  const { child, stop, done, group } = (limited || trackChild || signal ? spawnTree : spawnChild)(
    "git",
    argv,
    spawnOptions,
  );
  const untrack = trackChild ? trackChild({ stop, done, group }) : () => {};
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  const output = { stdout: [], stderr: [] };
  let bytes = 0;
  const collect = (chunks) => (chunk) => {
    bytes += chunk.length;
    if (bytes <= GIT_OUTPUT_MAX_BYTES) chunks.push(chunk);
    else child.kill();
  };
  child.stdout.on("data", collect(output.stdout));
  child.stderr.on("data", collect(output.stderr));
  // A git that exits before reading it all closes the pipe; its exit status reports why.
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  const cancel = limited ? after(timeoutMs, stop) : () => {};
  try {
    const { code, stopped } = await done;
    if (bytes > GIT_OUTPUT_MAX_BYTES) {
      throw new Error(`git ${args[0]} failed: it wrote more than ${GIT_OUTPUT_MAX_BYTES} bytes.`);
    }
    const [stdout, stderr] = [output.stdout, output.stderr].map((chunks) =>
      Buffer.concat(chunks).toString("utf8"),
    );
    if (stopped && signal?.aborted) {
      if (allowFailure) {
        return {
          ok: false,
          timedOut: false,
          status: code,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        };
      }
      throw new Error(`git ${args[0]} aborted`);
    }
    const ranOut = stopped ? timeoutMs : undefined;
    return gitResult(args, {
      status: code,
      stdout,
      stderr,
      timeoutMs: ranOut,
      allowFailure,
      trimOutput,
    });
  } finally {
    cancel();
    signal?.removeEventListener("abort", stop);
    untrack();
  }
}

/** The error of a read of origin that failed. An address without a repository gives the same answer to every later try. */
function readFailure(command, stderr) {
  const message = `git ${command} failed: ${stderr}`;
  return /does not appear to be a git repository/.test(stderr)
    ? new Error(message)
    : new RemoteFailure(message);
}

/**
 * A fetch from origin's main, given `timeoutMs` of `awakeClock`. A call's limit counts the machine's sleep, so a fetch
 * that ran out of it with less time awake runs again. Under readPastFailures only the outer loop retries,
 * so even a retry after sleep gets no more than the remaining budget.
 */
async function fetchAwake(cwd, args, { timeoutMs, awakeClock, after, signal, retryOnWake = true }) {
  const started = awakeClock();
  for (;;) {
    const result = await gitAsync(cwd, args, { timeoutMs, after, signal, allowFailure: true });
    if (result.ok) return result;
    if (!result.timedOut || !retryOnWake || awakeClock() - started >= timeoutMs) {
      throw readFailure(args[0], result.stderr);
    }
  }
}

/**
 * A failed git call to origin. It may pass, so a wait tries again; only git's translated message would tell apart a
 * local setting that fails every call. A failed step that does not reach origin ends the wait at once.
 */
class RemoteFailure extends Error {}

/** Waits `ms`, or until `signal` aborts. */
function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * `read`, tried again while origin fails, as `acquire` does: for `failingMs` of `awakeClock` from the first try. The
 * reads that hours of passed checks rest on go through it, so one stalled answer does not throw them away.
 */
async function readPastFailures(
  read,
  { failingMs = FAILING_MS, pollMs = POLL_MS, awakeClock = awakeNow, signal },
) {
  const deadline = awakeClock() + failingMs;
  let failure;
  for (;;) {
    signal?.throwIfAborted();
    const left = failingMs === 0 ? Infinity : deadline - awakeClock();
    if (left <= 0) throw failure ?? new RemoteFailure("Origin read deadline expired");
    try {
      const result = await read(left === Infinity ? left : Math.min(LEASE_CALL_MS, left));
      signal?.throwIfAborted();
      if (left === Infinity || awakeClock() < deadline) return result;
      throw new RemoteFailure("Origin read deadline expired");
    } catch (error) {
      signal?.throwIfAborted();
      const remaining = deadline - awakeClock();
      if (!(error instanceof RemoteFailure) || remaining <= 0) throw error;
      if (!failure) process.stderr.write(`landing: ${error.message}\nTrying again.\n`);
      failure = error;
      await sleepAbortable(Math.min(pollMs, remaining), signal);
    }
  }
}

/** One call to origin, bounded by `callMs`. */
function remoteGit(cwd, args, callMs, { allowFailure = false } = {}) {
  const result = git(cwd, args, { allowFailure: true, timeoutMs: callMs });
  if (!result.ok && !allowFailure) {
    throw new RemoteFailure(`git ${args[0]} failed: ${result.stderr}`);
  }
  return result;
}

function parseRemoteRefs(listing) {
  const refs = new Map();
  for (const line of listing.split("\n")) {
    if (!line) continue;
    const [sha, ref] = line.split("\t");
    if (sha && ref) refs.set(ref, sha);
  }
  return refs;
}

/** The commit origin has each of `refs` at, by ref, read in one call; a ref it lacks has no entry. */
function remoteRefs({ cwd, remote, callMs = LEASE_CALL_MS }, refs) {
  const listing = remoteGit(cwd, ["ls-remote", "--refs", remote, ...refs], callMs).stdout;
  return parseRemoteRefs(listing);
}

/** Event-loop-free `remoteRefs`, cancellable via `signal` so watchers and turns stay responsive. */
async function remoteRefsAsync({ cwd, remote, callMs = LEASE_CALL_MS }, refs, { signal } = {}) {
  if (signal?.aborted) return null;
  const result = await gitAsync(cwd, ["ls-remote", "--refs", remote, ...refs], {
    allowFailure: true,
    timeoutMs: callMs,
    signal,
  });
  if (signal?.aborted) return null;
  if (!result.ok) throw readFailure("ls-remote", result.stderr);
  return parseRemoteRefs(result.stdout);
}

/** The commit origin's `ref` is at, or null. The lease calls take `{ cwd, remote, callMs }`; `callMs` bounds each one. */
function remoteRef(lease, ref) {
  return remoteRefs(lease, [ref]).get(ref) ?? null;
}

function remoteLease(lease) {
  return remoteRef(lease, LEASE_REF);
}

/** The first line of a lease commit's message, which holds its data as JSON. */
function leaseLine(cwd, sha) {
  return git(cwd, ["show", "-s", "--format=%B", sha]).stdout.split("\n")[0];
}

function readHolder({ cwd, remote, callMs = LEASE_CALL_MS }, sha) {
  const written = writtenLines.get(`${cwd}\0${sha}`);
  if (written !== undefined) return JSON.parse(written);
  // A lease commit this lander could not fetch is unknown, not unreadable: it may be another lander's live turn.
  remoteGit(cwd, [...FETCH_OBJECTS, remote, sha], callMs);
  try {
    return JSON.parse(leaseLine(cwd, sha));
  } catch {
    return null;
  }
}

/** Event-loop-free `readHolder`: reuses local objects and an optional per-run SHA cache before fetching from origin. */
async function readHolderAsync(
  { cwd, remote, callMs = LEASE_CALL_MS },
  sha,
  { signal, cache } = {},
) {
  if (signal?.aborted) return null;
  const written = writtenLines.get(`${cwd}\0${sha}`);
  if (written !== undefined) return JSON.parse(written);
  if (cache?.has(sha)) return cache.get(sha);
  const local = git(cwd, ["cat-file", "-e", `${sha}^{commit}`], { allowFailure: true });
  if (!local.ok) {
    const fetched = await gitAsync(cwd, [...FETCH_OBJECTS, remote, sha], {
      allowFailure: true,
      timeoutMs: callMs,
      signal,
    });
    if (signal?.aborted) return null;
    if (!fetched.ok) throw readFailure("fetch", fetched.stderr);
  }
  if (signal?.aborted) return null;
  let holder;
  try {
    holder = JSON.parse(leaseLine(cwd, sha));
  } catch {
    holder = null;
  }
  cache?.set(sha, holder);
  return holder;
}

/**
 * The turn lease commit `held` belongs to: the take's own commit, which each renewal names. Null when the data names
 * no commit, so nothing from origin becomes a path here.
 */
function turnOf(held, holder) {
  const turn = holder?.turn ?? held;
  return typeof turn === "string" && OBJECT_ID.test(turn) ? turn : null;
}

/** The Git folder every worktree of this clone shares. */
function commonGitDir(cwd) {
  return git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout;
}

/** The landers of the turns taken from this clone, in its own Git folder, so no machine or path reaches origin. */
function holderDir(cwd) {
  return path.join(commonGitDir(cwd), "landing-turn");
}

function holderFile(cwd, turn) {
  return path.join(holderDir(cwd), turn);
}

/** `pushing`: the lander's push to main may be in flight, and a git push goes on after its lander dies. */
function recordHolder(cwd, turn, { pushing = false } = {}) {
  const file = holderFile(cwd, turn);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Without /proc, the hostname alone: `holder` shows it, and no waiter takes the lease over.
  const record = { pid: process.pid, host: processHost() ?? os.hostname(), checkout: cwd, pushing };
  // Renamed into place, so a waiter never reads half a record.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record));
  renameReplacing(`${file}.tmp`, file);
}

/** Recursive, so whatever stands at the record's path, a folder included, cannot keep a lease from being taken. */
function forgetHolder(cwd, turn) {
  fs.rmSync(holderFile(cwd, turn), { recursive: true, force: true });
}

/**
 * Removes the records of turns past their end, such as one a waiter in another clone took over or a take whose outcome
 * origin never showed. A record is written before its take, so a live turn's record is never this old.
 */
function pruneHolders(cwd, now) {
  const dir = holderDir(cwd);
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && stat.mtimeMs < now - TURN_MAX_MS) fs.rmSync(file, { recursive: true, force: true });
  }
}

/** The record at `file`: null when there is none, `problem` when it cannot be read or names no process. */
function readRecord(file) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return { problem: `cannot read ${file}: ${error.message}` };
  }
  if (!Number.isInteger(record?.pid) || record.pid <= 0 || typeof record.host !== "string") {
    return { problem: `${file} names no process` };
  }
  return record;
}

/** A lander this waiter may prove gone: recorded under the waiter's own processHost, with no push to main in flight. */
function provable(record, here) {
  return here !== null && !record.problem && record.pushing === false && record.host === here;
}

/**
 * The lander of `turn` when a worktree of this clone took it, else null. `gone` is true only for a lander in this
 * Linux boot and PID namespace that has exited with no push to main in flight; a record this waiter cannot read, or one
 * from elsewhere, leaves the lease to lapse.
 */
function localHolder(cwd, turn) {
  if (turn === null) return null;
  const file = holderFile(cwd, turn);
  const record = readRecord(file);
  if (record === null) return null;
  const here = processHost();
  if (!provable(record, here)) return { ...record, gone: false };
  try {
    // The pre-push hook loads this script without packages, so it keeps @t3tools/shared/processProbe's rule here:
    // only ESRCH proves the lander gone. A reused process id makes a waiter wait for the lease to lapse instead.
    // oxlint-disable-next-line t3code/no-raw-process-probe -- a CommonJS script that loads no package
    process.kill(record.pid, 0);
    return { ...record, gone: false };
  } catch (error) {
    if (error?.code !== "ESRCH") return { ...record, gone: false };
  }
  // The lander may have marked a push between the read and the probe. Gone now, it writes no more.
  const final = readRecord(file);
  const gone = final !== null && provable(final, here) && final.pid === record.pid;
  return { ...(final ?? record), gone };
}

/**
 * Moves origin's lease at `ref` from `from` to `to` (null: no lease). A push git reports failed may still have reached
 * origin, or lost the race to another writer, so origin's lease afterwards decides. False when another writer moved it.
 */
function moveLease(lease, from, to, ref = LEASE_REF) {
  const { cwd, remote, callMs = LEASE_CALL_MS } = lease;
  const expected = from ? [`--force-with-lease=${ref}:${from}`] : [];
  const pushed = remoteGit(
    cwd,
    ["push", "--quiet", ...expected, remote, `${to ?? ""}:${ref}`],
    callMs,
    { allowFailure: true },
  );
  if (pushed.ok) return true;
  const after = remoteRef(lease, ref);
  if (after === to) return true;
  if (after !== from) return false;
  throw new RemoteFailure(`git push failed: ${pushed.stderr}`);
}

/**
 * Atomically moves origin's lease from `from` to `to` and publishes `candidateSha` to CANDIDATE_REF, guarded by
 * `LEASE_REF:from`. Same CAS and readback semantics as `moveLease`.
 */
function moveLeaseAndCandidate(lease, from, to, candidateSha) {
  const { cwd, remote, callMs = LEASE_CALL_MS } = lease;
  const pushed = remoteGit(
    cwd,
    [
      "push",
      "--quiet",
      "--atomic",
      `--force-with-lease=${LEASE_REF}:${from}`,
      remote,
      `${to}:${LEASE_REF}`,
      `+${candidateSha}:${CANDIDATE_REF}`,
    ],
    callMs,
    { allowFailure: true },
  );
  if (pushed.ok) return true;
  const after = remoteLease(lease);
  if (after === to) return true;
  if (after !== from) return false;
  throw new RemoteFailure(`git push failed: ${pushed.stderr}`);
}

/**
 * Deletes origin's lease `from` (and CANDIDATE_REF atomically when `deleteCandidate` is true). If CANDIDATE_REF is
 * already absent on origin while `from` still stands, falls back to deleting LEASE_REF alone so the lease always frees.
 */
function deleteLease(lease, from, { deleteCandidate = false } = {}) {
  if (!deleteCandidate) return moveLease(lease, from, null);
  const { cwd, remote, callMs = LEASE_CALL_MS } = lease;
  const pushed = remoteGit(
    cwd,
    [
      "push",
      "--quiet",
      "--atomic",
      `--force-with-lease=${LEASE_REF}:${from}`,
      remote,
      `:${LEASE_REF}`,
      `:${CANDIDATE_REF}`,
    ],
    callMs,
    { allowFailure: true },
  );
  if (pushed.ok) return true;
  const after = remoteLease(lease);
  if (after === null) return true;
  if (after !== from) return false;
  if (remoteRef(lease, CANDIDATE_REF) === null) return moveLease(lease, from, null);
  throw new RemoteFailure(`git push failed: ${pushed.stderr}`);
}

/**
 * Whether a lease is live to the wait `runId` on `machine`, by the wait's own clock: one it watched unchanged for its
 * `ttl_ms` awake missed three renewals. One renewed two `ttl_ms` ago by the wall clock is dead at once, unless its
 * holder is on `machine` and slept whenever the wait did. Leases with no `ttl_ms` or `renewed_at` predate them.
 */
function leaseLive(holder, { now, runId, machine, watched }) {
  const ttl = holder.ttl_ms;
  const renewedAt = Date.parse(holder.renewed_at);
  if (
    holder.run_id === runId ||
    !(Number.isFinite(ttl) && ttl > 0) ||
    !Number.isFinite(renewedAt)
  ) {
    return Date.parse(holder.expires_at) > now();
  }
  if (watched() >= ttl) return false;
  return holder.host === machine || renewedAt + 2 * ttl > now();
}

/**
 * Origin's lease commit (null: none), its turn, the run id and payload of a live one; a lease that lapsed, or whose
 * lander `localHolder` finds gone, has no live holder. `watched(sha)` answers how long the wait has been awake
 * since it first read the lease commit `sha`.
 */
function readLease(
  { readLeaseHolder = readHolder, ...lease },
  { now, runId = null, machine = machineTag(), watched = () => 0 },
) {
  const held = remoteLease(lease);
  if (!held) return { held, turn: null, liveRunId: null, holder: null };
  const holder = readLeaseHolder(lease, held);
  const turn = turnOf(held, holder);
  // A lease nobody can read is one nobody can release, so it lapses like any other.
  const live =
    holder !== null &&
    leaseLive(holder, { now, runId, machine, watched: () => watched(held) }) &&
    localHolder(lease.cwd, turn)?.gone !== true;
  return { held, turn, liveRunId: live ? holder.run_id : null, holder: live ? holder : null };
}

/**
 * Takes the lease when it is free, lapsed, or held by a lander `localHolder` finds gone; returns it, or null while
 * another lander holds it. A live lease that carries the wait's `runId` is its own, as when a take reached origin
 * although its push reported a failure. `machine` names this machine as the lease does; `onHolder` hears a live lease's
 * run id and parsed payload, and `watched` is readLease's.
 */
function tryAcquire({
  runId,
  now = Date.now,
  machine = machineTag(),
  watched,
  canTake = () => true,
  onHolder = () => {},
  ...lease
}) {
  const { held, turn, liveRunId, holder } = readLease(lease, { now, runId, machine, watched });
  if (liveRunId !== null) {
    onHolder(liveRunId, holder);
    if (liveRunId !== runId) return null;
    recordHolder(lease.cwd, held);
    return held;
  }
  if (!canTake()) return null;
  if (held) {
    // Clean up any lingering candidate ref left by a crashed/lapsed holder atomically with the lapsed lease.
    const staleCandidate = remoteRef(lease, CANDIDATE_REF);
    if (!deleteLease(lease, held, { deleteCandidate: staleCandidate !== null })) return null;
  }
  if (turn) forgetHolder(lease.cwd, turn);
  const acquiredAt = now();
  const expiresAt = acquiredAt + LEASE_TTL_MS;
  const sha = landingCommit(lease.cwd, {
    run_id: runId,
    // Who to look for when a turn stays held: the machine and process that renew it.
    host: machine,
    pid: process.pid,
    acquired_at: new Date(acquiredAt).toISOString(),
    renewed_at: new Date(acquiredAt).toISOString(),
    expires_at: new Date(expiresAt).toISOString(),
    ttl_ms: LEASE_TTL_MS,
  });
  // A push that creates the ref is atomic: when two landers race, the remote takes one and refuses the other.
  pruneHolders(lease.cwd, acquiredAt);
  recordHolder(lease.cwd, sha);
  if (!moveLease(lease, null, sha)) {
    forgetHolder(lease.cwd, sha);
    return null;
  }
  // A take confirmed only after its lease ran out holds no turn; the next take goes through the queue again.
  return expiresAt > now() ? sha : null;
}

/**
 * First lines of the lease commits this process wrote, by clone and commit: a run that renews its own lease reads it
 * back without fetching what its clone already holds. Each run renews from its latest commit, so a few suffice.
 */
const writtenLines = new Map();
const WRITTEN_LINES_KEPT = 16;

/** A commit of `data` on the empty tree, a child of `parent` when one is given. */
function landingCommit(cwd, data, parent) {
  const parents = parent ? ["-p", parent] : [];
  const line = JSON.stringify(data);
  const sha = git(cwd, ["commit-tree", EMPTY_TREE, ...parents, "-F", "-"], {
    // On stdin: a sync lease's paths outgrow a Windows command line.
    input: `${line}\n[skip ci]\n`,
    env: {
      GIT_AUTHOR_NAME: "landing-turn",
      GIT_AUTHOR_EMAIL: "landing-turn@localhost",
      GIT_COMMITTER_NAME: "landing-turn",
      GIT_COMMITTER_EMAIL: "landing-turn@localhost",
    },
  }).stdout;
  writtenLines.set(`${cwd}\0${sha}`, line);
  if (writtenLines.size > WRITTEN_LINES_KEPT) writtenLines.delete(writtenLines.keys().next().value);
  return sha;
}

/**
 * Gives the lease `sha` of `turn` back unless another lander took it; `pending` is a renewal of `sha` whose answer was
 * lost. A passing failure of origin is tried again as `acquire` does, for `failingMs` of `awakeClock`: a turn left held
 * stalls every lander. True once neither lease can still be used to push main.
 */
function release(
  { failingMs = FAILING_MS, pollMs = POLL_MS, sleep = sleepSync, awakeClock = awakeNow, ...lease },
  sha,
  { pending = null, turn = sha, deleteCandidate = false } = {},
) {
  let failingSince = null;
  for (let first = true; ; first = false) {
    let failure;
    try {
      // Deleting the old lease fences a delayed renewal. If the renewal won, only its own commit may be deleted.
      if (!deleteLease(lease, sha, { deleteCandidate }) && pending !== null) {
        deleteLease(lease, pending, { deleteCandidate });
      }
      forgetHolder(lease.cwd, turn);
      return true;
    } catch (error) {
      failure = error;
    }
    let spent = true;
    if (failure instanceof RemoteFailure) {
      try {
        const checkedAt = awakeClock();
        failingSince ??= checkedAt;
        spent = checkedAt - failingSince >= failingMs;
      } catch (error) {
        failure = new Error(`${failure.message}\n${error.message}`);
      }
    }
    if (spent) {
      // Thrown from withTurn's finally block, it would replace the landing's own result.
      process.stderr.write(
        `landing turn: could not confirm release (the turn may stay held until its lease expires): ${failure.message}\n`,
      );
      return false;
    }
    if (first) process.stderr.write(`landing turn: ${failure.message}\nTrying again.\n`);
    sleep(pollMs);
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

class WaitAbortedError extends Error {
  constructor(result) {
    super(`landing turn: wait aborted (${result?.status ?? "unknown"})`);
    this.result = result;
  }
}

/** The turn ended without its landing, which still waits on something that ignored the turn's loss. */
class TurnAbandonedError extends Error {}

/** Main took this landing's commit during a wait; `result` is the landing's answer. */
class AlreadyLanded extends Error {
  constructor(result) {
    super(`landing turn: ${result.commit} is already on main`);
    this.result = result;
  }
}

/**
 * Shared state machine for `acquire` (sync) and `acquireAsync` (event-loop-friendly). Ages the wait and origin
 * failures on `awakeClock`, and the queue on the monotonic `clock`: other landers' entries go stale while this
 * machine sleeps. Notifies `onWaitState({ firstInQueue, holder })` after each clean poll observation while waiting.
 */
function createAcquireSession({
  maxWaitMs = MAX_WAIT_MS,
  failingMs = FAILING_MS,
  pollMs = POLL_MS,
  random = Math.random,
  clock = () => performance.now(),
  now = Date.now,
  awakeClock = awakeNow,
  onWaitState = () => {},
  checkAbort = () => null,
  ...options
}) {
  const runId = randomUUID();
  const { cwd, remote, callMs = LEASE_CALL_MS } = options;
  let observedSha;
  let observedHolder;
  const lease = {
    ...options,
    readLeaseHolder(leaseOptions, sha) {
      if (sha !== observedSha) {
        // readHolder throws RemoteFailure if git fetch fails, so only a fetched commit's immutable payload is cached.
        observedHolder = readHolder(leaseOptions, sha);
        observedSha = sha;
      }
      return observedHolder;
    },
  };
  const queue = createQueueWaiter({
    remote,
    runId,
    arrivedAt: now(),
    clock,
    remoteGit: (args) => remoteGit(cwd, args, callMs).stdout,
    readMessage: (sha) => git(cwd, ["show", "-s", "--format=%B", sha]).stdout,
    makeCommit: (data, parent) => landingCommit(cwd, data, parent),
    warn: (message) => process.stderr.write(`landing turn: ${message}\n`),
  });
  let waiting = false;
  let failingSince = null;
  // A sleep is no time the wait watched the queue stand still, so a night asleep does not end it on waking.
  let movedAt = awakeClock();
  const last = { head: null, holder: null };
  const moved = (what, value) => {
    if (value === undefined || value === last[what]) return;
    last[what] = value;
    movedAt = awakeClock();
  };
  // The lease commit the wait read last, and when it first did: each renewal is a new commit. A sleep is no time the
  // wait watched.
  let watch = { sha: null, since: 0 };
  const watched = (sha) => {
    const checkedAt = awakeClock();
    if (sha !== watch.sha) watch = { sha, since: checkedAt };
    return checkedAt - watch.since;
  };
  // A take that failed partway may have reached origin, and the queue can put another entry first meanwhile.
  let tookMaybe = false;

  return {
    step() {
      if (!tookMaybe) {
        const earlyAbort = checkAbort();
        if (earlyAbort) throw new WaitAbortedError(earlyAbort);
      }
      let failure = null;
      let firstInQueue = false;
      let polled = false;
      let observed = false;
      let observedLiveHolder = null;
      try {
        // A take of its own that origin applied is its turn while it lives; one that lapsed goes back through the queue.
        if (tookMaybe) {
          const { held, liveRunId } = readLease(lease, { now, runId });
          tookMaybe = false;
          if (liveRunId === runId) {
            recordHolder(cwd, held);
            return { done: true, sha: held };
          }
          const abortAfterCheck = checkAbort();
          if (abortAfterCheck) throw new WaitAbortedError(abortAfterCheck);
        }
        firstInQueue = queue.poll();
        polled = true;
        moved("head", queue.head());
        if (firstInQueue) {
          // Only the head polls the lease. It checks its place again before swapping a free or lapsed lease.
          tookMaybe = true;
          let abortedBeforeTake = null;
          const sha = tryAcquire({
            ...lease,
            runId,
            now,
            watched,
            canTake: () => {
              abortedBeforeTake = checkAbort();
              if (abortedBeforeTake) return false;
              firstInQueue = queue.stillFirst();
              moved("head", queue.head());
              return firstInQueue;
            },
            onHolder: (holderRunId, holder) => {
              moved("holder", holderRunId);
              observedLiveHolder = holder;
            },
          });
          tookMaybe = false;
          if (sha) return { done: true, sha };
          if (abortedBeforeTake) throw new WaitAbortedError(abortedBeforeTake);
        }
        const abortAfterPoll = checkAbort();
        if (abortAfterPoll) throw new WaitAbortedError(abortAfterPoll);
        observed = true;
      } catch (error) {
        if (!(error instanceof RemoteFailure)) throw error;
        failure = error;
      }
      // Joining and renewing its entry follow the take, so a failed renewal never keeps it from a free lease.
      try {
        if (polled) queue.refresh();
      } catch (error) {
        if (!(error instanceof RemoteFailure)) throw error;
        failure ??= error;
      }
      if (awakeClock() - movedAt >= maxWaitMs) {
        throw (
          failure ??
          new Error(
            firstInQueue
              ? "landing turn: another lander still holds main's landing turn."
              : "landing turn: timed out waiting for main's landing queue.",
          )
        );
      }
      if (!waiting) {
        waiting = true;
        process.stderr.write("landing turn: waiting for its turn in main's landing queue.\n");
      }
      if (failure) {
        const checkedAt = awakeClock();
        const first = failingSince === null;
        failingSince ??= checkedAt;
        const failingFor = checkedAt - failingSince;
        if (failingFor >= failingMs) {
          // Only a streak's first failure is logged; this tells the error that ends the wait from a passing one.
          process.stderr.write(
            `landing turn: origin kept failing for ${Math.floor(failingFor / 60_000)} minutes awake; the wait ends.\n`,
          );
          throw failure;
        }
        if (first) process.stderr.write(`landing turn: ${failure.message}\nTrying again.\n`);
      } else {
        failingSince = null;
      }
      if (observed) {
        onWaitState({ firstInQueue, holder: firstInQueue ? observedLiveHolder : null });
      }
      return { done: false, pauseMs: Math.round(pollMs * (0.8 + 0.4 * random())) };
    },
    leave() {
      try {
        queue.leave();
      } catch (error) {
        process.stderr.write(`landing turn: could not remove its queue entry: ${error.message}\n`);
      }
    },
  };
}

/**
 * Waits for the turn on `awakeClock`, so neither a stepped wall clock nor a sleep cuts the wait: a sleep is no time
 * the lander watched or tried. The wait makes its own run id, so no other wait can carry it. It ends after
 * `maxWaitMs` awake in which nothing moved, or `failingMs` awake in which origin kept failing.
 */
function acquire({ sleep = sleepSync, ...options }) {
  const session = createAcquireSession(options);
  try {
    for (;;) {
      const step = session.step();
      if (step.done) return step.sha;
      sleep(step.pauseMs);
    }
  } finally {
    session.leave();
  }
}

/**
 * Async `acquire`: shares sync `createAcquireSession` and yields via `sleep` so speculative child processes
 * (`stdio: "inherit"`) run concurrently; a stalled remote git poll delays speculative transitions until it returns.
 */
async function acquireAsync({ sleep = defaultWaitSlot, ...options }) {
  const session = createAcquireSession(options);
  try {
    for (;;) {
      const step = session.step();
      if (step.done) return step.sha;
      await sleep(step.pauseMs);
    }
  } finally {
    session.leave();
  }
}

function repeatEvery(ms, tick) {
  const timer = setInterval(tick, ms);
  return () => clearInterval(timer);
}

/**
 * Returns whether the process that started this one has ended since. macOS and Linux give an orphan another parent;
 * Windows keeps the parent id it started with, so there it never reports an end.
 */
function watchStarter(parentPid = () => process.ppid) {
  const starter = parentPid();
  return () => parentPid() !== starter;
}

/** When the turn whose lease data is `data` ends; a take recovered after its answer was lost started before its turn. */
function turnEnd(data) {
  return Date.parse(data.acquired_at) + TURN_MAX_MS;
}

/**
 * Settles as `running` does, unless it goes on `graceMs` after `lost` aborted: then it awaits something that ignores
 * the loss, and is left behind so that the turn ends without it.
 */
function endsWithTurn(running, lost, graceMs) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let timer = null;
  const giveUp = () => {
    timer = setTimeout(() => {
      process.stderr.write(
        `landing turn: the landing went on ${graceMs / 1000} seconds after it lost main's landing turn; the turn ends without it.\n`,
      );
      reject(
        new TurnAbandonedError(`landing turn: lost main's landing turn: ${lost.reason.message}`),
      );
    }, graceMs);
  };
  if (lost.aborted) giveUp();
  else lost.addEventListener("abort", giveUp, { once: true });
  Promise.resolve(running)
    .then(resolve, reject)
    .finally(() => {
      clearTimeout(timer);
      lost.removeEventListener("abort", giveUp);
    });
  return promise;
}

// The published base decides whether this is a managed checkout. Dropping the item from the
// message (or deleting the manifest in the candidate) cannot turn off review in CodeShip.
function reviewItems(cwd, base, head) {
  if (!OBJECT_ID.test(base ?? "") || !OBJECT_ID.test(head ?? "")) {
    throw new Error("Cannot verify approval without the main and candidate commit ids.");
  }
  // Only the local stack's subjects name its Tasks. Bodies and imported history can cite unrelated work.
  const subjects = git(cwd, [
    "log",
    "--first-parent",
    "--format=%s",
    "--no-notes",
    `${base}..${head}`,
    "--",
  ]).stdout;
  const items = new Set(subjects.toUpperCase().match(/\bAB#\d+\b/g));
  if (
    !items.size &&
    git(cwd, ["ls-tree", "--full-tree", "--name-only", base, "--", "machine-config.json"]).stdout
  ) {
    items.add(null);
  }
  return items;
}

// The verifier can also compare two edits on the same base. Only a move forward on main
// can carry approval here, and a previous carry is not itself an independent review.
function reviewApplies(cwd, base, head, oldBase, oldHead, verifier, proof) {
  if (oldHead === head) return true;
  if (
    oldBase === base ||
    !git(cwd, ["merge-base", "--is-ancestor", oldBase, base], { allowFailure: true }).ok
  )
    return false;
  const replay =
    proof ??
    verifier.proveIdenticalRebase(cwd, {
      oldBase,
      oldHead,
      newBase: base,
      newHead: head,
    });
  return replay?.identical === true;
}

function recordCarry(cwd, base, head, receipt, verifier) {
  const { item, reviewer, tier, round, reviewed_commit } = receipt;
  if (reviewed_commit === head) return;
  verifier.appendApprovalReceipt(
    {
      item,
      reviewer,
      tier,
      round,
      base,
      reviewed_commit: head,
      verdict: "approved",
      carried_from: receipt.carried_from ?? {
        reviewed_commit,
        base: receipt.base,
        reviewer,
        round,
      },
    },
    { worktree: cwd },
  );
}

function environmentId() {
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  return fs.readFileSync(path.join(home, "userdata", "environment-id"), "utf8").trim();
}

// A publisher can die before Git answers. This local hint never grants approval.
// Only a copy in main's history counts, so a failed push can be retried.
function proposedCarryFile(cwd, reviewedCommit) {
  return path.join(commonGitDir(cwd), "t3-landing", "carried", reviewedCommit);
}

function proposedCarryLanded(cwd, reviewedCommit, main) {
  const file = proposedCarryFile(cwd, reviewedCommit);
  if (!fs.statSync(file, { throwIfNoEntry: false })) return false;
  const copy = fs.readFileSync(file, "utf8").trim();
  if (!OBJECT_ID.test(copy)) throw new Error("Invalid proposed landing commit");
  // A pruned, unpublished copy is absent from the remote too. A lazy fetch
  // would turn Git's quiet missing-object result into a transport error.
  const local = { allowFailure: true, localRead: true };
  const known = git(
    cwd,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", copy + "^{commit}"],
    local,
  );
  if (known.status === 1 && !known.stderr) return false;
  if (!known.ok) throw new Error("Cannot resolve the proposed landing commit");
  const held = git(cwd, ["merge-base", "--is-ancestor", copy, main], local);
  if (!held.ok && held.status !== 1) throw new Error("Cannot check the proposed landing on main");
  return held.ok;
}

function warnReview(stage, error) {
  // Child errors can include the entire command, request and stderr.
  const code = error?.code ?? error?.name;
  if (Number.isInteger(code)) return warnLanding(stage, `exit ${code}`);
  warnLanding(stage, /^[A-Z][A-Za-z0-9_]{0,48}$/.test(code) ? code : "review operation failed");
}

// Only a locator travels with the staged commit. No verdict from the initiating command
// authorizes a push, and the locator stays fixed across reattachment and land-rebased.
async function reviewLocator(cwd, tip, main = "refs/remotes/origin/main") {
  const fork = git(cwd, ["merge-base", main, tip], { allowFailure: true });
  if (!fork.ok) return null;
  const review = await reviewForPush(cwd, fork.stdout, tip, main);
  if (review?.vetoed) return { vetoed: true };
  if (review?.used) return { used: true };
  const receipt = review?.receipt;
  const proof = receipt?.provenance;
  if (!proof?.task_id || !proof.thread_id) return null;
  const original = receipt.carried_from ?? receipt;
  // Dispatch counts rounds per item. CodeShip counts them per review part in a thread.
  const { round, available, reason } = review.verifier.readDispatchRound({
    item: receipt.item,
    head: original.reviewed_commit,
  });
  if (!available && reason !== "dispatch_ledger_missing") return { unavailable: true };
  if (!round && receipt.item.startsWith("AB#")) return { missingSeat: true };
  return {
    origin: environmentId(),
    taskId: proof.task_id,
    threadId: proof.thread_id,
    reviewer: original.reviewer,
    round: proof.round,
    dispatchRound: round?.round ?? null,
    item: receipt.item,
    base: original.base,
    reviewBase: proof.base,
    head: original.reviewed_commit,
    tree: git(cwd, ["rev-parse", original.reviewed_commit + "^{tree}"]).stdout,
  };
}

async function peerDecision(request) {
  // Never look up the verifier in the candidate's node_modules or on its PATH.
  const cli = path.join(os.homedir(), ".local", "bin", "t3");
  let answer;
  try {
    const { stdout } = await promisify(execFile)(
      cli,
      ["environment", "landing-review", JSON.stringify(request)],
      {
        cwd: os.homedir(),
        timeout: 30_000,
        maxBuffer: 16384,
        killSignal: "SIGKILL",
      },
    );
    answer = JSON.parse(stdout);
  } catch (error) {
    warnReview("ask the review origin", error);
    if (error.code === "ENOENT") return "landing review cli missing";
    if (error.killed || error.signal === "SIGKILL") return "review origin timed out";
    if (error instanceof SyntaxError) return "invalid review answer";
    const reason = /landing-review: ([a-z ]{1,64})/.exec(error.stderr)?.[1]?.trim();
    return [
      "review origin unlinked",
      "review link disabled",
      "review link refused",
      "review origin needs an update",
      "review origin timed out",
      "invalid review answer",
      "review link storage unavailable",
    ].includes(reason)
      ? reason
      : "review origin unavailable";
  }
  if (!isDeepStrictEqual(answer?.request, request)) return "replayed or mismatched review answer";
  if (answer.verdict === "approved") return null;
  return typeof answer.verdict === "string" && /^[a-z ]{1,64}$/.test(answer.verdict)
    ? answer.verdict
    : "invalid review answer";
}

function remoteReviewInput() {
  const encoded = process.env[REMOTE_REVIEW_ENV];
  if (process.env[REMOTE_WORKER_ENV] !== "1" || !encoded) return null;
  try {
    const locator = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (locator.vetoed) return { reason: "review vetoed on the review origin" };
    if (locator.used) return { reason: "review already used on main" };
    if (locator.missingSeat) return { reason: "missing review seat" };
    if (locator.unavailable) return { reason: "review origin unavailable" };
    return { locator };
  } catch (error) {
    warnReview("read the review locator", error);
    return { reason: "invalid review locator" };
  }
}

async function verifyRemoteReview(cwd, base, head, items, verifier, locator) {
  const reviewedCommit = locator.head;
  const refuse = (reason) => ({ reviewedCommit, reason });
  if (
    ![reviewedCommit, locator.base, locator.reviewBase, locator.tree].every(
      (id) => typeof id === "string" && OBJECT_ID.test(id),
    ) ||
    !(items.has(null)
      ? /^commit:[a-f0-9]{7,64}$/.test(locator.item) &&
        reviewedCommit.startsWith(locator.item.slice(7))
      : items.has(locator.item))
  )
    return { reviewedCommit: null, reason: "wrong review scope" };
  const manifest = JSON.parse(git(cwd, ["show", base + ":machine-config.json"]).stdout);
  const peers = Object.values(manifest.machines ?? {}).map(
    (entry) => entry.codeship_environment_id,
  );
  const host = environmentId();
  if (host === locator.origin || !peers.includes(host) || !peers.includes(locator.origin))
    return refuse("unknown review peer");
  if (git(cwd, ["rev-parse", reviewedCommit + "^{tree}"]).stdout !== locator.tree)
    return refuse("wrong review tree");
  if (reviewedCommit === head && locator.base !== base) return refuse("wrong review base");
  if (!reviewApplies(cwd, base, head, locator.base, reviewedCommit, verifier))
    return refuse("wrong review head or non-identical rebase");
  const refusal = publisherRefusal(cwd, verifier, reviewedCommit, locator.base, head, base);
  if (refusal) return refuse(refusal);
  const repository = normalizeOriginUrl(git(cwd, ["remote", "get-url", "origin"]).stdout);
  const run = validateRemoteRunName(path.basename(process.env[REMOTE_RUN_DIR_ENV]));
  const reason = await peerDecision({
    ...locator,
    host,
    run,
    challenge: randomUUID(),
    repository: createHash("sha256").update(repository).digest("hex"),
    oldMain: base,
    newMain: head,
    candidateTree: git(cwd, ["rev-parse", head + "^{tree}"]).stdout,
  });
  if (reason) return refuse(reason);
  return { reviewedCommit };
}

function hostReviewRefusal(cwd, verifier, receipt, records, receipts) {
  const { item, provenance: proof } = receipt;
  const { reviewed_commit: head, base, reviewer } = receipt.carried_from ?? receipt;
  const task = records.find((row) => row.taskId === proof?.task_id);
  if (!proof?.task_id || !task || task.threadId !== proof.thread_id) return "missing review task";
  const dispatch = verifier.readDispatchRound({ item, head });
  if (!dispatch.available && dispatch.reason !== "dispatch_ledger_missing")
    return "landing host review service unavailable";
  if (
    (item.startsWith("AB#") || dispatch.round) &&
    (!verifier.FULL_REVIEW_SCOPES.includes(dispatch.round?.cause) ||
      !dispatch.seats.some(
        (seat) => seat.chat === task.threadId && seat.reviewer === task.reviewer.providerInstanceId,
      ))
  )
    return "missing review seat";
  const evidence = verifier.verifyReviewEvidence({
    item,
    taskId: proof.task_id,
    commit: head,
    base,
    reviewer,
    worktree: cwd,
    existingReceipts: receipts,
  });
  if (!evidence.ok) return "missing approval on the landing host";
  const verified = evidence.provenance;
  if (
    verified.reviewer !== proof.reviewer ||
    verified.reviewer_thread_id !== proof.reviewer_thread_id ||
    verified.thread_id !== proof.thread_id ||
    verified.round !== proof.round
  )
    return "wrong review task";
  if (verified.base !== proof.base) return "wrong review base";
  if (verified.tree !== proof.tree) return "wrong review tree";
  return null;
}

function publisherRefusal(cwd, verifier, reviewedCommit, originalBase, head, base, receipt) {
  const receipts = verifier.readApprovalReceipts();
  if (proposedCarryLanded(cwd, reviewedCommit, base)) return "review already used on main";
  if (verifier.approvalLandedOn(cwd, { reviewed_commit: reviewedCommit }, base, { receipts }))
    return "review already used on main";
  for (const [subject, parent] of new Map([
    [reviewedCommit, originalBase],
    [head, base],
  ])) {
    const records = verifier.readCodeshipReviewRecords({ head: subject });
    if (!records.available) return "landing host review service unavailable";
    if (
      records.records.some(
        (row) =>
          row.status === "completed" && ["blocked", "changes_required"].includes(row.verdict),
      ) ||
      verifier.findCoveringApproval(cwd, {
        base: parent,
        head: subject,
        receipts: receipts.filter((entry) => entry.reviewed_commit === subject),
      }).vetoed
    )
      return "review vetoed on the landing host";
    if (receipt && subject === reviewedCommit) {
      const reason = hostReviewRefusal(cwd, verifier, receipt, records.records, receipts);
      if (reason) return reason;
    }
  }
  return null;
}

async function reviewForPush(cwd, base, head, tip = base) {
  const items = reviewItems(cwd, base, head);
  if (!items.size) return null;
  // A named origin (including a refusal there) is authoritative throughout this run.
  const input = remoteReviewInput();
  if (input?.reason) return { reviewedCommit: null, reason: input.reason };
  const file = path.join(os.homedir(), ".agents", "tools", "review-receipt.mjs");
  const verifier = await import(pathToFileURL(file).href);
  if (input) return verifyRemoteReview(cwd, base, head, items, verifier, input.locator);
  const worker = process.env[REMOTE_WORKER_ENV] === "1";
  let reviewedCommit = null;
  let used = false;
  // A stack gets one approval of the entire range. A Task's intermediate head never suffices.
  for (const item of items) {
    const coverage = verifier.findCoveringApproval(cwd, { base, head, item, tip });
    if (coverage.landed) used = true;
    if (coverage.vetoed) return { reviewedCommit: head, vetoed: true, reason: "review vetoed" };
    const { receipt } = coverage;
    const subject = receipt ?? coverage.nearest?.receipt ?? coverage.landed?.receipt;
    reviewedCommit ??= subject?.carried_from?.reviewed_commit ?? subject?.reviewed_commit ?? null;
    if (!coverage.covered || receipt?.verdict !== "approved" || (item && receipt.item !== item))
      continue;
    const origin = receipt.carried_from ?? receipt;
    if (
      !reviewApplies(
        cwd,
        base,
        head,
        origin.base,
        origin.reviewed_commit,
        verifier,
        receipt.carried_from ? undefined : coverage.proof,
      )
    )
      continue;
    if (worker) {
      const subject = origin.reviewed_commit;
      const reason = publisherRefusal(cwd, verifier, subject, origin.base, head, base, receipt);
      if (reason) return { reviewedCommit: subject, reason };
    } else if (proposedCarryLanded(cwd, origin.reviewed_commit, tip)) {
      return {
        reviewedCommit: origin.reviewed_commit,
        used: true,
        reason: "review already used on main",
      };
    }
    return {
      receipt,
      verifier,
      reviewedCommit: receipt.carried_from?.reviewed_commit ?? receipt.reviewed_commit,
      landed: () => recordCarry(cwd, base, head, receipt, verifier),
    };
  }
  const scope = [...items].join(", ");
  if (used) return { reviewedCommit, used, reason: "review already used on main" };
  return {
    reviewedCommit,
    reason: worker
      ? "missing approval on the review origin"
      : scope
        ? `no covering approval for ${scope}`
        : "no covering approval",
  };
}

class ReviewRefused extends Error {
  static prefix(base, commit) {
    return `No independent approval for ${base}..${commit} `;
  }

  constructor(base, commit, reviewedCommit, reason) {
    super(
      `${ReviewRefused.prefix(base, commit)}(reviewed ${reviewedCommit ?? "none"}): ${reason}. Check the review on the environment that started it.`,
    );
    this.result = { status: "review-failed", commit, base, reviewedCommit };
    if (process.env[REMOTE_WORKER_ENV] === "1" && /^[a-z ]{1,80}$/.test(reason))
      this.result.reason = reason;
  }
}

async function requireReview(cwd, base, head) {
  const review = await reviewForPush(cwd, base, head).catch((error) => {
    if (process.env[REMOTE_WORKER_ENV] === "1") warnReview("verify on the landing host", error);
    throw new ReviewRefused(
      base,
      head,
      null,
      process.env[REMOTE_WORKER_ENV] === "1"
        ? "landing host review service unavailable"
        : error.message,
    );
  });
  if (review?.reason) throw new ReviewRefused(base, head, review.reviewedCommit, review.reason);
  return review;
}

/**
 * Holds main's landing turn while `run(turn, signal, pushMain, publishCandidate, progress)` runs, renewing up to the
 * turn's end. `signal` aborts on turn loss; `pushMain` moves main with the lease; `publishCandidate` publishes the
 * candidate on it. `progress(step, limitMs)` names the step the lease shows; one that outlasts its limit loses the turn.
 */
async function runWithTurn(
  {
    every = repeatEvery,
    after = runAfter,
    mainCallMs = MAIN_CALL_MS,
    lostTurnGraceMs = LOST_TURN_GRACE_MS,
    ...options
  },
  run,
) {
  const now = options.now ?? Date.now;
  const awakeClock = options.awakeClock ?? awakeNow;
  const turn = await acquireAsync(options);
  const lost = new AbortController();
  let step;
  const progress = (name, limitMs = TURN_STEP_MAX_MS) => {
    step = { name, at: now(), since: awakeClock(), limitMs };
  };
  progress("taken");
  const stepFields = () => ({ step: step.name, step_at: new Date(step.at).toISOString() });
  // The last confirmed lease. Null once the push or the release has finished handling it.
  let current = turn;
  // Parsed payload of the last confirmed lease (updated with `candidate` once publication confirms).
  let data = null;
  // A renewal of `current` whose answer was lost, which origin may hold instead.
  let pending = null;
  let pendingCandidate = null;
  let candidatePresent = false;
  let candidateMaybePresent = false;
  let cancel = () => {};
  let releaseConfirmed = true;
  const lose = (reason) => {
    if (lost.signal.aborted) return;
    process.stderr.write(`landing turn: lost main's landing turn: ${reason}\n`);
    lost.abort(new Error(reason));
  };
  const loseTaken = () => lose("another lander took the lease after it ran out.");
  const forgetTurn = () => {
    current = null;
    forgetHolder(options.cwd, turn);
  };
  /** Resends the same conditional renewal: reading the old commit alone cannot rule out a late write. */
  const settle = () => {
    if (pending === null) return true;
    const took =
      pendingCandidate !== null
        ? moveLeaseAndCandidate(options, current, pending, pendingCandidate)
        : moveLease(options, current, pending);
    if (took) {
      current = pending;
      if (pendingCandidate !== null) {
        data = { ...data, candidate: pendingCandidate };
        candidatePresent = true;
      }
    } else {
      forgetTurn();
    }
    pending = null;
    pendingCandidate = null;
    return took;
  };
  const releaseTurn = () => {
    if (current === null) return true;
    const released = release(options, current, {
      pending,
      turn,
      deleteCandidate: candidatePresent || candidateMaybePresent,
    });
    current = null;
    pending = null;
    pendingCandidate = null;
    candidatePresent = false;
    candidateMaybePresent = false;
    if (!released) releaseConfirmed = false;
    return released;
  };
  const patience = { failingMs: options.failingMs, pollMs: options.pollMs, awakeClock };
  /** The commit origin's `branch` is at, or null, read past failures of origin until `signal` aborts. */
  const readTip = async (branch, signal) => {
    const ref = `refs/heads/${branch}`;
    const refs = await readPastFailures(
      (limit) => {
        const callMs = Math.min(options.callMs ?? LEASE_CALL_MS, limit);
        return remoteRefsAsync({ ...options, callMs }, [ref], { signal });
      },
      { ...patience, signal },
    );
    return refs.get(ref) ?? null;
  };
  /**
   * Whether origin's `branch` is at `candidate` or descends from it: once a push that gave back the lease reached
   * origin, other landers may move main on before this one reads it.
   */
  const mainHolds = async (branch, candidate) => {
    const tip = await readTip(branch);
    if (tip === null || tip === candidate) return tip === candidate;
    const fetchTip = [...FETCH_OBJECTS, options.remote, tip];
    await readPastFailures(
      (limit) =>
        fetchAwake(options.cwd, fetchTip, {
          timeoutMs: Math.min(mainCallMs, limit),
          retryOnWake: limit === Infinity,
          awakeClock,
          after,
        }),
      patience,
    );
    const ancestry = ["merge-base", "--is-ancestor", candidate, tip];
    const { status, stderr } = await gitAsync(options.cwd, ancestry, { allowFailure: true });
    if (status === 0 || status === 1) return status === 0;
    throw new Error(`git merge-base failed: ${stderr}`);
  };
  let result;
  try {
    data = JSON.parse(leaseLine(options.cwd, turn));
    let failing = false;
    /** Renews the lease. False when origin holds no lease of the turn any more, which its caller decides on. */
    const renew = () => {
      if (lost.signal.aborted) return true;
      const at = now();
      if (at >= turnEnd(data)) {
        lose("the turn reached its end.");
        return true;
      }
      const stalledMs = awakeClock() - step.since;
      if (stalledMs >= step.limitMs) {
        lose(
          `the landing made no progress for ${Math.floor(stalledMs / 60_000)} minutes in its "${step.name}" step.`,
        );
        return true;
      }
      try {
        if (!settle()) return false;
        const expiresAt = Math.min(at + LEASE_TTL_MS, turnEnd(data));
        pending = landingCommit(
          options.cwd,
          {
            ...data,
            // The take's commit, under which a worktree of this clone records its lander.
            turn,
            ...stepFields(),
            renewed_at: new Date(at).toISOString(),
            expires_at: new Date(expiresAt).toISOString(),
          },
          current,
        );
        if (!settle()) return false;
        failing = false;
      } catch (error) {
        if (!(error instanceof RemoteFailure)) {
          lose(error.message);
          return true;
        }
        if (!failing) {
          process.stderr.write(
            `landing turn: could not renew the lease: ${error.message}\nTrying again at the next renewal.\n`,
          );
        }
        failing = true;
      }
      return true;
    };
    const renewHeld = () => {
      if (!renew()) loseTaken();
    };
    /**
     * Publishes `candidateSha` atomically with a lease renewal carrying `candidate: candidateSha`. A transient remote
     * failure warns and returns false without failing the holder's landing; CAS loss aborts the turn.
     */
    const publishCandidate = (candidateSha) => {
      if (lost.signal.aborted || current === null) return false;
      if (!OBJECT_ID.test(candidateSha ?? "")) {
        throw new Error(`landing turn: invalid candidate commit "${candidateSha}"`);
      }
      const at = now();
      if (at >= turnEnd(data)) {
        lose("the turn reached its end.");
        return false;
      }
      try {
        if (!settle()) {
          loseTaken();
          return false;
        }
        const expiresAt = Math.min(at + LEASE_TTL_MS, turnEnd(data));
        pending = landingCommit(
          options.cwd,
          {
            ...data,
            candidate: candidateSha,
            turn,
            ...stepFields(),
            renewed_at: new Date(at).toISOString(),
            expires_at: new Date(expiresAt).toISOString(),
          },
          current,
        );
        pendingCandidate = candidateSha;
        candidateMaybePresent = true;
        if (!settle()) {
          loseTaken();
          return false;
        }
        failing = false;
        return true;
      } catch (error) {
        if (!(error instanceof RemoteFailure)) {
          lose(error.message);
          return false;
        }
        failing = true;
        process.stderr.write(
          `landing turn: could not publish candidate commit: ${error.message}\nContinuing without publishing candidate.\n`,
        );
        return false;
      }
    };
    // Main moves only in the push that gives back the exact lease commit the turn holds, so origin refuses the push of a
    // holder whose lease another lander took, however late the holder would learn of it. No renewal may move the lease
    // under the push, so the push starts on a fresh lease and is stopped before that lease runs out. A call's limit counts
    // the machine's sleep, so a push that ran out of it with less time awake runs again, on a renewed lease.
    const pushUnderLease = async (branch, commit, base, review) => {
      progress("push");
      cancel();
      let sent = false;
      let pushMessage = "";
      let failure;
      try {
        while (renew() && !lost.signal.aborted && settle()) {
          const started = awakeClock();
          const expiresAt = Date.parse(JSON.parse(leaseLine(options.cwd, current)).expires_at);
          const leftMs = Math.min(mainCallMs, expiresAt - now());
          if (leftMs <= 0) {
            lose("the lease ran out before the push.");
            break;
          }
          // A failed push can still land. Keep local waiters from taking this turn until its lease is given back.
          recordHolder(options.cwd, turn, { pushing: true });
          sent = true;
          const refspecs = [
            `${commit}:refs/heads/${branch}`,
            `:${LEASE_REF}`,
            ...(candidatePresent ? [`:${CANDIDATE_REF}`] : []),
          ];
          const pushed = await gitAsync(
            options.cwd,
            [
              "push",
              "--quiet",
              "--atomic",
              `--force-with-lease=${LEASE_REF}:${current}`,
              options.remote,
              ...refspecs,
            ],
            { env: { [TURN_ENV]: turn }, allowFailure: true, timeoutMs: leftMs, after },
          );
          if (pushed.ok) {
            candidatePresent = false;
            candidateMaybePresent = false;
            forgetTurn();
            return true;
          }
          pushMessage = pushed.stderr;
          if (remoteLease(options) !== current) {
            // A different lease already rules out this delayed write. Only main still needs checking.
            forgetTurn();
            break;
          }
          if (candidatePresent && remoteRef(options, CANDIDATE_REF) === null) {
            candidatePresent = false;
            candidateMaybePresent = false;
            continue;
          }
          if (!pushed.timedOut || awakeClock() - started >= leftMs) {
            const refusal =
              review &&
              pushMessage
                .split("\n")
                .find((line) => line.startsWith(ReviewRefused.prefix(base, commit)));
            failure = refusal
              ? new ReviewRefused(
                  base,
                  commit,
                  review.reviewedCommit,
                  refusal.match(/\): ([a-z ]{1,80})\./)?.[1] ??
                    "the pre-push hook refused approval",
                )
              : new Error(`git push failed: ${pushMessage}`);
            break;
          }
        }
      } catch (error) {
        if (!sent) throw error;
        failure = error;
      }
      if (!sent) {
        loseTaken();
        return false;
      }
      // A failed push can win after the first readback. Once its conditional release finishes, the push can no
      // longer change main, so this read decides even when another turn has already advanced main.
      const released = releaseTurn();
      try {
        if (await mainHolds(branch, commit)) return true;
        if (!released) throw new Error("could not confirm the release of the push's lease.");
      } catch (error) {
        throw new Error(
          `git push failed, and whether it landed is unknown: ${pushMessage || failure?.message || ""}\n${error.message}`,
          { cause: error },
        );
      }
      if (failure) throw failure;
      lose("another lander took the lease before the push.");
      return false;
    };
    /** Pushes `commit`, checked on `base` or else on origin's tip, and tells whether it landed: false when the turn was lost. */
    const pushMain = async (branch, commit, base) => {
      if (base === undefined) {
        try {
          base = await readTip(branch, lost.signal);
        } catch (error) {
          if (lost.signal.aborted) return false;
          throw error;
        }
      }
      progress("verify");
      const review = await requireReview(options.cwd, base, commit);
      if (review) options.onReview?.(review.reviewedCommit);
      if (branch === "main" && review?.reviewedCommit && review.reviewedCommit !== commit) {
        const file = proposedCarryFile(options.cwd, review.reviewedCommit);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeFileAtomic(file, commit);
      }
      const pushed = await pushUnderLease(branch, commit, base, review);
      if (pushed && review) {
        try {
          review.landed?.();
        } catch (error) {
          warnLanding(`record the approval carried to ${commit}`, error);
        }
      }
      return pushed;
    };
    // A take confirmed late, after a lost answer, has already spent part of its lease.
    if (Date.parse(data.expires_at) - now() < LEASE_TTL_MS - LEASE_RENEW_MS) renewHeld();
    cancel = every(LEASE_RENEW_MS, renewHeld);
    result = await endsWithTurn(
      run(turn, lost.signal, pushMain, publishCandidate, progress),
      lost.signal,
      lostTurnGraceMs,
    );
  } finally {
    cancel();
    releaseTurn();
  }
  return { result, releaseConfirmed };
}

async function withTurn(options, run) {
  return (await runWithTurn(options, run)).result;
}

/**
 * Pushes `head`, a commit verified against main's current commit elsewhere (the upstream sync, the weekly dependency
 * upgrade). The push is a fast-forward, so it takes the turn alone and a main that moved makes git refuse it.
 */
async function pushChecked({ cwd, remote, head, ...options }) {
  const { releaseConfirmed } = await runWithTurn(
    { cwd, remote, ...options },
    async (_turn, _signal, pushMain) => {
      // A checkout that left the commit during the wait is being changed by something else.
      if (git(cwd, ["rev-parse", "HEAD"]).stdout !== head) {
        throw new Error(
          `landing turn: the checkout moved off ${head} while it waited for the turn.`,
        );
      }
      if (!(await pushMain("main", head))) {
        throw new Error("landing turn: lost main's landing turn before the push.");
      }
    },
  );
  return releaseConfirmed;
}

/**
 * Whether sync lease data `holder` still holds main's paths; anything else, an unreadable lease or one expiring further
 * ahead than a lease taken now would included, holds none.
 */
function liveSyncLease(holder, now) {
  const expires = Date.parse(holder?.expires_at);
  const time = now();
  return (
    OBJECT_ID.test(holder?.upstream ?? "") &&
    Array.isArray(holder.paths) &&
    expires > time &&
    expires <= time + SYNC_LEASE_TTL_MS + SYNC_LEASE_SKEW_MS
  );
}

/** Whether sync lease data `holder` is the one run `run` took for the tranche merging `upstream`. */
function ownSyncLease(holder, { upstream, run }) {
  return holder?.upstream === upstream && holder?.run === run;
}

/**
 * Takes or renews run `run`'s sync lease for the tranche merging `upstream`: until SYNC_LEASE_TTL_MS from now, a
 * push to main that does not carry that commit leaves `paths` alone, or waits altogether with `blockAll`. A renewal
 * that names no `blockAll` keeps the lease's. `held` is false while another run's lease is live, or when another
 * writer moved the lease first.
 */
function claimSyncLease({ upstream, run, paths, blockAll, now = Date.now, ...lease }) {
  if (!OBJECT_ID.test(upstream)) throw new Error(`sync lease: not a commit id: ${upstream}`);
  if (typeof run !== "string" || run === "") throw new Error("sync lease: no run named");
  const held = remoteRef(lease, SYNC_LEASE_REF);
  const holder = held === null ? null : readHolder(lease, held);
  const own = ownSyncLease(holder, { upstream, run });
  if (!own && liveSyncLease(holder, now)) return { held: false, expiresAt: holder.expires_at };
  const time = now();
  const data = {
    upstream,
    run,
    host: machineTag(),
    block_all: blockAll ?? (own && holder.block_all === true),
    renewed_at: new Date(time).toISOString(),
    expires_at: new Date(time + SYNC_LEASE_TTL_MS).toISOString(),
    ttl_ms: SYNC_LEASE_TTL_MS,
    paths,
  };
  const commit = landingCommit(lease.cwd, data);
  return moveLease(lease, held, commit, SYNC_LEASE_REF)
    ? { held: true, expiresAt: data.expires_at }
    : { held: false, expiresAt: null };
}

/** Deletes run `run`'s sync lease for the tranche merging `upstream`; false when origin holds none of its own. */
function releaseSyncLease({ upstream, run, ...lease }) {
  const held = remoteRef(lease, SYNC_LEASE_REF);
  if (held === null || !ownSyncLease(readHolder(lease, held), { upstream, run })) return false;
  return moveLease(lease, held, null, SYNC_LEASE_REF);
}

// Enough to tell which change to wait with; a tranche can lease hundreds of the paths one push touches.
const SYNC_PATHS_SHOWN = 5;

function syncLeaseRefusalFromHolder(cwd, holder, { base, head, now }) {
  if (!liveSyncLease(holder, now)) return null;
  // The tranche's own push carries the upstream commit it merges, which nothing else bound for main holds yet.
  const carries = ["merge-base", "--is-ancestor", holder.upstream, head];
  if (git(cwd, carries, { allowFailure: true }).ok) return null;
  const leased = new Set(holder.paths);
  // Without renames, so a leased file a push moves away is listed under its own name too.
  const diff = ["diff", "--name-only", "-z", "--no-renames", base, head, "--"];
  const paths = holder.block_all
    ? []
    : git(cwd, diff, { trimOutput: false })
        .stdout.split("\0")
        .filter((file) => leased.has(file));
  if (!holder.block_all && paths.length === 0) return null;
  const more = paths.length - SYNC_PATHS_SHOWN;
  const touched = `${paths.slice(0, SYNC_PATHS_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  const holds = holder.block_all
    ? `The upstream sync holds main against every other push to main until ${holder.expires_at}.`
    : `The upstream sync holds the files it is resolving until ${holder.expires_at}, and this push touches ${touched}.`;
  return {
    expiresAt: holder.expires_at,
    paths,
    holds,
    message: `${holds} It renews that while it works and releases it when it ends: end your turn, and land again after that time.`,
  };
}

/**
 * Why the sync lease commit `held` (null: origin has none) refuses a push that moves main from `base` to `head`, as
 * `{ expiresAt, paths, holds, message }`, or null when main takes it. `paths` are the leased ones the push touches.
 */
function syncLeaseRefusal(lease, held, { base, head, now }) {
  if (held === null) return null;
  return syncLeaseRefusalFromHolder(lease.cwd, readHolder(lease, held), { base, head, now });
}

/** Async, cached `syncLeaseRefusal` for landing watchers, waits, and under-turn checks. */
async function syncLeaseRefusalAsync(lease, held, { base, head, now, signal, cache } = {}) {
  if (held === null || signal?.aborted) return null;
  const holder = await readHolderAsync(lease, held, { signal, cache });
  if (signal?.aborted) return null;
  return syncLeaseRefusalFromHolder(lease.cwd, holder, { base, head, now });
}

/**
 * The pre-push check: a push to main must come from the lander whose turn origin's lease is (live, and its first
 * lease commit or a renewal, which descends from it), give that lease back, and pass any sync lease. `updates` are
 * the push's `{ localSha, remoteRef, remoteSha }`. The hook cannot see `--atomic`, and GitHub runs no hook of the
 * repository's own, so a push that names both refs without it passes; `land` pushes them atomically.
 */
function verifyPush(options) {
  // At most three reads per verification (refs and both holders), even if every call stalls.
  for (let attempt = 1; ; attempt++) {
    try {
      return verifyLease(options);
    } catch (error) {
      if (!(error instanceof RemoteFailure) || attempt >= 3) throw error;
      sleepSync(1000);
    }
  }
}

function verifyLease({ cwd, remote, env = process.env, updates, now = Date.now }) {
  const main = updates.find(({ remoteRef }) => remoteRef === "refs/heads/main");
  if (main === undefined) return;
  const givesBack = updates.some(
    ({ localSha, remoteRef }) => remoteRef === LEASE_REF && /^0+$/.test(localSha),
  );
  const turn = OBJECT_ID.test(env[TURN_ENV] ?? "") ? env[TURN_ENV] : null;
  const lease = { cwd, remote, callMs: LEASE_CALL_MS / 3 };
  // One listing answers for the turn and the sync lease, so a push costs no call more while no sync holds one.
  const refs = givesBack && turn ? remoteRefs(lease, [LEASE_REF, SYNC_LEASE_REF]) : new Map();
  const held = refs.get(LEASE_REF) ?? null;
  const holder = held ? readHolder(lease, held) : null;
  const ours =
    holder !== null &&
    Date.parse(holder.expires_at) > now() &&
    (held === turn ||
      git(cwd, ["merge-base", "--is-ancestor", turn, held], { allowFailure: true }).ok);
  if (!ours) {
    throw new Error(
      "A push to main needs the landing turn and gives back its lease: land with `node .github/scripts/landing-turn.cjs land`.",
    );
  }
  const refusal = syncLeaseRefusal(lease, refs.get(SYNC_LEASE_REF) ?? null, {
    base: main.remoteSha,
    head: main.localSha,
    now,
  });
  if (refusal) throw new Error(refusal.message);
}

/**
 * Seconds a check may spend on its longest step and still end, with the push, before the turn ends: `leftMs` is what
 * the turn had left when it started, `elapsedMs` the time since. The check counts them awake, so a Mac that sleeps
 * under it can outlast the turn; the turn's end then stops it (withTurn).
 */
function checkBudgetSeconds(leftMs, elapsedMs) {
  return Math.max(1, Math.floor((leftMs - LEASE_RESERVE_MS - elapsedMs) / 1000));
}

function parsePositiveIntEnv(env, name) {
  const raw = readEnvCaseInsensitive(env, name);
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Resolves `CHECK_CHANGED_TEST_STEP_MAX`: pre-turn/speculative checks default to `TURN_MAX_MS / 1000` (10800s) or
 * caller `CHECK_CHANGED_TEST_STEP_MAX` / `CHECK_CHANGED_TIMEOUT`; under-turn checks stay capped at lease `budgetSeconds`.
 */
function resolveTestStepMaxSeconds(budgetSeconds, env = process.env) {
  const explicitMax = parsePositiveIntEnv(env, TEST_STEP_MAX_ENV);
  if (typeof budgetSeconds === "number" && Number.isFinite(budgetSeconds)) {
    const leaseBudget = Math.max(1, Math.floor(budgetSeconds));
    return explicitMax !== null ? Math.min(explicitMax, leaseBudget) : leaseBudget;
  }
  if (explicitMax !== null) return explicitMax;
  const explicitTimeout = parsePositiveIntEnv(env, CHECK_TIMEOUT_ENV);
  if (explicitTimeout !== null) return explicitTimeout;
  return PRE_TURN_TEST_STEP_MAX_SECONDS;
}

function stoppedRebase(cwd) {
  return ["rebase-merge", "rebase-apply"].some((name) =>
    fs.existsSync(git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", name]).stdout),
  );
}

/**
 * Main's commit. Into a ref of this landing's own: any other fetch in this checkout can rewrite FETCH_HEAD before it is
 * read. Atomic, because a named remote's fetch also updates its tracking ref, and a failure there must not leave this
 * one behind. It leaves the event loop free, so a fetch under the turn does not hold back its renewals.
 */
async function fetchMain(cwd, remote, branch, name, call) {
  const fetched = `refs/worktree/landing-turn/${name}`;
  const args = [...FETCH_OBJECTS, "--atomic", remote, `+refs/heads/${branch}:${fetched}`];
  try {
    await fetchAwake(cwd, args, call);
    return git(cwd, ["rev-parse", fetched]).stdout;
  } finally {
    // A fetch stopped once its ref update began may have written it.
    await dropTransientRef(cwd, fetched);
  }
}

/**
 * Deletes a ref this landing's own git wrote, once nothing needs it. A lock held past the wait costs a warning, and the
 * ref that worktree handoff then refuses, never the landing.
 */
async function dropTransientRef(cwd, ref, { lockWaitMs = PACKED_REFS_WAIT_MS } = {}) {
  // Deleting a ref that a stopped or failed fetch never wrote still waits for the lock.
  if (!git(cwd, ["rev-parse", "--verify", "--quiet", ref], { allowFailure: true }).ok) return;
  const dropped = await gitAsync(cwd, ["update-ref", "-d", ref], {
    allowFailure: true,
    config: [["core.packedRefsTimeout", lockWaitMs]],
    timeoutMs: lockWaitMs + CLEANUP_GIT_TIMEOUT_MS,
  });
  if (!dropped.ok) {
    const command = `git -C ${shellQuote(cwd)} update-ref -d ${ref}`;
    warnLanding(`delete ${ref} (\`${command}\` removes it)`, dropped.stderr);
  }
}

/**
 * Finishes the deletions a rebase, its abort or `reset --keep` gave up on: git waits one second for another worktree's
 * packed-refs lock, then exits 0 and leaves the refs that worktree handoff refuses. The AUTO_MERGE even a clean
 * rebase leaves goes too, as handoff refuses it once HEAD moves, and so does the CHERRY_PICK_HEAD of a cherry-pick
 * left pending before the landing: in the clean worktree a landing requires, that pick was empty.
 */
async function dropRebaseRefs(cwd) {
  // Runs in a `finally`: a throw here would replace the rebase's own error, a conflict's files included.
  try {
    if (stoppedRebase(cwd)) return;
    await Promise.all(
      ["REBASE_HEAD", "CHERRY_PICK_HEAD", "AUTO_MERGE"].map((ref) => dropTransientRef(cwd, ref)),
    );
  } catch (error) {
    warnLanding("clear rebase refs", error);
  }
}

/** Remote commit of `refs/heads/${branch}`, keeping the event loop free for lease renewals. */
async function remoteBranchSha(cwd, remote, branch, call) {
  const listing = (
    await fetchAwake(cwd, ["ls-remote", "--refs", remote, `refs/heads/${branch}`], call)
  ).stdout;
  const sha = listing ? listing.split(/\s+/)[0] : null;
  return sha && OBJECT_ID.test(sha) ? sha : null;
}

function holds(cwd, base) {
  return git(cwd, ["merge-base", "--is-ancestor", base, "HEAD"], { allowFailure: true }).ok;
}

/**
 * The commit of `base` that already carries `tip`, or null while `base` lacks its change (AB#12200). Content decides, as
 * a rebase onto a main that changed nearby lines changes the patch; author, date and message, kept by a rebase, name the
 * copy, which replaying `tip` onto its parent must make where a merge driver added a file up. `base` stands in when no
 * commit has them, the content matches and the topic changes something.
 */
function landedOnMain(cwd, base, tip) {
  const isAncestor = (older, newer) =>
    git(cwd, ["merge-base", "--is-ancestor", older, newer], { allowFailure: true }).ok;
  if (isAncestor(tip, base)) return tip;
  if (isAncestor(base, tip)) return null;
  // Exit 1 is a conflict, which still writes the merged tree.
  const merged = git(cwd, ["merge-tree", "--write-tree", "--no-messages", base, tip], {
    allowFailure: true,
  });
  const tree = merged.stdout.split("\n")[0];
  if (!(merged.ok || merged.status === 1) || !OBJECT_ID.test(tree)) return null;
  const differing = git(cwd, ["diff", "--name-only", "-z", "--no-renames", base, tree], {
    trimOutput: false,
  })
    .stdout.split("\0")
    .filter(Boolean);
  if (differing.length > 0) {
    const attributes = git(cwd, ["check-attr", "-z", "--stdin", "merge"], {
      input: differing.join("\0"),
      trimOutput: false,
    }).stdout.split("\0");
    const byDriver = differing.every(
      (_, index) => attributes[index * 3 + 2] === BUDGET_MERGE_DRIVER,
    );
    if (!byDriver) return null;
  }
  const identity = (commit) =>
    git(cwd, ["show", "-s", "--format=%an%x00%ae%x00%ad%x00%B", commit]).stdout;
  const wanted = identity(tip);
  const { stdout: authored } = git(cwd, ["show", "-s", "--format=%at", tip]);
  const fork = git(cwd, ["merge-base", base, tip]).stdout;
  const copies = git(cwd, ["log", "--format=%H %at", `${fork}..${base}`])
    .stdout.split("\n")
    .filter((line) => line.endsWith(` ${authored}`))
    .map((line) => line.split(" ")[0])
    .filter((commit) => identity(commit) === wanted);
  const treeOf = (commit) => git(cwd, ["rev-parse", `${commit}^{tree}`]).stdout;
  if (differing.length === 0) {
    // A topic that changes nothing fits any tree: only its own copy says it landed.
    return copies[0] ?? (treeOf(fork) === treeOf(tip) ? null : base);
  }
  // A lander and the mover it raced can commit under one name in the same second.
  const replays = (copy) => {
    const merge = (args) =>
      git(cwd, ["merge-tree", "--write-tree", "--no-messages", ...args, `${copy}^`, tip], {
        allowFailure: true,
        config: BUDGET_MERGE_CONFIG,
      });
    let replayed = merge([`--merge-base=${tip}^`]);
    // Older Git can replay this merge only when its unique merge base is exactly the requested parent.
    if (replayed.status === 129) {
      const bases = git(cwd, ["merge-base", "--all", `${copy}^`, tip], { allowFailure: true });
      const parent = git(cwd, ["rev-parse", "--verify", `${tip}^`], { allowFailure: true });
      if (!bases.ok || !parent.ok || bases.stdout !== parent.stdout) return false;
      replayed = merge([]);
    }
    return replayed.ok && replayed.stdout.split("\n")[0] === treeOf(copy);
  };
  return copies.find(replays) ?? null;
}

/** Moves this worktree's branch to `commit`, main's copy of what it holds, as a landing would have. */
async function moveToLanded(cwd, commit) {
  const reset = git(cwd, ["reset", "--keep", "--quiet", commit], { allowFailure: true });
  if (!reset.ok) {
    warnLanding(`move this worktree to the landed ${commit}`, new Error(reset.stderr));
    return false;
  }
  await dropRebaseRefs(cwd);
  return true;
}

/** Keep the fetched tip for approval checks. The copy is null if absent, undefined on a failed read. */
async function mainCopyOf(
  { cwd, remote, branch, tip, mainCallMs, after },
  purpose,
  launched = false,
) {
  try {
    const mainCall = { timeoutMs: mainCallMs, awakeClock: awakeNow, after };
    const main = await fetchMain(cwd, remote, branch, randomUUID(), mainCall);
    return { main, copy: landedOnMain(cwd, main, tip) };
  } catch (error) {
    if (!(error instanceof RemoteFailure)) {
      const warning = launched
        ? ". That run may still push. Run land again after fixing this error to follow it"
        : "";
      throw new Error(
        `Checking ${remote}/${branch} ${purpose}${warning}: ${error.message ?? error}`,
        {
          cause: error,
        },
      );
    }
    warnLanding(`read ${remote}/${branch} ${purpose}`, error);
    return {};
  }
}

/**
 * Merges agentContextBudget.json: each value keeps what both sides added to the base. AgentContextBudget.test.ts wants
 * the measured values, so a sum that is wrong fails the checks and nothing lands. Exits 1, a conflict, when it cannot.
 */
function mergeBudgetFiles(baseFile, oursFile, theirsFile) {
  const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
  const [base, ours, theirs] = [baseFile, oursFile, theirsFile].map(read);
  const shape = (value) => Object.keys(value).sort().join("\n");
  const mergeable =
    [ours, theirs].every((side) => shape(side) === shape(base)) &&
    [base, ours, theirs].every((side) => Object.values(side).every(Number.isInteger));
  if (!mergeable) return 1;
  const keys = Object.keys(base);
  const merged = Object.fromEntries(keys.map((key) => [key, ours[key] + theirs[key] - base[key]]));
  fs.writeFileSync(oursFile, `${JSON.stringify(merged, null, 2)}\n`);
  return 0;
}

/**
 * A Mac on battery idle-sleeps after a minute, and check:changed's time limits count the time asleep, so a landing
 * left alone failed on timeouts. macOS holds idle sleep off until `pid` exits; closing the lid still sleeps it.
 */
function keepAwake({
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
  platform = process.platform,
  pid = process.pid,
  run = spawn,
} = {}) {
  if (platform !== "darwin") return;
  const holder = run("/usr/bin/caffeinate", ["-i", "-w", String(pid)], { stdio: "ignore" });
  // A landing without the hold still works while someone keeps the machine awake.
  holder.on("error", () => {});
  holder.unref();
}

// The paths and object ids of a raw diff's `:<mode> <mode> <id> <id> <status>` lines; absent files and submodules have
// no blob.
function rawDiff(output) {
  const header = /^\n*:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/;
  const fields = output.split("\0");
  const paths = [];
  const blobs = [];
  for (let index = 0; index < fields.length; index += 1) {
    const match = header.exec(fields[index]);
    if (!match) continue;
    index += 1;
    paths.push(fields[index]);
    for (const [mode, oid] of [
      [match[1], match[3]],
      [match[2], match[4]],
    ]) {
      if (mode !== "000000" && mode !== "160000") blobs.push(oid);
    }
  }
  return { paths: paths.sort().join("\0"), blobs };
}

// The promisor remote `remote` names, by name or by URL, as callers pass either.
function promisorRemote(cwd, remote) {
  const { stdout } = git(cwd, ["config", "--get-regexp", "^remote\\..*\\.(promisor|url)$"], {
    allowFailure: true,
  });
  const remotes = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^remote\.(.+)\.(promisor|url) (.*)$/.exec(line);
    if (!match) continue;
    const entry = remotes.get(match[1]) ?? {};
    entry[match[2]] = match[3];
    remotes.set(match[1], entry);
  }
  for (const [name, entry] of remotes) {
    if (
      (name === remote || entry.url === remote) &&
      /^(true|yes|on|1)$/i.test(entry.promisor ?? "")
    )
      return name;
  }
  return null;
}

/**
 * The objects of `wanted` the checkout lacks. Apple's git 2.39 ends `cat-file --batch-check` at the first object it
 * may not fetch instead of reporting it missing, so the check resumes after it. Asking origin for an object only the
 * checkout has, such as an unpushed commit's, makes it refuse the whole fetch.
 */
async function missingObjects(cwd, wanted, bounded) {
  const missing = [];
  let rest = [...wanted];
  while (rest.length > 0) {
    const listed = await gitAsync(cwd, ["cat-file", "--batch-check=%(objectname)"], {
      ...bounded,
      allowFailure: true,
      env: { GIT_NO_LAZY_FETCH: "1" },
      input: `${rest.join("\n")}\n`,
    });
    const lines = listed.stdout.split("\n").filter(Boolean);
    for (const line of lines) {
      if (line.endsWith(" missing")) missing.push(line.slice(0, -" missing".length));
    }
    if (listed.ok) return missing;
    const stoppedAt = rest[lines.length];
    if (listed.timedOut || stoppedAt === undefined || !listed.stderr.includes(stoppedAt)) {
      throw new Error(`git cat-file failed: ${listed.stderr}`);
    }
    missing.push(stoppedAt);
    rest = rest.slice(lines.length + 1);
  }
  return missing;
}

/**
 * Git before 2.98 has a stale loose-object cache that can miss a blob an earlier pick merged, so a partial clone asks
 * origin for it beside blobs it really lacks, and origin refuses that whole fetch. With main's side of each file the
 * tips differ in, both sides of every replayed change and of each main change whose paths match one (read to drop
 * changes main has) fetched first, every fetch git makes mid-rebase finds all it names locally and skips origin.
 */
async function prefetchRebaseBlobs(cwd, base, { remote, signal, trackChild, mainCallMs }) {
  const promisor = promisorRemote(cwd, remote);
  if (!promisor) return;
  const bounded = { signal, trackChild, timeoutMs: mainCallMs };
  const raw = ["--raw", "--no-abbrev", "--no-renames", "--no-relative", "-z"];
  try {
    const [tips, commits] = await Promise.all([
      gitAsync(cwd, ["diff-tree", "-r", ...raw, "HEAD", base], bounded),
      gitAsync(cwd, ["log", "--no-merges", "--format=%x01%m", ...raw, `${base}...HEAD`], bounded),
    ]);
    const changes = commits.stdout
      .split("\x01")
      .filter(Boolean)
      .map((chunk) => ({ picked: chunk[0] === ">", ...rawDiff(chunk.slice(1)) }));
    const pickedPaths = new Set(
      changes.filter((change) => change.picked).map((change) => change.paths),
    );
    const wanted = new Set(rawDiff(tips.stdout).blobs);
    for (const change of changes) {
      if (change.picked || pickedPaths.has(change.paths))
        for (const oid of change.blobs) wanted.add(oid);
    }
    if (wanted.size === 0) return;
    const missing = await missingObjects(cwd, wanted, bounded);
    if (missing.length === 0) return;
    await gitAsync(
      cwd,
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "--stdin",
        promisor,
      ],
      {
        ...bounded,
        config: [["fetch.negotiationAlgorithm", "noop"]],
        input: `${missing.join("\n")}\n`,
      },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    // The rebase still fetches what it lacks on its own, as it did before this prefetch.
    console.error(`landing: could not fetch the rebase's file versions first: ${error.message}`);
  }
}

const MIGRATIONS_FILE = "apps/server/src/persistence/Migrations.ts";
/**
 * Migrations.ts's registries: upstream's numbered sequence and the fork's own ledger. Each keeps its migrations as
 * `NNN_Name.ts` in its folder, imports each as `<variable>NNNN`, and tests stop the server's run at one with `stop: N`.
 */
const MIGRATION_REGISTRIES = [
  ["Migrations", "Migration", "toMigrationInclusive", "migration"],
  ["CodeShipMigrations", "CodeShipMigration", "toCodeShipMigrationInclusive", "CodeShip migration"],
].map(([folder, variable, stop, label]) => ({
  folder,
  dir: `apps/server/src/persistence/${folder}`,
  // Kept apart from the import template so fixture copying does not read it as a module this script imports.
  specifier: `./${folder}`,
  variable,
  stop,
  label,
  importLine: new RegExp(`^import ${variable}\\d+ from "\\./${folder}/(\\d+)_(\\w+)\\.ts";$`),
  entryLine: new RegExp(`^ {2}\\[(\\d+), "(\\w+)", ${variable}\\d+\\],$`),
  stopPoint: new RegExp(`\\b${stop}: (\\d+)`, "g"),
}));
// Both registries' stop keys end with it; git's -G takes a regex dialect of its own, so this stays a plain string.
const STOP_POINT_TEXT = "MigrationInclusive: ";
// Unquoted, a name outside ASCII reads back as the file's path.
const UNQUOTED_PATHS = [["core.quotePath", "false"]];

const migrationName = (id, name) => `${String(id).padStart(3, "0")}_${name}`;

/**
 * A registry's migrations in Migrations.ts's `lines`, or null unless its imports and then its entries list the same
 * ones, with rising ids and distinct names.
 */
function parseMigrations(lines, registry) {
  const found = (pattern) =>
    lines.flatMap((line, index) => {
      const match = pattern.exec(line);
      return match ? [{ index, id: Number(match[1]), name: match[2] }] : [];
    });
  const [imports, entries] = [found(registry.importLine), found(registry.entryLine)];
  const same =
    entries.length > 0 &&
    imports.length === entries.length &&
    imports.at(-1).index < entries[0].index &&
    entries.every(
      ({ id, name }, i) =>
        imports[i].id === id && imports[i].name === name && (i === 0 || id > entries[i - 1].id),
    ) &&
    new Set(entries.map(({ name }) => name)).size === entries.length;
  return same ? { imports, entries } : null;
}

/** `text` with each registry's `added` appended to its imports and its entries, as the server writes them. */
function appendMigrations(text, additions) {
  const lines = text.split("\n");
  for (const { registry, added } of additions) {
    if (added.length === 0) continue;
    const { imports, entries } = parseMigrations(lines, registry);
    const variable = (id) => `${registry.variable}${String(id).padStart(4, "0")}`;
    lines.splice(
      entries.at(-1).index + 1,
      0,
      ...added.map(({ id, name }) => `  [${id}, "${name}", ${variable(id)}],`),
    );
    lines.splice(
      imports.at(-1).index + 1,
      0,
      ...added.map(
        ({ id, name }) =>
          `import ${variable(id)} from "${registry.specifier}/${migrationName(id, name)}.ts";`,
      ),
    );
  }
  return lines.join("\n");
}

/**
 * What a commit appended to each registry in Migrations.ts, from its `git show` at the base, ours and theirs, with
 * ours parsed; null unless appending is all it did and ours kept the base's. `state` maps the ids the rebase already
 * renumbered.
 */
function appendedMigrations(stages, state) {
  if (!stages.every(({ ok }) => ok)) return null;
  const key = (id, name) => `${id}_${name}`;
  const additions = [];
  for (const registry of MIGRATION_REGISTRIES) {
    const [base, ours, theirs] = stages.map(({ stdout }) =>
      parseMigrations(stdout.split("\n"), registry),
    );
    if (!base || !ours || !theirs) return null;
    const inBase = new Set(base.entries.map(({ id, name }) => key(id, name)));
    const added = theirs.entries.filter(({ id, name }) => !inBase.has(key(id, name)));
    const moved = state?.get(registry).ids ?? new Map();
    const inOurs = new Set(ours.entries.map(({ id, name }) => key(id, name)));
    const kept = base.entries.every(({ id, name }) => inOurs.has(key(moved.get(id) ?? id, name)));
    // A migration main already has under the same name, such as one a stacked branch landed, is not the branch's to move.
    const oursNames = new Set(ours.entries.map(({ name }) => name));
    if (!kept || added.some(({ name }) => oursNames.has(name))) return null;
    additions.push({ registry, ours, added });
  }
  if (additions.every(({ added }) => added.length === 0)) return null;
  return appendMigrations(stages[0].stdout, additions) === stages[2].stdout ? additions : null;
}

/** The lines `git diff <args>` adds to TypeScript files that name a stop point, with their file and line number. */
function addedStopPoints(cwd, args) {
  const diff = git(
    cwd,
    [
      "diff",
      "-U0",
      "--no-relative",
      "--no-prefix",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      `-G${STOP_POINT_TEXT}`,
      ...args,
      "--",
      "*.ts",
      `:(exclude)${MIGRATIONS_FILE}`,
    ],
    { config: UNQUOTED_PATHS },
  ).stdout;
  const added = [];
  let file = null;
  let header = false;
  let number = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) header = true;
    else if (header && line.startsWith("+++ ")) {
      // Git ends the name with a tab when it holds a space.
      file = line === "+++ /dev/null" ? null : line.slice(4).replace(/\t$/, "");
    } else if (line.startsWith("@@ ")) {
      header = false;
      number = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line)[1]);
    } else if (!header && file && line.startsWith("+")) {
      if (line.includes(STOP_POINT_TEXT)) added.push({ file, number, text: line.slice(1) });
      number++;
    }
  }
  return added;
}

/** `text` with each stop point at a migration the rebase renumbered moved to its new id. */
const moveStopPoints = (text, state) =>
  MIGRATION_REGISTRIES.reduce(
    (moved, registry) =>
      moved.replace(
        registry.stopPoint,
        (_, id) => `${registry.stop}: ${state.get(registry).ids.get(Number(id)) ?? id}`,
      ),
    text,
  );

// A file names a migration file by its folder, and from beside it also as `./NNN_Name.`.
const byFolder = (registry, stem) => `/${registry.folder}/${stem}.`;
const byNeighbor = (stem) => `./${stem}.`;
const isNeighbor = (registry, file) => path.posix.dirname(file) === registry.dir;

/**
 * The text files at `rev`, or in the worktree without one, that name a migration file by one of the old `stems`.
 * Migrations.ts is left out: the renumbering writes its imports.
 */
function stemReferences(cwd, registry, stems, rev) {
  if (stems.length === 0) return [];
  const search = (patterns, pathspec) => {
    const args = ["grep", "-l", "-I", "-F", ...patterns.flatMap((pattern) => ["-e", pattern])];
    const where = [...(rev ? [rev] : []), "--", pathspec, `:(exclude)${MIGRATIONS_FILE}`];
    const found = git(cwd, [...args, ...where], { config: UNQUOTED_PATHS, allowFailure: true });
    // git grep exits 1 when nothing matches.
    if (!found.ok && found.status !== 1) throw new Error(`git grep failed: ${found.stderr}`);
    return found.stdout
      .split("\n")
      .filter(Boolean)
      .map((name) => (rev ? name.slice(rev.length + 1) : name));
  };
  const neighbors = search(stems.map(byNeighbor), `${registry.dir}/`).filter((file) =>
    isNeighbor(registry, file),
  );
  const anywhere = search(
    stems.map((stem) => byFolder(registry, stem)),
    ".",
  );
  return [...new Set([...anywhere, ...neighbors])];
}

/** `text`, the content of `file`, naming each of the old `stems`' migration files by its new one. */
const moveStems = (text, file, registry, stems) =>
  [...stems].reduce((moved, [from, to]) => {
    const next = moved.replaceAll(byFolder(registry, from), byFolder(registry, to));
    return isNeighbor(registry, file) ? next.replaceAll(byNeighbor(from), byNeighbor(to)) : next;
  }, text);

/** Where a registry's `added` migrations move, after ours' last, with the `[from, to]` paths of their files. */
function planMoves(cwd, { registry, ours, added }) {
  let next = ours.entries.at(-1).id + 1;
  const moved = added.map(({ id, name }) => {
    const to = Math.max(id, next);
    next = to + 1;
    return { registry, from: id, id: to, name };
  });
  // Tracked files only: an ignored or untracked file beside them is not the branch's to move.
  const files = git(cwd, ["ls-files", "--", `${registry.dir}/`])
    .stdout.split("\n")
    .filter((file) => path.posix.dirname(file) === registry.dir)
    .map((file) => path.posix.basename(file));
  // A migration's files share its `NNN_Name` stem: `.ts`, `.test.ts`, and suffixed tests such as `.events.test.ts`.
  const own = moved.flatMap(({ from, id, name }) =>
    files
      .filter((file) => file.startsWith(`${migrationName(from, name)}.`))
      .map((file) => file.slice(migrationName(from, name).length))
      .map((extension) =>
        [from, id].map((n) => `${registry.dir}/${migrationName(n, name)}${extension}`),
      ),
  );
  return { registry, moved, own };
}

/**
 * Resolves a rebase stop where main and the picked commit only appended migrations: the commit's new ones move after
 * main's last, and so does what names them. Per registry, `state` keeps across picks each moved id's new one (`ids`),
 * each moved name's id (`final`) and each moved file stem's new one (`stems`). The stop points the branch added since
 * the tree `since`, the last stop's or main's, still hold its own numbers. Returns the moves, or null otherwise.
 */
function renumberMigrations(cwd, state, since) {
  if (git(cwd, ["diff", "--name-only", "--diff-filter=U"]).stdout !== MIGRATIONS_FILE) return null;
  const stages = [1, 2, 3].map((stage) =>
    git(cwd, ["show", `:${stage}:${MIGRATIONS_FILE}`], { allowFailure: true }),
  );
  const additions = appendedMigrations(stages, state);
  if (!additions) return null;
  const plans = additions.map((addition) => planMoves(cwd, addition));
  const own = plans.flatMap((plan) => plan.own);
  const renames = own.filter(([from, to]) => from !== to);
  if (renames.some(([, to]) => fs.existsSync(path.join(cwd, to)))) return null;
  for (const { registry, moved } of plans) {
    const { ids, final, stems } = state.get(registry);
    for (const { from, id, name } of moved) {
      if (from !== id) {
        ids.set(from, id);
        stems.set(migrationName(from, name), migrationName(id, name));
      }
      final.set(name, id);
    }
  }
  // A file renamed since then keeps the lines that stop already moved; read as new, they would move twice.
  const stopPoints = Map.groupBy(
    addedStopPoints(cwd, ["--find-renames", "--cached", since]),
    ({ file }) => file,
  );
  for (const [from, to] of renames) git(cwd, ["mv", from, to]);
  const renamedTo = new Map(renames);
  const edits = new Map();
  const edit = (file, change) => {
    const text = edits.get(file) ?? fs.readFileSync(path.join(cwd, file), "utf8");
    edits.set(file, change(text));
  };
  for (const [file, added] of stopPoints) {
    edit(renamedTo.get(file) ?? file, (text) => {
      const lines = text.split("\n");
      for (const { number } of added) lines[number - 1] = moveStopPoints(lines[number - 1], state);
      return lines.join("\n");
    });
  }
  for (const { registry } of plans) {
    const { stems } = state.get(registry);
    for (const file of stemReferences(cwd, registry, [...stems.keys()])) {
      edit(file, (text) => moveStems(text, file, registry, stems));
    }
  }
  for (const [file, text] of edits) fs.writeFileSync(path.join(cwd, file), text);
  fs.writeFileSync(
    path.join(cwd, MIGRATIONS_FILE),
    `${appendMigrations(
      stages[1].stdout,
      plans.map(({ registry, moved }) => ({ registry, added: moved })),
    )}\n`,
  );
  git(cwd, ["add", "--", MIGRATIONS_FILE, ...renames.map(([, to]) => to), ...edits.keys()]);
  return plans.flatMap(({ moved }) => moved.filter(({ from, id }) => from !== id));
}

/**
 * What a finished rebase that renumbered got wrong. Git follows a renamed migration's file by its content, so a later
 * commit's change can land in a look-alike main file, or keep the old number: the branch then changes a path it never
 * changed. A commit after the last stop applies unrewritten, so a stop point it adds, or a path it imports, can still
 * name an old number: each file must hold the branch's lines at renumbered stop points moved, in their order.
 */
function staleMigrations(cwd, state, { forkPoint, tip, base }) {
  const paths = (from, to) =>
    git(cwd, ["diff", "--name-only", "--no-renames", from, to], { config: UNQUOTED_PATHS })
      .stdout.split("\n")
      .filter(Boolean);
  const renamed = (file) => {
    const registry = MIGRATION_REGISTRIES.find(({ dir }) => path.posix.dirname(file) === dir);
    const match = registry && /^(\d+)_(\w+)(\..+)$/.exec(path.posix.basename(file));
    if (!match || !state.get(registry).final.has(match[2])) return file;
    return `${registry.dir}/${migrationName(state.get(registry).final.get(match[2]), match[2])}${match[3]}`;
  };
  const own = new Set(paths(forkPoint, tip).map(renamed));
  const stale = new Set(paths(base, "HEAD").filter((file) => !own.has(file)));
  const moved = new Map(
    [...state].map(([registry, { ids }]) => [registry, new Set([...ids.keys(), ...ids.values()])]),
  );
  const namesMoved = (text) =>
    MIGRATION_REGISTRIES.some((registry) =>
      [...text.matchAll(registry.stopPoint)].some(([, n]) => moved.get(registry).has(Number(n))),
    );
  // Whole lines in order, not ids or counts: two stop points that each moved wrong would otherwise even out.
  const byFile = (added) => {
    const lines = new Map();
    for (const { file, text } of added.filter(({ text }) => namesMoved(text))) {
      lines.set(file, `${lines.get(file) ?? ""}${text}\n`);
    }
    return lines;
  };
  // Without renames, a file the branch renamed counts whole on both sides, whatever git would pair it with.
  const expected = byFile(
    addedStopPoints(cwd, ["--no-renames", forkPoint, tip]).map(({ file, text }) => {
      const to = renamed(file);
      return {
        file: to,
        text: [...state].reduce(
          (line, [registry, { stems }]) => moveStems(line, to, registry, stems),
          moveStopPoints(text, state),
        ),
      };
    }),
  );
  const actual = byFile(addedStopPoints(cwd, ["--no-renames", base, "HEAD"]));
  for (const file of new Set([...expected.keys(), ...actual.keys()])) {
    if (expected.get(file) !== actual.get(file)) stale.add(file);
  }
  for (const [registry, { stems }] of state) {
    for (const file of stemReferences(cwd, registry, [...stems.keys()], "HEAD")) stale.add(file);
  }
  return [...stale];
}

const CONFLICT_FILES_MAX = 20;

function unmergedFiles(cwd) {
  return git(cwd, ["diff", "--no-relative", "--name-only", "--diff-filter=U", "-z"], {
    allowFailure: true,
    trimOutput: false,
  })
    .stdout.split("\0")
    .filter(Boolean)
    .slice(0, CONFLICT_FILES_MAX);
}

// The rebase sums the budget file itself, so a textual conflict in it does not stop a landing.
const SELF_MERGED_FILES = new Set(["apps/server/src/provider/agentContextBudget.json"]);

// A scan shares one budget across all its git calls, however many branches or migrations it sees.
const GIT_PROBE_MS = 30_000;
const PROBE_UNAVAILABLE = Object.freeze({ kind: "unknown", reason: "probe_unavailable" });

function gitProbe(cwd, { localRead = false } = {}) {
  const deadline = performance.now() + GIT_PROBE_MS;
  return (args, options) => {
    const timeoutMs = Math.ceil(deadline - performance.now());
    if (timeoutMs <= 0) throw new Error("Git probe timed out.");
    return git(cwd, args, { ...options, localRead, timeoutMs });
  };
}

/**
 * Whether the rebase onto `base` renumbers its way past a Migrations.ts conflict. With several commits changing the
 * file only the rebase can tell, pick by pick, so they count as renumbered rather than end a wait that may well land.
 */
function renumbersOnto(probe, base) {
  const fork = probe(["merge-base", "HEAD", base]);
  const range = `${fork.stdout}..HEAD`;
  const commits = probe(["rev-list", "--count", range, "--", MIGRATIONS_FILE]).stdout;
  if (commits !== "1") return true;
  // A commit main already took under another id, as a landed parent branch's, is one the rebase skips.
  const unapplied = ["--cherry-pick", "--right-only", "--no-merges", `${base}...HEAD`];
  if (probe(["rev-list", "--count", ...unapplied, "--", MIGRATIONS_FILE]).stdout === "0") {
    return true;
  }
  const stages = [];
  for (const rev of [fork.stdout, base, "HEAD"]) {
    const stage = probe(["show", `${rev}:${MIGRATIONS_FILE}`], { allowFailure: true });
    if (!stage.ok) {
      // Exit 128 can mean either a deleted registry or an object git could not read.
      if (stage.status === 128 && !probe(["ls-tree", rev, "--", MIGRATIONS_FILE]).stdout) {
        return false;
      }
      throw new Error("Could not read the migration registry.");
    }
    stages.push(stage);
  }
  return appendedMigrations(stages) !== null;
}

/**
 * Git can report a conflict the rebase resolves itself. Only the remaining files should end a wait.
 * @returns {{kind: "clean"} | {kind: "conflict", files: string[]} | {kind: "unknown", reason: "probe_unavailable"}}
 */
function conflictsWith(cwd, base) {
  const probe = gitProbe(cwd);
  let files = [];
  try {
    const merged = probe(["merge-tree", "--write-tree", "--name-only", "-z", "HEAD", base], {
      allowFailure: true,
      trimOutput: false,
    });
    if (merged.ok) return { kind: "clean" };
    if (merged.timedOut || merged.status !== 1) return PROBE_UNAVAILABLE;
    // Missing refs and a failed bounded-git launcher can also exit 1, without a conflict report.
    const end = merged.stdout.indexOf("\0\0");
    if (end < 0) return PROBE_UNAVAILABLE;
    const [tree, ...names] = merged.stdout.slice(0, end).split("\0");
    if (!OBJECT_ID.test(tree)) return PROBE_UNAVAILABLE;
    files = names.filter((name) => !SELF_MERGED_FILES.has(name));
    if (files.includes(MIGRATIONS_FILE) && renumbersOnto(probe, base)) {
      files = files.filter((name) => name !== MIGRATIONS_FILE);
    }
  } catch {
    // A failed renumbering check leaves any other conflicts certain.
    files = files.filter((name) => name !== MIGRATIONS_FILE);
    if (files.length === 0) return PROBE_UNAVAILABLE;
  }
  return { kind: "conflict", files: files.slice(0, CONFLICT_FILES_MAX) };
}

/**
 * Rebases HEAD onto `base` unless HEAD holds it already. A conflict must not leave the worktree in the middle of the
 * rebase: the next landing would refuse it. Two branches that each appended a migration conflict in Migrations.ts
 * alone; the later one's migrations are renumbered after main's and the rebase goes on. `progress` hears the
 * rebase start once its prefetch has ended, so a turn's step limit times the two apart.
 */
async function rebaseOnto(
  cwd,
  base,
  {
    remote = "origin",
    signal,
    trackChild,
    report = () => {},
    progress = () => {},
    mainCallMs = MAIN_CALL_MS,
    onRebasedHead = () => {},
  } = {},
) {
  throwIfAborted(signal);
  if (holds(cwd, base)) return;
  await prefetchRebaseBlobs(cwd, base, { remote, signal, trackChild, mainCallMs });
  progress("rebase");
  const tip = git(cwd, ["rev-parse", "HEAD"]).stdout;
  const state = new Map(
    MIGRATION_REGISTRIES.map((registry) => [
      registry,
      { ids: new Map(), final: new Map(), stems: new Map() },
    ]),
  );
  const moves = [];
  let since = base;
  // The rebase rewrites the hooks too, so a conflict in one would leave git unable to run it, even to abort.
  // The lander holds the worktree's lock, which is all they check.
  const noHooks = ["core.hooksPath", "/dev/null"];
  const abort = () =>
    gitAsync(cwd, ["rebase", "--abort"], { config: [noHooks], allowFailure: true, trackChild });
  let args = ["rebase", base];
  // Cleared once at the end, not by giving git a longer wait: it deletes them three times a commit, and a lock held for
  // minutes would hold main's turn that long each time.
  try {
    for (;;) {
      try {
        // Main gains tool text while a lander waits; the driver merges it, whatever git config says.
        await gitAsync(cwd, args, {
          // Without autostash the rebase refuses a dirty worktree, so undoing it below cannot lose an edit.
          config: [...BUDGET_MERGE_CONFIG, ["rebase.autoStash", "false"], noHooks],
          env: { GIT_EDITOR: "true" },
          signal,
          trackChild,
        });
        break;
      } catch (error) {
        if (!stoppedRebase(cwd)) throw error;
        let moved = null;
        try {
          if (!signal?.aborted) moved = renumberMigrations(cwd, state, since);
          if (moved) since = git(cwd, ["write-tree"]).stdout;
        } catch (renumberError) {
          await abort();
          throw renumberError;
        }
        if (moved) {
          moves.push(...moved);
          args = ["rebase", "--continue"];
          continue;
        }
        if (!signal?.aborted) {
          error.landingStatus = "conflict";
          // Git prints the CONFLICT lines to stdout, which the error drops, and the abort below erases the index that
          // names them. Without them the agent cannot tell what to resolve and lands the same branch again.
          error.conflictFiles = unmergedFiles(cwd);
          if (error.conflictFiles.length > 0) {
            const names = error.conflictFiles.map((file) => JSON.stringify(file).slice(1, -1));
            error.message += `\nconflicting files: ${names.join(", ")}`;
          }
        }
        await abort();
        throw error;
      }
    }
    if (moves.length > 0) {
      // Kept rebased, the branch would hold main, and the next landing would not check it again.
      const undo = () => git(cwd, ["reset", "-q", "--keep", tip]);
      let stale;
      try {
        const forkPoint = git(cwd, ["merge-base", tip, base]).stdout;
        stale = staleMigrations(cwd, state, { forkPoint, tip, base });
      } catch (error) {
        undo();
        throw error;
      }
      if (stale.length > 0) {
        undo();
        const error = new Error(
          `git rebase stopped: renumbering migrations would leave old numbers in ${stale.join(", ")}`,
        );
        error.landingStatus = "conflict";
        error.conflictFiles = stale.slice(0, CONFLICT_FILES_MAX);
        throw error;
      }
      for (const { registry, from, id } of moves)
        report(`renumbered ${registry.label} ${from} -> ${id}`);
    }
    // Before the ref cleanup below, which can wait out a lock: a stop during that wait must find the head recorded.
    onRebasedHead(git(cwd, ["rev-parse", "HEAD"]).stdout, base, tip);
  } finally {
    await dropRebaseRefs(cwd);
  }
}

/**
 * Other local worktrees whose branch is ahead of `base` and changes a file HEAD changes, with the shared files.
 * Agents search main before building something, so work parked on another worktree's branch stays invisible until
 * two designs collide at landing.
 */
function overlappingWorktrees({ cwd, base, report = () => {} }) {
  const probe = gitProbe(cwd, { localRead: true });
  let warned = false;
  const read = (args) => {
    let result;
    try {
      result = probe(args);
    } catch {
      // Reported below, as a read that ended with a warning is.
    }
    if (!result || result.stderr) {
      if (!warned)
        report(
          `landing: ${PROBE_UNAVAILABLE.reason} (git ${args[0]}). Worktree overlap results may be incomplete.`,
        );
      warned = true;
    }
    return result?.stdout ?? "";
  };
  const changed = (ref) =>
    read([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-only",
      `${base}...${ref}`,
    ])
      .split("\n")
      .filter(Boolean);
  const seen = new Set();
  const mine = new Set(changed("HEAD"));
  if (mine.size === 0) return [];
  const top = read(["rev-parse", "--show-toplevel"]);
  if (!top) return [];
  const self = path.resolve(top);
  const overlaps = [];
  for (const block of read(["worktree", "list", "--porcelain"]).split("\n\n")) {
    const fields = Object.fromEntries(
      block.split("\n").map((line) => {
        const space = line.indexOf(" ");
        return space < 0 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
      }),
    );
    if (!fields.worktree || fields.bare !== undefined || fields.prunable !== undefined) continue;
    // Git for Windows lists `C:/…`: the lander reads the path as this system writes it.
    const worktree = path.resolve(fields.worktree);
    if (!landingCheckout(worktree) && fields.HEAD) seen.add(fields.HEAD);
    if (worktree === self || landingCheckout(worktree)) continue;
    if (!fields.HEAD) continue;
    const shared = changed(fields.HEAD).filter((file) => mine.has(file));
    if (shared.length > 0) {
      overlaps.push({
        branch:
          fields.branch?.replace(/^refs\/heads\//, "") ?? `(detached ${fields.HEAD.slice(0, 10)})`,
        worktree,
        files: shared,
      });
    }
  }
  // Git versions without --start-after still support one sorted snapshot. Compare immutable heads
  // and read the ref set again before describing the result as complete.
  const readPins = () =>
    read([
      "for-each-ref",
      `--no-merged=${base}`,
      "--format=%(refname) %(objectname) %(symref)",
      "refs/archive/t3-saved/",
    ]);
  const saved = readPins();
  let incomplete = false;
  for (const [pin] of saved.matchAll(/^[^\n]+/gm)) {
    const [ref, head, symbolic] = pin.split(" ");
    // Must stay aligned with savedWorkRef in apps/server/src/workspace/WorktreeOwnershipStore.ts (manual and idle/ pins).
    if (
      symbolic ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
      !/^refs\/archive\/t3-saved\/(?:idle\/)?[a-f0-9]{64}\/(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(
        ref,
      ) ||
      !ref.endsWith("/" + head)
    ) {
      incomplete = true;
      continue;
    }
    if (seen.has(head)) continue;
    seen.add(head);
    const files = changed(head).filter((file) => mine.has(file));
    if (files.length > 0)
      overlaps.push({ branch: `saved ${head.slice(0, 10)}`, worktree: "local queue", files });
  }
  if (incomplete || readPins() !== saved) {
    report("Could not inspect every saved branch for overlap.");
  }
  return overlaps;
}

/** The overlap listing a lander reads before its rebase, checks and wait, so it can reconcile first. */
function formatOverlaps(overlaps) {
  if (overlaps.length === 0) return "";
  const lines = [
    `Other local worktrees have unmerged work on files this change also changes (a report, not a refusal):`,
  ];
  for (const { branch, worktree, files } of overlaps) {
    lines.push(`- ${branch} (${worktree})`, ...files.map((file) => `    ${file}`));
  }
  return lines.join("\n");
}

const LOCAL_SLOT_POLL_MS = 250;
// A wait for a checkout slot lasted up to an hour, and a conflict with the main that moved meanwhile showed only after
// it. Looking this often keeps that wait from outliving the conflict.
const SLOT_WAIT_REBASE_MS = 30 * 1000;
const CLEANUP_GIT_TIMEOUT_MS = 15 * 1000;
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };
const QUEUE_FOLDER = "queue";
const QUEUE_TICKET = /^wait-(\d+)-[0-9a-f-]+\.lock$/;
// Unique name for transient under-turn overflow slots so unlinked lockfiles never collide on inode reuse.
const EXTRA_SLOT_NAME = /^extra-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PRIVATE_SLOT_NAME = /^private-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A temp-folder checkout of a landing from before the pool; a killed one stayed on disk and in `git worktree list`.
const OLD_CHECKOUT = /^t3-landing-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SQLITE_BUSY = 5;
const SQLITE_CANTOPEN = 14;
// Node exits on these without running `finally`.
const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];

function reraiseStop(stopSignal) {
  try {
    process.kill(process.pid, stopSignal);
  } catch {
    process.exit(stopSignal === "SIGHUP" ? 129 : stopSignal === "SIGINT" ? 130 : 143);
  }
}

function warnLanding(what, error) {
  const [reason] = String(error?.message ?? error).split("\n");
  process.stderr.write(`landing: could not ${what}: ${reason}\n`);
}

function isSqliteCode(error, code) {
  return typeof error?.errcode === "number" && (error.errcode & 0xff) === code;
}

function isSqliteBusy(error) {
  return isSqliteCode(error, SQLITE_BUSY);
}

function isTransientWin32CantOpen(
  error,
  file,
  {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass platform.
    platform = process.platform,
    existsSync = fs.existsSync,
  } = {},
) {
  return (
    platform === "win32" && isSqliteCode(error, SQLITE_CANTOPEN) && existsSync(path.dirname(file))
  );
}

function resolveWarmLimit(warmLimit, policy = readMachineCheckPolicy()) {
  if (Number.isInteger(warmLimit) && warmLimit >= 1) return warmLimit;
  return landingCheckSlots(policy, process.env);
}

/**
 * Takes an exclusive SQLite transaction on `file` when no other process holds it, returning the open connection or
 * null when busy. The OS releases the lock when its process exits, killed or not. Open the file only through SQLite:
 * closing any other handle to it drops this process's lock.
 */
const MAX_UNIQUE_LOCK_ATTEMPTS = 16;

function lockFile(file, { openDatabase, platform, existsSync, tolerateCantOpen = true } = {}) {
  const open = openDatabase ?? ((target) => new (require("node:sqlite").DatabaseSync)(target));
  let db = null;
  try {
    db = open(file);
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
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
      isSqliteBusy(error) ||
      (tolerateCantOpen && isTransientWin32CantOpen(error, file, { platform, existsSync }))
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Removes a SQLite lock file whose exclusive transaction `db` holds, safely on POSIX and Windows (same pattern as
 * scripts/check-changed.ts). Returns false on Windows when another process opened the file between close and unlink.
 */
function removeLockFile(file, db) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
  const win32 = process.platform === "win32";
  let removed = true;
  if (!win32) {
    try {
      fs.rmSync(file, { force: true });
    } finally {
      db.close();
    }
  } else {
    db.close();
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      if (error?.code === "EBUSY" || error?.code === "EPERM") return false;
      throw error;
    }
  }
  try {
    fs.rmSync(`${file}-journal`, { force: true });
  } catch {
    // Best-effort cleanup of any leftover SQLite journal beside the removed lock.
  }
  return removed;
}

/** Takes checkout `slotName` when no other process holds it, returning the connection that holds it, else null. */
function lockCheckout(folder, slotName, options) {
  const file = path.join(folder, `${slotName}.lock`);
  const db = lockFile(file, options);
  if (!db) return null;
  // A legacy numeric overflow lock may have been unlinked by a concurrent sweeper right before BEGIN EXCLUSIVE.
  if (!fs.existsSync(file)) {
    db.close();
    return null;
  }
  return db;
}

/**
 * Where the clone whose Git folder is `common` keeps its checkouts: the user's cache folder, outside the clone, since
 * Node and TypeScript look for packages in every parent folder's node_modules, and the clone's own would hide a
 * dependency the commit lacks.
 */
function checkoutsFolder(common) {
  const clone = createHash("sha256").update(common).digest("hex").slice(0, 16);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
  return path.join(landingCheckoutsRoot(os.homedir(), process.env, process.platform), clone);
}

/** The claim lives through the last local check. The rebased process takes a fresh claim. */
async function reserveLanding(cwd, claims, statfs = fs.statfsSync) {
  const common = fs.realpathSync.native(commonGitDir(cwd));
  const cache = checkoutsFolder(common);
  const demands = new Map();
  const add = (folder, estimate) => {
    let existing = path.resolve(folder);
    while (!fs.existsSync(existing) && path.dirname(existing) !== existing)
      existing = path.dirname(existing);
    const { bavail, bsize } = statfs(existing);
    const freeBytes = Number(bavail) * Number(bsize);
    if (!Number.isSafeInteger(freeBytes) || freeBytes < 0 || !(bsize > 0))
      throw new Error("Invalid free space");
    const id = String(fs.statSync(existing, { bigint: true }).dev);
    const other = demands.get(id);
    demands.set(id, {
      id,
      folder: other && other.freeBytes <= freeBytes ? other.folder : existing,
      freeBytes: Math.min(other?.freeBytes ?? Infinity, freeBytes),
      peakBytes: (other?.peakBytes ?? 0) + estimate.peakBytes,
      rollbackBytes: (other?.rollbackBytes ?? 0) + estimate.rollbackBytes,
    });
  };
  // A partial clone lacks some file versions, and Git before 2.36 the format. Neither is worth a fetch or a refusal.
  const tree = git(cwd, ["ls-tree", "-r", "--format=%(objectsize)", "HEAD"], {
    timeoutMs: LEASE_CALL_MS,
    allowFailure: true,
    env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  });
  const checkout = tree.ok
    ? estimateCheckoutBytes(tree.stdout)
    : workspaceDemand("checkout").peakBytes;
  add(common, workspaceDemand("metadata"));
  add(cwd, workspaceDemand("restore", 1, checkout, checkout));
  const install = fs.existsSync(path.join(cwd, LOCKFILE))
    ? workspaceDemand("landing")
    : workspaceDemand("metadata");
  add(cache, { ...install, peakBytes: install.peakBytes + checkout });
  const folder = path.join(path.dirname(cache), "capacity");
  const low = await claimWorkspaceCapacity([...demands.values()], claims, folder, new Map());
  if (!low) return null;
  const { freeBytes, folder: location, rollbackBytes } = low.demand;
  return {
    status: "low-disk",
    folder: location,
    freeBytes,
    requiredBytes: low.reservedBytes + rollbackBytes,
  };
}

/** Whether `worktree` is a checkout a landing checks a commit in, not one holding work. */
function landingCheckout(worktree) {
  const cloneDir = path.dirname(worktree);
  const base = path.basename(worktree);
  const pooled =
    path.basename(path.dirname(cloneDir)) === CHECKOUTS_FOLDER &&
    /^[0-9a-f]{16}$/.test(path.basename(cloneDir)) &&
    (/^\d+$/.test(base) || EXTRA_SLOT_NAME.test(base) || PRIVATE_SLOT_NAME.test(base));
  return pooled || OLD_CHECKOUT.test(base) || isRemoteLandingWorktree(worktree);
}

function listQueueTickets(queueDir) {
  let entries;
  try {
    entries = fs.readdirSync(queueDir);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return entries.filter((name) => QUEUE_TICKET.test(name)).sort();
}

/** True when `name` is still held by a live waiter; removes a dead/abandoned ticket and returns false otherwise. */
function probeQueueTicket(queueDir, name) {
  const file = path.join(queueDir, name);
  if (!fs.existsSync(file)) return false;
  const db = lockFile(file);
  if (!db) return true;
  return !removeLockFile(file, db);
}

function hasLiveWaiter(queueDir) {
  for (const name of listQueueTickets(queueDir)) {
    if (probeQueueTicket(queueDir, name)) return true;
  }
  return false;
}

function joinLocalQueue(queueDir) {
  fs.mkdirSync(queueDir, { recursive: true });
  for (let attempt = 0; attempt < MAX_UNIQUE_LOCK_ATTEMPTS; attempt += 1) {
    let maxSeq = 0;
    for (const name of listQueueTickets(queueDir)) {
      const seq = Number(QUEUE_TICKET.exec(name)[1]);
      if (seq > maxSeq) maxSeq = seq;
    }
    const name = `wait-${String(maxSeq + 1).padStart(12, "0")}-${randomUUID()}.lock`;
    const file = path.join(queueDir, name);
    const db = lockFile(file, { tolerateCantOpen: false });
    if (!db) continue;
    if (!fs.existsSync(file)) {
      db.close();
      continue;
    }
    let left = false;
    return {
      name,
      file,
      leave() {
        if (left) return;
        left = true;
        try {
          removeLockFile(file, db);
        } catch (error) {
          warnLanding(`remove local slot queue ticket ${name}`, error);
          try {
            db.close();
          } catch {
            // Already closed.
          }
        }
      },
    };
  }
  throw new Error(`landing: could not create local queue lock in ${queueDir}`);
}

function isFirstWaiter(queueDir, myName) {
  for (const name of listQueueTickets(queueDir)) {
    if (name >= myName) break;
    if (probeQueueTicket(queueDir, name)) return false;
  }
  return true;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error("landing: aborted");
  error.name = "AbortError";
  throw error;
}

function defaultWaitSlot(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitWithSignal(startWait, signal) {
  if (!signal) return startWait();
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(startWait)
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
  });
}

function ownPgid() {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync("/proc/self/stat", "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0) {
        const pgid = Number(
          stat
            .slice(close + 1)
            .trim()
            .split(/\s+/)[2],
        );
        if (Number.isInteger(pgid) && pgid > 0) return pgid;
      }
    } catch {
      // Fall back to ps below.
    }
  }
  const listing = spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  const pgid = Number(listing.stdout?.trim());
  return listing.status === 0 && Number.isInteger(pgid) && pgid > 0 ? pgid : null;
}

function readDirtyMarker(dirtyPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(dirtyPath, "utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed : { corrupt: true };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return { corrupt: true };
  }
}

function writeDirtyMarker(dirtyPath, data) {
  const tmpPath = `${dirtyPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data));
  renameReplacing(tmpPath, dirtyPath);
}

function removeDirtyMarker(dirtyPath) {
  for (const file of [dirtyPath, `${dirtyPath}.tmp`]) {
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      warnLanding(`remove dirty marker ${file}`, error);
    }
  }
}

/**
 * Checks whether `dirtyPath` was left behind by a crashed/killed holder. On POSIX, stops any lingering process group
 * recorded in `childGroups` when on the same boot-scoped host, not our own process group, killable without EPERM, and
 * matching the group leader's recorded start time. Returns true when a dirty marker was present, telling the caller to
 * rebuild the checkout cleanly.
 */
async function stopDirtyGroup(
  dirtyPath,
  {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass platform.
    platform = process.platform,
    currentHost = dirtyMarkerHost,
    readStarted = readProcessStarted,
    probe = probeGroup,
    end = endGroup,
    getOwnPgid = ownPgid,
  } = {},
) {
  const marker = readDirtyMarker(dirtyPath);
  if (marker === null) return false;
  if (platform !== "win32") {
    const here = currentHost();
    if (
      here !== null &&
      typeof marker.host === "string" &&
      marker.host === here &&
      Array.isArray(marker.childGroups)
    ) {
      const seen = new Set();
      let selfGroup;
      for (const entry of marker.childGroups) {
        if (
          entry === null ||
          typeof entry !== "object" ||
          !Number.isInteger(entry.group) ||
          entry.group <= 1 ||
          typeof entry.started !== "string" ||
          entry.started.length === 0 ||
          seen.has(entry.group)
        ) {
          continue;
        }
        seen.add(entry.group);
        if (selfGroup === undefined) selfGroup = getOwnPgid();
        if (selfGroup === null || entry.group === selfGroup) continue;
        if (probe(entry.group) !== "alive") continue;
        if (readStarted(entry.group) !== entry.started) continue;
        if (probe(entry.group) !== "alive") continue;
        try {
          await end(entry.group);
        } catch (error) {
          warnLanding(`stop lingering process group ${entry.group}`, error);
        }
      }
    }
  }
  return true;
}

function realPathIfPresent(target) {
  try {
    return fs.realpathSync.native(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

// Interrupted overflow or private adds can leave an incomplete entry that Git cannot list or remove by checkout path.
async function removeOverflowRegistration(cwd, directory, { timeoutMs, trackChild, signal }) {
  const name = path.basename(directory);
  if (!EXTRA_SLOT_NAME.test(name) && !PRIVATE_SLOT_NAME.test(name)) return;
  const shown = await gitAsync(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    timeoutMs,
    trackChild,
    signal,
  });
  const entry = path.join(shown.stdout, "worktrees", name);
  let gitdir = "";
  try {
    gitdir = await fs.promises.readFile(path.join(entry, "gitdir"), "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  // Git writes `locked` before the gitdir, and the gitdir with a final newline; without one, the add was cut off.
  if (gitdir.endsWith("\n")) {
    const own = realPathIfPresent(entry);
    const slots = realPathIfPresent(path.dirname(directory));
    if (own === null || slots === null) return;
    // A relative gitdir (worktree.useRelativePaths) is relative to the entry itself.
    const named = path.resolve(own, gitdir.trimEnd());
    if (path.basename(named) !== ".git" || path.basename(path.dirname(named)) !== name) return;
    if (realPathIfPresent(path.dirname(path.dirname(named))) !== slots) return;
  }
  // Keep the ownership record until last so a later retry can still identify a partial deletion.
  let files;
  try {
    files = await fs.promises.readdir(entry);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  for (const file of files) {
    if (file !== "gitdir") await fs.promises.rm(path.join(entry, file), RM_OPTIONS);
  }
  await fs.promises.rm(path.join(entry, "gitdir"), { force: true });
  await fs.promises.rmdir(entry);
}

async function checkoutRegistrations(cwd, options) {
  const listed = await gitAsync(cwd, ["worktree", "list", "--porcelain", "-z"], {
    ...options,
    trimOutput: false,
  });
  return listed.stdout
    .split("\0\0")
    .filter(Boolean)
    .map((block) => {
      const [location, ...attributes] = block.split("\0");
      return {
        directory: path.resolve(location.slice("worktree ".length)),
        detached: attributes.includes("detached"),
        locked: attributes.find((field) => field === "locked" || field.startsWith("locked ")),
      };
    });
}

function checkoutHold(registration) {
  if (registration && !registration.detached) return "checkout registration changed";
  return registration?.locked;
}

/**
 * Throws unless the `.git` still at `target` is the linked checkout this clone registered there, as Git required while it
 * deleted the files. A repository or another checkout can take over the path of a stale registration.
 */
function requireOwnCheckout(cwd, target, { prunedWarmSlot = false } = {}) {
  // A bare repository has no .git pointer. Its administration sits where an
  // interrupted removal can also leave ordinary checkout files.
  const present = (name) => fs.lstatSync(path.join(target, name), { throwIfNoEntry: false });
  if (present("HEAD") && (present("objects") || present("refs") || present("commondir")))
    throw new Error(`landing: ${target} contains Git data that is not this clone's checkout`);
  // Git writes a checkout's `.git` as a plain file, so a link there is not followed.
  const pointer = path.join(target, ".git");
  const found = present(".git");
  if (!found) return;
  const named = found.isFile() && /^gitdir: (.+)$/.exec(fs.readFileSync(pointer, "utf8").trimEnd());
  if (named) {
    const admin = path.resolve(target, named[1]);
    const entries = path.join(commonGitDir(cwd), "worktrees");
    // Pruning can leave a warm slot's original pointer after its entry has gone.
    if (
      prunedWarmSlot &&
      path.relative(path.join(entries, path.basename(target)), admin) === "" &&
      !fs.lstatSync(admin, { throwIfNoEntry: false })
    )
      return;
    const entry = realPathIfPresent(admin);
    if (entry && path.dirname(entry) === realPathIfPresent(entries)) {
      const back = fs.readFileSync(path.join(entry, "gitdir"), "utf8").trimEnd();
      // The registration must name this folder. Its `.git` is not resolved: a link there stands for any other file.
      const folder = path.dirname(path.resolve(entry, back));
      if (realPathIfPresent(folder) === realPathIfPresent(target)) return;
    }
  }
  throw new Error(
    `landing: ${target} holds a .git that is not this clone's checkout; move it away, then run \`git worktree prune\``,
  );
}

async function removeCheckout(
  cwd,
  directory,
  { timeoutMs, trackChild, signal, isStopping, allowIncompletePrivate = false } = {},
) {
  const stopped = () => isStopping?.() || signal?.aborted;
  if (stopped()) return;
  const options = { timeoutMs, trackChild, signal };
  const basename = path.basename(directory);
  const extra = EXTRA_SLOT_NAME.test(basename);
  const parent = path.dirname(directory);
  const target = fs.existsSync(parent)
    ? path.join(fs.realpathSync.native(parent), basename)
    : path.resolve(directory);
  const registrations = await checkoutRegistrations(cwd, options);
  if (stopped()) return;
  const registered = registrations.find((entry) => path.relative(target, entry.directory) === "");
  const hold = checkoutHold(registered);
  const privateSlot = PRIVATE_SLOT_NAME.test(basename);
  // Overflow adds run filters under Git's lock. Private adds use --no-checkout, so a populated
  // checkout or an index means the initializing lock is not from an interrupted private add.
  let interruptedAdd = extra && hold === "locked initializing";
  if (privateSlot) {
    const dirStat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (
      dirStat?.isSymbolicLink() ||
      (!allowIncompletePrivate &&
        dirStat &&
        (!registered?.detached ||
          !dirStat.isDirectory() ||
          !fs.lstatSync(path.join(directory, ".git"), { throwIfNoEntry: false })?.isFile()))
    )
      throw new Error("Private checkout registration changed");
    if (allowIncompletePrivate && hold === "locked initializing") {
      const index = path.join(commonGitDir(cwd), "worktrees", basename, "index");
      interruptedAdd =
        !fs.lstatSync(index, { throwIfNoEntry: false }) &&
        (!dirStat ||
          (dirStat.isDirectory() && fs.readdirSync(directory).every((file) => file === ".git")));
    }
  }
  if (hold && !interruptedAdd) throw new Error(`landing: ${target}: ${hold}`);
  requireOwnCheckout(cwd, target, { prunedWarmSlot: !registered && /^\d+$/.test(basename) });
  // Git only drops the registration. Git for Windows deletes through folder links: it empties what they point at, and
  // stops with "Directory not empty" on a link whose target it deleted first, which every pnpm install holds.
  await fs.promises.rm(directory, RM_OPTIONS);
  if (stopped()) return;
  if (registered && !interruptedAdd) {
    // With the parent folder gone, Git for Windows finds a checkout only by the slashes it lists.
    const listed = target.split(path.sep).join("/");
    await gitAsync(cwd, ["worktree", "remove", "--force", listed], options);
  } else if (extra || (privateSlot && allowIncompletePrivate)) {
    await removeOverflowRegistration(cwd, directory, options);
  }
}

/** A slot lock excludes other landers, but a user can still lock the checkout or switch branches. */
async function checkoutOf(cwd, directory, common, { trackChild, signal } = {}) {
  if (signal?.aborted) return false;
  if (!fs.existsSync(path.join(directory, ".git"))) return false;
  const args = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"];
  const shown = await gitAsync(directory, args, { allowFailure: true, trackChild, signal });
  if (!shown.ok) return false;
  const [top, own] = shown.stdout.split("\n").map((entry) => fs.realpathSync.native(entry));
  if (top !== fs.realpathSync.native(directory) || own !== common) return false;
  const registered = (await checkoutRegistrations(cwd, { trackChild, signal })).find(
    (item) => path.relative(item.directory, top) === "",
  );
  const hold = checkoutHold(registered);
  if (hold || !registered || !fs.lstatSync(directory).isDirectory())
    throw new Error(`landing: ${directory}: ${hold ?? "checkout registration changed"}`);
  requireOwnCheckout(cwd, directory);
  return true;
}

/**
 * Moves a kept checkout to `commit` and deletes every file the commit lacks but each package's node_modules. A holder
 * killed in a git call leaves git's lock files; holding the slot, this landing is the only one using them.
 */
async function resetCheckout(directory, commit, { trackChild, signal, isStopping } = {}) {
  if (isStopping?.() || signal?.aborted) return;
  const lockFiles = ["--git-path", "index.lock", "--git-path", "HEAD.lock"];
  const locks = await gitAsync(directory, ["rev-parse", "--path-format=absolute", ...lockFiles], {
    trackChild,
    signal,
  });
  if (isStopping?.() || signal?.aborted) return;
  for (const file of locks.stdout.split("\n")) await fs.promises.rm(file, { force: true });
  if (isStopping?.() || signal?.aborted) return;
  await gitAsync(directory, ["checkout", "--quiet", "--detach", "--force", commit], {
    trackChild,
    signal,
  });
  if (isStopping?.() || signal?.aborted) return;
  // `git clean -x` reads every file under each node_modules, even one excluded with -e, and a pnpm install's took longer
  // than the landing's whole budget. `ls-files --directory` names an untracked folder without entering it.
  const listed = await gitAsync(directory, ["ls-files", "-z", "--others", "--directory"], {
    trackChild,
    signal,
    trimOutput: false,
  });
  for (const entry of listed.stdout.split("\0").filter(Boolean)) {
    if (isStopping?.() || signal?.aborted) return;
    const relative = entry.replace(/\/$/, "");
    const target = path.resolve(directory, relative);
    const inside = path.relative(directory, target);
    const escapes =
      inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
    if (!inside || escapes || inside === ".git") {
      throw new Error(
        `git listed ${JSON.stringify(entry)}, which is not a leftover in ${directory}.`,
      );
    }
    // A package the commit removed leaves its node_modules alone in its folder; that goes too.
    const keep =
      entry.endsWith("/") &&
      path.posix.basename(relative) === "node_modules" &&
      fs.existsSync(path.join(directory, path.posix.dirname(relative), "package.json"));
    if (keep) continue;
    // The install stamp describes every node_modules; pruning one, alone or in a removed package, makes it untrue.
    if (entry.endsWith("/") && holdsNodeModules(target)) {
      await fs.promises.rm(path.join(directory, INSTALL_STAMP), { force: true });
    }
    await fs.promises.rm(target, RM_OPTIONS);
  }
}

// Never enters a node_modules, so it stays as cheap as the untracked source folders it walks.
function holdsNodeModules(folder) {
  if (path.basename(folder) === "node_modules") return true;
  let entries;
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
  return entries.some(
    (entry) => entry.isDirectory() && holdsNodeModules(path.join(folder, entry.name)),
  );
}

async function rebuildCheckout(cwd, directory, commit, { trackChild, signal, isStopping } = {}) {
  if (isStopping?.() || signal?.aborted) return;
  const warm = !EXTRA_SLOT_NAME.test(path.basename(directory));
  // Git holds its initialization lock throughout a normal checkout, including slow smudge filters.
  const args = ["worktree", "add", "--quiet", "--detach"];
  if (warm) args.push("--no-checkout");
  try {
    await removeCheckout(cwd, directory, { trackChild, signal, isStopping });
    if (isStopping?.() || signal?.aborted) return;
    await gitAsync(cwd, [...args, directory, commit], { trackChild, signal });
    if (warm && !isStopping?.() && !signal?.aborted) {
      await gitAsync(directory, ["reset", "--hard", "--quiet", commit], { trackChild, signal });
    }
  } catch (error) {
    if (!isStopping?.() && !signal?.aborted) throw error;
  }
}

async function prepareCheckout(
  cwd,
  directory,
  commit,
  common,
  { forceRebuild = false, trackChild, signal, isStopping } = {},
) {
  if (isStopping?.() || signal?.aborted) return { reused: false };
  if (!forceRebuild && (await checkoutOf(cwd, directory, common, { trackChild, signal }))) {
    if (isStopping?.() || signal?.aborted) return { reused: false };
    try {
      await resetCheckout(directory, commit, { trackChild, signal, isStopping });
      return { reused: !isStopping?.() && !signal?.aborted };
    } catch (error) {
      if (isStopping?.() || signal?.aborted) return { reused: false };
      console.error(`landing: rebuilding ${directory}, which did not reset: ${error.message}`);
    }
  }
  if (isStopping?.() || signal?.aborted) return { reused: false };
  await rebuildCheckout(cwd, directory, commit, { trackChild, signal, isStopping });
  return { reused: false };
}

/**
 * Best-effort sweep of extra checkouts whose landing is gone, dead local-queue tickets, and old temp-folder checkouts
 * older than any turn. Never throws so a sweep failure cannot abort a new landing.
 */
async function sweepCheckouts(
  cwd,
  folder,
  now,
  warmLimit = resolveWarmLimit(),
  { preserveWarmDirs = false, tmpDirs } = {},
) {
  let entries = [];
  try {
    entries = fs.readdirSync(folder);
  } catch (error) {
    if (error?.code !== "ENOENT") warnLanding(`list landing checkouts in ${folder}`, error);
    entries = [];
  }
  const privateSlots = new Set();
  const extraSlots = new Set();
  const legacyWarmSlots = new Set();
  for (const name of entries) {
    const privateMatch =
      /^(private-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.(?:lock|dirty(?:\.tmp)?))?$/.exec(
        name,
      );
    if (privateMatch) {
      privateSlots.add(privateMatch[1]);
      continue;
    }
    const extraMatch =
      /^(extra-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.(?:lock|dirty(?:\.tmp)?))?$/.exec(
        name,
      );
    if (extraMatch) {
      extraSlots.add(extraMatch[1]);
      continue;
    }
    // Sweep legacy numeric overflow slots (>= warmLimit) and, when warm directories are no longer
    // kept, remove unused legacy warm checkout directories (0..warmLimit - 1) whose lock is free.
    const numMatch = /^(\d+)(?:\.(?:lock|dirty(?:\.tmp)?))?$/.exec(name);
    if (numMatch) {
      if (Number(numMatch[1]) >= warmLimit) {
        extraSlots.add(numMatch[1]);
      } else if (!preserveWarmDirs && name !== `${numMatch[1]}.lock`) {
        legacyWarmSlots.add(numMatch[1]);
      }
    }
  }
  for (const slotName of privateSlots) {
    const directory = path.join(folder, slotName);
    const lockPath = path.join(folder, `${slotName}.lock`);
    const dirtyPath = path.join(folder, `${slotName}.dirty`);
    try {
      const lock = lockCheckout(folder, slotName);
      if (!lock) continue;
      let cleaned = false;
      try {
        await stopDirtyGroup(dirtyPath);
        await removeCheckout(cwd, directory, {
          timeoutMs: CLEANUP_GIT_TIMEOUT_MS,
          allowIncompletePrivate: true,
        });
        removeDirtyMarker(dirtyPath);
        fs.rmSync(`${dirtyPath}.tmp`, { force: true });
        cleaned = true;
      } finally {
        if (cleaned) removeLockFile(lockPath, lock);
        else lock.close();
      }
    } catch (error) {
      warnLanding(`sweep private landing checkout ${slotName}`, error);
    }
  }
  for (const slotName of legacyWarmSlots) {
    const directory = path.join(folder, slotName);
    const dirtyPath = path.join(folder, `${slotName}.dirty`);
    try {
      const slot = lockCheckout(folder, slotName);
      if (!slot) continue;
      try {
        await stopDirtyGroup(dirtyPath);
        await removeCheckout(cwd, directory, { timeoutMs: CLEANUP_GIT_TIMEOUT_MS });
        removeDirtyMarker(dirtyPath);
        fs.rmSync(`${dirtyPath}.tmp`, { force: true });
      } finally {
        slot.close();
      }
    } catch (error) {
      warnLanding(`sweep legacy warm landing checkout ${slotName}`, error);
    }
  }
  for (const slotName of extraSlots) {
    try {
      const lockPath = path.join(folder, `${slotName}.lock`);
      const slot = lockCheckout(folder, slotName);
      if (!slot) continue;
      let cleaned = false;
      try {
        const dirtyPath = path.join(folder, `${slotName}.dirty`);
        await stopDirtyGroup(dirtyPath);
        await removeCheckout(cwd, path.join(folder, slotName));
        removeDirtyMarker(dirtyPath);
        fs.rmSync(`${dirtyPath}.tmp`, { force: true });
        cleaned = true;
      } finally {
        if (cleaned) removeLockFile(lockPath, slot);
        else slot.close();
      }
    } catch (error) {
      warnLanding(`sweep extra landing checkout ${slotName}`, error);
    }
  }
  const queueDir = path.join(folder, QUEUE_FOLDER);
  try {
    for (const name of listQueueTickets(queueDir)) {
      try {
        probeQueueTicket(queueDir, name);
      } catch (error) {
        warnLanding(`sweep local slot queue ticket ${name}`, error);
      }
    }
  } catch (error) {
    warnLanding(`list local slot queue in ${queueDir}`, error);
  }
  let listed;
  try {
    listed = await checkoutRegistrations(cwd);
  } catch (error) {
    warnLanding("list git worktrees for sweep", error);
    return;
  }
  for (const { directory: worktree, locked } of listed) {
    if (locked || !OLD_CHECKOUT.test(path.basename(worktree))) continue;
    try {
      const added = fs.statSync(path.join(worktree, ".git"), { throwIfNoEntry: false });
      if (!added || added.mtimeMs < now() - TURN_MAX_MS) {
        await removeCheckout(cwd, worktree);
      }
    } catch (error) {
      warnLanding(`sweep old temp checkout ${worktree}`, error);
    }
  }
  try {
    sweepRemoteLandings({
      cwd,
      now,
      tmpDirs,
      warn: (message) => process.stderr.write(`landing: could not ${message}\n`),
    });
  } catch (error) {
    warnLanding("sweep remote landing checkouts", error);
  }
}

/**
 * Acquires a checkout slot: `preWait` sweeps and waits FIFO for `0..warmLimit - 1` (no overflow); `underTurn` skips
 * sweeping and falls back to a unique transient `extra-<uuid>` slot so the turn holder never stalls behind pre-turn
 * landers and unlinked overflow locks never collide on inode reuse. `underTurn` tries warm slot `preferredIndex` first:
 * the one the pre-wait check used holds that commit's install and caches.
 */
async function acquireCheckoutSlot({
  cwd,
  role = "preWait",
  warmLimit,
  preferredIndex,
  preserveWarmDirs = false,
  policy = readMachineCheckPolicy(),
  now = Date.now,
  waitSlot = defaultWaitSlot,
  localSlotPollMs = LOCAL_SLOT_POLL_MS,
  onWaitStart = () => {},
  onWaitPoll = async () => {},
  signal,
}) {
  if (role !== "preWait" && role !== "underTurn") {
    throw new Error(`landing: unknown checkout slot role "${role}"`);
  }
  throwIfAborted(signal);
  const limit = resolveWarmLimit(warmLimit, policy);
  if (limit === 0) throw new Error(`landing: ${landingCheckPolicyProblem(policy)}`);
  const common = fs.realpathSync.native(commonGitDir(cwd));
  const folder = checkoutsFolder(common);
  fs.mkdirSync(folder, { recursive: true });

  const indices = Array.from({ length: limit }, (_, index) => index);
  if (indices.includes(preferredIndex)) {
    indices.splice(preferredIndex, 1);
    indices.unshift(preferredIndex);
  }
  const realFolder = fs.realpathSync.native(folder);
  const tryLockWarm = async () => {
    let registrations;
    const locked = [];
    const changed = [];
    for (const index of indices) {
      const db = lockCheckout(folder, index);
      if (!db) continue;
      try {
        registrations ??= await checkoutRegistrations(cwd, { signal });
        const target = path.join(realFolder, String(index));
        const registration = registrations.find(
          ({ directory }) => path.relative(target, directory) === "",
        );
        const hold = checkoutHold(registration);
        if (!hold) return { index, db };
        if (registration.detached) locked.push(`${target} (${hold})`);
        else changed.push(target);
      } catch (error) {
        db.close();
        throw error;
      }
      db.close();
    }
    if (role === "preWait" && locked.length + changed.length === limit) {
      if (changed.length > 0)
        throw new Error(
          `landing: no warm checkout is available, checkout registration changed at ${changed.join(", ")}`,
        );
      throw new Error(
        `landing: all warm checkouts are Git-locked: ${locked.join(", ")}. Use git worktree unlock when a checkout is available again.`,
      );
    }
    return null;
  };

  const makeSlot = (slotId, db, waited, { extra }) => {
    const slotName = String(slotId);
    const directory = path.join(folder, slotName);
    const lockPath = path.join(folder, `${slotName}.lock`);
    let released = false;
    let stopOwned = false;
    let removed = false;
    return {
      cwd,
      common,
      folder,
      index: slotId,
      directory,
      extra,
      waited,
      lockPath,
      claimStop() {
        stopOwned = true;
      },
      markRemoved() {
        removed = true;
      },
      release({ force = false } = {}) {
        if (released || (stopOwned && !force)) return;
        released = true;
        if (extra && removed) {
          try {
            removeLockFile(lockPath, db);
          } catch (error) {
            warnLanding(`remove extra checkout lock ${lockPath}`, error);
            try {
              db.close();
            } catch {
              // Already closed.
            }
          }
          return;
        }
        db.close();
      },
    };
  };

  if (role === "underTurn") {
    const warm = await tryLockWarm();
    if (warm) return makeSlot(warm.index, warm.db, false, { extra: false });
    for (let attempt = 0; attempt < MAX_UNIQUE_LOCK_ATTEMPTS; attempt += 1) {
      const slotName = `extra-${randomUUID()}`;
      const db = lockCheckout(folder, slotName, { tolerateCantOpen: false });
      if (db) return makeSlot(slotName, db, false, { extra: true });
    }
    throw new Error(`landing: could not create overflow checkout lock in ${folder}`);
  }

  await sweepCheckouts(cwd, folder, now, limit, { preserveWarmDirs });
  throwIfAborted(signal);
  const queueDir = path.join(folder, QUEUE_FOLDER);
  if (!hasLiveWaiter(queueDir)) {
    const warm = await tryLockWarm();
    if (warm) {
      if (signal?.aborted) {
        warm.db.close();
        throwIfAborted(signal);
      }
      return makeSlot(warm.index, warm.db, false, { extra: false });
    }
  }

  onWaitStart();
  const ticket = joinLocalQueue(queueDir);
  try {
    for (;;) {
      throwIfAborted(signal);
      if (isFirstWaiter(queueDir, ticket.name)) {
        const warm = await tryLockWarm();
        if (warm) {
          if (signal?.aborted) {
            warm.db.close();
            throwIfAborted(signal);
          }
          return makeSlot(warm.index, warm.db, true, { extra: false });
        }
      }
      await onWaitPoll();
      await waitWithSignal(() => waitSlot(localSlotPollMs, signal), signal);
    }
  } finally {
    ticket.leave();
  }
}

/**
 * Prepares `slot` at `commit`, tracks its dirty marker and active child processes, and runs `run(directory, context)`.
 * Caller owns calling `slot.release()` in a `finally` block.
 */
async function runInCheckoutSlot(slot, commit, run, { signal } = {}) {
  if (signal?.aborted) return undefined;
  const { cwd, common, folder, index, directory, extra } = slot;
  const dirtyPath = path.join(folder, `${index}.dirty`);
  const host = dirtyMarkerHost();
  const activeChildren = new Set();
  let stopping = false;
  let teardownPromise = null;
  let dirtyOnExit = false;

  const currentChildGroups = () => {
    const seen = new Set();
    const groups = [];
    for (const child of activeChildren) {
      if (
        Number.isInteger(child.group) &&
        child.group > 1 &&
        typeof child.started === "string" &&
        child.started.length > 0 &&
        !seen.has(child.group)
      ) {
        seen.add(child.group);
        groups.push({ group: child.group, started: child.started });
      }
    }
    return groups;
  };
  const writeDirty = () => {
    try {
      writeDirtyMarker(dirtyPath, { pid: process.pid, host, childGroups: currentChildGroups() });
    } catch (error) {
      warnLanding(`write dirty marker ${dirtyPath}`, error);
    }
  };
  const trackChild = (entry) => {
    const started =
      Number.isInteger(entry.group) && entry.group > 1 ? readProcessStarted(entry.group) : null;
    const tracked = { ...entry, started };
    activeChildren.add(tracked);
    if (stopping) {
      try {
        tracked.stop();
      } catch (error) {
        warnLanding(`stop active child in ${directory}`, error);
      }
    } else {
      writeDirty();
    }
    let untracked = false;
    return () => {
      if (untracked) return;
      untracked = true;
      activeChildren.delete(tracked);
      if (!stopping) writeDirty();
    };
  };
  const stopActiveChildren = async () => {
    while (activeChildren.size > 0) {
      const tracked = [...activeChildren];
      for (const child of tracked) {
        try {
          child.stop();
        } catch (error) {
          warnLanding(`stop active child in ${directory}`, error);
        }
      }
      await Promise.allSettled(tracked.map((child) => child.done));
      for (const child of tracked) activeChildren.delete(child);
    }
  };
  const stopListening = () => {
    for (const stopSignal of STOP_SIGNALS) process.removeListener(stopSignal, onStop);
  };
  const teardownExtra = () => {
    if (teardownPromise !== null) return teardownPromise;
    stopListening();
    teardownPromise = (async () => {
      try {
        await stopActiveChildren();
        await removeCheckout(cwd, directory, { timeoutMs: CLEANUP_GIT_TIMEOUT_MS });
        removeDirtyMarker(dirtyPath);
        slot.markRemoved();
      } catch (error) {
        warnLanding(`remove extra landing checkout ${directory}`, error);
      }
    })();
    return teardownPromise;
  };
  function onStop(stopSignal) {
    if (stopping) return;
    stopping = true;
    slot.claimStop();
    void (async () => {
      try {
        await teardownExtra();
      } finally {
        slot.release({ force: true });
      }
      reraiseStop(stopSignal);
    })();
  }
  const waitIfStopping = () => (stopping ? new Promise(() => {}) : Promise.resolve());
  if (extra) for (const stopSignal of STOP_SIGNALS) process.on(stopSignal, onStop);
  try {
    const wasDirty = await stopDirtyGroup(dirtyPath);
    await waitIfStopping();
    if (signal?.aborted) return undefined;
    writeDirty();
    await waitIfStopping();
    const { reused } = await prepareCheckout(cwd, directory, commit, common, {
      forceRebuild: wasDirty,
      trackChild,
      signal,
      isStopping: () => stopping,
    });
    await waitIfStopping();
    if (signal?.aborted) {
      dirtyOnExit = true;
      return undefined;
    }
    const rebuild = async (rebuildSignal, targetCommit = commit) => {
      await rebuildCheckout(cwd, directory, targetCommit, {
        trackChild,
        signal: rebuildSignal,
        isStopping: () => stopping,
      });
      if (rebuildSignal?.aborted) dirtyOnExit = true;
    };
    const result = await run(directory, {
      reused,
      rebuild,
      trackChild,
      isStopping: () => stopping,
    });
    await waitIfStopping();
    if (signal?.aborted) dirtyOnExit = true;
    if ((!extra || slot.retained) && !dirtyOnExit) removeDirtyMarker(dirtyPath);
    return result;
  } finally {
    if (stopping) {
      await new Promise(() => {});
    }
    if (extra && !slot.retained) {
      await teardownExtra();
    } else {
      stopListening();
    }
  }
}

/**
 * Runs `run(directory, context)` in a private detached checkout of `commit`, so the checks read exactly the commit
 * while editors and agents go on writing to the lander's worktree. Pre-turn runs (`role: "preWait"`) share the bounded
 * warm pool in FIFO order; under-turn runs (`role: "underTurn"`) may use a transient overflow checkout removed after
 * the run or on stop. Its git calls leave the event loop free, so the lease's renewals go on meanwhile.
 */
async function withPrivateCheckout(
  {
    runInSlot = runInCheckoutSlot,
    cwd,
    commit,
    role = "preWait",
    warmLimit,
    preferredIndex,
    now = Date.now,
    waitSlot,
    localSlotPollMs,
    onWaitStart,
    signal,
  },
  run,
) {
  const slot = await acquireCheckoutSlot({
    cwd,
    role,
    warmLimit,
    preferredIndex,
    preserveWarmDirs: runInSlot === runInCheckoutSlot,
    now,
    waitSlot,
    localSlotPollMs,
    onWaitStart,
  });
  try {
    return await runInSlot(slot, commit, run, { signal });
  } finally {
    slot.release();
  }
}

/**
 * Lands HEAD on main: checks before the wait, again under the turn only if main moved, and never a candidate that
 * passed already. `finalize` runs under the turn
 * on that candidate first, and drift afterwards aborts. Every end appends one record (landing-record.cjs) but a rebase
 * before the wait: `onRebased` gets its state, which the relaunch takes as `carried`.
 */
async function land({
  now = Date.now,
  recordClock = () => performance.now(),
  carried,
  onRebased = () => {},
  onCheckFailed = () => {},
  ...options
}) {
  const record = startLandingRecord({ now, clock: recordClock, carried });
  let status;
  const claims = new Map();
  const releaseSpace = async () => {
    const held = [...claims.values()];
    claims.clear();
    await Promise.all(held.map((claim) => claim.release()));
  };
  const reserveSpace = async () => {
    let refusal;
    try {
      refusal = await reserveLanding(options.cwd, claims, options.statfs);
      if (refusal) {
        // The checkouts of ended landings can hold the missing space. The next sweep runs only after this check passes.
        const folder = checkoutsFolder(fs.realpathSync.native(commonGitDir(options.cwd)));
        await sweepCheckouts(options.cwd, folder, now, resolveWarmLimit(options.warmLimit));
        refusal = await reserveLanding(options.cwd, claims, options.statfs);
      }
    } catch (error) {
      warnLanding("verify disk space for the landing", error);
      return { status: "low-disk", unavailable: true };
    }
    if (refusal) {
      console.error(
        `landing: ${refusal.folder} has ${refusal.freeBytes} bytes free. This landing, rollback and concurrent work need ${refusal.requiredBytes} bytes.`,
      );
    }
    return refusal;
  };
  try {
    const refusal = await reserveSpace();
    if (refusal) {
      status = refusal.status;
      return refusal;
    }
    const result = await runLanding({ ...options, now, reserveSpace, releaseSpace }, record);
    status = result.status;
    if (status === "rebased") onRebased(record.carry());
    if (status === "check-failed") onCheckFailed(record.failure(status));
    return result;
  } catch (error) {
    record.failedWith(error);
    status = error?.landingStatus ?? "error";
    if (status === "conflict") record.note({ conflictFiles: error.conflictFiles });
    throw error;
  } finally {
    await releaseSpace();
    if (status !== "rebased") record.write(() => commonGitDir(options.cwd), status);
  }
}

function checkLocalWorktree(cwd) {
  // check:changed passes for the working tree, untracked files included, but the push carries HEAD alone,
  // so the pre-push hook would refuse it only after the whole check.
  if (stoppedRebase(cwd)) return { status: "rebase-in-progress" };
  const uncommitted = git(cwd, ["status", "--porcelain"]).stdout;
  if (uncommitted) return { status: "uncommitted", files: uncommitted.split("\n") };
  // `status` does not list edits to files marked assume-unchanged or skip-worktree, which the checks would read.
  const marked = markedFiles(cwd);
  if (marked.length > 0) return { status: "marked-files", files: marked };
  return null;
}

// `spawnSync` holds back a stop signal this long at most: a batch that is killed ends the check.
const FORMAT_CHECK_TIMEOUT_MS = 60 * 1000;
// Windows caps a command line at 32,767 characters.
const FORMAT_BATCH_FILES = 100;

// Best effort before a landing queues, since `git rebase --continue` runs no pre-commit hook. It installs nothing: a
// worktree without the gate's formatter, or one that cannot run, is left to check:changed. Returns `format-failed`, or
// null.
function formatFailure(cwd, base, head, report) {
  const installed = installedVitePlus(cwd);
  const locked = lockedVitePlus(cwd);
  if (!installed || (locked && installed !== locked)) {
    // Silent for a repository that locks no formatter: there is nothing it could have run.
    if (locked) {
      report(
        `landing: skipped the early format check, since vite-plus here is ${installed ?? "missing"} and the gate's is ${locked}; check:changed still checks the format`,
      );
    }
    return null;
  }
  const changed = git(
    cwd,
    ["diff", "--no-relative", "--name-only", "--diff-filter=ACMRT", "-z", `${base}...HEAD`],
    { trimOutput: false },
  )
    .stdout.split("\0")
    // Not a link or a submodule, whose own content the formatter does not read.
    .filter(
      (file) => file && fs.lstatSync(path.join(cwd, file), { throwIfNoEntry: false })?.isFile(),
    );
  const bin = path.join(cwd, "node_modules", "vite-plus", "bin", "vp");
  const files = [];
  for (let at = 0; at < changed.length; at += FORMAT_BATCH_FILES) {
    const batch = changed.slice(at, at + FORMAT_BATCH_FILES);
    const run = spawnSync(
      process.execPath,
      [bin, "fmt", "--list-different", "--no-error-on-unmatched-pattern", ...batch],
      { cwd, encoding: "utf8", timeout: FORMAT_CHECK_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_MAX_BYTES },
    );
    if (run.status === 0) continue;
    const listed = new Set(
      (run.stdout ?? "").split(/\r?\n/).map((line) => line.replaceAll("\\", "/")),
    );
    const named = batch.filter((file) => listed.has(file));
    // A formatter that failed without naming a file says nothing about these: check:changed decides.
    if (named.length === 0) {
      const cause = run.error?.message ?? (run.signal || `exit code ${run.status}`);
      const output = (run.stderr ?? "").trim().slice(-500);
      report(
        `landing: the early format check did not run on ${batch.length} files (${cause}${output && `: ${output}`})`,
      );
    }
    files.push(...named);
    if (run.error || run.signal) break;
  }
  if (files.length === 0) return null;
  report(
    `landing: these files are not formatted, so check:changed would fail: ${files.join(", ")}\nRun \`vp fmt <files>\`, commit and land again.`,
  );
  return { status: "format-failed", head, files };
}

// check:changed's release notes step needs no install and decides in milliseconds, yet a landing reached it only after a
// check slot, often after a long wait. A main without release notes has none to check. Returns `release-notes-failed`,
// or null.
function releaseNotesFailure(cwd, base, head, report) {
  let notes;
  try {
    notes = { base: readNotesAt(cwd, base), head: readNotesAt(cwd, head) };
  } catch (error) {
    report(
      `landing: skipped the early release notes check (${String(error.message).split("\n")[0]})`,
    );
    return null;
  }
  if (notes.base.notes === null && notes.base.fragments.length === 0) return null;
  try {
    checkReleaseNotes(notes.head, notes.base);
    return null;
  } catch (error) {
    report(
      `landing: the release notes would fail check:changed: ${error.message}\nFix them, commit and land again.`,
    );
    return { status: "release-notes-failed", head, reason: error.message };
  }
}

// Windows refuses to replace a file another process holds open without delete sharing, such as a virus scan
// of the lock just written. A busy machine has held one past 2 seconds, and a landing failing on it loses
// its whole check.
const RENAME_BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRY_MS = 30_000;
const RENAME_PAUSE_MS = 50;

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
function renameReplacing(from, to, platform = process.platform) {
  const deadline = performance.now() + RENAME_RETRY_MS;
  for (;;) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const busy = platform === "win32" && RENAME_BUSY_CODES.has(error?.code);
      if (!busy || performance.now() >= deadline) throw error;
      sleepSync(RENAME_PAUSE_MS);
    }
  }
}

function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    renameReplacing(tmp, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure when tmp was never created or already renamed.
    }
    throw error;
  }
}

function writeJsonAtomic(filePath, data) {
  writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

const HARDLINK_UNSUPPORTED_CODES = new Set(["EPERM", "EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

function writeFileExclusiveAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx" });
    try {
      fs.linkSync(tmp, filePath);
    } catch (error) {
      if (HARDLINK_UNSUPPORTED_CODES.has(error?.code)) {
        fs.writeFileSync(filePath, content, { flag: "wx" });
      } else {
        throw error;
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of temp staging file.
    }
  }
}

function acquireWorktreeLock({
  cwd,
  branch = null,
  head,
  now = Date.now,
  env = process.env,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone CommonJS script; tests pass platform
  platform = process.platform,
  readHost,
  readStarted,
  probePid,
}) {
  const lockPath = worktreeLockPath(cwd, env);
  if (!lockPath) {
    return { token: null, lockPath: null, marker: null, updateHead() {}, release() {} };
  }
  const bootHost = (readHost ?? (() => dirtyMarkerHost({ platform })))();
  const marker = {
    pid: process.pid,
    host: bootHost ?? os.hostname(),
    hostScoped: bootHost !== null,
    started: (readStarted ?? ((pid) => readProcessStarted(pid, { platform })))(process.pid),
    token: randomUUID(),
    branch: branch || null,
    head,
    startedAt: new Date(now()).toISOString(),
    owner: `pid:${process.pid}`,
  };
  const payload = serializeLock(marker);
  const inspectEnv = withoutEnvKeys(env, [ACTIVE_TOKEN_ENV]);
  let acquired = false;
  for (let attempt = 0; attempt < WORKTREE_LOCK_ACQUIRE_ATTEMPTS; attempt += 1) {
    try {
      writeFileExclusiveAtomic(lockPath, payload);
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = inspectWorktreeLock({
        cwd,
        env: inspectEnv,
        now,
        platform,
        readHost,
        readStarted,
        probePid,
      });
      if (existing.locked || existing.self) {
        throw new Error(formatWorktreeLockError(existing.marker), { cause: error });
      }
    }
  }
  if (!acquired) {
    const existing = inspectWorktreeLock({
      cwd,
      env: inspectEnv,
      now,
      platform,
      readHost,
      readStarted,
      probePid,
    });
    if (existing.locked || existing.self) {
      throw new Error(formatWorktreeLockError(existing.marker));
    }
    throw new Error(
      `landing turn: could not acquire worktree lock at ${lockPath} after ${WORKTREE_LOCK_ACQUIRE_ATTEMPTS} attempts.`,
    );
  }
  try {
    writeFileAtomic(worktreeLockCheckPath(lockPath), WORKTREE_LOCK_CHECK_SOURCE);
  } catch (error) {
    removeWorktreeLockIfTokenMatches(lockPath, marker.token);
    throw error;
  }
  const key = normalizeLockKey(cwd);
  const prevToken = activeWorktreeTokens.get(key);
  activeWorktreeTokens.set(key, marker.token);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (prevToken === undefined) activeWorktreeTokens.delete(key);
    else activeWorktreeTokens.set(key, prevToken);
    for (const stopSignal of STOP_SIGNALS) process.removeListener(stopSignal, onStopSignal);
    process.removeListener("exit", release);
    try {
      removeWorktreeLockIfTokenMatches(lockPath, marker.token);
    } catch {
      // Best-effort cleanup during exit or teardown.
    }
  };
  function onStopSignal(stopSignal) {
    release();
    if (process.listenerCount(stopSignal) === 0) {
      reraiseStop(stopSignal);
    }
  }
  for (const stopSignal of STOP_SIGNALS) process.on(stopSignal, onStopSignal);
  process.once("exit", release);
  return {
    token: marker.token,
    lockPath,
    marker,
    updateHead(nextHead) {
      if (released || !nextHead || marker.head === nextHead) return;
      marker.head = nextHead;
      writeFileAtomic(lockPath, serializeLock(marker));
    },
    release,
  };
}

// A remote run's cleanup discards only commits its run recorded; without the record it keeps the branch for a person.
function recordRemoteRebase(head) {
  const runDir = process.env[REMOTE_RUN_DIR_ENV];
  if (process.env[REMOTE_WORKER_ENV] !== "1" || !runDir) return;
  try {
    recordRebasedHead(runDir, head);
  } catch (error) {
    console.error(`warning: could not record the rebased head for cleanup: ${error.message}`);
  }
}

const WIN_REF_PUSH_ATTEMPTS = 3;
const WIN_REF_PUSH_PAUSE_MS = 2_000;

function reportWindowsCheckFailure(report, result) {
  const parts = [`landing turn: Windows check:changed did not pass (${result.status})`];
  if (result.url) parts.push(`run: ${result.url}`);
  if (result.reason) parts.push(result.reason);
  if (Array.isArray(result.failures) && result.failures.length > 0) {
    parts.push(`failures:\n  - ${result.failures.join("\n  - ")}`);
  }
  report(parts.join(" | "));
}

function stopLocalCheckOnWindowsFailure(promise, windowsSignal, localController) {
  const stop = () => {
    if (!windowsSignal.aborted) localController.abort();
  };
  void promise.then((result) => {
    if (!windowsCheckPassed(result)) stop();
  }, stop);
}

const WINDOWS_ALREADY_PASSED = Object.freeze({
  status: "none",
  url: null,
  reason: "Windows check already passed.",
});

/**
 * Runs the pre-push Windows check for `commit` against `base`: pushes `commit` to a temporary ref under
 * WIN_CHECK_REF_PREFIX, dispatches windows-check-fork.yml (or invokes an injected `windowsCheck` seam in tests),
 * waits for completion, and deletes the temporary ref before returning.
 */
function planManagedWindowsCheck({
  cwd,
  remote,
  commit,
  base,
  windowsCheck,
  platform = os.platform(),
}) {
  if (windowsCheck === false) {
    return {
      run: false,
      custom: false,
      repository: null,
      result: { status: "none", url: null, reason: "Windows check disabled." },
    };
  }
  if (typeof windowsCheck === "function") {
    return { run: true, custom: true, repository: null, result: null };
  }
  const plan = prePushWindowsCheckPlan({ cwd, remote, commit, base, platform });
  return { ...plan, custom: false };
}

async function runManagedWindowsCheck({
  cwd,
  remote,
  commit,
  base,
  tests,
  signal,
  mainCallMs = MAIN_CALL_MS,
  after = runAfter,
  windowsCheck,
  platform = os.platform(),
  plan: givenPlan,
  report = () => {},
}) {
  const plan =
    givenPlan ?? planManagedWindowsCheck({ cwd, remote, commit, base, windowsCheck, platform });
  if (!plan.run) return plan.result;
  const { custom } = plan;
  const repository = plan.repository ?? null;
  let token = null;
  if (!custom) {
    token = resolveGitHubToken();
    if (!token) {
      return {
        status: "unreadable",
        url: `https://github.com/${repository}/actions/workflows/windows-check-fork.yml`,
        reason: `Cannot dispatch windows-check-fork.yml for ${repository}: no GitHub token (GH_TOKEN, GITHUB_TOKEN, or \`gh auth login\`).`,
      };
    }
  }
  if (signal?.aborted) {
    return { status: "aborted", url: null, reason: "Windows check aborted." };
  }
  const ref = `${WIN_CHECK_REF_PREFIX}${randomUUID()}`;
  let pushed = false;
  try {
    let pushResult;
    for (let attempt = 1; ; attempt += 1) {
      pushResult = await gitAsync(cwd, ["push", "--quiet", remote, `${commit}:${ref}`], {
        allowFailure: true,
        timeoutMs: mainCallMs,
        after,
      });
      // A push that timed out may have created the ref, and another would wait as long again.
      pushed = pushResult.ok || pushResult.timedOut;
      if (pushed || attempt >= WIN_REF_PUSH_ATTEMPTS || signal?.aborted) break;
      // GitHub now and then refuses a new ref with a bare "(failed)" and takes the same push moments later.
      await new Promise((resolve) => {
        let cancel = () => {};
        const done = () => {
          signal?.removeEventListener("abort", done);
          cancel();
          resolve();
        };
        signal?.addEventListener("abort", done, { once: true });
        cancel = after(WIN_REF_PUSH_PAUSE_MS * attempt, done);
      });
      if (signal?.aborted) break;
    }
    if (signal?.aborted) {
      return { status: "aborted", url: null, reason: "Windows check aborted." };
    }
    if (!pushResult.ok) {
      return {
        status: "unreadable",
        url: repository
          ? `https://github.com/${repository}/actions/workflows/windows-check-fork.yml`
          : null,
        reason: `could not push temporary ref ${ref} for Windows check: ${pushResult.stderr || "push failed"}`,
      };
    }
    if (custom) {
      return await windowsCheck({ commit, base, ref, signal, ...(tests && { tests }) });
    }
    return await dispatchWindowsCheck({
      repository,
      ref,
      commit,
      base,
      tests,
      token,
      signal,
      log: report,
    });
  } finally {
    if (pushed) {
      await cleanupStagingRef({ cwd, remote, stagingRef: ref, after });
    }
  }
}

/** The steps a check:changed metrics file names as failed or timed out, as `{ name, outcome }`. */
function parseFailedSteps(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (step) =>
        typeof step?.name === "string" &&
        step.name.length > 0 &&
        step.name.length <= STEP_NAME_MAX &&
        FAILED_OUTCOMES.has(step.outcome),
    )
    .slice(0, FAILED_STEPS_MAX)
    .map(({ name, outcome, failedTests }) => {
      const tests = parseTestFailures(failedTests);
      return { name, outcome, ...(tests.length > 0 ? { failedTests: tests } : {}) };
    });
}

/** Why `land` does not check `head` again: the failed runs, each with its steps, and the way on. */
function formatCheckBackoff(head, failures) {
  const lines = [
    `landing turn: check:changed failed ${failures.length} times on the code of ${head.slice(0, 12)}, so this landing does not run it again:`,
  ];
  for (const { startedAt, stage, failedSteps } of failures) {
    const steps = failedSteps.map(({ name, outcome }) => `${outcome} ${name}`).join(", ");
    lines.push(`- ${startedAt} (${stage}): ${steps}`);
    for (const step of failedSteps) {
      for (const { file, name } of step.failedTests ?? []) {
        lines.push(`  ${JSON.stringify(file)} :: ${JSON.stringify(name)}`);
      }
    }
  }
  lines.push(
    "Reproduce with `vp test run <files>` or `vp run check:changed`, fix the cause and commit: a change to the code, or a move of main, resets this.",
  );
  return lines.join("\n");
}

// A slot limits running checks. The install instead belongs to the landing, even
// while that landing returns the slot to wait for Windows or for the remote turn.
function landingCheckouts() {
  const owned = new Set();
  let finished = false;
  const retire = async (entry) => {
    if (entry.busy || !owned.delete(entry)) return;
    const { cwd, directory, lock, common } = entry;
    try {
      if (fs.existsSync(directory)) {
        if (!(await checkoutOf(cwd, directory, common)))
          throw new Error("Private checkout ownership could not be verified");
        await removeCheckout(cwd, directory, { timeoutMs: CLEANUP_GIT_TIMEOUT_MS });
      }
      removeDirtyMarker(`${directory}.dirty`);
      removeLockFile(`${directory}.lock`, lock);
    } catch (error) {
      lock.close();
      warnLanding("retire the private checkout", error);
    }
  };
  return {
    async run(slot, commit, run, options) {
      if (slot.extra) return runInCheckoutSlot(slot, commit, run, options);
      let entry = [...owned].find((item) => !item.busy);
      if (!entry) {
        const name = `private-${randomUUID()}`;
        const directory = path.join(slot.folder, name);
        const lock = lockCheckout(slot.folder, name, { tolerateCantOpen: false });
        if (!lock) throw new Error("Could not reserve a private landing checkout");
        if (fs.lstatSync(directory, { throwIfNoEntry: false })) {
          lock.close();
          throw new Error("Private checkout path already exists");
        }
        entry = { name, directory, lock, cwd: slot.cwd, common: slot.common };
        owned.add(entry);
      }
      entry.busy = true;
      try {
        return await runInCheckoutSlot(
          { ...slot, index: entry.name, directory: entry.directory, extra: true, retained: true },
          commit,
          run,
          options,
        );
      } finally {
        entry.busy = false;
        if (finished) await retire(entry);
      }
    },
    async close() {
      finished = true;
      for (const entry of owned) await retire(entry);
    },
  };
}

async function runLanding(
  {
    cwd,
    remote,
    check,
    finalize,
    windowsCheck,
    platform = os.platform(),
    rebased,
    branch = "main",
    mainCallMs = MAIN_CALL_MS,
    failingMs = FAILING_MS,
    after = runAfter,
    turnClock = () => performance.now(),
    waitClock = () => performance.now(),
    now,
    awakeClock = awakeNow,
    report = (text) => console.error(text),
    warmLimit,
    waitSlot,
    localSlotPollMs,
    onSpeculativeSettled = () => {},
    conflictWatchMs = SLOT_WAIT_REBASE_MS,
    onConflictLook = () => {},
    syncWaitMaxMs = SYNC_WAIT_MAX_MS,
    syncWaitPollMs = SLOT_WAIT_REBASE_MS,
    onSyncWaitPoll = () => {},
    orphaned = () => false,
    starterPollMs = STARTER_POLL_MS,
    reserveSpace,
    releaseSpace,
    ...rest
  },
  record,
) {
  const mainCall = { timeoutMs: mainCallMs, awakeClock, after };
  const clockNow = now ?? Date.now;
  const lease = { cwd, remote, callMs: rest.callMs };
  const syncLeaseCache = new Map();
  let syncWaitedMs = record.phase("syncLeaseWait");
  // Asked only before the turn: a landing that holds it goes on to its push, which its lease keeps safe.
  const endedStarter = () => {
    if (!orphaned()) return null;
    report(
      "landing: the process that started this landing ended, so it gives up before main's turn and lands nothing",
    );
    return { status: "orphaned" };
  };
  // Read first, so the checks below, these on the working tree included, are for this commit.
  let tip = git(cwd, ["rev-parse", "HEAD"]).stdout;
  const { stdout: topic } = git(cwd, ["branch", "--show-current"], { allowFailure: true });
  let tipTree;
  const noteHead = () => {
    tipTree = git(cwd, ["rev-parse", `${tip}^{tree}`]).stdout;
    record.note({ head: tip, tree: tipTree });
  };
  record.note({ branch: topic || null });
  noteHead();
  // The commit alone misses a `git checkout -b` onto it, which git 2.43 lets past the hooks; a rebase then moves that branch.
  const movedFrom = (expected) => {
    const head = git(cwd, ["rev-parse", "HEAD"], { allowFailure: true });
    const current = git(cwd, ["branch", "--show-current"], { allowFailure: true });
    if (head.ok && head.stdout === expected && current.ok && current.stdout === topic) return null;
    const moved = { status: "head-moved", expected, actual: head.ok ? head.stdout : null };
    return current.stdout === topic
      ? moved
      : { ...moved, expectedBranch: topic, actualBranch: current.stdout };
  };
  const syncLeaseResult = (refusal, waitBase) => ({
    status: "sync-lease",
    head: tip,
    expiresAt: refusal.expiresAt,
    paths: refusal.paths,
    _holds: refusal.holds,
    _message: refusal.message,
    _waitBase: waitBase,
  });
  const publicSyncLeaseResult = (outcome) => ({
    status: "sync-lease",
    head: outcome.head,
    expiresAt: outcome.expiresAt,
    paths: outcome.paths,
    ...(outcome.releaseConfirmed === false ? { releaseConfirmed: false } : {}),
  });
  const finishSyncLease = (outcome) => {
    report(`landing: ${outcome._message}`);
    return publicSyncLeaseResult(outcome);
  };
  const clearFailedCheckRecord = () =>
    record.note({ failedStep: null, failedGroupHash: null, failedSteps: null });
  // Reads origin's sync lease (optionally alongside `refs/heads/${branch}` in one ls-remote) and returns any
  // refusal for `base..tip`. `onRemoteFailure: "ignore"` treats RemoteFailure as unknown so early looks and
  // watchers survive brief origin blips; under-turn, at-push, and wait polls stay strict (`"throw"`).
  const readSyncLease = async (
    base,
    { signal, includeBranch = false, onRemoteFailure = "throw", limit = Infinity } = {},
  ) => {
    if (signal?.aborted) return { refusal: null, branchSha: null, readOk: false };
    const wantSync = branch === "main";
    const wantedRefs = [
      ...(includeBranch ? [`refs/heads/${branch}`] : []),
      ...(wantSync ? [SYNC_LEASE_REF] : []),
    ];
    if (wantedRefs.length === 0) return { refusal: null, branchSha: null, readOk: true };
    const deadline = awakeClock() + limit;
    const boundedLease = () => {
      const callMs = Math.min(lease.callMs ?? LEASE_CALL_MS, deadline - awakeClock());
      if (callMs <= 0) throw new RemoteFailure("Sync lease read deadline expired");
      return { ...lease, callMs };
    };
    let refs;
    try {
      refs = await remoteRefsAsync(boundedLease(), wantedRefs, { signal });
    } catch (error) {
      if (onRemoteFailure === "ignore" && error instanceof RemoteFailure) {
        return { refusal: null, branchSha: null, readOk: false };
      }
      throw error;
    }
    if (!refs || signal?.aborted) return { refusal: null, branchSha: null, readOk: false };
    const branchSha = includeBranch ? (refs.get(`refs/heads/${branch}`) ?? null) : null;
    const syncSha = wantSync ? (refs.get(SYNC_LEASE_REF) ?? null) : null;
    if (syncSha === null) return { refusal: null, branchSha, readOk: true };
    try {
      const refusal = await syncLeaseRefusalAsync(boundedLease(), syncSha, {
        base,
        head: tip,
        now: clockNow,
        signal,
        cache: syncLeaseCache,
      });
      return {
        refusal: refusal ? syncLeaseResult(refusal, base) : null,
        branchSha,
        readOk: true,
      };
    } catch (error) {
      if (onRemoteFailure === "ignore" && error instanceof RemoteFailure) {
        return { refusal: null, branchSha, readOk: true };
      }
      throw error;
    }
  };
  const checkSyncLeaseAsync = async (base, options) => (await readSyncLease(base, options)).refusal;
  const patience = { failingMs, pollMs: rest.pollMs, awakeClock };
  // For the reads under the turn and at the push, which must be answered.
  const checkSyncLeaseUnderTurn = (base, signal) =>
    readPastFailures((limit) => checkSyncLeaseAsync(base, { signal, limit }), {
      ...patience,
      signal,
    });
  const readCall = (limit, signal) => ({
    ...mainCall,
    timeoutMs: Math.min(mainCallMs, limit),
    retryOnWake: limit === Infinity,
    signal,
  });
  const fetchLatestMain = (name = randomUUID(), signal = undefined) =>
    readPastFailures((limit) => fetchMain(cwd, remote, branch, name, readCall(limit, signal)), {
      ...patience,
      signal,
    });
  // Watches origin's sync lease on `conflictWatchMs` while a check runs; transient remote errors are ignored
  // so a blip never aborts work that still has its authoritative check before the push.
  const watchSyncLease = ({ base, onRefusal }) => {
    if (branch !== "main") return async () => {};
    const controller = new AbortController();
    let stopped = false;
    const watching = (async () => {
      while (!controller.signal.aborted) {
        await sleepAbortable(conflictWatchMs, controller.signal);
        if (controller.signal.aborted) return;
        try {
          const refusal = await checkSyncLeaseAsync(base, {
            signal: controller.signal,
            onRemoteFailure: "ignore",
          });
          if (refusal && !controller.signal.aborted) {
            onRefusal(refusal);
            return;
          }
        } catch {
          // A failed look is retried on the next tick.
        }
      }
    })();
    return async () => {
      if (stopped) return;
      stopped = true;
      controller.abort();
      await watching;
    };
  };
  // Waits outside main's queue, warm checkouts, and worktree lock until the sync lease clears, `syncWaitMaxMs`
  // awake runs out, or origin keeps failing for `failingMs` awake.
  const waitForSyncLeaseRelease = async (initialRefusal) => {
    let lastRefusal = initialRefusal;
    let lastAwake = awakeClock();
    let failingSince = null;
    const accountAwake = () => {
      const nowAwake = awakeClock();
      const delta = nowAwake - lastAwake;
      lastAwake = nowAwake;
      if (delta > 0) {
        syncWaitedMs += delta;
        record.add("syncLeaseWait", delta);
      }
    };
    const sleepWait = (ms) =>
      new Promise((resolve) => {
        let settled = false;
        let stopStarter = () => {};
        let timer = null;
        const wake = () => {
          if (settled) return;
          settled = true;
          stopStarter();
          clearTimeout(timer);
          resolve();
        };
        stopStarter = repeatEvery(starterPollMs, () => {
          if (orphaned() || movedFrom(tip)) wake();
        });
        timer = setTimeout(wake, ms);
      });
    for (;;) {
      const ended = endedStarter();
      if (ended) return { done: false, result: ended };
      const moved = movedFrom(tip);
      if (moved) return { done: false, result: moved };
      accountAwake();
      const remaining = syncWaitMaxMs - syncWaitedMs;
      if (remaining <= 0) return { done: false, result: lastRefusal };
      await sleepWait(Math.min(syncWaitPollMs, remaining));
      accountAwake();
      const endedAfterSleep = endedStarter();
      if (endedAfterSleep) return { done: false, result: endedAfterSleep };
      const movedAfterSleep = movedFrom(tip);
      if (movedAfterSleep) return { done: false, result: movedAfterSleep };
      let currentRefusal;
      let failure = null;
      try {
        currentRefusal = await checkSyncLeaseAsync(lastRefusal._waitBase, {
          onRemoteFailure: "throw",
        });
      } catch (error) {
        if (!(error instanceof RemoteFailure)) throw error;
        failure = error;
      }
      if (failure) {
        accountAwake();
        const checkedAt = awakeClock();
        const first = failingSince === null;
        failingSince ??= checkedAt;
        const failingFor = checkedAt - failingSince;
        if (failingFor >= failingMs) {
          report(
            `landing: origin kept failing while waiting for the sync lease (${Math.floor(failingFor / 60_000)} minutes awake); the wait ends.`,
          );
          throw failure;
        }
        if (first) {
          report(`landing: ${failure.message}\nTrying again while waiting for the sync lease.`);
        }
        onSyncWaitPoll({
          waitedMs: syncWaitedMs,
          expiresAt: lastRefusal.expiresAt,
          paths: lastRefusal.paths,
        });
        accountAwake();
        if (syncWaitedMs >= syncWaitMaxMs) {
          report(
            "landing: sync-lease wait budget ran out while origin was failing; the wait ends.",
          );
          throw failure;
        }
        continue;
      }
      failingSince = null;
      if (!currentRefusal) {
        const endedAtClear = endedStarter();
        if (endedAtClear) return { done: false, result: endedAtClear };
        const movedAtClear = movedFrom(tip);
        if (movedAtClear) return { done: false, result: movedAtClear };
        return { done: true };
      }
      lastRefusal = currentRefusal;
      onSyncWaitPoll({
        waitedMs: syncWaitedMs,
        expiresAt: lastRefusal.expiresAt,
        paths: lastRefusal.paths,
      });
      accountAwake();
      if (syncWaitedMs >= syncWaitMaxMs) return { done: false, result: lastRefusal };
    }
  };
  const reusedChecks = [];
  const noteReuse = (stage) => {
    if (!reusedChecks.includes(stage)) reusedChecks.push(stage);
    record.note({ reusedChecks: [...reusedChecks] });
  };
  const gitDir = () => commonGitDir(cwd);
  // Windows is asked once per tree and base too, so a landing tried again after a failure keeps that pass.
  const planWindowsOnce = (tree, commit, base) => {
    if (windowsCheck !== false && landingPassed(gitDir, tree, base, "windows")) {
      noteReuse("windows");
      report(`landing: Windows already passed for this code against ${base.slice(0, 12)}`);
      return { run: false, result: WINDOWS_ALREADY_PASSED };
    }
    return planManagedWindowsCheck({ cwd, remote, commit, base, windowsCheck, platform });
  };
  const runWindowsOnce = async (tree, { commit, base, signal, plan }) => {
    const result = await runManagedWindowsCheck({
      cwd,
      remote,
      commit,
      base,
      signal,
      mainCallMs,
      after,
      windowsCheck,
      platform,
      plan,
      report,
    });
    if (result.status === "passed") recordLandingPass(gitDir, tree, base, "windows");
    return result;
  };
  // A candidate is a tree against a base. One a landing's check already passed, this one's or an earlier one's, is not
  // checked again at any stage; the pass check:changed recorded for the push gate then still covers it.
  const checkOnce = async (stage, tree, base, run) => {
    if (landingPassed(gitDir, tree, base)) {
      noteReuse(stage);
      report(
        `landing: check:changed already passed for this code against ${base.slice(0, 12)}, so it does not run again`,
      );
      return true;
    }
    const passed = await run();
    if (passed) recordLandingPass(gitDir, tree, base);
    return passed;
  };
  if (rebased && tip !== rebased.head) return { status: "head-moved" };
  const preflightIssue = checkLocalWorktree(cwd);
  if (preflightIssue) return preflightIssue;
  // Lock this worktree's git dir so foreign commits / HEAD moves are refused while this landing is active.
  // Always uses real wall-clock Date.now() for `startedAt` so hook processes agree on lock age even when tests
  // inject a simulated `now` clock for lease expiry.
  let worktreeLock = acquireWorktreeLock({ cwd, branch: topic || null, head: tip });
  let preTurnWindowsChecked = null;
  let overlapsReported = false;
  let privateCheckouts = landingCheckouts();
  // An earlier landing of this commit can have pushed it and died before it answered: nothing is left to land.
  const landedAlready = async (base) => {
    const commit = landedOnMain(cwd, base, tip);
    if (!commit) return null;
    record.note({ stage: "already-on-main", base });
    report(
      `landing: ${branch} already holds ${tip.slice(0, 12)} as ${commit.slice(0, 12)}, so nothing lands again`,
    );
    await recordLandedCopy(cwd, tip, commit);
    if (commit !== tip && (await moveToLanded(cwd, commit))) {
      worktreeLock.updateHead(commit);
      tip = commit;
      noteHead();
    }
    return { status: "landed", commit, alreadyOnMain: true };
  };
  // A relaunch after a rebase may follow an older lander's rebase, which kept no record.
  if (rebased) recordRemoteRebase(rebased.head);

  const reviewFailure = (error) => {
    if (!(error instanceof ReviewRefused)) throw error;
    report(error.message);
    record.note({ reviewedCommit: error.result.reviewedCommit });
    return error.result;
  };
  const onRebasedHead = (head, base, original) => {
    // landedAlready ruled out an existing copy. Git may still drop all the old
    // cherry-picks after a revert. Relaunching at main would report a false success.
    if (head === base) {
      git(cwd, ["reset", "--keep", "--quiet", original]);
      throw new ReviewRefused(
        base,
        original,
        null,
        "rebase dropped the entire change and it may have already landed",
      );
    }
    recordRemoteRebase(head);
  };
  const attemptLanding = async (attemptRebased) => {
    // Before the wait, so a conflict stops the landing with no turn held. The CLI then lands the rebased commit again
    // from its tree, so the wait runs that tree's copy of this script, checking against the base it rebased onto.
    let checked = attemptRebased?.base ?? (await fetchLatestMain());
    record.note({ base: checked });
    // Before the rebase, so a conflict still shows it; the relaunch after a rebase listed it already.
    if (!attemptRebased && !overlapsReported) {
      overlapsReported = true;
      const overlap = formatOverlaps(overlappingWorktrees({ cwd, base: checked, report }));
      if (overlap) report(overlap);
    }
    // Another process can move the checkout at any moment; each check below covers what it is now.
    if (movedFrom(tip)) return { status: "head-moved" };
    if (attemptRebased && !holds(cwd, checked)) return { status: "head-moved" };
    const landedBefore = await landedAlready(checked);
    if (landedBefore) return landedBefore;
    if (!holds(cwd, checked)) {
      // Git can drop every reverted cherry-pick on rebase and leave HEAD at main.
      const refusal = remoteReviewInput()?.reason;
      if (refusal) return reviewFailure(new ReviewRefused(checked, tip, null, refusal));
      await record.time("rebase", () =>
        rebaseOnto(cwd, checked, { remote, report, mainCallMs, onRebasedHead }),
      );
      const rebasedHead = git(cwd, ["rev-parse", "HEAD"]).stdout;
      worktreeLock.updateHead(rebasedHead);
      return { status: "rebased", base: checked, head: rebasedHead };
    }
    const failures = failedChecksOf(commonGitDir(cwd), tipTree, checked);
    if (failures.length >= CHECK_FAILURES_MAX) {
      const named = failures.map(({ startedAt, stage, failedSteps }) => ({
        startedAt,
        stage,
        failedSteps: parseFailedSteps(failedSteps),
      }));
      report(formatCheckBackoff(tip, named));
      return { status: "check-backoff", head: tip, failures: named };
    }
    const heldBeforeCheck = await checkSyncLeaseAsync(checked, { onRemoteFailure: "ignore" });
    if (heldBeforeCheck) return heldBeforeCheck;
    const unformatted = formatFailure(cwd, checked, tip, report);
    if (unformatted) return unformatted;
    const notesFailure = releaseNotesFailure(cwd, checked, tip, report);
    if (notesFailure) return notesFailure;
    // A local finalizer can supply its own receipt. A remote host always needs the origin.
    if (!finalize || process.env[REMOTE_WORKER_ENV] === "1") {
      try {
        await requireReview(cwd, checked, tip);
      } catch (error) {
        return reviewFailure(error);
      }
    }
    // Before the wait too, so a failure holds no turn and the turn lasts for the push alone while main stays still.
    let endSlotWait = null;
    let preSlot;
    let specTask = null;
    let conflictFound = null;
    let syncFound = null;
    let scriptsMovedDuringWait = false;
    let lastWaitPoll = waitClock();
    // Rebases onto a main that moved while the wait goes on, so a conflict or sync lease ends the wait then.
    const rebaseWhileWaiting = async () => {
      if (waitClock() - lastWaitPoll < SLOT_WAIT_REBASE_MS) return;
      lastWaitPoll = waitClock();
      if (branch === "main") {
        const { refusal, branchSha, readOk } = await readSyncLease(checked, {
          includeBranch: true,
          onRemoteFailure: "ignore",
        });
        if (refusal) throw new WaitAbortedError(refusal);
        if (!readOk || branchSha === checked) return;
      }
      const latestBase = await fetchLatestMain();
      if (latestBase === checked || movedFrom(tip) || stoppedRebase(cwd)) return;
      if (git(cwd, ["status", "--porcelain"]).stdout) return;
      record.note({ base: latestBase });
      const landedWhileWaiting = await landedAlready(latestBase);
      if (landedWhileWaiting) throw new AlreadyLanded(landedWhileWaiting);
      if (!holds(cwd, latestBase)) {
        const previous = checked;
        await record.time("rebase", () =>
          rebaseOnto(cwd, latestBase, {
            remote,
            report,
            mainCallMs,
            onRebasedHead,
          }),
        );
        tip = git(cwd, ["rev-parse", "HEAD"]).stdout;
        worktreeLock.updateHead(tip);
        noteHead();
        if (
          git(cwd, ["diff", "--name-only", `${previous}..${latestBase}`, "--", ".github/scripts/"])
            .stdout
        ) {
          scriptsMovedDuringWait = true;
        }
      }
      checked = latestBase;
    };
    try {
      preSlot = await acquireCheckoutSlot({
        cwd,
        role: "preWait",
        warmLimit,
        now,
        waitSlot,
        localSlotPollMs,
        onWaitStart: () => {
          endSlotWait = record.begin("localSlotWait");
        },
        onWaitPoll: async () => {
          const ended = endedStarter();
          if (ended) throw new WaitAbortedError(ended);
          await rebaseWhileWaiting();
        },
      });
      if (!endSlotWait) record.measure("localSlotWait", 0);
    } catch (error) {
      if (error instanceof AlreadyLanded || error instanceof WaitAbortedError) return error.result;
      record.attribute(error, "localSlotWait");
      throw error;
    } finally {
      endSlotWait?.();
    }
    const recordSlotWait = (ms, underTurnMs) => {
      record.measure("checkSlotWait", ms);
      record.measure("turnSlotWait", underTurnMs);
    };
    const recordFailedSteps = (failedSteps) => record.note({ failedSteps });
    const recordCheckFailure = (failure) => record.note({ failedGroupHash: null, ...failure });
    const recordInstall = (outcome) => record.tally("installs", outcome);
    const recordTestCache = ({ hits, misses, publishMs }) => {
      record.tally("testCache", "hits", hits);
      record.tally("testCache", "misses", misses);
      record.measure("testCachePublish", publishMs);
    };
    const recordCheckMode = (checkMode) => record.note({ checkMode });
    const recordCheckLoad = (kind, load) => record.noteCheckLoad(kind, load);
    const checkRecorders = {
      recordCheckLoad,
      recordSlotWait,
      recordFailedSteps,
      recordCheckFailure,
      recordInstall,
      recordTestCache,
      recordCheckMode,
    };
    try {
      if (preSlot.waited) {
        if (movedFrom(tip)) return { status: "head-moved" };
        if (stoppedRebase(cwd)) return { status: "rebase-in-progress" };
        const uncommittedAfterWait = git(cwd, ["status", "--porcelain"]).stdout;
        if (uncommittedAfterWait) {
          return { status: "uncommitted", files: uncommittedAfterWait.split("\n") };
        }
        const markedAfterWait = markedFiles(cwd);
        if (markedAfterWait.length > 0) return { status: "marked-files", files: markedAfterWait };
        if (scriptsMovedDuringWait) return { status: "rebased", base: checked, head: tip };
        const latestBase = await fetchLatestMain();
        if (movedFrom(tip)) return { status: "head-moved" };
        if (latestBase !== checked) {
          record.note({ base: latestBase });
          const landedAfterWait = await landedAlready(latestBase);
          if (landedAfterWait) return landedAfterWait;
          if (!holds(cwd, latestBase)) {
            await record.time("rebase", () =>
              rebaseOnto(cwd, latestBase, {
                remote,
                report,
                mainCallMs,
                onRebasedHead,
              }),
            );
            tip = git(cwd, ["rev-parse", "HEAD"]).stdout;
            worktreeLock.updateHead(tip);
            noteHead();
            const scriptsChanged = git(cwd, [
              "diff",
              "--name-only",
              `${checked}..${latestBase}`,
              "--",
              ".github/scripts/",
            ]).stdout;
            if (scriptsChanged) {
              return { status: "rebased", base: latestBase, head: tip };
            }
          }
          checked = latestBase;
        }
        const heldAfterSlotWait = await checkSyncLeaseAsync(checked, { onRemoteFailure: "ignore" });
        if (heldAfterSlotWait) return heldAfterSlotWait;
      }
      const preWinAlreadyPassed =
        preTurnWindowsChecked?.commit === tip && preTurnWindowsChecked.base === checked;
      const preWinPlan = preWinAlreadyPassed
        ? { run: false, result: WINDOWS_ALREADY_PASSED }
        : planWindowsOnce(tipTree, tip, checked);
      const preWinController = preWinPlan.run ? new AbortController() : null;
      const localController = new AbortController();
      const stopWatchingStarter = repeatEvery(starterPollMs, () => {
        if (!orphaned()) return;
        localController.abort();
        preWinController?.abort();
      });
      const stopPreWaitWatch = watchForConflict(() => {
        localController.abort();
        preWinController?.abort(new WindowsRunUnwanted("The candidate cannot land."));
      });
      let preWinPromise = null;
      let preWinResult = preWinPlan.run ? null : preWinPlan.result;
      try {
        if (preWinPlan.run) {
          preWinPromise = runWindowsOnce(tipTree, {
            commit: tip,
            base: checked,
            signal: preWinController.signal,
            plan: preWinPlan,
          });
          stopLocalCheckOnWindowsFailure(preWinPromise, preWinController.signal, localController);
        } else if (!windowsCheckPassed(preWinResult)) {
          localController.abort();
        }
        const { signal: localSignal } = localController;
        let preWaitPassed;
        try {
          preWaitPassed = await checkOnce("preWait", tipTree, checked, () =>
            record.time("preWaitCheck", () =>
              privateCheckouts.run(
                preSlot,
                tip,
                (directory, checkoutContext) =>
                  check(null, checked, undefined, directory, localSignal, {
                    ...checkoutContext,
                    ...checkRecorders,
                  }),
                { signal: localSignal },
              ),
            ),
          );
        } finally {
          // Nothing after the local check reads the checkout, so other landers on this machine can use it while this
          // one waits on Windows or stops it.
          preSlot.release();
        }
        if (!preWaitPassed && !localSignal.aborted) {
          if (preWinController) preWinController.abort(new WindowsRunUnwanted());
          return { status: "check-failed" };
        }
        if (preWinPromise) {
          if (preWaitPassed) report("landing: local check passed; waiting for the Windows check");
          preWinResult = await record.time("preWaitWindowsCheck", () => preWinPromise);
          preWinPromise = null;
        }
      } finally {
        stopWatchingStarter();
        await stopPreWaitWatch();
        preWinController?.abort();
        if (preWinPromise) await preWinPromise.catch(() => {});
      }
      const endedDuringChecks = endedStarter();
      if (endedDuringChecks) return endedDuringChecks;
      if (conflictFound || syncFound) {
        clearFailedCheckRecord();
        return conflictFound ?? syncFound;
      }
      if (preWinResult?.observations) record.note({ windowsResults: preWinResult.observations });
      if (!windowsCheckPassed(preWinResult)) {
        reportWindowsCheckFailure(report, preWinResult);
        record.note({ windowsFailures: preWinResult.failures });
        return {
          status: "windows-check-failed",
          commit: tip,
          base: checked,
          windowsCheck: preWinResult,
        };
      }
      preTurnWindowsChecked = { commit: tip, base: checked };
    } finally {
      preSlot.release();
    }
    const heldAfterPreWait = await checkSyncLeaseAsync(checked, { onRemoteFailure: "ignore" });
    if (heldAfterPreWait) return heldAfterPreWait;
    const checkHeadDrift = () => movedFrom(tip);
    // The pre-wait check's checkout holds this commit's install and caches.
    const preferredIndex = preSlot.index;
    const checkUnderTurn = (turn, base, budgetSeconds, signal) =>
      withPrivateCheckout(
        {
          cwd,
          commit: tip,
          role: "underTurn",
          warmLimit,
          preferredIndex,
          now,
          signal,
          runInSlot: privateCheckouts.run,
        },
        (directory, checkoutContext) =>
          check(turn, base, budgetSeconds, directory, signal, {
            ...checkoutContext,
            ...checkRecorders,
          }),
      );
    let lastSpecPromise = Promise.resolve();
    const stopSpeculative = async (reason) => {
      const active = specTask;
      specTask = null;
      if (active && !active.controller.signal.aborted) {
        active.controller.abort(new Error(reason));
      }
      await lastSpecPromise;
    };
    // Dispatched from the lander's checkout, whose object store the slot worktree shares, so `specTip` is pushable.
    const startSpeculativeWindowsCheck = (specTip, specTree, candidate, specSignal) => {
      const plan = planWindowsOnce(specTree, specTip, candidate);
      if (!plan.run) return Promise.resolve(plan.result);
      return record
        .time("speculativeWindowsCheck", () =>
          runWindowsOnce(specTree, { commit: specTip, base: candidate, signal: specSignal, plan }),
        )
        .catch((error) => ({
          status: "unreadable",
          url: null,
          reason: String(error?.message ?? error),
        }));
    };
    const startSpeculative = (candidate) => {
      const prevPromise = lastSpecPromise;
      const controller = new AbortController();
      const specSignal = controller.signal;
      // The step the pre-check got to, which names why its check never started unless the wait ended it.
      let reached = "fetch-failed";
      const skippedBecause = () => {
        if (syncFound) return "sync-lease";
        if (checkHeadDrift()) return "head-moved";
        return specSignal.aborted && reached !== "no-slot" ? "wait-ended" : reached;
      };
      const task = {
        candidate,
        controller,
        specTree: null,
        checkingStarted: false,
        passed: false,
        windows: null,
        windowsResult: null,
        settled: false,
        promise: null,
      };
      const runPromise = (async () => {
        try {
          await prevPromise;
          if (specSignal.aborted || syncFound || checkHeadDrift()) return;
          if (branch === "main") {
            const refusal = await checkSyncLeaseAsync(checked, {
              signal: specSignal,
              onRemoteFailure: "ignore",
            });
            if (refusal) {
              syncFound ??= refusal;
              return;
            }
          }
          if (specSignal.aborted || syncFound || checkHeadDrift()) return;
          const specRef = `refs/worktree/landing-turn/spec-${randomUUID()}`;
          let fetchedSha = null;
          try {
            const fetched = await gitAsync(
              cwd,
              [...FETCH_OBJECTS, "--refmap=", remote, `+${CANDIDATE_REF}:${specRef}`],
              { allowFailure: true, signal: specSignal, timeoutMs: mainCallMs, after },
            );
            if (!fetched.ok || specSignal.aborted || checkHeadDrift()) return;
            const parsed = git(cwd, ["rev-parse", "--verify", `${specRef}^{commit}`], {
              allowFailure: true,
            });
            if (parsed.ok) fetchedSha = parsed.stdout;
          } finally {
            await dropTransientRef(cwd, specRef);
          }
          if (specSignal.aborted || fetchedSha !== candidate || checkHeadDrift()) return;
          if (
            git(cwd, ["merge-base", "--is-ancestor", candidate, tip], { allowFailure: true }).ok
          ) {
            reached = "already-contained";
            return;
          }
          reached = "no-slot";
          await record.time("speculativeCheck", async () => {
            const specSlot = await acquireCheckoutSlot({
              cwd,
              role: "preWait",
              warmLimit,
              now,
              waitSlot,
              localSlotPollMs,
              signal: specSignal,
            });
            try {
              if (specSignal.aborted || checkHeadDrift()) return;
              const ok = await privateCheckouts.run(
                specSlot,
                tip,
                async (directory, checkoutContext) => {
                  if (specSignal.aborted || checkHeadDrift()) return false;
                  reached = "rebase-failed";
                  await rebaseOnto(directory, candidate, {
                    remote,
                    signal: specSignal,
                    trackChild: checkoutContext.trackChild,
                    mainCallMs,
                  });
                  if (specSignal.aborted || checkHeadDrift()) return false;
                  const specTip = git(directory, ["rev-parse", "HEAD"]).stdout;
                  task.specTree = git(directory, ["rev-parse", "HEAD^{tree}"]).stdout;
                  if (specSignal.aborted || checkHeadDrift()) return false;
                  task.windows = startSpeculativeWindowsCheck(
                    specTip,
                    task.specTree,
                    candidate,
                    specSignal,
                  );
                  task.checkingStarted = true;
                  record.note({ speculativeReused: false });
                  const specCheckoutContext = {
                    ...checkoutContext,
                    rebuild: (rebuildSignal) => checkoutContext.rebuild(rebuildSignal, specTip),
                    recordSlotWait,
                    recordCheckLoad,
                    checkClass: "speculative",
                    onPromotion: (promote) => {
                      task.promote = promote;
                    },
                    recordInstall,
                    recordTestCache,
                    recordCheckMode,
                  };
                  try {
                    return await checkOnce("speculative", task.specTree, candidate, () =>
                      check(null, candidate, undefined, directory, specSignal, specCheckoutContext),
                    );
                  } finally {
                    task.promote = undefined;
                    task.endTurnCheck?.();
                  }
                },
                { signal: specSignal },
              );
              if (ok && !specSignal.aborted) task.passed = true;
            } finally {
              specSlot.release();
            }
          });
        } catch {
          // Speculative pre-check is best-effort; failures fall back to the normal under-turn check.
        } finally {
          record.tally("speculativeChecks", task.checkingStarted ? "ran" : skippedBecause());
          if (!task.passed && !specSignal.aborted) {
            controller.abort(new Error("speculative check did not pass"));
          }
          if (task.windows) task.windowsResult = await task.windows;
          task.settled = true;
          onSpeculativeSettled({
            candidate,
            passed: task.passed,
            checkingStarted: task.checkingStarted,
            specTree: task.specTree,
          });
        }
      })();
      task.promise = runPromise;
      lastSpecPromise = runPromise;
      return task;
    };
    const onWaitState = ({ firstInQueue, holder }) => {
      if (syncFound) return;
      const candidate =
        firstInQueue && typeof holder?.candidate === "string" && OBJECT_ID.test(holder.candidate)
          ? holder.candidate
          : null;
      if (!candidate || candidate === checked) {
        if (specTask && !specTask.controller.signal.aborted) {
          specTask.controller.abort(
            new Error(firstInQueue ? "candidate cleared" : "no longer first in queue"),
          );
        }
        specTask = null;
        return;
      }
      if (specTask?.candidate === candidate) return;
      if (specTask && !specTask.controller.signal.aborted) {
        specTask.controller.abort(new Error("candidate changed"));
      }
      specTask = startSpeculative(candidate);
    };
    // Both checks and the queue can take hours. Probe without rebasing the checkout being checked.
    function watchForConflict(stopChecks) {
      const controller = new AbortController();
      let lastCheckedBranchSha = checked;
      let unavailableBase;
      const looking = (async () => {
        while (!controller.signal.aborted && !conflictFound && !syncFound) {
          await sleepAbortable(conflictWatchMs, controller.signal);
          if (controller.signal.aborted) return;
          try {
            // One ls-remote reads main and any sync lease; the turn stops an in-flight look at once.
            const { refusal, branchSha, readOk } = await readSyncLease(checked, {
              signal: controller.signal,
              includeBranch: true,
              onRemoteFailure: "ignore",
            });
            if (controller.signal.aborted) return;
            if (refusal) {
              syncFound = refusal;
              if (specTask && !specTask.controller.signal.aborted) {
                specTask.controller.abort(new Error("sync lease active"));
              }
              if (stopChecks) stopChecks();
              else onConflictLook();
              return;
            }
            if (readOk && branchSha && branchSha !== lastCheckedBranchSha) {
              const latestBase = await fetchMain(cwd, remote, branch, randomUUID(), {
                ...mainCall,
                signal: controller.signal,
              });
              if (controller.signal.aborted) return;
              const probe = conflictsWith(cwd, latestBase);
              if (probe.kind === "unknown") {
                if (unavailableBase !== latestBase) {
                  report(
                    `landing: ${probe.reason}. Could not check for conflicts with ${branch}. Will retry while waiting.`,
                  );
                  unavailableBase = latestBase;
                }
              } else {
                lastCheckedBranchSha = latestBase;
                if (probe.kind === "conflict" && probe.files.length > 0) {
                  record.note({ base: latestBase, conflictFiles: probe.files });
                  conflictFound = { status: "conflict", files: probe.files };
                  stopChecks?.();
                }
              }
            }
            if (!stopChecks) onConflictLook();
          } catch {
            // A failed look is retried on the next tick; the turn's own rebase still decides.
          }
        }
      })();
      return async () => {
        controller.abort();
        await looking;
      };
    }
    const stopConflictWatch = watchForConflict();
    record.note({ stage: "waiting" });
    const waited = record.begin("waitForTurn");
    let result;
    let releaseConfirmed;
    let abandoned = false;
    let reviewedCommit;
    try {
      ({ result, releaseConfirmed } = await runWithTurn(
        {
          cwd,
          remote,
          now,
          mainCallMs,
          failingMs,
          after,
          awakeClock,
          onWaitState,
          checkAbort: () => endedStarter() ?? checkHeadDrift() ?? conflictFound ?? syncFound,
          ...rest,
          onReview: (subject) => {
            reviewedCommit = subject;
            record.note({ reviewedCommit });
          },
        },
        async (turn, signal, pushMain, publishCandidate, progress) => {
          waited();
          await stopConflictWatch();
          const held = record.begin("leaseHold");
          const lostTurn = () => ({ status: "lost-turn", reason: signal.reason.message });
          try {
            record.note({ stage: "under-turn" });
            const turnStarted = turnClock();
            const leftMs = turnEnd(JSON.parse(leaseLine(cwd, turn))) - now();
            progress("fetch");
            const base = await fetchLatestMain(turn, signal);
            record.note({ base });
            // The checks passed for this commit, not for one checked out during the wait or this fetch.
            const headDrift = checkHeadDrift();
            if (headDrift) {
              await stopSpeculative("head moved");
              return headDrift;
            }
            const rebasedUnderTurn = base !== checked;
            if (!rebasedUnderTurn || !specTask || specTask.candidate !== base) {
              await stopSpeculative("base does not match speculative candidate");
            }
            if (rebasedUnderTurn) {
              // A landing of this commit whose push was still on its way when its lander died.
              const landedUnderTurn = await landedAlready(base);
              if (landedUnderTurn) return landedUnderTurn;
              progress("prefetch");
              await record.time("rebase", () =>
                rebaseOnto(cwd, base, {
                  remote,
                  report,
                  progress,
                  mainCallMs,
                  onRebasedHead,
                }),
              );
              tip = git(cwd, ["rev-parse", "HEAD"]).stdout;
              worktreeLock.updateHead(tip);
              noteHead();
            }
            if (signal.aborted) {
              await stopSpeculative("turn lost");
              return lostTurn();
            }
            // A sync that took its lease during the wait is waiting for this turn to end.
            const heldUnderTurn = await checkSyncLeaseUnderTurn(base, signal);
            if (signal.aborted) {
              await stopSpeculative("turn lost");
              return lostTurn();
            }
            if (heldUnderTurn) {
              await stopSpeculative("sync lease active");
              return heldUnderTurn;
            }
            let turnWinController = null;
            let onTurnAbortForWin = null;
            let turnWinPromise = null;
            let turnWinResult = null;
            let turnLocalController = null;
            let promotedSpecController = null;
            let syncDuringTurn = null;
            const noopAsync = async () => {};
            let stopSyncWatchTurn = noopAsync;
            const ensureTurnSyncWatch = () => {
              if (stopSyncWatchTurn !== noopAsync) return;
              stopSyncWatchTurn = watchSyncLease({
                base,
                onRefusal: (refusal) => {
                  syncDuringTurn = refusal;
                  promotedSpecController?.abort(new Error("sync lease active"));
                  turnLocalController?.abort();
                  turnWinController?.abort();
                },
              });
            };
            try {
              let speculativeReused = false;
              let speculativeWindows = null;
              let candidatePublished = false;
              if (rebasedUnderTurn && specTask && specTask.candidate === base) {
                const activeSpec = specTask;
                if (activeSpec.passed && activeSpec.settled && activeSpec.specTree === tipTree) {
                  specTask = null;
                  await activeSpec.promise;
                  if (signal.aborted) return lostTurn();
                  speculativeReused = true;
                  speculativeWindows = activeSpec.windowsResult;
                  record.note({ speculativeReused: true });
                } else if (
                  !activeSpec.settled &&
                  activeSpec.checkingStarted &&
                  activeSpec.specTree === tipTree
                ) {
                  promotedSpecController = activeSpec.controller;
                  ensureTurnSyncWatch();
                  if (activeSpec.promote && !signal.aborted) {
                    activeSpec.endTurnCheck = record.begin("underTurnCheck");
                    activeSpec.promote();
                  }
                  // Still checking locally or on Windows: publish this tip so the next waiter speculates meanwhile.
                  if (!signal.aborted) {
                    publishCandidate(tip);
                    candidatePublished = true;
                    if (signal.aborted) return lostTurn();
                  }
                  const onTurnLost = () => {
                    if (!activeSpec.controller.signal.aborted) {
                      activeSpec.controller.abort(new Error("turn lost"));
                    }
                  };
                  signal.addEventListener("abort", onTurnLost, { once: true });
                  if (signal.aborted) onTurnLost();
                  progress("check", Infinity);
                  try {
                    await activeSpec.promise;
                  } finally {
                    promotedSpecController = null;
                    signal.removeEventListener("abort", onTurnLost);
                  }
                  specTask = null;
                  if (signal.aborted) return lostTurn();
                  if (syncDuringTurn) {
                    clearFailedCheckRecord();
                    return syncDuringTurn;
                  }
                  speculativeReused =
                    activeSpec.passed &&
                    activeSpec.candidate === base &&
                    activeSpec.specTree === tipTree;
                  if (speculativeReused) {
                    speculativeWindows = activeSpec.windowsResult;
                    record.note({ speculativeReused: true });
                  }
                } else {
                  await stopSpeculative(
                    activeSpec.settled
                      ? "speculative check did not pass"
                      : activeSpec.checkingStarted
                        ? "speculative tree mismatch"
                        : "speculative check not started before turn",
                  );
                  if (signal.aborted) return lostTurn();
                }
              }
              // A Windows pass recorded before the wait or during speculation covers this tree on this base.
              const windowsCovered =
                (preTurnWindowsChecked?.commit === tip && preTurnWindowsChecked.base === base) ||
                (speculativeWindows !== null && windowsCheckPassed(speculativeWindows));
              const turnWinPlan = windowsCovered
                ? { run: false }
                : planWindowsOnce(tipTree, tip, base);
              turnLocalController = new AbortController();
              if (syncDuringTurn) turnLocalController.abort();
              const turnLocalSignal = AbortSignal.any([signal, turnLocalController.signal]);
              if (
                turnWinPlan.run ||
                Boolean(finalize) ||
                (rebasedUnderTurn && !speculativeReused)
              ) {
                ensureTurnSyncWatch();
              }
              if (turnWinPlan.run) {
                const controller = new AbortController();
                turnWinController = controller;
                onTurnAbortForWin = () => controller.abort();
                signal.addEventListener("abort", onTurnAbortForWin, { once: true });
                if (signal.aborted || syncDuringTurn) controller.abort();
                turnWinPromise = runWindowsOnce(tipTree, {
                  commit: tip,
                  base,
                  signal: controller.signal,
                  plan: turnWinPlan,
                });
                stopLocalCheckOnWindowsFailure(
                  turnWinPromise,
                  controller.signal,
                  turnLocalController,
                );
              } else if (!windowsCovered) {
                // A plan that cannot run carries its verdict, so one that cannot read the tip fails closed.
                turnWinResult = turnWinPlan.result;
                if (!windowsCheckPassed(turnWinResult)) turnLocalController.abort();
              }
              if (
                !candidatePublished &&
                ((rebasedUnderTurn && !speculativeReused) ||
                  Boolean(finalize) ||
                  Boolean(turnWinPromise)) &&
                !turnLocalSignal.aborted
              ) {
                publishCandidate(tip);
                candidatePublished = true;
                if (signal.aborted) return lostTurn();
              }
              const verifyUnchanged = async (expectedTip, expectedBase) => {
                progress("verify");
                const moved = movedFrom(expectedTip);
                if (moved) return moved;
                const currentBase = await readPastFailures(
                  (limit) => remoteBranchSha(cwd, remote, branch, readCall(limit, signal)),
                  { ...patience, signal },
                );
                if (signal.aborted) return lostTurn();
                if (currentBase !== expectedBase) {
                  return { status: "base-moved", expected: expectedBase, actual: currentBase };
                }
                return null;
              };
              if (finalize && !turnLocalSignal.aborted) {
                const finalizedTip = tip;
                const finalizedBase = base;
                const budget = checkBudgetSeconds(leftMs, turnClock() - turnStarted);
                progress("finalize", Infinity);
                const approved = await record.time("finalize", () =>
                  withPrivateCheckout(
                    {
                      cwd,
                      commit: finalizedTip,
                      runInSlot: privateCheckouts.run,
                      role: "underTurn",
                      warmLimit,
                      now,
                      signal: turnLocalSignal,
                    },
                    (directory, checkoutContext) =>
                      finalize({
                        turn,
                        commit: finalizedTip,
                        base: finalizedBase,
                        rebased: rebasedUnderTurn,
                        budgetSeconds: budget,
                        directory,
                        signal: turnLocalSignal,
                        trackChild: checkoutContext.trackChild,
                        isStopping: checkoutContext.isStopping,
                      }),
                  ),
                );
                if (signal.aborted) return lostTurn();
                if (syncDuringTurn) {
                  clearFailedCheckRecord();
                  return syncDuringTurn;
                }
                if (!turnLocalSignal.aborted) {
                  if (!approved) {
                    return { status: "finalize-failed", commit: finalizedTip, base: finalizedBase };
                  }
                  const drift = await verifyUnchanged(finalizedTip, finalizedBase);
                  if (drift) return drift;
                }
              }
              if (rebasedUnderTurn && !speculativeReused && !turnLocalSignal.aborted) {
                const budget = checkBudgetSeconds(leftMs, turnClock() - turnStarted);
                progress("check", Infinity);
                const passed = await checkOnce("underTurn", tipTree, base, () =>
                  record.time("underTurnCheck", () =>
                    checkUnderTurn(turn, base, budget, turnLocalSignal),
                  ),
                );
                if (signal.aborted) return lostTurn();
                if (syncDuringTurn) {
                  clearFailedCheckRecord();
                  return syncDuringTurn;
                }
                if (!turnLocalSignal.aborted) {
                  if (!passed) {
                    turnWinController?.abort(new WindowsRunUnwanted());
                    return { status: "check-failed" };
                  }
                  const drift = await verifyUnchanged(tip, base);
                  if (drift) return drift;
                }
              } else if (rebasedUnderTurn && speculativeReused && !finalize) {
                const drift = await verifyUnchanged(tip, base);
                if (drift) return drift;
              }
              if (turnWinPromise) {
                progress("windows-check", Infinity);
                turnWinResult = await record.time("windowsCheck", () => turnWinPromise);
                turnWinPromise = null;
              }
              if (signal.aborted) return lostTurn();
              if (syncDuringTurn) {
                clearFailedCheckRecord();
                return syncDuringTurn;
              }
              const observations = (turnWinResult ?? speculativeWindows)?.observations;
              if (observations) record.note({ windowsResults: observations });
              if (turnWinResult && !windowsCheckPassed(turnWinResult)) {
                reportWindowsCheckFailure(report, turnWinResult);
                record.note({ windowsFailures: turnWinResult.failures });
                return {
                  status: "windows-check-failed",
                  commit: tip,
                  base,
                  windowsCheck: turnWinResult,
                };
              }
              await stopSyncWatchTurn();
              const heldAtPush = await checkSyncLeaseUnderTurn(base, signal);
              if (signal.aborted) return lostTurn();
              if (heldAtPush) return heldAtPush;
              const moved = movedFrom(tip);
              if (moved) return moved;
              try {
                if (!(await record.time("push", () => pushMain(branch, tip, base))))
                  return lostTurn();
              } catch (error) {
                return reviewFailure(error);
              }
              return {
                status: "landed",
                commit: tip,
                ...(reviewedCommit ? { reviewedCommit } : {}),
              };
            } finally {
              progress("ending");
              await stopSyncWatchTurn();
              if (onTurnAbortForWin) signal.removeEventListener("abort", onTurnAbortForWin);
              if (turnWinController) turnWinController.abort();
              if (turnWinPromise) await turnWinPromise.catch(() => {});
            }
          } catch (error) {
            // A read of origin that the loss of the turn stops throws that loss.
            if (signal.aborted && error === signal.reason) return lostTurn();
            throw error;
          } finally {
            try {
              await stopSpeculative("turn ended");
            } finally {
              held();
            }
          }
        },
      ));
    } catch (error) {
      if (error instanceof WaitAbortedError) {
        waited();
        return error.result;
      }
      abandoned = error instanceof TurnAbandonedError;
      throw error;
    } finally {
      if (abandoned) {
        // What the abandoned landing waits on may be one of these stops, so they are started rather than awaited.
        for (const stopping of [stopConflictWatch(), stopSpeculative("landing abandoned")]) {
          stopping.catch((error) => process.stderr.write(`landing turn: ${error.message}\n`));
        }
      } else {
        await stopConflictWatch();
        await stopSpeculative("landing finished");
      }
    }
    record.note({ releaseConfirmed });
    return releaseConfirmed ? result : { ...result, releaseConfirmed };
  };

  try {
    let attemptRebased = rebased;
    for (;;) {
      const outcome = await attemptLanding(attemptRebased).catch(reviewFailure);
      if (outcome.status !== "sync-lease") return outcome;
      if (
        outcome.releaseConfirmed === false ||
        syncWaitMaxMs <= 0 ||
        syncWaitedMs >= syncWaitMaxMs
      ) {
        return finishSyncLease(outcome);
      }
      // Hold no worktree lock, checkout, disk space, queue entry, or turn while waiting for the upstream sync lease.
      worktreeLock.release();
      worktreeLock = null;
      await privateCheckouts.close();
      privateCheckouts = landingCheckouts();
      await releaseSpace();
      report(
        `landing: ${outcome._holds} Waiting outside main's queue for the upstream sync lease to clear.`,
      );
      const waitedSync = await waitForSyncLeaseRelease(outcome);
      if (!waitedSync.done) {
        return waitedSync.result.status === "sync-lease"
          ? finishSyncLease(waitedSync.result)
          : waitedSync.result;
      }
      const issueAfterSyncWait = checkLocalWorktree(cwd);
      if (issueAfterSyncWait) return issueAfterSyncWait;
      const spaceRefusal = await reserveSpace();
      if (spaceRefusal) return spaceRefusal;
      worktreeLock = acquireWorktreeLock({ cwd, branch: topic || null, head: tip });
      attemptRebased = undefined;
      record.note({
        stage: "before-wait",
        releaseConfirmed: null,
        failedStep: null,
        failedGroupHash: null,
        failedSteps: null,
      });
      report("landing: upstream sync lease cleared; resuming landing");
    }
  } finally {
    worktreeLock?.release();
    await privateCheckouts.close();
  }
}

const FINAL_COMMIT_ENV = "T3_LANDING_FINAL_COMMIT";
const FINAL_BASE_ENV = "T3_LANDING_FINAL_BASE";
const FINAL_REBASED_ENV = "T3_LANDING_REBASED";
const INSTALL_COMMAND = "vp i --frozen-lockfile --prefer-offline";
const LOCKFILE = "pnpm-lock.yaml";
const REFRESH_INSTALL_TIMEOUT_MS = 20 * 60_000;
// Inside node_modules: a reset keeps it with the install it describes, and a rebuild removes both.
const INSTALL_STAMP = "node_modules/.t3-landing-install";
const INSTALL_INPUT_NAMES = new Set([
  "package.json",
  LOCKFILE,
  "pnpm-workspace.yaml",
  ".npmrc",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  ".node-version",
]);

// What an install reads from the commit: every manifest, the lockfile, workspace and settings, patches and tarballs,
// and every file of a `file:` directory dependency, which pnpm copies into node_modules instead of linking.
const isInstallInput = (file, directoryDependencies) =>
  INSTALL_INPUT_NAMES.has(path.posix.basename(file)) ||
  file.startsWith("patches/") ||
  file.endsWith(".tgz") ||
  directoryDependencies.some((folder) => file.startsWith(`${folder}/`));

function directoryDependenciesOf(directory) {
  let lockfile;
  try {
    lockfile = fs.readFileSync(path.join(directory, LOCKFILE), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return [...lockfile.matchAll(/resolution: \{directory: ([^,}]+), type: directory\}/g)].map(
    ([, folder]) =>
      folder
        .trim()
        .replace(/^['"]|['"]$/g, "")
        .replace(/\/+$/, ""),
  );
}

/**
 * The hash of everything an install of the checkout's HEAD reads: its install inputs' blobs, the command and the
 * runtime. An equal stamp in a kept checkout means its node_modules is already that install.
 */
async function installStampOf(directory, installCommand, { trackChild, signal } = {}) {
  const listed = await gitAsync(directory, ["ls-tree", "-r", "-z", "HEAD"], {
    trackChild,
    signal,
    trimOutput: false,
  });
  const directoryDependencies = directoryDependenciesOf(directory);
  const inputs = listed.stdout
    .split("\0")
    .filter((entry) => isInstallInput(entry.slice(entry.indexOf("\t") + 1), directoryDependencies));
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
  const runtime = [process.version, process.platform, process.arch];
  return createHash("sha256")
    .update([installCommand, ...runtime, ...inputs].join("\0"))
    .digest("hex");
}

function readInstallStamp(directory) {
  try {
    return fs.readFileSync(path.join(directory, INSTALL_STAMP), "utf8");
  } catch {
    // ENOENT or unreadable: no install to trust.
    return null;
  }
}

function lockfileBlob(cwd) {
  const { ok, stdout } = git(cwd, ["rev-parse", `HEAD:${LOCKFILE}`], { allowFailure: true });
  return ok ? stdout : null;
}

function installedVitePlus(cwd) {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(cwd, "node_modules/vite-plus/package.json"), "utf8"),
    ).version;
  } catch {
    return null;
  }
}

function lockedVitePlus(cwd) {
  const locked = git(cwd, ["show", `HEAD:${LOCKFILE}`], { allowFailure: true }).stdout;
  // Under `packages:`, not `overrides:`, whose keys are ranges.
  const at = locked.search(/^packages:$/m);
  const packages = at < 0 ? "" : locked.slice(at);
  return /^ {2}'?vite-plus@([^:(']+)/m.exec(packages)?.[1] ?? null;
}

/**
 * A landing that stops after rebasing leaves the worktree on main's lockfile with the old dependencies installed, so
 * its own `vp fmt` and hooks no longer match the gate, which installs fresh. Brings them up to the rebased lockfile.
 * A worktree with nothing installed has nothing stale, as a remote landing's throwaway one.
 */
async function refreshRebasedDependencies(
  cwd,
  lockBefore,
  { installCommand = INSTALL_COMMAND, timeoutMs = REFRESH_INSTALL_TIMEOUT_MS, report },
) {
  const lockAfter = lockfileBlob(cwd);
  if (!lockAfter || lockAfter === lockBefore || !fs.existsSync(path.join(cwd, "node_modules"))) {
    return { refreshed: false };
  }
  const before = installedVitePlus(cwd);
  report(
    `landing: the rebase changed ${LOCKFILE}; installing it here so local format and hooks match the gate`,
  );
  const timeout = new AbortController();
  const cancelTimer = runAfter(timeoutMs, () => timeout.abort());
  let install;
  try {
    // stderr, so the CLI's last stdout line stays its JSON result.
    install = await runTreeCommand(installCommand, {
      cwd,
      stdio: ["ignore", 2, 2],
      signal: timeout.signal,
      onSpawn: () => {},
    });
  } finally {
    cancelTimer();
  }
  const after = installedVitePlus(cwd);
  const versions = `vite-plus here ${after ?? "missing"}${before === after ? "" : ` (was ${before ?? "missing"})`}, gate ${lockedVitePlus(cwd) ?? "unknown"}`;
  if (!install.ok) {
    const how = install.stopped ? `timed out after ${timeoutMs / 60_000} minutes` : "failed";
    report(
      `landing: \`${installCommand}\` ${how} here (${versions}); run it before formatting or committing`,
    );
    return { refreshed: false, failed: true };
  }
  report(`landing: dependencies match the rebased ${LOCKFILE} (${versions})`);
  return { refreshed: true };
}

function cpuPressure() {
  try {
    return parseCpuPressure(fs.readFileSync("/proc/pressure/cpu", "utf8"));
  } catch {
    return null;
  }
}

// A command already has a scope. Moving its children out would lose its hard memory cap and restart-safe stop.
function checkScope(
  kind,
  {
    read = (file) => fs.readFileSync(file, "utf8"),
    run = (command, args) =>
      spawnSync(command, args, { stdio: "ignore", timeout: 2000 }).status === 0,
  } = {},
) {
  const set = (unit, weight) =>
    run("/usr/bin/systemctl", ["--user", "--runtime", "set-property", unit, `CPUWeight=${weight}`]);
  try {
    const group = read("/proc/self/cgroup").trim().split("0::").at(-1);
    const unit = path.basename(group);
    if (/^t3code-command-[a-zA-Z0-9-]+[.]scope$/.test(unit)) {
      const current = read(path.join("/sys/fs/cgroup", group, "cpu.weight")).trim();
      if (!/^[0-9]+$/.test(current) || !set(unit, CHECK_CPU_WEIGHTS[kind])) return null;
      return {
        promote: () => set(unit, CHECK_CPU_WEIGHTS.turn),
        restore: () => {
          if (!set(unit, current))
            process.stderr.write("landing: could not restore the command CPU weight.\n");
        },
      };
    }
    if (group.includes("/app-t3code.slice/")) return null;
    const prefix = checkScopePrefix(kind, "linux", true);
    if (!run(prefix[0], [...prefix.slice(1), "/usr/bin/true"])) return null;
    // Each install or check owns a new transient unit, including a retry after promotion.
    let activeUnit;
    let activeKind = kind;
    return {
      prefix: () => {
        activeUnit = `t3-landing-${randomUUID()}.scope`;
        return [...checkScopePrefix(activeKind, "linux", true), `--unit=${activeUnit}`];
      },
      promote: () => {
        activeKind = "turn";
        return !activeUnit || set(activeUnit, CHECK_CPU_WEIGHTS.turn);
      },
    };
  } catch (error) {
    warnLanding("configure CPU priority", error);
    return null;
  }
}

async function runTreeCommand(
  command,
  { cwd, stdio, env, signal, onSpawn, trackChild, isStopping, commandPrefix = [] },
) {
  if (signal?.aborted || isStopping?.()) return { ok: false, stopped: true };
  const [launcher, ...launcherArgs] = commandPrefix;
  const { child, stop, done, group } = spawnTree(
    launcher ?? command,
    launcher ? [...launcherArgs, "/bin/sh", "-c", command] : [],
    {
      cwd,
      shell: launcher === undefined,
      stdio,
      env,
    },
  );
  const untrack = trackChild ? trackChild({ stop, done, group }) : () => {};
  onSpawn(child);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  try {
    const { code, stopped } = await done;
    return { ok: !stopped && code === 0, stopped };
  } finally {
    signal?.removeEventListener("abort", stop);
    untrack();
  }
}

/**
 * Shallow copy of `source` without the settings a landing gives its own check, under any case variant, so outer
 * values never leak or collide on case-insensitive Windows envs.
 */
function withoutManagedCheckEnv(source = process.env) {
  return withoutEnvKeys(source, [
    CHECK_METRICS_FILE_ENV,
    CHECK_FAIL_FAST_ENV,
    CHECK_PROMOTION_FILE_ENV,
    TEST_STEP_MAX_ENV,
    TURN_ENV,
    ACTIVE_TOKEN_ENV,
    // With them the check runs one Windows job's part, whose pass the landing would count for the whole change.
    "T3_WINDOWS_CHECK_PART",
    "T3_WINDOWS_CHECK_TESTS",
    // A check or finalize command that lands a fixture must not write this landing's cleanup record.
    REMOTE_WORKER_ENV,
    REMOTE_RUN_DIR_ENV,
    REMOTE_REVIEW_ENV,
  ]);
}

/**
 * Installs and runs `vp run check:changed` against `base` in `directory`, under the turn when `turn` is one. A failed
 * install in a reused checkout rebuilds it once. A reused checkout whose install stamp matches skips the install, and a
 * check that then fails installs in full and checks again. A lost turn stops every process they started.
 */
async function runCheck(directory, turn, base, budgetSeconds, signal, options = {}) {
  const {
    env: sourceEnv = process.env,
    policy = readMachineCheckPolicy(),
    checkClass = turn ? "turn" : "preWait",
    recordCheckLoad,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
    platform = process.platform,
    scopeFor = checkScope,
  } = options;
  const server = platform === "linux" && policy.linuxServer && policy.settings;
  const nicePrefix = checkNicePrefix(policy.settings, platform);
  const arm = !server
    ? "ineligible"
    : cpuWeightsActive(sourceEnv[CPU_WEIGHTS_ENV], Date.now())
      ? "on"
      : "off";
  const scope = arm === "on" && recordCheckLoad ? scopeFor(checkClass) : null;
  const pressure = () => (platform === "linux" ? cpuPressure() : null);
  let kind = checkClass;
  let scoped = scope !== null;
  let psiStart = pressure();
  const report = (psiEnd) => {
    try {
      recordCheckLoad?.(kind, { arm, scoped, psiStart, psiEnd });
    } catch (error) {
      warnLanding("record check load", error);
    }
  };
  // The file holds no turn: it raises this check's priority and authorizes no push. A retry finds it too.
  const promotionDir = options.onPromotion
    ? fs.mkdtempSync(path.join(os.tmpdir(), "t3-check-promotion-"))
    : null;
  const promotionFile = promotionDir === null ? undefined : path.join(promotionDir, "turn");
  try {
    options.onPromotion?.(() => {
      try {
        fs.writeFileSync(promotionFile, "");
      } catch (error) {
        warnLanding("give the running check the turn's slot priority", error);
      }
      const atTurn = pressure();
      report(atTurn);
      kind = "turn";
      psiStart = atTurn;
      scoped = scope?.promote?.() === true;
    });
    return await executeCheck(directory, turn, base, budgetSeconds, signal, {
      ...options,
      commandPrefix: () => [...(scope?.prefix?.() ?? []), ...nicePrefix],
      env: sourceEnv,
      promotionFile,
    });
  } finally {
    scope?.restore?.();
    report(pressure());
    if (promotionDir !== null) {
      try {
        fs.rmSync(promotionDir, { recursive: true, force: true });
      } catch (error) {
        warnLanding(`remove ${promotionDir}`, error);
      }
    }
  }
}

async function executeCheck(
  directory,
  turn,
  base,
  budgetSeconds,
  signal,
  {
    command,
    // A kept checkout's node_modules needs only what the commit changed, and the store's hardlinks make a new one
    // cheap. A package the store lacks, as after a rebase across a lockfile change, is fetched.
    installCommand = INSTALL_COMMAND,
    checkCommand = `vp run check:changed ${base}`,
    stdio = "inherit",
    onSpawn = () => {},
    // What check:changed's metrics file reports goes to the landing record: the time it waited for a test slot,
    // the steps that failed or timed out, and its check mode.
    recordSlotWait,
    recordFailedSteps,
    // Why a failed run failed, as `checkFailureOf` (landing-record.cjs) reports it.
    recordCheckFailure,
    // The test groups check:changed replayed from its cache and ran, when its metrics file counts them.
    recordTestCache,
    // "ran" or "skipped", once per install this run needed.
    recordInstall,
    recordCheckMode,
    reused = false,
    rebuild,
    trackChild,
    isStopping,
    env: sourceEnv,
    commandPrefix,
    promotionFile,
  },
) {
  const testStepMaxSeconds = resolveTestStepMaxSeconds(budgetSeconds, sourceEnv);
  const env = {
    ...withoutManagedCheckEnv(sourceEnv),
    // Unset before the wait: only the holder's checks take slots ahead of other runs.
    [TURN_ENV]: turn ?? undefined,
    // Every landing check fails fast at the first failed test group or slow step; slot priority stays with the turn.
    [CHECK_FAIL_FAST_ENV]: "1",
    ...(promotionFile === undefined ? {} : { [CHECK_PROMOTION_FILE_ENV]: promotionFile }),
    [TEST_STEP_MAX_ENV]: String(testStepMaxSeconds),
  };
  const runStep = (step, stepEnv = env) =>
    runTreeCommand(step, {
      cwd: directory,
      stdio,
      env: stepEnv,
      signal,
      onSpawn,
      trackChild,
      isStopping,
      commandPrefix: commandPrefix(),
    });
  const stoppedBy = (result) => result.stopped || signal?.aborted || isStopping?.();
  const reportFailure = (failedSteps, fallback) => {
    try {
      recordCheckFailure?.(checkFailureOf(failedSteps, fallback));
    } catch {
      // Best-effort: metrics callback errors must never mask the check result.
    }
  };
  // A provisional run's failure is not the check's result: a full install and another run follow it.
  const runMeasuredCheck = async (step, { provisional = false } = {}) => {
    const metricsDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-check-metrics-"));
    const metricsFile = path.join(metricsDir, "metrics.json");
    let result;
    try {
      result = await runStep(step, { ...env, [CHECK_METRICS_FILE_ENV]: metricsFile });
      return result;
    } finally {
      let slotWaitMs;
      let turnSlotWaitMs;
      let testCache;
      let failedSteps = [];
      let checkMode;
      try {
        const parsed = JSON.parse(fs.readFileSync(metricsFile, "utf8"));
        if (isWaitMs(parsed?.slotWaitMs)) slotWaitMs = parsed.slotWaitMs;
        if (isWaitMs(parsed?.turnSlotWaitMs)) turnSlotWaitMs = parsed.turnSlotWaitMs;
        failedSteps = parseFailedSteps(parsed?.failedSteps);
        testCache = parseTestCache(parsed?.testCache);
        if (typeof parsed?.checkMode === "string" && CHECK_MODES.has(parsed.checkMode)) {
          checkMode = parsed.checkMode;
        }
      } catch {
        // Best-effort: ENOENT, unreadable, or malformed JSON never changes check outcome.
      }
      try {
        fs.rmSync(metricsDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp directory cleanup (sweeps both metrics.json and any leftover *.tmp).
      }
      const final = !provisional || !result || result.ok || stoppedBy(result);
      try {
        if (slotWaitMs !== undefined) recordSlotWait?.(slotWaitMs, turnSlotWaitMs);
        if (final && failedSteps.length > 0) recordFailedSteps?.(failedSteps);
        if (testCache) recordTestCache?.(testCache);
        if (checkMode !== undefined) recordCheckMode?.(checkMode);
      } catch {
        // Best-effort: metrics callback errors must never mask the check result.
      }
      if (final && result && !result.ok) {
        reportFailure(failedSteps, stoppedBy(result) ? "stopped" : "other");
      }
    }
  };
  const measured =
    recordSlotWait !== undefined ||
    recordFailedSteps !== undefined ||
    recordCheckFailure !== undefined ||
    recordTestCache !== undefined ||
    recordCheckMode !== undefined;
  const runChecked = (step, options) =>
    measured ? runMeasuredCheck(step, options) : runStep(step);
  if (command !== undefined) return (await runChecked(command)).ok;
  const noteInstall = (outcome) => {
    try {
      recordInstall?.(outcome);
    } catch {
      // Best-effort: metrics callback errors must never mask the check result.
    }
  };
  let stamp = null;
  try {
    stamp = await installStampOf(directory, installCommand, { trackChild, signal });
  } catch (error) {
    if (signal?.aborted || isStopping?.()) {
      reportFailure([], "stopped");
      return false;
    }
    warnLanding("hash the install inputs, so this check installs in full", error);
  }
  if (reused && stamp !== null && readInstallStamp(directory) === stamp) {
    noteInstall("skipped");
    const skipped = await runChecked(checkCommand, { provisional: true });
    if (skipped.ok || stoppedBy(skipped)) return skipped.ok;
    process.stderr.write(
      `landing: the check failed after an unchanged install was skipped in ${directory}; installing in full and checking again.\n`,
    );
  }
  const installed = await install(stamp);
  if (!installed.ok || signal?.aborted || isStopping?.()) {
    reportFailure([], stoppedBy(installed) ? "stopped" : "install");
    return false;
  }
  return (await runChecked(checkCommand)).ok;

  async function install(expected) {
    const stampFile = path.join(directory, INSTALL_STAMP);
    // Removed first, so an install that stops or fails partway leaves nothing to trust.
    fs.rmSync(stampFile, { force: true });
    noteInstall("ran");
    let result = await runStep(installCommand);
    if (!result.ok && !result.stopped && !signal?.aborted && !isStopping?.() && reused && rebuild) {
      process.stderr.write(
        `landing: install failed in reused checkout ${directory}; rebuilding cleanly and retrying.\n`,
      );
      await rebuild(signal);
      if (signal?.aborted || isStopping?.()) return { ok: false, stopped: true };
      result = await runStep(installCommand);
    }
    if (result.ok && expected !== null) {
      try {
        fs.mkdirSync(path.dirname(stampFile), { recursive: true });
        fs.writeFileSync(stampFile, expected);
      } catch (error) {
        warnLanding(`stamp the install in ${directory}`, error);
      }
    }
    return result;
  }
}

const isWaitMs = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * check:changed's count of test groups it replayed from its cache (`hits`) and ran (`misses`), and the milliseconds
 * it spent publishing passed groups to that cache (`publishMs`), when it has them.
 */
function parseTestCache(value) {
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    count(value.hits) &&
    count(value.misses) &&
    count(value.publishMs)
    ? { hits: value.hits, misses: value.misses, publishMs: value.publishMs }
    : undefined;
}

/**
 * Runs a user-supplied finalization command (such as exact-SHA review and build) in the private checkout `directory`
 * once the final candidate commit and base are established under the turn. A lost turn stops its whole process tree.
 */
async function runFinalize(
  directory,
  { turn, commit, base, rebased, budgetSeconds, signal },
  {
    command,
    stdio = "inherit",
    onSpawn = () => {},
    trackChild,
    isStopping,
    env: sourceEnv = process.env,
  },
) {
  const testStepMaxSeconds = resolveTestStepMaxSeconds(budgetSeconds, sourceEnv);
  const env = {
    ...withoutManagedCheckEnv(sourceEnv),
    [TURN_ENV]: turn,
    [TEST_STEP_MAX_ENV]: String(testStepMaxSeconds),
    [FINAL_COMMIT_ENV]: commit,
    [FINAL_BASE_ENV]: base,
    [FINAL_REBASED_ENV]: rebased ? "1" : "0",
  };
  return (
    await runTreeCommand(command, {
      cwd: directory,
      stdio,
      env,
      signal,
      onSpawn,
      trackChild,
      isStopping,
    })
  ).ok;
}

class RemoteConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "RemoteConfigError";
    this.exitCode = 2;
  }
}

function hasControlChar(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateRemoteHost(host) {
  if (
    typeof host !== "string" ||
    host.length === 0 ||
    host.startsWith("-") ||
    !REMOTE_HOST_RE.test(host)
  ) {
    throw new RemoteConfigError(`landing turn: invalid remote host ${JSON.stringify(host)}`);
  }
  return host;
}

function parseRemoteHosts(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new RemoteConfigError("landing turn: remote host list must not be empty");
  }
  const hosts = [];
  const seen = new Set();
  for (const segment of raw.split(",")) {
    const host = validateRemoteHost(segment.trim());
    if (!seen.has(host)) {
      seen.add(host);
      hosts.push(host);
    }
  }
  return hosts;
}

function validateRemoteDir(dir) {
  if (dir === undefined || dir === null) return undefined;
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new RemoteConfigError("landing turn: remote directory must not be empty");
  }
  if (hasControlChar(dir)) {
    throw new RemoteConfigError("landing turn: remote directory contains control characters");
  }
  return dir;
}

function isSelfRemoteTarget(target, localHostname = os.hostname()) {
  if (typeof target !== "string") return false;
  const trimmed = target.trim();
  if (trimmed.length === 0) return false;
  const atIndex = trimmed.lastIndexOf("@");
  let host = atIndex >= 0 ? trimmed.slice(atIndex + 1) : trimmed;
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  host = host.toLowerCase().replace(/\.+$/, "");
  if (host.length === 0) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (typeof localHostname !== "string") return false;
  const normalizedLocal = localHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (normalizedLocal.length === 0) return false;
  if (host === normalizedLocal) return true;
  if (isIP(normalizedLocal) === 0) {
    const dotIndex = normalizedLocal.indexOf(".");
    if (dotIndex > 0 && host === normalizedLocal.slice(0, dotIndex)) {
      return true;
    }
  }
  return false;
}

function readGitConfigValue(cwd, key, { env } = {}) {
  const result = git(cwd, ["config", "--get", key], { allowFailure: true, env });
  if (!result.ok) return undefined;
  const trimmed = result.stdout.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveRemoteConfig({ cwd, env = process.env, remoteSpec, remoteDir, local = false }) {
  if (local) return null;
  const envRemote = typeof env[REMOTE_HOST_ENV] === "string" ? env[REMOTE_HOST_ENV].trim() : "";
  const effectiveRemoteSpec =
    remoteSpec ??
    (envRemote.length > 0 ? envRemote : readGitConfigValue(cwd, REMOTE_HOST_GIT_CONFIG, { env }));
  if (effectiveRemoteSpec === undefined) return null;
  const envDir = typeof env[REMOTE_DIR_ENV] === "string" ? env[REMOTE_DIR_ENV].trim() : "";
  const effectiveRemoteDir =
    remoteDir ??
    (envDir.length > 0 ? envDir : readGitConfigValue(cwd, REMOTE_DIR_GIT_CONFIG, { env }));
  return {
    hosts: parseRemoteHosts(effectiveRemoteSpec),
    remoteDir: validateRemoteDir(effectiveRemoteDir),
  };
}

/** Strict POSIX single-quoting helper: safe for every dynamic value passed in a remote shell snippet. */
function shellQuote(value) {
  const text = String(value);
  if (text.includes("\0")) {
    throw new RemoteConfigError("landing turn: shell argument contains NUL byte");
  }
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * The SSH client a landing starts. On Windows it is Windows' own: Git's, first on PATH in Git Bash, cuts a remote
 * command off after about 8,180 characters, and the launch command is longer.
 */
function sshProgram({
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass platform.
  platform = process.platform,
  env = process.env,
  exists = fs.existsSync,
} = {}) {
  if (platform !== "win32" || !env.SystemRoot) return "ssh";
  const own = path.win32.join(env.SystemRoot, "System32", "OpenSSH", "ssh.exe");
  return exists(own) ? own : "ssh";
}

function buildSshArgs(host, remoteCommand, { connectTimeoutSec = PROBE_CONNECT_TIMEOUT_SEC } = {}) {
  validateRemoteHost(host);
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    "--",
    host,
    remoteCommand,
  ];
}

function normalizeOriginUrl(url) {
  const trimmed = String(url ?? "").trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (/^file:\/\//i.test(trimmed)) {
      const local = trimmed.slice(7);
      if (!local) return "";
      try {
        return fs.realpathSync.native(local);
      } catch {
        return path.resolve(local);
      }
    }
    if (/^(?:https?|ssh|git|git\+https?|git\+ssh):\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        parsed.username = "";
        parsed.password = "";
        const repo = parsed.pathname
          .replace(/^\/+/, "")
          .replace(/\/+$/, "")
          .replace(/\.git$/i, "")
          .replace(/\/+$/, "");
        if (!parsed.hostname || !repo) return "";
        return `${parsed.hostname}/${repo}`.toLowerCase();
      } catch {
        // Never propagate malformed URLs that may contain embedded credentials.
        return "";
      }
    }
    // Fail closed on any unsupported URI scheme (e.g. ftp://, ftps://, custom+scheme://).
    return "";
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(.+)$/.exec(trimmed);
  if (scp) {
    const repo = scp[2]
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");
    if (!repo) return "";
    return `${scp[1]}/${repo}`.toLowerCase();
  }
  // Already-normalized remote origin (e.g. "github.com/org/repo") stays idempotent instead of resolving as a relative path.
  if (
    !path.isAbsolute(trimmed) &&
    !trimmed.startsWith(".") &&
    !trimmed.startsWith("~") &&
    !fs.existsSync(trimmed) &&
    /^[^@:/\s]+\/[^:\s]+$/.test(trimmed)
  ) {
    return trimmed
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();
  }
  try {
    return fs.realpathSync.native(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

// Inline Node probe executed on candidate SSH hosts (no single quotes or double backslashes so quoting stays portable across POSIX/csh/fish shells).
const REMOTE_PROBE_SCRIPT = [
  'const fs = require("node:fs");',
  'const os = require("node:os");',
  'const path = require("node:path");',
  'const { execFileSync } = require("node:child_process");',
  'const [rawDir = "", expectedOrigin = ""] = process.argv.slice(1);',
  "const home = os.homedir();",
  'const expand = (p) => (p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p);',
  "const norm = (u) => {",
  '  const t = String(u || "").trim();',
  '  if (!t) return "";',
  "  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\\/\\//.test(t)) {",
  "    if (/^file:\\/\\//i.test(t)) {",
  "      const local = t.slice(7);",
  '      if (!local) return "";',
  "      try { return fs.realpathSync.native(local); } catch { return path.resolve(local); }",
  "    }",
  "    if (/^(?:https?|ssh|git|git\\+https?|git\\+ssh):\\/\\//i.test(t)) {",
  "      try {",
  "        const parsed = new URL(t);",
  '        parsed.username = "";',
  '        parsed.password = "";',
  '        const repo = parsed.pathname.replace(/^\\/+/, "").replace(/\\/+$/, "").replace(/\\.git$/i, "").replace(/\\/+$/, "");',
  '        if (!parsed.hostname || !repo) return "";',
  '        return (parsed.hostname + "/" + repo).toLowerCase();',
  '      } catch { return ""; }',
  "    }",
  '    return "";',
  "  }",
  "  const scp = /^(?:[^@/\\s]+@)?([^:/\\s]{2,}):(.+)$/.exec(t);",
  "  if (scp) {",
  '    const repo = scp[2].replace(/^\\/+/, "").replace(/\\/+$/, "").replace(/\\.git$/i, "").replace(/\\/+$/, "");',
  '    if (!repo) return "";',
  '    return (scp[1] + "/" + repo).toLowerCase();',
  "  }",
  "  try { return fs.realpathSync.native(t); } catch { return path.resolve(t); }",
  "};",
  "const candidates = rawDir",
  "  ? [path.resolve(expand(rawDir))]",
  "  : [",
  '      path.join(home, "CodeShip"),',
  '      path.join(home, "code", "CodeShip"),',
  '      path.join(home, "dev", "CodeShip"),',
  '      path.join(home, "repos", "CodeShip"),',
  '      path.join(home, "src", "CodeShip"),',
  '      path.join(home, "projects", "CodeShip"),',
  '      path.join(home, "Projects", "CodeShip"),',
  "    ];",
  "let found = null;",
  'let reason = "remote checkout not found";',
  "for (const dir of candidates) {",
  '  if (!fs.existsSync(path.join(dir, ".github", "scripts", "landing-turn.cjs"))) continue;',
  "  try {",
  '    execFileSync("git", ["-C", dir, "rev-parse", "--git-dir"], { stdio: "pipe" });',
  "  } catch {",
  '    reason = "not a git repository";',
  "    continue;",
  "  }",
  '  let remoteOrigin = "";',
  "  try {",
  '    remoteOrigin = execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();',
  "  } catch {",
  '    reason = "missing origin remote";',
  "    continue;",
  "  }",
  "  if (expectedOrigin && norm(remoteOrigin) !== expectedOrigin) {",
  '    reason = "origin remote mismatch";',
  "    continue;",
  "  }",
  // A case-insensitive volume finds ~/Projects as ~/projects; report the folder as it is on disk.
  "  try { found = fs.realpathSync.native(dir); } catch { found = dir; }",
  "  break;",
  "}",
  "if (!found) {",
  "  console.log(JSON.stringify({ ok: false, reason }));",
  "  process.exit(0);",
  "}",
  'const cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : (os.cpus().length || null);',
  'const load = process.platform === "win32" ? null : os.loadavg()[0];',
  'const load1 = typeof load === "number" && Number.isFinite(load) ? load : null;',
  "console.log(JSON.stringify({ ok: true, dir: found, load1, cpus }));",
].join(" ");

// SSH runs a non-login shell, so node from Vite+, Homebrew or a user-local install is added by hand.
const REMOTE_PATH_SETUP = [
  'if [ -f "$HOME/.config/vite-plus/env" ]; then . "$HOME/.config/vite-plus/env"; fi',
  'PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"',
  "export PATH",
];

const REMOTE_PROBE_SHELL = [...REMOTE_PATH_SETUP, 'exec node -e "$1" -- "$2" "$3"'].join("; ");

function buildRemoteProbeCommand(remoteDir, expectedOriginUrl = "") {
  const rawOrigin = String(expectedOriginUrl ?? "").trim();
  const normalizedOrigin = normalizeOriginUrl(rawOrigin);
  if (rawOrigin.length > 0 && normalizedOrigin === "") {
    throw new Error("landing turn: invalid expected origin URL");
  }
  return `exec sh -c ${shellQuote(REMOTE_PROBE_SHELL)} sh ${shellQuote(REMOTE_PROBE_SCRIPT)} ${shellQuote(remoteDir ?? "")} ${shellQuote(normalizedOrigin)}`;
}

function validateStagingRef(stagingRef) {
  if (
    typeof stagingRef !== "string" ||
    !stagingRef.startsWith(STAGING_REF_PREFIX) ||
    stagingRef.length <= STAGING_REF_PREFIX.length ||
    /\s/.test(stagingRef) ||
    hasControlChar(stagingRef)
  ) {
    throw new Error(`landing turn: invalid staging ref ${JSON.stringify(stagingRef)}`);
  }
  return stagingRef;
}

// A remote landing outlives its SSH session (AB#8993). The launcher starts it under nohup with its output in a run
// folder on the host, and the lander follows that output over as many sessions as the connection needs: a dropped
// connection used to kill the landing, hours into its checks or its wait for the turn.
const REMOTE_CONTROL_TIMEOUT_MS = 60 * 1000;
// Sessions in a row that end without new output before the lander gives the run up: about a quarter of an hour.
const REMOTE_ATTACH_MAX_FAILURES = 20;
const REMOTE_ATTACH_BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000, 60_000];
const REMOTE_ATTACH_POLL_MS = 500;

const REMOTE_ENV_SETUP = [
  ...REMOTE_PATH_SETUP,
  'TMP_BASE="${TMPDIR:-/tmp}"',
  'TMP_BASE="${TMP_BASE%/}"',
];

// A host may have an older checkout, and the worker may rebase its own scripts while running.
// Send the caller's cleanup logic once per command, compressed to stay below the Windows argv limit.
function remoteCleanupPayload() {
  const source = REMOTE_CLEANUP_SOURCE;
  return zlib
    .deflateRawSync(
      JSON.stringify({
        source,
        dependencies: {
          "./git-history.cjs": { REAL_HISTORY_ENV },
          "./git-limits.cjs": { GIT_OUTPUT_MAX_BYTES },
          "./worktree-lock.cjs": { TURN_MAX_MS, WORKTREE_LOCK_FILE },
        },
      }),
    )
    .toString("base64");
}

const REMOTE_CLEANUP_LOADER = [
  'const data = require("node:zlib").inflateRawSync(Buffer.from(process.argv[1], "base64"));',
  "const { source, dependencies } = JSON.parse(data);",
  'const load = require("node:vm").compileFunction(source, ["require", "module"]);',
  "const cleanup = {};",
  "load(id => dependencies[id] ?? require(id), cleanup);",
  "process.exitCode = cleanup.exports.cli(process.argv.slice(2));",
].join(" ");

// Runs detached in the run folder: `exit` is written last, after the temporary worktree is gone.
const REMOTE_RUN_SHELL = [
  "RUN_DIR=$1",
  "REMOTE_DIR=$2",
  "STAGING_REF=$3",
  "TIP=$4",
  "TMP_BRANCH=$5",
  "TMP_REF=$6",
  "CLEANUP_LOADER=$7",
  "CLEANUP_PAYLOAD=$8",
  "REVIEW=$9",
  "STAGED=${10}",
  "FINALIZE_CMD=${11-}",
  'TMP_WT="$RUN_DIR/$TMP_BRANCH"',
  'CHILD_PID=""',
  "RC=1",
  "CLEANED=0",
  'cleanup() { [ "$CLEANED" -eq 1 ] && return; CLEANED=1; if [ -n "$CHILD_PID" ]; then kill -TERM "$CHILD_PID" >/dev/null 2>&1 || true; wait "$CHILD_PID" >/dev/null 2>&1 || true; fi; cd / >/dev/null 2>&1 || true; node -e "$CLEANUP_LOADER" -- "$CLEANUP_PAYLOAD" one "$REMOTE_DIR" "$RUN_DIR" "$TMP_BRANCH" "$TMP_REF" "$TIP" || true; }',
  // A second stop signal during cleanup must not skip writing `exit`.
  'finish() { trap "" INT TERM; cleanup; printf "%s\\n" "$RC" > "$RUN_DIR/exit.tmp" && mv -f "$RUN_DIR/exit.tmp" "$RUN_DIR/exit"; }',
  "trap finish EXIT",
  'trap "RC=130; exit 130" INT',
  'trap "RC=143; exit 143" TERM',
  // The launcher writes this too, but its session can drop before it does.
  '{ printf "%s\\n" "$$" > "$RUN_DIR/pid.run.tmp" && mv -f "$RUN_DIR/pid.run.tmp" "$RUN_DIR/pid"; } 2>/dev/null || true',
  'node -e "$CLEANUP_LOADER" -- "$CLEANUP_PAYLOAD" init "$REMOTE_DIR" "$RUN_DIR" "$TMP_BRANCH" "$TMP_REF" "$TIP" || true',
  'git -C "$REMOTE_DIR" fetch --quiet --no-tags --no-write-fetch-head origin "+$STAGING_REF:$TMP_REF" || exit 1',
  'FETCHED=$(git -C "$REMOTE_DIR" rev-parse --verify "${TMP_REF}^{commit}") || exit 1',
  'if [ "$STAGED" != "$TIP" ] && [ "$FETCHED" = "$STAGED" ]; then FETCHED=$(git -C "$REMOTE_DIR" rev-parse --verify "${TMP_REF}^1") || exit 1; git -C "$REMOTE_DIR" update-ref "$TMP_REF" "$FETCHED" "$STAGED" || exit 1; fi',
  'if [ "$FETCHED" != "$TIP" ]; then printf "%s\\n" "landing turn: remote fetched commit $FETCHED does not match expected $TIP" >&2; exit 1; fi',
  'git -C "$REMOTE_DIR" worktree add --quiet -b "$TMP_BRANCH" "$TMP_WT" "$TIP" || exit 1',
  'if [ -n "$FINALIZE_CMD" ]; then set -- land --local --finalize "$FINALIZE_CMD"; else set -- land --local; fi',
  `( unset T3_LANDING_REMOTE_HOST T3_LANDING_REMOTE_DIR; cd "$TMP_WT" || exit 1; export ${REMOTE_WORKER_ENV}=1 ${REMOTE_RUN_DIR_ENV}="$RUN_DIR" ${REMOTE_REVIEW_ENV}="$REVIEW"; exec node .github/scripts/landing-turn.cjs "$@" ) & CHILD_PID=$!`,
  "RC=0",
  'wait "$CHILD_PID" || RC=$?',
  'CHILD_PID=""',
  'exit "$RC"',
].join("; ");

// Starting a run twice is harmless, so a launch whose session dropped is simply sent again.
// Leftover cleanup runs detached inside REMOTE_RUN_SHELL so launch never blocks or times out SSH.
const REMOTE_LAUNCH_SHELL = [
  ...REMOTE_ENV_SETUP,
  "RUNNER=$1",
  'RUN_DIR="$TMP_BASE/$2"',
  "shift 2",
  // Once the run is started the launch succeeds: the run writes its own pid if this one does not get written.
  'if mkdir -m 700 "$RUN_DIR" 2>/dev/null; then nohup sh -c "$RUNNER" t3-remote-land-run "$RUN_DIR" "$@" </dev/null >"$RUN_DIR/out.log" 2>"$RUN_DIR/err.log" & { printf "%s\\n" "$!" > "$RUN_DIR/pid.launch.tmp" && mv -f "$RUN_DIR/pid.launch.tmp" "$RUN_DIR/pid"; } 2>/dev/null || true; elif [ ! -d "$RUN_DIR" ]; then printf "%s\\n" "landing turn: could not create $RUN_DIR" >&2; exit 1; fi',
].join("; ");

// Streams the run's output from the given byte offsets as frames on stdout: `o <n>` or `e <n>` and n bytes of its
// stdout or stderr, then `x <code>` once it ended, or `x lost` when it died without writing its code. A session that
// drops mid-frame loses nothing: the lander counts only whole frames and asks again from there.
const REMOTE_ATTACH_SCRIPT = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "const [dir, outFrom, errFrom] = process.argv.slice(1);",
  "const file = (name) => path.join(dir, name);",
  'const readText = (name) => { try { return fs.readFileSync(file(name), "utf8").trim(); } catch { return null; } };',
  "const alive = () => {",
  '  const pid = Number(readText("pid"));',
  "  if (!Number.isInteger(pid) || pid <= 0) {",
  "    try { return Date.now() - fs.statSync(dir).mtimeMs < 60000; } catch { return false; }",
  "  }",
  '  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }',
  "};",
  'const send = (data) => process.stdout.write(data) ? null : new Promise((resolve) => process.stdout.once("drain", resolve));',
  "const pump = async (name, kind, from) => {",
  "  let fd;",
  '  try { fd = fs.openSync(file(name), "r"); } catch { return from; }',
  "  try {",
  "    const buffer = Buffer.alloc(65536);",
  "    for (;;) {",
  "      const read = fs.readSync(fd, buffer, 0, buffer.length, from);",
  "      if (read <= 0) return from;",
  "      from += read;",
  '      await send(Buffer.concat([Buffer.from(kind + " " + read + "\\n"), buffer.subarray(0, read)]));',
  "    }",
  "  } finally { fs.closeSync(fd); }",
  "};",
  "const main = async () => {",
  "  if (!fs.existsSync(dir)) {",
  '    process.stderr.write("landing turn: remote landing run folder " + dir + " is gone\\n");',
  "    process.exitCode = 254;",
  "    return;",
  "  }",
  // Ends a login banner the host's shell printed without a newline, so the first frame header starts its own line.
  '  await send("\\n");',
  "  let out = Number(outFrom) || 0;",
  "  let err = Number(errFrom) || 0;",
  "  for (;;) {",
  '    const exit = readText("exit");',
  "    const running = exit === null && alive();",
  '    out = await pump("out.log", "o", out);',
  '    err = await pump("err.log", "e", err);',
  "    if (exit !== null) {",
  '      await send("x " + (/^\\d+$/.test(exit) ? exit : "lost") + "\\n");',
  "      return;",
  "    }",
  "    if (!running) {",
  '      if (readText("exit") !== null) continue;',
  '      await send("x lost\\n");',
  "      return;",
  "    }",
  `    await new Promise((resolve) => setTimeout(resolve, ${REMOTE_ATTACH_POLL_MS}));`,
  "  }",
  "};",
  "main();",
].join(" ");

const REMOTE_ATTACH_SHELL = [
  ...REMOTE_ENV_SETUP,
  'RUN_DIR="$TMP_BASE/$1"',
  'exec node -e "$2" -- "$RUN_DIR" "$3" "$4"',
].join("; ");

// Stops a run whose lander was stopped, waits for it to clean up, and prints its exit code; exits 1 while it still runs.
// When the run folder does not exist yet, it creates one that says the run ended, so a launch on its way starts nothing.
const REMOTE_STOP_SHELL = [
  ...REMOTE_ENV_SETUP,
  'RUN_DIR="$TMP_BASE/$1"',
  "REMOTE_DIR=$2",
  "CLEANUP_LOADER=$3",
  "CLEANUP_PAYLOAD=$4",
  'if mkdir -m 700 "$RUN_DIR" 2>/dev/null; then printf "%s\\n" 143 > "$RUN_DIR/exit"; exit 0; fi',
  "SENT=0",
  "N=0",
  'PID=""',
  'while [ ! -f "$RUN_DIR/exit" ] && [ "$N" -lt 30 ]; do PID=$(cat "$RUN_DIR/pid" 2>/dev/null); if [ -n "$PID" ]; then if [ "$SENT" -eq 0 ]; then kill -TERM "$PID" >/dev/null 2>&1 || true; SENT=1; elif ! kill -0 "$PID" >/dev/null 2>&1; then break; fi; fi; sleep 1; N=$((N + 1)); done',
  'if [ -f "$RUN_DIR/exit" ]; then cat "$RUN_DIR/exit"; node -e "$CLEANUP_LOADER" -- "$CLEANUP_PAYLOAD" remove-dir "" "$RUN_DIR"; RC=$?; [ "$RC" -eq 2 ] && exit 0; exit "$RC"; elif [ -z "$PID" ] || ! kill -0 "$PID" >/dev/null 2>&1; then node -e "$CLEANUP_LOADER" -- "$CLEANUP_PAYLOAD" stop-dead "$REMOTE_DIR" "$RUN_DIR"; RC=$?; [ "$RC" -eq 2 ] && exit 0; exit "$RC"; else printf "%s\\n" "landing turn: remote landing $1 still runs after its stop" >&2; exit 1; fi',
].join("; ");

const REMOTE_CLEANUP_SHELL = [
  ...REMOTE_ENV_SETUP,
  'RUN_DIR="$TMP_BASE/$1"',
  'node -e "$2" -- "$3" remove-dir "" "$RUN_DIR"; RC=$?; [ "$RC" -eq 2 ] && exit 0; exit "$RC"',
].join("; ");

function remoteRunName(runId) {
  const safeId = String(runId).replace(/[^A-Za-z0-9-]/g, "");
  if (!safeId) throw new Error("landing turn: invalid remote landing run id");
  return `${REMOTE_RUN_PREFIX}${safeId}`;
}

function validateRemoteRunName(runName) {
  if (typeof runName !== "string" || !REMOTE_RUN_NAME_RE.test(runName)) {
    throw new Error(`landing turn: invalid remote landing run ${JSON.stringify(runName)}`);
  }
  return runName;
}

/** The command that starts the remote landing detached on the host; it returns once the run is started. */
function buildRemoteLandCommand({
  remoteDir,
  stagingRef,
  tip,
  runId,
  finalizeCommand,
  locator,
  staged = tip,
}) {
  validateRemoteDir(remoteDir);
  if (!remoteDir) {
    throw new RemoteConfigError("landing turn: remote directory must not be empty");
  }
  validateStagingRef(stagingRef);
  if (!OBJECT_ID.test(tip)) throw new Error(`landing turn: invalid commit "${tip}"`);
  const runName = remoteRunName(runId);
  const tmpBranch = runName.replace(/^t3-/, "");
  const tmpRef = `refs/tmp/${tmpBranch}`;
  const args = [
    REMOTE_RUN_SHELL,
    runName,
    remoteDir,
    stagingRef,
    tip,
    tmpBranch,
    tmpRef,
    REMOTE_CLEANUP_LOADER,
    remoteCleanupPayload(),
    locator ? Buffer.from(JSON.stringify(locator)).toString("base64url") : "",
    staged,
    ...(finalizeCommand ? [finalizeCommand] : []),
  ];
  return `exec sh -c ${shellQuote(REMOTE_LAUNCH_SHELL)} t3-remote-land-launch ${args.map(shellQuote).join(" ")}`;
}

function buildRemoteAttachCommand(runName, { out, err }) {
  validateRemoteRunName(runName);
  if (!Number.isSafeInteger(out) || out < 0 || !Number.isSafeInteger(err) || err < 0) {
    throw new Error("landing turn: invalid remote landing output offsets");
  }
  return `exec sh -c ${shellQuote(REMOTE_ATTACH_SHELL)} t3-remote-land-attach ${[runName, REMOTE_ATTACH_SCRIPT, String(out), String(err)].map(shellQuote).join(" ")}`;
}

function buildRemoteStopCommand(runName, remoteDir = "") {
  validateRemoteRunName(runName);
  const validatedDir = remoteDir ? validateRemoteDir(remoteDir) : "";
  return `exec sh -c ${shellQuote(REMOTE_STOP_SHELL)} t3-remote-land-stop ${[runName, validatedDir, REMOTE_CLEANUP_LOADER, remoteCleanupPayload()].map(shellQuote).join(" ")}`;
}

function buildRemoteCleanupCommand(runName) {
  validateRemoteRunName(runName);
  return `exec sh -c ${shellQuote(REMOTE_CLEANUP_SHELL)} t3-remote-land-cleanup ${[runName, REMOTE_CLEANUP_LOADER, remoteCleanupPayload()].map(shellQuote).join(" ")}`;
}

const REMOTE_TERMINAL_STATUSES = new Set([
  "landed",
  "review-failed",
  "check-failed",
  "conflict",
  "finalize-failed",
  "lost-turn",
  "head-moved",
  "base-moved",
  "uncommitted",
  "marked-files",
  "rebase-in-progress",
  "windows-check-failed",
  "low-disk",
  "check-backoff",
  "sync-lease",
  "format-failed",
  "release-notes-failed",
  "orphaned",
]);

function isValidRemoteLandingResult(parsed) {
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof parsed.status !== "string" ||
    !REMOTE_TERMINAL_STATUSES.has(parsed.status)
  ) {
    return false;
  }
  if (parsed.releaseConfirmed !== undefined && typeof parsed.releaseConfirmed !== "boolean") {
    return false;
  }
  if (
    (parsed.status === "landed" || parsed.status === "review-failed") &&
    !OBJECT_ID.test(parsed.commit ?? "")
  ) {
    return false;
  }
  if (parsed.reviewedCommit != null && !OBJECT_ID.test(parsed.reviewedCommit)) return false;
  return true;
}

function parseLandingResultLine(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (isValidRemoteLandingResult(parsed)) return parsed;
  } catch {
    // Not a landing JSON result line.
  }
  return null;
}

function parseLastLandingResult(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim().length === 0) continue;
    return parseLandingResultLine(lines[index]);
  }
  return null;
}

function parseProbeOutput(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index].trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && typeof parsed.ok === "boolean") {
        return parsed;
      }
    } catch {
      // Ignore non-JSON lines (such as remote login banners).
    }
  }
  return null;
}

/**
 * Runs one SSH command. With `onStdout`, stdout chunks go to it as they arrive and SSH's own stderr reaches ours;
 * otherwise both are collected, up to PROBE_OUTPUT_MAX_BYTES.
 */
async function runSshCommand({
  host,
  remoteCommand,
  timeoutMs,
  connectTimeoutSec = PROBE_CONNECT_TIMEOUT_SEC,
  after = runAfter,
  onStdout,
  trackChild,
}) {
  const sshArgs = buildSshArgs(host, remoteCommand, { connectTimeoutSec });
  const { child, stop, done, group } = spawnTree(sshProgram(), sshArgs, {
    stdio: ["ignore", "pipe", onStdout ? "inherit" : "pipe"],
    windowsHide: true,
  });
  const untrack = trackChild ? trackChild({ stop, done, group }) : () => {};
  const cancel = timeoutMs === undefined ? () => {} : after(timeoutMs, stop);
  const stdoutChunks = [];
  const stderrChunks = [];
  let capturedBytes = 0;
  if (onStdout) {
    child.stdout.on("data", onStdout);
  } else {
    const collect = (chunks) => (chunk) => {
      if (capturedBytes >= PROBE_OUTPUT_MAX_BYTES) return;
      const room = PROBE_OUTPUT_MAX_BYTES - capturedBytes;
      const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
      chunks.push(slice);
      capturedBytes += slice.length;
    };
    child.stdout.on("data", collect(stdoutChunks));
    child.stderr.on("data", collect(stderrChunks));
  }
  try {
    const { code, signal, stopped } = await done;
    return {
      code,
      signal,
      stopped,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    };
  } finally {
    cancel();
    untrack();
  }
}

/**
 * Reads the frames attach sessions send (REMOTE_ATTACH_SCRIPT) across every session of one run. The run's stderr
 * reaches ours as it arrives; its stdout does too, except for the last line when that is the landing's JSON result.
 */
function createRemoteRunReader(write = (text) => process.stderr.write(text)) {
  let pending = Buffer.alloc(0);
  const offsets = { out: 0, err: 0 };
  const outDecoder = new StringDecoder("utf8");
  const errDecoder = new StringDecoder("utf8");
  let outRest = "";
  let pendingResultLine = null;
  let lastResult = null;
  // Undefined until the run ended: its exit code, or null when it died without one.
  let exitCode;

  const outLine = (line) => {
    const parsed = parseLandingResultLine(line);
    if (parsed) {
      if (pendingResultLine !== null) write(`${pendingResultLine}\n`);
      pendingResultLine = line;
      lastResult = parsed;
      return;
    }
    if (line.trim().length > 0 && pendingResultLine !== null) {
      write(`${pendingResultLine}\n`);
      pendingResultLine = null;
      lastResult = null;
    }
    write(`${line}\n`);
  };
  const outText = (text) => {
    outRest += text;
    let newlineIndex = outRest.indexOf("\n");
    while (newlineIndex >= 0) {
      outLine(outRest.slice(0, newlineIndex).replace(/\r$/, ""));
      outRest = outRest.slice(newlineIndex + 1);
      newlineIndex = outRest.indexOf("\n");
    }
  };

  return {
    take(chunk) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (bytes.length === 0) return;
      pending = pending.length === 0 ? bytes : Buffer.concat([pending, bytes]);
      for (;;) {
        const newlineIndex = pending.indexOf(10);
        if (newlineIndex < 0) return;
        const header = pending.subarray(0, newlineIndex).toString("utf8").replace(/\r$/, "");
        const data = /^([oe]) (\d+)$/.exec(header);
        if (data) {
          const end = newlineIndex + 1 + Number(data[2]);
          if (pending.length < end) return;
          const payload = pending.subarray(newlineIndex + 1, end);
          pending = pending.subarray(end);
          if (data[1] === "o") {
            offsets.out += payload.length;
            outText(outDecoder.write(payload));
          } else {
            offsets.err += payload.length;
            write(errDecoder.write(payload));
          }
          continue;
        }
        pending = pending.subarray(newlineIndex + 1);
        const ended = /^x (\d+|lost)$/.exec(header);
        if (ended) {
          exitCode = ended[1] === "lost" ? null : Number(ended[1]);
        } else if (header.trim().length > 0) {
          // A login banner the host's shell printed before the attach script started.
          write(`${header}\n`);
        }
      }
    },
    // A frame cut off by a dropped session is asked for again from the offsets of the whole ones.
    endSession() {
      pending = Buffer.alloc(0);
    },
    offsets: () => ({ ...offsets }),
    ended: () => exitCode !== undefined,
    exitCode: () => exitCode,
    finish() {
      outText(outDecoder.end());
      if (outRest.length > 0) {
        outLine(outRest.replace(/\r$/, ""));
        outRest = "";
      }
      const errTail = errDecoder.end();
      if (errTail.length > 0) write(errTail);
      return lastResult;
    },
  };
}

function pauseTracked(ms, { after, trackChild }) {
  let resume;
  const done = new Promise((resolve) => {
    resume = resolve;
  });
  const cancel = after(ms, () => resume({}));
  const untrack = trackChild({
    stop: () => {
      cancel();
      resume({});
    },
    done,
  });
  return done.finally(untrack);
}

/**
 * Starts the remote landing detached on `host` and follows its output until it ends, reattaching after each dropped
 * session; with no `launchCommand` it follows a run started earlier. Returns its exit code and JSON result, or
 * `lost: true` when the lander could not reach the run again or the run ended without an exit code, `over: true`
 * then too: its outcome is unknown.
 */
async function followRemoteLanding({
  host,
  runName,
  launchCommand,
  execSsh,
  after,
  trackChild,
  waitIfStopping,
  reader = createRemoteRunReader(),
}) {
  let failures = 0;
  const retry = async (reason) => {
    failures += 1;
    if (failures >= REMOTE_ATTACH_MAX_FAILURES) return false;
    process.stderr.write(
      `landing turn: SSH session to ${host} ended (${reason}); the remote landing keeps running there, reconnecting.\n`,
    );
    const backoff =
      REMOTE_ATTACH_BACKOFF_MS[Math.min(failures, REMOTE_ATTACH_BACKOFF_MS.length) - 1];
    await pauseTracked(backoff, { after, trackChild });
    await waitIfStopping();
    return true;
  };

  for (;;) {
    if (!launchCommand) break;
    const launched = await execSsh({
      host,
      remoteCommand: launchCommand,
      timeoutMs: REMOTE_CONTROL_TIMEOUT_MS,
      after,
      trackChild,
    });
    await waitIfStopping();
    if (launched.code === 0) break;
    if (launched.code !== 255 && launched.code !== null) {
      if (launched.stderr) process.stderr.write(launched.stderr);
      return { code: launched.code, result: null, lost: false };
    }
    if (!(await retry(`exit ${launched.code ?? launched.signal ?? "unknown"}`))) {
      return { code: launched.code, result: null, lost: true };
    }
  }

  failures = 0;
  for (;;) {
    const before = reader.offsets();
    const session = await execSsh({
      host,
      remoteCommand: buildRemoteAttachCommand(runName, before),
      after,
      onStdout: (chunk) => reader.take(chunk),
      trackChild,
    });
    await waitIfStopping();
    reader.take(session.stdout ?? "");
    reader.endSession();
    if (reader.ended()) {
      const result = reader.finish();
      const code = reader.exitCode();
      if (code === null) return { code, result: null, lost: true, over: true };
      const cleaned = await execSsh({
        host,
        remoteCommand: buildRemoteCleanupCommand(runName),
        timeoutMs: REMOTE_CONTROL_TIMEOUT_MS,
        after,
        trackChild,
      }).catch((error) => ({ code: null, error }));
      if (cleaned.code !== 0) {
        warnLanding(
          `remove remote landing run ${runName} on ${host} (later launches sweep it)`,
          cleaned.error ?? `exit ${cleaned.code}`,
        );
      }
      return { code, result, lost: false };
    }
    if (session.code === 254) {
      reader.finish();
      return { code: session.code, result: null, lost: true, over: true };
    }
    const now = reader.offsets();
    if (now.out !== before.out || now.err !== before.err) failures = 0;
    if (!(await retry(`exit ${session.code ?? session.signal ?? "unknown"}`))) {
      reader.finish();
      return { code: session.code, result: null, lost: true };
    }
  }
}

/** Sorts a failed probe's SSH error into one of REMOTE_FALLBACKS; the raw text names the host and stays out of records. */
function sshFailureKind({ code, stderr }) {
  const text = String(stderr ?? "");
  if (
    /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No \S+ host key is known/i.test(
      text,
    )
  ) {
    return "host-key";
  }
  // OpenSSH ends a refused login with 255; a remote shell's own "Permission denied" exits otherwise.
  if (code === 255 && /Permission denied \(|Too many authentication failures/i.test(text)) {
    return "ssh-auth";
  }
  // The probe ends in `exec node`, so a shell's "not found" (127) or "not executable" (126) is about node.
  if (
    code === 127 ||
    code === 126 ||
    /\bnode: (?:command )?not found|\bnode: No such file/i.test(text)
  ) {
    return "node-missing";
  }
  if (/timed out/i.test(text)) return "timeout";
  return "unreachable";
}

const ORIGIN_PROBE_REASONS = new Set(["missing origin remote", "origin remote mismatch"]);

const REMOTE_FALLBACK_HINTS = {
  "ssh-auth":
    "The landing host does not trust this machine's SSH key: add its public key to the host's authorized_keys and an ~/.ssh/config entry, then check `ssh -o BatchMode=yes <host> true`.",
  "host-key":
    "The landing host's SSH host key is unknown or changed: verify it and pin it in ~/.ssh/known_hosts.",
  unreachable: "The landing host could not be reached: check that it is up and on the network.",
  timeout: "The landing host did not answer in time: check that it is up and not overloaded.",
  "ssh-missing": "No ssh client was found on this machine's PATH.",
  "node-missing": "The landing host has no node on the PATH a non-interactive SSH shell sees.",
  "checkout-missing":
    "The landing host has no CodeShip checkout: clone it or set t3.landingRemoteDir.",
  "origin-mismatch":
    "The landing host's checkout has a different origin: fix its origin or t3.landingRemoteDir.",
  "invalid-output": "The landing host answered the probe with unexpected output.",
};

async function probeRemoteHost({
  host,
  remoteDir,
  expectedOriginUrl = "",
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  after = runAfter,
  execSsh = runSshCommand,
}) {
  const remoteCommand = buildRemoteProbeCommand(remoteDir, expectedOriginUrl);
  let result;
  try {
    result = await execSsh({
      host,
      remoteCommand,
      timeoutMs: probeTimeoutMs,
      after,
    });
  } catch (error) {
    return {
      host,
      ok: false,
      reason: error?.message || "ssh failed",
      fallback: error?.code === "ENOENT" ? "ssh-missing" : "unreachable",
    };
  }
  if (result.stopped) return { host, ok: false, reason: "probe timed out", fallback: "timeout" };
  if (result.code !== 0) {
    const firstStderrLine = String(result.stderr ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    const detail =
      firstStderrLine ||
      (result.signal ? `signal ${result.signal}` : `ssh exit ${result.code ?? "unknown"}`);
    return { host, ok: false, reason: detail, fallback: sshFailureKind(result) };
  }
  const parsed = parseProbeOutput(result.stdout);
  if (!parsed) {
    return { host, ok: false, reason: "invalid probe output", fallback: "invalid-output" };
  }
  if (parsed.ok && (typeof parsed.dir !== "string" || parsed.dir.length === 0)) {
    return { host, ok: false, reason: "probe output has no checkout", fallback: "invalid-output" };
  }
  if (!parsed.ok) {
    const reason =
      typeof parsed.reason === "string" && parsed.reason.length > 0
        ? parsed.reason
        : "remote checkout not ready";
    return {
      host,
      ok: false,
      reason,
      fallback: ORIGIN_PROBE_REASONS.has(reason) ? "origin-mismatch" : "checkout-missing",
    };
  }
  let validatedDir;
  try {
    validatedDir = validateRemoteDir(parsed.dir);
  } catch (error) {
    return {
      host,
      ok: false,
      reason: error?.message || "invalid remote checkout directory",
      fallback: "invalid-output",
    };
  }
  return {
    host,
    ok: true,
    dir: validatedDir,
    load1:
      typeof parsed.load1 === "number" && Number.isFinite(parsed.load1) && parsed.load1 >= 0
        ? parsed.load1
        : null,
    cpus:
      typeof parsed.cpus === "number" && Number.isFinite(parsed.cpus) && parsed.cpus > 0
        ? parsed.cpus
        : null,
  };
}

function normalizedLoad(probe) {
  if (
    typeof probe?.load1 === "number" &&
    Number.isFinite(probe.load1) &&
    probe.load1 >= 0 &&
    typeof probe?.cpus === "number" &&
    Number.isFinite(probe.cpus) &&
    probe.cpus > 0
  ) {
    return probe.load1 / probe.cpus;
  }
  return Number.POSITIVE_INFINITY;
}

async function selectRemoteHost({ hosts, remoteDir, expectedOriginUrl, probeHost }) {
  const settled = await Promise.allSettled(
    hosts.map((host) =>
      Promise.resolve().then(() => probeHost({ host, remoteDir, expectedOriginUrl })),
    ),
  );
  const probes = settled.map((entry, index) => {
    if (entry.status === "fulfilled") return entry.value;
    return {
      host: hosts[index],
      ok: false,
      reason: entry.reason?.message || String(entry.reason || "probe failed"),
      fallback: "unreachable",
    };
  });
  let best = null;
  let bestLoad = Number.POSITIVE_INFINITY;
  for (const probe of probes) {
    if (!probe?.ok || typeof probe.dir !== "string" || probe.dir.length === 0) continue;
    const load = normalizedLoad(probe);
    if (best === null || load < bestLoad) {
      best = probe;
      bestLoad = load;
    }
  }
  if (best !== null) return { selected: best, probes, reason: null, fallback: null };
  const reason = probes
    .map((probe) => `${probe?.host ?? "unknown"}: ${probe?.reason || "unreachable"}`)
    .join("; ");
  const [first] = probes;
  const fallback = REMOTE_FALLBACKS.includes(first?.fallback) ? first.fallback : "unreachable";
  return { selected: null, probes, reason, fallback };
}

async function cleanupStagingRef({ cwd, remote, stagingRef, after = runAfter }) {
  try {
    const deleted = await gitAsync(cwd, ["push", "--quiet", remote, `:${stagingRef}`], {
      allowFailure: true,
      timeoutMs: CLEANUP_GIT_TIMEOUT_MS,
      after,
    });
    if (deleted.ok) return;
    const remaining = await gitAsync(cwd, ["ls-remote", "--refs", remote, stagingRef], {
      allowFailure: true,
      timeoutMs: CLEANUP_GIT_TIMEOUT_MS,
      after,
    });
    if (remaining.ok && remaining.stdout === "") return;
    warnLanding(`delete staging ref ${stagingRef}`, new Error(deleted.stderr || "push failed"));
  } catch (error) {
    warnLanding(`delete staging ref ${stagingRef}`, error);
  }
}

// The return channel carries no approval. Reconstruct the landed range from the original
// linear stack and let the local verifier prove the rebase before recording its use.
async function recordLandedCopy(cwd, tip, commit, original) {
  try {
    if (!original) {
      if (commit === tip || remoteReviewInput()) return;
      // After a lost push answer the attempt file can be gone. Recover the reviewed
      // range from our own evidence, never from a matching commit message alone.
      const fork = git(cwd, ["merge-base", tip, commit]).stdout;
      const { receipt } = (await reviewForPush(cwd, fork, tip)) ?? {};
      if (!receipt) return;
      const origin = receipt.carried_from ?? receipt;
      original = { base: origin.base, head: origin.reviewed_commit };
    }
    if (original.head === commit) return;
    const count = git(cwd, ["rev-list", "--count", original.base + ".." + original.head]).stdout;
    const base = git(cwd, ["rev-parse", commit + "~" + count]).stdout;
    const review = await reviewForPush(cwd, base, commit);
    if (!review?.landed || review.reviewedCommit !== original.head) {
      warnLanding(`record the approval carried to ${commit}`, "could not prove the landed copy");
      return;
    }
    review.landed();
  } catch (error) {
    warnReview(`record the approval carried to ${commit}`, error);
  }
}

async function syncLocalAfterRemoteLand({
  cwd,
  remote,
  branch,
  tip,
  topic,
  landedCommit,
  original,
  move = true,
  mainCallMs = MAIN_CALL_MS,
  after = runAfter,
  trackChild,
}) {
  const syncRef = `refs/worktree/landing-turn/sync-${randomUUID()}`;
  try {
    const fetched = await gitAsync(
      cwd,
      [...FETCH_OBJECTS, remote, `+refs/heads/${branch}:${syncRef}`],
      {
        allowFailure: true,
        timeoutMs: mainCallMs,
        after,
        trackChild,
      },
    );
    if (!fetched.ok) {
      warnLanding(`fetch ${remote}/${branch} after remote landing`, new Error(fetched.stderr));
      return;
    }
    const isAncestor = git(cwd, ["merge-base", "--is-ancestor", landedCommit, syncRef], {
      allowFailure: true,
    }).ok;
    if (!isAncestor) return;
    await recordLandedCopy(cwd, tip, landedCommit, original);
    if (!move) return;
    const headResult = git(cwd, ["rev-parse", "HEAD"], { allowFailure: true });
    const topicResult = git(cwd, ["branch", "--show-current"], { allowFailure: true });
    const statusResult = git(cwd, ["status", "--porcelain", "--untracked-files=all"], {
      allowFailure: true,
    });
    const clean =
      headResult.ok &&
      topicResult.ok &&
      statusResult.ok &&
      !stoppedRebase(cwd) &&
      statusResult.stdout === "" &&
      markedFiles(cwd).length === 0;
    if (!clean || headResult.stdout !== tip || topicResult.stdout !== topic) {
      process.stderr.write(
        `landing turn: landed remotely at ${landedCommit}, but left local worktree untouched because it changed while remote landing ran.\n`,
      );
      return;
    }
    if (tip !== landedCommit) await moveToLanded(cwd, landedCommit);
  } catch (error) {
    warnLanding("sync local worktree after remote landing", error);
  } finally {
    await dropTransientRef(cwd, syncRef);
  }
}

/** What a followed remote run answered: its JSON result only when that is whole and its exit code agrees. */
function remoteOutcome(remoteExec) {
  const exitCode = remoteExec?.code ?? null;
  const lost = remoteExec?.lost ?? (exitCode === 255 || exitCode === null);
  const rawParsed =
    remoteExec?.result ??
    (typeof remoteExec?.stdout === "string" ? parseLastLandingResult(remoteExec.stdout) : null);
  let parsed = !lost && isValidRemoteLandingResult(rawParsed) ? rawParsed : null;
  if (parsed?.status === "landed" && parsed.releaseConfirmed !== false && exitCode !== 0) {
    parsed = null;
  }
  return { exitCode, lost, parsed };
}

const REMOTE_ATTEMPT_FILE = "t3-landing-remote-attempt.json";

/** Where a worktree keeps the remote landing it started until it knows how that ended (AB#12200). */
function remoteAttemptFile(cwd) {
  const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]).stdout;
  return path.join(gitDir, REMOTE_ATTEMPT_FILE);
}

function readRemoteAttempt(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const { host, dir, runName, stagingRef, head, original } = JSON.parse(raw);
    validateRemoteHost(host);
    validateRemoteRunName(runName);
    validateStagingRef(stagingRef);
    if (!OBJECT_ID.test(head ?? "")) throw new Error(`invalid commit ${JSON.stringify(head)}`);
    if (original && (!OBJECT_ID.test(original.base) || !OBJECT_ID.test(original.head)))
      throw new Error("invalid remote review range");
    return { host, dir: validateRemoteDir(dir), runName, stagingRef, head, original };
  } catch (error) {
    warnLanding(`read the earlier remote landing in ${file}; it is set aside`, error);
    fs.rmSync(file, { force: true });
    return null;
  }
}

/**
 * Settles the remote landing this worktree started earlier and never heard the end of, as its lander stopped or lost
 * the host (AB#12200). That run is never started again: main answers first, then the run, followed again. Returns
 * the run's answer when it landed this commit, null when this landing goes on afresh, and `remote-disconnected` while
 * neither can tell and the run may still push.
 */
async function settleRemoteAttempt({
  cwd,
  remote,
  branch,
  tip,
  topic,
  attemptFile,
  mainCallMs,
  after,
  execSsh,
  // Nothing of it is stopped on a stop signal: the run keeps landing, and the next landing settles it.
  trackChild = () => () => {},
}) {
  const earlier = readRemoteAttempt(attemptFile);
  if (!earlier) return null;
  const { host, dir, runName, stagingRef, head } = earlier;
  const landedAs = () =>
    mainCopyOf(
      { cwd, remote, branch, tip: head, mainCallMs, after },
      `for the earlier landing ${runName} on ${host}`,
      true,
    );
  const forget = async () => {
    fs.rmSync(attemptFile, { force: true });
    await cleanupStagingRef({ cwd, remote, stagingRef, after });
  };
  const settled = async (result) => {
    const move = head === tip && result.releaseConfirmed !== false;
    if (result.status === "landed" && (move || earlier.original)) {
      await syncLocalAfterRemoteLand({
        cwd,
        remote,
        branch,
        tip,
        topic,
        landedCommit: result.commit,
        original: earlier.original,
        move,
        mainCallMs,
        after,
        trackChild,
      });
    }
    await forget();
    if (head !== tip) {
      process.stderr.write(
        `landing turn: the earlier landing of ${head.slice(0, 12)} (${runName} on ${host}) ended ${result.status}; this landing of ${tip.slice(0, 12)} goes on.\n`,
      );
      return null;
    }
    return { ...result, remote: host, reattached: true };
  };
  const { copy: onMain } = await landedAs();
  if (onMain) return settled({ status: "landed", commit: onMain, alreadyOnMain: true });
  process.stderr.write(
    `landing turn: following ${runName} on ${host} again, the landing of ${head.slice(0, 12)} this worktree started earlier.\n`,
  );
  const followed = await followRemoteLanding({
    host,
    runName,
    launchCommand: null,
    execSsh,
    after,
    trackChild,
    waitIfStopping: () => Promise.resolve(),
  });
  const { lost, parsed } = remoteOutcome(followed);
  if (parsed) return settled(parsed);
  let over = !lost || followed.over;
  let outlivedStop = false;
  if (followed.code === 254) {
    // No run folder yet: the stop claims it, so a launch still on its way starts nothing.
    const claimed = await execSsh({
      host,
      remoteCommand: buildRemoteStopCommand(runName, dir),
      timeoutMs: REMOTE_CONTROL_TIMEOUT_MS,
      after,
    }).catch((error) => ({ code: null, error }));
    over = claimed.code === 0;
    outlivedStop = claimed.code === 1;
  }
  const { copy: landedLater } = await landedAs();
  if (landedLater) return settled({ status: "landed", commit: landedLater, alreadyOnMain: true });
  if (landedLater === null && over) {
    await forget();
    process.stderr.write(
      `landing turn: the earlier landing ${runName} on ${host} ended without landing ${head.slice(0, 12)}; this one starts afresh.\n`,
    );
    return null;
  }
  const unknown =
    landedLater === undefined
      ? `${remote}/${branch} could not be read`
      : outlivedStop
        ? "it still runs after a stop"
        : `${host} could not be reached`;
  process.stderr.write(
    `landing turn: the earlier landing ${runName} on ${host} may still push ${head.slice(0, 12)}, and ${unknown}. Land again later: land --remote follows that run before it starts another.\n`,
  );
  return { status: "remote-disconnected", remote: host, run: runName, head };
}

/**
 * Offloads `land` to the least-loaded reachable SSH host via a staging ref and temporary remote worktree.
 * Returns `{ status: "remote-unavailable", reason }` only when every host is this machine, so `main` lands here.
 * A host that cannot be used refuses the landing (`remote-refused`): falling back to a local landing hid a broken
 * SSH setup behind slow landings for weeks (AB#8737). `land --local` is the deliberate way to land here.
 */
async function landRemote({
  cwd,
  remote = "origin",
  branch = "main",
  hosts: rawHosts,
  remoteDir: rawRemoteDir,
  finalizeCommand,
  localHostname = os.hostname(),
  now = Date.now,
  recordClock = () => performance.now(),
  mainCallMs = MAIN_CALL_MS,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  probeRetryMs = PROBE_RETRY_MS,
  after = runAfter,
  execSsh = runSshCommand,
  probeHost,
  runRemote,
}) {
  const hosts = Array.isArray(rawHosts)
    ? [
        ...new Set(
          rawHosts.map((host) => validateRemoteHost(typeof host === "string" ? host.trim() : "")),
        ),
      ]
    : parseRemoteHosts(rawHosts);
  if (hosts.length === 0) {
    throw new RemoteConfigError("landing turn: remote host list must not be empty");
  }
  const remoteDir = validateRemoteDir(rawRemoteDir);
  const remoteHosts = hosts.filter((host) => !isSelfRemoteTarget(host, localHostname));
  if (remoteHosts.length === 0) {
    const matched = hosts.join(", ");
    const reason = `remote host matches this machine (${matched})`;
    process.stderr.write(`landing turn: ${reason}; landing locally.\n`);
    return { status: "remote-unavailable", reason };
  }

  const record = startLandingRecord({ now, clock: recordClock });
  let status;
  let shouldRecord = true;
  try {
    const tip = git(cwd, ["rev-parse", "HEAD"]).stdout;
    const { stdout: topic } = git(cwd, ["branch", "--show-current"], { allowFailure: true });
    record.note({ branch: topic || null, head: tip });
    const preflightIssue = checkLocalWorktree(cwd);
    if (preflightIssue) {
      status = preflightIssue.status;
      return preflightIssue;
    }
    const worktreeLock = acquireWorktreeLock({ cwd, branch: topic || null, head: tip });
    try {
      const attemptFile = remoteAttemptFile(cwd);
      const earlier = await settleRemoteAttempt({
        cwd,
        remote,
        branch,
        tip,
        topic,
        attemptFile,
        mainCallMs,
        after,
        execSsh,
      });
      if (earlier) {
        record.note({ remote: true, stage: earlier.alreadyOnMain ? "already-on-main" : "remote" });
        if (earlier.status === "landed" || earlier.status === "review-failed") {
          record.note({ head: earlier.commit, reviewedCommit: earlier.reviewedCommit });
        }
        status = earlier.status;
        return earlier;
      }
      const rawOriginUrl = git(cwd, ["remote", "get-url", remote], {
        allowFailure: true,
      }).stdout;
      const expectedOriginUrl = normalizeOriginUrl(rawOriginUrl);
      const refuse = (fallback, detail, hint) => {
        record.note({ remote: false, remoteFallback: fallback });
        process.stderr.write(
          `landing turn: remote landing refused (${detail}). ${hint} To land on this machine instead, run \`node .github/scripts/landing-turn.cjs land --local\`.\n`,
        );
        const refused = { status: "remote-refused", remoteFallback: fallback };
        status = refused.status;
        return refused;
      };
      if (!expectedOriginUrl) {
        return refuse(
          "origin-mismatch",
          rawOriginUrl ? "could not normalize local origin URL" : "missing local origin remote",
          "Fix this checkout's origin remote.",
        );
      }
      // A commit main holds is landed: no host lands it again. When main cannot be read here, the host's own
      // landing finds it there.
      const { main, copy: known } = await mainCopyOf(
        { cwd, remote, branch, tip, mainCallMs, after },
        "before landing remotely",
      );
      if (known) {
        await recordLandedCopy(cwd, tip, known);
        if (known !== tip) await moveToLanded(cwd, known);
        record.note({ stage: "already-on-main", head: known });
        status = "landed";
        return { status, commit: known, alreadyOnMain: true };
      }
      const effectiveProbe =
        probeHost ??
        (({ host, remoteDir: targetDir, expectedOriginUrl: originUrl }) =>
          probeRemoteHost({
            host,
            remoteDir: targetDir,
            expectedOriginUrl: originUrl,
            probeTimeoutMs,
            after,
            execSsh,
          }));
      const probeAll = () =>
        record.time("remoteProbe", () =>
          selectRemoteHost({
            hosts: remoteHosts,
            remoteDir,
            expectedOriginUrl,
            probeHost: effectiveProbe,
          }),
        );
      let selection = await probeAll();
      if (
        !selection.selected &&
        selection.probes.some((probe) => TRANSIENT_FALLBACKS.has(probe?.fallback))
      ) {
        await new Promise((resolve) => after(probeRetryMs, resolve));
        selection = await probeAll();
      }
      const { selected } = selection;
      if (!selected) {
        return refuse(
          selection.fallback,
          selection.reason,
          REMOTE_FALLBACK_HINTS[selection.fallback] ?? "",
        );
      }
      try {
        const { stdout: localBase } = gitProbe(cwd, { localRead: true })([
          "rev-parse",
          "--verify",
          `refs/remotes/${remote}/${branch}^{commit}`,
        ]);
        const overlap = formatOverlaps(
          overlappingWorktrees({
            cwd,
            base: localBase,
            report: (text) => process.stderr.write(`${text}\n`),
          }),
        );
        if (overlap) process.stderr.write(`${overlap}\n`);
      } catch (error) {
        warnLanding("list overlapping worktrees before offloading (probe_unavailable)", error);
      }
      record.note({ remote: true, stage: "remote" });
      const runId = randomUUID();
      const stagingRef = `${STAGING_REF_PREFIX}${runId}`;
      const runName = remoteRunName(runId);
      // Set once the launch was sent: from then on a stopped lander stops the run on the host too.
      let remoteRunStarted = false;

      const activeChildren = new Set();
      let stopping = false;
      let cleanupPromise = null;
      let stagingPushedOrStarted = false;

      const trackChild = (entry) => {
        activeChildren.add(entry);
        if (stopping) {
          try {
            entry.stop();
          } catch (error) {
            warnLanding("stop active remote landing child", error);
          }
        }
        let untracked = false;
        return () => {
          if (untracked) return;
          untracked = true;
          activeChildren.delete(entry);
        };
      };

      const stopActiveChildren = async () => {
        while (activeChildren.size > 0) {
          const tracked = [...activeChildren];
          for (const child of tracked) {
            try {
              child.stop();
            } catch (error) {
              warnLanding("stop active remote landing child", error);
            }
          }
          await Promise.allSettled(tracked.map((child) => child.done));
          for (const child of tracked) activeChildren.delete(child);
        }
      };

      const stopListening = () => {
        for (const stopSignal of STOP_SIGNALS) process.removeListener(stopSignal, onStop);
      };

      const cleanupOnce = () => {
        if (cleanupPromise !== null) return cleanupPromise;
        cleanupPromise = (async () => {
          if (!stagingPushedOrStarted) return;
          await cleanupStagingRef({ cwd, remote, stagingRef, after });
        })();
        return cleanupPromise;
      };

      function onStop(stopSignal) {
        if (stopping) return;
        stopping = true;
        shouldRecord = false;
        stopListening();
        void (async () => {
          try {
            await stopActiveChildren();
            if (remoteRunStarted) await stopRemoteRun();
            await cleanupOnce();
          } finally {
            worktreeLock.release();
            reraiseStop(stopSignal);
          }
        })();
      }

      const stopRemoteRun = async () => {
        try {
          const stopped = await execSsh({
            host: selected.host,
            remoteCommand: buildRemoteStopCommand(runName, selected.dir),
            timeoutMs: REMOTE_CONTROL_TIMEOUT_MS,
            after,
          });
          if (stopped.code !== 0) {
            throw new Error(stopped.stderr?.trim() || `ssh exit ${stopped.code ?? stopped.signal}`);
          }
          fs.rmSync(attemptFile, { force: true });
        } catch (error) {
          warnLanding(`stop the remote landing on ${selected.host}`, error);
        }
      };

      const waitIfStopping = () => (stopping ? new Promise(() => {}) : Promise.resolve());
      for (const stopSignal of STOP_SIGNALS) process.on(stopSignal, onStop);

      try {
        const locator = await reviewLocator(cwd, tip, main).catch((error) => {
          warnReview("locate the original review", error);
          return { unavailable: true };
        });
        const original = locator?.head ? { base: locator.base, head: locator.head } : undefined;
        // A pre-rebased tip no longer reaches the commits the host must replay. Transport
        // both histories on the same disposable ref; only its first parent is a candidate.
        const staged =
          locator?.head && locator.head !== tip
            ? git(cwd, [
                "commit-tree",
                tip + "^{tree}",
                "-p",
                tip,
                "-p",
                locator.head,
                "-m",
                "Remote landing inputs",
              ]).stdout
            : tip;
        stagingPushedOrStarted = true;
        await record.time("stagingPush", () =>
          gitAsync(cwd, ["push", "--quiet", remote, `${staged}:${stagingRef}`], {
            timeoutMs: mainCallMs,
            after,
            trackChild,
          }),
        );
        await waitIfStopping();
        const remoteCommand = buildRemoteLandCommand({
          remoteDir: selected.dir,
          stagingRef,
          tip,
          runId,
          finalizeCommand,
          locator,
          staged,
        });
        const remoteExec = await record.time("remoteLand", () => {
          if (runRemote) {
            return runRemote({
              host: selected.host,
              dir: selected.dir,
              stagingRef,
              tip,
              runId,
              finalizeCommand,
              trackChild,
            });
          }
          remoteRunStarted = true;
          // Before the launch, so a lander that stops after it follows this run again instead of starting another.
          writeJsonAtomic(attemptFile, {
            host: selected.host,
            dir: selected.dir,
            runName,
            stagingRef,
            head: tip,
            original,
            startedAt: new Date(now()).toISOString(),
          });
          return followRemoteLanding({
            host: selected.host,
            runName,
            launchCommand: remoteCommand,
            execSsh,
            after,
            trackChild,
            waitIfStopping,
          });
        });
        await waitIfStopping();
        const { exitCode, lost, parsed: answered } = remoteOutcome(remoteExec);
        let parsed = answered;
        let onMain = null;
        if (lost) {
          // The run may have pushed before its answer was lost; main says whether it did.
          ({ copy: onMain } = await mainCopyOf(
            { cwd, remote, branch, tip, mainCallMs, after },
            `after losing the remote landing ${runName} on ${selected.host}`,
            true,
          ));
          if (onMain) parsed = { status: "landed", commit: onMain };
        }
        if (!parsed && !lost) fs.rmSync(attemptFile, { force: true });
        if (parsed) {
          const finalResult = { ...parsed, remote: selected.host };
          status = finalResult.status;
          if (status === "review-failed" || status === "landed") {
            record.note({ head: finalResult.commit, reviewedCommit: finalResult.reviewedCommit });
          }
          // The landing host's record names the failing step; this one carries it too, through the result line.
          if (status === "check-failed") {
            record.note({
              failedStep: finalResult.failedStep,
              failedGroupHash: finalResult.failedGroupHash,
            });
          }
          if (status === "conflict" && Array.isArray(finalResult.files)) {
            record.note({
              conflictFiles: finalResult.files
                .slice(0, CONFLICT_FILES_MAX)
                .filter((file) => typeof file === "string" && file.length > 0),
            });
          }
          if (finalResult.status === "landed") {
            record.note({ releaseConfirmed: finalResult.releaseConfirmed ?? true });
            if (finalResult.releaseConfirmed !== false || original) {
              await syncLocalAfterRemoteLand({
                cwd,
                remote,
                branch,
                tip,
                topic,
                landedCommit: finalResult.commit,
                original,
                move: finalResult.releaseConfirmed !== false,
                mainCallMs,
                after,
                trackChild,
              });
              await waitIfStopping();
            }
          }
          fs.rmSync(attemptFile, { force: true });
          return finalResult;
        }
        const retryHere = `run \`git fetch ${remote} ${branch}\` and \`git cherry ${remote}/${branch} HEAD\`. Only retry with \`node .github/scripts/landing-turn.cjs land --local\` if a + remains and the problem is specific to the host.`;
        if (lost) {
          process.stderr.write(
            `landing turn: SSH session to ${selected.host} disconnected after remote landing started and the lander could not follow it again, and ${remote}/${branch} ${onMain === undefined ? "could not be read" : `does not hold ${tip.slice(0, 12)} yet`}; not falling back to local landing. Land again: it follows ${runName} again rather than starting another. To land here instead, first confirm the remote run has stopped, then ${retryHere}\n`,
          );
          const disconnected = {
            status: "remote-disconnected",
            remote: selected.host,
            run: runName,
            exitCode,
          };
          status = disconnected.status;
          return disconnected;
        }
        process.stderr.write(
          `landing turn: remote landing on ${selected.host} ended with exit ${exitCode ?? "unknown"} without a landing result. Inspect its output for the cause, then ${retryHere}\n`,
        );
        const failed = {
          status: "remote-failed",
          remote: selected.host,
          exitCode,
        };
        status = failed.status;
        return failed;
      } finally {
        if (stopping) {
          await new Promise(() => {});
        }
        try {
          await cleanupOnce();
        } finally {
          stopListening();
        }
      }
    } finally {
      worktreeLock.release();
    }
  } catch (error) {
    record.failedWith(error);
    status = error?.landingStatus ?? "error";
    throw error;
  } finally {
    if (shouldRecord) record.write(() => commonGitDir(cwd), status);
  }
}

// How many arguments each command takes: an argument `land` does not take, such as a mistyped flag, must not start
// a real landing.
const USAGE =
  "usage: landing-turn.cjs land | land-rebased --base <sha> --head <sha> | push <commit> | holder | verify <remote> | merge-budget <base> <ours> <theirs> | land [--remote <host[,...]>] [--remote-dir <path>] [--local] [--finalize <command>]";
const ARGUMENTS = { push: 1, holder: 0, verify: 1, "merge-budget": 3 };

function parseLandArgs(command, rest) {
  if (command === "land") {
    let finalizeCommand;
    let remoteSpec;
    let remoteDir;
    let local = false;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === "--local") {
        if (local) return null;
        local = true;
        continue;
      }
      if (arg === "--finalize" || arg === "--remote" || arg === "--remote-dir") {
        const value = rest[index + 1];
        if (value === undefined || value.trim().length === 0) return null;
        index += 1;
        if (arg === "--finalize") {
          if (finalizeCommand !== undefined) return null;
          finalizeCommand = value;
        } else if (arg === "--remote") {
          if (remoteSpec !== undefined) return null;
          remoteSpec = value;
        } else {
          if (remoteDir !== undefined) return null;
          remoteDir = value;
        }
        continue;
      }
      return null;
    }
    if (local && remoteSpec !== undefined) return null;
    return { rebased: undefined, finalizeCommand, remoteSpec, remoteDir, local };
  }
  if (command === "land-rebased") {
    if (rest.length !== 4 && rest.length !== 6) return null;
    const [baseFlag, base, headFlag, head, finalizeFlag, finalizeCommand] = rest;
    if (
      baseFlag !== "--base" ||
      headFlag !== "--head" ||
      !OBJECT_ID.test(base) ||
      !OBJECT_ID.test(head)
    ) {
      return null;
    }
    if (rest.length === 6) {
      if (finalizeFlag !== "--finalize" || finalizeCommand.trim().length === 0) return null;
      return {
        rebased: { base, head },
        finalizeCommand,
        remoteSpec: undefined,
        remoteDir: undefined,
        local: false,
      };
    }
    return {
      rebased: { base, head },
      finalizeCommand: undefined,
      remoteSpec: undefined,
      remoteDir: undefined,
      local: false,
    };
  }
  return null;
}

/**
 * Runs the landing again from its rebased copy of this script, as a child that a stop of this process reaches too:
 * the stop would otherwise end only this process and leave the relaunched landing and its check running. Once the
 * process that started this one ended, this one ends too, and the relaunched landing, then an orphan itself, gives up
 * before its turn or goes on to its push.
 */
function relaunchLanding(cwd, args, env, { orphaned, starterPollMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, ...args], { cwd, stdio: "inherit", env });
    let forwardedSignal;
    const forward = (stopSignal) => {
      forwardedSignal ??= stopSignal;
      child.kill(stopSignal);
    };
    const stopFollowing = repeatEvery(starterPollMs, () => {
      if (!orphaned()) return;
      stopForwarding();
      child.unref();
      resolve({ orphaned: true });
    });
    const stopForwarding = () => {
      stopFollowing();
      for (const stopSignal of STOP_SIGNALS) process.removeListener(stopSignal, forward);
    };
    for (const stopSignal of STOP_SIGNALS) process.on(stopSignal, forward);
    child.on("error", (error) => {
      stopForwarding();
      if (forwardedSignal) return reraiseStop(forwardedSignal);
      reject(error);
    });
    child.on("exit", (status, signal) => {
      stopForwarding();
      if (forwardedSignal) return reraiseStop(forwardedSignal);
      resolve({ status, signal });
    });
  });
}

async function main(
  argv,
  {
    cwd = process.cwd(),
    env = process.env,
    localHostname,
    failingMs,
    callMs,
    mainCallMs,
    syncWaitMaxMs,
    syncWaitPollMs,
    onSyncWaitPoll,
    check,
    finalize,
    execSsh,
    probeHost,
    runRemote,
    probeTimeoutMs,
    probeRetryMs,
    statfs,
    terminalOutcome,
    orphaned = watchStarter(),
    starterPollMs = STARTER_POLL_MS,
    refreshDependencies = refreshRebasedDependencies,
  } = {},
) {
  const [command, ...rest] = argv;
  // Left out, each takes its production default where the landing reads it.
  const limits = { failingMs, callMs, mainCallMs, syncWaitMaxMs, syncWaitPollMs };
  if (LANDING_COMMANDS.includes(command)) {
    const parsed = parseLandArgs(command, rest);
    if (!parsed) {
      console.error(USAGE);
      return 2;
    }
    const { rebased, finalizeCommand, remoteSpec, remoteDir, local } = parsed;
    let remoteConfig = null;
    if (command === "land") {
      try {
        remoteConfig = resolveRemoteConfig({ cwd, env, remoteSpec, remoteDir, local });
      } catch (error) {
        if (error instanceof RemoteConfigError) {
          console.error(error.message);
          return 2;
        }
        throw error;
      }
    }
    keepAwake();
    if (remoteConfig !== null) {
      const remoteResult = await landRemote({
        cwd,
        remote: "origin",
        hosts: remoteConfig.hosts,
        remoteDir: remoteConfig.remoteDir,
        finalizeCommand,
        mainCallMs,
        ...(localHostname === undefined ? {} : { localHostname }),
        ...(probeTimeoutMs === undefined ? {} : { probeTimeoutMs }),
        ...(probeRetryMs === undefined ? {} : { probeRetryMs }),
        ...(execSsh === undefined ? {} : { execSsh }),
        ...(probeHost === undefined ? {} : { probeHost }),
        ...(runRemote === undefined ? {} : { runRemote }),
      });
      if (remoteResult.status !== "remote-unavailable") {
        terminalOutcome?.(remoteResult.status);
        console.log(JSON.stringify(remoteResult));
        return remoteResult.status === "landed" && remoteResult.releaseConfirmed !== false ? 0 : 1;
      }
    }
    // Only the first process: a relaunch after a rebase starts on the rebased lockfile.
    const firstProcess = command === "land";
    const lockBefore = firstProcess ? lockfileBlob(cwd) : null;
    // Taken out of the environment, so no child process inherits it.
    const carried = rebased ? process.env[RECORD_ENV] : undefined;
    delete process.env[RECORD_ENV];
    let carry;
    let checkFailure = {};
    // A landed worktree is retired, a relaunch stopped by a signal is being cancelled, and one this process left when its
    // starter ended still runs there; any other stays for the next fix to be formatted and committed in, a landing that
    // threw included.
    let staysForWork = true;
    try {
      const result = await land({
        cwd,
        remote: "origin",
        statfs,
        ...limits,
        rebased,
        carried,
        orphaned,
        starterPollMs,
        ...(onSyncWaitPoll === undefined ? {} : { onSyncWaitPoll }),
        onRebased: (state) => (carry = state),
        onCheckFailed: (failure) => (checkFailure = failure),
        finalize:
          finalize ??
          (finalizeCommand
            ? (details) =>
                runFinalize(details.directory, details, {
                  command: finalizeCommand,
                  trackChild: details.trackChild,
                  isStopping: details.isStopping,
                  env,
                })
            : undefined),
        check:
          check ??
          ((turn, base, budgetSeconds, directory, signal, checkoutContext) =>
            runCheck(directory, turn, base, budgetSeconds, signal, {
              ...checkoutContext,
              env,
            })),
      }).catch((error) => {
        // A conflict ends with a result line like every other outcome, so a caller (a remote landing's included)
        // reads it as a conflict to resolve, not as a failure to run again.
        if (error?.landingStatus !== "conflict") throw error;
        console.error(error.message);
        return error.conflictFiles?.length
          ? { status: "conflict", files: error.conflictFiles }
          : { status: "conflict" };
      });
      if (result.status === "rebased") {
        const relaunch = await relaunchLanding(
          cwd,
          [
            "land-rebased",
            "--base",
            result.base,
            "--head",
            result.head,
            ...(finalizeCommand ? ["--finalize", finalizeCommand] : []),
          ],
          { ...process.env, [RECORD_ENV]: carry },
          { orphaned, starterPollMs },
        );
        if (relaunch.orphaned) {
          console.error(
            "landing: the process that started this landing ended, so this one stops following the relaunched landing, which gives up before its turn or goes on to its push",
          );
          terminalOutcome?.("orphaned");
          staysForWork = false;
          return 1;
        }
        if (relaunch.status !== null && relaunch.status !== undefined) terminalOutcome?.("rebased");
        if (relaunch.status === 0 || relaunch.signal) staysForWork = false;
        return relaunch.status ?? 1;
      }
      if (result.status === "low-disk") staysForWork = false;
      terminalOutcome?.(result.status);
      console.log(
        JSON.stringify(result.status === "check-failed" ? { ...result, ...checkFailure } : result),
      );
      if (result.status === "landed") staysForWork = false;
      return result.status === "landed" && result.releaseConfirmed !== false ? 0 : 1;
    } finally {
      if (firstProcess && staysForWork) {
        try {
          await refreshDependencies(cwd, lockBefore, {
            report: (line) => console.error(line),
          });
        } catch (error) {
          console.error(
            `landing: could not refresh this worktree's dependencies: ${error?.message ?? error}`,
          );
        }
      }
    }
  }
  if (!Object.hasOwn(ARGUMENTS, command) || rest.length !== ARGUMENTS[command]) {
    console.error(USAGE);
    return 2;
  }
  if (command === "merge-budget") return mergeBudgetFiles(...rest);
  if (command === "verify") {
    // The pre-push hook passes the remote's URL, then git writes one `<local ref> <sha> <remote ref> <sha>` line per ref.
    // Git gives the local ref as it was typed, which may hold spaces; a ref name and an object name cannot.
    const updates = fs
      .readFileSync(0, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [localSha, remoteRef, remoteSha] = line.split(" ").slice(-3);
        if (!OBJECT_ID.test(localSha ?? "") || !OBJECT_ID.test(remoteSha ?? "") || !remoteRef) {
          throw new Error(`landing turn: cannot read the pushed ref in "${line}"`);
        }
        return { localSha, remoteRef, remoteSha };
      });
    verifyPush({ cwd, remote: rest[0], updates });
    for (const { localSha, remoteRef, remoteSha } of updates) {
      if (remoteRef === "refs/heads/main") await requireReview(cwd, remoteSha, localSha);
    }
    return 0;
  }
  if (command === "push") {
    // A full id, never a ref: the commit is fixed before the wait, so nothing the checkout does meanwhile can land.
    const [head] = rest;
    if (!OBJECT_ID.test(head)) {
      console.error(USAGE);
      return 2;
    }
    const releaseConfirmed = await pushChecked({
      cwd,
      remote: "origin",
      head,
      ...limits,
    });
    const result = { status: "landed", commit: head };
    console.log(JSON.stringify(releaseConfirmed ? result : { ...result, releaseConfirmed }));
    return releaseConfirmed ? 0 : 1;
  }
  if (command === "holder") {
    // `local` is null when no worktree of this clone took the lease, and `gone` says whether a waiter here takes it.
    const sha = remoteLease({ cwd, remote: "origin" });
    const lease = sha && readHolder({ cwd, remote: "origin" }, sha);
    const local = sha && localHolder(cwd, turnOf(sha, lease));
    console.log(JSON.stringify({ lease: sha, ...lease, local }));
    return 0;
  }
  console.error(USAGE);
  return 2;
}

if (require.main === module) {
  let outcome;
  const finish = (code) => {
    process.exitCode = code;
    reportLandingEnd(code, outcome);
  };
  main(process.argv.slice(2), {
    terminalOutcome: (status) => {
      outcome = status;
    },
  }).then(finish, (error) => {
    console.error(error.message);
    finish(1);
    // The landing it gave up on would keep this process alive, and its caller waiting, for as long as it waits.
    if (error instanceof TurnAbandonedError) process.stderr.write("", () => process.exit(1));
  });
}

module.exports = {
  LEASE_REF,
  CANDIDATE_REF,
  SYNC_LEASE_REF,
  SYNC_LEASE_TTL_MS,
  SYNC_WAIT_MAX_MS,
  claimSyncLease,
  releaseSyncLease,
  STAGING_REF_PREFIX,
  WIN_CHECK_REF_PREFIX,
  TURN_ENV,
  RECORD_ENV,
  TEST_STEP_MAX_ENV,
  CHECK_TIMEOUT_ENV,
  CHECK_METRICS_FILE_ENV,
  CHECK_FAIL_FAST_ENV,
  PRE_TURN_TEST_STEP_MAX_SECONDS,
  REMOTE_HOST_ENV,
  REMOTE_DIR_ENV,
  REMOTE_HOST_GIT_CONFIG,
  REMOTE_DIR_GIT_CONFIG,
  FINAL_COMMIT_ENV,
  FINAL_BASE_ENV,
  FINAL_REBASED_ENV,
  TURN_MAX_MS,
  TURN_STEP_MAX_MS,
  FAILING_MS,
  LEASE_TTL_MS,
  LEASE_RENEW_MS,
  LEASE_RESERVE_MS,
  MAX_WAIT_MS,
  checkBudgetSeconds,
  resolveTestStepMaxSeconds,
  keepAwake,
  withTurn,
  pushChecked,
  ReviewRefused,
  verifyPush,
  land,
  landRemote,
  overlappingWorktrees,
  STOP_SIGNALS,
  runManagedWindowsCheck,
  main,
  // For tests alone: a turn taken outside withTurn is never renewed, and outlives a process that leaves it held.
  testing: {
    reviewLocator,
    proposedCarryFile,
    remoteRefsAsync,
    readHolderAsync,
    readPastFailures,
    RemoteFailure,
    conflictsWith,
    dropTransientRef,
    watchStarter,
    fetchMain,
    rebaseOnto,
    refreshRebasedDependencies,
    tryAcquire,
    acquire,
    acquireAsync,
    deleteLease,
    release,
    checkScope,
    runCheck,
    INSTALL_STAMP,
    runFinalize,
    writeJsonAtomic,
    acquireWorktreeLock,
    gitCommand,
    withoutManagedCheckEnv,
    runInCheckoutSlot,
    withPrivateCheckout,
    acquireCheckoutSlot,
    removeCheckout,
    sweepCheckouts,
    checkoutsFolder,
    landingCheckout,
    lockFile,
    isSqliteBusy,
    machineBudgetSlots,
    resolveWarmLimit,
    stopDirtyGroup,
    KEPT_CHECKOUTS,
    WARM_CHECKOUTS_ENV,
    RemoteConfigError,
    parseLandArgs,
    parseRemoteHosts,
    validateRemoteHost,
    validateRemoteDir,
    isSelfRemoteTarget,
    readGitConfigValue,
    resolveRemoteConfig,
    shellQuote,
    sshProgram,
    buildSshArgs,
    normalizeOriginUrl,
    buildRemoteProbeCommand,
    buildRemoteLandCommand,
    buildRemoteAttachCommand,
    buildRemoteStopCommand,
    buildRemoteCleanupCommand,
    createRemoteRunReader,
    parseLandingResultLine,
    probeRemoteHost,
    normalizedLoad,
    selectRemoteHost,
    cleanupStagingRef,
    syncLocalAfterRemoteLand,
    runSshCommand,
    landedOnMain,
    remoteAttemptFile,
  },
};
