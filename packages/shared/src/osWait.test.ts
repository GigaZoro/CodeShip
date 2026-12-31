import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";

import { retryWhileOsBusy } from "./osWait.ts";

const policy = { times: 2, schedule: Schedule.spaced("5 millis") };

describe("retryWhileOsBusy", () => {
  it.effect("waits between attempts without the caller moving its clock", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const attemptTimes: number[] = [];
      const result = yield* Clock.currentTimeMillis.pipe(
        Effect.tap((now) => Effect.sync(() => attemptTimes.push(now))),
        Effect.flatMap(() =>
          attemptTimes.length < 3 ? Effect.fail("busy" as const) : Effect.succeed("done"),
        ),
        retryWhileOsBusy({ ...policy, while: (error) => error === "busy" }),
      );

      assert.equal(result, "done");
      assert.deepEqual(attemptTimes, [1_000, 1_000, 1_000]);
    }),
  );

  it.effect("fails with the last error once its attempts are used up", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const error = yield* Effect.failSync(() => `busy ${++attempts}`).pipe(
        retryWhileOsBusy({ ...policy, while: () => true }),
        Effect.flip,
      );

      assert.equal(error, "busy 3");
    }),
  );

  it.effect.each([
    { kind: "a plain", again: () => false },
    { kind: "an effectful", again: () => Effect.succeed(false) },
  ])("does not repeat a failure that $kind condition refuses", ({ again }) =>
    Effect.gen(function* () {
      let attempts = 0;
      yield* Effect.failSync(() => ++attempts).pipe(
        retryWhileOsBusy({ ...policy, while: again }),
        Effect.flip,
      );

      assert.equal(attempts, 1);
    }),
  );
});
