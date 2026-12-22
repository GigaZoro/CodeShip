import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoSlotReservations from "../peer/RepoSlotReservations.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RepoSlotReservationWaker from "./RepoSlotReservationWaker.ts";

const PROJECT = ProjectId.make("project:waker");
const REQUESTER = ThreadId.make("thread:waker-requester");
const REQUEST: RepoSlotReservations.SlotReservationRequest = {
  requesterThreadId: REQUESTER,
  projectId: PROJECT,
  repositoryKeys: ["github.com/gigazoro/codeship"],
  slots: 1,
  scopeKey: "AB#12524",
  createsWorktree: true,
  waitsForSeat: false,
};

const makeHarness = (input: {
  readonly allowed: boolean;
  readonly gateFailure?: "machine_full";
  readonly requester?: "live" | "archived" | "deleted";
}) => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const checked: Array<RepoConcurrencyAdmission.RepoConcurrencyCheckInput> = [];
  const layer = Layer.mergeAll(
    RepoConcurrencyAdmission.layerTest((check) => {
      checked.push(check);
      return Effect.succeed({
        allowed: input.allowed,
        activeCount: 4,
        requestedCount: 1,
        limit: 4,
        repoKey: REQUEST.repositoryKeys[0]!,
        breakdown: [],
        ...(input.gateFailure && { gateFailure: input.gateFailure }),
      });
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: () =>
        Effect.succeed(
          input.requester === "deleted"
            ? null
            : ({
                archivedAt:
                  input.requester === "archived"
                    ? DateTime.makeUnsafe("2026-12-17T00:00:00Z")
                    : null,
              } as OrchestrationV2ThreadShell),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: dispatched.length, storedEvents: [] };
        }),
    }),
  ).pipe(Layer.provideMerge(RepoSlotReservations.layerMemory));
  return { dispatched, checked, layer };
};

const sweepOnce = Effect.gen(function* () {
  const waker = yield* RepoSlotReservationWaker.make;
  yield* waker.sweep();
});

describe("RepoSlotReservationWaker", () => {
  it.effect("wakes the waiting chat once when its repository has a free slot", () => {
    const harness = makeHarness({ allowed: true });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);

      yield* sweepOnce;
      yield* sweepOnce;

      assert.strictEqual(harness.dispatched.length, 1);
      const [wake] = harness.dispatched;
      assert.strictEqual(wake?.type === "message.dispatch" && wake.threadId, REQUESTER);
      assert.match(wake?.type === "message.dispatch" ? wake.text : "", /capPriority: "blocker"/);
      assert.deepInclude(harness.checked[0], {
        projectId: PROJECT,
        requesterThreadId: REQUESTER,
        priority: "blocker",
        createsWorktree: true,
      });
      assert.strictEqual((yield* reservations.list)[0]?.offeredAtMs, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not offer a place taken while checking capacity", () => {
    const harness = makeHarness({ allowed: true });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      yield* reservations.register(REQUEST, 0);

      yield* sweepOnce.pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerTest((check) =>
            reservations.take(REQUESTER, PROJECT).pipe(Effect.andThen(admission.check(check))),
          ),
        ),
      );

      assert.deepEqual(harness.dispatched, []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not drop a new registration while expiring the previous one", () => {
    const harness = makeHarness({ allowed: false });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* reservations.register(REQUEST, 0);
      yield* TestClock.adjust(RepoSlotReservations.RESERVATION_LAPSE);
      const nowMs = Duration.toMillis(RepoSlotReservations.RESERVATION_LAPSE);

      yield* sweepOnce.pipe(
        Effect.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (id) =>
              reservations
                .register(REQUEST, nowMs)
                .pipe(Effect.andThen(projections.getThreadShell(id))),
          }),
        ),
      );

      assert.strictEqual((yield* reservations.list)[0]?.sinceMs, nowMs);
      assert.deepEqual(harness.dispatched, []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("leaves the chat asleep while its repository stays full", () => {
    const harness = makeHarness({ allowed: false });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);

      yield* sweepOnce;

      assert.deepEqual(harness.dispatched, []);
      assert.strictEqual((yield* reservations.list).length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("holds a machine seat for a waiting launch only while the machine is full", () => {
    const harness = makeHarness({ allowed: false, gateFailure: "machine_full" });
    const freed = makeHarness({ allowed: false });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);

      yield* sweepOnce;
      const whileFull = (yield* reservations.list)[0]?.waitsForSeat;
      yield* sweepOnce.pipe(
        Effect.provide(freed.layer),
        Effect.provideService(RepoSlotReservations.RepoSlotReservations, reservations),
      );

      assert.isTrue(whileFull);
      assert.isFalse((yield* reservations.list)[0]?.waitsForSeat);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("gives the slot to the next in line once an offer goes untaken", () => {
    const harness = makeHarness({ allowed: true });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);
      yield* sweepOnce;

      yield* TestClock.adjust(RepoSlotReservations.OFFER_HOLD);
      yield* sweepOnce;

      assert.deepEqual(yield* reservations.list, []);
      assert.strictEqual(harness.dispatched.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("tells the chat when its wait lapses without a free slot", () => {
    const harness = makeHarness({ allowed: false });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);

      yield* TestClock.adjust(
        Duration.sum(RepoSlotReservations.RESERVATION_LAPSE, Duration.millis(1)),
      );
      yield* sweepOnce;

      assert.deepEqual(yield* reservations.list, []);
      const [wake] = harness.dispatched;
      assert.match(wake?.type === "message.dispatch" ? wake.text : "", /lapsed after 24 hours/);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["archived", "deleted"] as const)(
    "drops the reservation of a %s chat without waking it",
    (requester) => {
      const harness = makeHarness({ allowed: true, requester });
      return Effect.gen(function* () {
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;
        yield* reservations.register(REQUEST, 0);

        yield* sweepOnce;

        assert.deepEqual(yield* reservations.list, []);
        assert.deepEqual(harness.dispatched, []);
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
