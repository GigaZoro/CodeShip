import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { EventLoopActiveMs } from "../AwakeTime.ts";

// The TestClock runs each timer at its own time, as on a machine that never sleeps. A sleeping Mac
// runs none: its wall clock jumps, and every timer that fell due meanwhile fires at once on wake.
// Timers poll the wall clock this often, so a sleep's timers fire within this much test time.
const WAKE_POLL_MS = 1_000;

export interface SleepingHost {
  /** Runs `effect` on this host's clock; the fibers it forks keep it. */
  readonly provide: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * Sleeps the host for `duration` with its event loop idle, then wakes it for one poll: the
   * timers that fell due meanwhile fire, and awake-time deadlines see a sleep.
   */
  readonly sleep: (duration: Duration.Input) => Effect.Effect<void>;
}

/** A TestClock host that can sleep. Advance it with `TestClock.adjust`, inside `provide` too. */
export const makeSleepingHost: Effect.Effect<SleepingHost> = TestClock.testClockWith((testClock) =>
  Effect.sync(() => {
    let sleptMs = 0;
    const millis = () => testClock.currentTimeMillisUnsafe() + sleptMs;
    const nanos = () => BigInt(millis()) * 1_000_000n;
    const sleep = (duration: Duration.Duration): Effect.Effect<void> =>
      Effect.suspend(() => {
        const dueAt = millis() + Duration.toMillis(duration);
        const wait: Effect.Effect<void> = Effect.suspend(() => {
          const leftMs = dueAt - millis();
          return leftMs <= 0
            ? Effect.void
            : testClock
                .sleep(Duration.millis(Math.min(leftMs, WAKE_POLL_MS)))
                .pipe(Effect.andThen(wait));
        });
        return wait;
      });
    const clock: TestClock.TestClock = {
      currentTimeMillisUnsafe: millis,
      currentTimeMillis: Effect.sync(millis),
      currentTimeNanosUnsafe: nanos,
      currentTimeNanos: Effect.sync(nanos),
      monotonicTimeNanosUnsafe: nanos,
      monotonicTimeNanos: Effect.sync(nanos),
      sleep,
      adjust: (duration) => testClock.adjust(duration),
      setTime: (timestamp) => testClock.setTime(timestamp - sleptMs),
      withLive: (effect) => testClock.withLive(effect),
    };
    return {
      provide: (effect) =>
        effect.pipe(
          Effect.provideService(Clock.Clock, clock),
          // The loop of a sleeping machine waits in its poll: it is never busy.
          Effect.provideService(EventLoopActiveMs, Effect.succeed(0)),
        ),
      sleep: (duration) =>
        Effect.suspend(() => {
          sleptMs += Duration.toMillis(Duration.fromInputUnsafe(duration));
          return testClock.adjust(Duration.millis(WAKE_POLL_MS));
        }),
    };
  }),
);
