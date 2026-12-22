import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { RepoConcurrencyDecision } from "./RepoConcurrencyAdmission.ts";
import * as RepoSlotRelease from "./RepoSlotRelease.ts";

const THREAD = ThreadId.make("thread:holder");

const eventOf = (type: OrchestrationV2DomainEvent["type"], payload: object) =>
  ({ type, payload }) as unknown as OrchestrationV2DomainEvent;

describe("releasedThreadOf", () => {
  it("frees a slot when a run leaves its unfinished statuses, after checking the thread", () => {
    for (const status of ["completed", "failed", "cancelled", "interrupted"]) {
      assert.deepStrictEqual(
        RepoSlotRelease.releasedThreadOf(eventOf("run.updated", { threadId: THREAD, status })),
        { threadId: THREAD, needsThreadLookup: true },
      );
    }
  });

  it("keeps the slot of a run that still runs or waits on a person", () => {
    for (const status of ["queued", "preparing", "starting", "running", "waiting"]) {
      assert.isUndefined(
        RepoSlotRelease.releasedThreadOf(eventOf("run.updated", { threadId: THREAD, status })),
      );
    }
  });

  it("frees a slot when a landing or check command ends, and only a command", () => {
    const finishedCommand = eventOf("subagent.updated", {
      threadId: THREAD,
      status: "completed",
      command: "node .github/scripts/landing-turn.cjs land",
    });
    assert.deepStrictEqual(RepoSlotRelease.releasedThreadOf(finishedCommand), {
      threadId: THREAD,
      needsThreadLookup: false,
    });
    assert.isUndefined(
      RepoSlotRelease.releasedThreadOf(
        eventOf("subagent.updated", { threadId: THREAD, status: "completed" }),
      ),
    );
    assert.isUndefined(
      RepoSlotRelease.releasedThreadOf(
        eventOf("subagent.updated", { threadId: THREAD, status: "running", command: "vp test" }),
      ),
    );
  });

  it("frees the slot of a closed implementation thread but not of a plan or review chat", () => {
    for (const type of ["thread.archived", "thread.deleted", "thread.settled"] as const) {
      assert.deepStrictEqual(
        RepoSlotRelease.releasedThreadOf(
          eventOf(type, { id: THREAD, interactionMode: "default", tags: [] }),
        ),
        { threadId: THREAD, needsThreadLookup: false },
      );
      assert.isUndefined(
        RepoSlotRelease.releasedThreadOf(eventOf(type, { id: THREAD, interactionMode: "plan" })),
      );
      assert.isUndefined(
        RepoSlotRelease.releasedThreadOf(
          eventOf(type, { id: THREAD, interactionMode: "default", tags: ["review"] }),
        ),
      );
    }
  });
});

describe("RepoSlotRelease", () => {
  it.effect("tells which threads were released after an epoch was read", () =>
    Effect.gen(function* () {
      const hub = yield* RepoSlotRelease.make;
      const other = ThreadId.make("thread:other");
      yield* hub.signal(other);
      const since = yield* hub.epoch;
      yield* hub.signal(THREAD);
      assert.isTrue(yield* hub.releasedSince(THREAD, since));
      assert.isFalse(yield* hub.releasedSince(other, since));
      assert.isFalse(yield* hub.releasedSince(THREAD, yield* hub.epoch));
    }),
  );

  it.effect("answers yes for a thread it forgot rather than report a missed release", () =>
    Effect.gen(function* () {
      const hub = yield* RepoSlotRelease.make;
      const never = ThreadId.make("thread:never-released");
      for (let index = 0; index <= 1024; index++) {
        yield* hub.signal(ThreadId.make(`thread:released-${index}`));
      }
      assert.isTrue(yield* hub.releasedSince(never, 0));
      assert.isFalse(yield* hub.releasedSince(never, yield* hub.epoch));
    }),
  );
});

const holder = (threadId: string, reason: string) => ({
  threadId: ThreadId.make(threadId),
  title: threadId,
  reason,
  worktreePath: null,
  createdAt: "2026-12-18T00:00:00.000Z",
});

const decisionOf = (
  overrides: Partial<RepoConcurrencyDecision> & {
    readonly holders?: ReadonlyArray<ReturnType<typeof holder>>;
    readonly peerCount?: number;
  },
): RepoConcurrencyDecision => {
  const { holders = [], peerCount = 0, ...rest } = overrides;
  return {
    allowed: false,
    activeCount: holders.length + peerCount,
    requestedCount: 1,
    limit: 1,
    repoKey: "github.com/example/repo",
    breakdown: [
      { environmentId: "local", label: "This machine", count: holders.length, holders },
      ...(peerCount === 0
        ? []
        : [{ environmentId: EnvironmentId.make("env:peer"), label: "Peer", count: peerCount }]),
    ],
    ...rest,
  };
};

describe("backstopCause", () => {
  const turn = holder("thread:turn", "active turn");
  const parked = holder("thread:parked", "watched pull request");

  it("names the release a resync admission stood in for", () => {
    const cases: ReadonlyArray<
      readonly [string, Parameters<typeof RepoSlotRelease.backstopCause>[0], string]
    > = [
      [
        "a turn that ended",
        {
          refused: decisionOf({ holders: [turn] }),
          admitted: decisionOf({ allowed: true }),
          closedThreadIds: new Set(),
        },
        "run_ended",
      ],
      [
        "a turn whose thread settled",
        {
          refused: decisionOf({ holders: [turn] }),
          admitted: decisionOf({ allowed: true }),
          closedThreadIds: new Set([turn.threadId]),
        },
        "thread_closed",
      ],
      [
        "a parked holder that let go without a run",
        {
          refused: decisionOf({ holders: [parked] }),
          admitted: decisionOf({ allowed: true }),
          closedThreadIds: new Set(),
        },
        "local_release",
      ],
      [
        "a peer that freed its slot",
        {
          refused: decisionOf({ peerCount: 1 }),
          admitted: decisionOf({ allowed: true }),
          closedThreadIds: new Set(),
        },
        "peer_release",
      ],
      [
        "a raised limit",
        {
          refused: decisionOf({ holders: [turn] }),
          admitted: decisionOf({ allowed: true, limit: 2, holders: [turn] }),
          closedThreadIds: new Set(),
        },
        "limit_raised",
      ],
      [
        "a full machine that cleared",
        {
          refused: decisionOf({ holders: [turn], gateFailure: "machine_full" }),
          admitted: decisionOf({ allowed: true }),
          closedThreadIds: new Set(),
        },
        "gate_cleared",
      ],
    ];
    for (const [scenario, input, cause] of cases) {
      assert.strictEqual(RepoSlotRelease.backstopCause(input).cause, cause, scenario);
    }
  });

  it("only counts causes a release covers as missed events", () => {
    assert.deepStrictEqual(
      [...RepoSlotRelease.EVENT_COVERED_CAUSES].toSorted(),
      ["run_ended", "thread_closed"],
    );
  });
});

/** A small seeded generator, so a failing interleaving can be replayed from its seed. */
const seededRandom = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

interface InterleavingOutcome {
  /** Admissions past the limit, or a second admission of one waiter. */
  readonly doubleAdmissions: number;
  /** Waiters left waiting once every holder let go and every release was handled. */
  readonly lostWakeups: number;
  /** Resyncs that admitted fewer waiters than there were free slots for. */
  readonly slowResyncs: number;
}

/**
 * One seeded run of the hand-over protocol of a capacity waiter, as the schedule service and the
 * wake queue follow it, on the real hub: read the epoch, check and claim under the repository
 * lock, record the wait, read the epoch again and readmit on a change; a holder frees its slot,
 * then signals; a subscriber readmits on each release. Random yields between steps vary the order.
 */
const interleave = (seed: number, options: { readonly hints: boolean; readonly recheck: boolean }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const random = seededRandom(seed);
      const pick = (bound: number) => Math.floor(random() * bound);
      const pause = Effect.gen(function* () {
        for (let turns = pick(4); turns > 0; turns--) yield* Effect.yieldNow;
      });
      const hub = yield* RepoSlotRelease.make;
      const limit = 1 + pick(2);
      const waiters = 2 + pick(4);
      const state: Array<"ready" | "attempting" | "waiting" | "admitted"> = Array.from(
        { length: waiters },
        () => "ready",
      );
      const admissions = Array.from({ length: waiters }, () => 0);
      let held = limit;
      let inFlight = 0;
      let doubleAdmissions = 0;
      let handledEpoch = 0;
      let readmitting = false;
      const spawn = (effect: Effect.Effect<void>) =>
        Effect.suspend(() => {
          inFlight += 1;
          return effect.pipe(
            Effect.ensuring(Effect.sync(() => void (inFlight -= 1))),
            Effect.forkScoped,
            Effect.asVoid,
          );
        });
      const release = (threadId: ThreadId) =>
        Effect.gen(function* () {
          yield* pause;
          held -= 1;
          yield* pause;
          if (options.hints) yield* hub.signal(threadId);
        });
      const readmit = Effect.gen(function* () {
        for (let waiter = 0; waiter < waiters; waiter++) {
          if (state[waiter] === "waiting") state[waiter] = "ready";
          yield* pause;
        }
      });
      const attempt = (waiter: number) =>
        Effect.gen(function* () {
          const before = yield* hub.epoch;
          yield* pause;
          if (held < limit) {
            held += 1;
            admissions[waiter] = (admissions[waiter] ?? 0) + 1;
            if (held > limit || admissions[waiter] > 1) doubleAdmissions += 1;
            state[waiter] = "admitted";
            yield* spawn(release(ThreadId.make(`thread:waiter-${waiter}`)));
            return;
          }
          yield* pause;
          state[waiter] = "waiting";
          yield* pause;
          if (options.recheck && (yield* hub.epoch) !== before) yield* readmit;
        });
      if (options.hints) {
        yield* hub.releases.pipe(
          Stream.runForEach(() =>
            hub.epoch.pipe(
              Effect.tap((epoch) =>
                Effect.sync(() => {
                  handledEpoch = epoch;
                  readmitting = true;
                }),
              ),
              Effect.andThen(readmit),
              Effect.ensuring(Effect.sync(() => void (readmitting = false))),
            ),
          ),
          Effect.forkScoped,
        );
        // Let the subscriber subscribe before the first release.
        for (let turn = 0; turn < 8; turn++) yield* Effect.yieldNow;
      }
      for (let index = 0; index < limit; index++) {
        yield* spawn(release(ThreadId.make(`thread:holder-${index}`)));
      }
      const untilQuiet = Effect.gen(function* () {
        for (let spins = 0; spins < 100_000; spins++) {
          for (let waiter = 0; waiter < waiters; waiter++) {
            if (state[waiter] !== "ready") continue;
            state[waiter] = "attempting";
            yield* spawn(attempt(waiter));
          }
          yield* Effect.yieldNow;
          const caughtUp = !options.hints || (!readmitting && handledEpoch === (yield* hub.epoch));
          if (inFlight === 0 && caughtUp && !state.includes("ready")) return;
        }
        return yield* Effect.die(new Error(`seed ${seed} never settled`));
      });
      yield* untilQuiet;
      const lostWakeups = state.filter((waiting) => waiting === "waiting").length;
      let slowResyncs = 0;
      // The resync: every wait still recorded is looked at again.
      for (let resync = 0; state.includes("waiting"); resync++) {
        if (resync > waiters) return yield* Effect.die(new Error(`seed ${seed} never drained`));
        const free = limit - held;
        const waitingNow = state.filter((waiting) => waiting === "waiting").length;
        const admittedBefore = state.filter((waiting) => waiting === "admitted").length;
        for (let waiter = 0; waiter < waiters; waiter++) {
          if (state[waiter] === "waiting") state[waiter] = "ready";
        }
        yield* untilQuiet;
        const admittedNow = state.filter((waiting) => waiting === "admitted").length - admittedBefore;
        if (admittedNow < Math.min(free, waitingNow)) slowResyncs += 1;
      }
      return { doubleAdmissions, lostWakeups, slowResyncs } satisfies InterleavingOutcome;
    }),
  );

const totals = (runs: number, options: { readonly hints: boolean; readonly recheck: boolean }) =>
  Effect.gen(function* () {
    const sum = { doubleAdmissions: 0, lostWakeups: 0, slowResyncs: 0 };
    for (let seed = 1; seed <= runs; seed++) {
      const outcome = yield* interleave(seed, options);
      sum.doubleAdmissions += outcome.doubleAdmissions;
      sum.lostWakeups += outcome.lostWakeups;
      sum.slowResyncs += outcome.slowResyncs;
    }
    return sum;
  });

describe("slot hand-over", () => {
  it.effect("admits no one twice and loses no wakeup over 10k release and claim orders", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* totals(10_000, { hints: true, recheck: true }), {
        doubleAdmissions: 0,
        lostWakeups: 0,
        slowResyncs: 0,
      });
    }),
  );

  it.effect("admits every admissible waiter at the first resync when every hint is dropped", () =>
    Effect.gen(function* () {
      const outcome = yield* totals(2_000, { hints: false, recheck: true });
      assert.strictEqual(outcome.doubleAdmissions, 0);
      assert.strictEqual(outcome.slowResyncs, 0);
    }),
  );

  it.effect("loses wakeups without the epoch read after the wait is recorded", () =>
    Effect.gen(function* () {
      const outcome = yield* totals(2_000, { hints: true, recheck: false });
      assert.isAbove(outcome.lostWakeups, 0);
    }),
  );
});
