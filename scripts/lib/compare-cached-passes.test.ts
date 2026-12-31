// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  auditFile,
  type CacheAudit,
  type CachedClaim,
  readCacheAudit,
  type UncachedResult,
  writeCacheAudit,
} from "./cache-audit.ts";
import {
  CANARY_CHANNELS,
  CANARY_SUITE,
  type CanaryRun,
  canaryTitle,
  compareCachedPasses,
  type ComparisonRuns,
  resumeCaching,
  runCacheCanary,
  updateCacheAudit,
} from "./compare-cached-passes.ts";

const NOW = Date.UTC(2026, 11, 31, 12);
const at = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
const YESTERDAY = at(NOW - 24 * 60 * 60_000);

const group = (...files: Array<string>): CachedClaim => ({ kind: "tests", files });
const typecheck: CachedClaim = { kind: "task", check: "packages/a#typecheck" };
const passed = (...checks: Array<string>): UncachedResult => ({
  checks,
  outcome: "passed",
  failing: [],
});
const failed = (checks: Array<string>, ...failing: Array<string>): UncachedResult => ({
  checks,
  outcome: "failed",
  failing,
});
const unsettled = (...checks: Array<string>): UncachedResult => ({
  checks,
  outcome: "unsettled",
  failing: [],
});
const TYPECHECKED = passed("packages/a#typecheck");

const tempDirectory = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cache-compare-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);
const auditIn = (directory: string) => {
  const { audit, unreadable } = readCacheAudit(directory);
  assert.isUndefined(unreadable);
  return audit!;
};

/**
 * Compares with the given runs, a clean one unless they say otherwise, in a clone last found clean yesterday.
 * `later` answers each run after the first.
 */
const compare = Effect.fn("test.compare")(function* (
  {
    later = [],
    ...runs
  }: Partial<ComparisonRuns<string, never>> & {
    readonly later?: ReadonlyArray<ReadonlyArray<UncachedResult>>;
  },
  before: Partial<CacheAudit> = {},
) {
  const directory = yield* tempDirectory;
  writeCacheAudit(directory, {
    epoch: "one",
    since: YESTERDAY,
    cleanAt: YESTERDAY,
    suspended: {},
    ...before,
  });
  yield* TestClock.setTime(NOW);
  const steps: Array<string> = [];
  const step = <A, E>(name: string, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      steps.push(name);
      return effect;
    });
  const reruns: Array<ReadonlyArray<CachedClaim>> = [];
  const wiped: Array<ReadonlyArray<string> | "all"> = [];
  const lines: Array<string> = [];
  const clean = yield* compareCachedPasses(directory, "0123456789abcdef", {
    claims: step(
      "claims",
      runs.claims ??
        Effect.succeed({ claims: [group("a", "b"), group("c"), typecheck], unreadable: 0 }),
    ),
    canary: step("canary", runs.canary ?? Effect.succeed({ missedEdits: [] })),
    everything: step(
      "everything",
      runs.everything ?? Effect.succeed([passed("a", "c"), passed("b"), TYPECHECKED]),
    ),
    again: (claims) =>
      step(
        "again",
        Effect.sync(() => later[reruns.push(claims) - 1] ?? []),
      ),
    unchanged: runs.unchanged ?? Effect.succeed(true),
    wipe: (checks) =>
      step(
        "wipe",
        Effect.sync(() => {
          // What a check that starts during the wipe reads.
          const { suspended, distrusted } = auditIn(directory);
          if (checks === "all") assert.isDefined(distrusted);
          else assert.deepStrictEqual(Object.keys(suspended).sort(), checks);
          wiped.push(checks);
        }).pipe(Effect.andThen(runs.wipe?.(checks) ?? Effect.succeed([]))),
      ),
  }).pipe(
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (line: string) => void lines.push(line),
    } as Console.Console),
  );
  return { clean, audit: auditIn(directory), steps, reruns, wiped, output: lines.join("\n") };
}, Effect.scoped);

describe("compareCachedPasses", () => {
  it.effect("renews trust from its start when every cached pass repeats uncached", () =>
    Effect.gen(function* () {
      const { clean, audit, steps } = yield* compare({});
      assert.isTrue(clean);
      assert.strictEqual(audit.cleanAt, at(NOW));
      assert.strictEqual(audit.lastRun?.compared, 3);
      // The canary adds files to the checkout, which would leave no pass to compare.
      assert.deepStrictEqual(steps, ["claims", "canary", "everything"]);
    }),
  );

  it.effect("suspends, wipes and reports a pass that fails twice uncached", () =>
    Effect.gen(function* () {
      const { clean, audit, reruns, wiped, output } = yield* compare({
        everything: Effect.succeed([
          failed(["a", "b"], "b"),
          passed("c"),
          failed(["packages/a#typecheck"]),
        ]),
        later: [[failed(["a", "b"], "b"), failed(["packages/a#typecheck"])]],
      });
      assert.isFalse(clean);
      assert.deepStrictEqual(reruns, [[group("a", "b"), typecheck]]);
      assert.deepStrictEqual(wiped, [["b", "packages/a#typecheck"]]);
      assert.strictEqual(audit.suspended.b?.record, "a, b");
      assert.strictEqual(audit.lastRun?.outcome, "contradiction");
      assert.strictEqual(audit.cleanAt, YESTERDAY);
      assert.notStrictEqual(audit.epoch, "one");
      assert.include(output, "ALERT: b failed twice uncached, but its cached pass still matched");
      assert.include(output, "removed every cached pass of b, packages/a#typecheck");
    }),
  );

  it.effect("runs a claim a third time when its first two failures name different files", () =>
    Effect.gen(function* () {
      const { audit, reruns } = yield* compare({
        everything: Effect.succeed([failed(["a", "b"], "b"), passed("c"), TYPECHECKED]),
        later: [[failed(["a", "b"], "a")], [failed(["a", "b"], "a")]],
      });
      assert.deepStrictEqual(reruns, [[group("a", "b")], [group("a", "b")]]);
      assert.deepStrictEqual(Object.keys(audit.suspended), ["a"]);
    }),
  );

  it.effect("says which passes it could not remove, which stay suspended", () =>
    Effect.gen(function* () {
      const { audit, output } = yield* compare({
        everything: Effect.succeed([passed("a", "b"), failed(["c"], "c"), TYPECHECKED]),
        later: [[failed(["c"], "c")]],
        wipe: () => Effect.succeed(["cache.db: database is locked"]),
      });
      assert.deepStrictEqual(Object.keys(audit.suspended), ["c"]);
      assert.include(
        output,
        "could not remove every cached pass of c, and no run replays those left: cache.db: database is locked",
      );
    }),
  );

  it.effect("stays clean when a failure does not repeat, or had no cached pass", () =>
    Effect.gen(function* () {
      const { clean, audit, wiped } = yield* compare({
        everything: Effect.succeed([
          passed("a", "b"),
          failed(["c", "new"], "c", "new"),
          TYPECHECKED,
        ]),
        later: [[passed("c")]],
      });
      assert.isTrue(clean);
      assert.deepStrictEqual(wiped, []);
      assert.strictEqual(audit.epoch, "one");
      assert.deepStrictEqual(audit.lastRun?.notes, [
        "failed once and passed again, so flaky: c",
        "red on this commit: c; new",
      ]);
    }),
  );

  it.effect("is clean once a rerun brings a stopped check to its end", () =>
    Effect.gen(function* () {
      const { clean, audit } = yield* compare({
        everything: Effect.succeed([passed("a", "b"), unsettled("c"), TYPECHECKED]),
        later: [[passed("c")]],
      });
      assert.isTrue(clean);
      assert.deepStrictEqual(audit.lastRun?.notes, []);
    }),
  );

  it.effect("says when it had no cached pass to compare", () =>
    Effect.gen(function* () {
      const { audit } = yield* compare({ claims: Effect.succeed({ claims: [], unreadable: 0 }) });
      assert.deepStrictEqual(audit.lastRun?.notes, [
        "no cached pass matches this commit, so only the canary vouches for the cache",
      ]);
    }),
  );

  it.effect("ends trust in every pass when an edit did not rerun the canary test", () =>
    Effect.gen(function* () {
      const { clean, audit, steps, wiped, output } = yield* compare({
        canary: Effect.succeed({ missedEdits: ["child"] }),
      });
      assert.isFalse(clean);
      assert.deepStrictEqual(audit.distrusted, { since: at(NOW), commit: "0123456789abcdef" });
      assert.notStrictEqual(audit.epoch, "one");
      assert.deepStrictEqual(steps, ["claims", "canary", "wipe"]);
      assert.deepStrictEqual(wiped, ["all"]);
      assert.include(output, "ALERT: editing an input the canary test reads (child)");
    }),
  );

  const distrusted = { since: YESTERDAY, commit: "fedcba" };

  it.effect("compares nothing recorded before a cache that missed edits was emptied", () =>
    Effect.gen(function* () {
      const { clean, audit, steps, wiped } = yield* compare({}, { distrusted });
      assert.isTrue(clean);
      assert.isUndefined(audit.distrusted);
      assert.deepStrictEqual(steps, ["wipe", "claims", "canary", "everything"]);
      assert.deepStrictEqual(wiped, ["all"]);
    }),
  );

  it.effect("keeps a cache that missed edits untrusted while its passes cannot be removed", () =>
    Effect.gen(function* () {
      const { clean, audit, steps } = yield* compare(
        { wipe: () => Effect.succeed(["cache.db: database is locked"]) },
        { distrusted },
      );
      assert.isFalse(clean);
      assert.deepStrictEqual(audit.distrusted, distrusted);
      assert.deepStrictEqual(audit.lastRun?.notes, [
        "passes of a cache that missed edits are left",
      ]);
      assert.deepStrictEqual(steps, ["wipe"]);
    }),
  );

  it.effect("starts no run whose result an unreadable audit could not take", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      NodeFS.writeFileSync(auditFile(directory), "{");
      const never = Effect.die("a run started");
      const error = yield* compareCachedPasses(directory, "0123456789abcdef", {
        claims: never,
        canary: never,
        everything: never,
        again: () => never,
        unchanged: never,
        wipe: () => never,
      }).pipe(Effect.flip);
      assert.include(error, `move ${auditFile(directory)} away`);
      assert.strictEqual(NodeFS.readFileSync(auditFile(directory), "utf8"), "{");
    }),
  );

  it.effect.each<[string, Partial<ComparisonRuns<string, never>>, string]>([
    [
      "the canary proves nothing",
      { canary: Effect.succeed({ missedEdits: [], inconclusive: "its test does not pass" }) },
      "the canary proves nothing: its test does not pass",
    ],
    [
      "a cached pass has no uncached result",
      { everything: Effect.succeed([passed("a", "b"), TYPECHECKED]) },
      "cached passes without an uncached result: c",
    ],
    [
      "a check without a cached pass did not run to its end",
      {
        everything: Effect.succeed([passed("a", "b", "c"), TYPECHECKED, unsettled("d", "e")]),
      },
      "checks that did not run to their end: d, e",
    ],
    [
      "a cached pass names no tests",
      { claims: Effect.succeed({ claims: [group("c")], unreadable: 2 }) },
      "2 cached passes name no test group to compare",
    ],
    [
      "the checkout changed",
      { unchanged: Effect.succeed(false) },
      "the checkout changed while its checks ran",
    ],
    [
      "a run fails",
      { everything: Effect.fail("no space left") },
      "the comparison stopped: no space left",
    ],
  ])("renews nothing when %s", ([, runs, note]) =>
    Effect.gen(function* () {
      const { clean, audit, wiped } = yield* compare(runs);
      assert.isFalse(clean);
      assert.strictEqual(audit.cleanAt, YESTERDAY);
      assert.strictEqual(audit.lastRun?.outcome, "incomplete");
      assert.deepStrictEqual(audit.lastRun?.notes, [note]);
      assert.deepStrictEqual(wiped, []);
    }),
  );
});

describe("runCacheCanary", () => {
  const failure = (channel: string) => `${CANARY_SUITE} > ${canaryTitle(channel)}`;

  /**
   * A cache that keys a pass on the inputs `tracks` names, for a test that fails on an input reading "fail".
   * `after` changes what a run came to.
   */
  const cacheThat = (
    tracks: ReadonlyArray<string>,
    after: (run: CanaryRun, index: number) => CanaryRun = (run) => run,
  ) => {
    const inputs = new Map<string, string>();
    const passes = new Set<string>();
    let index = 0;
    return runCacheCanary(
      (input, content) => Effect.sync(() => void inputs.set(input, content)),
      Effect.sync((): CanaryRun => {
        const key = tracks.map((input) => inputs.get(input)).join();
        const replayed = passes.has(key);
        const failing = replayed
          ? []
          : CANARY_CHANNELS.filter((channel) => inputs.get(channel) === "fail").map(failure);
        const ok = failing.length === 0;
        if (ok) passes.add(key);
        return after({ ok, replayed, failed: failing }, index++);
      }),
    );
  };

  it.effect("finds nothing when each edited input reruns the test", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* cacheThat(CANARY_CHANNELS), { missedEdits: [] });
    }),
  );

  it.effect("names the input whose edit replayed the old pass", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* cacheThat(["direct"]), { missedEdits: ["child"] });
    }),
  );

  it.effect("proves nothing with a cache that never replays", () =>
    Effect.gen(function* () {
      const { missedEdits, inconclusive } = yield* cacheThat([...CANARY_CHANNELS, "unrelated"]);
      assert.deepStrictEqual(missedEdits, []);
      assert.strictEqual(inconclusive, "an unrelated edit reran the canary test");
    }),
  );

  it.effect.each<[string, (run: CanaryRun, index: number) => CanaryRun, string]>([
    [
      "fails before any edit",
      () => ({ ok: false, replayed: false, failed: [] }),
      "the canary test does not pass",
    ],
    [
      "cannot start after an edit",
      (run, index) => (index === 2 ? { ok: false, replayed: false, failed: [] } : run),
      "after its direct input was edited, the canary test failed in no test",
    ],
    [
      "fails for another reason than the edit",
      (run, index) => (index === 3 ? { ...run, failed: [failure("direct")] } : run),
      `after its child input was edited, the canary test failed in ${failure("direct")}`,
    ],
    [
      "passes in spite of an edit that reran it",
      (run, index) => (index === 3 ? { ok: true, replayed: false, failed: [] } : run),
      "after its child input was edited, the canary test passed",
    ],
  ])("proves nothing with a test that %s", ([, after, reason]) =>
    Effect.gen(function* () {
      const { missedEdits, inconclusive } = yield* cacheThat(CANARY_CHANNELS, after);
      assert.deepStrictEqual(missedEdits, []);
      assert.strictEqual(inconclusive, reason);
    }),
  );
});

describe("updateCacheAudit", () => {
  it.effect("starts an audit once, and keeps it as it is without a change", () =>
    Effect.gen(function* () {
      const directory = NodePath.join(yield* tempDirectory, "t3-check-changed");
      yield* TestClock.setTime(NOW);
      const started = yield* updateCacheAudit(directory);
      assert.strictEqual(started.since, at(NOW));
      yield* TestClock.setTime(NOW + 60_000);
      assert.deepStrictEqual(yield* updateCacheAudit(directory), started);
      assert.deepStrictEqual(auditIn(directory), started);
    }).pipe(Effect.scoped),
  );

  it.live("loses no change of updates that run at once", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const checks = Array.from({ length: 8 }, (_, index) => `${index}.test.ts`);
      yield* Effect.forEach(
        checks,
        (check) =>
          updateCacheAudit(directory, (audit) => ({
            ...audit,
            suspended: {
              ...audit.suspended,
              [check]: { since: YESTERDAY, commit: "fedcba", record: check },
            },
          })),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(Object.keys(auditIn(directory).suspended).sort(), checks);
    }).pipe(Effect.scoped),
  );

  it.effect("replaces no audit it cannot read, and says how to recover", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      NodeFS.writeFileSync(auditFile(directory), '{"suspended":{"a.test.ts":');
      const error = yield* updateCacheAudit(directory).pipe(Effect.flip);
      assert.include(error, "Note the suspended checks it names");
      assert.include(error, `move ${auditFile(directory)} away`);
      assert.strictEqual(
        NodeFS.readFileSync(auditFile(directory), "utf8"),
        '{"suspended":{"a.test.ts":',
      );
    }).pipe(Effect.scoped),
  );
});

describe("resumeCaching", () => {
  it.effect("lifts no suspension once a comparison found wrong passes during the wipe", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const suspended = {
        "a.test.ts": { since: YESTERDAY, commit: "fedcba", record: "a.test.ts" },
      };
      const audit = { epoch: "one", since: YESTERDAY, suspended };
      writeCacheAudit(directory, audit);
      const comparison = Effect.sync(() => writeCacheAudit(directory, { ...audit, epoch: "two" }));
      const error = yield* resumeCaching(
        directory,
        ["a.test.ts"],
        comparison.pipe(Effect.as([])),
      ).pipe(Effect.flip);
      assert.include(error, "a comparison found wrong passes meanwhile");
      assert.deepStrictEqual(auditIn(directory), { ...audit, epoch: "two" });
      yield* resumeCaching(directory, ["a.test.ts"], Effect.succeed([]));
      assert.deepStrictEqual(auditIn(directory).suspended, {});
    }).pipe(Effect.scoped),
  );
});
