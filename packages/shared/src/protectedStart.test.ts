import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

import { beforeStart, protectStart } from "./protectedStart.ts";

type Caller = (start: Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>;

/** Interrupts `as` while its start waits, then ends the wait. Tells whether it has started. */
const startsAfterInterrupt = Effect.fnUntraced(function* (as: Caller) {
  const wait = Deferred.makeUnsafe<void>();
  let hasStarted = false;
  const start = beforeStart(Deferred.await(wait)).pipe(
    Effect.andThen(
      Effect.sync(() => {
        hasStarted = true;
      }),
    ),
  );
  const caller = yield* Effect.forkChild(Effect.scoped(as(start)), { startImmediately: true });
  const interrupting = yield* Effect.forkChild(Fiber.interrupt(caller), { startImmediately: true });
  yield* Deferred.succeed(wait, undefined);
  yield* Fiber.join(interrupting);
  return hasStarted;
});

describe("protectStart", () => {
  it.effect.each<{ caller: string; as: Caller }>([
    { caller: "a caller", as: protectStart },
    { caller: "a caller in another one", as: (start) => protectStart(protectStart(start)) },
  ])("lets $caller give up the wait before its start", ({ as }) =>
    Effect.gen(function* () {
      expect(yield* startsAfterInterrupt(as)).toBe(false);
    }),
  );

  it.effect.each<{ caller: string; as: Caller }>([
    {
      caller: "that nobody can interrupt",
      as: (start) => Effect.uninterruptible(protectStart(start)),
    },
    {
      caller: "that cleans up after its own interrupt",
      as: (start) => Effect.onInterrupt(Effect.never, () => protectStart(start)),
    },
    {
      // The release runs with the services of the start that added it.
      caller: "that releases what a protected start returned",
      as: (start) =>
        Effect.andThen(protectStart(Effect.acquireRelease(Effect.void, () => start)), Effect.never),
    },
  ])("starts for a caller $caller", ({ as }) =>
    Effect.gen(function* () {
      expect(yield* startsAfterInterrupt(as)).toBe(true);
    }),
  );

  it.effect("hands over what an interrupted start returns", () =>
    Effect.gen(function* () {
      const hasBegun = Deferred.makeUnsafe<void>();
      const child = Deferred.makeUnsafe<string>();
      let handedOver: string | undefined;
      const caller = yield* beforeStart(Effect.void).pipe(
        Effect.andThen(Deferred.succeed(hasBegun, undefined)),
        Effect.andThen(Deferred.await(child)),
        Effect.tap((started) =>
          Effect.sync(() => {
            handedOver = started;
          }),
        ),
        protectStart,
        Effect.forkChild,
      );
      yield* Deferred.await(hasBegun);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(caller), {
        startImmediately: true,
      });
      yield* Deferred.succeed(child, "child");
      yield* Fiber.join(interrupting);

      expect(handedOver).toBe("child");
      expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
    }),
  );
});
