import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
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
