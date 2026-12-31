// One JSON line per landing, in the clone's Git folder, so landing speed and failures can be measured. A line holds
// no command output, absolute file paths or machine name. Conflicts can name repository-relative files.
// Test titles are opaque labels.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { auditDirectory, passCounts } = require("../../scripts/lib/cache-audit.ts");

// 2: every failed landing names `failedStep`, and a gate wait that took no time records 0 instead of nothing.
const SCHEMA = 2;
// The current file and the one it replaced hold the newest 2,000 lines at most.
const FILE_MAX_LINES = 1000;
// A rotation takes milliseconds, so a lock this old was left by a lander that died in one.
const STALE_LOCK_MS = 60 * 1000;
const RECORDS_FOLDER = "t3-landing";
const PASSES_FOLDER = "passed";
// The tree names the code and its lockfile, not the machine's toolchain, so a pass is trusted for a day.
const PASS_TTL_MS = 24 * 60 * 60 * 1000;
// Oldest first: the rotated file, then the current one.
const RECORD_FILES = ["landings.1.jsonl", "landings.jsonl"];
// Why a configured remote landing was refused. A fixed set, because a probe's own reason names the host.
const REMOTE_FALLBACKS = Object.freeze([
  "ssh-auth",
  "host-key",
  "unreachable",
  "timeout",
  "ssh-missing",
  "node-missing",
  "checkout-missing",
  "origin-mismatch",
  "invalid-output",
]);

/** Why a queued landing checked nothing early against the holder's candidate. */
const SPECULATIVE_SKIPS = Object.freeze([
  "sync-lease",
  "head-moved",
  "wait-ended",
  "fetch-failed",
  "already-contained",
  "no-slot",
  "rebase-failed",
]);

/**
 * The step a landing that did not land failed at: a check:changed step's kind, or the landing's own step. A fixed set,
 * because a step's name can carry a path (`suite apps/server`).
 */
const FAILED_STEPS = Object.freeze([
  "install",
  "release-notes",
  "patches",
  "license",
  "format",
  "lint",
  "doc-lines",
  "translations",
  "knip",
  "graphql",
  "server-loads",
  "typecheck",
  "test",
  "react-compiler",
  "render-budget",
  "web-scenarios",
  "timeout",
  "stopped",
  "windows-check",
  "rebase",
  "slot",
  "finalize",
  "push",
  "guard",
  "remote",
  "other",
]);

// check:changed's step names by prefix (scripts/check-changed.ts); a test fails when one maps to nothing.
const CHECK_STEP_PREFIXES = [
  ["release notes", "release-notes"],
  ["unused patches", "patches"],
  ["third-party licenses", "license"],
  ["format", "format"],
  ["lint", "lint"],
  ["doc lines", "doc-lines"],
  ["translations", "translations"],
  ["knip", "knip"],
  ["graphql", "graphql"],
  ["server loads", "server-loads"],
  ["typecheck", "typecheck"],
  ["render budget", "render-budget"],
  ["web scenarios", "web-scenarios"],
  ["react compiler", "react-compiler"],
  ["node --test", "test"],
  ["suite ", "test"],
  ["test (", "test"],
];

/** The kind of the check:changed step named `name`, or "other". */
function checkStepKind(name) {
  const match = CHECK_STEP_PREFIXES.find(([prefix]) => name.startsWith(prefix));
  return match ? match[1] : "other";
}

/**
 * Why one check:changed run failed, from the steps its metrics file named: the first failed step's kind, else
 * "timeout" when a step only ran out of time, else `fallback`. `failedGroupHash` identifies the failing steps across
 * landings without naming them.
 */
function checkFailureOf(failedSteps, fallback) {
  const failed = failedSteps.filter(({ outcome }) => outcome === "FAIL");
  const failedStep =
    failed.length > 0
      ? checkStepKind(failed[0].name)
      : failedSteps.length > 0
        ? "timeout"
        : fallback;
  if (failedSteps.length === 0) return { failedStep };
  const names = failedSteps.map(({ name, outcome }) => `${outcome} ${name}`).sort();
  const failedGroupHash = crypto
    .createHash("sha256")
    .update(names.join("\n"))
    .digest("hex")
    .slice(0, 12);
  return { failedStep, failedGroupHash };
}

// The step of each status that does not land; "check-failed" and "error" are attributed from what the landing noted.
const STATUS_STEPS = Object.freeze({
  "windows-check-failed": "windows-check",
  conflict: "rebase",
  "finalize-failed": "finalize",
  "review-failed": "guard",
  "lost-turn": "push",
  "format-failed": "format",
  "release-notes-failed": "release-notes",
  "head-moved": "guard",
  "base-moved": "guard",
  "sync-lease": "guard",
  uncommitted: "guard",
  "marked-files": "guard",
  "rebase-in-progress": "guard",
  "check-backoff": "guard",
  "low-disk": "guard",
  orphaned: "guard",
  "remote-refused": "remote",
  "remote-failed": "remote",
  "remote-disconnected": "remote",
  "remote-unavailable": "remote",
});

// The step an exception inside a timed phase failed at.
const PHASE_STEPS = Object.freeze({
  rebase: "rebase",
  localSlotWait: "slot",
  preWaitWindowsCheck: "windows-check",
  windowsCheck: "windows-check",
  finalize: "finalize",
  push: "push",
  remoteProbe: "remote",
  stagingPush: "remote",
  remoteLand: "remote",
});

const stepIn = (steps, key) =>
  typeof key === "string" && Object.hasOwn(steps, key) ? steps[key] : "other";

/** The failed step of a landing that ended with `status`, and the hash of its failing checks. */
function failureOf(status, fields) {
  const failedStep = failedStepOf(status, fields);
  return {
    ...(failedStep === undefined ? {} : { failedStep }),
    ...(status === "check-failed" &&
    typeof fields.failedGroupHash === "string" &&
    /^[0-9a-f]{12}$/.test(fields.failedGroupHash)
      ? { failedGroupHash: fields.failedGroupHash }
      : {}),
  };
}

function failedStepOf(status, fields) {
  if (status === "landed") return undefined;
  if (status === "check-failed") {
    return FAILED_STEPS.includes(fields.failedStep) ? fields.failedStep : "other";
  }
  if (status === "error") return stepIn(PHASE_STEPS, fields.errorPhase);
  return stepIn(STATUS_STEPS, status);
}

function warn(what, error) {
  const [reason] = String(error?.message ?? error).split("\n");
  process.stderr.write(`landing turn: could not ${what}: ${reason}\n`);
}

// Another lander may clear the same lock first.
function removeLock(lock) {
  try {
    fs.rmdirSync(lock);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function isFull(file) {
  return fs.readFileSync(file, "utf8").split("\n").length > FILE_MAX_LINES;
}

/**
 * Renames a full `file` over the one before it. A rewrite could drop a line another lander appends meanwhile; a rename
 * keeps it. The lock keeps a second rotation from replacing the full file with the new one.
 */
function rotate(file) {
  if (!isFull(file)) return;
  const lock = `${file}.lock`;
  try {
    fs.mkdirSync(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // Cleared for the next landing; this one's line is written already.
    const held = fs.statSync(lock, { throwIfNoEntry: false });
    if (held && Date.now() - held.mtimeMs > STALE_LOCK_MS) removeLock(lock);
    return;
  }
  try {
    if (isFull(file)) fs.renameSync(file, file.replace(/\.jsonl$/, ".1.jsonl"));
  } finally {
    removeLock(lock);
  }
}

const MAX_WINDOWS_FAILURES = 10;
const MAX_WINDOWS_FAILURE_LENGTH = 300;

/** The Windows check's failure lines (a failed test's file and message), bounded so one run cannot flood the ledger. */
function windowsFailuresOf(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((line) => typeof line === "string" && line.length > 0)
    .slice(0, MAX_WINDOWS_FAILURES)
    .map((line) => line.slice(0, MAX_WINDOWS_FAILURE_LENGTH));
}

const isTime = (value) => typeof value === "number" && Number.isFinite(value);

// The counts a landing keeps, each by its fixed keys: installs a check ran or skipped as unchanged, and the test groups
// check:changed replayed from its cache or ran.
const TALLIES = Object.freeze({
  speculativeChecks: ["ran", ...SPECULATIVE_SKIPS],
  installs: ["ran", "skipped"],
  testCache: ["hits", "misses"],
});

/** The fields of `carry()` that have their own type, so a mangled value cannot reach the line. */
function parseCarried(carried) {
  let value;
  try {
    value = JSON.parse(carried ?? "null");
  } catch (error) {
    warn("read the record carried over from before the rebase", error);
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const phases = value.phases !== null && typeof value.phases === "object" ? value.phases : {};
  return {
    startedAt: typeof value.startedAt === "string" ? value.startedAt : undefined,
    elapsedMs: isTime(value.elapsedMs) ? value.elapsedMs : undefined,
    phases: Object.fromEntries(Object.entries(phases).filter(([, ms]) => isTime(ms))),
  };
}

/**
 * Collects one landing's record. `now` stamps its start and the monotonic `clock` times it. `carried` is `carry()` of
 * the process that rebased before the wait and started this one, so the two write one line.
 */
function startLandingRecord({ now, clock, carried }) {
  const started = clock();
  const earlier = parseCarried(carried);
  const startedAt = earlier?.startedAt ?? new Date(now()).toISOString();
  const phases = { ...earlier?.phases };
  const open = new Set();
  const tallies = {};
  const elapsed = () => (earlier?.elapsedMs ?? 0) + clock() - started;
  const fields = {
    branch: null,
    base: null,
    head: null,
    stage: "before-wait",
    releaseConfirmed: null,
    speculativeReused: null,
    reusedChecks: null,
    remote: null,
    remoteFallback: null,
    tree: null,
    failedSteps: null,
    failedStep: null,
    failedGroupHash: null,
    errorPhase: null,
    checkMode: null,
  };

  /** Starts timing the phase `name`; the function it returns ends it. A phase that runs twice adds up. */
  const begin = (name) => {
    const from = clock();
    const end = () => {
      if (open.delete(end)) phases[name] = (phases[name] ?? 0) + clock() - from;
    };
    open.add(end);
    return end;
  };

  /** Adds a measured duration of zero or more to phase `name`, so a wait that took no time still counts as measured. */
  const measure = (name, ms) => {
    if (isTime(ms) && ms >= 0) phases[name] = (phases[name] ?? 0) + ms;
  };

  /** Adds a measured positive duration to phase `name`, ignoring zero, negative, or non-finite values. */
  const add = (name, ms) => {
    if (ms > 0) measure(name, ms);
  };

  // The phase each error was first thrown in, so an error caught while another unwinds does not rename its phase.
  const thrown = new Map();
  const attribute = (error, phase) => {
    if (!thrown.has(error)) thrown.set(error, phase);
  };

  const checkLoads = {};
  const pressure = (value) => (isTime(value) && value >= 0 && value <= 100 ? value : null);
  return {
    begin,
    add,
    measure,
    /** Milliseconds accumulated so far for phase `name` (including carried phases from before a rebase). */
    phase: (name) => phases[name] ?? 0,
    noteCheckLoad(checkClass, { arm, scoped, psiStart, psiEnd }) {
      if (!["turn", "speculative", "preWait"].includes(checkClass)) return;
      checkLoads[checkClass] = {
        arm: arm === "on" || arm === "off" ? arm : "ineligible",
        scoped: scoped === true,
        psiStart: pressure(psiStart),
        psiEnd: pressure(psiEnd),
      };
    },
    async time(name, run) {
      const end = begin(name);
      try {
        return await run();
      } catch (error) {
        attribute(error, name);
        throw error;
      } finally {
        end();
      }
    },
    /**
     * Fields `write` records; unset ones are null. `stage` "already-on-main" pushed nothing, `reusedChecks` names stages
     * an earlier pass covered, `remoteFallback` takes the reasons listed above, `conflictFiles`
     * repository-relative paths, `failedStep` and `failedGroupHash` the latest failure. `remote` never holds a host or path.
     */
    note: (values) => Object.assign(fields, values),
    /** Adds `count` to the `key` of tally `name` (TALLIES); anything else is dropped. */
    tally(name, key, count = 1) {
      if (!Object.hasOwn(TALLIES, name) || !TALLIES[name].includes(key)) return;
      if (!Number.isSafeInteger(count) || count < 0) return;
      const counts = (tallies[name] ??= Object.fromEntries(TALLIES[name].map((k) => [k, 0])));
      counts[key] += count;
    },
    /** Names `phase` as where `error` started, unless a phase inside it already threw it. */
    attribute,
    /** Takes `error`, which ended the landing, as its failure: its phase if a timed one threw it, else none. */
    failedWith: (error) => {
      fields.errorPhase = thrown.get(error) ?? null;
    },
    /** The failed step and failing-check hash `write` records for `status`. */
    failure: (status) => failureOf(status, fields),
    carry: () => JSON.stringify({ startedAt, elapsedMs: elapsed(), phases }),
    /**
     * Appends the line to `<gitDir()>/t3-landing/landings.jsonl`. One short append, so two landers' lines do not mix.
     * It never throws: a record must not change how a landing ends.
     */
    write(gitDir, status) {
      let file;
      try {
        for (const end of open) end();
        const {
          branch,
          base,
          head,
          stage,
          releaseConfirmed,
          speculativeReused,
          remote,
          tree,
          failedSteps,
          checkMode,
        } = fields;
        const record = {
          schema: SCHEMA,
          startedAt,
          branch,
          base,
          head,
          status,
          ...(fields.reviewedCommit !== undefined ? { reviewedCommit: fields.reviewedCommit } : {}),
          stage,
          releaseConfirmed,
          ...(typeof speculativeReused === "boolean" ? { speculativeReused } : {}),
          ...(typeof remote === "boolean" ? { remote } : {}),
          ...(REMOTE_FALLBACKS.includes(fields.remoteFallback)
            ? { remoteFallback: fields.remoteFallback }
            : {}),
          ...(fields.reusedChecks ? { reusedChecks: fields.reusedChecks } : {}),
          ...(typeof tree === "string" ? { tree } : {}),
          ...(fields.windowsResults?.length ? { windowsResults: fields.windowsResults } : {}),
          ...(windowsFailuresOf(fields.windowsFailures).length
            ? { windowsFailures: windowsFailuresOf(fields.windowsFailures) }
            : {}),
          ...(Object.keys(checkLoads).length > 0 ? { checkLoads } : {}),
          ...(Array.isArray(failedSteps) ? { failedSteps } : {}),
          ...failureOf(status, fields),
          ...(typeof checkMode === "string" ? { checkMode } : {}),
          ...(fields.conflictFiles?.length ? { conflictFiles: fields.conflictFiles } : {}),
          ...tallies,
          durationMs: Math.round(elapsed()),
          phases: Object.fromEntries(
            Object.entries(phases).map(([name, ms]) => [name, Math.round(ms)]),
          ),
        };
        file = path.join(gitDir(), RECORDS_FOLDER, RECORD_FILES[1]);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
      } catch (error) {
        warn("record the landing", error);
        return;
      }
      try {
        rotate(file);
      } catch (error) {
        warn("rotate the landing records", error);
      }
    },
  };
}

/**
 * The landings in the clone's Git folder `gitDir` whose check:changed run of `tree` against `base` failed a step, oldest
 * first. The tree, not the commit: each rebase onto the same main makes a new commit of the same code. A run that only
 * timed out, or failed outside check:changed's steps (an install), says nothing about the code.
 */
function failedChecksOf(gitDir, tree, base) {
  const failures = [];
  for (const name of RECORD_FILES) {
    let text;
    try {
      text = fs.readFileSync(path.join(gitDir, RECORDS_FOLDER, name), "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") warn(`read the landing records in ${name}`, error);
      continue;
    }
    for (const line of text.split("\n")) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        // The empty last line, or one a lander that died cut short.
        continue;
      }
      if (
        record?.tree === tree &&
        record.base === base &&
        record.status === "check-failed" &&
        Array.isArray(record.failedSteps) &&
        record.failedSteps.some(
          (step) =>
            typeof step?.name === "string" && step.name.length > 0 && step.outcome === "FAIL",
        )
      ) {
        failures.push(record);
      }
    }
  }
  return failures;
}

const passFile = (gitDir, tree, base, check) =>
  path.join(
    gitDir,
    RECORDS_FOLDER,
    PASSES_FOLDER,
    [tree, base, ...(check ? [check] : [])].join("."),
  );

/**
 * Notes that a landing's check passed for `tree` against `base`, and drops expired notes. Only landings write these,
 * since they check a private checkout. `check` names one other than check:changed, and `epoch` the cache audit's one
 * whose passes it may have replayed, or null. It never throws: without the note the next landing checks again.
 */
function recordLandingPass(gitDir, tree, base, { check, epoch }) {
  try {
    const file = passFile(gitDir(), tree, base, check);
    const folder = path.dirname(file);
    fs.mkdirSync(folder, { recursive: true });
    for (const name of fs.readdirSync(folder)) {
      const old = path.join(folder, name);
      const stat = fs.statSync(old, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > PASS_TTL_MS) fs.rmSync(old, { force: true });
    }
    // Written then renamed, so a reader never finds half of it.
    const temp = `${file}.${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify({ epoch }));
    fs.renameSync(temp, file);
  } catch (error) {
    warn("note the check's pass", error);
  }
}

/**
 * Whether a landing's check passed for `tree` against `base` within the last day, on cached passes no comparison has
 * found wrong since.
 */
function landingPassed(gitDir, tree, base, check) {
  try {
    const file = passFile(gitDir(), tree, base, check);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat === undefined || Date.now() - stat.mtimeMs > PASS_TTL_MS) return false;
    const text = fs.readFileSync(file, "utf8");
    // An empty note names no epoch.
    return text !== "" && passCounts(auditDirectory(gitDir()), JSON.parse(text).epoch);
  } catch (error) {
    warn("read the earlier passes", error);
    return false;
  }
}

module.exports = {
  FAILED_STEPS,
  REMOTE_FALLBACKS,
  STATUS_STEPS,
  checkFailureOf,
  checkStepKind,
  failedChecksOf,
  landingPassed,
  recordLandingPass,
  startLandingRecord,
};
