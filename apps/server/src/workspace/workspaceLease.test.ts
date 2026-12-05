import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { isWorkspacePinned, withPinnedWorkspace, withWorkspaceLease } from "./workspaceLease.ts";

it.layer(NodeServices.layer)("withPinnedWorkspace", (it) => {
  it.effect("starts once a running removal ends, and unpins when the last holder leaves", () =>
    Effect.gen(function* () {
      const cwd = "/nonexistent-t3-pinned";
      const removing = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      const order: Array<string> = [];
      const removal = yield* Effect.forkChild(
        withWorkspaceLease(
          cwd,
          Deferred.succeed(removing, undefined).pipe(
            Effect.andThen(Deferred.await(removed)),
            Effect.andThen(Effect.sync(() => order.push("removal"))),
          ),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(removing);
      const pinned = yield* Effect.forkChild(
        withPinnedWorkspace(
          cwd,
          Effect.gen(function* () {
            order.push("pinned");
            yield* withPinnedWorkspace(cwd, Effect.void);
            // A pin is no lease, so a turn can start in the workspace meanwhile.
            yield* withWorkspaceLease(cwd, Effect.void);
            return yield* isWorkspacePinned(cwd);
          }),
        ),
        { startImmediately: true },
      );
      yield* Deferred.succeed(removed, undefined);
      yield* Fiber.join(removal);
      assert.isTrue(yield* Fiber.join(pinned));
      assert.deepEqual(order, ["removal", "pinned"]);
      assert.isFalse(yield* isWorkspacePinned(cwd));
    }),
  );
});
