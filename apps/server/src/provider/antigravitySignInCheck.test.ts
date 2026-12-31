import { expect, it } from "@effect/vitest";
import { EventLoopActiveMs } from "@t3tools/shared/AwakeTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { DriverNetworkProbe } from "../orchestration-v2/NetworkProbe.ts";
import { makeAntigravitySignInCheck } from "./antigravitySignInCheck.ts";

/** A check on a machine whose clock jumps ahead over a sleep, with Google reachable. */
const makeCheck = Effect.gen(function* () {
  const testClock = yield* Clock.Clock;
  let now = 0;
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(Clock.Clock, {
        ...testClock,
        currentTimeMillisUnsafe: () => now,
        currentTimeMillis: Effect.sync(() => now),
      }),
      Effect.provideService(EventLoopActiveMs, Effect.succeed(0)),
    );
  const check = yield* makeAntigravitySignInCheck.pipe(
    Effect.provideService(DriverNetworkProbe, () => Effect.succeed(true)),
  );
  return {
    begin: provide(check.attempt({})).pipe(
      Effect.map((attempt) => ({
        accepted: attempt.accepted,
        refused: (token: string | undefined) => provide(attempt.refused(token)),
      })),
    ),
    pass: (ms: number) => {
      now += ms;
    },
  };
});

it.effect("never counts an attempt the machine slept through", () =>
  Effect.gen(function* () {
    const check = yield* makeCheck;
    for (let wake = 0; wake < 3; wake++) {
      const attempt = yield* check.begin;
      check.pass(50 * 60_000);
      expect(yield* attempt.refused("login")).toBe(false);
    }
    // Awake again, the first refusal that counts still needs a second one.
    expect(yield* (yield* check.begin).refused("login")).toBe(false);
    expect(yield* (yield* check.begin).refused("login")).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("counts overlapping attempts once, and starts again after a sign-in that worked", () =>
  Effect.gen(function* () {
    const check = yield* makeCheck;
    const first = yield* check.begin;
    const overlapping = yield* check.begin;
    expect(yield* first.refused("login")).toBe(false);
    expect(yield* overlapping.refused("login")).toBe(false);
    yield* (yield* check.begin).accepted;
    expect(yield* (yield* check.begin).refused("login")).toBe(false);
    expect(yield* (yield* check.begin).refused("another login")).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("refuses at once when no sign-in is saved", () =>
  Effect.gen(function* () {
    const check = yield* makeCheck;
    expect(yield* (yield* check.begin).refused(undefined)).toBe(true);
  }).pipe(Effect.scoped),
);
