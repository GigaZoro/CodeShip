import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  isWorkspaceInUse,
  observeWorkspaceStarts,
  withWorkspaceProcessStart,
  withWorkspaceStreamStart,
} from "./workspaceLease.ts";
import { letAdmissionsRun } from "./workspaceLease.testkit.ts";

// Real folders wherever the tests run from: the guard resolves each path it is given.
const nested = import.meta.dirname;
const checkout = nested.replace(/[\\/]workspace$/, "");

it.effect("holds cleanup across terminal preparation until the first snapshot", () =>
  Effect.gen(function* () {
    const removal = Effect.scoped(Effect.flatten(observeWorkspaceStarts(checkout)));
    const attach = Stream.unwrap(
      Effect.gen(function* () {
        assert.strictEqual(yield* removal, "a workspace process is starting");
        return Stream.fromEffect(removal);
      }),
    );
    const output = yield* withWorkspaceStreamStart(attach, [nested]).pipe(
      Stream.tap(() => removal.pipe(Effect.tap((hold) => Effect.sync(() => assert.isNull(hold))))),
      Stream.runCollect,
    );
    assert.deepStrictEqual(output, ["a workspace process is starting"]);
  }),
);

it.effect("reports a checkout as in use until the use of a folder in it ends", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* withWorkspaceProcessStart(isWorkspaceInUse(checkout), [nested]));
    assert.isFalse(yield* withWorkspaceProcessStart(isWorkspaceInUse(nested), [checkout]));
    assert.isFalse(yield* isWorkspaceInUse(checkout));
  }),
);

it.effect("reports a checkout as in use while it is parked or any park commits", () =>
  Effect.gen(function* () {
    const sibling = `${checkout}/vcs`;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.asVoid(observeWorkspaceStarts(nested, { operation: "park" }));
        assert.isTrue(yield* isWorkspaceInUse(checkout));
        assert.isFalse(yield* isWorkspaceInUse(sibling));
      }),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        assert.isNull(yield* yield* observeWorkspaceStarts(sibling, { operation: "park" }));
        assert.isTrue(yield* isWorkspaceInUse(nested));
      }),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.asVoid(observeWorkspaceStarts(checkout));
        assert.isFalse(yield* isWorkspaceInUse(checkout), "a removal is no use");
      }),
    );
    assert.isFalse(yield* isWorkspaceInUse(nested));
  }),
);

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
        const removeElsewhere = yield* observeWorkspaceStarts(nested);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* observeWorkspaceStarts(checkout, { operation: "park" }).pipe(Effect.asVoid);
            assert.strictEqual(yield* removeParked, "parking is using this checkout");
          }),
        );
        const removeOther = yield* observeWorkspaceStarts("/");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const commit = yield* observeWorkspaceStarts(nested, { operation: "park" });
            assert.isNull(yield* commit);
          }),
        );
        assert.strictEqual(yield* removeElsewhere, "a thread was parked during inspection");
        assert.strictEqual(yield* removeOther, "a thread was parked during inspection");
      }),
    ),
);

it.effect("holds a park for a use that changes everything beneath its path", () =>
  Effect.gen(function* () {
    const during = (options?: { readonly subtree: boolean }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const park = yield* observeWorkspaceStarts(nested, { operation: "park" });
          yield* withWorkspaceProcessStart(Effect.void, [checkout], options);
          return yield* park;
        }),
      );
    // A process started above a checkout leaves it alone; a removal there takes it with it.
    assert.isNull(yield* during());
    assert.strictEqual(
      yield* during({ subtree: true }),
      "a workspace process started during inspection",
    );
  }),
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

it.effect("holds an operation that registers during a commit it cannot be ordered after", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const park = yield* observeWorkspaceStarts(nested, { operation: "park" });
      assert.isNull(yield* park);
      // Any removal: a park changes what other checkouts' removal rules read.
      const remove = yield* observeWorkspaceStarts("/");
      assert.strictEqual(yield* remove, "a checkout operation is already committing");
    }),
  ),
);

it.effect("holds a park whose checkout a removal finishes deleting before the park commits", () =>
  Effect.gen(function* () {
    const hold = yield* Effect.scoped(
      Effect.gen(function* () {
        const removal = yield* Scope.make();
        const remove = yield* observeWorkspaceStarts(checkout).pipe(Scope.provide(removal));
        assert.isNull(yield* remove);
        const park = yield* observeWorkspaceStarts(checkout, { operation: "park" });
        yield* Scope.close(removal, Exit.void);
        return yield* park;
      }),
    );
    assert.strictEqual(hold, "a checkout operation is already committing");
  }),
);
