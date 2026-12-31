// Runs every check without the cache and compares the results with the passes the cache would replay for the same
// inputs. check-changed.ts --audit supplies the runs; the order and what each result means live here.
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  type AuditRun,
  type CachedClaim,
  claimName,
  judgeClaims,
  recordComparison,
  type UncachedOutcomes,
  unconfirmedClaims,
  updateCacheAudit,
} from "./cache-audit.ts";

export const CANARY_TEST = "scripts/lib/cache-canary.test.ts";
/** Where the canary test's inputs are while a comparison runs. Git ignores it. */
export const CANARY_DIRECTORY = ".t3/cache-canary";
/** How the canary test reads each input: by itself, and through a process it starts. */
export const CANARY_CHANNELS = ["direct", "child"] as const;
/** An input no canary test reads, whose edit must leave the cached pass in place. */
export const CANARY_UNRELATED = "unrelated";

export interface CanaryRun {
  readonly ok: boolean;
  readonly replayed: boolean;
}

export interface CanaryResult {
  /** The inputs whose edit did not rerun the cached test. */
  readonly missedEdits: ReadonlyArray<string>;
  /** Why the canary proves nothing, when its test could not pass, or was never replayed. */
  readonly inconclusive?: string;
}

/**
 * Edits what a cached test reads and expects a rerun each time. The test fails on an edited input, so a replay shows
 * both in how the group ended and in its pass. An edit it does not read must be replayed first: a cache that never
 * hits would rerun everything and prove nothing.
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
  for (const channel of CANARY_CHANNELS) {
    yield* edit(channel, "fail");
    const edited = yield* run;
    if (edited.replayed || edited.ok) missedEdits.push(channel);
    yield* edit(channel, "pass");
  }
  const result: CanaryResult = { missedEdits };
  return result;
});

export interface ComparisonRuns<E, R> {
  readonly canary: Effect.Effect<CanaryResult, E, R>;
  /** The cached passes this commit's inputs would replay now, and those no comparison can name. */
  readonly claims: Effect.Effect<
    { readonly claims: ReadonlyArray<CachedClaim>; readonly unreadable: number },
    E,
    R
  >;
  readonly everything: Effect.Effect<UncachedOutcomes, E, R>;
  /** Runs exactly these recorded groups and tasks again, uncached. */
  readonly again: (claims: ReadonlyArray<CachedClaim>) => Effect.Effect<UncachedOutcomes, E, R>;
  /** Whether the checkout still holds what the run started on. */
  readonly unchanged: Effect.Effect<boolean, E, R>;
  /** Removes every record of these checks and answers what it could not remove. */
  readonly wipe: (checks: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, never, R>;
}

const LISTED = 20;
const listed = (names: ReadonlyArray<string>) =>
  names.length > LISTED
    ? `${names.slice(0, LISTED).join("; ")}; and ${names.length - LISTED} more`
    : names.join("; ");

/** Answers whether the comparison was clean, after recording what it found in `directory`. */
export const compareCachedPasses = Effect.fn("cacheAudit.compare")(function* <E, R>(
  directory: string,
  commit: string,
  runs: ComparisonRuns<E, R>,
) {
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const record = Effect.fn("cacheAudit.record")(function* (
    outcome: AuditRun["outcome"],
    compared: number,
    notes: ReadonlyArray<string>,
    found: Parameters<typeof recordComparison>[2] = { contradictions: [], trackerBroken: false },
  ) {
    yield* Effect.try({
      try: () =>
        updateCacheAudit(directory, (audit) =>
          recordComparison(audit, { at, commit, outcome, compared, notes }, found),
        ),
      catch: (cause) => `cache audit: could not record the comparison: ${String(cause)}`,
    });
    yield* Console.log(
      [
        `\ncache audit: ${outcome}, ${compared} cached passes compared at ${commit.slice(0, 12)}`,
        ...notes.map((note) => `  ${note}`),
      ].join("\n"),
    );
    return outcome === "clean";
  });

  const compare = Effect.gen(function* () {
    // Read before the canary writes to the checkout: a file it adds would leave no pass to compare.
    const { claims, unreadable } = yield* runs.claims;
    yield* Console.log(`cache audit: ${claims.length} cached passes match this commit`);
    const canary = yield* runs.canary;
    if (canary.missedEdits.length > 0) {
      const note =
        `ALERT: editing an input the canary test reads (${canary.missedEdits.join(", ")}) replayed its old pass. ` +
        "The cache misses edits, so no run replays any pass until a comparison is clean.";
      return yield* record("contradiction", 0, [note], { contradictions: [], trackerBroken: true });
    }
    if (canary.inconclusive !== undefined) {
      return yield* record("incomplete", 0, [`the canary proves nothing: ${canary.inconclusive}`]);
    }
    const everything = yield* runs.everything;
    const unconfirmed = unconfirmedClaims(claims, everything);
    const none: UncachedOutcomes = { passed: new Set(), failed: new Set() };
    const again = unconfirmed.length > 0 ? yield* runs.again(unconfirmed) : none;
    // An edit during the runs leaves nothing to compare: the passes were recorded for other content.
    if (!(yield* runs.unchanged)) {
      return yield* record("incomplete", 0, ["the checkout changed while its checks ran"]);
    }
    const { contradictions, flaky, unsettled } = judgeClaims(unconfirmed, again);
    // Suspended before the wipe, so a check that starts between the two replays nothing either.
    const checks = [...new Set(contradictions.flatMap((found) => found.checks))].sort();
    const red = [...everything.failed].filter((check) => !checks.includes(check)).sort();
    const notes = [
      ...(claims.length === 0
        ? ["no cached pass matches this commit, so only the canary vouches for the cache"]
        : []),
      ...contradictions.map(
        (found) =>
          `ALERT: ${found.checks.join(", ")} failed twice uncached, but its cached pass still matched ` +
          `(recorded as: ${claimName(found.claim)}). Reuse is suspended for it.`,
      ),
      ...(flaky.length > 0
        ? [`failed once and passed again, so flaky: ${listed(flaky.map(claimName))}`]
        : []),
      ...(unsettled.length > 0
        ? [`cached passes without an uncached result: ${listed(unsettled.map(claimName))}`]
        : []),
      ...(unreadable > 0 ? [`${unreadable} cached passes name no test group to compare`] : []),
      ...(red.length > 0 ? [`red on this commit: ${listed(red)}`] : []),
    ];
    const outcome =
      contradictions.length > 0
        ? "contradiction"
        : unsettled.length > 0 || unreadable > 0
          ? "incomplete"
          : "clean";
    const clean = yield* record(outcome, claims.length, notes, {
      contradictions,
      trackerBroken: false,
    });
    if (checks.length === 0) return clean;
    const kept = yield* runs.wipe(checks);
    yield* Console.log(
      kept.length === 0
        ? `  removed every cached pass of ${checks.join(", ")}`
        : `  could not remove every cached pass, which stays suspended: ${kept.join("; ")}`,
    );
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
