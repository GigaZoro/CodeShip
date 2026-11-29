import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";

import { countAcceptedEvents } from "./countedEvents.ts";

describe("countAcceptedEvents", () => {
  it.effect("does not count events offered after the queue ended", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<string, Cause.Done>();
      const counted = countAcceptedEvents(queue);
      yield* counted.emit("first");
      yield* counted.emit("second");
      yield* Queue.end(queue);
      yield* counted.emit("after end");

      assert.strictEqual(yield* counted.accepted, 2);
      assert.deepStrictEqual(Array.from(yield* Stream.runCollect(Stream.fromQueue(queue))), [
        "first",
        "second",
      ]);
    }),
  );

  it.effect("counts an event the queue took when an interrupt lands right after the offer", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<string, Cause.Done>();
      const counted = countAcceptedEvents(queue);
      // Yielding after every step gives the interrupt a chance between the offer and the count.
      const emitter = yield* counted
        .emit("event")
        .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1), Effect.forkChild);
      // The take wakes before the emitter's next step, so the interrupt lands right after the offer.
      assert.strictEqual(yield* Queue.take(queue), "event");
      yield* Fiber.interrupt(emitter);

      assert.strictEqual(yield* counted.accepted, 1);
    }),
  );

  it.effect("does not count events offered after the queue failed", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<string, string>();
      const counted = countAcceptedEvents(queue);
      yield* counted.emit("first");
      yield* Queue.fail(queue, "lost");
      yield* counted.emit("after failure");

      assert.strictEqual(yield* counted.accepted, 1);
      assert.strictEqual(yield* Queue.take(queue), "first");
      assert.strictEqual(yield* Queue.take(queue).pipe(Effect.flip), "lost");
    }),
  );
});
