import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepoSlotReservations from "./RepoSlotReservations.ts";

const REQUEST: RepoSlotReservations.SlotReservationRequest = {
  requesterThreadId: ThreadId.make("thread:blocker"),
  projectId: ProjectId.make("project:codeship"),
  repositoryKeys: ["github.com/gigazoro/codeship"],
  slots: 2,
  scopeKey: "AB#12524",
  checkoutPath: "/wt/codeship",
  createsWorktree: true,
  waitsForSeat: true,
};

/** Runs against the table as a newly started server reads it. */
const afterRestart = <A, E>(
  use: (reservations: RepoSlotReservations.RepoSlotReservations["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(RepoSlotReservations.RepoSlotReservations, use).pipe(
    Effect.provide(Layer.fresh(RepoSlotReservations.layer)),
  );

it.effect("keeps a place, its renewal and its offer across restarts until it is taken", () =>
  Effect.gen(function* () {
    yield* afterRestart(({ register }) => register(REQUEST, 1_000));
    const renewed = yield* afterRestart(({ register }) => register(REQUEST, 2_000));
    yield* afterRestart(({ offer }) => offer(renewed, 3_000, Effect.succeed(true)));

    assert.deepStrictEqual(yield* afterRestart(({ list }) => list), [
      { ...REQUEST, sinceMs: 1_000, renewedAtMs: 2_000, offeredAtMs: 3_000 },
    ]);

    yield* afterRestart(({ take }) => take(REQUEST.requesterThreadId, REQUEST.projectId));
    assert.deepStrictEqual(yield* afterRestart(({ list }) => list), []);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
