// @effect-diagnostics nodeBuiltinImport:off - hashes inputs with node:crypto, sizes the budget with node:os, holds its slots with node:sqlite, and resolves test imports with node:path.
// Runs CI's fast checks for this branch's changes: format and lint of the
// changed files, knip, generated GraphQL operations, typecheck of the affected
// packages and their dependents, the test files beside the changed files,
// those that import them directly or through test-support code and those
// beside the production files that import them, and the cross-file checks
// those miss (agent context budget, React Compiler coverage of the changed
// client files).
// A dependency change also gets the unused-patch install check below. CI still
// runs the full test suites and the jobs listed in the summary; the fork's CI
// does not, so these tests are the last ones a change meets before main.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --concurrency 1  run the steps one at a time
//   vp run check:changed --suites apps/web --suites apps/server
//                                         run those packages' full suites on the same budget
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, which every run in this repository's worktrees shares,
// and each prints its output when it finishes. A step's timeout counts from
// when it gets its slot; a step running past it is killed with its process
// group, or its process tree on Windows, and reported as TIMEOUT. Test groups
// run against a private copy of the shared cache. When the step ends (pass,
// fail, timeout, or interrupt), it publishes passes if its inputs still match.
// A killed coordinator leaves the shared cache with its existing results.
// A matching whole-run pass reuses its summary after validating those groups.
// Each pass records the tree it checked, and the pre-push hook refuses a push
// to main without one.
import * as NodeCrypto from "node:crypto";
import { readServerDurations, shardFiles } from "./lib/server-test-durations.ts";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import { machineBudgetSlots, readMachineCheckPolicy } from "@t3tools/shared/machineCheckPolicy";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  hostCapabilitiesEnv,
  probeHostCapabilities,
} from "@t3tools/shared/testing/hostCapabilityProbe";
import { endingWindowsTrees } from "@t3tools/shared/windowsProcessTree";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { MinimatchOptions } from "minimatch";

import {
  alternateObjectDirectory,
  expireFailedTrees,
  recordPass,
  retainFailedTree,
  sweepStaleTempDirs,
  type CheckedRun,
  type CheckedTests,
  workingTree,
} from "../.github/scripts/check-changed-receipt.cjs";
import { REAL_HISTORY_ENV } from "../.github/scripts/git-history.cjs";
import { GIT_CALL_TIMEOUT_MS } from "../.github/scripts/git-limits.cjs";
import { decide, hasManifestTestScript, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import {
  FAILURE_MARKER,
  formatTestFailureMarker,
  parseTestFailures,
} from "../.github/scripts/check-test-failures.cjs";
import { awakeNow } from "../.github/scripts/awake-clock.cjs";
import { TURN_MAX_MS } from "../.github/scripts/worktree-lock.cjs";
import { vitePlusCommand } from "./check-changed-command.ts";
import {
  AUDIT_COMMAND,
  auditAlerts,
  auditDirectory,
  type CachedClaim,
  passCounts,
  readCacheAudit,
  startCacheAudit,
  whyUncached,
  type UncachedResult,
} from "./lib/cache-audit.ts";
import {
  CANARY_TEST,
  canaryInputs,
  type CanaryRun,
  compareCachedPasses,
  runCacheCanary,
  type UncachedAttempt,
} from "./lib/compare-cached-passes.ts";
import {
  checkoutCache,
  copyCache,
  listedCheckouts,
  recordedGroups,
  replayedChecks,
  splitVerboseRun,
} from "./lib/cache-records.ts";
import { changedWebScenarios, isComparedForScenarios } from "./lib/changed-scenarios.ts";
import {
  isRepositoryCommandManifest,
  isRepositoryCommandSource,
} from "./lib/repository-command-source.ts";
import {
  ARGUMENT_CHARACTERS,
  CANARY_FOLDER_ENV,
  cachedTestTasks,
  CHANGED_TEST_GROUP_SIZE,
  changedTestRequestEnv,
  changedTestRuntime,
  countTestGroups,
  EDITED_TEST,
  gitEnvironment,
  gitEnvironmentChanges,
  type GitEnvironment,
  gitPaths,
  GROUP_TIME_MARKER,
  hostUncachedTests,
  machineBashTests,
  installFingerprint,
  isFileAt,
  isReferenceRepoPath,
  isTestFile,
  KNIP_CHECK_PASSES,
  MAX_SERVER_CHAINS,
  nameKey,
  replayableGroups,
  RETRIED_TEST_MARKER,
  shareTestSlots,
  TEST_FILE,
  TEST_FILES_MARKER,
  TEST_STEP_PREFIX,
  testGroupTask,
  type TestFileResult,
  unlessAbsent,
} from "./lib/cached-tests.ts";
import {
  isErasedTypeEditCandidate,
  isProvablyErasedTypeEdit,
  parseModifiedRegularFiles,
} from "./lib/erased-type-edit.ts";
import {
  PACKAGE_IMPORT,
  RELATIVE_REFERENCE,
  importResolver,
  type ImportedPackage,
} from "./lib/import-targets.ts";
import {
  ensureSqliteHeader,
  isSqliteBusy,
  isSqliteNotADb,
  stageTestCache,
  testCachePartition,
} from "./lib/staged-test-cache.ts";
import { groupFiles, groupName } from "./lib/test-groups.ts";

const GiB = 1024 ** 3;
// The audit runs every test uncached beside the machine's other checks, and no landing waits for it.
const AUDIT_TEST_SECONDS = 8 * 60 * 60;
// The number of files does not tell how long a test step takes: on a loaded machine a few heavy ones outlast any
// per-file allowance, and a timeout fails the run with no failing test. So a run before a review gets what a landing
// gives its own (CHECK_CHANGED_TEST_STEP_MAX), both from TURN_MAX_MS.
export const testStepTimeoutSeconds = (
  timeout: Option.Option<number>,
  budget: Option.Option<number>,
) =>
  Option.getOrElse(
    Option.orElse(timeout, () => budget),
    () => Math.floor(TURN_MAX_MS / 1000),
  );

export const argumentBatches = (
  items: ReadonlyArray<string>,
  limit = ARGUMENT_CHARACTERS,
): Array<Array<string>> => {
  const batches: Array<Array<string>> = [];
  let length = 0;
  for (const item of items) {
    const last = batches.at(-1);
    if (last && length + item.length + 1 <= limit) {
      last.push(item);
      length += item.length + 1;
    } else {
      batches.push([item]);
      length = item.length + 1;
    }
  }
  return batches;
};

// An endpoint security agent on some Macs kills a process whose working directory and last
// argument together pass 1 KiB, so the test-name pattern, which grows with each changed file,
// goes before the test files.
export const compilerCoverageArgs = (tests: ReadonlyArray<string>, pattern: string) => [
  "test",
  "run",
  "--maxWorkers",
  "1",
  "-t",
  pattern,
  ...tests,
];

const batched = <S>(
  items: ReadonlyArray<string>,
  step: (batch: Array<string>, part: string) => S,
) => {
  const batches = argumentBatches(items);
  return batches.map((batch, index) =>
    step(batch, batches.length > 1 ? ` ${index + 1}/${batches.length}` : ""),
  );
};

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  machineBudgetSlots(cores, availableBytes);

// Every run on the machine shares one slot-file set sized by the host's check policy or total
// host hardware, independent of a calling process's CPU affinity, cgroup memory, or --concurrency.
export const hostSlotBudget = (cores: number, totalBytes: number, policyMaxWorkers?: number) =>
  policyMaxWorkers !== undefined
    ? Math.max(1, policyMaxWorkers)
    : machineBudgetSlots(cores, totalBytes);

// Another run frees its slots without telling this one, so a run that found none looks again this often.
const SLOT_POLL_INTERVAL = "1 second";
const CHECK_METRICS_FILE_ENV = "CHECK_CHANGED_METRICS_FILE";
const CHECK_FAIL_FAST_ENV = "CHECK_CHANGED_FAIL_FAST";
const CHECK_PROMOTION_FILE_ENV = "CHECK_CHANGED_PROMOTION_FILE";
const CHECK_SLOT_BUDGET_ENV = "CHECK_CHANGED_SLOT_BUDGET";
const CHECK_SLOT_PRIORITY_ENV = "CHECK_CHANGED_SLOT_PRIORITY";
// Every variable that is this run's own, in upper case.
export const RUN_SCOPED_ENV: ReadonlyArray<string> = [
  CHECK_METRICS_FILE_ENV,
  CHECK_FAIL_FAST_ENV,
  CHECK_PROMOTION_FILE_ENV,
  CHECK_SLOT_BUDGET_ENV,
  CHECK_SLOT_PRIORITY_ENV,
  "T3_WINDOWS_CHECK_PART",
  "T3_WINDOWS_CHECK_TESTS",
];
const CHECK_METRICS_SCHEMA = 1;

// Unsets run-scoped control vars (in any case variant) in spawned child environments so per-run
// paths or landing flags never leak into nested `vp run --cache` keys, tests, or child checks.
const clearMetricsEnv = (
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = {
    [CHECK_METRICS_FILE_ENV]: undefined,
    [CHECK_FAIL_FAST_ENV]: undefined,
    [CHECK_PROMOTION_FILE_ENV]: undefined,
    [CHECK_SLOT_BUDGET_ENV]: undefined,
    [CHECK_SLOT_PRIORITY_ENV]: undefined,
  };
  for (const key of Object.keys(source)) {
    if (RUN_SCOPED_ENV.includes(key.toUpperCase())) env[key] = undefined;
  }
  return env;
};

// Monotonic tie-breaker when multiple sharedBudget instances enqueue at the same millisecond
// inside one process (for example, concurrent runs under TestClock).
let nextWaiterSequence = 0;

const WAITER_MARKER_PREFIX = "waiter-";
const PRIORITY_WAITER_MARKER_PREFIX = "priority-wait-";
const WAITER_MARKER_PATTERN = /^waiter-(\d+)-(\d+)-(\d+)\.sqlite$/;

interface WaiterMarkerKey {
  readonly name: string;
  readonly timestamp: number;
  readonly pid: number;
  readonly sequence: number;
}

const parseWaiterMarker = (name: string): WaiterMarkerKey | undefined => {
  const match = WAITER_MARKER_PATTERN.exec(name);
  if (!match) return undefined;
  return {
    name,
    timestamp: Number(match[1]),
    pid: Number(match[2]),
    sequence: Number(match[3]),
  };
};

const compareWaiterMarker = (left: WaiterMarkerKey, right: WaiterMarkerKey) =>
  left.timestamp - right.timestamp ||
  left.pid - right.pid ||
  left.sequence - right.sequence ||
  (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

const monotonicMs = Clock.monotonicTimeNanos.pipe(Effect.map((nanos) => Number(nanos) / 1e6));

// Every run sharing `directory` draws from this budget. A slot is an open exclusive
// transaction on its file, which the OS releases when the process exits, killed or not.
// Open the files only through SQLite: closing any other handle drops this process's lock.
const sharedBudget = (
  directory: string,
  size: number,
  startsUnderTurn: boolean,
  platform: NodeJS.Platform,
  prioritySlots: boolean,
) => {
  let landing = startsUnderTurn;
  const priority = startsUnderTurn || prioritySlots;
  const files = Array.from({ length: size }, (_, index) =>
    NodePath.join(directory, `slot-${index}.sqlite`),
  );
  // Held by the one step on the machine that runs without a slot: a server typecheck alone takes 3 to 5 GB.
  const earlyFile = NodePath.join(directory, "early.sqlite");
  let holding = 0;
  let hadSlot = false;
  let announced = false;
  let waitReason = "";
  let totalSlotWaitMs = 0;
  let turnSlotWaitMs = 0;
  let waitStartedAt: number | undefined;
  // Completed when this run frees slots, so its next step starts without waiting for a poll.
  let freed = Deferred.makeUnsafe<void>();

  const startWait = monotonicMs.pipe(
    Effect.map((now) => {
      if (holding === 0 && waitStartedAt === undefined) {
        waitStartedAt = now;
      }
    }),
  );

  const countWait = (now: number) => {
    if (waitStartedAt === undefined) return;
    const elapsed = now - waitStartedAt;
    totalSlotWaitMs += elapsed;
    if (landing) turnSlotWaitMs += elapsed;
  };
  const flushWait = monotonicMs.pipe(
    Effect.map((now) => {
      countWait(now);
      waitStartedAt = undefined;
    }),
  );

  const release = Effect.fn("checkChanged.releaseSlots")(function* (
    held: ReadonlyArray<NodeSqlite.DatabaseSync>,
  ) {
    // Closing rolls back the open transaction, which releases the slot.
    for (const db of held) db.close();
    holding -= held.length;
    const waiting = freed;
    freed = Deferred.makeUnsafe<void>();
    yield* Deferred.succeed(waiting, undefined);
  });

  // A landing run (the one holding main's landing turn, .github/scripts/landing-turn.cjs) holds a marker file's
  // transaction from before its first slot until `close`; other runs start no step meanwhile, so its
  // load-sensitive tests get the machine. The OS drops the marker with its process, so a crashed landing blocks nobody.
  const markerPrefix = "landing-wait-";
  const markerFile = NodePath.join(directory, `${markerPrefix}${process.pid}.sqlite`);
  const isSqliteCantOpen = (cause: unknown) =>
    cause instanceof Error && "errcode" in cause && cause.errcode === 14;
  let marker: NodeSqlite.DatabaseSync | undefined;
  // Each waiting non-landing run holds a FIFO waiter marker so an active run releasing a slot
  // between steps, or a later-arriving run, cannot jump ahead of older waiting runs.
  let waiter:
    | { readonly key: WaiterMarkerKey; readonly file: string; readonly db: NodeSqlite.DatabaseSync }
    | undefined;
  let waiterTicket: { readonly key: WaiterMarkerKey; readonly file: string } | undefined;
  // False when Windows keeps the file: another run has it open.
  const removeMarker = (file: string) => {
    try {
      NodeFS.rmSync(file, { force: true });
      return true;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (platform === "win32" && (code === "EBUSY" || code === "EPERM")) return false;
      throw cause;
    }
  };
  const NOTADB_WARN_THRESHOLD = 3;
  const notADbPolls = new Map<string, number>();
  const warnedNotADb = new Set<string>();
  /** True when another live process holds an exclusive transaction on `file`; removes stale markers. */
  const probeMarkerLive = (file: string) => {
    let db: NodeSqlite.DatabaseSync;
    try {
      db = new NodeSqlite.DatabaseSync(file);
    } catch (cause) {
      if (isSqliteCantOpen(cause)) return false;
      if (isSqliteNotADb(cause)) return true;
      throw cause;
    }
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    } catch (cause) {
      db.close();
      if (isSqliteBusy(cause) || isSqliteNotADb(cause)) return true;
      throw cause;
    }
    // Nobody held it: a stale marker left behind by an exited process. Remove it while still locked,
    // so a process reopening the name meanwhile fails its lock and retries; Windows cannot remove an open file.
    if (platform !== "win32") removeMarker(file);
    db.close();
    // Kept on Windows only when another process opened it again since the close.
    return platform === "win32" && !removeMarker(file);
  };
  /** False while a landing run has yet to hold its marker; true for every other run. */
  const markLanding = () => {
    if (!landing || marker) return true;
    let db: NodeSqlite.DatabaseSync;
    try {
      db = new NodeSqlite.DatabaseSync(markerFile);
    } catch (cause) {
      if (isSqliteCantOpen(cause) || isSqliteNotADb(cause)) return false;
      throw cause;
    }
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    } catch (cause) {
      db.close();
      // Another run's stale-marker check holds it for a moment, or its empty header is still syncing.
      if (isSqliteBusy(cause) || isSqliteNotADb(cause)) return false;
      throw cause;
    }
    // That check may have removed the file before this lock; a lock on a removed file holds nobody back.
    if (!NodeFS.existsSync(markerFile)) {
      db.close();
      return false;
    }
    marker = db;
    return true;
  };
  const unmarkLanding = () => {
    if (!marker) return;
    marker.close();
    marker = undefined;
    // On Windows, unlinking a marker while another run probes it fails with EPERM or EBUSY;
    // its transaction is already closed, so a later probe removes it once the handle closes.
    removeMarker(markerFile);
  };
  /** Acquires a waiter marker for a non-landing run that is waiting with zero held slots. */
  const markWaiter = (now: number) => {
    if (landing || waiter) return true;
    if (waiterTicket === undefined) {
      const sequence = ++nextWaiterSequence;
      const timestamp = Math.max(0, Math.floor(now));
      const prefix = priority ? PRIORITY_WAITER_MARKER_PREFIX : WAITER_MARKER_PREFIX;
      const name = `${prefix}${String(timestamp).padStart(16, "0")}-${String(process.pid).padStart(10, "0")}-${String(sequence).padStart(6, "0")}.sqlite`;
      waiterTicket = {
        key: { name, timestamp, pid: process.pid, sequence },
        file: NodePath.join(directory, name),
      };
    }
    let db: NodeSqlite.DatabaseSync;
    try {
      db = new NodeSqlite.DatabaseSync(waiterTicket.file);
    } catch (cause) {
      if (isSqliteCantOpen(cause) || isSqliteNotADb(cause)) return false;
      throw cause;
    }
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
      ensureSqliteHeader(db, waiterTicket.file);
    } catch (cause) {
      db.close();
      if (isSqliteBusy(cause) || isSqliteNotADb(cause)) return false;
      throw cause;
    }
    // A concurrent stale-marker probe may have removed the file during ensureSqliteHeader's COMMIT window.
    if (!NodeFS.existsSync(waiterTicket.file)) {
      db.close();
      return false;
    }
    waiter = { ...waiterTicket, db };
    return true;
  };
  const unmarkWaiter = () => {
    const current = waiter;
    waiter = undefined;
    waiterTicket = undefined;
    if (!current) return;
    current.db.close();
    removeMarker(current.file);
  };
  const landingWaits = () =>
    NodeFS.readdirSync(directory)
      // A held marker's -journal file is not a database.
      .filter((name) => name.startsWith(markerPrefix) && name.endsWith(".sqlite"))
      .some((name) => probeMarkerLive(NodePath.join(directory, name)));
  const priorityWaits = () =>
    NodeFS.readdirSync(directory)
      .filter((name) => name.startsWith(PRIORITY_WAITER_MARKER_PREFIX) && name.endsWith(".sqlite"))
      .some((name) => probeMarkerLive(NodePath.join(directory, name)));
  const olderWaiterExists = () => {
    const self = waiter?.key;
    const candidates = NodeFS.readdirSync(directory)
      .flatMap((name) => {
        const parsed = parseWaiterMarker(name);
        if (parsed === undefined) return [];
        if (self !== undefined && compareWaiterMarker(parsed, self) >= 0) return [];
        return [parsed];
      })
      .toSorted(compareWaiterMarker);
    return candidates.some((entry) => probeMarkerLive(NodePath.join(directory, entry.name)));
  };

  /** The open handle that holds `file`, or why there is none. */
  const tryLock = (file: string): NodeSqlite.DatabaseSync | "busy" | "notADb" => {
    let db: NodeSqlite.DatabaseSync | undefined;
    try {
      db = new NodeSqlite.DatabaseSync(file);
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
      ensureSqliteHeader(db, file);
      return db;
    } catch (cause) {
      db?.close();
      if (isSqliteBusy(cause)) return "busy";
      if (isSqliteNotADb(cause)) return "notADb";
      throw cause;
    }
  };

  const lockFree = (max: number) =>
    Effect.try({
      try: () => {
        const held: Array<NodeSqlite.DatabaseSync> = [];
        const warnNotADb: Array<string> = [];
        waitReason = landing
          ? ""
          : landingWaits()
            ? "landing turn"
            : !priority && priorityWaits()
              ? "priority run"
              : !priority && olderWaiterExists()
                ? "earlier waiter"
                : "";
        if (waitReason) return { held, warnNotADb };
        try {
          for (const file of files) {
            if (held.length === max) break;
            const db = tryLock(file);
            if (db !== "notADb") {
              notADbPolls.delete(file);
              if (db !== "busy") held.push(db);
              continue;
            }
            // On macOS under load, a live holder's 0-byte slot file + hot journal can surface
            // as SQLITE_NOTADB (26). Never unlink a potentially held lock; treat it as busy.
            const count = (notADbPolls.get(file) ?? 0) + 1;
            notADbPolls.set(file, count);
            if (count >= NOTADB_WARN_THRESHOLD && !warnedNotADb.has(file)) {
              warnedNotADb.add(file);
              warnNotADb.push(NodePath.basename(file));
            }
          }
        } catch (cause) {
          for (const db of held) db.close();
          throw cause;
        }
        holding += held.length;
        if (held.length) hadSlot = true;
        else waitReason = "free slot";
        return { held, warnNotADb };
      },
      catch: (cause) =>
        `check:changed: cannot take a budget slot in ${directory}: ${String(cause)}`,
    });

  /** Waits for a free slot, then holds as many free ones as it can, up to `max`, until the scope closes. */
  const take = Effect.fnUntraced(function* (max: number) {
    return yield* Effect.gen(function* () {
      for (;;) {
        // A landing starts no step unmarked.
        if (!(yield* Effect.try({ try: markLanding, catch: String }))) {
          waitReason = "landing marker";
          if (holding === 0) yield* startWait;
          yield* Effect.sleep(SLOT_POLL_INTERVAL);
          continue;
        }
        const signal = freed;
        const { held, warnNotADb } = yield* Effect.uninterruptible(
          lockFree(max).pipe(
            Effect.tap(({ held }) =>
              held.length > 0
                ? Effect.addFinalizer(() => release(held)).pipe(
                    Effect.andThen(Effect.sync(unmarkWaiter)),
                  )
                : Effect.void,
            ),
          ),
        );
        for (const slotName of warnNotADb) {
          yield* Console.warn(
            `check:changed: budget slot ${slotName} in ${directory} returned SQLITE_NOTADB across ${NOTADB_WARN_THRESHOLD} polls; treating as busy while waiting. If this persists with no other check:changed runs active, remove ${NodePath.join(directory, slotName)}.`,
          );
        }
        if (held.length > 0) {
          yield* flushWait;
          return held.length;
        }
        if (holding === 0) {
          const now = yield* Clock.currentTimeMillis;
          yield* Effect.try({ try: () => markWaiter(now), catch: String });
          yield* startWait;
          if (!announced) {
            announced = true;
            yield* Console.log(`check:changed: waiting for ${waitReason}.`);
          }
        }
        yield* Effect.timeoutOrElse(Deferred.await(signal), {
          duration: SLOT_POLL_INTERVAL,
          orElse: () => Effect.void,
        });
      }
    }).pipe(Effect.ensuring(flushWait.pipe(Effect.andThen(Effect.sync(unmarkWaiter)))));
  });
  // Open until this run has had a slot, and never beside another run's landing.
  const lockEarly = () => {
    if (hadSlot || (!landing && landingWaits())) return undefined;
    const db = tryLock(earlyFile);
    return typeof db === "string" ? undefined : db;
  };
  /** Lets one step run without a slot until the scope closes. It never ends once the run has had a slot, so race it. */
  const takeEarly = Effect.gen(function* () {
    for (;;) {
      const held = yield* Effect.uninterruptible(
        Effect.try({
          try: lockEarly,
          catch: (cause) => `check:changed: cannot take ${earlyFile}: ${String(cause)}`,
        }).pipe(
          Effect.tap((db) =>
            db ? Effect.addFinalizer(() => Effect.sync(() => db.close())) : Effect.void,
          ),
        ),
      );
      if (held) return;
      yield* Effect.sleep(SLOT_POLL_INTERVAL);
    }
  });
  /** The landing turn reached this running check: its steps now wait for no other run, and no other run starts one. */
  const promote = Effect.gen(function* () {
    const now = yield* monotonicMs;
    countWait(now);
    if (waitStartedAt !== undefined) waitStartedAt = now;
    landing = true;
    // Marked here, not at the next step: every step may hold its slots already.
    while (!(yield* Effect.try({ try: markLanding, catch: String }))) {
      yield* Effect.sleep(SLOT_POLL_INTERVAL);
    }
    unmarkWaiter();
  });
  const close = () => {
    try {
      unmarkLanding();
    } finally {
      unmarkWaiter();
    }
  };
  return {
    take,
    takeEarly,
    hadSlot: () => hadSlot,
    promote,
    close,
    flushWait,
    waitReason: () => waitReason,
    slotWaitMs: () => totalSlotWaitMs,
    /** The part of `slotWaitMs` waited under the landing turn; undefined for a run the turn never reached. */
    turnSlotWaitMs: () => (landing ? turnSlotWaitMs : undefined),
  };
};

export type Outcome = "pass" | "FAIL" | "TIMEOUT" | "STOPPED";

// Not traced: it only waits. On macOS and Windows a timer counts the time asleep, so one long timer would end on
// the first wake past it. Each tick counts as a second however late it fires: a sleep costs one.
const awakeSeconds = Effect.fnUntraced(function* (seconds: number) {
  for (let second = 0; second < seconds; second++) yield* Effect.sleep("1 second");
});

/** `None` once `effect` has run for `seconds` of the machine's time awake, and is interrupted. */
const awakeTimeoutOption = <A, E, R>(effect: Effect.Effect<A, E, R>, seconds: number) =>
  Effect.raceFirst(Effect.asSome(effect), Effect.as(awakeSeconds(seconds), Option.none<A>()));

const withStatus = <A, E, R>(work: Effect.Effect<A, E, R>, describe: (now: number) => string) => {
  const report = (state: string) =>
    monotonicMs.pipe(
      Effect.flatMap((now) =>
        Console.log(
          `check:changed ${state}: ${describe(now)}`.replace(/[\r\n]/g, " ").slice(0, 1024),
        ),
      ),
    );
  return Effect.raceFirst(
    work,
    Effect.forever(Effect.sleep("1 minute").pipe(Effect.andThen(report("running")))),
  ).pipe(Effect.onInterrupt(() => report("interrupted")));
};

const DEFAULT_STEP_SECONDS = 900;
export const prepare = Effect.fn("checkChanged.prepare")(function* <A, E, R>(
  name: string,
  work: Effect.Effect<A, E, R>,
  seconds = DEFAULT_STEP_SECONDS,
) {
  const start = yield* monotonicMs;
  const result = yield* withStatus(
    awakeTimeoutOption(work, seconds),
    (now) => `${name} ${Math.floor((now - start) / 1000)}s/${seconds}s`,
  );
  if (Option.isNone(result))
    return yield* Effect.fail(`check:changed: TIMEOUT preparing ${name} after ${seconds}s`);
  return result.value;
});

export const noticingSleep = Effect.fn("checkChanged.noticingSleep")(function* <
  A extends {
    readonly ok: boolean;
  },
  E,
  R,
>(effect: Effect.Effect<A, E, R>, readAwakeMs: () => number) {
  const awake = Effect.try({ try: readAwakeMs, catch: String }).pipe(Effect.option);
  const startAwake = yield* awake;
  // On macOS and Windows the monotonic clock counts sleep where the awake clock does not, and no time sync steps it as
  // it does the wall clock. On Linux both stop in a suspend, as the tests' timers do, so a suspend times out no test.
  const startMonotonic = yield* Clock.monotonicTimeNanos;
  const result = yield* effect;
  if (result.ok || Option.isNone(startAwake)) return { ...result, slept: false };
  const endAwake = yield* awake;
  const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - startMonotonic) / 1e6;
  // Allow for the cost and resolution of sampling two independent clocks.
  const slept = Option.isSome(endAwake) && elapsedMs - (endAwake.value - startAwake.value) > 1000;
  return { ...result, slept };
});

export const SLOW_TEST_MARKER = "__T3_SLOW_TEST__=";

export interface SlowPassingTest {
  readonly file: string;
  readonly name: string;
  readonly durationMs: number;
  readonly timeoutMs: number;
}

const ANSI_CSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

const SlowPassingTestSchema = Schema.Struct({
  file: Schema.String,
  name: Schema.String,
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  timeoutMs: Schema.Finite.check(Schema.isGreaterThan(0)),
});
const decodeSlowPassingTest = Schema.decodeUnknownOption(
  Schema.fromJsonString(SlowPassingTestSchema),
);
const decodeOutputMarker = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const namesFile = Schema.is(Schema.Struct({ file: Schema.String }));

function extractOutputMarkers<A>(
  output: string,
  marker: string,
  decode: (payload: string) => Option.Option<A>,
) {
  const entries: Array<A> = [];
  if (!output.includes(marker)) return { entries, cleanedOutput: output };
  const keptLines = output.split(/\r?\n/).filter((line) => {
    const stripped = line.replace(ANSI_CSI_PATTERN, "");
    const index = stripped.indexOf(marker);
    if (index < 0) return true;
    const parsed = decode(stripped.slice(index + marker.length).trim());
    if (Option.isNone(parsed)) return true;
    entries.push(parsed.value);
    return false;
  });
  return { entries, cleanedOutput: keptLines.join("\n") };
}

export const extractSlowPassingTests = (
  output: string,
): { readonly tests: ReadonlyArray<SlowPassingTest>; readonly cleanedOutput: string } => {
  const { entries, cleanedOutput } = extractOutputMarkers(
    output,
    SLOW_TEST_MARKER,
    decodeSlowPassingTest,
  );
  const byKey = new Map(entries.map((test) => [`${test.file}\0${test.name}`, test]));
  const tests = [...byKey.values()].toSorted(
    (left, right) =>
      right.durationMs / right.timeoutMs - left.durationMs / left.timeoutMs ||
      right.durationMs - left.durationMs ||
      left.file.localeCompare(right.file) ||
      left.name.localeCompare(right.name),
  );
  return { tests, cleanedOutput };
};

const decodeTestFileResults = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Literals(["passed", "skipped", "excluded"])),
  ),
);
const LEAST_COVERED_FIRST: ReadonlyArray<TestFileResult> = ["excluded", "skipped", "passed"];

/**
 * What the test step's groups report of the `selected` files. A test can print a marker too, so of several
 * results for a file the least covered one counts, and a file no group reports is in neither list.
 */
export const extractCheckedTests = (
  output: string,
  selected: ReadonlyArray<string>,
): { readonly checkedTests: CheckedTests; readonly cleanedOutput: string } => {
  const { entries, cleanedOutput } = extractOutputMarkers(
    output,
    TEST_FILES_MARKER,
    decodeTestFileResults,
  );
  const reported = new Map<string, Set<TestFileResult>>();
  for (const [file, result] of entries.flatMap((entry) => Object.entries(entry))) {
    reported.set(file, (reported.get(file) ?? new Set()).add(result));
  }
  const ended = (result: TestFileResult) =>
    selected
      .filter((file) => {
        const results = reported.get(file);
        return LEAST_COVERED_FIRST.find((candidate) => results?.has(candidate)) === result;
      })
      .toSorted();
  return {
    checkedTests: { passed: ended("passed"), skipped: ended("skipped") },
    cleanedOutput,
  };
};

const decodeRetriedTest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

/** The summary's lines for test files their group ran a second time. */
export const extractRetriedTests = (output: string) => {
  const { entries, cleanedOutput } = extractOutputMarkers(
    output,
    RETRIED_TEST_MARKER,
    decodeRetriedTest,
  );
  const note = [...new Set(entries)]
    .toSorted()
    .map((file) => `ran a second time, as nothing started it in time at first: ${file}`);
  return { note, cleanedOutput };
};

const formatSlowTestDuration = (ms: number) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;

export const formatSlowPassingTestsSummary = (
  tests: ReadonlyArray<SlowPassingTest>,
): ReadonlyArray<string> => {
  if (tests.length === 0) return [];
  return [
    "  slow passing tests (>25% of timeout; test at a lower layer or make the case cheaper):",
    ...tests.map((test) => {
      const percent = Math.round((test.durationMs / test.timeoutMs) * 100);
      return `    ${test.file} :: ${test.name} (${formatSlowTestDuration(test.durationMs)} / ${formatSlowTestDuration(test.timeoutMs)}, ${percent}%)`;
    }),
  ];
};

export interface Step<R> {
  readonly name: string;
  // Gets the number of budget slots the step holds, which is how many workers it may run.
  // Reports each piece of output through `collect` as it arrives, so a step killed at its timeout still has it.
  readonly run: (
    slots: number,
    collect: (chunk: string) => void,
  ) => Effect.Effect<
    {
      readonly ok: boolean;
      readonly output: string;
      readonly note?: ReadonlyArray<string>;
      readonly slowTests?: ReadonlyArray<SlowPassingTest>;
      readonly checkedRun?: CheckedRun;
    },
    never,
    R
  >;
  // The most workers the step can run in parallel. It keeps the slots it starts with, so it first waits for the
  // steps of its own run that hold them, then takes those no other run holds: one is enough to start.
  readonly workers?: number;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
  // Slow test or suite step: stopped immediately when any fast static check ends FAIL or TIMEOUT.
  readonly slowTest?: boolean;
  // Cheap enough to run on no slot (`run` then gets 0) while the run waits for its first one, so the error it
  // finds ends the run there and not after the wait.
  readonly early?: boolean;
  // Replaces the run's timeout for a step whose work grows with its input.
  readonly timeoutSeconds?: number;
  // The setting that gives the step its timeout, named when the timeout kills it.
  readonly limitSource?: string;
}

// node --test runs each file in its own process, so a batch holds a slot for each file it runs at once.
// Marking it serial keeps it ahead of the Vitest step without starving Vitest of slots or starting it
// before a fast node:test failure stops the rest.
export const nodeTestSteps = <R>(
  files: ReadonlyArray<string>,
  limit: Pick<Step<R>, "timeoutSeconds" | "limitSource">,
  run: (batch: ReadonlyArray<string>) => Step<R>["run"],
): Array<Step<R>> =>
  batched(files, (batch, part) => ({
    name: `node --test (${batch.length} files)${part}`,
    workers: batch.length,
    serial: true,
    slowTest: true,
    ...limit,
    run: run(batch),
  }));

// Interrupting a step closes its process scopes, killing its process group (or tree on Windows).
// The first FAIL or TIMEOUT stops every remaining step under the landing turn, and in any run that has had no slot yet.
// Otherwise a failing static check (or a failing slowTest step under failFast) stops pending or in-flight
// slowTest steps while static checks still finish.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    // Host-level slot-file pool ceiling shared by all runs using `slotDirectory`; defaults to `concurrency`.
    readonly slotBudget?: number;
    readonly maxWorkers?: number;
    readonly timeoutSeconds: number;
    readonly limitSource?: string;
    // An existing directory holding the machine's budget slots; every run given the same one shares them.
    readonly slotDirectory: string;
    // Set for the run that holds main's landing turn: other runs start no step until it ends,
    // and its first failing step stops the rest.
    readonly landing?: boolean;
    // Prioritizes this run's slot waits ahead of ordinary waiters (behind landing turns) without
    // holding a marker while running or enabling landing fail-fast.
    readonly prioritySlots?: boolean;
    // The landing command creates this file when its turn reaches a check that already runs. From then on
    // the run takes slots as `landing` does; how it stops after a failure stays as it started.
    readonly promotionFile?: string | undefined;
    // Stops remaining slowTest steps on the first slowTest FAIL or TIMEOUT without claiming
    // landing-turn slot priority or interrupting static checks.
    readonly failFast?: boolean;
    // Called once when the run ends with cumulative milliseconds waited while holding zero slots, and
    // how many of them passed under the landing turn when the run had it.
    readonly onSlotWaitMs?: (ms: number, underTurnMs: number | undefined) => void;
    readonly onStep?: RecordStep;
  },
) {
  const stopped = yield* Deferred.make<void>();
  const slowStopped = yield* Deferred.make<void>();
  let slowStopCause: { readonly name: string; readonly outcome: "FAIL" | "TIMEOUT" } | undefined;
  const failFast = (options.landing ?? false) || (options.failFast ?? false);
  const slotBudget = Math.max(1, options.slotBudget ?? options.concurrency);
  const maxWorkers = Math.max(
    1,
    Math.min(options.concurrency, slotBudget, options.maxWorkers ?? Infinity),
  );
  const budget = sharedBudget(
    options.slotDirectory,
    slotBudget,
    options.landing ?? false,
    yield* HostProcess.Platform,
    options.prioritySlots ?? false,
  );
  // Steps claim budget one at a time, in order, so a step later in the list
  // never starts ahead of one still waiting for a slot.
  const admission = yield* Semaphore.make(1);
  const running = new Map<Step<R>, { started: number; slots: number }>();
  const pending = new Set(steps);
  let waiting: Step<R> | undefined;
  const statusLine = (now: number) => {
    const active = [...running].map(
      ([step, { started, slots }]) =>
        `${step.name} ${Math.floor((now - started) / 1000)}s/${step.timeoutSeconds ?? options.timeoutSeconds}s ${slots} slots`,
    );
    if (waiting)
      active.push(`${waiting.name} waiting for ${budget.waitReason() || "worker capacity"}`);
    else if (pending.size) active.push(`${pending.size} queued for serial execution`);
    return active.join(", ");
  };
  const workerLimit = yield* Semaphore.make(maxWorkers);
  const serial = yield* Semaphore.make(1);
  const early = yield* Semaphore.make(1);
  const slowTestCount = steps.filter((candidate) => candidate.slowTest).length;
  const stopSignalFor = (step: Step<R>) =>
    !options.landing && step.slowTest ? slowStopped : stopped;
  const { promotionFile } = options;
  const promotion =
    promotionFile === undefined
      ? Effect.never
      : Effect.gen(function* () {
          while (!NodeFS.existsSync(promotionFile)) yield* Effect.sleep(SLOT_POLL_INTERVAL);
          yield* budget.promote;
          return yield* Effect.never;
        });
  const run = Effect.forEach(
    steps,
    (step) => {
      const limitSource = step.limitSource ?? options.limitSource ?? "default";
      const stopSignal = stopSignalFor(step);
      const untilStopped = <A, E, R2>(effect: Effect.Effect<A, E, R2>) =>
        Effect.raceFirst(
          Effect.asSome(effect),
          Effect.as(Deferred.await(stopSignal), Option.none<A>()),
        );
      const isStopped = Deferred.isDone(stopSignal);
      const stoppedResult = (retried: ReadonlyArray<string> = []) => {
        pending.delete(step);
        return {
          name: step.name,
          outcome: "STOPPED" as const,
          time: "",
          note: [
            ...(!options.landing && slowStopCause !== undefined
              ? [`stopped after ${slowStopCause.name} ended ${slowStopCause.outcome}`]
              : []),
            ...retried,
          ],
          slowTests: [] as ReadonlyArray<SlowPassingTest>,
          checkedRun: undefined,
          limitSource,
        };
      };
      const timed = Effect.fnUntraced(function* (slots: number) {
        const timeoutSeconds = step.timeoutSeconds ?? options.timeoutSeconds;
        const started = yield* monotonicMs;
        pending.delete(step);
        running.set(step, { started, slots });
        let collected = "";
        const ran = yield* untilStopped(
          awakeTimeoutOption(
            step.run(slots, (chunk) => {
              collected += chunk;
            }),
            timeoutSeconds,
          ),
        );
        // Read from what the step wrote: one that is stopped or ends in an error does not return it.
        const retried = extractRetriedTests(collected).note;
        if (Option.isNone(ran)) return stoppedResult(retried);
        const result = ran.value;
        const seconds = ((yield* monotonicMs) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome === "TIMEOUT" ? `killed after ${timeoutSeconds}s` : `${seconds.toFixed(1)}s`;
        yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
        const { output, note, slowTests, checkedRun } = Option.match(result, {
          onSome: (stepResult) => ({
            output: stepResult.output.trimEnd(),
            note: stepResult.note ?? [],
            slowTests: stepResult.slowTests ?? [],
            checkedRun: stepResult.checkedRun,
          }),
          onNone: () => {
            const extracted = extractSlowPassingTests(collected);
            return {
              output: extractCheckedTests(extracted.cleanedOutput, []).cleanedOutput.trimEnd(),
              note: [],
              slowTests: extracted.tests,
              checkedRun: undefined,
            };
          },
        });
        const { entries, cleanedOutput } = extractOutputMarkers(
          extractRetriedTests(output).cleanedOutput,
          FAILURE_MARKER,
          decodeOutputMarker,
        );
        if (cleanedOutput.trimEnd()) yield* Console.log(cleanedOutput.trimEnd());
        const failedTests = outcome === "pass" ? [] : parseTestFailures(entries);
        return {
          name: step.name,
          outcome,
          time,
          note: [...note, ...retried],
          slowTests,
          checkedRun,
          failedTests,
          limitSource,
        };
      });
      const limited = Effect.scoped(
        Effect.gen(function* () {
          const requested = Math.min(step.workers ?? 1, maxWorkers);
          const slotted = admission.withPermit(
            Effect.gen(function* () {
              waiting = step;
              yield* Effect.acquireRelease(
                workerLimit.take(requested),
                () => workerLimit.release(requested),
                { interruptible: true },
              );
              return yield* budget.take(requested);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  waiting = undefined;
                }),
              ),
            ),
          );
          // One step of the run asks at a time, so a run with many packages does not poll for each of them.
          const unslotted = Effect.acquireRelease(early.take(1), () => early.release(1), {
            interruptible: true,
          }).pipe(Effect.andThen(budget.takeEarly), Effect.as(0));
          // The first step keeps the run's place among the waiting runs, so it always waits for its slot.
          const slots = yield* untilStopped(
            step.early && step !== steps[0] ? Effect.raceFirst(slotted, unslotted) : slotted,
          );
          // A step whose slots came as the run stopped does not start.
          if (Option.isNone(slots) || (yield* isStopped)) return stoppedResult();
          const result = yield* timed(slots.value);
          running.delete(step);
          // Stops affected steps before this step frees its slots, so none of them starts on one.
          if (result.outcome === "FAIL" || result.outcome === "TIMEOUT") {
            if (options.landing || !budget.hadSlot()) {
              slowStopCause ??= { name: step.name, outcome: result.outcome };
              yield* Deferred.succeed(slowStopped, undefined);
              if (yield* Deferred.succeed(stopped, undefined)) {
                yield* Console.log(
                  `\ncheck:changed: ${step.name} ended ${result.outcome} ${options.landing ? "under the landing turn" : "before this run had a slot"}; stopping the other steps.`,
                );
              }
            } else if ((!step.slowTest || failFast) && slowStopCause === undefined) {
              slowStopCause = { name: step.name, outcome: result.outcome };
              yield* Deferred.succeed(slowStopped, undefined);
              if (step.slowTest ? slowTestCount > 1 : slowTestCount > 0) {
                yield* Console.log(
                  step.slowTest
                    ? `\ncheck:changed: ${step.name} ended ${result.outcome} in fail-fast mode; stopping remaining slow test steps while static checks finish.`
                    : `\ncheck:changed: ${step.name} ended ${result.outcome}; stopping slow test steps while the remaining static checks finish.`,
                );
              }
            }
          }
          if (options.onStep) yield* options.onStep(result);
          return result;
        }),
      );
      if (!step.serial) return limited;
      return Effect.scoped(
        Effect.gen(function* () {
          const permit = yield* untilStopped(
            Effect.acquireRelease(serial.take(1), () => serial.release(1), {
              interruptible: true,
            }),
          );
          if (Option.isNone(permit) || (yield* isStopped)) return stoppedResult();
          return yield* limited;
        }),
      );
    },
    { concurrency: "unbounded" },
  );
  return yield* withStatus(Effect.raceFirst(run, promotion), statusLine).pipe(
    Effect.ensuring(
      budget.flushWait.pipe(
        Effect.andThen(
          Effect.sync(() => {
            try {
              budget.close();
            } finally {
              options.onSlotWaitMs?.(budget.slotWaitMs(), budget.turnSlotWaitMs());
            }
          }),
        ),
      ),
    ),
  );
});

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);
const FailedStep = Schema.Struct({
  name: Schema.String,
  outcome: Schema.Literals(["FAIL", "TIMEOUT"]),
  failedTests: Schema.optional(
    Schema.Array(Schema.Struct({ file: Schema.String, name: Schema.String })),
  ),
});
type FailedStep = typeof FailedStep.Type;
const StepProgress = Schema.Struct({
  name: Schema.String,
  outcome: Schema.String,
  time: Schema.String,
});
type RecordStep = (
  step: typeof StepProgress.Type & { outcome: Outcome; failedTests?: FailedStep["failedTests"] },
) => Effect.Effect<void>;
const CheckMode = Schema.Literals(["fail-fast", "full"]);
type CheckMode = typeof CheckMode.Type;
// The test groups replayed from the cache (`hits`) and run (`misses`), and the time spent
// publishing the passes to the shared cache.
const TestCacheMetrics = Schema.Struct({
  hits: Schema.Number,
  misses: Schema.Number,
  publishMs: Schema.Number,
});
type TestCacheMetrics = typeof TestCacheMetrics.Type;
const encodeCheckMetrics = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      schema: Schema.Number,
      complete: Schema.Boolean,
      steps: Schema.Array(StepProgress),
      slotWaitMs: Schema.Number,
      turnSlotWaitMs: Schema.optional(Schema.Number),
      failedSteps: Schema.Array(FailedStep),
      checkMode: CheckMode,
      testCache: Schema.optional(TestCacheMetrics),
    }),
  ),
);
// The landing turn backs off a commit whose steps failed, so it learns which ones did.
const failedStepsOf = (
  results: ReadonlyArray<{
    readonly name: string;
    readonly outcome: Outcome;
    readonly failedTests?: FailedStep["failedTests"];
  }>,
): Array<FailedStep> =>
  results.flatMap(({ name, outcome, failedTests }) =>
    outcome === "FAIL" || outcome === "TIMEOUT"
      ? [{ name, outcome, ...(failedTests?.length ? { failedTests } : {}) }]
      : [],
  );
// A longer limit cannot turn a step green that already had a failed test.
export const timeoutSummary = (
  results: ReadonlyArray<
    Parameters<typeof failedStepsOf>[0][number] & { readonly limitSource: string }
  >,
) => {
  const killed = results.filter(({ outcome }) => outcome === "TIMEOUT");
  const lines = killed.flatMap(({ name, failedTests = [] }) =>
    failedTests.length === 0
      ? []
      : [
          `  TIMEOUT: ${name} had failed tests when its time limit killed it. Fix them first:`,
          ...failedTests.map((test) => `        ${test.file} > ${test.name}`),
        ],
  );
  for (const { name, failedTests, limitSource } of killed) {
    if (!failedTests?.length)
      lines.push(
        `  TIMEOUT: ${name} exceeded its ${limitSource} limit. Check the last output for stalled work.`,
      );
  }
  return lines;
};
const TestRequest = Schema.Struct({
  files: Schema.Array(Schema.String),
  groupSize: Schema.Number,
  uncached: Schema.Array(Schema.String),
  completed: Schema.optional(Schema.Array(Schema.String)),
  serverChains: Schema.optional(Schema.Number),
  priority: Schema.optional(Schema.Array(Schema.String)),
  edited: Schema.optional(Schema.Array(Schema.String)),
  anyOrder: Schema.optional(Schema.Array(Schema.String)),
  groups: Schema.optional(Schema.Array(Schema.Array(Schema.String))),
});
const encodeTestRequest = Schema.encodeEffect(Schema.fromJsonString(TestRequest));
const RunSummary = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      task_name: Schema.String,
      /** The package's folder, and empty for a task of the repository root. */
      cwd: Schema.optional(Schema.String),
      result: Schema.Struct({
        CacheHit: Schema.optional(Schema.Struct({})),
        Spawned: Schema.optional(
          Schema.Struct({
            outcome: Schema.Struct({
              Success: Schema.optional(Schema.Struct({})),
              Failed: Schema.optional(Schema.Struct({ exit_code: Schema.Number })),
            }),
          }),
        ),
      }),
    }),
  ),
});
type RunTask = (typeof RunSummary.Type)["tasks"][number];
const decodeRunSummary = Schema.decodeEffect(Schema.fromJsonString(RunSummary));

/** Where Vite+ says what the last `vp run` on this cache came to. A run that never started a task leaves none. */
const runSummaryFiles = Effect.fnUntraced(function* (cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versions = (yield* fs.exists(cache)) ? yield* fs.readDirectory(cache) : [];
  return yield* Effect.filter(
    versions.map((version) => path.join(cache, version, "last-summary.json")),
    fs.exists,
  );
});

const readRunSummary = Effect.fnUntraced(function* (cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const [file] = yield* runSummaryFiles(cache);
  if (file === undefined) return undefined;
  return yield* fs.readFileString(file).pipe(Effect.flatMap(decodeRunSummary));
});

/**
 * How Vite+ says a task ended. Undefined for one it could not start, which it records without a failure, and for
 * any end this module does not know: neither says anything about what the task checks.
 */
const taskEnd = ({ CacheHit, Spawned }: RunTask["result"]) =>
  CacheHit !== undefined
    ? "replayed"
    : Spawned?.outcome.Success !== undefined
      ? "passed"
      : Spawned?.outcome.Failed !== undefined
        ? "failed"
        : undefined;
const decodePackageTestManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.optional(Schema.Struct({ test: Schema.optional(Schema.Unknown) })),
    }),
  ),
);

export const hasPackageTestScript = (manifestJson: string): boolean =>
  Option.match(decodePackageTestManifest(manifestJson), {
    onNone: () => false,
    onSome: (parsed) => hasManifestTestScript(parsed),
  });

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// The landing's limit for one git call (git-limits.cjs): past it the call fails the run.
export const GIT_TIMEOUT = `${GIT_CALL_TIMEOUT_MS / 60_000} minutes` as const;

// Reports git's exit code; a call past GIT_TIMEOUT fails. Without forceKillAfter the spawner sends
// only SIGTERM and then waits for the exit, so a git that ignores it would hold the run forever.
// quotePath=false keeps non-ASCII paths as real paths instead of quoted escapes.
const gitRun = Effect.fn("checkChanged.gitRun")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], {
          cwd,
          env: { ...clearMetricsEnv(), ...REAL_HISTORY_ENV, ...env },
          extendEnv: true,
          forceKillAfter: "5 seconds",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    }),
  );
  const result = yield* awakeTimeoutOption(run, GIT_CALL_TIMEOUT_MS / 1000);
  if (Option.isNone(result)) {
    return yield* Effect.fail(
      `check:changed: git ${args.join(" ")} did not finish within ${GIT_TIMEOUT}`,
    );
  }
  return result.value;
});

// Fails on an exit `allowed` does not name, with git's message: an empty file list from a broken
// index would otherwise pass as "no changes".
const gitAllowing = Effect.fn("checkChanged.gitAllowing")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  allowed: ReadonlyArray<number>,
  env: Record<string, string> = {},
) {
  const { stdout, stderr, exitCode } = yield* gitRun(cwd, args, env);
  if (!allowed.includes(exitCode)) {
    return yield* Effect.fail(
      `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
    );
  }
  return { stdout, exitCode };
});

export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  return (yield* gitAllowing(cwd, args, [0], env)).stdout;
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

const gitCommit = (root: string, ref: string) =>
  git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).pipe(
    Effect.map((stdout) => stdout.toString().trim()),
  );

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const head = yield* gitCommit(root, "HEAD");
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: yield* gitCommit(root, explicitRef.value) }]
    : (yield* gitLines(root, ["remote"])).map((name) => ({
        ref: name + "/main",
        rev: "refs/remotes/" + name + "/main",
      }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    // A ref that does not exist (rev-parse exits 1) or shares no history with HEAD (merge-base exits
    // 1) rules the candidate out. Any other failure fails the run with git's message: merge-base
    // exits 128 for a missing ref too, but also for a ref to a commit this clone lacks, which
    // `git fetch` repairs and skipping would hide.
    const named = yield* gitAllowing(
      root,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
      [0, 1],
    );
    if (named.exitCode !== 0) continue;
    const found = yield* gitAllowing(root, ["merge-base", head, rev], [0, 1]);
    if (found.exitCode !== 0) continue;
    const base = found.stdout.toString().trim();
    const ahead = Number(
      (yield* git(root, ["rev-list", "--count", base + ".." + head])).toString(),
    );
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

/** The tip of origin's main as it is now: a clone that has not fetched would vouch for passes main no longer has. */
const auditedBase = Effect.fn("checkChanged.auditedBase")(function* (root: string) {
  yield* git(root, [
    "fetch",
    "--quiet",
    "--no-tags",
    "origin",
    "+refs/heads/main:refs/remotes/origin/main",
  ]);
  const base = yield* gitCommit(root, "refs/remotes/origin/main");
  const head = yield* gitCommit(root, "HEAD");
  if (head === base) return { ref: "origin/main", base };
  return yield* Effect.fail(
    `${AUDIT_COMMAND} compares the passes of main, which is at ${base.slice(0, 12)}, and this checkout is at ${head.slice(0, 12)}. ` +
      "Run git switch --detach origin/main and vp install first.",
  );
});

// CI's lint and knip also read Astro components' frontmatter.
const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;

// Nothing of the kind read is at the path: it was removed since Git listed it, a path it runs
// through is a file, it is a folder where a file was read, or it is a link that leads back to
// itself, which Git cannot read either.
const ABSENT = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ELOOP"]);
const unlessAbsentAsync = <A>(read: Promise<A>) =>
  read.catch((error: NodeJS.ErrnoException) => {
    if (error.code !== undefined && ABSENT.has(error.code)) return undefined;
    throw error;
  });

// HEAD, commondir and a .git file each hold one line, which this much of the file covers.
const GIT_FILE_BYTES = 64 * 1024;
// Windows defines no O_NONBLOCK, and its folders hold no FIFO.
const OPEN_WITHOUT_WAITING = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0);

// The start of the regular file at `path`, or undefined when there is none. A FIFO or a device
// there would hold a read until something writes to it, which may be never, so the open does not
// wait and only a regular file is read.
const readGitFile = async (path: string) => {
  const file = await unlessAbsentAsync(NodeFSP.open(path, OPEN_WITHOUT_WAITING));
  if (file === undefined) return undefined;
  try {
    if (!(await file.stat()).isFile()) return undefined;
    const { buffer, bytesRead } = await file.read({
      buffer: Buffer.alloc(GIT_FILE_BYTES),
      position: 0,
    });
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
};

// The HEAD of a git directory: a ref, or the commit a detached HEAD holds.
const GIT_HEAD = /^(?:ref:\s*refs\/|[0-9a-fA-F]{40})/;

// Git takes a HEAD that links to a path under refs/ without following it, as an older Git wrote
// one, so it holds even for a branch with no commit yet; it takes a link anywhere else for no HEAD.
const isGitHead = async (path: string) => {
  const info = await unlessAbsentAsync(NodeFSP.lstat(path));
  if (info?.isSymbolicLink()) {
    return (await unlessAbsentAsync(NodeFSP.readlink(path)))?.startsWith("refs/") === true;
  }
  const head = await readGitFile(path);
  return head !== undefined && GIT_HEAD.test(head);
};

// What Git reads as a git directory: a HEAD it can read, and objects and refs folders in the
// directory or, for a linked worktree's, in the one its commondir file names.
const isGitDirectory = async (directory: string) => {
  if (!(await isGitHead(NodePath.join(directory, "HEAD")))) return false;
  const common = await readGitFile(NodePath.join(directory, "commondir"));
  const shared =
    common === undefined ? directory : NodePath.resolve(directory, common.replace(/[\r\n]+$/, ""));
  const folders = await Promise.all(
    ["objects", "refs"].map((name) => unlessAbsentAsync(NodeFSP.stat(NodePath.join(shared, name)))),
  );
  return folders.every((info) => info?.isDirectory() === true);
};

// Git stops at a nested repository and lists its folder: one whose .git is a git directory, or a
// file `gitdir: <path>` naming one, as a submodule's or a linked worktree's is. Any other .git, such
// as a marker file a tool leaves, is no repository, and Git lists what is beside it.
const isNestedRepository = async (folder: string) => {
  const dotGit = NodePath.join(folder, ".git");
  const info = await unlessAbsentAsync(NodeFSP.stat(dotGit));
  if (info?.isDirectory()) return isGitDirectory(dotGit);
  if (!info?.isFile()) return false;
  const text = await readGitFile(dotGit);
  if (!text?.startsWith("gitdir: ")) return false;
  return isGitDirectory(
    NodePath.resolve(folder, text.slice("gitdir: ".length).replace(/[\r\n]+$/, "")),
  );
};

const GENERATED_INPUT = /(?:^|\/)\.generated\//;
const ENV_INPUT = /(?:^|\/)\.env[^/]*$/;
// Astro regenerates .astro/ (including .astro/*.d.ts) whenever `astro check` runs; apps/marketing/vite.config.ts
// already excludes !.astro/** from its own task cache inputs.
const ASTRO_OUTPUT = /(?:^|\/)\.astro(?:\/|$)/;
// Of the ignored inputs, tests read env files and the generated sources that are not declarations.
export const isTestInput = (file: string) =>
  !file.endsWith(".d.ts") && (GENERATED_INPUT.test(file) || ENV_INPUT.test(file));

// The ignored files checks read: generated sources, declarations and env files (excluding Astro's
// derived .astro/ folder).
export const ignoredInputs = Effect.fn("checkChanged.ignoredInputs")(function* (root: string) {
  // Pathspec exclusions filter output, but do not prune Git for Windows' junction traversal.
  // A tracked path replaced by a directory is listed only with --killed.
  const listings = yield* Effect.all(
    [
      git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]),
      git(root, ["ls-files", "--killed", "--directory", "-z"]),
    ],
    { concurrency: 2 },
  );
  // With core.ignorecase set, Git passes over .git in any case. Whether a folder holds a nested
  // repository is the file system's answer for .git, which one that folds case gives for .GIT as
  // well, so a name in any case is checked. Exit 1: the setting is not set.
  const ignoreCase = yield* gitAllowing(
    root,
    ["config", "--type=bool", "--get", "core.ignorecase"],
    [0, 1],
  ).pipe(Effect.map(({ stdout }) => stdout.toString().trim() === "true"));
  const isDotGit = (name: string) => (ignoreCase ? name.toLowerCase() : name) === ".git";
  // Node looks for dependencies in the folder lowercase node_modules opens, through a link too: on a
  // file system that folds case one named in any case, on one that keeps it any folder such a link
  // leads to, whatever core.ignorecase says. The walk enters folders only, never a link.
  const isNodeModules = async (parent: string, name: string) => {
    if (name === "node_modules") return true;
    if (name.toLowerCase() !== "node_modules") return false;
    const [named, lowercase] = await Promise.all([
      unlessAbsentAsync(NodeFSP.lstat(NodePath.join(root, parent, name), { bigint: true })),
      unlessAbsentAsync(
        NodeFSP.stat(NodePath.join(root, parent, "node_modules"), { bigint: true }),
      ),
    ]);
    return named !== undefined && named.ino === lowercase?.ino && named.dev === lowercase.dev;
  };
  const inNodeModules = async (file: string) => {
    const parts = file.split("/");
    for (const [index, part] of parts.entries()) {
      if (await isNodeModules(parts.slice(0, index).join("/"), part)) return true;
    }
    return false;
  };
  return yield* Effect.tryPromise({
    try: async () => {
      const files = new Set<string>();
      const matches = (file: string) =>
        !ASTRO_OUTPUT.test(file) &&
        (GENERATED_INPUT.test(file) || ENV_INPUT.test(file) || file.endsWith(".d.ts"));
      // Git can list a folder together with folders inside it; each is read once. A path removed since
      // Git listed it is no input, as for `add` in checkChanged.
      const seen = new Set<string>();
      const walk = async (file: string): Promise<void> => {
        if (seen.has(file) || ASTRO_OUTPUT.test(file) || (await inNodeModules(file))) return;
        seen.add(file);
        const absolute = NodePath.join(root, file);
        const info = await unlessAbsentAsync(NodeFSP.lstat(absolute));
        if (info === undefined) return;
        if (info.isDirectory() && !info.isSymbolicLink()) {
          const entries =
            (await unlessAbsentAsync(NodeFSP.readdir(absolute, { withFileTypes: true }))) ?? [];
          const hasDotGit = entries.some((entry) => entry.name.toLowerCase() === ".git");
          if (hasDotGit && (await isNestedRepository(absolute))) {
            if (matches(`${file}/`)) files.add(`${file}/`);
            return;
          }
          for (const entry of entries) {
            // Git never lists a .git entry, whatever it holds.
            if (isDotGit(entry.name) || entry.name === ".astro") continue;
            const child = `${file}/${entry.name}`;
            if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(child);
            else if (matches(child)) files.add(child);
          }
        } else if (matches(file)) files.add(file);
      };
      // Git for Windows lists what is in the folder a junction leads to, where Git elsewhere lists the
      // link alone, which the walk never enters; so a path under a link is no input either.
      const underLink = async (file: string) => {
        const parts = file.split("/");
        for (let end = 1; end < parts.length; end++) {
          const info = await unlessAbsentAsync(
            NodeFSP.lstat(NodePath.join(root, ...parts.slice(0, end))),
          );
          if (info?.isSymbolicLink()) return true;
        }
        return false;
      };
      for (const entry of listings.flatMap((output) => gitPaths(output)).filter(Boolean)) {
        const file = entry.replace(/\/$/, "");
        if (!(await underLink(file))) await walk(file);
      }
      return [...files].sort();
    },
    catch: (cause) => `check:changed cannot enumerate inputs under ${root}: ${String(cause)}`,
  });
});
const PHONE_CLIENT_WIRE_PATH =
  /^(packages\/(contracts|client-runtime)\/(src|fixtures)\/|apps\/server\/src\/(ws|orchestration-v2\/Orchestrator)\.ts$)/;
// Directories `scripts/i18n-catalog.ts` reads messages from.
const TRANSLATED_SOURCE = /^(apps\/(web|mobile|desktop)|packages\/(client-runtime|shared))\/src\//;
export const shouldCheckTranslations = (files: ReadonlyArray<string>): boolean =>
  files.some((file) => CODE.test(file) && TRANSLATED_SOURCE.test(file));
export const translationsStepArgs = (base: string): Array<string> => [
  "exec",
  "node",
  "scripts/i18n-catalog.ts",
  "check",
  "--check-scenario-labels",
  base,
];
// The render scenarios mount most of the web client, so any of its source or the harness can move a budget.
const RENDER_BUDGET_SECONDS = 600;
const RENDER_BUDGET_INPUT =
  /^(apps\/web\/(src|test)\/|packages\/(client-runtime|contracts|shared)\/src\/|apps\/web\/(vite\.config\.ts|package\.json)$|pnpm-lock\.yaml$|scripts\/render-metrics\.ts$)/;
const TYPE_TEST = /\.test-d\.[cm]?tsx?$/;
const isTest = (file: string) => TEST_FILE.test(file) || TYPE_TEST.test(file);
export const movesRenderBudget = (file: string) => RENDER_BUDGET_INPUT.test(file) && !isTest(file);
// What decides whether chats that share a checkout release it, and the proof itself. The orchestrator and
// its store matter too, but change too often for a run this long: the Windows suite covers them after landing.
const FAMILY_RELEASE_SECONDS = 1800;
export const FAMILY_RELEASE_INPUTS: ReadonlySet<string> = new Set([
  "apps/server/src/cli/thread.ts",
  "apps/server/src/orchestration-v2/CheckpointRollbackService.ts",
  "apps/server/src/orchestration-v2/shellLatestRun.ts",
  "apps/server/src/orchestration-v2/taskResultReadEvidence.ts",
  "apps/server/src/storageCleanup.ts",
  "apps/server/src/vcs/familyWorktreeCheckout.ts",
  "apps/server/src/vcs/worktreeRemoval.ts",
  "apps/server/src/workspace/WorktreeOwnershipStore.ts",
  "apps/server/src/workspace/restoreMissingWorktree.ts",
  "apps/server/src/workspace/workspaceLease.ts",
  "apps/server/src/workspace/worktreeBackup.ts",
  "apps/server/src/workspace/worktreeModes.ts",
  "apps/server/src/workspace/worktreeRelease.ts",
  "scripts/lib/family-release-outcome.ts",
  "scripts/mobile-behavior/environment.ts",
  "scripts/mobile-behavior/fake-fx.ts",
  "scripts/prove-family-release.ts",
]);
// The lint config, the repo's own rules and the linter's version decide what every file reports, so a
// change to one of them lints the whole repository: a new rule can flag a file this branch never touched.
const LINT_RULES_INPUT = /^(vite\.config\.ts$|pnpm-lock\.yaml$|oxlint-plugin-t3code\/(?!test\/))/;
export const changesLintRules = (file: string) => LINT_RULES_INPUT.test(file) && !isTest(file);
const TYPE_ASSERTION = /\b(?:expectTypeOf|assertType)\b/;

// Git can spell a file, its directory and the tests beside it in different cases or Unicode forms.
const testsByDirectory = (files: Iterable<string>) =>
  Map.groupBy([...files].filter(isTest), (file) => nameKey(NodePath.posix.dirname(file)));
const testsBeside = (testsIn: ReadonlyMap<string, ReadonlyArray<string>>, file: string) => {
  const prefix = nameKey(`${NodePath.posix.basename(file).replace(CODE, "")}.`);
  return (testsIn.get(nameKey(NodePath.posix.dirname(file))) ?? []).filter((test) =>
    nameKey(NodePath.posix.basename(test)).startsWith(prefix),
  );
};

/** The changed tests and the tests beside each changed code file, among the checked files. */
export const adjacentTests = (files: Iterable<string>, code: ReadonlyArray<string>) => {
  const own = code.filter((file) => !isReferenceRepoPath(file));
  if (own.length === 0) return new Set<string>();
  const testsIn = testsByDirectory([...files].filter((file) => !isReferenceRepoPath(file)));
  const tests = new Set(own.filter(isTest));
  for (const file of own) for (const test of testsBeside(testsIn, file)) tests.add(test);
  return tests;
};

// CI runs the .github/scripts tests with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github[/\\]scripts[/\\]/;
const BROWSER_TEST = /^apps[/\\]([^/\\]+)[/\\].*\.browser\.test\.tsx?$/;
const CHROMIUM_INSTALLERS = [
  ["web", "apps/web/node_modules/playwright/cli.js"],
  ["server", "apps/server/node_modules/playwright-core/cli.js"],
  ["scenarios", "scripts/node_modules/playwright-core/cli.js"],
] as const;
export const splitTests = (tests: Iterable<string>) => {
  const all = [...tests];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Harnesses, fakes and fixtures: code that exists to drive tests.
const SUPPORT_DIR =
  /^(?:testkit|testing|test|tests|__tests__|fixtures|testUtils|testFixtures|[\w.-]+-testing)$/;
const SUPPORT_FILE = /(?:^|\.)(?:testkit|testing|fixture)\.[cm]?[jt]sx?$/;
export const isTestSupport = (file: string) => {
  const parts = file.split("/");
  return (
    CODE.test(file) &&
    !isTest(file) &&
    (SUPPORT_FILE.test(parts.at(-1) ?? "") ||
      parts.slice(0, -1).some((part) => SUPPORT_DIR.test(part)))
  );
};
/** Whether `file` is a testkit of this repository, by its name. */
export const isTestkitName = (file: string) =>
  /testkit[^/]*\.[cm]?[jt]sx?$/i.test(file) && !isTest(file) && !isReferenceRepoPath(file);
const MANIFEST = /(?:^|\/)package\.json$/;
/** Whether `file` can start a bash, or can say which file a workspace import of one opens. */
export const isMachineBashInput = (file: string) =>
  (CODE.test(file) || MANIFEST.test(file)) && !isReferenceRepoPath(file);
// Tests that list the checkout's files, each with the filter it lists them by. A glob beside the test
// would state that filter a second time.
const CHECKOUT_LISTERS: ReadonlyArray<readonly [test: string, lists: (file: string) => boolean]> = [
  [
    "scripts/command-arguments.test.ts",
    (file) => isRepositoryCommandSource(file) || isRepositoryCommandManifest(file),
  ],
  ["scripts/machine-bash-tests.test.ts", isMachineBashInput],
  ["scripts/testkit-names.test.ts", isTestkitName],
  ["scripts/worktree-release-suites.test.ts", isTestFile],
];
// Tests that enumerate inputs at runtime can declare relative path patterns.
const TEST_INPUT = /^\s*\/\/\s*@test-input\s+(\.{1,2}\/\S+)\s*$/gm;
const requireInstalled = NodeModule.createRequire(import.meta.url);
// What Node's own `path.posix.matchesGlob` gives the same matcher, and `dot`, which it does not offer:
// a test that lists a folder also reads names that start with a dot.
const INPUT_GLOB: MinimatchOptions = {
  dot: true,
  nocase: ["darwin", "win32"].includes(HostProcess.Platform.defaultValue()),
  nocaseMagicOnly: true,
  nocomment: true,
  nonegate: true,
  optimizationLevel: 2,
  platform: "linux",
  windowsPathsNoEscape: true,
};
// Node's own answer counts too. Without `dot` the matcher holds back a period inside nested extglobs
// even in the middle of a name, so each of the two selects names that the other passes over.
const inputGlob = (pattern: string) => {
  // Not imported above: a checkout rebased onto this package has it only after this run's own install.
  const { Minimatch } = requireInstalled("minimatch") as typeof import("minimatch");
  const glob = new Minimatch(pattern, INPUT_GLOB);
  return (file: string) => NodePath.posix.matchesGlob(file, pattern) || glob.match(file);
};
const declaresInput = (test: string, text: string, changed: ReadonlyArray<string>) =>
  Array.from(text.matchAll(TEST_INPUT), ([, pattern]) =>
    inputGlob(NodePath.posix.join(NodePath.posix.dirname(test), pattern!)),
  ).some((matches) => changed.some(matches));
// SQLite can move any read of a table to a new index, and only the read's own plan test sees it.
const MIGRATION = /^apps\/server\/src\/persistence\/(?:CodeShip)?Migrations\/[^.]+\.ts$/;
const isPlanTest = (file: string, text: string) =>
  file.startsWith("apps/server/") && text.includes("EXPLAIN QUERY PLAN");
// Preceding token for module specifiers (`from`, `import`, `import(`, `require(`, `vi.mock(`);
// omits `require.resolve(` so path-reading helpers stay classified as source readers.
const MODULE_SPECIFIER_PREFIX =
  /(?:\b(?:from|import)|(?:^|[^\w$])(?:import|require|vi\.(?:mock|unmock|doMock|importActual|importMock))\s*\()\s*$/;
const RE_EXPORT =
  /export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["'][^"']+["'];?/g;
const COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
/**
 * Tests reaching changed files directly, via test-support, or beside importing production files,
 * and the query plan tests of the server for a changed migration.
 * Barrel-only re-exports select nothing; provably erased type-only edits skip runtime fan-out
 * while retaining source-reading tests, `@test-input` guards, and type-assertion tests.
 */
export const testsReaching = (input: {
  readonly changed: ReadonlyArray<string>;
  readonly files: ReadonlySet<string>;
  readonly packages: ReadonlyArray<ImportedPackage>;
  readonly read: (file: string) => string;
  readonly erased?: ReadonlySet<string>;
}) => {
  const erased = input.erased ?? new Set<string>();
  const erasedChanged = input.changed.filter((file) => erased.has(file));
  const { resolvePath, resolvePackage } = importResolver(input);

  const tests = new Set<string>();
  for (const [test, lists] of CHECKOUT_LISTERS) {
    if (input.files.has(test) && input.changed.some(lists)) tests.add(test);
  }
  const importers = new Map<string, Array<string>>();
  const sourceReaders = new Map<string, Array<string>>();
  const typeTests = new Set<string>();
  const sources = [...input.files].filter((file) => CODE.test(file) && !isReferenceRepoPath(file));
  const testsIn = testsByDirectory(sources);
  const trackErased = erasedChanged.length > 0;
  const migrates = input.changed.some((file) => MIGRATION.test(file));
  for (const file of sources) {
    const text = input.read(file);
    const targets = new Set<string>();
    const readerTargets = trackErased ? new Set<string>() : undefined;
    if (isTest(file)) {
      if (trackErased && (TYPE_TEST.test(file) || TYPE_ASSERTION.test(text))) typeTests.add(file);
      if (migrates && isPlanTest(file, text)) tests.add(file);
      if (declaresInput(file, text, input.changed)) tests.add(file);
    }
    if (readerTargets !== undefined && (isTest(file) || isTestSupport(file))) {
      // Preserve tests and helpers referencing an erased file by quoted repo-relative path.
      for (const changed of erasedChanged) {
        if (
          text.includes(`"${changed}"`) ||
          text.includes(`'${changed}'`) ||
          text.includes(`\`${changed}\``)
        ) {
          readerTargets.add(changed);
        }
      }
    }
    for (const match of text.matchAll(RELATIVE_REFERENCE)) {
      const specifier = match[1]!;
      const resolved = resolvePath(NodePath.posix.join(NodePath.posix.dirname(file), specifier));
      let isModuleSpecifier = true;
      if (readerTargets !== undefined) {
        const index = match.index ?? 0;
        const prefix = text.slice(Math.max(0, index - 80), index);
        isModuleSpecifier = MODULE_SPECIFIER_PREFIX.test(prefix);
      }
      for (const target of resolved) {
        targets.add(target);
        if (readerTargets !== undefined && !isModuleSpecifier) readerTargets.add(target);
      }
    }
    for (const [, specifier] of text.matchAll(PACKAGE_IMPORT)) {
      for (const target of resolvePackage(specifier!)) targets.add(target);
    }
    for (const target of targets) {
      if (target === file) continue;
      const known = importers.get(target);
      if (known === undefined) importers.set(target, [file]);
      else known.push(file);
    }
    if (readerTargets !== undefined) {
      for (const target of readerTargets) {
        if (target === file) continue;
        const known = sourceReaders.get(target);
        if (known === undefined) sourceReaders.set(target, [file]);
        else known.push(file);
      }
    }
  }

  const isBarrel = (file: string) =>
    CODE.test(file) &&
    input.read(file).replace(COMMENT, "").replace(RE_EXPORT, "").trim().length === 0;
  const queue = input.changed.filter(
    (file) => !erased.has(file) && (!input.files.has(file) || !isBarrel(file)),
  );
  const seen = new Set(queue);

  // Erased type-only edits skip runtime importer fan-out, but still reach source-reading
  // tests/helpers and type-assertion tests (*.test-d.* or expectTypeOf/assertType).
  for (const file of erasedChanged) {
    for (const reader of sourceReaders.get(file) ?? []) {
      if (seen.has(reader)) continue;
      seen.add(reader);
      if (isTest(reader)) tests.add(reader);
      else if (isTestSupport(reader)) queue.push(reader);
      else for (const test of testsBeside(testsIn, reader)) tests.add(test);
    }
    const typeQueue = [file];
    const typeSeen = new Set(typeQueue);
    for (let index = 0; index < typeQueue.length; index += 1) {
      for (const importer of importers.get(typeQueue[index]!) ?? []) {
        if (typeSeen.has(importer)) continue;
        typeSeen.add(importer);
        if (typeTests.has(importer)) tests.add(importer);
        else if (isTestSupport(importer)) typeQueue.push(importer);
        else {
          for (const test of testsBeside(testsIn, importer)) {
            if (typeTests.has(test)) tests.add(test);
          }
        }
      }
    }
  }

  for (let index = 0; index < queue.length; index += 1) {
    for (const importer of importers.get(queue[index]!) ?? []) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      if (isTest(importer)) tests.add(importer);
      else if (isTestSupport(importer)) queue.push(importer);
      else for (const test of testsBeside(testsIn, importer)) tests.add(test);
    }
  }
  return [...tests].sort();
};

/**
 * Tests that belong directly to the change and should run first in their package:
 * edited tests, tests beside an edited code file, and tests that name an edited file by
 * non-module relative path (or non-code relative import) or `@test-input`.
 */
export const directTests = (input: {
  readonly changed: ReadonlyArray<string>;
  readonly files: ReadonlySet<string>;
  readonly packages: ReadonlyArray<ImportedPackage>;
  readonly read: (file: string) => string;
}): Array<string> => {
  const changedSet = new Set(input.changed.filter((file) => !isReferenceRepoPath(file)));
  if (changedSet.size === 0) return [];
  const changedCode = [...changedSet].filter((file) => CODE.test(file));
  const tests = adjacentTests(input.files, changedCode);
  const { resolvePath } = importResolver(input);
  const testFiles = [...input.files].filter(
    (file) => CODE.test(file) && isTest(file) && !isReferenceRepoPath(file),
  );
  for (const file of testFiles) {
    if (tests.has(file)) continue;
    const text = input.read(file);
    let matched = declaresInput(file, text, input.changed);
    if (!matched) {
      for (const match of text.matchAll(RELATIVE_REFERENCE)) {
        const specifier = match[1]!;
        const index = match.index ?? 0;
        const prefix = text.slice(Math.max(0, index - 80), index);
        const isModuleSpecifier = MODULE_SPECIFIER_PREFIX.test(prefix);
        const joined = NodePath.posix.join(NodePath.posix.dirname(file), specifier);
        const normalized = NodePath.posix.normalize(joined);
        const resolved = resolvePath(joined);
        if (
          resolved.some(
            (target) => changedSet.has(target) && (!isModuleSpecifier || !CODE.test(target)),
          ) ||
          (changedSet.has(normalized) && (!isModuleSpecifier || !CODE.test(normalized)))
        ) {
          matched = true;
          break;
        }
      }
    }
    if (matched) tests.add(file);
  }
  return [...tests].filter((file) => input.files.has(file)).sort();
};

const packageName = (specifier: string) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
const nameOfKey = (key: string) => key.slice(0, key.indexOf("@", 1));

/** What pnpm-lock.yaml says: each resolved `name@version`, and which package names each name depends on. */
const parseLock = (text: string) => {
  const versions = new Set<string>();
  const dependsOn = new Map<string, Set<string>>();
  let section = "";
  let name = "";
  let inDependencies = false;
  for (const line of text.split("\n")) {
    const top = /^(\w+):/.exec(line);
    if (top) section = top[1]!;
    if (section !== "snapshots") continue;
    const entry = /^ {2}'?([^'(\s][^'(]*?)(?:\(.*?)?'?:$/.exec(line);
    if (entry) {
      versions.add(entry[1]!);
      name = nameOfKey(entry[1]!);
      inDependencies = false;
      continue;
    }
    if (/^ {4}\w+:/.test(line)) inDependencies = /^ {4}(?:optionalD|d)ependencies:/.test(line);
    else if (inDependencies) {
      const dependency = /^ {6}'?([^':]+)'?:/.exec(line)?.[1];
      if (dependency === undefined) continue;
      const known = dependsOn.get(dependency);
      if (known === undefined) dependsOn.set(dependency, new Set([name]));
      else known.add(name);
    }
  }
  return { versions, dependents: dependsOn };
};

/** `patchedDependencies` of pnpm-workspace.yaml: patch file -> the package name it patches. */
const patchedPackages = (text: string) => {
  const patches = new Map<string, string>();
  let inSection = false;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) inSection = line.startsWith("patchedDependencies:");
    const entry = inSection ? /^ {2}"?([^":]+?)"?:\s*"?(\S+?)"?\s*$/.exec(line) : null;
    if (entry) patches.set(entry[2]!, nameOfKey(entry[1]!));
  }
  return patches;
};

/**
 * Workspace files that import a changed dependency, or a package that depends on one: a patch, a
 * `patchedDependencies` entry or a version in pnpm-lock.yaml changes what they run, though no code
 * file changed. The caller selects their tests as it does for a changed source file.
 */
export const dependencyChangeFiles = (input: {
  readonly changed: ReadonlyArray<string>;
  readonly before: (file: string) => string;
  readonly after: (file: string) => string;
  readonly files: ReadonlySet<string>;
  readonly read: (file: string) => string;
}) => {
  const changed = new Set(input.changed);
  const lockChanged = changed.has("pnpm-lock.yaml");
  const patchChanged = input.changed.some((file) => file.startsWith("patches/"));
  if (!lockChanged && !patchChanged && !changed.has("pnpm-workspace.yaml")) return [];

  const names = new Set<string>();
  const oldPatches = patchedPackages(input.before("pnpm-workspace.yaml"));
  const newPatches = patchedPackages(input.after("pnpm-workspace.yaml"));
  for (const patches of [oldPatches, newPatches]) {
    for (const [file, name] of patches) {
      if (changed.has(file) || oldPatches.get(file) !== newPatches.get(file)) names.add(name);
    }
  }
  const lock = parseLock(input.after("pnpm-lock.yaml"));
  if (lockChanged) {
    const old = parseLock(input.before("pnpm-lock.yaml")).versions;
    for (const key of [...old, ...lock.versions]) {
      if (old.has(key) !== lock.versions.has(key)) names.add(nameOfKey(key));
    }
  }
  const queue = [...names];
  for (let index = 0; index < queue.length; index += 1) {
    for (const dependent of lock.dependents.get(queue[index]!) ?? []) {
      if (!names.has(dependent)) {
        names.add(dependent);
        queue.push(dependent);
      }
    }
  }

  return [...input.files]
    .filter(
      (file) =>
        CODE.test(file) &&
        !isReferenceRepoPath(file) &&
        [...input.read(file).matchAll(PACKAGE_IMPORT)].some(([, specifier]) =>
          names.has(packageName(specifier!)),
        ),
    )
    .sort();
};

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

// Tests that read a doc; a changed doc has no test beside it to select them.
export const docReaderTests = (files: ReadonlyArray<string>) =>
  files.includes("docs/user/t3-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : [];

export const uncachedTests = [
  // The UI slot ratchet compares caps against the merge base or HEAD parent.
  "apps/web/src/uiSlotLimits.test.ts",
  "apps/server/integration/transferBudgetV2.integration.test.ts",
  // No input covers the programs these run: one a variable names (CC, ComSpec,
  // T3CODE_TEST_HEADLESS_SHELL, T3_TEST_NU_PATH), or the shell tools of the
  // machine or its WSL distribution, without which they skip cases.
  "apps/desktop/scripts/browser-secret-native.test.mjs",
  "apps/desktop/src/wsl/DesktopWslEnvironment.test.ts",
  "apps/server/src/cli/uninstall.test.ts",
  "apps/server/src/htmlRender/HtmlRender.test.ts",
  "packages/shared/src/shell.test.ts",
  "scripts/install.test.ts",
  ...machineBashTests,
  // These skip cases without a cgroup this process may join or delegate.
  "apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.test.ts",
  "apps/server/src/provider/acp/AcpSessionRuntime.processTree.test.ts",
  // These list files through git, whose reads no input covers.
  ...CHECKOUT_LISTERS.map(([test]) => test),
  // These fixtures start their own Vite+ task cache and file tracker.
  "scripts/check-changed.test.ts",
  "scripts/lib/cache-records.test.ts",
  "scripts/lib/cached-tests.test.ts",
];

const REGULAR_GIT_FILE_MODES = new Set(["100644", "100755"]);

/** Parses `git ls-tree -r -z` records into all listed paths and regular-file paths. */
export const parseTreeEntries = (entries: ReadonlyArray<string>) => {
  const files = new Set<string>();
  const regularFiles = new Set<string>();
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const space = entry.indexOf(" ");
    const mode = space === -1 || space > tab ? "" : entry.slice(0, space);
    const file = entry.slice(tab + 1);
    if (!file) continue;
    files.add(file);
    if (REGULAR_GIT_FILE_MODES.has(mode)) regularFiles.add(file);
  }
  return { files, regularFiles };
};

/** Entries from an uncached test list that are not regular files listed by Git and on disk. */
export const invalidUncachedTests = (
  entries: ReadonlyArray<string>,
  regularFiles: ReadonlySet<string>,
  isRegularFileOnDisk: (file: string) => boolean,
) => entries.filter((file) => !regularFiles.has(file) || !isRegularFileOnDisk(file));

// Output is piped, so keep the colors a terminal would get, and only those: on Windows the color
// libraries color piped output too, and a test group that runs uncached logs those codes raw. Node
// ignores NO_COLOR, warning in every tool, while a FORCE_COLOR the check inherited is set.
export const spawnVp = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  platform: NodeJS.Platform,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Record<string, string>,
  collect: (chunk: string) => void,
) => spawnCommand(spawner, platform, vitePlusCommand(args, platform), cwd, extraEnv, collect);

/**
 * Whether a failed task came to a result of its own. A shell reports a command it could not start as 126 or 127, and
 * one that a signal ended from 128 up. Windows reports a crash as a large number, which Vite+ writes as a negative one.
 */
const isResultExit = (exitCode: number) => exitCode > 0 && exitCode < 126;

/**
 * What one uncached run says of the task that `check` names in Vite+'s run plan, by the summary it left and only
 * where its exit code agrees. The code alone also comes from a run that never reached the task.
 */
export const uncachedOutcome = (
  check: string,
  ok: boolean,
  summary: typeof RunSummary.Type | undefined,
): UncachedResult["outcome"] => {
  const results = (summary?.tasks ?? [])
    .filter(({ cwd, task_name }) => (cwd ? `${cwd}#${task_name}` : task_name) === check)
    .map(({ result }) => result);
  const failed = results.some(
    ({ Spawned }) =>
      Spawned?.outcome.Failed !== undefined && isResultExit(Spawned.outcome.Failed.exit_code),
  );
  const passed = results.length > 0 && results.every((result) => taskEnd(result) === "passed");
  if (failed && !ok) return "failed";
  return passed && ok ? "passed" : "unsettled";
};

const spawnCommand = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  platform: NodeJS.Platform,
  [command, commandArgs]: [string, string[]],
  cwd: string,
  extraEnv: Record<string, string> = {},
  collect: (chunk: string) => void = () => {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      // A step's tools start workers and servers, which end with the step, also after it exited, as
      // its process group does on POSIX.
      const handle = yield* endingWindowsTrees(spawner, platform, "always").spawn(
        ChildProcess.make(command, commandArgs, {
          cwd,
          env: {
            ...(process.stdout.isTTY
              ? { FORCE_COLOR: "1" }
              : { NO_COLOR: "1", FORCE_COLOR: undefined }),
            ...extraEnv,
            ...clearMetricsEnv(),
          },
          extendEnv: true,
          forceKillAfter: "5 seconds",
        }),
      );
      let output = "";
      const printed = { stdout: "", stderr: "" };
      const read = (stream: keyof typeof printed) =>
        Stream.runForEach(Stream.decodeText(handle[stream]), (chunk) =>
          Effect.sync(() => {
            output += chunk;
            printed[stream] += chunk;
            collect(chunk);
          }),
        );
      const [exitCode] = yield* Effect.all([handle.exitCode, read("stdout"), read("stderr")], {
        concurrency: 3,
      });
      return { ok: exitCode === 0, output, ...printed };
    }),
  ).pipe(
    Effect.catch(({ message }) =>
      Effect.succeed({ ok: false, output: message, stdout: "", stderr: message }),
    ),
  );

const TEMP_ENV_KEYS = new Set(["TMPDIR", "TEMP", "TMP"]);
const IGNORED_TEMP_CLEANUP_CODES = new Set(["EBUSY", "ENOTEMPTY"]);

// Overwrites existing case variants (such as Windows' Temp/Tmp) alongside TMPDIR/TEMP/TMP.
export const tempDirEnv = (
  directory: string,
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> => {
  const env: Record<string, string> = { TMPDIR: directory, TEMP: directory, TMP: directory };
  for (const key of Object.keys(source)) {
    if (TEMP_ENV_KEYS.has(key.toUpperCase())) env[key] = directory;
  }
  return env;
};

const removeTempDirectory = (directory: string, platform: NodeJS.Platform): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () =>
      NodeFSP.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    catch: (cause) => ({
      code:
        typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "",
      message: String(cause),
    }),
  }).pipe(
    Effect.catch(({ code, message }) =>
      IGNORED_TEMP_CLEANUP_CODES.has(code) || (code === "EPERM" && platform === "win32")
        ? Effect.void
        : Console.warn(`check:changed: could not remove temp directory ${directory}: ${message}`),
    ),
  );

const SHM_TEMP_BASE = "/dev/shm";
const POSIX_SHORT_TEMP_BASE = "/tmp";
const MIN_SHM_AVAILABLE_BYTES = 2 * GiB;
// Keep `${base}/t3-cct-XXXXXX/g-YYYYYY` (23 bytes beyond `base`) well below Unix socket `sun_path`
// limits (103 bytes on macOS, 107 on Linux) by falling back to `/tmp` when `os.tmpdir()` is long.
const MAX_POSIX_TEMP_BASE_BYTES = 32;

const isWritableDirectory = (directory: string): boolean => {
  try {
    if (!NodeFS.statSync(directory).isDirectory()) return false;
    NodeFS.accessSync(
      directory,
      NodeFS.constants.R_OK | NodeFS.constants.W_OK | NodeFS.constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
};

/**
 * Check Linux `/proc/self/mountinfo` to determine whether the deepest mount covering `targetPath`
 * allows execution (neither its VFS mount options nor its superblock options contain `noexec`).
 * Returns `false` when no mount matches.
 */
export const isMountExecutable = (mountinfo: string, targetPath: string): boolean => {
  const normalizedTarget = targetPath.length > 1 ? targetPath.replace(/\/+$/, "") : targetPath;
  if (!normalizedTarget.startsWith("/")) return false;
  let matchedLength = -1;
  let matchedExecutable = false;
  for (const line of mountinfo.split(/\r?\n/)) {
    if (!line) continue;
    const fields = line.split(" ");
    if (fields.length < 10) continue;
    const separatorIndex = fields.indexOf("-", 6);
    if (separatorIndex < 6 || separatorIndex + 3 >= fields.length) continue;
    const unescaped = fields[4]!.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    const mountPoint = unescaped.length > 1 ? unescaped.replace(/\/+$/, "") : unescaped;
    if (!mountPoint.startsWith("/")) continue;
    const covers =
      mountPoint === "/"
        ? true
        : normalizedTarget === mountPoint || normalizedTarget.startsWith(`${mountPoint}/`);
    if (!covers || mountPoint.length < matchedLength) continue;
    const vfsOptions = fields[5]!.split(",");
    const superOptions = fields[separatorIndex + 3]!.split(",");
    matchedLength = mountPoint.length;
    matchedExecutable = !vfsOptions.includes("noexec") && !superOptions.includes("noexec");
  }
  return matchedLength >= 0 && matchedExecutable;
};

interface TestTempBaseProbes {
  readonly shmStatFs?: () => { readonly bavail: number; readonly bsize: number };
  readonly isShmDir?: () => boolean;
  readonly shmRealpath?: () => string;
  readonly readMountInfo?: () => string;
  readonly isShortTmpWritable?: () => boolean;
  readonly shortTmpRealpath?: () => string;
}

const defaultShmStatFs = (): { readonly bavail: number; readonly bsize: number } =>
  NodeFS.statfsSync(SHM_TEMP_BASE);

/**
 * Pick `/dev/shm` on Linux when writable, executable, and >= 2 GiB free; otherwise `/tmp` on POSIX
 * when `fallback` would crowd Unix socket `sun_path` limits; otherwise `fallback` (`os.tmpdir()`).
 */
export const selectTestTempBase = (
  platform: NodeJS.Platform,
  probes: TestTempBaseProbes = {},
  fallback: string = NodeOS.tmpdir(),
): string => {
  let cachedMountInfo: string | null | undefined;
  const readMountInfoOnce = (): string | null => {
    if (cachedMountInfo !== undefined) return cachedMountInfo;
    try {
      cachedMountInfo = probes.readMountInfo
        ? probes.readMountInfo()
        : NodeFS.readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
      cachedMountInfo = null;
    }
    return cachedMountInfo;
  };
  if (platform === "linux") {
    try {
      const shmDirOk = probes.isShmDir ? probes.isShmDir() : isWritableDirectory(SHM_TEMP_BASE);
      if (shmDirOk) {
        const realShmPath = probes.shmRealpath
          ? probes.shmRealpath()
          : NodeFS.realpathSync(SHM_TEMP_BASE);
        const mountinfo = readMountInfoOnce();
        if (mountinfo !== null && isMountExecutable(mountinfo, realShmPath)) {
          const { bavail, bsize } = (probes.shmStatFs ?? defaultShmStatFs)();
          if (
            Number.isFinite(bavail) &&
            Number.isFinite(bsize) &&
            bavail >= 0 &&
            bsize > 0 &&
            bavail * bsize >= MIN_SHM_AVAILABLE_BYTES
          ) {
            return SHM_TEMP_BASE;
          }
        }
      }
    } catch {
      // Fall back when /dev/shm or /proc/self/mountinfo is absent, unwritable, or unreadable.
    }
  }
  if (platform !== "win32" && Buffer.byteLength(fallback) > MAX_POSIX_TEMP_BASE_BYTES) {
    try {
      const shortTmpOk = probes.isShortTmpWritable
        ? probes.isShortTmpWritable()
        : isWritableDirectory(POSIX_SHORT_TEMP_BASE);
      if (shortTmpOk) {
        if (platform !== "linux") return POSIX_SHORT_TEMP_BASE;
        const realTmpPath = probes.shortTmpRealpath
          ? probes.shortTmpRealpath()
          : NodeFS.realpathSync(POSIX_SHORT_TEMP_BASE);
        const mountinfo = readMountInfoOnce();
        if (mountinfo !== null && isMountExecutable(mountinfo, realTmpPath)) {
          return POSIX_SHORT_TEMP_BASE;
        }
      }
    } catch {
      // Fall back to `fallback` when /tmp is absent, unwritable, or mounted noexec.
    }
  }
  return fallback;
};

// Removes the temp directory when the scope closes, swallowing Windows handle teardown noise.
export const makeScopedTempDir = (
  fs: FileSystem.FileSystem,
  prefix: string,
  platform: NodeJS.Platform,
  directory?: string,
) =>
  Effect.acquireRelease(
    fs.makeTempDirectory({ prefix, ...(directory !== undefined ? { directory } : {}) }),
    (created) => removeTempDirectory(created, platform),
  ).pipe(
    // On macOS a new file takes its folder's group, and an account that is not in /tmp's group can
    // neither keep a setgid bit on such a file nor give a file back to that group.
    Effect.tap((created) =>
      platform === "darwin" ? fs.chown(created, -1, NodeOS.userInfo().gid) : Effect.void,
    ),
  );

export const spawnVpIsolated = (
  fs: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  platform: NodeJS.Platform,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Record<string, string>,
  collect: (chunk: string) => void,
  prefix = "t3-ccs-",
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const stepTmp = yield* makeScopedTempDir(fs, prefix, platform);
      return yield* spawnVp(
        spawner,
        platform,
        args,
        cwd,
        { ...extraEnv, ...tempDirEnv(stepTmp) },
        collect,
      );
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

// Every worktree of this repository shares its git directory: its test cache lives there.
const budgetDirectory = Effect.fn("checkChanged.budgetDirectory")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = auditDirectory(
    (yield* git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
      .toString()
      .trim(),
  );
  yield* fs.makeDirectory(directory, { recursive: true });
  return directory;
});

// Worker slots and landing markers are one budget per machine and user, whatever clone or repository
// runs: two checkouts each holding a full budget would run twice the safe worker count.
export const hostBudgetPath = (
  env: Readonly<Record<string, string | undefined>>,
  tmpdir: string,
  user: string,
) => {
  const override = env["CHECK_CHANGED_BUDGET_DIR"]?.trim();
  return override ? NodePath.resolve(override) : NodePath.join(tmpdir, `t3-check-budget-${user}`);
};

const hostBudgetDirectory = Effect.fn("checkChanged.hostBudgetDirectory")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = hostBudgetPath(process.env, NodeOS.tmpdir(), NodeOS.userInfo().username);
  yield* fs.makeDirectory(directory, { recursive: true });
  return directory;
});

function settledGroupOutput(
  output: string,
  passing: ReadonlySet<string>,
  failing: ReadonlySet<string>,
) {
  const coverage = extractOutputMarkers(output, TEST_FILES_MARKER, decodeTestFileResults);
  const slow = extractOutputMarkers(
    coverage.cleanedOutput,
    SLOW_TEST_MARKER,
    decodeSlowPassingTest,
  );
  // Only a confirmed failure needs its stack trace in the final report.
  let kept = failing.size ? slow.cleanedOutput : "";
  for (const entry of coverage.entries) {
    const files = Object.entries(entry).filter(([file]) => passing.has(file));
    if (files.length)
      kept += `\n${TEST_FILES_MARKER}${JSON.stringify(Object.fromEntries(files))}\n`;
  }
  for (const test of slow.entries) {
    if (passing.has(test.file) || failing.has(test.file))
      kept += `\n${SLOW_TEST_MARKER}${JSON.stringify(test)}\n`;
  }
  return { kept, details: slow.cleanedOutput };
}

export const runTestGroups = Effect.fn("checkChanged.runTestGroups")(function* (
  cache: string,
  requestFile: string,
  request: typeof TestRequest.Type,
  concurrency: number,
  platform: NodeJS.Platform,
  run: (concurrency: number) => Effect.Effect<{
    readonly ok: boolean;
    readonly output: string;
    readonly slept?: boolean;
  }>,
  options: {
    // Under the landing turn or failFast mode the first real failure ends the step: Vite+ has
    // already stopped the groups in flight, and resuming them would only report more failures.
    readonly landing?: boolean;
    readonly failFast?: boolean;
    // Called before another attempt with what every group came to so far, since one that errors answers nothing.
    readonly beforeRetry?: (results: ReadonlyArray<UncachedResult>) => void;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const failFast = (options.landing ?? false) || (options.failFast ?? false);
  const groups = new Map<string, readonly string[]>();
  cachedTestTasks(yield* encodeTestRequest(request), undefined, platform, (task, group) =>
    groups.set(task, group),
  );
  const remaining = new Set(groups.keys());
  const completed: Array<string> = [];
  const reported = new Map<string, { readonly file: string; readonly name: string }>();
  // What each group that ran to its end came to, by Vite+'s summaries.
  const outcomes = new Map<string, Pick<UncachedResult, "outcome" | "failing">>();
  // The files each group had named as failing when something stopped it, which no later attempt answers for.
  const interrupted = new Map<string, ReadonlySet<string>>();
  const resultsSoFar = () =>
    [...groups].map(([task, group]): UncachedResult => ({
      checks: group,
      ...(outcomes.get(task) ?? { outcome: "unsettled", failing: [] }),
      interrupted: [...(interrupted.get(task) ?? [])],
    }));
  // Each group's latest result: replayed from the cache or run.
  const replayed = new Map<string, boolean>();
  const durations = new Map<string, { files: readonly string[]; ms: number }>();
  const decodeTime = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Struct({ files: Schema.Array(Schema.String), ms: Schema.Finite })),
  );
  let output = "";
  let ok = true;
  let sleepRetried = false;
  // A check that ends red reports its confirmed failures, or without any all its discarded attempts showed.
  let confirmed = false;
  let discarded = "";
  const discardedFiles = new Set<string>();
  const killedExit = platform === "win32" ? undefined : 137;

  let limit = concurrency;
  while (remaining.size > 0) {
    for (const file of yield* runSummaryFiles(cache)) yield* fs.remove(file);
    yield* fs.writeFileString(requestFile, yield* encodeTestRequest({ ...request, completed }));
    const result = yield* run(limit);
    const retryAfterSleep = !result.ok && result.slept === true && !sleepRetried;
    const summary = yield* readRunSummary(cache).pipe(
      // A pass without one says so in `accounted` and in the audit's results, and fails no check.
      Effect.catchIf(
        () => result.ok,
        () => Effect.undefined,
      ),
    );
    // Vite+ 1.4 kills in-flight siblings after a failure. Leave those groups pending so they get a
    // complete run and report their own failures. Unix reports a killed task as exit 137; Windows
    // gives it a status a failed task can have, so there only a serial attempt settles one.
    const tasks = summary?.tasks ?? [];
    const settled = new Set<string>();
    const passedFiles = new Set<string>();
    const failedFiles = new Set<string>();
    const rejected = new Set<string>();
    const failedExits = new Map<string, number>();
    const resume = !result.ok && (!failFast || retryAfterSleep);
    const timings = extractOutputMarkers(result.output, GROUP_TIME_MARKER, decodeTime);
    // A group reports its time as the last thing it does.
    const reachedEnd = new Set(timings.entries.map(({ files }) => testGroupTask(files)));
    for (const { task_name: task, result: ended } of tasks) {
      const group = groups.get(task);
      const end = taskEnd(ended);
      if (group === undefined || end === undefined) continue;
      const failure = ended.Spawned?.outcome.Failed;
      if (
        failure &&
        (retryAfterSleep ||
          (limit > 1 && (killedExit === undefined || failure.exit_code === killedExit)))
      )
        continue;
      if (failure) failedExits.set(task, failure.exit_code);
      else if (reachedEnd.has(task)) outcomes.set(task, { outcome: "passed", failing: [] });
      if (!resume || !remaining.delete(task)) continue;
      settled.add(task);
      if (failure) rejected.add(task);
      for (const file of groupFiles(group)) (failure ? failedFiles : passedFiles).add(file);
    }
    const retrySerially = limit > 1 && tasks.some((task) => remaining.has(task.task_name));
    const retrying =
      resume && remaining.size > 0 && (retryAfterSleep || settled.size > 0 || retrySerially);
    const recorded = retrying ? settled : groups;
    for (const timing of timings.entries) {
      const task = testGroupTask(timing.files);
      if (recorded.has(task)) durations.set(task, timing);
    }
    for (const { task_name: task, result } of tasks) {
      const end = taskEnd(result);
      if (recorded.has(task) && end !== undefined) replayed.set(task, end === "replayed");
    }
    if (result.ok) {
      output += timings.cleanedOutput;
      break;
    }
    if (retryAfterSleep && retrying) {
      sleepRetried = true;
      output +=
        "\ncheck:changed: the machine slept during the tests; retrying unfinished or failed groups.\n";
    } else {
      ok = false;
    }
    const failures = extractOutputMarkers(
      timings.cleanedOutput,
      FAILURE_MARKER,
      decodeOutputMarker,
    );
    const named = failures.entries.flatMap((entry) => parseTestFailures([entry]));
    // `named` leaves out a failure it cannot list, such as one with a long name, and its file failed all the same.
    const marked = new Set(failures.entries.filter(namesFile).map(({ file }) => file));
    const failed = tasks.filter(({ result }) => taskEnd(result) === "failed");
    // Fail-fast rejects no group: what fails in its last attempt is final.
    confirmed ||= rejected.size > 0 || (!resume && (failed.length > 0 || named.length > 0));
    if (retrying) {
      const { kept, details } = settledGroupOutput(
        failures.cleanedOutput,
        passedFiles,
        failedFiles,
      );
      output += kept;
      discarded += details + named.map((test) => `\n${formatTestFailureMarker(test)}`).join("");
      for (const task of failed)
        for (const file of groupFiles(groups.get(task.task_name) ?? [])) discardedFiles.add(file);
    } else {
      output += failures.cleanedOutput;
    }
    const ended = new Set(
      tasks.flatMap(({ task_name: task, result }) => {
        const exitCode = result.Spawned?.outcome.Failed?.exit_code;
        const completed = exitCode === undefined ? taskEnd(result) : isResultExit(exitCode);
        return completed && reachedEnd.has(task) ? [task] : [];
      }),
    );
    for (const [task, group] of groups) {
      const failing = groupFiles(group).filter((file) => marked.has(file));
      if (ended.has(task)) {
        if (failedExits.has(task)) outcomes.set(task, { outcome: "failed", failing });
      } else if (failing.length > 0) {
        interrupted.set(task, new Set([...(interrupted.get(task) ?? []), ...failing]));
      }
      if (rejected.has(task) && !named.some(({ file }) => failing.includes(file))) {
        yield* Console.log(`FAIL: ${groupName(group)}`);
      }
    }
    for (const test of named) {
      const inRejected = failedFiles.has(test.file);
      if (retrying && !inRejected) continue;
      const key = formatTestFailureMarker(test);
      if (reported.has(key)) continue;
      reported.set(key, test);
      output += `\n${key}`;
      if (inRejected) yield* Console.log(`FAIL: ${test.file} > ${test.name}`);
    }
    if (!retrying) {
      if (failFast && !retryAfterSleep)
        output += options.landing
          ? "\ncheck:changed: a test group failed under the landing turn; the remaining groups were not run.\n"
          : "\ncheck:changed: a test group failed in fail-fast mode; the remaining groups were not run.\n";
      break;
    }
    completed.push(...settled);
    options.beforeRetry?.(resultsSoFar());
    // A task can itself exit 137. A serial attempt makes that distinguishable from fail-fast.
    if (!retryAfterSleep && (settled.size === 0 || killedExit === undefined)) limit = 1;
  }
  if (!ok && !confirmed && (discarded.trim() || discardedFiles.size)) {
    const where = discardedFiles.size ? `: ${[...discardedFiles].join(", ")}` : "";
    output += `${discarded}\ncheck:changed: the failures above were not confirmed by a retry${where}.\n`;
  }
  const hits = [...replayed.values()].filter(Boolean).length;
  const slowest = [...durations.entries()]
    .filter(([task]) => replayed.get(task) === false)
    .sort(([, a], [, b]) => b.ms - a.ms)
    .slice(0, 5);
  if (slowest.length)
    yield* Console.log(
      "Slowest test groups run:\n" +
        slowest
          .map(([, { files, ms }]) => `  ${formatSlowTestDuration(ms)}  ${groupName(files)}`)
          .join("\n"),
    );
  return {
    ok,
    output,
    cache: { hits, misses: replayed.size - hits },
    // Whether Vite+'s summaries say of every group that it ran or was replayed.
    accounted: replayed.size === groups.size,
    results: resultsSoFar(),
    failures: [...reported.values()],
  };
});

/** What the canary reads of a run of its one test. */
export const canaryRunOf = ({
  results: [group],
  cache,
  failures,
  output,
}: Effect.Success<ReturnType<typeof runTestGroups>>): CanaryRun => ({
  outcome:
    group === undefined || group.outcome === "unsettled"
      ? undefined
      : group.outcome === "passed" && cache.hits > 0
        ? "replayed"
        : group.outcome,
  interrupted: group !== undefined && group.interrupted.length > 0,
  failed: failures.map(({ name }) => name),
  output,
});

/** Removes what stands beside `current`: the caches of earlier installs, or epochs, which no run opens again. */
export const keepOnlyCache = Effect.fn("checkChanged.keepOnlyCache")(function* (current: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(current);
  if (!(yield* fs.exists(parent))) return;
  for (const entry of yield* fs.readDirectory(parent)) {
    if (entry === path.basename(current)) continue;
    yield* fs.remove(path.join(parent, entry), { recursive: true, force: true });
  }
});

// A package's full suite as budgeted steps. Its configs read the worker cap from T3CODE_TEST_MAX_WORKERS
// (scripts/lib/test-workers.ts), so the suite runs on the slots it holds, not one worker per core.
export const suiteSteps = (
  directories: ReadonlyArray<string>,
  concurrency: number,
  run: (
    directory: string,
    slots: number,
    collect: (chunk: string) => void,
  ) => ReturnType<Step<never>["run"]>,
): Array<Step<never>> =>
  directories.map((directory) => ({
    name: `suite ${directory}`,
    run: (slots, collect) => run(directory, slots, collect),
    // apps/server runs its test files one at a time, so more workers would sit idle.
    workers: directory === "apps/server" ? 1 : concurrency,
    serial: true,
    slowTest: true,
  }));

const LISTED_SCENARIOS = 10;

const NOTHING_RUNNABLE =
  /NO_TESTS \(collection\)\n\d+ tests were collected but none is runnable: ([^;\n]+);/u;
const SKIPPED_SCENARIOS = /^\d+ skipped with test\.skip$/u;
const UNSELECTED_SCENARIOS = /^\d+ file not selected by a positional argument$/u;

/**
 * Whether e2e ran nothing only because each selected scenario is skipped on this system, as one that
 * needs Linux is on a Mac. `--pass-with-no-tests` would also pass a path that names no scenario.
 * In a terminal the output has colors between the words.
 */
const allSkippedHere = (output: string) => {
  const reasons =
    NOTHING_RUNNABLE.exec(NodeUtil.stripVTControlCharacters(output))?.[1]?.split(", ") ?? [];
  return (
    reasons.some((reason) => SKIPPED_SCENARIOS.test(reason)) &&
    reasons.every((reason) => SKIPPED_SCENARIOS.test(reason) || UNSELECTED_SCENARIOS.test(reason))
  );
};

/**
 * The step that runs a change's web scenarios. They run on macOS and Linux only, so on Windows there
 * is none and `skipped` says what the daily run is left with. scripts/e2e.config.ts limits the app's
 * start and each attempt, and `limit` the whole step.
 */
export const webScenarioSteps = (
  scenarios: ReturnType<typeof changedWebScenarios>,
  platform: string,
  limit: Pick<Step<never>, "timeoutSeconds" | "limitSource">,
  run: (
    args: ReadonlyArray<string>,
    collect: (chunk: string) => void,
  ) => ReturnType<Step<never>["run"]>,
): { readonly steps: Array<Step<never>>; readonly skipped: Array<string> } => {
  const files = scenarios.run.map(({ file }) => file);
  if (files.length === 0) return { steps: [], skipped: [] };
  const listed = (names: ReadonlyArray<string>) =>
    names.length > LISTED_SCENARIOS
      ? `${names.slice(0, LISTED_SCENARIOS).join(", ")} and ${names.length - LISTED_SCENARIOS} more`
      : names.join(", ");
  if (platform === "win32") {
    const skipped = listed([...files, ...scenarios.left]);
    return { steps: [], skipped: [`web scenarios skipped on Windows: ${skipped}`] };
  }
  const note = scenarios.run.map(({ file, reason }) => `${file}: ${reason}`);
  if (scenarios.left.length > 0) {
    note.push(`left to the daily run, past the limit: ${listed(scenarios.left)}`);
  }
  const args = [
    "run",
    "--filter",
    "@t3tools/scripts",
    "scenarios",
    "--target=web",
    "--retries=1",
    "--video=retain-on-failure",
    "--trace=retain-on-failure",
    ...files.map((file) => file.replace(/^scripts\//, "")),
  ];
  return {
    steps: [
      {
        name: `web scenarios (${files.length} files)`,
        run: (_slots, collect) =>
          run(args, collect).pipe(
            Effect.map((result) =>
              // Linux runs every scenario, so one skipped there is a mistake.
              !result.ok && platform !== "linux" && allSkippedHere(result.output)
                ? {
                    ...result,
                    ok: true,
                    note: [
                      ...note,
                      `nothing ran: every selected scenario is skipped on ${platform}`,
                    ],
                  }
                : { ...result, note },
            ),
          ),
        serial: true,
        slowTest: true,
        ...limit,
      },
    ],
    skipped: [],
  };
};

// Without -z, Git quotes a path that holds a quote, backslash, control or non-ASCII character.
const gitNames = (root: string, objects: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(
    git(root, args, { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectory(objects) }),
    (stdout) => Effect.try({ try: () => gitPaths(stdout), catch: String }),
  );

interface CheckoutState {
  readonly hash: string;
  /** Each on-disk executable's execute bits, by path, so that a change can name its file. */
  readonly executables: ReadonlyMap<string, string>;
}

// Cached passes key on the files tests read, which leave out modes, link targets and gitlink
// commits. Git's modes leave out the execute bits of files it trusts the index for, of symlinks it
// checks out as files, and of files in embedded repositories, so also key on the on-disk execute
// bits and access of every file outside .git, .t3 and installed node_modules.
export const checkoutState = Effect.fn("checkChanged.checkoutState")(function* (input: {
  readonly root: string;
  readonly objects: string;
  readonly tree: string;
}) {
  const { root, objects, tree } = input;
  const inRoot = (file: string) => NodePath.join(root, file);
  const names = (args: ReadonlyArray<string>) => gitNames(root, objects, args);
  const executables = new Map<string, string>();
  const hash = NodeCrypto.createHash("sha256");
  const state = (): CheckoutState => {
    for (const [file, bits] of [...executables].sort(([a], [b]) => (a < b ? -1 : 1))) {
      hash.update(`executable on disk\0${bits}\0${file}\0`);
    }
    return { hash: hash.digest("hex"), executables };
  };
  for (const entry of yield* names(["ls-tree", "-r", "-z", tree])) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , object] = entry.slice(0, tab).split(" ");
    if (mode === "100644") continue;
    const content = mode === "120000" || mode === "160000" ? object : "";
    hash.update(`${mode}\0${content}\0${entry.slice(tab + 1)}\0`);
  }
  // Windows files carry no execute bits.
  if ((yield* HostProcess.Platform) === "win32") return state();
  const target = Option.liftThrowable((file: string) => NodeFS.statSync(inRoot(file)));
  const runnable = Option.liftThrowable((file: string) =>
    NodeFS.accessSync(inRoot(file), NodeFS.constants.X_OK),
  );
  // Git lists an embedded repository, and checks out a gitlink, as one directory.
  const add = (file: string): void => {
    const entry = unlessAbsent(() => NodeFS.lstatSync(inRoot(file)));
    if (entry?.isDirectory()) {
      for (const child of NodeFS.readdirSync(inRoot(file), {
        encoding: "buffer",
        withFileTypes: true,
      })) {
        const [name] = gitPaths(child.name);
        if (!(child.isDirectory() && (name === ".git" || name === "node_modules"))) {
          add(`${file}/${name}`);
        }
      }
      return;
    }
    // A link that leads nowhere or loops is no file anyone may run.
    const info = entry?.isSymbolicLink() ? Option.getOrUndefined(target(file)) : entry;
    // A runner in the file's group, or outside it, may run a file its owner may not, so any
    // execute bit is an input, beside whether this runner may.
    if (info?.isFile() && (info.mode & 0o111) !== 0) {
      const bits = (info.mode & 0o111).toString(8).padStart(3, "0");
      const mayRun = Option.isSome(runnable(file));
      executables.set(file, mayRun ? bits : `${bits}, not for this user`);
    }
  };
  // Where core.ignoreCase is on, Git's listings leave out an untracked file whose name differs from
  // a tracked one only in case.
  const others = yield* names([
    "-c",
    "core.ignoreCase=false",
    "ls-files",
    "-z",
    "--others",
    "--",
    ":(exclude,glob)**/node_modules/**",
    // A dev server's home: its agents write and delete programs there while tests run.
    ":(exclude,glob).t3/**",
    // The first dev server or web scenario in a checkout builds the monitor here.
    ":(exclude,glob)native/resource-monitor/target/**",
  ]);
  const listed = new Set([...(yield* names(["ls-files", "-z"])), ...others].filter(Boolean));
  yield* Effect.try({
    try: () => {
      for (const file of listed) add(file.replace(/\/$/, ""));
    },
    catch: (cause) => `check:changed cannot read the checkout's files: ${String(cause)}`,
  });
  return state();
});

// Enough to find what wrote inside the checkout without burying the summary under a mass edit.
const CHANGED_PATHS_SHOWN = 20;

// The tree's changes, then the change's own files whose bytes on disk changed where the tree did not.
export const changedPaths = (
  tree: ReadonlyArray<{ readonly status: string; readonly path: string }>,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
) => {
  const named = new Set(tree.map((change) => change.path));
  const bytesOnly = [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => !named.has(file) && before.get(file) !== after.get(file))
    .sort();
  return [
    ...tree.map((change) => `${change.status}\t${change.path}`),
    ...bytesOnly.map((file) => `M\t${file} (bytes on disk only, such as line endings)`),
  ];
};

export const changedWhileCheckingMessage = (paths: ReadonlyArray<string>) =>
  [
    "  FAIL  files changed while the checks ran, so their results can mix old and new code. Run again.",
    "        A path nobody edited is one a check or tool wrote inside the checkout: make it write",
    "        under os.tmpdir() or a gitignored folder. Changed since the run started:",
    ...paths.slice(0, CHANGED_PATHS_SHOWN).map((line) => `        ${line}`),
    ...(paths.length > CHANGED_PATHS_SHOWN
      ? [`        and ${paths.length - CHANGED_PATHS_SHOWN} more`]
      : []),
  ].join("\n");

export const formatErasedTypeOnlyMessage = (files: ReadonlyArray<string>): string | undefined => {
  if (files.length === 0) return undefined;
  const sorted = files.toSorted();
  const shown = sorted.slice(0, CHANGED_PATHS_SHOWN);
  const rest = sorted.length - shown.length;
  const list = rest > 0 ? `${shown.join(", ")}, and ${rest} more` : shown.join(", ");
  return `check:changed: skipping runtime importer fan-out for ${sorted.length} provably erased type-only ${sorted.length === 1 ? "edit" : "edits"} (typecheck, colocated, and source-reading tests kept): ${list}`;
};

// What the test step's results depend on beyond its test files: the bytes of the changed files, the
// ignored files tests read, the install, the checkout's modes and names, and Git's environment.
interface TestInputs {
  readonly source: string;
  readonly sources: ReadonlyMap<string, string>;
  readonly ignored: ReadonlyMap<string, string>;
  readonly install: string;
  readonly state: CheckoutState;
  readonly git: GitEnvironment | null;
}

const differingFiles = (before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file))
    .sort();

const checkoutStateChanges = (before: CheckoutState, after: CheckoutState) => {
  if (before.hash === after.hash) return [];
  const files = differingFiles(before.executables, after.executables).map((file) => {
    const [was, now] = [before, after].map(({ executables }) => executables.get(file) ?? "none");
    return `${file} (execute bits ${was}, now ${now})`;
  });
  return files.length > 0 ? files : ["the checked tree's modes, link targets or gitlinks"];
};

/** What else the checks read besides the checked files: what Git ignores, and the install. */
interface GeneratedInputs {
  readonly ignored: ReadonlyMap<string, string>;
  readonly install: string;
}

const generatedChanges = (before: GeneratedInputs, after: GeneratedInputs) => [
  ...differingFiles(before.ignored, after.ignored),
  ...(before.install === after.install ? [] : ["node_modules install"]),
];

const testInputChanges = (before: TestInputs, after: TestInputs) => {
  const sources = differingFiles(before.sources, after.sources);
  return [
    ...sources,
    ...(sources.length === 0 && before.source !== after.source ? ["the checked tree"] : []),
    ...differingFiles(before.ignored, after.ignored).map((file) => `${file} (ignored input)`),
    ...(before.install !== after.install ? ["the installed dependencies"] : []),
    ...checkoutStateChanges(before.state, after.state),
    ...gitEnvironmentChanges(before.git, after.git),
  ];
};

const unpublishedTestsNote = (failures: ReadonlyArray<string>) =>
  failures.length === 0
    ? []
    : [
        "test results not shared with later runs, which rerun these groups:",
        ...failures.map((failure) => `  ${failure}`),
      ];
const discardedTestsNote = (changes: ReadonlyArray<string>) => [
  "test results discarded, whatever the tests reported: these inputs changed while they ran or could",
  "not be compared.",
  "A path nobody edited is one a step or tool wrote. Run again. Changed:",
  ...changes.slice(0, CHANGED_PATHS_SHOWN).map((change) => `  ${change}`),
  ...(changes.length > CHANGED_PATHS_SHOWN
    ? [`  and ${changes.length - CHANGED_PATHS_SHOWN} more`]
    : []),
];

// Loading Metro's config writes the mobile app's generated modules, ignored files the test step reads
// as inputs. knip and a mobile test load it while the tests run, so check:changed loads it before it
// fingerprints the inputs, and those later loads find every module current.
const INPUT_WRITING_CONFIGS = ["apps/mobile/metro.config.js"];
const CONFIG_LOAD_SECONDS = 300;

// A config that fails to load here fails again where knip or a test loads it, which reports why.
const loadConfig = Effect.fn("checkChanged.loadConfig")(function* (
  root: string,
  platform: NodeJS.Platform,
  file: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const started = yield* Clock.currentTimeMillis;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* endingWindowsTrees(spawner, platform, "always").spawn(
        ChildProcess.make(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            "await (await import(process.env.CHECK_CHANGED_CONFIG)).default",
          ],
          {
            cwd: root,
            extendEnv: true,
            env: {
              ...clearMetricsEnv(),
              CHECK_CHANGED_CONFIG: NodeURL.pathToFileURL(NodePath.join(root, file)).href,
            },
            forceKillAfter: "5 seconds",
          },
        ),
      );
      const [output, exitCode] = yield* Effect.all([collectBytes(handle.all), handle.exitCode], {
        concurrency: "unbounded",
      });
      return exitCode === 0 ? "" : `exited with ${exitCode}:\n${output.toString().trimEnd()}`;
    }),
  ).pipe(Effect.catch((error) => Effect.succeed(error.message)));
  const failure = yield* awakeTimeoutOption(run, CONFIG_LOAD_SECONDS);
  const seconds = (((yield* Clock.currentTimeMillis) - started) / 1000).toFixed(1);
  if (Option.isNone(failure) || failure.value !== "") {
    const reason = Option.isNone(failure)
      ? `did not finish within ${CONFIG_LOAD_SECONDS}s`
      : failure.value;
    yield* Console.warn(
      `check:changed: loading ${file} ${reason}\nknip or a mobile test may write its generated files while the tests run.`,
    );
    return;
  }
  yield* Console.log(`check:changed: loaded ${file} in ${seconds}s`);
});

const checkChangedRun = Effect.fn("checkChanged.run")(function* (
  input: {
    readonly ref: Option.Option<string>;
    readonly concurrency: Option.Option<number>;
    readonly timeout: Option.Option<number>;
    readonly suites: ReadonlyArray<string>;
    readonly audit: boolean;
  },
  metrics: {
    readonly onSlotWaitMs: (ms: number, underTurnMs: number | undefined) => void;
    readonly slotWaitMs: () => number;
    readonly onStep: RecordStep;
    readonly onCheckMode: (mode: CheckMode) => void;
    readonly onTestCache: (testCache: TestCacheMetrics) => void;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);
  // First of all, so that whatever stops this run or the comparison itself, the silence of the comparison counts and
  // is heard.
  const cacheDirectory = yield* budgetDirectory(root);
  const now = yield* DateTime.now;
  yield* Effect.try({
    try: () => startCacheAudit(cacheDirectory, DateTime.formatIso(now)),
    catch: String,
  }).pipe(
    Effect.catch((error) =>
      Console.warn(`check:changed: could not start the cache audit: ${error}`),
    ),
  );
  for (const alert of auditAlerts(readCacheAudit(cacheDirectory), DateTime.toEpochMillis(now))) {
    yield* Console.log(alert);
  }
  // Runtime selection can change without a source edit, so check before accepting cached results.
  const platform = yield* HostProcess.Platform;
  const probe = yield* prepare(
    "Node runtime",
    spawnCommand(
      spawner,
      platform,
      [process.execPath, [inRoot(".github/scripts/check-node-runtime.cjs")]],
      root,
    ),
  );
  if (!probe.ok) return yield* Effect.fail(probe.output);
  yield* Console.log(probe.output.trimEnd());
  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  yield* Effect.sync(() => {
    const systemTmp = NodeOS.tmpdir();
    sweepStaleTempDirs();
    if (platform === "linux" && SHM_TEMP_BASE !== systemTmp) {
      sweepStaleTempDirs({ dir: SHM_TEMP_BASE });
    }
    if (platform !== "win32" && POSIX_SHORT_TEMP_BASE !== systemTmp) {
      sweepStaleTempDirs({ dir: POSIX_SHORT_TEMP_BASE });
    }
  });
  yield* Effect.try({ try: () => expireFailedTrees(root), catch: String }).pipe(
    Effect.catch((error) =>
      Console.warn(`check:changed: could not remove expired failed trees: ${error}`),
    ),
  );
  // The landing command (.github/scripts/landing-turn.cjs) gives its checks the turn it holds,
  // and sets CHECK_CHANGED_FAIL_FAST=1 for every landing check (including pre-wait and speculative).
  const shard = Option.getOrUndefined(yield* Config.option(Config.String("T3_WINDOWS_CHECK_PART")));
  // No landing waits for the `tests` job (.github/scripts/windows-tests.cjs), whose caller wants every failure.
  const requestedTests =
    shard === "tests"
      ? [
          ...new Set(
            (yield* Config.String("T3_WINDOWS_CHECK_TESTS").pipe(Config.withDefault("")))
              .split("\n")
              .map((file) => file.trim())
              .filter((file) => file !== ""),
          ),
        ]
      : undefined;
  const explicit = new Set(requestedTests?.filter((file) => !file.startsWith(EDITED_TEST)));
  const edited = requestedTests
    ?.filter((file) => file.startsWith(EDITED_TEST))
    .map((file) => file.slice(EDITED_TEST.length))
    .filter((file) => !explicit.has(file));
  const namedTests = edited && [...explicit, ...edited];
  const landingTurn = Option.isSome(yield* Config.option(Config.String("T3_LANDING_TURN")));
  const failFastSet =
    Option.getOrElse(yield* Config.option(Config.String(CHECK_FAIL_FAST_ENV)), () => "").trim() ===
    "1";
  // A landing counts its check's pass as the whole change's, and a Windows part checks only some of it.
  if (shard !== undefined && (landingTurn || failFastSet)) {
    return yield* Effect.fail(
      "T3_WINDOWS_CHECK_PART runs one part of the check, and a landing needs all of it. Unset it.",
    );
  }
  const landing = landingTurn || (shard !== undefined && namedTests === undefined);
  const prioritySlots =
    Option.getOrElse(
      yield* Config.option(Config.String(CHECK_SLOT_PRIORITY_ENV)),
      () => "",
    ).trim() === "1";
  const failFast = landing || failFastSet;
  metrics.onCheckMode(failFast ? "fail-fast" : "full");
  if (input.audit && (failFast || shard !== undefined || input.suites.length > 0)) {
    return yield* Effect.fail(
      `${AUDIT_COMMAND} runs every check to its end. Run it without --suites, a landing turn, T3_WINDOWS_CHECK_PART and ${CHECK_FAIL_FAST_ENV}.`,
    );
  }
  if (input.audit && Option.isSome(input.ref)) {
    return yield* Effect.fail(
      `${AUDIT_COMMAND} compares the passes of origin/main only, since later runs trust what it finds. Run it without a ref.`,
    );
  }
  const promotionFile = Option.getOrUndefined(
    yield* Config.option(Config.String(CHECK_PROMOTION_FILE_ENV)),
  );
  const concurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const home = yield* HostProcess.HomeDirectory;
  const hostname = yield* HostProcess.Hostname;
  const { settings: checkPolicy } = yield* Effect.sync(() =>
    readMachineCheckPolicy(home, hostname),
  );
  const hostCores = NodeOS.cpus().length || NodeOS.availableParallelism();
  const slotBudget = Option.getOrElse(
    yield* override("slot-budget", Option.none(), CHECK_SLOT_BUDGET_ENV),
    () => hostSlotBudget(hostCores, NodeOS.totalmem(), checkPolicy?.max_workers),
  );
  const workerOptions = checkPolicy !== null ? { maxWorkers: checkPolicy.max_workers } : {};
  const timeoutOverride = yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT");
  const explicitTimeout = Option.isSome(timeoutOverride);
  const timeoutSeconds = Option.getOrElse(timeoutOverride, () => DEFAULT_STEP_SECONDS);
  const testStepBudget = yield* override(
    "test-step-max",
    Option.none(),
    "CHECK_CHANGED_TEST_STEP_MAX",
  );
  const testStepMaxSeconds = testStepTimeoutSeconds(timeoutOverride, testStepBudget);
  const limitSource = (test: boolean) =>
    Option.isSome(input.timeout)
      ? "--timeout"
      : explicitTimeout
        ? "CHECK_CHANGED_TIMEOUT"
        : test && Option.isSome(testStepBudget)
          ? "CHECK_CHANGED_TEST_STEP_MAX"
          : "default";
  const testStepLimit = { timeoutSeconds: testStepMaxSeconds, limitSource: limitSource(true) };

  if (input.suites.length > 0) {
    for (const directory of input.suites) {
      const manifest = path.join(root, directory, "package.json");
      const hasTest = yield* fs.readFileString(manifest).pipe(
        Effect.map(hasPackageTestScript),
        Effect.orElseSucceed(() => false),
      );
      if (!hasTest) {
        return yield* Effect.fail(
          `check:changed: ${directory} has no package.json with a test script.`,
        );
      }
    }
    const results = yield* runSteps(
      suiteSteps(input.suites, concurrency, (directory, slots, collect) =>
        spawnVpIsolated(
          fs,
          spawner,
          platform,
          ["run", "--filter", `./${directory}`, "test"],
          root,
          { T3CODE_TEST_MAX_WORKERS: String(slots) },
          collect,
        ),
      ),
      {
        concurrency,
        slotBudget,
        ...workerOptions,
        ...testStepLimit,
        slotDirectory: yield* hostBudgetDirectory(),
        landing,
        prioritySlots,
        promotionFile,
        failFast,
        onSlotWaitMs: metrics.onSlotWaitMs,
        onStep: metrics.onStep,
      },
    );
    const waitedMs = metrics.slotWaitMs();
    yield* Console.log(
      [
        "\ncheck:changed suites summary",
        ...timeoutSummary(results),
        ...results.map((r) => `  ${r.outcome}  ${r.name}  ${r.time}`),
        ...(waitedMs >= 50 ? [`  slot wait: ${(waitedMs / 1000).toFixed(1)}s`] : []),
      ].join("\n"),
    );
    return results.every((result) => result.outcome === "pass");
  }

  // The checked tree's objects, which in the repository nothing would reference.
  const objects = yield* makeScopedTempDir(fs, "t3-check-changed-objects-", platform);
  const names = (args: ReadonlyArray<string>) => gitNames(root, objects, args);
  const paths = (command: string, ...args: Array<string>) =>
    names([command, "-z", ...args]).pipe(Effect.map((listed) => listed.filter(Boolean)));

  const { ref, base } = yield* input.audit ? auditedBase(root) : comparisonBase(root, input.ref);

  // .vite-hooks/pre-push lets a push to main through only for a tree with a pass recorded here.
  // Read before the files are listed, and again before a pass is recorded or cached, so a pass
  // never covers a tree that differs from the one the checks selected their files from.
  const checkedTree = Effect.try({
    try: () => workingTree(root, objects),
    catch: (cause) => `check:changed cannot read the working tree: ${String(cause)}`,
  });
  const tree = yield* checkedTree;
  const changesBetween = (earlier: string, current: string) =>
    paths("diff-tree", "-r", "--no-renames", "--name-status", earlier, current).pipe(
      Effect.map((fields) =>
        fields.flatMap((status, index) =>
          index % 2 === 0 ? [{ status, path: fields[index + 1] ?? "" }] : [],
        ),
      ),
    );
  const treeUnchanged = Effect.gen(function* () {
    const current = yield* checkedTree;
    if (current === tree) return true;
    const changes = yield* changesBetween(tree, current);
    yield* Console.log(changedWhileCheckingMessage(changedPaths(changes, new Map(), new Map())));
    return false;
  });
  // Asked once a pass is recorded, or where none is, at the end: a comparison that finds wrong passes earlier than
  // that is seen here, and one that finds them later retires the recorded pass for whoever reads it.
  const passStands = Effect.fnUntraced(function* (epoch: string | null) {
    if (passCounts(cacheDirectory, epoch)) return true;
    yield* Console.log(
      "  FAIL  an uncached comparison found wrong cached passes while this ran, and it may rest on one. Run again.",
    );
    return false;
  });
  // `epoch` names the audit's epoch whose passes the run replayed, which its own pass rests on; null without any.
  const recordCheckedPass = Effect.fnUntraced(function* (epoch: string | null, run?: CheckedRun) {
    yield* Effect.try({
      try: () => recordPass(root, tree, base, { epoch, ...run }),
      catch: (cause) =>
        `check:changed passed but cannot record it for the push gate: ${String(cause)}`,
    });
    if (!(yield* passStands(epoch))) return false;
    const head = (yield* git(root, ["rev-parse", "HEAD^{tree}"])).toString().trim();
    yield* Console.log(
      head === tree
        ? "  push gate: recorded this pass for HEAD"
        : "  push gate: recorded this pass for the working tree, not HEAD: commit every change as it is, untracked files included, or main refuses the push",
    );
    return true;
  });
  const recordPassWithoutTests = Effect.gen(function* () {
    if (!(yield* treeUnchanged)) return false;
    return yield* recordCheckedPass(null);
  });

  // The files the checked tree changes, as a commit of the checkout under Git's own settings would
  // hold them. --no-renames lists a rename as its old and new path, as CI does.
  const changedIn = (current: string, against: string) =>
    paths("diff-tree", "-r", "--name-only", "--no-renames", against, current);
  const files = (yield* changedIn(tree, base)).sort();

  if (input.audit && files.length > 0) {
    return yield* Effect.fail(
      `${AUDIT_COMMAND} compares the passes of main, and this checkout changes ${files.length} files of ${base.slice(0, 12)} (${ref}). Run it with nothing uncommitted.`,
    );
  }
  if (files.length === 0 && namedTests === undefined && !input.audit) {
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return shard === undefined ? yield* recordPassWithoutTests : true;
  }
  yield* Console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);
  const { files: workspaceFiles, regularFiles: regularWorkspaceFiles } = parseTreeEntries(
    yield* paths("ls-tree", "-r", tree),
  );
  if (namedTests !== undefined) {
    const unknown = namedTests.filter(
      (file) => !regularWorkspaceFiles.has(file) || !isTestFile(file),
    );
    if (namedTests.length === 0 || unknown.length > 0) {
      return yield* Effect.fail(
        `T3_WINDOWS_CHECK_TESTS must name test files of this commit, one per line: ${unknown.join(", ") || "it names none"}.`,
      );
    }
  }
  // Where core.ignoreCase is on for a disk that tells case apart, Git can record a name the disk
  // does not hold, whose checks would then find nothing.
  const requireOnDisk = Effect.fn("checkChanged.requireOnDisk")(function* (
    candidates: Iterable<string>,
  ) {
    const missing = yield* Effect.try({
      try: () =>
        [...candidates].filter(
          (file) =>
            workspaceFiles.has(file) &&
            unlessAbsent(() => NodeFS.lstatSync(inRoot(file))) === undefined,
        ),
      catch: (cause) => `check:changed cannot read the working tree: ${String(cause)}`,
    });
    if (missing.length === 0) return;
    return yield* Effect.fail(
      `check:changed: the checked tree holds ${missing.join(", ")}, which the disk does not ` +
        "hold under that name. Git may ignore case (core.ignoreCase) on a disk that tells it apart.",
    );
  });
  yield* requireOnDisk(files);
  const durations = yield* Effect.try({
    try: () => readServerDurations(root),
    catch: (cause) => `check:changed cannot read server test durations: ${String(cause)}`,
  });
  const stale = Object.keys(durations).filter(
    (file) =>
      !file.startsWith("apps/server/") || !TEST_FILE.test(file) || !regularWorkspaceFiles.has(file),
  );
  if (stale.length) {
    return yield* Effect.fail(
      `Stale server test durations: ${stale.join(", ")}. Remove or rename these keys in shardWeights.json.`,
    );
  }
  const invalidUncached = yield* Effect.try({
    try: () =>
      invalidUncachedTests(
        [...new Set([...uncachedTests, ...hostUncachedTests])],
        regularWorkspaceFiles,
        (file) => unlessAbsent(() => NodeFS.lstatSync(inRoot(file)))?.isFile() === true,
      ),
    catch: (cause) => `check:changed cannot read the working tree: ${String(cause)}`,
  });
  if (invalidUncached.length > 0) {
    return yield* Effect.fail(
      `check:changed: uncached test list names entries that are not regular files Git lists: ${invalidUncached.join(", ")}. ` +
        "Update uncachedTests in scripts/check-changed.ts or " +
        "hostUncachedTests in scripts/lib/cached-tests.ts when a listed test is renamed or removed.",
    );
  }

  const vp = (
    args: ReadonlyArray<string>,
    cwd = root,
    collect: (chunk: string) => void = () => {},
  ) => spawnVp(spawner, platform, args, cwd, {}, collect);

  // A rebase or pull can change pnpm-lock.yaml under an older install, so check against the
  // dependencies CI installs from it. Up to date, this takes about a second.
  const install = yield* prepare(
    "vp install",
    vp(["install", "--frozen-lockfile", "--prefer-offline"]),
  );
  if (!install.ok) {
    return yield* Effect.fail(`check:changed could not install pnpm-lock.yaml:\n${install.output}`);
  }

  for (const config of INPUT_WRITING_CONFIGS) {
    if (yield* fs.exists(inRoot(config))) yield* loadConfig(root, platform, config);
  }

  const hostCapabilities = yield* Effect.promise(probeHostCapabilities);
  const testGit = gitEnvironment();
  const testRuntime = changedTestRuntime(
    platform,
    yield* HostProcess.Architecture,
    hostCapabilities,
    testGit,
  );
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  // Only uncached tasks get the provider variables this opt-in keeps for a live run.
  const keepProviderEnv =
    Option.getOrElse(
      yield* Config.option(Config.String("T3CODE_TEST_KEEP_PROVIDER_ENV")),
      () => "",
    ) === "1";
  // Hashes each file's digest and returns the digests, which name a file whose bytes changed.
  const addFiles = (hash: NodeCrypto.Hash, paths: ReadonlyArray<string>) =>
    Effect.forEach(paths, (file) =>
      Effect.gen(function* () {
        // Untracked nested repositories are listed as directories.
        const info = yield* Effect.option(fs.stat(inRoot(file)));
        const digest =
          Option.isSome(info) && info.value.type === "File"
            ? NodeCrypto.createHash("sha256")
                .update(yield* fs.readFile(inRoot(file)))
                .digest("hex")
            : "";
        hash.update(`\0${file}\0${digest}`);
        return [file, digest] as const;
      }),
    ).pipe(Effect.map((digests) => new Map(digests)));
  const sourceFingerprint = Effect.fn("checkChanged.sourceFingerprint")(function* (
    against: string,
  ) {
    const hash = NodeCrypto.createHash("sha256");
    // CI changes test behavior (vite.config.ts rejects .only under CI). The tree holds what the
    // diff and the bytes below leave out, such as an untracked file's mode.
    const current = yield* checkedTree;
    hash.update(`${testRuntime}\0${against}\0${current}\0${ci}\0`);
    hash.update(
      yield* git(root, [
        "diff",
        "--binary",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        against,
        "--",
      ]),
    );
    // The diff normalizes line endings, but the formatter reads the bytes on disk.
    const bytes = yield* addFiles(hash, yield* changedIn(current, against));
    return { hash, tree: current, bytes };
  });
  const installed = () => Effect.try({ try: () => installFingerprint(root), catch: String });
  const testInputs = Effect.fn("checkChanged.testInputs")(function* (
    head: string,
    git: GitEnvironment | null,
  ) {
    const install = yield* installed();
    const state = yield* checkoutState({ root, objects, tree: yield* checkedTree });
    const { hash, bytes: sources } = yield* sourceFingerprint(head);
    const ignored = yield* addFiles(
      NodeCrypto.createHash("sha256"),
      (yield* ignoredInputs(root)).filter(isTestInput),
    );
    const inputs: TestInputs = {
      source: hash.digest("hex"),
      sources,
      ignored,
      install,
      state,
      git,
    };
    return inputs;
  });
  const fingerprints = Effect.fn("checkChanged.fingerprints")(function* (against: string) {
    const { hash, tree: checked, bytes } = yield* sourceFingerprint(against);
    const source = hash.copy().digest("hex");
    const ignored = yield* addFiles(hash, yield* ignoredInputs(root));
    const install = yield* installed();
    return {
      source,
      tree: checked,
      bytes,
      ignored,
      install,
      inputs: hash.update(install).digest("hex"),
    };
  });
  const fingerprintStarted = yield* Clock.currentTimeMillis;
  const before = yield* fingerprints(base);
  yield* Console.log(
    `check:changed: fingerprinted inputs in ${(((yield* Clock.currentTimeMillis) - fingerprintStarted) / 1000).toFixed(1)}s`,
  );
  // Decides whether anything below may answer with an earlier run's pass (scripts/lib/cache-audit.ts).
  const recorded = readCacheAudit(cacheDirectory);
  const uncachedReason = whyUncached(recorded, yield* Clock.currentTimeMillis);
  const trusted = uncachedReason === undefined;
  if (!trusted && !input.audit) yield* Console.log(uncachedReason);
  const suspended = new Set(Object.keys(recorded.audit?.suspended ?? {}));
  // Every pass this run replays or records for later ones belongs to one epoch of the audit, so a comparison that
  // finds wrong passes retires all of them by changing it, whichever run still writes them.
  const epoch = recorded.audit?.epoch;
  const replayable = trusted ? epoch : undefined;
  // A pass whose edits the cache can miss is wrong for whoever replays it, so then none is recorded either.
  const publishable = recorded.audit?.distrusted === undefined ? epoch : undefined;
  const staticPasses = replayable === undefined ? undefined : checkoutCache(root, replayable);
  if (staticPasses !== undefined && !input.audit) {
    yield* keepOnlyCache(staticPasses).pipe(
      Effect.catch((error) =>
        Console.warn(`check:changed: could not remove retired passes: ${error.message}`),
      ),
    );
  }
  const sharedPasses = (epoch: string, install: string) =>
    testCachePartition(path.join(cacheDirectory, "tests"), `${epoch}-${install}`);
  const key = `${epoch ?? "none"}:${before.inputs}`;
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  // A missing or unreadable cache is a miss, never a failure.
  const cached = yield* fs
    .readFileString(cachePath)
    .pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
  const previousPass = Option.filter(
    cached,
    (entry) => trusted && !input.audit && suspended.size === 0 && entry.key === key,
  );

  // The epoch of the first pass that a step replays. A run that replays none did all its checks itself, so no later
  // finding about recorded passes reaches it.
  let restsOn: string | null = null;
  const noteReplayed = () => {
    restsOn = epoch ?? "none";
  };

  // `fs.exists` fails where a file stands in for a directory on the path.
  const isFile = (file: string) =>
    Effect.try({
      try: () => isFileAt(inRoot(file)),
      catch: (cause) => `check:changed cannot read ${file}: ${String(cause)}`,
    });
  // .repos holds read-only vendored references: no check reads them, and an upstream sync changes thousands.
  const present = yield* Effect.filter(
    files.filter((file) => !isReferenceRepoPath(file)),
    isFile,
  );
  const code = present.filter((file) => CODE.test(file));
  const packages = readWorkspace();
  const { affected, direct, outputs } = decide(files, packages, input.audit);

  // Changed test files, the test files beside a changed source file
  // (foo.ts -> foo.test.ts, foo.browser.test.tsx), and the tests that reach a
  // changed file through test code, such as a provider's replay fixtures
  // through its adapter's testkit, or through one production importer.
  const tests = adjacentTests(workspaceFiles, code);
  const dependencyInputs = ["pnpm-lock.yaml", "pnpm-workspace.yaml"];
  const baseText = (file: string) =>
    git(root, ["show", `${base}:${file}`]).pipe(
      Effect.map((stdout) => stdout.toString()),
      Effect.orElseSucceed(() => ""),
    );
  const baseTexts = new Map<string, string>();
  const afterTexts = new Map<string, string>();
  if (files.some((file) => dependencyInputs.includes(file) || file.startsWith("patches/"))) {
    for (const file of dependencyInputs) {
      baseTexts.set(file, yield* baseText(file));
      afterTexts.set(
        file,
        yield* fs.readFileString(inRoot(file)).pipe(Effect.orElseSucceed(() => "")),
      );
    }
  }
  const contents = new Map<string, string>();
  yield* Effect.forEach(
    [...workspaceFiles].filter((file) => CODE.test(file) && !isReferenceRepoPath(file)),
    (file) =>
      Effect.gen(function* () {
        // A tracked file deleted in the working tree references nothing.
        if (!(yield* isFile(file))) return;
        contents.set(file, yield* fs.readFileString(inRoot(file)).pipe(Effect.orDie));
      }),
    { concurrency: 64, discard: true },
  );
  const erasedTypeOnly = new Set<string>();
  const modifiedRegularFiles = yield* names([
    "diff-tree",
    "-r",
    "--no-renames",
    "--raw",
    "-z",
    base,
    tree,
  ]).pipe(
    Effect.map((fields) =>
      parseModifiedRegularFiles(fields).filter(
        (file) => !isTest(file) && !isReferenceRepoPath(file) && isErasedTypeEditCandidate(file),
      ),
    ),
    Effect.orElseSucceed(() => [] as Array<string>),
  );
  yield* Effect.forEach(
    modifiedRegularFiles,
    (file) =>
      Effect.gen(function* () {
        const beforeBytes = yield* Effect.option(git(root, ["show", `${base}:${file}`]));
        if (Option.isNone(beforeBytes)) return;
        const afterBytes = yield* Effect.option(fs.readFile(inRoot(file)));
        if (Option.isNone(afterBytes)) return;
        if (
          yield* Effect.promise(() =>
            isProvablyErasedTypeEdit({
              filePath: file,
              before: beforeBytes.value,
              after: afterBytes.value,
            }),
          )
        ) {
          erasedTypeOnly.add(file);
        }
      }),
    { concurrency: 8, discard: true },
  );
  const erasedMessage = formatErasedTypeOnlyMessage([...erasedTypeOnly]);
  if (erasedMessage !== undefined) yield* Console.log(erasedMessage);
  for (const test of testsReaching({
    changed: files,
    files: workspaceFiles,
    packages,
    read: (file) => contents.get(file) ?? "",
    erased: erasedTypeOnly,
  })) {
    tests.add(test);
  }
  const dependencyFiles = dependencyChangeFiles({
    changed: files,
    before: (file) => baseTexts.get(file) ?? "",
    after: (file) => afterTexts.get(file) ?? "",
    files: workspaceFiles,
    read: (file) => contents.get(file) ?? "",
  });
  for (const test of adjacentTests(workspaceFiles, dependencyFiles)) tests.add(test);
  for (const test of testsReaching({
    changed: dependencyFiles,
    files: workspaceFiles,
    packages,
    read: (file) => contents.get(file) ?? "",
  })) {
    tests.add(test);
  }
  for (const test of docReaderTests(files)) tests.add(test);
  // It measures tool text built across the server, which import tracing does not fully reach.
  if (affected.includes("t3")) tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
  // Vitest's module runner hides native Node ESM TDZ errors in deferred server entrypoints.
  if (affected.includes("t3")) tests.add("apps/server/src/nativeEntrypoints.test.ts");
  // The released phone build keeps speaking the old wire format, and its fixtures sit beside no
  // production file the change touches, so these paths select its replay tests by name.
  if (files.some((file) => PHONE_CLIENT_WIRE_PATH.test(file))) {
    tests.add("apps/server/src/orchestration-v2/PhoneClientCompat.test.ts");
    tests.add("apps/server/src/orchestration-v2/SteeringCompletion.integration.test.ts");
  }
  const allVitestTests = splitTests(
    [...workspaceFiles].filter(
      (file) => CODE.test(file) && isTest(file) && !isReferenceRepoPath(file),
    ),
  ).vitestTests;
  const wantedTests = input.audit ? allVitestTests : (namedTests ?? [...tests]);
  yield* requireOnDisk(wantedTests);
  // A test the change deletes has nothing to run.
  const selected = splitTests(yield* Effect.filter(wantedTests, isFile));
  const inPart = (files: ReadonlyArray<string>) =>
    shard === undefined || namedTests !== undefined
      ? files
      : shard === "checks"
        ? []
        : shardFiles(
            files,
            Number(shard.split("/")[0]),
            Number(shard.split("/")[1]),
            durations,
            "win32",
            (file) => file,
          );
  // Each kind on its own: the duration table measures no node --test file, so mixed in they would
  // weigh as little as a typical server test and gather in a few parts.
  const vitestTests = inPart(selected.vitestTests);
  const nodeTests = inPart(selected.nodeTests);
  const vitestSet = new Set(vitestTests);
  const priorityTests = directTests({
    changed: files,
    files: workspaceFiles,
    packages,
    read: (file) => contents.get(file) ?? "",
  }).filter((file) => vitestSet.has(file));
  if (shard !== undefined)
    yield* Console.log(
      `Windows ${shard}: ${vitestTests.length} of ${selected.vitestTests.length} selected Vitest files, ` +
        `${nodeTests.length} of ${selected.nodeTests.length} node --test files`,
    );
  if (!input.audit && vitestTests.length > 0 && vitestTests.length === allVitestTests.length) {
    yield* Console.log(
      `check:changed: this change selects every test file (${vitestTests.length}). The test step ` +
        `ends within ${explicitTimeout ? "--timeout" : `${testStepMaxSeconds}s`}; ` +
        "for a full run, use each package's own test script (vp run -r test).",
    );
  }

  const scenarioTextsBefore = yield* Effect.forEach(
    files.filter(isComparedForScenarios),
    (file) => baseText(file).pipe(Effect.map((text) => [file, text] as const)),
    { concurrency: 8 },
  );
  const scenarios = webScenarioSteps(
    changedWebScenarios({
      changed: files,
      before: new Map(scenarioTextsBefore),
      after: contents,
    }),
    platform,
    testStepLimit,
    (args, collect) => vp(args, root, collect),
  );

  // Web and server can pin different Chromium builds. Use each selected app's Playwright CLI.
  const browserApps = new Set(vitestTests.map((file) => BROWSER_TEST.exec(file)?.[1]));
  if (scenarios.steps.length > 0) browserApps.add("scenarios");
  if (files.some(movesRenderBudget)) browserApps.add("web");
  for (const [app, cli] of CHROMIUM_INSTALLERS) {
    if (!browserApps.has(app)) continue;
    const chromium = yield* prepare(
      "Chromium install",
      vp(["exec", "node", cli, "install", "--only-shell", "chromium"]),
    );
    if (!chromium.ok) {
      return yield* Effect.fail(
        `check:changed could not install Chromium with ${cli}:\n${chromium.output}`,
      );
    }
  }

  // React Compiler coverage compiles every client source file, so run only the
  // changed files' cases, in one extra step: a -t filter in the main test step
  // would drop every other test. An app is skipped when the main step already
  // runs its coverage file unfiltered. File filters mirror each coverage test.
  const compilerApps = [
    {
      test: "apps/web/src/reactCompilerCoverage.test.ts",
      root: "apps/web/src/",
      // Test names keep the repo-relative path.
      name: (file: string) => file,
      compiled: (file: string) =>
        /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file) && !file.endsWith(".gen.ts"),
      // Web has only per-file cases.
      always: [],
    },
    {
      test: "apps/mobile/src/reactCompilerCoverage.test.ts",
      root: "apps/mobile/src/",
      name: (file: string) => file.slice("apps/mobile/".length),
      compiled: (file: string) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file),
      // The Metro, cache, and stale-allowlist cases check more than one file, deletions included.
      always: ["^(?!.*compiles )"],
    },
  ].flatMap(({ test, root: appRoot, name, compiled, always }) => {
    const changed = files.filter((file) => file.startsWith(appRoot) && compiled(file));
    if (changed.length === 0 || tests.has(test)) return [];
    const names = changed
      .filter((file) => present.includes(file))
      .map((file) => `compiles ${escapeRegExp(name(file))}$`);
    const pattern = [...names, ...always];
    return pattern.length > 0 ? [{ test, names, pattern }] : [];
  });

  // knip:check cannot be scoped to a package. Any code change can leave a file,
  // export, or dependency unused (removing the last import of a helper does), so
  // it runs whenever code or a manifest changes.
  const runKnip = files.some(
    (file) => CODE.test(file) || path.basename(file) === "package.json" || file === "knip.jsonc",
  );

  // A version bump can leave a patch unused, causing pnpm to reject the install
  // with ERR_PNPM_UNUSED_PATCH. Check it here as Release Smoke does in CI.
  const runPatchCheck = files.some(
    (file) =>
      file === "pnpm-workspace.yaml" ||
      file === "pnpm-lock.yaml" ||
      file === ".pnpmfile.cjs" ||
      file.startsWith("patches/") ||
      file.startsWith("apps/mobile/deps/") ||
      file.startsWith("apps/web/deps/") ||
      path.basename(file) === "package.json",
  );

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Copy mobile modules too: they are file: dependencies, not workspace packages.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* makeScopedTempDir(fs, "t3-patch-check-", platform);
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      const modulesDir = "apps/mobile/modules";
      if (yield* fs.exists(inRoot(modulesDir))) {
        for (const entry of yield* fs.readDirectory(inRoot(modulesDir))) {
          const manifest = `${modulesDir}/${entry}/package.json`;
          if (yield* fs.exists(inRoot(manifest))) yield* copy(manifest);
        }
      }
      for (const extra of ["apps/mobile/deps", "apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  // CI's Lint job checks that generated GraphQL operations match their sources.
  const graphql = [
    "apps/server",
    "packages/issue-tracker-linear",
    "packages/source-control-github",
  ].filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));
  const command = (name: string, args: ReadonlyArray<string>) => ({
    name,
    run: (_slots: number, collect: (chunk: string) => void) => vp(args, root, collect),
  });
  // The checks `vp` replays from this checkout's own cache, by the key its run plan lists each under.
  const licenses = {
    check: "licenses:check",
    name: "third-party licenses",
    args: ["licenses:check"],
  };
  // Independent cached tasks in vite.config.ts, so they run side by side here.
  const knip = KNIP_CHECK_PASSES.map(({ task }, index) => ({
    check: task,
    name: `knip ${index + 1}/${KNIP_CHECK_PASSES.length}`,
    args: [task],
  }));
  const packageDirectories = new Map(packages.map(({ name, dir }) => [name, dir]));
  const typechecks = affected.map((name) => ({
    check: `${packageDirectories.get(name)}#typecheck`,
    name: `typecheck ${name}`,
    args: ["--filter", name, "typecheck"],
    // Vite+ caches no package script unless asked to.
    cacheScripts: true,
    early: direct.includes(name),
  }));
  // No comparison here covers a pass another machine recorded, so the remote cache stays off, nor one that a
  // `vp run` outside this check recorded in the checkout's own cache.
  const cachedCommand = (task: typeof licenses & { readonly cacheScripts?: boolean }) => {
    const { name, check, args, cacheScripts } = task;
    if (staticPasses === undefined || suspended.has(check)) {
      return command(name, ["run", "--no-cache", ...args]);
    }
    const cached = [
      "run",
      "--verbose",
      ...(cacheScripts ? ["--cache"] : []),
      "--remote-cache",
      "off",
      ...args,
    ];
    return {
      name,
      run: (_slots: number, collect: (chunk: string) => void) =>
        spawnVp(spawner, platform, cached, root, { VITE_CACHE_PATH: staticPasses }, collect).pipe(
          Effect.map((result) => {
            const { output, replayed } = splitVerboseRun(result);
            if (replayed) noteReplayed();
            return { ok: result.ok, output };
          }),
        ),
    };
  };
  const isolatedCommand = (name: string, args: ReadonlyArray<string>) => ({
    name,
    run: (_slots: number, collect: (chunk: string) => void) =>
      spawnVpIsolated(fs, spawner, platform, args, root, {}, collect),
  });
  const compilerFiles = compilerApps.reduce((count, app) => count + app.names.length, 0);

  const windowsReceipt = yield* Config.String("T3_CI_WINDOWS_RECEIPT").pipe(Config.withDefault(""));
  const requestUncached = keepProviderEnv
    ? vitestTests
    : [
        ...uncachedTests,
        ...(shard === undefined && !windowsReceipt
          ? []
          : ["packages/provider-cursor/src/server/adapter.test.ts"]),
        ...[...suspended].filter((check) => regularWorkspaceFiles.has(check)),
      ];
  // Each apps/server Vitest runs one file at a time (fileParallelism in apps/server/vite.config.ts),
  // so check:changed runs up to MAX_SERVER_CHAINS independent chains concurrently when slots allow.
  const testGroups = countTestGroups(
    {
      files: vitestTests,
      groupSize: CHANGED_TEST_GROUP_SIZE,
      uncached: requestUncached,
    },
    root,
    platform,
  );
  const nonServerTests =
    testGroups.server === 0
      ? vitestTests.length
      : vitestTests.length - vitestTests.filter((file) => file.startsWith("apps/server/")).length;
  const serverSlots =
    testGroups.server <= 1 ? testGroups.server : Math.min(testGroups.server, MAX_SERVER_CHAINS) * 2;
  const testWorkers = nonServerTests + serverSlots;

  const slotDirectory = yield* hostBudgetDirectory();
  // Everything one run of test groups needs: a private cache and the environment that keys its groups. A run with
  // `shared` sends its passes to those of that epoch, and `replay` starts from them.
  const openTests = Effect.fn("checkChanged.openTests")(function* (
    workers: number,
    shared?: { readonly epoch: string; readonly replay: boolean },
    canaryFolder?: string,
  ) {
    const temp = yield* makeScopedTempDir(fs, "t3-check-changed-tests-", platform);
    // Keep the step TMPDIR a short sibling (in /dev/shm on Linux when room allows, or /tmp
    // on POSIX when os.tmpdir() is long) so Unix socket paths stay within sun_path.
    const stepTmp = yield* makeScopedTempDir(
      fs,
      TEST_STEP_PREFIX,
      platform,
      selectTestTempBase(platform),
    );
    const head = yield* gitCommit(root, "HEAD");
    const started = yield* testInputs(head, testGit);
    const { install, state } = started;
    const cache = path.join(temp, "cache");
    const { finish } = yield* stageTestCache(
      shared === undefined ? undefined : yield* sharedPasses(shared.epoch, install),
      cache,
      Effect.gen(function* () {
        const current = yield* gitCommit(root, "HEAD");
        if (current !== head) {
          return [`HEAD, which moved from ${head.slice(0, 12)} to ${current.slice(0, 12)}`];
        }
        const git = yield* Effect.try({ try: () => gitEnvironment(), catch: String });
        return testInputChanges(started, yield* testInputs(head, git));
      }),
      shared?.replay ?? false,
    );
    const request = path.join(temp, "tests.json");
    const env = {
      ...changedTestRequestEnv(request, testRuntime, workers, cache, state.hash, head, install),
      ...hostCapabilitiesEnv(hostCapabilities),
      ...tempDirEnv(stepTmp),
      ...(canaryFolder === undefined ? {} : { [CANARY_FOLDER_ENV]: canaryFolder }),
    };
    yield* keepOnlyCache(inRoot(`node_modules/.vitest-cache/check-changed/${install}`));
    const testCache = (args: ReadonlyArray<string>, collect: (chunk: string) => void) =>
      spawnVp(
        spawner,
        platform,
        ["run", "--remote-cache", "off", ...args, "test-cache"],
        root,
        env,
        collect,
      );
    return { head, cache, request, testCache, finish };
  });
  const runTests = (
    tests: Effect.Success<ReturnType<typeof openTests>>,
    request: typeof TestRequest.Type,
    groupsAtOnce: number,
    collect: (chunk: string) => void,
    options: Parameters<typeof runTestGroups>[6],
  ) =>
    runTestGroups(
      tests.cache,
      tests.request,
      request,
      groupsAtOnce,
      platform,
      (limit) =>
        noticingSleep(tests.testCache(["--concurrency-limit", String(limit)], collect), awakeNow),
      options,
    );
  const provideTests = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
    >,
  ) =>
    Effect.scoped(effect).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
  const testStep: Step<never> = {
    name: `test (${vitestTests.length} files)`,
    run: (slots, collect) =>
      provideTests(
        Effect.gen(function* () {
          const { serverChains, groupsAtOnce, workers } = shareTestSlots(slots, testGroups);
          const shared =
            publishable === undefined ? undefined : { epoch: publishable, replay: trusted };
          const tests = yield* openTests(workers, shared);
          const {
            results: _,
            failures: __,
            accounted,
            ...result
          } = yield* runTests(
            tests,
            {
              files: vitestTests,
              groupSize: CHANGED_TEST_GROUP_SIZE,
              uncached: requestUncached,
              serverChains,
              ...(edited ? { edited: edited.filter((file) => vitestSet.has(file)) } : {}),
              ...(priorityTests.length > 0 ? { priority: priorityTests } : {}),
              // Tests of one file share its module state, so one that needs what an earlier one left
              // behind passes until someone adds, moves or filters a test.
              anyOrder: files.filter((file) => vitestSet.has(file)),
            },
            groupsAtOnce,
            collect,
            { landing, failFast },
          );
          const { changed, publishFailures, publishMillis } = yield* tests.finish;
          if (result.cache.hits > 0 || (!accounted && shared?.replay)) noteReplayed();
          metrics.onTestCache({ ...result.cache, publishMs: Math.round(publishMillis) });
          const { tests: slowTests, cleanedOutput: withoutSlow } = extractSlowPassingTests(
            result.output,
          );
          const { checkedTests, cleanedOutput } = extractCheckedTests(withoutSlow, vitestTests);
          const unpublished = unpublishedTestsNote(publishFailures);
          return changed.length === 0
            ? {
                ...result,
                output: cleanedOutput,
                slowTests,
                // The commit `finish` compared HEAD with: read again later, HEAD could name another one.
                checkedRun: { commit: tests.head, ...checkedTests },
                note: unpublished,
              }
            : {
                ...result,
                output: cleanedOutput,
                ok: false,
                note: [...discardedTestsNote(changed), ...unpublished],
              };
        }),
      ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: String(error) }))),
    workers: testWorkers,
    serial: true,
    slowTest: true,
    ...testStepLimit,
  };
  const stepOptions = {
    concurrency,
    slotBudget,
    ...workerOptions,
    timeoutSeconds,
    limitSource: limitSource(false),
    slotDirectory,
    landing,
    prioritySlots,
    promotionFile,
    failFast,
    onSlotWaitMs: metrics.onSlotWaitMs,
    onStep: metrics.onStep,
  };

  if (input.audit) {
    const cachedTasks = [licenses, ...knip, ...typechecks];
    const changedForTests = new Set<string>();
    // Neither run reads or fills a cache another run uses: its passes answer the cached ones and replace none.
    const uncached = Effect.fn("checkChanged.uncachedRun")(function* (
      tasks: typeof cachedTasks,
      files: ReadonlyArray<string>,
      groups?: ReadonlyArray<ReadonlyArray<string>>,
    ) {
      const ends = new Map<string, UncachedResult["outcome"]>();
      let stopped: string | undefined;
      // What the steps found so far stands, whatever ends them.
      const runAll = (steps: ReadonlyArray<Step<never>>) =>
        runSteps(steps, stepOptions).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              stopped = String(error);
            }),
          ),
        );
      const steps = tasks.map(({ check, name, args }): Step<never> => ({
        name,
        run: (_slots, collect) =>
          provideTests(
            Effect.gen(function* () {
              const cache = yield* makeScopedTempDir(fs, "t3-check-changed-tests-", platform);
              const result = yield* spawnVp(
                spawner,
                platform,
                ["run", "--no-cache", ...args],
                root,
                { VITE_CACHE_PATH: cache },
                collect,
              );
              ends.set(check, uncachedOutcome(check, result.ok, yield* readRunSummary(cache)));
              return result;
            }),
          ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: String(error) }))),
      }));
      yield* runAll(steps);
      const taskResults = tasks.map(({ check }): UncachedResult => ({
        checks: [check],
        outcome: ends.get(check) ?? "unsettled",
        failing: [],
        interrupted: [],
      }));
      if (files.length === 0) return { results: taskResults, stopped } satisfies UncachedAttempt;
      const request = {
        files,
        groupSize: CHANGED_TEST_GROUP_SIZE,
        uncached: requestUncached,
        groups,
      };
      const share = countTestGroups(request, root, platform);
      let groupResults: ReadonlyArray<UncachedResult> = [];
      let testsEnded = false;
      const step: Step<never> = {
        name: `test (${files.length} files, uncached)`,
        run: (slots, collect) =>
          provideTests(
            Effect.gen(function* () {
              const { serverChains, groupsAtOnce, workers } = shareTestSlots(slots, share);
              const tests = yield* openTests(workers);
              const { ok, output, results } = yield* runTests(
                tests,
                { ...request, serverChains },
                groupsAtOnce,
                collect,
                {
                  beforeRetry: (sofar) => {
                    groupResults = sofar;
                  },
                },
              );
              groupResults = results;
              const { changed } = yield* tests.finish;
              for (const change of changed) changedForTests.add(change);
              testsEnded = true;
              return { ok, output, note: changed.length > 0 ? discardedTestsNote(changed) : [] };
            }),
          ).pipe(
            Effect.catch((error) => {
              stopped = String(error);
              return Effect.succeed({ ok: false, output: stopped });
            }),
          ),
        workers: share.server + share.other,
        serial: true,
        slowTest: true,
        timeoutSeconds: explicitTimeout ? testStepMaxSeconds : AUDIT_TEST_SECONDS,
      };
      yield* runAll([step]);
      if (!testsEnded) stopped ??= "its tests ran into their time limit";
      return { results: [...taskResults, ...groupResults], stopped } satisfies UncachedAttempt;
    });
    const checkouts = yield* git(root, ["worktree", "list", "--porcelain", "-z"]).pipe(
      Effect.map((listed) => listedCheckouts(listed.toString())),
    );
    // The type checks share one plan. A root task's name would reach the first one as an argument.
    const plans = [
      ["--cache", ...affected.flatMap((name) => ["--filter", name]), "typecheck"],
      ...[licenses, ...knip].map(({ args }) => args),
    ];
    const taskClaims = Effect.fn("checkChanged.taskClaims")(function* (
      checkout: string,
      epoch: string,
    ) {
      const source = checkoutCache(checkout, epoch);
      if (!(yield* fs.exists(source))) return [];
      const temp = yield* makeScopedTempDir(fs, "t3-check-changed-tests-", platform);
      yield* copyCache(source, temp);
      const replayed = yield* Effect.forEach(
        plans,
        (args) =>
          spawnVp(
            spawner,
            platform,
            ["run", "--dry-run", "--json", "--remote-cache", "off", ...args],
            root,
            { VITE_CACHE_PATH: temp },
            () => {},
          ).pipe(Effect.flatMap(({ output }) => replayedChecks(output))),
        { concurrency: 2 },
      );
      return replayed.flat();
    }, Effect.scoped);
    const claimed = Effect.fn("checkChanged.claims")(function* (epoch: string) {
      const tests = yield* openTests(1);
      const partition = yield* sharedPasses(epoch, before.install);
      if (partition === undefined) return yield* Effect.fail("the shared test cache is locked");
      yield* copyCache(partition, tests.cache);
      const recorded = yield* Effect.try({
        try: () => recordedGroups(tests.cache),
        catch: String,
      });
      const groups = replayableGroups(recorded.groups, requestUncached, root, platform);
      const byTask = new Map(groups.map((group) => [testGroupTask(group), group]));
      yield* fs.writeFileString(
        tests.request,
        yield* encodeTestRequest({
          files: [...new Set(groups.flatMap(groupFiles))],
          groupSize: CHANGED_TEST_GROUP_SIZE,
          uncached: requestUncached,
          groups,
        }),
      );
      const plan = yield* tests.testCache(["--dry-run", "--json"], () => {});
      const testClaims = (yield* replayedChecks(plan.output)).flatMap(
        (task): Array<CachedClaim> => {
          const group = byTask.get(task);
          return group === undefined ? [] : [{ kind: "tests", group }];
        },
      );
      const checks = yield* Effect.forEach(checkouts, (checkout) => taskClaims(checkout, epoch), {
        concurrency: 3,
      });
      return {
        claims: [
          ...testClaims,
          ...[...new Set(checks.flat())]
            .filter((check) => !suspended.has(check))
            .map((check): CachedClaim => ({ kind: "task", check })),
        ],
        unreadable: recorded.unreadable,
      };
    });
    const canary = provideTests(
      Effect.gen(function* () {
        const { folder, edit } = yield* canaryInputs(root);
        const tests = yield* openTests(1, undefined, folder);
        return yield* runCacheCanary(
          edit,
          // An edited input fails the test on purpose, so its group ends there and reports nothing.
          runTests(tests, { files: [CANARY_TEST], groupSize: 1, uncached: [] }, 1, () => {}, {
            failFast: true,
          }).pipe(Effect.map(canaryRunOf)),
        );
      }),
    );
    const checkoutNow = Effect.gen(function* () {
      return yield* checkoutState({ root, objects, tree: yield* checkedTree });
    });
    const stateBefore = yield* checkoutNow;
    return yield* compareCachedPasses(cacheDirectory, base, {
      canary,
      claims: (epoch) => provideTests(claimed(epoch)),
      everything: uncached(cachedTasks, vitestTests),
      again: (unconfirmed) => {
        const groups = unconfirmed.flatMap((claim) =>
          claim.kind === "tests" ? [claim.group] : [],
        );
        const checks = new Set(
          unconfirmed.flatMap((claim) => (claim.kind === "task" ? [claim.check] : [])),
        );
        return uncached(
          cachedTasks.filter(({ check }) => checks.has(check)),
          [...new Set(groups.flatMap(groupFiles))],
          groups,
        );
      },
      changed: Effect.gen(function* () {
        const head = yield* gitCommit(root, "HEAD");
        const after = yield* fingerprints(base);
        const edited = differingFiles(before.bytes, after.bytes);
        const sameFiles = after.source === before.source && after.tree === tree;
        const gitNow = yield* Effect.try({ try: () => gitEnvironment(), catch: String });
        return [
          ...changedForTests,
          // The audited commit was HEAD when the run started, and every fingerprint is against it.
          ...(head === base ? [] : [`HEAD, now ${head.slice(0, 12)}`]),
          ...(edited.length === 0 && !sameFiles ? ["the checked tree"] : edited),
          ...generatedChanges(before, after),
          ...checkoutStateChanges(stateBefore, yield* checkoutNow),
          ...gitEnvironmentChanges(testGit, gitNow),
        ];
      }),
    });
  }

  const nodeSteps = nodeTestSteps(
    nodeTests,
    testStepLimit,
    (batch) => (slots, collect) =>
      spawnVpIsolated(
        fs,
        spawner,
        platform,
        [
          "exec",
          "node",
          "--test",
          `--test-concurrency=${slots}`,
          "--test-reporter=spec",
          "--test-reporter-destination=stdout",
          "--test-reporter=./.github/scripts/check-test-failures.cjs",
          "--test-reporter-destination=stdout",
          ...batch,
        ],
        root,
        {},
        collect,
      ),
  );
  const steps: Array<Step<never>> = [
    command("release notes", ["exec", "node", ".github/scripts/release-notes.cjs", "check", base]),
    ...(runPatchCheck ? [{ name: "unused patches", run: () => checkPatches }] : []),
    // The web and mobile builds stop on a shipped package without a license notice. Notices come
    // from installed packages and files the license config names anywhere, so this always runs, and
    // its task replays the last result while none of those changed.
    cachedCommand(licenses),
    ...batched(present, (batch, part) => ({
      ...command(`format${part}`, ["fmt", "--check", "--no-error-on-unmatched-pattern", ...batch]),
      early: true,
    })),
    ...(files.some(changesLintRules)
      ? [command("lint", ["lint"])]
      : batched(code, (batch, part) => ({
          ...command(`lint${part}`, ["lint", "--no-error-on-unmatched-pattern", ...batch]),
          early: true,
        }))),
    ...(present.includes("docs/operations/development.md")
      ? [command("doc lines", ["exec", "node", ".github/scripts/doc-lines.cjs"])]
      : []),
    ...(shouldCheckTranslations(files)
      ? [command("translations", translationsStepArgs(base))]
      : []),
    ...(runKnip ? knip.map(cachedCommand) : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    // Vitest's module runner lets an import cycle read a binding before it is set; Node throws.
    ...(files.some((file) => file.startsWith("apps/server/") || file.startsWith("packages/"))
      ? [command("server loads", ["exec", "node", "apps/server/src/bin.ts", "--version"])]
      : []),
    // `effect-tsgo tsrs --noEmit` writes nothing another package reads, so each package checks
    // on its own and takes a budget slot as one frees, in this run or another.
    ...typechecks.map((task) => ({ ...cachedCommand(task), early: task.early })),
    ...nodeSteps,
    // Most changes select no scenario and none selects many, so a failure need not wait for the tests.
    ...scenarios.steps,
    ...(vitestTests.length > 0 ? [testStep] : []),
    // CI's Test Web job runs the same check; the fork's CI skips it, so the gate runs it here too.
    ...(files.some(movesRenderBudget)
      ? [
          {
            ...command("render budget", ["exec", "node", "scripts/render-metrics.ts", "check"]),
            serial: true,
            slowTest: true,
            timeoutSeconds: explicitTimeout ? timeoutSeconds : RENDER_BUDGET_SECONDS,
          },
        ]
      : []),
    ...(files.some((file) => FAMILY_RELEASE_INPUTS.has(file))
      ? [
          {
            ...isolatedCommand("family release proof", [
              "exec",
              "node",
              "scripts/prove-family-release.ts",
            ]),
            serial: true,
            slowTest: true,
            timeoutSeconds: explicitTimeout ? timeoutSeconds : FAMILY_RELEASE_SECONDS,
          },
        ]
      : []),
    ...batched(
      compilerApps.flatMap((app) => app.pattern),
      (batch, part) => ({
        ...isolatedCommand(
          `react compiler (${compilerFiles} files)${part}`,
          compilerCoverageArgs(
            compilerApps.map((app) => app.test),
            batch.join("|"),
          ),
        ),
        serial: true,
        slowTest: true,
        ...testStepLimit,
      }),
    ),
  ];

  // The `checks` part selects no test file, so its steps hold no test step to leave out.
  const stepsToRun =
    shard !== undefined && shard !== "checks"
      ? steps.filter((step) => step === testStep || nodeSteps.includes(step))
      : shard === undefined && Option.isSome(previousPass)
        ? steps.filter((step) => step === testStep)
        : steps;
  if (shard === undefined && Option.isSome(previousPass)) noteReplayed();
  const results = yield* runSteps(stepsToRun, stepOptions);
  const checkedRun = results.find((result) => result.checkedRun)?.checkedRun;

  const reported = [
    ...results.flatMap((result) => [
      `  ${result.outcome}  ${result.name}  ${result.time}`,
      ...result.note.map((line) => `        ${line}`),
    ]),
    ...formatSlowPassingTestsSummary(results.flatMap((result) => result.slowTests ?? [])),
  ];
  const summary = ["check:changed summary", ...reported, ...timeoutSummary(results)];
  if (results.some((result) => result.outcome === "STOPPED")) {
    const slowStepNames = new Set(
      stepsToRun.filter((step) => step.slowTest).map((step) => step.name),
    );
    const staticFailed = results.some(
      (result) =>
        !slowStepNames.has(result.name) &&
        (result.outcome === "FAIL" || result.outcome === "TIMEOUT"),
    );
    summary.push(
      landing
        ? "  STOPPED: the landing turn ends its checks at the first failure. " +
            "Run check:changed outside the landing to see every failure."
        : results.some(({ name, outcome }) => outcome === "STOPPED" && !slowStepNames.has(name))
          ? "  STOPPED: a check that needs no slot failed before this run had one, which ended the run. " +
            "Fix it and run check:changed again."
          : staticFailed
            ? "  STOPPED: a static check failed, so slow test steps were stopped. " +
              "Fix the static check failure and run check:changed again."
            : "  STOPPED: fail-fast mode stops remaining slow test steps after a failure while static checks finish. " +
              "Run check:changed without CHECK_CHANGED_FAIL_FAST=1 to see every failure.",
    );
  }
  const ciOnly = Object.entries({
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    build: outputs.build,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
    "release smoke": outputs.release_smoke,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (!runPatchCheck) summary.push("  unused patch check skipped: no dependency files changed");
  if (!runKnip) summary.push("  knip skipped: no code or manifest changed");
  summary.push(...scenarios.skipped.map((line) => `  ${line}`));
  const waitedMs = metrics.slotWaitMs();
  const slotWaitLine = waitedMs >= 50 ? `  slot wait: ${(waitedMs / 1000).toFixed(1)}s` : undefined;
  // A test run keeps the version of each file it loaded first, so its result
  // can mix two versions of the code, and a pass would not describe these files.
  const after = yield* fingerprints(base);
  if (
    shard === undefined &&
    Option.isSome(previousPass) &&
    after.inputs === before.inputs &&
    results.every(({ outcome }) => outcome === "pass")
  ) {
    if (!(yield* treeUnchanged)) return false;
    yield* Console.log("Checks passed with the previous run's summary.\n");
    for (const line of previousPass.value.summary) yield* Console.log(line);
    // The tests ran again, and the previous run's summary cannot say what they reported now.
    if (reported.length > 0) yield* Console.log(["\nTests of this run", ...reported].join("\n"));
    if (slotWaitLine !== undefined) yield* Console.log(slotWaitLine);
    return yield* recordCheckedPass(restsOn, checkedRun);
  }
  yield* Console.log(`\n${[...summary, ...(slotWaitLine ? [slotWaitLine] : [])].join("\n")}`);
  if (after.source !== before.source) {
    const changes = yield* changesBetween(before.tree, after.tree);
    yield* Console.log(
      changedWhileCheckingMessage(changedPaths(changes, before.bytes, after.bytes)),
    );
    return false;
  }
  if (results.some((result) => result.outcome !== "pass")) {
    // A real failure is what test selection and cached passes are later tried on: they have to catch it.
    if (shard === undefined && (yield* treeUnchanged)) {
      const commit = yield* gitCommit(root, "HEAD");
      yield* Effect.try({
        try: () =>
          retainFailedTree(root, objects, tree, base, {
            commit,
            platform,
            mode: failFast ? "fail-fast" : "full",
            steps: failedStepsOf(results),
          }),
        catch: String,
      }).pipe(
        Effect.matchEffect({
          onFailure: (error) => Console.warn(`  failed tree not kept: ${error}`),
          onSuccess: (kept) => Console.log(`  kept the failed tree for 14 days: ${kept}`),
        }),
      );
    }
    return false;
  }
  // The cache key was read after the install, so it can hold a file the checks never selected.
  if (!(yield* treeUnchanged)) return false;
  if (shard !== undefined) return yield* passStands(restsOn);
  if (after.inputs !== before.inputs) {
    // A reused pass ran only the test step, so no other check saw the new files.
    if (Option.isSome(previousPass)) {
      yield* Console.log(
        "  FAIL  generated files changed while the previous run's pass was checked. Run again.",
      );
      return false;
    }
    const changedIgnored = generatedChanges(before, after);
    const detail =
      changedIgnored.length > 0
        ? ` (${changedIgnored.slice(0, CHANGED_PATHS_SHOWN).join(", ")}${changedIgnored.length > CHANGED_PATHS_SHOWN ? `, and ${changedIgnored.length - CHANGED_PATHS_SHOWN} more` : ""})`
        : "";
    yield* Console.log(`  pass not cached: generated files changed during the run${detail}`);
    return yield* recordCheckedPass(restsOn, checkedRun);
  }
  // Whoever reads the summary runs none of these checks, so it holds only what each check's own record may.
  if (publishable === undefined || suspended.size > 0) {
    return yield* recordCheckedPass(restsOn, checkedRun);
  }
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry({ key, summary }));
    yield* fs.rename(temp, cachePath);
  }).pipe(Effect.catch((error) => Console.warn(`  pass not cached: ${error.message}`)));
  return yield* recordCheckedPass(restsOn, checkedRun);
}, Effect.scoped);

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
  readonly suites: ReadonlyArray<string>;
  readonly audit: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const metricsFile = Option.filter(
    yield* Config.option(Config.String(CHECK_METRICS_FILE_ENV)),
    (value) => value.trim().length > 0,
  );
  let totalSlotWaitMs = 0;
  let turnSlotWaitMs: number | undefined;
  const failedSteps: FailedStep[] = [];
  const steps: Array<typeof StepProgress.Type> = [];
  const writer = yield* Semaphore.make(1);
  let complete = false;
  let checkMode: CheckMode = "full";
  let testCache: TestCacheMetrics | undefined;
  const recordSlotWaitMs = (ms: number, underTurnMs: number | undefined) => {
    if (Number.isFinite(ms) && ms > 0) totalSlotWaitMs += ms;
    if (underTurnMs !== undefined) turnSlotWaitMs = (turnSlotWaitMs ?? 0) + underTurnMs;
  };
  const writeMetrics = Option.match(metricsFile, {
    onNone: () => Effect.void,
    onSome: (file) => {
      const temp = `${file}.${process.pid}.tmp`;
      return Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        const payload = yield* encodeCheckMetrics({
          schema: CHECK_METRICS_SCHEMA,
          complete,
          steps,
          slotWaitMs: Math.round(totalSlotWaitMs),
          ...(turnSlotWaitMs === undefined ? {} : { turnSlotWaitMs: Math.round(turnSlotWaitMs) }),
          failedSteps,
          checkMode,
          ...(testCache === undefined ? {} : { testCache }),
        });
        yield* fs.writeFileString(temp, payload);
        yield* fs.rename(temp, file);
      }).pipe(
        Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
        Effect.catch((error) =>
          Console.warn(`check:changed: could not write metrics to ${file}: ${String(error)}`),
        ),
      );
    },
  });
  return yield* checkChangedRun(input, {
    onSlotWaitMs: recordSlotWaitMs,
    slotWaitMs: () => totalSlotWaitMs,
    onStep: (step) =>
      writer.withPermit(
        Effect.gen(function* () {
          steps.push({ name: step.name, outcome: step.outcome, time: step.time });
          failedSteps.push(...failedStepsOf([step]));
          yield* writeMetrics;
        }),
      ),
    onCheckMode: (mode) => {
      checkMode = mode;
    },
    onTestCache: (counts) => {
      testCache = counts;
    },
  }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        complete = true;
      }),
    ),
    Effect.ensuring(writeMetrics),
  );
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Maximum parallel steps and test workers this run may hold from the host's shared slot pool (slots live in the temp folder, or CHECK_CHANGED_BUDGET_DIR, sized by machine policy or host hardware); also CHECK_CHANGED_CONCURRENCY. Defaults to one per two cores and per 6 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        `Seconds awake before a step is killed (CHECK_CHANGED_TIMEOUT). Defaults: ${DEFAULT_STEP_SECONDS}s for static checks and ${TURN_MAX_MS / 1000}s for tests unless CHECK_CHANGED_TEST_STEP_MAX sets the landing budget.`,
      ),
      Flag.optional,
    ),
    suites: Flag.String("suites").pipe(
      Flag.withDescription(
        "Run the full test suite of this package directory (repeatable) through the shared budget instead of checking changed files, e.g. --suites apps/web --suites apps/server.",
      ),
      Flag.atLeast(0),
    ),
    audit: Flag.Boolean("audit").pipe(
      Flag.withDescription(
        `Run every check on main uncached and compare the results with the passes the cache would replay, which later runs trust for 48 hours (${AUDIT_COMMAND}).`,
      ),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

// A walk of a Windows process tree starts PowerShell, which takes seconds on a loaded machine, so a git
// call's tree is walked only when it is killed or a process it started still holds its output. What git
// leaves once it exited with its output closed, such as its fsmonitor or credential-cache daemon, is
// meant to outlive it, as it does on POSIX. Each step's tree is walked (spawnVp).
export const runSpawner = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  platform: NodeJS.Platform,
) => endingWindowsTrees(spawner, platform, "leftBehind");

const spawnerLayer = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return runSpawner(spawner, yield* HostProcess.Platform);
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(spawnerLayer),
    NodeRuntime.runMain,
  );
}
