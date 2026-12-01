import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { makeKeyedGate } from "./keyedGate.ts";

describe("makeKeyedGate", () => {
  it.live("a masked caller waiting on a held key stops when interrupted", () =>
    Effect.gen(function* () {
      const gate = makeKeyedGate();
      const holding = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const ran = yield* Ref.make(0);
      const first = yield* gate(
        "work",
        Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(holding);
      // Starting at once runs the caller until it suspends on the held key.
      const waiting = yield* Effect.forkChild(
        Effect.uninterruptibleMask((restore) =>
          gate(
            "work",
            Ref.update(ran, (count) => count + 1),
            restore,
          ),
        ),
        { startImmediately: true },
      );

      const interrupted = yield* Fiber.interrupt(waiting).pipe(Effect.timeoutOption("1 second"));
      assert.isTrue(Option.isSome(interrupted));

      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(first);
      assert.equal(yield* Ref.get(ran), 0);
      // The interrupted waiter left no permit or entry behind, so the key opens at once.
      const next = yield* gate("work", Effect.succeed("ran")).pipe(
        Effect.timeoutOption("1 second"),
      );
      assert.deepStrictEqual(next, Option.some("ran"));
    }),
  );

  it.live("a holder interrupted mid-run releases the key", () =>
    Effect.gen(function* () {
      const gate = makeKeyedGate();
      const holding = yield* Deferred.make<void>();
      const holder = yield* gate(
        "work",
        Deferred.succeed(holding, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(holding);
      yield* Fiber.interrupt(holder);
      const next = yield* gate("work", Effect.succeed("ran")).pipe(
        Effect.timeoutOption("1 second"),
      );
      assert.deepStrictEqual(next, Option.some("ran"));
    }),
  );

  it.live("a masked caller keeps running its effect once it holds the key", () =>
    Effect.gen(function* () {
      const gate = makeKeyedGate();
      const holding = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const completed = yield* Ref.make(false);
      const holder = yield* Effect.uninterruptibleMask((restore) =>
        gate(
          "work",
          Deferred.succeed(holding, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.andThen(Ref.set(completed, true)),
          ),
          restore,
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(holding);
      const interrupting = yield* Fiber.interrupt(holder).pipe(Effect.forkChild);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(interrupting);
      assert.isTrue(yield* Ref.get(completed));
    }),
  );
});
