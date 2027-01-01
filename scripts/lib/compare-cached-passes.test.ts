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
  contradictedTitle,
  MISSED_EDITS_TITLE,
  readCacheAudit,
  startCacheAudit,
  type UncachedResult,
  writeCacheAudit,
} from "./cache-audit.ts";
import {
  CANARY_CHANNELS,
  CANARY_SUITE,
  canaryInput,
  type CanaryRun,
  canaryTitle,
  compareCachedPasses,
  canaryInputs,
  type ComparisonRuns,
  recoverCacheAudit,
  resumeCaching,
  runCacheCanary,
  type UncachedAttempt,
} from "./compare-cached-passes.ts";
import { ANY_ORDER_FLAG } from "./test-groups.ts";

const NOW = Date.UTC(2026, 11, 31, 12);
const at = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
const YESTERDAY = at(NOW - 24 * 60 * 60_000);

const group = (...items: Array<string>): CachedClaim => ({ kind: "tests", group: items });
const typecheck: CachedClaim = { kind: "task", check: "packages/a#typecheck" };
const passed = (...checks: Array<string>): UncachedResult => ({
  checks,
  outcome: "passed",
  failing: [],
  interrupted: [],
});
const failed = (checks: Array<string>, ...failing: Array<string>): UncachedResult => ({
  checks,
  outcome: "failed",
  failing,
  interrupted: [],
});
const unsettled = (...checks: Array<string>): UncachedResult => ({
  checks,
  outcome: "unsettled",
  failing: [],
  interrupted: [],
});
/** Stopped after its first failures, whatever another attempt then came to. */
const interrupted = (check: string, then = unsettled(check)) => ({ ...then, interrupted: [check] });
const TYPECHECKED = passed("packages/a#typecheck");
const ran = (...results: Array<UncachedResult>) => Effect.succeed({ results });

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
    readonly later?: ReadonlyArray<Effect.Effect<UncachedAttempt, string>>;
  },
  before: Partial<CacheAudit> = {},
) {
  const directory = yield* tempDirectory;
  writeCacheAudit(directory, {
    epoch: "one",
    since: YESTERDAY,
    cleanAt: YESTERDAY,
    suspended: {},
    unfiled: {},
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
      runs.everything ?? ran(passed("a", "c"), passed("b"), TYPECHECKED),
    ),
    again: (claims) =>
      step(
        "again",
        Effect.suspend(() => later[reruns.push(claims) - 1] ?? ran()),
      ),
    changed: runs.changed ?? Effect.succeed([]),
  }).pipe(
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (line: string) => void lines.push(line),
    } as Console.Console),
  );
  return { clean, audit: auditIn(directory), steps, reruns, output: lines.join("\n") };
}, Effect.scoped);

const found = (check: string) => ({ since: YESTERDAY, commit: "fedcba", record: check });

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
        everything: ran(failed(["a", "b"], "b"), passed("c"), failed(["packages/a#typecheck"])),
        later: [ran(failed(["a", "b"], "b"), failed(["packages/a#typecheck"]))],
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
        everything: ran(failed(["a", "b"], "b"), passed("c"), TYPECHECKED),
        later: [ran(failed(["a", "b"], "a")), ran(failed(["a", "b"], "a"))],
      });
      assert.deepStrictEqual(reruns, [[group("a", "b")], [group("a", "b")]]);
      assert.deepStrictEqual(Object.keys(audit.suspended), ["a"]);
    }),
  );

  it.effect("runs a pass in random order again as it was, and judges it by those runs alone", () =>
    Effect.gen(function* () {
      const anyOrder = group(ANY_ORDER_FLAG, "a");
      const claims = () =>
        Effect.succeed({ claims: [group("a", "b"), group("c"), anyOrder], unreadable: 0 });
      const held = yield* compare({ claims, later: [ran(passed(ANY_ORDER_FLAG, "a"))] });
      assert.isTrue(held.clean);
      assert.deepStrictEqual(held.reruns, [[anyOrder]]);
      assert.strictEqual(held.audit.lastRun?.compared, 3);

      const unseen = yield* compare({ claims });
      assert.isFalse(unseen.clean);
      assert.deepStrictEqual(unseen.audit.lastRun?.notes, [
        "cached passes without an uncached result: --any-order a",
      ]);

      const wrong = ran(failed([ANY_ORDER_FLAG, "a"], "a"));
      const contradicted = yield* compare({ claims, later: [wrong, wrong] });
      assert.deepStrictEqual(contradicted.reruns, [[anyOrder], [anyOrder]]);
      assert.deepStrictEqual(contradicted.audit.suspended, {
        a: { since: at(NOW), commit: "0123456789abcdef", record: "--any-order a" },
      });
    }),
  );

  const byName = failed([ANY_ORDER_FLAG, "a"], "a");
  const nameless = failed([ANY_ORDER_FLAG, "a"]);
  it.effect.each([
    { order: "by name and then without one", later: [ran(byName), ran(nameless)] },
    { order: "without a name and then by it", later: [ran(nameless), ran(byName)] },
  ])("holds both failures of a pass in random order against its file: $order", ({ later }) =>
    Effect.gen(function* () {
      const { clean, audit, output } = yield* compare({
        claims: () => Effect.succeed({ claims: [group(ANY_ORDER_FLAG, "a")], unreadable: 0 }),
        later,
      });
      const contradicted = { since: at(NOW), commit: "0123456789abcdef", record: "--any-order a" };
      assert.isFalse(clean);
      assert.deepStrictEqual(audit.suspended, { a: contradicted });
      assert.deepStrictEqual(audit.unfiled, { [contradictedTitle("a")]: contradicted });
      assert.notStrictEqual(audit.epoch, "one");
      assert.strictEqual(audit.cleanAt, YESTERDAY);
      assert.include(output, "ALERT: a failed twice uncached, but its cached pass still matched");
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
        everything: ran(
          passed("a"),
          failed(["b"], "b"),
          passed("c"),
          failed(["d"], "d"),
          TYPECHECKED,
        ),
        later: [ran(failed(["a", "b"], "b"), passed("d")), ran(passed("b", "c"))],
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
        everything: ran(passed("a", "b"), failed(["c", "new"], "c", "new"), TYPECHECKED),
        later: [ran(passed("c"))],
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
        everything: ran(passed("a", "b"), unsettled("c"), TYPECHECKED),
        later: [ran(passed("c"))],
      });
      assert.isTrue(clean);
      assert.deepStrictEqual(audit.lastRun?.notes, []);
    }),
  );

  it.effect.each<[string, UncachedResult, ReadonlyArray<string>]>([
    ["was stopped after it failed", interrupted("c"), []],
    [
      "was stopped after it failed, and failed again to its end",
      interrupted("c", failed(["c"], "c")),
      ["failed once and passed again, so flaky: c", "red on this commit: c"],
    ],
  ])("takes no later pass for the rest of a check that %s", ([, first, notes]) =>
    Effect.gen(function* () {
      const { clean, audit } = yield* compare({
        everything: ran(passed("a", "b"), first, TYPECHECKED),
        later: [ran(passed("c"))],
      });
      assert.isFalse(clean);
      assert.strictEqual(audit.cleanAt, YESTERDAY);
      assert.deepStrictEqual(audit.lastRun?.notes, [
        "checks that did not run to their end: c",
        ...notes,
      ]);
    }),
  );

  it.effect("keeps a contradiction when a later run stops", () =>
    Effect.gen(function* () {
      const { clean, audit, reruns } = yield* compare({
        claims: () =>
          Effect.succeed({ claims: [group("a", "b"), group("b", "c"), typecheck], unreadable: 0 }),
        everything: ran(failed(["a", "b", "c"], "b"), TYPECHECKED),
        later: [ran(failed(["a", "b"], "b")), Effect.fail("no space left")],
      });
      assert.isFalse(clean);
      // The second pass failed once, so it gets another run although one was stopped.
      assert.deepStrictEqual(reruns, [[group("a", "b")], [group("b", "c")], [group("b", "c")]]);
      assert.deepStrictEqual(Object.keys(audit.suspended), ["b"]);
      assert.notStrictEqual(audit.epoch, "one");
      assert.strictEqual(audit.lastRun?.outcome, "contradiction");
      assert.strictEqual(audit.lastRun?.compared, 2);
      assert.includeMembers(
        [...audit.lastRun!.notes],
        [
          "the comparison stopped: no space left",
          "cached passes that failed once, without a run that decides: b, c",
        ],
      );
    }),
  );

  it.effect(
    "confirms what failed before the tests ran into their limit, and runs no other again",
    () =>
      Effect.gen(function* () {
        const { audit, reruns } = yield* compare({
          everything: Effect.succeed({
            results: [failed(["packages/a#typecheck"])],
            stopped: "its tests ran into their time limit",
          }),
          later: [ran(failed(["packages/a#typecheck"]))],
        });
        assert.deepStrictEqual(reruns, [[typecheck]]);
        assert.deepStrictEqual(Object.keys(audit.suspended), ["packages/a#typecheck"]);
        assert.includeMembers(
          [...audit.lastRun!.notes],
          [
            "the comparison stopped: its tests ran into their time limit",
            "cached passes without an uncached result: a, b; c",
          ],
        );
      }),
  );

  const wrongPass = {
    everything: ran(failed(["a", "b"], "b"), passed("c"), TYPECHECKED),
    later: [ran(failed(["a", "b"], "b"))],
  };
  const missedEdit = { canary: Effect.succeed({ missedEdits: ["child"] }) };
  const moved = { changed: Effect.succeed(["HEAD"]) };
  const unknown = { changed: Effect.fail("index.lock exists") };
  it.effect.each([
    { finds: "a wrong pass", checkout: "changed", runs: { ...wrongPass, ...moved } },
    { finds: "a wrong pass", checkout: "cannot be compared", runs: { ...wrongPass, ...unknown } },
    { finds: "a missed edit", checkout: "changed", runs: { ...missedEdit, ...moved } },
    { finds: "a missed edit", checkout: "cannot be compared", runs: { ...missedEdit, ...unknown } },
  ])("counts nothing that finds $finds once the checkout $checkout", ({ runs }) =>
    Effect.gen(function* () {
      const { clean, audit, output } = yield* compare(runs);
      assert.isFalse(clean);
      assert.strictEqual(audit.lastRun?.outcome, "incomplete");
      assert.deepStrictEqual(audit.suspended, {});
      assert.deepStrictEqual(audit.unfiled, {});
      assert.isUndefined(audit.distrusted);
      assert.strictEqual(audit.epoch, "one");
      assert.include(output, "not counted, since the checkout may have changed: ALERT: ");
    }),
  );

  it.effect("fails when what it found cannot be recorded", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const error = yield* compareCachedPasses(directory, "0123456789abcdef", {
        claims: () => Effect.succeed({ claims: [group("c")], unreadable: 0 }),
        canary: Effect.succeed({ missedEdits: [] }),
        everything: ran(failed(["c"], "c")),
        again: () => ran(failed(["c"], "c")),
        changed: Effect.sync(() => {
          NodeFS.writeFileSync(auditFile(directory), "{");
          return [];
        }),
      }).pipe(Effect.flip);
      assert.include(error, "could not record the comparison");
    }).pipe(Effect.scoped),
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
      assert.deepStrictEqual(audit.unfiled, {
        [MISSED_EDITS_TITLE]: { since: at(NOW), commit: "0123456789abcdef", record: "child" },
      });
      assert.include(output, "ALERT: editing an input the canary test reads (child)");
    }),
  );

  it.effect("trusts a cache that missed edits again once a comparison is clean", () =>
    Effect.gen(function* () {
      const unfiled = { [MISSED_EDITS_TITLE]: found("child") };
      const { clean, audit } = yield* compare(
        {},
        { epoch: "two", distrusted: { since: YESTERDAY, commit: "fedcba" }, unfiled },
      );
      assert.isTrue(clean);
      assert.isUndefined(audit.distrusted);
      assert.strictEqual(audit.epoch, "two");
      // Someone still has to hear of it.
      assert.deepStrictEqual(audit.unfiled, unfiled);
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
        changed: Effect.succeed([]),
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
        changed: never,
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
      { everything: ran(passed("a", "b"), TYPECHECKED) },
      "cached passes without an uncached result: c",
    ],
    [
      "a check without a cached pass did not run to its end",
      {
        everything: ran(passed("a", "b", "c"), TYPECHECKED, unsettled("d", "e")),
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
      { changed: Effect.succeed(["a.d.ts", "HEAD"]) },
      "the checkout changed while its checks ran: a.d.ts; HEAD",
    ],
    [
      "a run fails",
      { everything: Effect.fail("no space left") },
      "the comparison stopped: no space left; cached passes without an uncached result: a, b; c; packages/a#typecheck",
    ],
  ])("renews nothing when %s", ([, runs, note]) =>
    Effect.gen(function* () {
      const { clean, audit } = yield* compare(runs);
      assert.isFalse(clean);
      assert.strictEqual(audit.cleanAt, YESTERDAY);
      assert.strictEqual(audit.lastRun?.outcome, "incomplete");
      assert.strictEqual(audit.lastRun?.notes.join("; "), note);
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
        const run = { outcome, interrupted: false, failed: failed.map(failure), output } as const;
        return after(run, index++);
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

  it.effect("keeps the edit it saw missed when the next one cannot be tried", () =>
    Effect.gen(function* () {
      const outcomes = ["passed", "replayed", "replayed"] as const;
      let index = 0;
      const result = yield* runCacheCanary(
        () => Effect.void,
        Effect.suspend(() => {
          const outcome = outcomes[index++];
          return outcome === undefined
            ? Effect.fail("no space left")
            : Effect.succeed({ outcome, interrupted: false, failed: [], output: "" });
        }),
      );
      assert.deepStrictEqual(result, {
        missedEdits: ["direct"],
        inconclusive: "its child input could not be tried: no space left",
      });
    }),
  );

  /** That run had an attempt which was stopped once it had failed. */
  const stoppedAt = (stopped: number) => (run: CanaryRun, index: number) => ({
    ...run,
    interrupted: index === stopped,
  });

  it.effect("keeps an edit it saw missed by a run whose first attempt was stopped", () =>
    Effect.gen(function* () {
      const result = yield* cacheThat(["direct"], stoppedAt(3));
      assert.deepStrictEqual(result, { missedEdits: ["child"] });
    }),
  );

  const NOT_RUN: CanaryRun = { outcome: undefined, interrupted: false, failed: [], output: "" };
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
    [
      "passes before any edit, after an attempt that was stopped once it had failed",
      stoppedAt(0),
      "the canary test was stopped after a failure before any edit",
    ],
    [
      "is replayed after an unrelated edit, but only once an attempt had run and was stopped",
      stoppedAt(1),
      "an unrelated edit reran the canary test",
    ],
    [
      "fails as it should after an attempt that was stopped once it had failed",
      stoppedAt(3),
      "after its child input was edited, the canary test was stopped after a failure",
    ],
  ])("proves nothing with a test that %s", ([, after, reason]) =>
    Effect.gen(function* () {
      const { missedEdits, inconclusive } = yield* cacheThat(CANARY_CHANNELS, after);
      assert.deepStrictEqual(missedEdits, []);
      assert.strictEqual(inconclusive, reason);
    }),
  );
});

describe("canaryInputs", () => {
  const list = (root: string) =>
    NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll(NodePath.sep, "/"))
      .sort();
  const put = (file: string) => {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, "kept");
  };
  /** Runs `during` while the canary's inputs are in the checkout, and answers what is in it afterwards. */
  const leftAfter = Effect.fn("test.leftAfter")(function* (
    root: string,
    during: (folder: string) => void = () => {},
  ) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { folder, edit } = yield* canaryInputs(root);
        for (const content of ["pass", "fail"]) {
          yield* edit("direct", content);
          assert.strictEqual(NodeFS.readFileSync(canaryInput(folder, "direct"), "utf8"), content);
        }
        during(folder);
      }),
    );
    return list(root);
  });

  it.effect("leaves nothing of its own in a checkout, nor a `.t3` it made", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory;
      assert.deepStrictEqual(yield* leftAfter(root), []);
      NodeFS.mkdirSync(NodePath.join(root, ".t3"));
      assert.deepStrictEqual(yield* leftAfter(root), [".t3"]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps every file it did not write, also under the names it uses", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory;
      const files = [".t3/cache-canary/direct.txt", ".t3/cache-canary-1/child.txt", ".t3/dev.db"];
      for (const file of files) put(NodePath.join(root, file));
      const before = list(root);
      assert.deepStrictEqual(yield* leftAfter(root), before);
      for (const file of files) {
        assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, file), "utf8"), "kept");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps what something else wrote beside its inputs, and `.t3` with it", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory;
      const beside = () => put(NodePath.join(root, ".t3/dev.db"));
      assert.deepStrictEqual(yield* leftAfter(root, beside), [".t3", ".t3/dev.db"]);
      let folder = "";
      const left = yield* leftAfter(root, (made) => {
        folder = `.t3/${NodePath.basename(made)}`;
        put(NodePath.join(made, "other.txt"));
      });
      assert.deepStrictEqual(left, [".t3", folder, `${folder}/other.txt`, ".t3/dev.db"].sort());
    }).pipe(Effect.scoped),
  );

  it.effect("writes over no file that took one of its names", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory;
      const left = yield* Effect.scoped(
        Effect.gen(function* () {
          const { folder, edit } = yield* canaryInputs(root);
          const taken = canaryInput(folder, "direct");
          put(taken);
          assert.include(yield* Effect.flip(edit("direct", "pass")), "EEXIST");
          return taken;
        }),
      );
      assert.strictEqual(NodeFS.readFileSync(left, "utf8"), "kept");
    }).pipe(Effect.scoped),
  );

  it.effect("gives two comparisons in one checkout a folder each", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* canaryInputs(root);
          yield* first.edit("direct", "first");
          yield* Effect.scoped(
            Effect.gen(function* () {
              const second = yield* canaryInputs(root);
              yield* second.edit("direct", "second");
            }),
          );
          const input = canaryInput(first.folder, "direct");
          assert.strictEqual(NodeFS.readFileSync(input, "utf8"), "first");
        }),
      );
      assert.deepStrictEqual(list(root), []);
    }).pipe(Effect.scoped),
  );

  // A junction needs no privilege on Windows, and is a link to `lstat` as well.
  it.effect("refuses a `.t3` that is a link, and leaves what it leads to alone", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory;
      const elsewhere = yield* tempDirectory;
      put(NodePath.join(elsewhere, "direct.txt"));
      NodeFS.symlinkSync(elsewhere, NodePath.join(root, ".t3"), "junction");
      assert.include(yield* Effect.flip(leftAfter(root)), "is a link");
      assert.deepStrictEqual(list(elsewhere), ["direct.txt"]);
    }).pipe(Effect.scoped),
  );
});

describe("resumeCaching", () => {
  it.live("loses no change of updates that run at once", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const checks = Array.from({ length: 8 }, (_, index) => `${index}.test.ts`);
      const suspended = Object.fromEntries(checks.map((check) => [check, found(check)]));
      writeCacheAudit(directory, { epoch: "one", since: YESTERDAY, suspended, unfiled: {} });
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
      assert.deepStrictEqual(audit.suspended, {
        "a.test.ts": found("a.test.ts"),
        "c.test.ts": { since: at(NOW), commit: "unknown", record: "c.test.ts" },
        "p#typecheck": { since: at(NOW), commit: "unknown", record: "p#typecheck" },
      });
      assert.isUndefined(audit.cleanAt);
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
