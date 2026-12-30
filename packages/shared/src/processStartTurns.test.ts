import * as NodeEvents from "node:events";
import * as NodeWorkerThreads from "node:worker_threads";

import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  type BeginStart,
  sleepOutsideStarts,
  StartTurns,
  windowsStartTurns,
} from "./processStartTurns.ts";
import {
  afterMessages,
  pausedStartLimit,
  startElsewhere,
  startsOver,
} from "./testing/processStarts.ts";

describe("StartTurns", () => {
  /** Has starts ask for a turn, and tells which began and which hung. */
  const recordStarts = (turns: StartTurns) => {
    const events: Array<string> = [];
    const ask = (name: string, starts = true): BeginStart => {
      const begin = () => {
        events.push(`${name} begins`);
        return starts ? () => void events.push(`${name} hangs`) : undefined;
      };
      turns.take(begin);
      return begin;
    };
    return { events, ask };
  };

  it("begins the starts in the order they asked, as many at once as it may", () => {
    const turns = new StartTurns(2);
    const { events, ask } = recordStarts(turns);
    assert.isTrue(turns.idle);
    const first = ask("first");
    const second = ask("second");
    const cancelled = ask("cancelled");
    ask("one with nothing to start", false);
    const last = ask("last");

    assert.deepEqual(events, ["first begins", "second begins"]);
    assert.deepEqual([turns.cancel(first), turns.cancel(cancelled)], [false, true]);
    turns.end(second);

    assert.deepEqual(events.slice(2), ["one with nothing to start begins", "last begins"]);
    turns.end(first);
    assert.isFalse(turns.idle);
    turns.end(last);
    assert.isTrue(turns.idle);
  });

  it.live("ends the turn of a start that hangs, and gives the next a whole minute", () =>
    Effect.gen(function* () {
      const pass = yield* pausedStartLimit;
      const turns = new StartTurns(1);
      const { events, ask } = recordStarts(turns);
      const first = ask("first");
      ask("second");
      const third = ask("third");

      yield* pass(59);
      assert.deepEqual(events, ["first begins"]);
      yield* pass(1);
      assert.deepEqual(events.splice(0), ["first begins", "first hangs", "second begins"]);

      // The late end of the first takes no turn from the second.
      turns.end(first);
      yield* pass(59);
      assert.deepEqual(events, []);
      yield* pass(1);
      assert.deepEqual(events, ["second hangs", "third begins"]);
      turns.end(third);
    }).pipe(Effect.scoped),
  );

  it.live("takes no start for hung whose end this thread was too busy to hear", () =>
    Effect.gen(function* () {
      yield* pausedStartLimit;
      const turns = new StartTurns(1);
      const { events, ask } = recordStarts(turns);
      const start = ask("start");
      const { port1, port2 } = new NodeWorkerThreads.MessageChannel();
      yield* Effect.addFinalizer(() => Effect.sync(() => port1.close()));
      port2.once("message", () => turns.end(start));
      const heard = NodeEvents.EventEmitter.once(port2, "message");

      // As from a timer, a whole poll runs before the next immediate.
      setImmediate(() => {
        port1.postMessage("over");
        vi.advanceTimersByTime(60_000);
      });
      yield* Effect.promise(() => heard);
      yield* afterMessages;

      assert.deepEqual(events, ["start begins"]);
    }).pipe(Effect.scoped),
  );
});

describe("sleepOutsideStarts", () => {
  it.effect("counts only the seconds in which no process starts", () =>
    Effect.gen(function* () {
      const endOther = yield* startElsewhere;
      const slept = yield* Effect.forkScoped(sleepOutsideStarts(Duration.seconds(2)), {
        startImmediately: true,
      });

      yield* TestClock.adjust("1 minute");
      endOther();
      // The tick in which the other start ended does not count either.
      yield* TestClock.adjust("2 seconds");
      yield* afterMessages;
      assert.isUndefined(slept.pollUnsafe());
      yield* TestClock.adjust("1 second");

      yield* Fiber.join(slept);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { starts: "starts longer than a tick", before: 100, takes: 800, after: 100 },
    { starts: "starts within a tick", before: 20, takes: 60, after: 120 },
  ])("counts the ticks between $starts, and no others", ({ before, takes, after }) =>
    Effect.gen(function* () {
      const slept = yield* Effect.forkScoped(sleepOutsideStarts(Duration.seconds(1)), {
        startImmediately: true,
      });
      // One tick of each round is free of starts.
      const startOnce = Effect.gen(function* () {
        yield* TestClock.adjust(before);
        const endStart = yield* startElsewhere;
        yield* TestClock.adjust(takes);
        endStart();
        yield* TestClock.adjust(after);
        yield* afterMessages;
      });

      yield* Effect.forEach(Array.from({ length: 9 }), () => startOnce);
      assert.isUndefined(slept.pollUnsafe());
      yield* startOnce;

      assert.isDefined(slept.pollUnsafe());
    }).pipe(Effect.scoped),
  );

  it.live("lets an answer in first that this thread was too busy to hear", () =>
    Effect.gen(function* () {
      yield* pausedStartLimit;
      const { port1, port2 } = new NodeWorkerThreads.MessageChannel();
      yield* Effect.addFinalizer(() => Effect.sync(() => port1.close()));
      const heard = yield* Deferred.make<string>();
      port2.once("message", () => Deferred.doneUnsafe(heard, Effect.succeed("answered")));
      const outcome = yield* Effect.forkScoped(
        Effect.raceFirst(
          Deferred.await(heard),
          Effect.as(sleepOutsideStarts(Duration.seconds(1)), "given up"),
        ),
        { startImmediately: true },
      );

      // As from a timer, a whole poll runs before the next immediate.
      setImmediate(() => {
        port1.postMessage("answer");
        vi.advanceTimersByTime(1_000);
      });

      assert.equal(yield* Fiber.join(outcome), "answered");
    }).pipe(Effect.scoped),
  );
});

describe("startsOver", () => {
  // Each leaves a start that ends later, so in any order the second would find the first's.
  it.live.each(["first", "second"])("the %s of two tests finds no start of the other", () =>
    Effect.gen(function* () {
      assert.isTrue(windowsStartTurns.idle);
      const begin: BeginStart = () => () => {};
      windowsStartTurns.take(begin);
      const end = Effect.sync(() => windowsStartTurns.end(begin));
      yield* Effect.forkDetach(Effect.andThen(afterMessages, end));
    }),
  );

  it.effect("fails when a start keeps its turn", () =>
    Effect.gen(function* () {
      yield* startElsewhere;
      const waiting = yield* Effect.forkScoped(Effect.sandbox(startsOver), {
        startImmediately: true,
      });

      yield* TestClock.adjust("30 seconds");

      const cause = yield* Effect.flip(Fiber.join(waiting));
      assert.include(String(Cause.squash(cause)), "still holds the turn");
    }).pipe(Effect.scoped),
  );
});
