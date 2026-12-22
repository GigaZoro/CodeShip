import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepoSlotReservations from "./RepoSlotReservations.ts";

const REQUEST: RepoSlotReservations.SlotReservationRequest = {
  requesterThreadId: ThreadId.make("thread:blocker"),
  projectId: ProjectId.make("project:codeship"),
  repositoryKeys: ["github.com/gigazoro/codeship"],
  slots: 2,
  seats: 2,
  delegatingThreadId: ThreadId.make("thread:blocker"),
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

    yield* afterRestart(({ take }) =>
      take(REQUEST.requesterThreadId, REQUEST.projectId, REQUEST.scopeKey),
    );
    assert.deepStrictEqual(yield* afterRestart(({ list }) => list), []);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps seat-only unit-joining reservations (slots: 0) across restarts", () =>
  Effect.gen(function* () {
    const seatOnly: RepoSlotReservations.SlotReservationRequest = {
      ...REQUEST,
      slots: 0,
      seats: 1,
    };
    yield* afterRestart(({ register }) => register(seatOnly, 1_000));

    assert.deepStrictEqual(yield* afterRestart(({ list }) => list), [
      { ...seatOnly, sinceMs: 1_000, renewedAtMs: 1_000 },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("resets sinceMs when registering after OFFER_HOLD or RESERVATION_LAPSE expires", () =>
  Effect.gen(function* () {
    const reservations = yield* RepoSlotReservations.RepoSlotReservations;

    const first = yield* reservations.register(REQUEST, 1_000);
    yield* reservations.offer(first, 2_000, Effect.succeed(true));
    const afterOfferExpired = 2_000 + Duration.toMillis(RepoSlotReservations.OFFER_HOLD);
    const reregisteredAfterOffer = yield* reservations.register(REQUEST, afterOfferExpired);
    assert.strictEqual(reregisteredAfterOffer.sinceMs, afterOfferExpired);
    assert.isUndefined(reregisteredAfterOffer.offeredAtMs);

    const afterLapse =
      afterOfferExpired + Duration.toMillis(RepoSlotReservations.RESERVATION_LAPSE);
    const reregisteredAfterLapse = yield* reservations.register(REQUEST, afterLapse);
    assert.strictEqual(reregisteredAfterLapse.sinceMs, afterLapse);
  }).pipe(Effect.provide(RepoSlotReservations.layerMemory)),
);

it.effect("renews a live place for a new offer without losing its turn, across restarts", () =>
  Effect.gen(function* () {
    const { requesterThreadId, projectId, scopeKey } = REQUEST;
    const held = yield* afterRestart(({ register }) => register(REQUEST, 1_000));
    yield* afterRestart(({ offer }) => offer(held, 2_000, Effect.succeed(true)));

    const renewed = yield* afterRestart(({ renew }) =>
      renew(requesterThreadId, projectId, scopeKey, 3_000),
    );

    assert.deepStrictEqual(renewed, { ...REQUEST, sinceMs: 1_000, renewedAtMs: 3_000 });
    assert.deepStrictEqual(yield* afterRestart(({ list }) => list), [renewed!]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("renews no place that is missing or has expired", () =>
  Effect.gen(function* () {
    const { requesterThreadId, projectId, scopeKey } = REQUEST;
    const reservations = yield* RepoSlotReservations.RepoSlotReservations;
    const held = yield* reservations.register(REQUEST, 1_000);
    yield* reservations.offer(held, 1_000, Effect.succeed(true));
    const before = yield* reservations.list;
    const expired = 1_000 + Duration.toMillis(RepoSlotReservations.OFFER_HOLD);

    assert.isUndefined(yield* reservations.renew(requesterThreadId, projectId, "AB#1", 2_000));
    assert.isUndefined(yield* reservations.renew(requesterThreadId, projectId, scopeKey, expired));
    assert.deepStrictEqual(yield* reservations.list, before);
  }).pipe(Effect.provide(RepoSlotReservations.layerMemory)),
);

it.effect("orders same-millisecond reservations deterministically", () =>
  Effect.gen(function* () {
    const reservations = yield* RepoSlotReservations.RepoSlotReservations;
    yield* reservations.register(
      { ...REQUEST, requesterThreadId: ThreadId.make("thread:z-second") },
      5_000,
    );
    yield* reservations.register(
      { ...REQUEST, requesterThreadId: ThreadId.make("thread:a-first") },
      5_000,
    );

    assert.deepStrictEqual(
      (yield* reservations.list).map((place) => place.requesterThreadId),
      [ThreadId.make("thread:a-first"), ThreadId.make("thread:z-second")],
    );
  }).pipe(Effect.provide(RepoSlotReservations.layerMemory)),
);

it.effect(
  "keeps a reservation when a tell-first drop fails, removes it when tell succeeds, and skips tell if renewed",
  () =>
    Effect.gen(function* () {
      const held = yield* afterRestart(({ register }) => register(REQUEST, 1_000));
      const droppedOnFail = yield* afterRestart(({ drop }) =>
        drop(held, { tell: Effect.succeed(false) }),
      );
      assert.isFalse(droppedOnFail);
      assert.strictEqual((yield* afterRestart(({ list }) => list)).length, 1);

      const renewed = yield* afterRestart(({ register }) => register(REQUEST, 2_000));
      let staleTellCalls = 0;
      const droppedStale = yield* afterRestart(({ drop }) =>
        drop(held, {
          tell: Effect.sync(() => {
            staleTellCalls += 1;
            return true;
          }),
        }),
      );
      assert.isFalse(droppedStale);
      assert.strictEqual(staleTellCalls, 0);
      assert.strictEqual((yield* afterRestart(({ list }) => list))[0]?.renewedAtMs, 2_000);

      const droppedOnSuccess = yield* afterRestart(({ drop }) =>
        drop(renewed, { tell: Effect.succeed(true) }),
      );
      assert.isTrue(droppedOnSuccess);
      assert.deepStrictEqual(yield* afterRestart(({ list }) => list), []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "keeps separate places per scopeKey in the same chat and project across restarts and takes only the matching launch",
  () =>
    Effect.gen(function* () {
      yield* afterRestart(({ register }) => register({ ...REQUEST, scopeKey: "AB#1" }, 1_000));
      yield* afterRestart(({ register }) => register({ ...REQUEST, scopeKey: "AB#2" }, 2_000));
      yield* afterRestart(({ register }) => register({ ...REQUEST, scopeKey: "AB#3" }, 3_000));

      assert.deepStrictEqual(
        (yield* afterRestart(({ list }) => list)).map((place) => place.scopeKey),
        ["AB#1", "AB#2", "AB#3"],
      );

      const taken = yield* afterRestart(({ take }) =>
        take(REQUEST.requesterThreadId, REQUEST.projectId, "AB#2"),
      );
      assert.strictEqual(taken?.scopeKey, "AB#2");
      assert.deepStrictEqual(
        (yield* afterRestart(({ list }) => list)).map((place) => place.scopeKey),
        ["AB#1", "AB#3"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
