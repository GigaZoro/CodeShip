import * as Effect from "effect/Effect";
import { afterEach, vi } from "vite-plus/test";

import { type BeginStart, windowsStartTurns } from "../processStartTurns.ts";

/**
 * Waits until the starts that asked for a turn by now are over. A start is reported before it gives
 * its turn back. Fails when one keeps it.
 */
export const startsOver = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      windowsStartTurns.take(() => {
        resolve();
        return undefined;
      });
    }),
).pipe(
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () => Effect.die(new Error("A process start still holds the turn of the next one.")),
  }),
);

// The tests of a file share the turns, so the next test would wait for a start that this one left.
afterEach(() => Effect.runPromise(startsOver));

/** Holds the turn as a start on another thread does, until the scope ends or the answer is called. */
export const startElsewhere = Effect.acquireRelease(
  Effect.sync(() => {
    const begin: BeginStart = () => () => {};
    windowsStartTurns.take(begin);
    return () => {
      if (!windowsStartTurns.cancel(begin)) windowsStartTurns.end(begin);
    };
  }),
  (end) => Effect.sync(end),
);

/** Two rounds of the event loop, as the clock below lets messages in for one before a start hangs. */
export const afterMessages = Effect.promise(async () => {
  for (let round = 0; round < 2; round++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
});

/** The clock that tells whether a start hangs stands still, and passes what this answers with. */
export const pausedStartLimit = Effect.acquireRelease(
  Effect.sync(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    return (seconds: number) =>
      Effect.andThen(
        Effect.promise(() => vi.advanceTimersByTimeAsync(seconds * 1_000)),
        afterMessages,
      );
  }),
  () => Effect.sync(() => vi.useRealTimers()),
);
