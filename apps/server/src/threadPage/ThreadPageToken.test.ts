import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";

import * as ThreadPageToken from "./ThreadPageToken.ts";
import { fakeVault, TOKEN_REFERENCE, tokenLayer } from "./ThreadPageToken.testkit.ts";

const withTokens = <A, E>(
  layer: Layer.Layer<ThreadPageToken.ThreadPageToken, E>,
  use: (tokens: ThreadPageToken.ThreadPageToken["Service"]) => Effect.Effect<A, E>,
) => Effect.flatMap(ThreadPageToken.ThreadPageToken, use).pipe(Effect.provide(layer));

describe("ThreadPageToken", () => {
  it.effect("sends a typed token as saved and never reads a secret provider for it", () =>
    Effect.gen(function* () {
      const { vault, resolver } = fakeVault("tp_vault");
      const [current, renewed] = yield* withTokens(tokenLayer("tp_typed", resolver), (tokens) =>
        Effect.all([tokens.current, tokens.afterRejection("tp_typed")]),
      );
      assert.equal(current, "tp_typed");
      assert.isTrue(Option.isNone(renewed));
      assert.equal(vault.reads, 0);
    }),
  );

  it.effect(
    "reads a rotated token after a rejection, at most once a minute and less often while it stays the same",
    () =>
      Effect.gen(function* () {
        const { vault, resolver } = fakeVault("tp_old");
        yield* withTokens(tokenLayer(TOKEN_REFERENCE, resolver), (tokens) =>
          Effect.gen(function* () {
            assert.equal(yield* tokens.current, "tp_old");
            assert.equal(vault.reads, 1);

            // Rotated only in the vault: the first rejection finds the new token.
            vault.token = "tp_new";
            assert.deepEqual(yield* tokens.afterRejection("tp_old"), Option.some("tp_new"));
            assert.equal(yield* tokens.current, "tp_new");
            assert.equal(vault.reads, 2);

            // Revoked without a new one: the next read waits a minute, then two more.
            assert.isTrue(Option.isNone(yield* tokens.afterRejection("tp_new")));
            assert.equal(vault.reads, 2);
            yield* TestClock.adjust("1 minute");
            assert.isTrue(Option.isNone(yield* tokens.afterRejection("tp_new")));
            assert.equal(vault.reads, 3);
            yield* TestClock.adjust("1 minute");
            assert.isTrue(Option.isNone(yield* tokens.afterRejection("tp_new")));
            assert.equal(vault.reads, 3);
            yield* TestClock.adjust("1 minute");
            assert.isTrue(Option.isNone(yield* tokens.afterRejection("tp_new")));
            assert.equal(vault.reads, 4);

            // The wait stops growing at an hour.
            for (let read = 0; read < 10; read += 1) {
              yield* TestClock.adjust("1 hour");
              yield* tokens.afterRejection("tp_new");
            }
            assert.equal(vault.reads, 14);
            yield* TestClock.adjust("59 minutes");
            yield* tokens.afterRejection("tp_new");
            assert.equal(vault.reads, 14);
          }),
        );
      }),
  );

  it.effect("reads the token once for callers refused at the same time", () =>
    Effect.gen(function* () {
      const { vault, resolver } = fakeVault("tp_old");
      yield* withTokens(tokenLayer(TOKEN_REFERENCE, resolver), (tokens) =>
        Effect.gen(function* () {
          yield* tokens.current;
          vault.token = "tp_new";
          // Both callers are refused before the vault answers the first.
          const gate = yield* Deferred.make<void>();
          vault.gate = gate;
          const first = yield* tokens
            .afterRejection("tp_old")
            .pipe(Effect.forkChild({ startImmediately: true }));
          const second = yield* tokens
            .afterRejection("tp_old")
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(gate, undefined);
          vault.gate = undefined;
          assert.deepEqual(yield* Fiber.join(first), Option.some("tp_new"));
          assert.deepEqual(yield* Fiber.join(second), Option.some("tp_new"));
          assert.equal(vault.reads, 2);

          // Revoked with no new token: the first caller reads, the other waits for the minute.
          yield* TestClock.adjust("1 minute");
          const revoked = yield* Effect.all(
            [tokens.afterRejection("tp_new"), tokens.afterRejection("tp_new")],
            { concurrency: "unbounded" },
          );
          assert.deepEqual(revoked, [Option.none(), Option.none()]);
          assert.equal(vault.reads, 3);
        }),
      );
    }),
  );

  it.effect("leaves it to the resolver when to ask for an unreadable token again", () =>
    Effect.gen(function* () {
      const { vault, resolver } = fakeVault(undefined);
      yield* withTokens(tokenLayer(TOKEN_REFERENCE, resolver), (tokens) =>
        Effect.gen(function* () {
          const first = yield* Effect.exit(tokens.current);
          yield* TestClock.adjust("1 hour");
          const second = yield* Effect.exit(tokens.current);
          assert.deepEqual([first, second].map(Exit.isFailure), [true, true]);
          assert.equal(vault.reads, 1);
        }),
      );
    }),
  );

  it.effect("does not ask a person for the token again after a rejection", () =>
    Effect.gen(function* () {
      const { vault, resolver } = fakeVault("tp_old", { asksPerson: true });
      yield* withTokens(tokenLayer(TOKEN_REFERENCE, resolver), (tokens) =>
        Effect.gen(function* () {
          yield* tokens.current;
          vault.token = "tp_new";
          assert.isTrue(Option.isNone(yield* tokens.afterRejection("tp_old")));
          assert.equal(vault.reads, 1);
        }),
      );
    }),
  );
});
