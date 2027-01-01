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
  disjointRuns,
  type Found,
  judgeClaim,
  readCacheAudit,
  rebuildAudit,
  recordComparison,
  startCacheAudit,
  type UncachedRun,
  unsettledChecks,
  type Verdict,
  writeCacheAudit,
} from "./cache-audit.ts";
import { holdPartitionLock } from "./staged-test-cache.ts";
import { groupName } from "./test-groups.ts";

export const CANARY_TEST = "scripts/lib/cache-canary.test.ts";
/** Git ignores it, so the canary's inputs are no change of the checkout. */
const CANARY_PARENT = ".t3";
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

/** Takes these out of one of the audit's lists, or none of them when the list does not have them all. */
const settle = (directory: string, list: "suspended" | "unfiled", names: ReadonlyArray<string>) =>
  updateCacheAudit(directory, (audit) => {
    const found = audit[list];
    const unknown = names.filter((name) => !Object.hasOwn(found, name));
    if (unknown.length > 0) {
      return Effect.fail(
        `Not ${list}: ${unknown.join(", ")}. What is ${list}: ${Object.keys(found).join(", ") || "none"}.`,
      );
    }
    const left = Object.entries(found).filter(([name]) => !names.includes(name));
    return Effect.succeed({ ...audit, [list]: Object.fromEntries(left) });
  });

/**
 * Lets runs cache these checks again. No pass recorded before the fix is left to replay: the comparison that
 * suspended a check retired those, and no run records one while it is suspended.
 */
export const resumeCaching = (directory: string, checks: ReadonlyArray<string>) =>
  settle(directory, "suspended", checks);

/** Notes that the findings of these titles have their work items. */
export const markFiled = (directory: string, titles: ReadonlyArray<string>) =>
  settle(directory, "unfiled", titles);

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
  /** Whether an attempt was stopped after it named a failure, which the outcome of a later one does not answer for. */
  readonly interrupted: boolean;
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

/** Where the canary test reads one of its inputs, in the folder its comparison made. */
export const canaryInput = (folder: string, input: string) => NodePath.join(folder, `${input}.txt`);

/**
 * Makes a folder in a checkout for the canary test's inputs, until the scope ends, and answers it and how to write
 * one. `.t3` also holds a checkout's development data, so everything here is new: a folder that nothing else can have
 * made, and files that take no name in use and follow no link. Only those are removed again.
 */
export const canaryInputs = Effect.fn("cacheAudit.canaryInputs")(function* (root: string) {
  const parent = NodePath.join(root, CANARY_PARENT);
  const written = new Set<string>();
  const { folder } = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const madeParent = NodeFS.mkdirSync(parent, { recursive: true }) !== undefined;
        if (NodeFS.lstatSync(parent).isSymbolicLink()) {
          throw new Error(`${parent} is a link, and the canary's inputs belong in the checkout`);
        }
        return { madeParent, folder: NodeFS.mkdtempSync(NodePath.join(parent, "cache-canary-")) };
      },
      catch: String,
    }),
    ({ madeParent, folder }) =>
      Effect.try({
        try: () => {
          for (const file of written) NodeFS.rmSync(file, { force: true });
          // Never recursive: it refuses a folder that holds what something else put there.
          NodeFS.rmdirSync(folder);
          if (madeParent && NodeFS.readdirSync(parent).length === 0) NodeFS.rmdirSync(parent);
        },
        catch: String,
      }).pipe(
        Effect.catch((error) => Console.warn(`Could not remove the canary's inputs: ${error}`)),
      ),
  );
  const edit = (input: string, content: string) =>
    Effect.try({
      try: () => {
        const file = canaryInput(folder, input);
        // Set.delete answers whether it was one of ours; a name lost to something else is not ours to remove again.
        if (written.delete(file)) NodeFS.rmSync(file);
        NodeFS.writeFileSync(file, content, { flag: "wx" });
        written.add(file);
      },
      catch: String,
    });
  return { folder, edit };
});

/** Short enough that Vitest prints it whole in the failure of the test that read it. */
const canaryToken = () => NodeCrypto.randomUUID().slice(0, 8);

const endingOf = ({ outcome, interrupted }: CanaryRun) =>
  interrupted ? "was stopped after a failure" : (outcome ?? "did not run to its end");

/** Whether this run failed in the test that reads the edited input, and because of what the edit wrote there. */
const readEdit = (
  { outcome, interrupted, failed, output }: CanaryRun,
  channel: string,
  token: string,
) =>
  outcome === "failed" &&
  !interrupted &&
  failed.join() === `${CANARY_SUITE} > ${canaryTitle(channel)}` &&
  output.includes(token);

/**
 * Edits what a cached test reads and expects a rerun each time, which only the failure that quotes the edit proves:
 * a run that could not start, or a test that could not read its input, fails too. An edit the test does not read
 * must be replayed first, since a cache that never hits would rerun everything and prove nothing.
 */
export const runCacheCanary = Effect.fn("cacheAudit.canary")(function* <EditError, EditR, E, R>(
  edit: (input: string, content: string) => Effect.Effect<void, EditError, EditR>,
  run: Effect.Effect<CanaryRun, E, R>,
) {
  for (const channel of CANARY_CHANNELS) yield* edit(channel, "pass");
  yield* edit(CANARY_UNRELATED, "before");
  const recorded = yield* run;
  if (recorded.outcome !== "passed" || recorded.interrupted) {
    return {
      missedEdits: [],
      inconclusive: `the canary test ${endingOf(recorded)} before any edit`,
    };
  }
  yield* edit(CANARY_UNRELATED, "after");
  const control = yield* run;
  if (control.outcome !== "replayed" || control.interrupted) {
    return { missedEdits: [], inconclusive: "an unrelated edit reran the canary test" };
  }
  const missedEdits: Array<string> = [];
  const unproven: Array<string> = [];
  const proveRerun = Effect.fnUntraced(function* (channel: string) {
    const token = canaryToken();
    yield* edit(channel, `fail ${token}`);
    const edited = yield* run;
    if (edited.outcome === "replayed") missedEdits.push(channel);
    else if (!readEdit(edited, channel, token)) {
      const ended =
        edited.outcome === "failed" && !edited.interrupted
          ? `failed without the edit in ${edited.failed.join(", ") || "no test"}`
          : endingOf(edited);
      unproven.push(`after its ${channel} input was edited, the canary test ${ended}`);
    }
    yield* edit(channel, "pass");
  });
  for (const channel of CANARY_CHANNELS) {
    // What one input proved stands, whatever stops the next.
    yield* proveRerun(channel).pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          unproven.push(`its ${channel} input could not be tried: ${reasonOf(error)}`),
        ),
      ),
    );
  }
  const result: CanaryResult = {
    missedEdits,
    ...(unproven.length > 0 ? { inconclusive: unproven.join("; ") } : {}),
  };
  return result;
});

export interface UncachedAttempt {
  readonly results: UncachedRun;
  /** Why some checks have no result here, such as a time limit. */
  readonly stopped?: string | undefined;
}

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
  readonly everything: Effect.Effect<UncachedAttempt, E, R>;
  /** Runs exactly these recorded groups and tasks again, uncached. No check is in two of them. */
  readonly again: (claims: ReadonlyArray<CachedClaim>) => Effect.Effect<UncachedAttempt, E, R>;
  /** What of the checkout differs from the audited commit as the run found it, or did while a check read it. */
  readonly changed: Effect.Effect<ReadonlyArray<string>, E, R>;
}

const LISTED = 20;
const listed = (names: ReadonlyArray<string>) =>
  names.length > LISTED
    ? `${names.slice(0, LISTED).join("; ")}; and ${names.length - LISTED} more`
    : names.join("; ");

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What someone has to look into, by the evidence that `recordComparison` acts on. */
const alertsOf = ({ missedEdits, contradictions }: Omit<Found, "epoch">) => [
  ...(missedEdits.length > 0
    ? [
        `ALERT: editing an input the canary test reads (${missedEdits.join(", ")}) replayed its old pass. ` +
          "The cache misses edits, so every recorded pass is retired and none is replayed until a comparison is clean.",
      ]
    : []),
  ...contradictions.map(
    ({ claim, checks }) =>
      `ALERT: ${checks.join(", ")} failed twice uncached, but its cached pass still matched ` +
      `(recorded as: ${claimName(claim)}). Every pass recorded so far is retired, and reuse is suspended for it.`,
  ),
];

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
    found: Partial<Omit<Found, "epoch">> = {},
  ) {
    const { lastRun } = yield* updateCacheAudit(directory, (audit) =>
      Effect.succeed(
        recordComparison(
          audit,
          { at, commit, outcome, compared, notes },
          { epoch, contradictions: [], missedEdits: [], ...found },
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

  // A stage that stops leaves the comparison incomplete, and what the others found stands.
  const stops = new Set<string>();
  const attempt = <A>(stage: Effect.Effect<A, E, R>) =>
    stage.pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          stops.add(`the comparison stopped: ${reasonOf(error)}`);
          return undefined;
        }),
      ),
    );
  const attemptRun = Effect.fnUntraced(function* (run: Effect.Effect<UncachedAttempt, E, R>) {
    const attempted = yield* attempt(run);
    if (attempted?.stopped !== undefined) {
      stops.add(`the comparison stopped: ${attempted.stopped}`);
    }
    return attempted?.results ?? [];
  });

  /**
   * Ends the comparison with what it found. Only here does it change what runs may replay, so only here does it ask
   * whether the checkout is still the audited commit: the passes were recorded for that content and no other.
   */
  const conclude = Effect.fn("cacheAudit.conclude")(function* (
    compared: number,
    { incomplete, notes }: Record<"incomplete" | "notes", ReadonlyArray<string>>,
    found: Partial<Omit<Found, "epoch">>,
  ) {
    const alerts = alertsOf({ missedEdits: [], contradictions: [], ...found });
    const changed = yield* attempt(runs.changed);
    if (changed === undefined || changed.length > 0) {
      return yield* record("incomplete", 0, [
        ...(changed === undefined
          ? []
          : [`the checkout changed while its checks ran: ${listed(changed)}`]),
        ...stops,
        ...alerts.map((alert) => `not counted, since the checkout may have changed: ${alert}`),
      ]);
    }
    const outcome =
      alerts.length > 0 ? "contradiction" : incomplete.length > 0 ? "incomplete" : "clean";
    return yield* record(outcome, compared, [...alerts, ...incomplete, ...notes], found);
  });

  // Read before the canary writes to the checkout: a file it adds would leave no pass to compare.
  const cached = yield* attempt(runs.claims(epoch));
  if (cached === undefined) return yield* record("incomplete", 0, [...stops]);
  const { claims, unreadable } = cached;
  yield* Console.log(`cache audit: ${claims.length} cached passes match this commit`);

  const canary = yield* attempt(runs.canary);
  if (canary === undefined) return yield* record("incomplete", 0, [...stops]);
  const { missedEdits, inconclusive } = canary;
  if (missedEdits.length > 0) {
    const incomplete = inconclusive === undefined ? [] : [inconclusive];
    return yield* conclude(0, { incomplete, notes: [] }, { missedEdits });
  }
  if (inconclusive !== undefined) {
    return yield* record("incomplete", 0, [`the canary proves nothing: ${inconclusive}`]);
  }

  const evidence: Array<UncachedRun> = [yield* attemptRun(runs.everything)];
  // Once a run was stopped, a claim without any result would likely stop the next one too. One that failed once is
  // worth another run even then.
  const open = () =>
    judged(claims, evidence).flatMap(({ claim, verdict }) =>
      verdict === "suspected" || (verdict === "undecided" && stops.size === 0) ? [claim] : [],
    );
  for (let rerun = 0; rerun < MAX_RERUNS && open().length > 0; rerun += 1) {
    const results = yield* Effect.forEach(disjointRuns(open()), (again) =>
      attemptRun(runs.again(again)),
    );
    evidence.push(results.flat());
  }

  const verdicts = judged(claims, evidence);
  const contradictions = verdicts.flatMap((found) =>
    found.verdict === "contradicted" ? [{ claim: found.claim, checks: found.checks }] : [],
  );
  const named = (wanted: Verdict["verdict"]) =>
    verdicts.flatMap(({ verdict, claim }) => (verdict === wanted ? [claimName(claim)] : []));
  const wrong = new Set(contradictions.flatMap(({ checks }) => checks));
  const red = (evidence[0] ?? [])
    .flatMap(({ outcome, checks, failing }) =>
      outcome === "failed" ? (failing.length > 0 ? failing : checks) : [],
    )
    .filter((check) => !wrong.has(check));
  const about = (what: string, names: ReadonlyArray<string>) =>
    names.length > 0 ? [`${what}: ${listed([...new Set(names)])}`] : [];
  const incomplete = [
    ...stops,
    ...about("cached passes that failed once, without a run that decides", named("suspected")),
    ...about("cached passes without an uncached result", named("undecided")),
    ...about(
      "checks that did not run to their end",
      unsettledChecks(evidence).map(({ checks }) => groupName(checks)),
    ),
    ...(unreadable > 0 ? [`${unreadable} cached passes name no test group to compare`] : []),
  ];
  const notes = [
    ...(claims.length === 0
      ? ["no cached pass matches this commit, so only the canary vouches for the cache"]
      : []),
    ...about("failed once and passed again, so flaky", named("flaky")),
    ...about("red on this commit", red.sort()),
  ];
  const compared = claims.length - named("suspected").length - named("undecided").length;
  return yield* conclude(compared, { incomplete, notes }, { contradictions });
});
