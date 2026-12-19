import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import { sleepAwake } from "../AwakeTime.ts";
import { makeSleepingHost } from "./hostSleep.ts";

describe("makeSleepingHost", () => {
  it.effect("fires a plain timer that fell due during the sleep on wake", () =>
    Effect.gen(function* () {
      const host = yield* makeSleepingHost;
      const timer = yield* host.provide(Effect.forkChild(Effect.sleep("10 minutes")));
      yield* TestClock.adjust("2 minutes");
      expect(timer.pollUnsafe()).toBeUndefined();
      yield* host.sleep("12 minutes");
      expect(timer.pollUnsafe()).toBeDefined();
    }),
  );

  it.effect("keeps an awake deadline from counting the sleep", () =>
    Effect.gen(function* () {
      const host = yield* makeSleepingHost;
      const deadline = yield* host.provide(Effect.forkChild(sleepAwake("10 minutes")));
      yield* TestClock.adjust("120 seconds");
      // Wakes the host for a second, which ends the tick the sleep interrupted: it does not count.
      yield* host.sleep("12 minutes");
      yield* TestClock.adjust("479 seconds");
      expect(deadline.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(deadline)).toEqual({ slept: true, stalled: false });
    }),
  );

  it.effect("lets TestClock.adjust run inside the host's clock", () =>
    Effect.gen(function* () {
      const host = yield* makeSleepingHost;
      yield* host.provide(
        Effect.gen(function* () {
          const timer = yield* Effect.forkChild(Effect.sleep("1 minute"));
          yield* TestClock.adjust("1 minute");
          expect(timer.pollUnsafe()).toBeDefined();
        }),
      );
    }),
  );
});
