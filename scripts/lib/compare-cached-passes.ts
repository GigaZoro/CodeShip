// Runs every check without the cache and compares the results with the passes the cache would replay for the same
// inputs. check-changed.ts --audit supplies the runs; the order and what each result means live here.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  type AuditRun,
  auditFile,
  type CacheAudit,
  type CachedClaim,
  claimName,
  type Contradiction,
  disjointRuns,
  judgeClaim,
  readCacheAudit,
  rebuildAudit,
  recordComparison,
  startCacheAudit,
  type UncachedRun,
  unsettledChecks,
  writeCacheAudit,
} from "./cache-audit.ts";
import { holdPartitionLock } from "./staged-test-cache.ts";

export const CANARY_TEST = "scripts/lib/cache-canary.test.ts";
/** Where the canary test's inputs are while a comparison runs. Git ignores it. */
export const CANARY_DIRECTORY = ".t3/cache-canary";
/** How the canary test reads each input: by itself, and through a process it starts. */
export const CANARY_CHANNELS = ["direct", "child"] as const;
export const CANARY_SUITE = "cache canary";
export const canaryTitle = (channel: string) => `passes until its ${channel} input says otherwise`;
/** An input no canary test reads, whose edit must leave the cached pass in place. */
export const CANARY_UNRELATED = "unrelated";
/** Two failures of one check contradict its pass, so a claim whose first failures differ needs a third run. */
const MAX_RERUNS = 2;

const isoNow = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** The audit file changes only under this lock, which the runs that publish passes hold too. */
const holdAudit = (directory: string) => holdPartitionLock(NodePath.join(directory, "tests"));

/**
 * Changes the recorded audit, which every checkout of the clone shares, and answers what it became. It never
 * replaces one it cannot read: that one can name suspended checks.
 */
const updateCacheAudit = Effect.fn("cacheAudit.update")(function* (
  directory: string,
  update: (audit: CacheAudit) => Effect.Effect<CacheAudit, string>,
) {
  const now = yield* isoNow;
  yield* holdAudit(directory);
  const { audit, unreadable } = yield* Effect.try({
    try: () => {
      startCacheAudit(directory, now);
      return readCacheAudit(directory);
    },
    catch: String,
  });
  if (audit === undefined) {
    return yield* Effect.fail(
      `${unreadable ?? "The cache audit is gone"}. ` +
        "`node scripts/cache-audit.ts recover` replaces it and keeps the suspended checks it names.",
    );
  }
  const updated = yield* update(audit);
  if (updated !== audit) {
    yield* Effect.try({ try: () => writeCacheAudit(directory, updated), catch: String });
  }
  return updated;
}, Effect.scoped);

/**
 * Lets runs cache these checks again. No pass recorded before the fix is left to replay: the comparison that
 * suspended a check retired those, and no run records one while it is suspended.
 */
export const resumeCaching = (directory: string, checks: ReadonlyArray<string>) =>
  updateCacheAudit(directory, (audit) => {
    const { suspended } = audit;
    const unknown = checks.filter((check) => !Object.hasOwn(suspended, check));
    if (unknown.length > 0) {
      return Effect.fail(
        `Not suspended: ${unknown.join(", ")}. Suspended: ${Object.keys(suspended).join(", ") || "none"}.`,
      );
    }
    const left = Object.entries(suspended).filter(([check]) => !checks.includes(check));
    return Effect.succeed({ ...audit, suspended: Object.fromEntries(left) });
  });

/**
 * Replaces an audit file that cannot be read by one that trusts no earlier pass. It keeps suspended what the file
 * still names and what `named` adds, and refuses when neither tells, since no one would learn that a check with
 * wrong passes is cached again. The file it replaces stays beside the new one.
 */
export const recoverCacheAudit = Effect.fn("cacheAudit.recover")(function* (
  directory: string,
  named: ReadonlyArray<string> | undefined,
) {
  const now = yield* isoNow;
  const file = auditFile(directory);
  yield* holdAudit(directory);
  if (readCacheAudit(directory).unreadable === undefined) {
    return yield* Effect.fail("The cache audit can be read, so there is nothing to recover.");
  }
  // A file whose content the disk or its permissions withhold can still be replaced.
  const text = yield* Effect.try({
    try: () => NodeFS.readFileSync(file, "utf8"),
    catch: String,
  }).pipe(Effect.orElseSucceed(() => undefined));
  const audit = rebuildAudit(text, named, now);
  if (audit === undefined) {
    return yield* Effect.fail(
      `${file} does not tell which checks are suspended. Name them, or \`none\`: ` +
        "`node scripts/cache-audit.ts recover <check>... | none`.",
    );
  }
  const replaced = `${file}.unreadable`;
  yield* Effect.try({
    try: () => {
      NodeFS.rmSync(replaced, { force: true });
      // A link and not a move, so that the audit is never missing and a new one started without its suspensions.
      NodeFS.linkSync(file, replaced);
      writeCacheAudit(directory, audit);
    },
    catch: String,
  });
  return { audit, replaced };
}, Effect.scoped);

export interface CanaryRun {
  /** What the task runner's summary says of the canary test; undefined when it names no end of it. */
  readonly outcome: "passed" | "replayed" | "failed" | undefined;
  /** The full names of the tests that failed. */
  readonly failed: ReadonlyArray<string>;
  readonly output: string;
}

export interface CanaryResult {
  /** The inputs whose edit did not rerun the cached test. */
  readonly missedEdits: ReadonlyArray<string>;
  /** Why the canary proves nothing, when its test could not pass, was never replayed, or failed for another reason. */
  readonly inconclusive?: string;
}

/** Short enough that Vitest prints it whole in the failure of the test that read it. */
const canaryToken = () => NodeCrypto.randomUUID().slice(0, 8);

/** Whether this run failed in the test that reads the edited input, and because of what the edit wrote there. */
const readEdit = ({ outcome, failed, output }: CanaryRun, channel: string, token: string) =>
  outcome === "failed" &&
  failed.join() === `${CANARY_SUITE} > ${canaryTitle(channel)}` &&
  output.includes(token);

/**
 * Edits what a cached test reads and expects a rerun each time, which only the failure that quotes the edit proves:
 * a run that could not start, or a test that could not read its input, fails too. An edit the test does not read
 * must be replayed first, since a cache that never hits would rerun everything and prove nothing.
 */
export const runCacheCanary = Effect.fn("cacheAudit.canary")(function* <E, R>(
  edit: (input: string, content: string) => Effect.Effect<void, E, R>,
  run: Effect.Effect<CanaryRun, E, R>,
) {
  for (const channel of CANARY_CHANNELS) yield* edit(channel, "pass");
  yield* edit(CANARY_UNRELATED, "before");
  const recorded = yield* run;
  if (recorded.outcome !== "passed") {
    const ended = recorded.outcome ?? "did not run to its end";
    return { missedEdits: [], inconclusive: `the canary test ${ended} before any edit` };
  }
  yield* edit(CANARY_UNRELATED, "after");
  const control = yield* run;
  if (control.outcome !== "replayed") {
    return { missedEdits: [], inconclusive: "an unrelated edit reran the canary test" };
  }
  const missedEdits: Array<string> = [];
  const unproven: Array<string> = [];
  for (const channel of CANARY_CHANNELS) {
    const token = canaryToken();
    yield* edit(channel, `fail ${token}`);
    const edited = yield* run;
    if (edited.outcome === "replayed") missedEdits.push(channel);
    else if (!readEdit(edited, channel, token)) {
      const ended =
        edited.outcome === "failed"
          ? `failed without the edit in ${edited.failed.join(", ") || "no test"}`
          : (edited.outcome ?? "did not run to its end");
      unproven.push(`after its ${channel} input was edited, the canary test ${ended}`);
    }
    yield* edit(channel, "pass");
  }
  const result: CanaryResult = {
    missedEdits,
    ...(unproven.length > 0 ? { inconclusive: unproven.join("; ") } : {}),
  };
  return result;
});

export interface ComparisonRuns<E, R> {
  readonly canary: Effect.Effect<CanaryResult, E, R>;
  /**
   * The cached passes that a run of this epoch would replay for this commit's inputs, and how many passes no
   * comparison can name.
   */
  readonly claims: (
    epoch: string,
  ) => Effect.Effect<
    { readonly claims: ReadonlyArray<CachedClaim>; readonly unreadable: number },
    E,
    R
  >;
  readonly everything: Effect.Effect<UncachedRun, E, R>;
  /** Runs exactly these recorded groups and tasks again, uncached. No check is in two of them. */
  readonly again: (claims: ReadonlyArray<CachedClaim>) => Effect.Effect<UncachedRun, E, R>;
  /** Whether the checkout still holds what the run started on. */
  readonly unchanged: Effect.Effect<boolean, E, R>;
}

const LISTED = 20;
const listed = (names: ReadonlyArray<string>) =>
  names.length > LISTED
    ? `${names.slice(0, LISTED).join("; ")}; and ${names.length - LISTED} more`
    : names.join("; ");

const judged = (claims: ReadonlyArray<CachedClaim>, runs: ReadonlyArray<UncachedRun>) =>
  claims.map((claim) => ({ claim, ...judgeClaim(claim, runs) }));

/** Answers whether the comparison was clean, after recording what it found in `directory`. */
export const compareCachedPasses = Effect.fn("cacheAudit.compare")(function* <E, R>(
  directory: string,
  commit: string,
  runs: ComparisonRuns<E, R>,
) {
  const at = yield* isoNow;
  // Before hours of runs, whose result an unreadable audit could not take.
  const { epoch } = yield* updateCacheAudit(directory, Effect.succeed);
  const record = Effect.fn("cacheAudit.record")(function* (
    outcome: AuditRun["outcome"],
    compared: number,
    notes: ReadonlyArray<string>,
    found: {
      readonly contradictions?: ReadonlyArray<Contradiction>;
      readonly trackerBroken?: boolean;
    } = {},
  ) {
    const { lastRun } = yield* updateCacheAudit(directory, (audit) =>
      Effect.succeed(
        recordComparison(
          audit,
          { at, commit, outcome, compared, notes },
          { epoch, contradictions: [], trackerBroken: false, ...found },
        ),
      ),
    ).pipe(Effect.mapError((error) => `cache audit: could not record the comparison: ${error}`));
    const recorded = lastRun ?? { outcome, notes };
    yield* Console.log(
      [
        `\ncache audit: ${recorded.outcome}, ${compared} cached passes compared at ${commit.slice(0, 12)}`,
        ...recorded.notes.map((note) => `  ${note}`),
      ].join("\n"),
    );
    return recorded.outcome === "clean";
  });
  const compare = Effect.gen(function* () {
    // Read before the canary writes to the checkout: a file it adds would leave no pass to compare.
    const { claims, unreadable } = yield* runs.claims(epoch);
    yield* Console.log(`cache audit: ${claims.length} cached passes match this commit`);
    const canary = yield* runs.canary;
    if (canary.missedEdits.length > 0) {
      const note =
        `ALERT: editing an input the canary test reads (${canary.missedEdits.join(", ")}) replayed its old pass. ` +
        "The cache misses edits, so every recorded pass is retired and none is replayed until a comparison is clean.";
      return yield* record("contradiction", 0, [note], { trackerBroken: true });
    }
    if (canary.inconclusive !== undefined) {
      return yield* record("incomplete", 0, [`the canary proves nothing: ${canary.inconclusive}`]);
    }
    const evidence: Array<UncachedRun> = [yield* runs.everything];
    const undecided = () =>
      judged(claims, evidence).flatMap(({ claim, verdict }) =>
        verdict === "undecided" ? [claim] : [],
      );
    for (let rerun = 0; rerun < MAX_RERUNS && undecided().length > 0; rerun += 1) {
      const results = yield* Effect.forEach(disjointRuns(undecided()), runs.again);
      evidence.push(results.flat());
    }
    // An edit during the runs leaves nothing to compare: the passes were recorded for other content.
    if (!(yield* runs.unchanged)) {
      return yield* record("incomplete", 0, ["the checkout changed while its checks ran"]);
    }
    const verdicts = judged(claims, evidence);
    const contradictions = verdicts.flatMap((found) =>
      found.verdict === "contradicted" ? [{ claim: found.claim, checks: found.checks }] : [],
    );
    const named = (verdict: "flaky" | "undecided") =>
      verdicts.flatMap((found) => (found.verdict === verdict ? [claimName(found.claim)] : []));
    const flaky = named("flaky");
    const unproven = named("undecided");
    const unsettled = unsettledChecks(evidence).map(({ checks }) => checks.join(", "));
    const wrong = [...new Set(contradictions.flatMap(({ checks }) => checks))].sort();
    const red = [
      ...new Set(
        (evidence[0] ?? []).flatMap(({ outcome, checks, failing }) =>
          outcome === "failed" ? (failing.length > 0 ? failing : checks) : [],
        ),
      ),
    ].filter((check) => !wrong.includes(check));
    const notes = [
      ...(claims.length === 0
        ? ["no cached pass matches this commit, so only the canary vouches for the cache"]
        : []),
      ...contradictions.map(
        ({ claim, checks }) =>
          `ALERT: ${checks.join(", ")} failed twice uncached, but its cached pass still matched ` +
          `(recorded as: ${claimName(claim)}). Every pass recorded so far is retired, and reuse is suspended for it.`,
      ),
      ...(flaky.length > 0 ? [`failed once and passed again, so flaky: ${listed(flaky)}`] : []),
      ...(unproven.length > 0
        ? [`cached passes without an uncached result: ${listed(unproven)}`]
        : []),
      ...(unsettled.length > 0
        ? [`checks that did not run to their end: ${listed(unsettled)}`]
        : []),
      ...(unreadable > 0 ? [`${unreadable} cached passes name no test group to compare`] : []),
      ...(red.length > 0 ? [`red on this commit: ${listed(red.sort())}`] : []),
    ];
    const outcome =
      contradictions.length > 0
        ? "contradiction"
        : unproven.length > 0 || unsettled.length > 0 || unreadable > 0
          ? "incomplete"
          : "clean";
    return yield* record(outcome, claims.length, notes, { contradictions });
  });
  return yield* compare.pipe(
    Effect.catch((error) =>
      record("incomplete", 0, [
        `the comparison stopped: ${error instanceof Error ? error.message : String(error)}`,
      ]),
    ),
  );
});
