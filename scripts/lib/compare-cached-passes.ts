// Runs every check without the cache and compares the results with the passes the cache would replay for the same
// inputs. check-changed.ts --audit supplies the runs; the order and what each result means live here.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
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
  judgeClaim,
  newAudit,
  readCacheAudit,
  recordComparison,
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

const isoNow = Clock.currentTimeMillis.pipe(
  Effect.map((now) => DateTime.formatIso(DateTime.makeUnsafe(now))),
);

/**
 * Changes the recorded audit, which every checkout of the clone shares, and answers what it became. It starts one
 * where there is none, and never replaces one it cannot read: that one can name suspended checks.
 */
export const updateCacheAudit = Effect.fn("cacheAudit.update")(function* (
  directory: string,
  update: (audit: CacheAudit) => CacheAudit = (audit) => audit,
) {
  const now = yield* isoNow;
  yield* holdPartitionLock(NodePath.join(directory, "tests"));
  const { audit, unreadable } = yield* Effect.try({
    try: () => readCacheAudit(directory),
    catch: String,
  });
  if (unreadable !== undefined) {
    return yield* Effect.fail(
      `${unreadable}. Note the suspended checks it names, then move ${auditFile(directory)} away: ` +
        "every check runs uncached until the next clean comparison.",
    );
  }
  const updated = update(audit ?? newAudit(now));
  if (updated !== audit) {
    yield* Effect.try({ try: () => writeCacheAudit(directory, updated), catch: String });
  }
  return updated;
}, Effect.scoped);

/** Lets runs cache these checks again, once `wipe` left no pass recorded before the fix to replay. */
export const resumeCaching = Effect.fn("cacheAudit.resume")(function* <R>(
  directory: string,
  checks: ReadonlyArray<string>,
  wipe: Effect.Effect<ReadonlyArray<string>, never, R>,
) {
  const { epoch, suspended } = yield* updateCacheAudit(directory);
  const unknown = checks.filter((check) => !Object.hasOwn(suspended, check));
  if (unknown.length > 0) {
    return yield* Effect.fail(
      `Not suspended: ${unknown.join(", ")}. Suspended: ${Object.keys(suspended).join(", ") || "none"}.`,
    );
  }
  const kept = yield* wipe;
  if (kept.length > 0) {
    return yield* Effect.fail(
      `Still suspended, since passes could not be removed: ${kept.join("; ")}`,
    );
  }
  const resumed = yield* updateCacheAudit(directory, (audit) =>
    // A comparison that found wrong passes since then may have found these checks wrong again.
    audit.epoch === epoch
      ? {
          ...audit,
          suspended: Object.fromEntries(
            Object.entries(audit.suspended).filter(([check]) => !checks.includes(check)),
          ),
        }
      : audit,
  );
  if (resumed.epoch !== epoch) {
    return yield* Effect.fail(
      "Still suspended: a comparison found wrong passes meanwhile. Run it again.",
    );
  }
});

export interface CanaryRun {
  readonly ok: boolean;
  readonly replayed: boolean;
  /** The full names of the tests that failed. */
  readonly failed: ReadonlyArray<string>;
}

export interface CanaryResult {
  /** The inputs whose edit did not rerun the cached test. */
  readonly missedEdits: ReadonlyArray<string>;
  /** Why the canary proves nothing, when its test could not pass, was never replayed, or failed for another reason. */
  readonly inconclusive?: string;
}

/**
 * Edits what a cached test reads and expects a rerun each time, which only the failure that edit causes proves: a
 * run that could not start fails too. An edit the test does not read must be replayed first, since a cache that
 * never hits would rerun everything and prove nothing.
 */
export const runCacheCanary = Effect.fn("cacheAudit.canary")(function* <E, R>(
  edit: (input: string, content: string) => Effect.Effect<void, E, R>,
  run: Effect.Effect<CanaryRun, E, R>,
) {
  for (const channel of CANARY_CHANNELS) yield* edit(channel, "pass");
  yield* edit(CANARY_UNRELATED, "before");
  const recorded = yield* run;
  if (!recorded.ok) return { missedEdits: [], inconclusive: "the canary test does not pass" };
  yield* edit(CANARY_UNRELATED, "after");
  const control = yield* run;
  if (!control.ok || !control.replayed) {
    return { missedEdits: [], inconclusive: "an unrelated edit reran the canary test" };
  }
  const missedEdits: Array<string> = [];
  const unproven: Array<string> = [];
  for (const channel of CANARY_CHANNELS) {
    yield* edit(channel, "fail");
    const { ok, replayed, failed } = yield* run;
    if (replayed) missedEdits.push(channel);
    else if (ok || failed.join() !== `${CANARY_SUITE} > ${canaryTitle(channel)}`) {
      const ended = ok ? "passed" : `failed in ${failed.join(", ") || "no test"}`;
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
  /** The cached passes this commit's inputs would replay now, and how many no comparison can name. */
  readonly claims: Effect.Effect<
    { readonly claims: ReadonlyArray<CachedClaim>; readonly unreadable: number },
    E,
    R
  >;
  readonly everything: Effect.Effect<UncachedRun, E, R>;
  /** Runs exactly these recorded groups and tasks again, uncached. */
  readonly again: (claims: ReadonlyArray<CachedClaim>) => Effect.Effect<UncachedRun, E, R>;
  /** Whether the checkout still holds what the run started on. */
  readonly unchanged: Effect.Effect<boolean, E, R>;
  /** Removes every record of these checks, or every record, and answers what it could not remove. */
  readonly wipe: (
    checks: ReadonlyArray<string> | "all",
  ) => Effect.Effect<ReadonlyArray<string>, never, R>;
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
  const started = yield* updateCacheAudit(directory);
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
      recordComparison(
        audit,
        { at, commit, outcome, compared, notes },
        { epoch: started.epoch, contradictions: [], trackerBroken: false, ...found },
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
  // After the finding is recorded, so that a check which starts between the two replays nothing either.
  const wipe = Effect.fn("cacheAudit.wipe")(function* (checks: ReadonlyArray<string> | "all") {
    const kept = yield* runs.wipe(checks);
    const passes = checks === "all" ? "cached pass" : `cached pass of ${checks.join(", ")}`;
    yield* Console.log(
      kept.length === 0
        ? `  removed every ${passes}`
        : `  could not remove every ${passes}, and no run replays those left: ${kept.join("; ")}`,
    );
    return kept;
  });

  const compare = Effect.gen(function* () {
    if (started.distrusted !== undefined) {
      // A run that was publishing when the cache was found to miss edits can have left passes behind.
      const kept = yield* wipe("all");
      if (kept.length > 0) {
        return yield* record("incomplete", 0, ["passes of a cache that missed edits are left"]);
      }
    }
    // Read before the canary writes to the checkout: a file it adds would leave no pass to compare.
    const { claims, unreadable } = yield* runs.claims;
    yield* Console.log(`cache audit: ${claims.length} cached passes match this commit`);
    const canary = yield* runs.canary;
    if (canary.missedEdits.length > 0) {
      const note =
        `ALERT: editing an input the canary test reads (${canary.missedEdits.join(", ")}) replayed its old pass. ` +
        "The cache misses edits, so no run replays any pass until a comparison is clean.";
      yield* record("contradiction", 0, [note], { trackerBroken: true });
      yield* wipe("all");
      return false;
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
      evidence.push(yield* runs.again(undecided()));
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
          `(recorded as: ${claimName(claim)}). Reuse is suspended for it.`,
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
    const clean = yield* record(outcome, claims.length, notes, { contradictions });
    if (wrong.length > 0) yield* wipe(wrong);
    return clean;
  });
  return yield* compare.pipe(
    Effect.catch((error) =>
      record("incomplete", 0, [
        `the comparison stopped: ${error instanceof Error ? error.message : String(error)}`,
      ]),
    ),
  );
});
