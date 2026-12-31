// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { type CachedClaim, readCacheAudit, updateCacheAudit } from "./cache-audit.ts";
import {
  type CanaryRun,
  CANARY_CHANNELS,
  compareCachedPasses,
  type ComparisonRuns,
  runCacheCanary,
} from "./compare-cached-passes.ts";

const NOW = Date.UTC(2026, 11, 31, 12);
const at = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
const YESTERDAY = at(NOW - 24 * 60 * 60_000);

const group = (...files: Array<string>): CachedClaim => ({ kind: "tests", files });
const typecheck: CachedClaim = { kind: "task", check: "packages/a#typecheck" };
const outcomes = (passed: Array<string>, failed: Array<string> = []) => ({
  passed: new Set(passed),
  failed: new Set(failed),
});

/** Compares with the given runs, a clean one unless they say otherwise, in a clone last found clean yesterday. */
const compare = Effect.fn("test.compare")(function* (runs: Partial<ComparisonRuns<string, never>>) {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cache-compare-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  updateCacheAudit(directory, () => ({ cleanAt: YESTERDAY, suspended: {} }));
  yield* TestClock.setTime(NOW);
  const steps: Array<string> = [];
  const step = <A, E>(name: string, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      steps.push(name);
      return effect;
    });
  const wiped: Array<string> = [];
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
      runs.everything ?? Effect.succeed(outcomes(["a", "b", "c", "packages/a#typecheck"])),
    ),
    again: (claims) => step("again", runs.again?.(claims) ?? Effect.succeed(outcomes([]))),
    unchanged: runs.unchanged ?? Effect.succeed(true),
    wipe: (checks) =>
      step(
        "wipe",
        Effect.sync(() => {
          // What a check that starts during the wipe reads.
          assert.deepStrictEqual(Object.keys(readCacheAudit(directory).suspended).sort(), checks);
          wiped.push(...checks);
        }).pipe(Effect.andThen(runs.wipe?.(checks) ?? Effect.succeed([]))),
      ),
  }).pipe(
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (line: string) => void lines.push(line),
    } as Console.Console),
  );
  return { clean, audit: readCacheAudit(directory), steps, wiped, output: lines.join("\n") };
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
      const reruns: Array<CachedClaim> = [];
      const { clean, audit, wiped, output } = yield* compare({
        everything: Effect.succeed(outcomes(["a", "c"], ["b", "packages/a#typecheck"])),
        again: (claims) => {
          reruns.push(...claims);
          return Effect.succeed(outcomes(["a"], ["b", "packages/a#typecheck"]));
        },
      });
      assert.isFalse(clean);
      assert.deepStrictEqual(reruns, [group("a", "b"), typecheck]);
      assert.deepStrictEqual(wiped, ["b", "packages/a#typecheck"]);
      assert.strictEqual(audit.suspended.b?.record, "a, b");
      assert.strictEqual(audit.lastRun?.outcome, "contradiction");
      assert.strictEqual(audit.cleanAt, YESTERDAY);
      assert.include(output, "ALERT: b failed twice uncached, but its cached pass still matched");
      assert.include(output, "removed every cached pass of b, packages/a#typecheck");
    }),
  );

  it.effect("says which passes it could not remove, which stay suspended", () =>
    Effect.gen(function* () {
      const { audit, output } = yield* compare({
        everything: Effect.succeed(outcomes(["a", "b", "packages/a#typecheck"], ["c"])),
        again: () => Effect.succeed(outcomes([], ["c"])),
        wipe: () => Effect.succeed(["cache.db: database is locked"]),
      });
      assert.deepStrictEqual(Object.keys(audit.suspended), ["c"]);
      assert.include(
        output,
        "could not remove every cached pass, which stays suspended: cache.db: database is locked",
      );
    }),
  );

  it.effect("stays clean when a failure does not repeat, or had no cached pass", () =>
    Effect.gen(function* () {
      const { clean, audit, wiped } = yield* compare({
        everything: Effect.succeed(outcomes(["a", "b", "packages/a#typecheck"], ["c", "new"])),
        again: () => Effect.succeed(outcomes(["c"])),
      });
      assert.isTrue(clean);
      assert.deepStrictEqual(wiped, []);
      assert.deepStrictEqual(audit.lastRun?.notes, [
        "failed once and passed again, so flaky: c",
        "red on this commit: c; new",
      ]);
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
      const { clean, audit, steps, output } = yield* compare({
        canary: Effect.succeed({ missedEdits: ["child"] }),
      });
      assert.isFalse(clean);
      assert.isUndefined(audit.cleanAt);
      assert.deepStrictEqual(steps, ["claims", "canary"]);
      assert.include(output, "ALERT: editing an input the canary test reads (child)");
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
      { everything: Effect.succeed(outcomes(["a", "b", "packages/a#typecheck"])) },
      "cached passes without an uncached result: c",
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
  /** A cache that keys a pass on the inputs `tracks` names, for a test that fails on an input reading "fail". */
  const cacheThat = (tracks: ReadonlyArray<string>) => {
    const inputs = new Map<string, string>();
    const passes = new Set<string>();
    return runCacheCanary(
      (input, content) => Effect.sync(() => void inputs.set(input, content)),
      Effect.sync((): CanaryRun => {
        const key = tracks.map((input) => inputs.get(input)).join();
        if (passes.has(key)) return { ok: true, replayed: true };
        const ok = CANARY_CHANNELS.every((channel) => inputs.get(channel) !== "fail");
        if (ok) passes.add(key);
        return { ok, replayed: false };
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

  it.effect("proves nothing with a test that fails before any edit", () =>
    Effect.gen(function* () {
      const failing = Effect.succeed<CanaryRun>({ ok: false, replayed: false });
      const { inconclusive } = yield* runCacheCanary(() => Effect.void, failing);
      assert.strictEqual(inconclusive, "the canary test does not pass");
    }),
  );
});
