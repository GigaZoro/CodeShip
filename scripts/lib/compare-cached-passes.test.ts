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
  startCacheAudit,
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
  recoverCacheAudit,
  resumeCaching,
  runCacheCanary,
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
  const lines: Array<string> = [];
  const clean = yield* compareCachedPasses(directory, "0123456789abcdef", {
    claims: (epoch) =>
      step(
        `claims of ${epoch}`,
        runs.claims?.(epoch) ??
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
  }).pipe(
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (line: string) => void lines.push(line),
    } as Console.Console),
  );
  return { clean, audit: auditIn(directory), steps, reruns, output: lines.join("\n") };
}, Effect.scoped);

describe("compareCachedPasses", () => {
  it.effect("renews trust from its start when every cached pass repeats uncached", () =>
    Effect.gen(function* () {
      const { clean, audit, steps } = yield* compare({});
      assert.isTrue(clean);
      assert.strictEqual(audit.cleanAt, at(NOW));
      assert.strictEqual(audit.lastRun?.compared, 3);
      // The canary adds files to the checkout, which would leave no pass to compare.
      assert.deepStrictEqual(steps, ["claims of one", "canary", "everything"]);
    }),
  );

  it.effect("suspends and reports a pass that fails twice uncached, and retires every pass", () =>
    Effect.gen(function* () {
      const { clean, audit, reruns, output } = yield* compare({
        everything: Effect.succeed([
          failed(["a", "b"], "b"),
          passed("c"),
          failed(["packages/a#typecheck"]),
        ]),
        later: [[failed(["a", "b"], "b"), failed(["packages/a#typecheck"])]],
      });
      assert.isFalse(clean);
      assert.deepStrictEqual(reruns, [[group("a", "b"), typecheck]]);
      assert.deepStrictEqual(Object.keys(audit.suspended), ["b", "packages/a#typecheck"]);
      assert.strictEqual(audit.suspended.b?.record, "a, b");
      assert.strictEqual(audit.lastRun?.outcome, "contradiction");
      assert.strictEqual(audit.cleanAt, YESTERDAY);
      assert.notStrictEqual(audit.epoch, "one");
      assert.include(output, "ALERT: b failed twice uncached, but its cached pass still matched");
      assert.include(output, "Every pass recorded so far is retired");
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

  it.effect("charges no pass with the failure of another one that ran beside it", () =>
    Effect.gen(function* () {
      const { audit, reruns } = yield* compare({
        claims: () =>
          Effect.succeed({
            claims: [group("a", "b"), group("b", "c"), group("d"), typecheck],
            unreadable: 0,
          }),
        everything: Effect.succeed([
          passed("a"),
          failed(["b"], "b"),
          passed("c"),
          failed(["d"], "d"),
          TYPECHECKED,
        ]),
        later: [[failed(["a", "b"], "b"), passed("d")], [passed("b", "c")]],
      });
      assert.deepStrictEqual(reruns, [[group("a", "b"), group("d")], [group("b", "c")]]);
      assert.deepStrictEqual(audit.suspended, {
        b: { since: at(NOW), commit: "0123456789abcdef", record: "a, b" },
      });
      assert.include(audit.lastRun!.notes, "failed once and passed again, so flaky: b, c; d");
    }),
  );

  it.effect("stays clean when a failure does not repeat, or had no cached pass", () =>
    Effect.gen(function* () {
      const { clean, audit } = yield* compare({
        everything: Effect.succeed([
          passed("a", "b"),
          failed(["c", "new"], "c", "new"),
          TYPECHECKED,
        ]),
        later: [[passed("c")]],
      });
      assert.isTrue(clean);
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
      const { audit } = yield* compare({
        claims: () => Effect.succeed({ claims: [], unreadable: 0 }),
      });
      assert.deepStrictEqual(audit.lastRun?.notes, [
        "no cached pass matches this commit, so only the canary vouches for the cache",
      ]);
    }),
  );

  it.effect("ends trust in every pass when an edit did not rerun the canary test", () =>
    Effect.gen(function* () {
      const { clean, audit, steps, output } = yield* compare({
        canary: Effect.succeed({ missedEdits: ["child"] }),
      });
      assert.isFalse(clean);
      assert.deepStrictEqual(audit.distrusted, { since: at(NOW), commit: "0123456789abcdef" });
      assert.notStrictEqual(audit.epoch, "one");
      assert.deepStrictEqual(steps, ["claims of one", "canary"]);
      assert.include(output, "ALERT: editing an input the canary test reads (child)");
    }),
  );

  it.effect("trusts a cache that missed edits again once a comparison is clean", () =>
    Effect.gen(function* () {
      const { clean, audit } = yield* compare(
        {},
        { epoch: "two", distrusted: { since: YESTERDAY, commit: "fedcba" } },
      );
      assert.isTrue(clean);
      assert.isUndefined(audit.distrusted);
      assert.strictEqual(audit.epoch, "two");
    }),
  );

  it.effect("starts to expect comparisons in a clone that has no audit", () =>
    Effect.gen(function* () {
      const directory = NodePath.join(yield* tempDirectory, "t3-check-changed");
      yield* TestClock.setTime(NOW);
      yield* compareCachedPasses(directory, "0123456789abcdef", {
        claims: () => Effect.fail("stopped"),
        canary: Effect.fail("stopped"),
        everything: Effect.fail("stopped"),
        again: () => Effect.fail("stopped"),
        unchanged: Effect.succeed(true),
      });
      assert.strictEqual(auditIn(directory).since, at(NOW));
    }).pipe(Effect.scoped),
  );

  it.effect("starts no run whose result an unreadable audit could not take", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      NodeFS.writeFileSync(auditFile(directory), "{");
      const never = Effect.die("a run started");
      const error = yield* compareCachedPasses(directory, "0123456789abcdef", {
        claims: () => never,
        canary: never,
        everything: never,
        again: () => never,
        unchanged: never,
      }).pipe(Effect.flip);
      assert.include(error, "`node scripts/cache-audit.ts recover` replaces it");
      assert.strictEqual(NodeFS.readFileSync(auditFile(directory), "utf8"), "{");
    }).pipe(Effect.scoped),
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
      { claims: () => Effect.succeed({ claims: [group("c")], unreadable: 2 }) },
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
      const { clean, audit } = yield* compare(runs);
      assert.isFalse(clean);
      assert.strictEqual(audit.cleanAt, YESTERDAY);
      assert.strictEqual(audit.lastRun?.outcome, "incomplete");
      assert.deepStrictEqual(audit.lastRun?.notes, [note]);
      assert.strictEqual(audit.epoch, "one");
    }),
  );
});

describe("runCacheCanary", () => {
  const failure = (channel: string) => `${CANARY_SUITE} > ${canaryTitle(channel)}`;

  /**
   * A cache that keys a pass on the inputs `tracks` names, for a test that fails on an input that starts with "fail"
   * and prints it. `after` changes what a run came to.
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
        const failing = CANARY_CHANNELS.filter((channel) =>
          inputs.get(channel)?.startsWith("fail"),
        );
        const outcome = passes.has(key) ? "replayed" : failing.length > 0 ? "failed" : "passed";
        if (outcome === "passed") passes.add(key);
        const failed = outcome === "failed" ? failing : [];
        const output = failed.map((channel) => `expected '${inputs.get(channel)}'`).join();
        return after({ outcome, failed: failed.map(failure), output }, index++);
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

  const NOT_RUN: CanaryRun = { outcome: undefined, failed: [], output: "" };
  it.effect.each<[string, (run: CanaryRun, index: number) => CanaryRun, string]>([
    [
      "does not run before any edit",
      () => NOT_RUN,
      "the canary test did not run to its end before any edit",
    ],
    [
      "fails before any edit",
      () => ({ ...NOT_RUN, outcome: "failed" }),
      "the canary test failed before any edit",
    ],
    [
      "cannot start after an edit",
      (run, index) => (index === 2 ? NOT_RUN : run),
      "after its direct input was edited, the canary test did not run to its end",
    ],
    [
      "names its failure without a record that it ran",
      (run, index) => (index === 2 ? { ...run, outcome: undefined } : run),
      "after its direct input was edited, the canary test did not run to its end",
    ],
    [
      "fails without naming a test",
      (run, index) => (index === 2 ? { ...run, failed: [] } : run),
      "after its direct input was edited, the canary test failed without the edit in no test",
    ],
    [
      "fails in the test of another input",
      (run, index) => (index === 3 ? { ...run, failed: [failure("direct")] } : run),
      `after its child input was edited, the canary test failed without the edit in ${failure("direct")}`,
    ],
    [
      "fails because it could not read the edited input",
      (run, index) => (index === 3 ? { ...run, output: "Error: spawnSync node ENOENT" } : run),
      `after its child input was edited, the canary test failed without the edit in ${failure("child")}`,
    ],
    [
      "passes in spite of an edit that reran it",
      (run, index) => (index === 3 ? { ...NOT_RUN, outcome: "passed" } : run),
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

const found = (check: string) => ({ since: YESTERDAY, commit: "fedcba", record: check });

describe("resumeCaching", () => {
  it.live("loses no change of updates that run at once", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const checks = Array.from({ length: 8 }, (_, index) => `${index}.test.ts`);
      const suspended = Object.fromEntries(checks.map((check) => [check, found(check)]));
      writeCacheAudit(directory, { epoch: "one", since: YESTERDAY, suspended });
      yield* Effect.forEach(checks.slice(1), (check) => resumeCaching(directory, [check]), {
        concurrency: "unbounded",
      });
      assert.deepStrictEqual(Object.keys(auditIn(directory).suspended), ["0.test.ts"]);
    }).pipe(Effect.scoped),
  );
});

describe("recoverCacheAudit", () => {
  const broken = '{"suspended":{"a.test.ts":';
  const recover = Effect.fn("test.recover")(function* (
    content: string | undefined,
    named?: ReadonlyArray<string>,
  ) {
    const directory = yield* tempDirectory;
    if (content !== undefined) NodeFS.writeFileSync(auditFile(directory), content);
    yield* TestClock.setTime(NOW);
    const result = yield* Effect.result(recoverCacheAudit(directory, named));
    return { directory, result, file: auditFile(directory) };
  });

  it.effect("keeps what a broken file still names suspended, and trusts no earlier pass", () =>
    Effect.gen(function* () {
      const content = JSON.stringify({
        epoch: "one",
        since: "2026-02-30T00:00:00.000Z",
        cleanAt: at(NOW),
        suspended: { "a.test.ts": found("a.test.ts"), "p#typecheck": null },
      });
      const { directory, result } = yield* recover(content, ["c.test.ts"]);
      const audit = auditIn(directory);
      assert.isTrue(result._tag === "Success");
      assert.deepStrictEqual(audit, {
        epoch: audit.epoch,
        since: at(NOW),
        suspended: {
          "a.test.ts": found("a.test.ts"),
          "c.test.ts": { since: at(NOW), commit: "unknown", record: "c.test.ts" },
          "p#typecheck": { since: at(NOW), commit: "unknown", record: "p#typecheck" },
        },
      });
      assert.notStrictEqual(audit.epoch, "one");
    }).pipe(Effect.scoped),
  );

  it.effect("replaces a file that tells nothing only once someone names its suspended checks", () =>
    Effect.gen(function* () {
      const { file, result } = yield* recover(broken);
      assert.isTrue(result._tag === "Failure");
      assert.include(String(result), "does not tell which checks are suspended");
      assert.strictEqual(NodeFS.readFileSync(file, "utf8"), broken);

      const named = yield* recover(broken, ["a.test.ts"]);
      assert.deepStrictEqual(Object.keys(auditIn(named.directory).suspended), ["a.test.ts"]);
      assert.strictEqual(NodeFS.readFileSync(`${named.file}.unreadable`, "utf8"), broken);
      const none = yield* recover(broken, []);
      assert.deepStrictEqual(auditIn(none.directory).suspended, {});
    }).pipe(Effect.scoped),
  );

  it.effect("replaces no audit it can read, nor one that is not there", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      startCacheAudit(directory, YESTERDAY);
      const before = auditIn(directory);
      const error = yield* recoverCacheAudit(directory, []).pipe(Effect.flip);
      assert.include(error, "nothing to recover");
      assert.deepStrictEqual(auditIn(directory), before);
      const { result, file } = yield* recover(undefined, []);
      assert.include(String(result), "nothing to recover");
      assert.isFalse(NodeFS.existsSync(file));
    }).pipe(Effect.scoped),
  );
});
