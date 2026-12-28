import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { type BeginStart, windowsStartTurns } from "../processStartTurns.ts";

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
