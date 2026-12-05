import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { observeWorkspaceStarts, withWorkspaceProcessStart } from "./workspaceLease.ts";
import { letAdmissionsRun } from "./workspaceLease.testkit.ts";

const checkout = process.cwd();

it.effect("makes a use of the checkout wait for a committing operation", () =>
  Effect.gen(function* () {
    const committed = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const order: Array<string> = [];
    const park = yield* Effect.forkChild(
      Effect.scoped(
        Effect.gen(function* () {
          const commit = yield* observeWorkspaceStarts(checkout, { operation: "park" });
          assert.isNull(yield* commit);
          yield* Deferred.succeed(committed, undefined);
          yield* Deferred.await(finish);
          order.push("park");
        }),
      ),
    );
    yield* Deferred.await(committed);
    const use = yield* Effect.forkChild(
      withWorkspaceProcessStart(
        Effect.sync(() => order.push("use")),
        [checkout],
      ),
    );
    yield* letAdmissionsRun;
    assert.deepEqual(order, []);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(park);
    yield* Fiber.join(use);
    assert.deepEqual(order, ["park", "use"]);
  }),
);

it.effect(
  "holds removal while the checkout is parked, and holds removals when a park commits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // A removal registered first, so only the park's presence can hold it.
        const removeParked = yield* observeWorkspaceStarts(checkout);
        const removeElsewhere = yield* observeWorkspaceStarts(`${checkout}/src`);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* observeWorkspaceStarts(checkout, { operation: "park" }).pipe(Effect.asVoid);
            assert.strictEqual(yield* removeParked, "parking is using this checkout");
          }),
        );
        const removeOther = yield* observeWorkspaceStarts("/");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const commit = yield* observeWorkspaceStarts(`${checkout}/src`, { operation: "park" });
            assert.isNull(yield* commit);
          }),
        );
        assert.strictEqual(yield* removeElsewhere, "a thread was parked during inspection");
        assert.strictEqual(yield* removeOther, "a thread was parked during inspection");
      }),
    ),
);

it.effect("holds a park while a removal of its checkout is committing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const remove = yield* observeWorkspaceStarts(checkout);
      assert.isNull(yield* remove);
      const park = yield* observeWorkspaceStarts(checkout, { operation: "park" });
      assert.strictEqual(yield* park, "a checkout operation is already committing");
    }),
  ),
);
