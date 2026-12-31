import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Schedule from "effect/Schedule";

const wallClock = Clock.Clock.defaultValue();

/**
 * Runs a wait that the operating system or another process ends on real time. On the caller's
 * clock it would never end under a `TestClock`, which only moves when the test moves it.
 */
export const withWallClock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Clock.Clock, wallClock);

/**
 * Repeats an effect that lost a clash with another process, such as a lock that process holds.
 * Only the waits between attempts use real time: the effect's own timeouts and timestamps stay on
 * the caller's clock.
 */
export const retryWhileOsBusy =
  <E>(policy: {
    readonly while: (error: E) => boolean | Effect.Effect<boolean>;
    readonly times: number;
    readonly schedule: Schedule.Schedule<unknown>;
  }) =>
  <A, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.clockWith((clock) =>
      effect.pipe(Effect.provideService(Clock.Clock, clock), Effect.retry(policy), withWallClock),
    );
