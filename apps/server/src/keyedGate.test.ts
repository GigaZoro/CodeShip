import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
      // Start the interrupter at once; it stays pending while the masked holder is blocked.
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(holder), {
        startImmediately: true,
      });
      yield* Effect.yieldNow;
      // A holder that kept the caller's mask cannot be interrupted while it is blocked.
      assert.isUndefined(interrupting.pollUnsafe());
      assert.isFalse(yield* Ref.get(completed));

      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(interrupting);
      assert.isTrue(yield* Ref.get(completed));
    }),
  );

  it.live("same-key calls run one at a time while different keys run together", () =>
    Effect.gen(function* () {
      const gate = makeKeyedGate();
      const log = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (entry: string) => Ref.update(log, (entries) => [...entries, entry]);
      const release = yield* Deferred.make<void>();
      const otherStarted = yield* Deferred.make<void>();
      const first = yield* gate(
        "a",
        record("a1:start").pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(record("a1:end")),
        ),
      ).pipe(Effect.forkChild);
      const second = yield* gate(
        "a",
        record("a2:start").pipe(Effect.andThen(record("a2:end"))),
      ).pipe(Effect.forkChild);
      const other = yield* gate(
        "b",
        record("b:start").pipe(
          Effect.andThen(Deferred.succeed(otherStarted, undefined)),
          Effect.andThen(record("b:end")),
        ),
      ).pipe(Effect.forkChild);

      // The other key finishes while the first key's holder is still blocked.
      yield* Deferred.await(otherStarted);
      yield* Fiber.join(other);
      assert.deepStrictEqual(yield* Ref.get(log), ["a1:start", "b:start", "b:end"]);

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepStrictEqual(yield* Ref.get(log), [
        "a1:start",
        "b:start",
        "b:end",
        "a1:end",
        "a2:start",
        "a2:end",
      ]);
    }),
  );

  it.live("a failing effect releases the key for the next caller", () =>
    Effect.gen(function* () {
      const gate = makeKeyedGate();
      const failed = yield* gate("work", Effect.fail("boom")).pipe(Effect.flip);
      assert.equal(failed, "boom");
      const next = yield* gate("work", Effect.succeed("ran")).pipe(
        Effect.timeoutOption("1 second"),
      );
      assert.deepStrictEqual(next, Option.some("ran"));
    }),
  );

  it.live("a dying effect releases the key for the next caller", () =>
    Effect.gen(function* () {
      const gate = makeKeyedGate();
      const exit = yield* Effect.exit(gate("work", Effect.die("defect")));
      assert.isTrue(Exit.hasDies(exit));
      const next = yield* gate("work", Effect.succeed("ran")).pipe(
        Effect.timeoutOption("1 second"),
      );
      assert.deepStrictEqual(next, Option.some("ran"));
    }),
  );
});
