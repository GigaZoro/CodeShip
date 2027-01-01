import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2CompletionDeliveryHold,
  OrchestrationV2Notification,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread-provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread-continuation");
const driver = ProviderDriverKind.make("continuation-test");
const parentRunId = RunId.make("run-provider-continuation-parent");
const delegatedMessageId = MessageId.make("message-provider-continuation-delegated");
const projection = {
  thread: { archivedAt: null, deletedAt: null },
  messages: [],
  runs: [],
} as unknown as OrchestrationV2ThreadProjection;

const request = (
  dispatchIfCurrent?: ProviderContinuationRequests.ProviderContinuationRequest["dispatchIfCurrent"],
  detail: string | null = null,
): ProviderContinuationRequests.ProviderContinuationRequest => ({
  threadId,
  providerThreadId,
  driver,
  detail,
  ...(dispatchIfCurrent === undefined ? {} : { dispatchIfCurrent }),
});

const delegatedProjection = (disposition: "open" | "stopped" | "disposed" = "open") =>
  ({
    ...projection,
    runs: [
      {
        id: parentRunId,
        delegatedCompletion: {
          disposition,
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: delegatedMessageId,
            taskIds: ["node-provider-continuation-first", "node-provider-continuation-second"],
          },
        },
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;

const makeGuard = Effect.fnUntraced(function* (completed?: Deferred.Deferred<void>) {
  const generation = yield* Ref.make(0);
  const permit = yield* Semaphore.make(1);
  const capture = Effect.gen(function* () {
    const captured = yield* Ref.updateAndGet(generation, (value) => value + 1);
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      permit
        .withPermit(
          Effect.gen(function* () {
            if ((yield* Ref.get(generation)) !== captured) return Option.none();
            return Option.some(yield* effect);
          }),
        )
        .pipe(
          completed === undefined
            ? (effect) => effect
            : Effect.ensuring(Deferred.succeed(completed, undefined)),
        );
  });
  return {
    capture,
    invalidate: permit.withPermit(Ref.update(generation, (value) => value + 1)),
  };
});

const layerSessions = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
  awaitEventsStored: () => Effect.succeed(true),
});

function layerTest(input: {
  readonly dispatched: Queue.Queue<unknown>;
  readonly getThreadRecords: () => Effect.Effect<OrchestrationV2ThreadProjection>;
  readonly beforeDispatch?: (threadId: ThreadId) => Effect.Effect<void>;
}) {
  const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: input.getThreadRecords,
    dispatch: (command) =>
      (
        ("threadId" in command ? input.beforeDispatch?.(command.threadId) : undefined) ??
        Effect.void
      ).pipe(Effect.andThen(Queue.offer(input.dispatched, command)), Effect.as({} as never)),
  });
  const layerWorker = ProviderContinuationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        ProviderContinuationRequests.layer,
        layerThreads,
        layerSessions,
      ),
    ),
  );
  return Layer.merge(ProviderContinuationRequests.layer, layerWorker);
}

const layerSlowStore = (
  dispatched: Queue.Queue<unknown>,
  awaitEventsStored: ProviderSessionManager.ProviderSessionManagerV2Shape["awaitEventsStored"],
) => {
  const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: () => Effect.succeed(projection),
    dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
  });
  const layerWorker = ProviderContinuationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        ProviderContinuationRequests.layer,
        layerThreads,
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ awaitEventsStored }),
      ),
    ),
  );
  return Layer.merge(ProviderContinuationRequests.layer, layerWorker);
};
const emittingSessionId = ProviderSessionId.make("provider-session-continuation-emitting");

describe("ProviderContinuationService", () => {
  it.effect("dispatches a wake only after the events emitted before it are stored", () =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const asked = yield* Deferred.make<{
        readonly providerSessionId: ProviderSessionId;
        readonly emitterId: string;
        readonly emittedEvents: number;
      }>();
      const stored = yield* Deferred.make<boolean>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          ...request(),
          emittedEvents: { providerSessionId: emittingSessionId, emitterId: "emitter:1", count: 7 },
        });
        assert.deepEqual(yield* Deferred.await(asked), {
          providerSessionId: emittingSessionId,
          emitterId: "emitter:1",
          emittedEvents: 7,
        });
        yield* Effect.yieldNow;
        assert.equal(yield* Queue.size(dispatched), 0, "the wake waits for slow event storage");

        yield* Deferred.succeed(stored, true);
        const command = (yield* Queue.take(dispatched)) as { readonly type: string };
        assert.equal(command.type, "message.dispatch");
      }).pipe(
        Effect.provide(
          layerSlowStore(dispatched, (input) =>
            Deferred.succeed(asked, input).pipe(Effect.andThen(Deferred.await(stored))),
          ),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect("dispatches a wake anyway once storing its earlier events times out", () =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const asked = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          ...request(),
          emittedEvents: { providerSessionId: emittingSessionId, emitterId: "emitter:1", count: 3 },
        });
        yield* Deferred.await(asked);
        yield* Effect.yieldNow;
        assert.equal(yield* Queue.size(dispatched), 0);

        yield* TestClock.adjust(ProviderContinuationService.EMITTED_EVENTS_STORE_TIMEOUT);
        const command = (yield* Queue.take(dispatched)) as { readonly type: string };
        assert.equal(command.type, "message.dispatch");
      }).pipe(
        Effect.provide(
          layerSlowStore(dispatched, () =>
            Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect("recovers an unaccepted persisted steer using the same delivery identity", () =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const original = delegatedProjection();
      const interruptedRunId = RunId.make("interrupted-mailbox-run");
      const recovered = {
        ...original,
        runs: [
          ...original.runs,
          {
            id: interruptedRunId,
            status: "interrupted",
            userMessageId: MessageId.make("original-user-input"),
          },
        ],
        messages: [
          {
            id: delegatedMessageId,
            runId: interruptedRunId,
            delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
        });
        const command = (yield* Queue.take(dispatched)) as {
          messageId: MessageId;
          delegatedCompletion: { generation: number; taskIds: readonly string[] };
        };
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(command.delegatedCompletion.generation, 1);
        assert.equal(command.delegatedCompletion.taskIds.length, 2);
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(recovered) }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect("delivers a message_text wake as a real prompt, not a buffered wake", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "Delegated task completed.",
          demandSourceRunId: parentRunId,
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
          delivery: "message_text",
        });
        const command = (yield* Queue.take(dispatched)) as {
          readonly creationSource: string;
          readonly text: string;
          readonly notification: OrchestrationV2Notification;
          readonly demandSourceRunId?: RunId;
        };
        assert.equal(command.demandSourceRunId, parentRunId);
        assert.notEqual(command.creationSource, "provider");
        assert.equal(command.creationSource, "server");
        assert.equal(command.text, "Delegated task completed.");
        assert.deepEqual(command.notification, {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor updated",
        });
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("dispatches a current delegated completion as one server-owned queued message", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        const command = (yield* Queue.take(dispatched)) as {
          readonly createdBy: string;
          readonly creationSource: string;
          readonly delegatedCompletion: {
            readonly generation: number;
            readonly parentRunId: RunId;
            readonly taskIds: ReadonlyArray<string>;
          };
          readonly dispatchMode: { readonly type: string };
          readonly messageId: MessageId;
          readonly text: string;
        };
        assert.equal(command.createdBy, "agent");
        assert.equal(command.creationSource, "server");
        assert.deepEqual(command.dispatchMode, { type: "queue_after_active" });
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(command.delegatedCompletion.parentRunId, parentRunId);
        assert.equal(command.delegatedCompletion.generation, 1);
        assert.deepEqual(command.delegatedCompletion.taskIds, [
          "node-provider-continuation-first",
          "node-provider-continuation-second",
        ]);
        assert.include(command.text, "task_status");
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => Effect.succeed(delegatedProjection()),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  const deliveries = {
    "a delegated completion": {
      delivery: "message_text",
      delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
    },
    "a result the provider delivers as text": { delivery: "message_text" },
    "output the provider already streams": { delivery: "adapter_buffered" },
  } as const;
  it.effect.each([
    { result: "a delegated completion", countsSeats: true, waits: true },
    { result: "a delegated completion", countsSeats: false, waits: undefined },
    { result: "a result the provider delivers as text", countsSeats: true, waits: true },
    { result: "a result the provider delivers as text", countsSeats: false, waits: undefined },
    // The provider's turn already runs, so there is no start to hold.
    { result: "output the provider already streams", countsSeats: true, waits: undefined },
  ] as const)(
    "$result waits for a seat: $waits (the server counts seats: $countsSeats)",
    ({ result, countsSeats, waits }) =>
      Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            ...deliveries[result],
          });
          const command = (yield* Queue.take(dispatched)) as { readonly deliversResult?: true };
          assert.equal(command.deliversResult, waits);
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () => Effect.succeed(delegatedProjection()),
            }).pipe(
              Layer.provide(countsSeats ? RepoConcurrencyAdmission.layerTest() : Layer.empty),
            ),
          ),
          Effect.scoped,
        );
      }),
  );

  const delegatedWake: ProviderContinuationRequests.ProviderContinuationRequest = {
    threadId,
    providerThreadId,
    driver,
    detail: null,
    delivery: "message_text",
    delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
  };
  const offerWake = Effect.flatMap(
    ProviderContinuationRequests.ProviderContinuationRequests,
    (requests) => requests.offer(delegatedWake),
  );
  const recheckWake = Effect.flatMap(
    ProviderContinuationRequests.ProviderContinuationRequests,
    (requests) => requests.offer({ ...delegatedWake, recheck: true }),
  );
  type HoldCommand = OrchestrationV2CompletionDeliveryHold & { readonly type: string };

  /** A chat whose wake is refused while `refusal` is set, on a store that outlives the service. */
  const makeRefusingChat = Effect.fnUntraced(function* (
    firstRefusal: Effect.Effect<never, Orchestrator.OrchestratorAutoRouteUnavailableError>,
  ) {
    const refusal = yield* Ref.make<typeof firstRefusal | null>(firstRefusal);
    const attempts = yield* Ref.make<ReadonlyArray<number>>([]);
    const delivered = yield* Ref.make(0);
    const holds = yield* Ref.make<ReadonlyArray<HoldCommand>>([]);
    const errors: Array<unknown> = [];
    const failedReads = yield* Ref.make(0);
    const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.gen(function* () {
          if (yield* Ref.modify(failedReads, (left) => [left > 0, Math.max(0, left - 1)]))
            return yield* Effect.die("SQLITE_BUSY");
          const open = delegatedProjection((yield* Ref.get(delivered)) > 0 ? "disposed" : "open");
          const [run] = open.runs;
          const sent = yield* Ref.get(holds);
          if (sent.length === 0) return open;
          const cohort = run!.delegatedCompletion!;
          // The server keeps the first start and the last reason.
          const held = { since: sent[0]!.since, reason: sent.at(-1)!.reason };
          const delivery = { ...cohort.delivery!, held };
          return { ...open, runs: [{ ...run!, delegatedCompletion: { ...cohort, delivery } }] };
        }),
      dispatch: (command) =>
        Effect.gen(function* () {
          if ((command as { type: string }).type === "delegated_task.completion-delivery.hold") {
            yield* Ref.update(holds, (all) => [...all, command as unknown as HoldCommand]);
            return {} as never;
          }
          const at = yield* Clock.currentTimeMillis;
          yield* Ref.update(attempts, (all) => [...all, at]);
          const refused = yield* Ref.get(refusal);
          if (refused !== null) return yield* refused;
          yield* Ref.update(delivered, (count) => count + 1);
          return {} as never;
        }),
    });
    /** Runs `use` on a freshly started service, as after a server restart. */
    const onNewServer = (use: Effect.Effect<void>) => {
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            ProviderContinuationRequests.layer,
            layerThreads,
            layerSessions,
          ),
        ),
        Layer.provideMerge(
          Logger.layer(
            [
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Error") errors.push(message);
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
      const layerServer = Layer.merge(ProviderContinuationRequests.layer, layerWorker);
      return use.pipe(Effect.provide(layerServer, { local: true }), Effect.scoped);
    };
    return { refusal, attempts, delivered, holds, errors, failedReads, onNewServer };
  });

  const wait = (count: number, step: "1 second" | "10 seconds") =>
    Effect.forEach(
      Array.from({ length: count }),
      () => TestClock.adjust(step).pipe(Effect.andThen(Effect.yieldNow)),
      { discard: true },
    );
  const longestGaps = (attempts: ReadonlyArray<number>, last: number) =>
    attempts
      .slice(1)
      .map((at, index) => at - attempts[index]!)
      .slice(-last);
  const autoRefusal = (detail: string) =>
    Effect.fail(
      new Orchestrator.OrchestratorAutoRouteUnavailableError({
        commandId: CommandId.make("command-provider-continuation-refused"),
        detail,
      }),
    );
  const NO_ACCOUNT = "Auto found no account for this model.";
  const FOUR_MINUTES = 4 * 60_000;

  it.effect.each([0, 1, 3])(
    "backs a refused completion off to minutes, across a restart with %i failed reads, until it is taken",
    (failedReads) =>
      Effect.gen(function* () {
        const chat = yield* makeRefusingChat(autoRefusal(NO_ACCOUNT));
        const refusedSince = yield* Clock.currentTimeMillis;

        yield* chat.onNewServer(
          Effect.gen(function* () {
            yield* offerWake;
            yield* wait(25, "1 second");
            assert.isAbove((yield* Ref.get(chat.attempts)).length, 5, "a short race stays quick");
            assert.isEmpty(yield* Ref.get(chat.holds));
            yield* wait(35, "1 second");
            const [hold] = yield* Ref.get(chat.holds);
            assert.equal(hold?.reason, NO_ACCOUNT, "a minute of refusals shows on the chat");
            assert.approximately(Date.parse(hold!.since), refusedSince, 1_000);
            yield* wait(6 * 60 * 6, "10 seconds");
          }),
        );
        const beforeRestart = yield* Ref.get(chat.attempts);
        assert.isBelow(beforeRestart.length, 110);
        assert.isTrue(longestGaps(beforeRestart, 60).every((gap) => gap >= FOUR_MINUTES));

        yield* Ref.set(chat.failedReads, failedReads);
        yield* chat.onNewServer(
          Effect.gen(function* () {
            yield* offerWake;
            yield* wait(60, "1 second");
            assert.lengthOf(
              (yield* Ref.get(chat.attempts)).slice(beforeRestart.length),
              1,
              "a restart tries once and then keeps the long wait",
            );
            yield* wait(6 * 60, "10 seconds");
            const afterRestart = (yield* Ref.get(chat.attempts)).slice(beforeRestart.length);
            assert.isAtLeast(afterRestart.length, 11);
            assert.isTrue(longestGaps(afterRestart, 60).every((gap) => gap >= FOUR_MINUTES));
            assert.lengthOf(yield* Ref.get(chat.holds), 1, "one reason is recorded once");
            assert.lengthOf(chat.errors, 1);

            yield* Ref.set(chat.refusal, null);
            yield* wait(6 * 5, "10 seconds");
            assert.equal(yield* Ref.get(chat.delivered), 1);
            const taken = (yield* Ref.get(chat.attempts)).length;
            yield* wait(6 * 60, "10 seconds");
            assert.lengthOf(yield* Ref.get(chat.attempts), taken);
          }),
        );
      }),
  );

  // regression: AB#24007 repeating a stored hold counted as having read when it began
  it.effect("keeps the long wait when a restart repeats a hold before it can read it", () =>
    Effect.gen(function* () {
      const chat = yield* makeRefusingChat(Effect.die("SQLITE_BUSY"));
      yield* chat.onNewServer(
        offerWake.pipe(
          Effect.andThen(wait(60, "1 second")),
          Effect.andThen(wait(360, "10 seconds")),
        ),
      );
      const beforeRestart = (yield* Ref.get(chat.attempts)).length;
      assert.lengthOf(yield* Ref.get(chat.holds), 1);

      yield* Ref.set(chat.failedReads, 12);
      yield* chat.onNewServer(
        offerWake.pipe(
          Effect.andThen(wait(120, "1 second")),
          Effect.andThen(wait(360, "10 seconds")),
        ),
      );
      const sent = yield* Ref.get(chat.holds);
      assert.lengthOf(sent, 2, "the reads did not fail until the hold was repeated");
      assert.isAbove(Date.parse(sent[1]!.since), Date.parse(sent[0]!.since) + 60 * 60_000);
      const afterRestart = (yield* Ref.get(chat.attempts)).slice(beforeRestart);
      assert.isAtLeast(afterRestart.length, 11);
      const gaps = longestGaps(afterRestart, 60);
      assert.isTrue(
        gaps.every((gap) => gap >= FOUR_MINUTES),
        `the stored start was ignored: ${gaps.join(", ")}`,
      );
    }),
  );

  it.effect("retries a re-offered completion at once without a second retry loop", () =>
    Effect.gen(function* () {
      const chat = yield* makeRefusingChat(autoRefusal(NO_ACCOUNT));
      yield* chat.onNewServer(
        Effect.gen(function* () {
          yield* offerWake;
          yield* wait(6 * 60, "10 seconds");
          for (let offer = 0; offer < 5; offer += 1) {
            const before = (yield* Ref.get(chat.attempts)).length;
            yield* offerWake;
            yield* wait(1, "1 second");
            assert.lengthOf(yield* Ref.get(chat.attempts), before + 1);
          }
          const before = (yield* Ref.get(chat.attempts)).length;
          yield* wait(6 * 60, "10 seconds");
          assert.isAtMost((yield* Ref.get(chat.attempts)).length - before, 15);
        }),
      );
    }),
  );

  // regression: AB#24007 a wake that lost its retry waited for a restart
  it.effect("rechecks a completion nobody retries, and leaves a running back-off alone", () =>
    Effect.gen(function* () {
      const chat = yield* makeRefusingChat(autoRefusal(NO_ACCOUNT));
      yield* chat.onNewServer(
        Effect.gen(function* () {
          yield* offerWake;
          yield* wait(6 * 60, "10 seconds");
          const beforeRechecks = (yield* Ref.get(chat.attempts)).length;
          yield* Ref.set(chat.failedReads, 1);
          for (let recheck = 0; recheck < 5; recheck += 1) {
            yield* recheckWake;
            yield* wait(1, "1 second");
          }
          assert.isAtMost((yield* Ref.get(chat.attempts)).length, beforeRechecks + 1);
          yield* Ref.set(chat.failedReads, 0);
          yield* wait(6 * 60, "10 seconds");
          const attempts = yield* Ref.get(chat.attempts);
          const gaps = longestGaps(attempts, 10);
          assert.isTrue(gaps.every((gap) => gap >= FOUR_MINUTES && gap <= 5 * 60_000 + 10_000));
          assert.deepEqual(
            (yield* Ref.get(chat.holds)).map(({ reason }) => reason),
            [NO_ACCOUNT],
            "a failed recheck replaced the reason the chat shows",
          );
        }),
      );
      yield* Ref.set(chat.refusal, null);
      yield* chat.onNewServer(
        Effect.gen(function* () {
          yield* recheckWake;
          yield* wait(1, "1 second");
          assert.equal(yield* Ref.get(chat.delivered), 1);
        }),
      );
    }),
  );

  it.effect("records a new refusal reason, and never an internal error's text", () =>
    Effect.gen(function* () {
      const chat = yield* makeRefusingChat(autoRefusal(NO_ACCOUNT));
      yield* chat.onNewServer(
        Effect.gen(function* () {
          yield* offerWake;
          yield* wait(60, "1 second");
          yield* Ref.set(chat.refusal, Effect.die("SQLITE_FULL: /home/person/state.sqlite"));
          yield* wait(6 * 10, "10 seconds");
          assert.deepEqual(
            (yield* Ref.get(chat.holds)).map(({ reason }) => reason),
            [NO_ACCOUNT, null],
          );
          assert.lengthOf(chat.errors, 2);
          assert.include(
            String((chat.errors[1] as [string, { cause: unknown }])[1].cause),
            "SQLITE",
          );
        }),
      );
    }),
  );

  it.effect(
    "a project-disabled instance refuses a delegated-completion wake exactly once, disposes it, and never retries",
    () => {
      return Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const cleared = yield* Ref.make(false);
        const disposed = yield* Queue.unbounded<unknown>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(delegatedProjection()),
          dispatch: (command) => {
            if ((command as { type: string }).type === "message.dispatch") {
              return Ref.update(attempts, (count) => count + 1).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                      projectId: ProjectId.make("project-provider-continuation-disabled"),
                      instanceId: ProviderInstanceId.make(
                        "instance-provider-continuation-disabled",
                      ),
                    }) as never,
                  ),
                ),
              );
            }
            return Queue.offer(disposed, command).pipe(Effect.as({} as never));
          },
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              ProviderContinuationRequests.layer,
              layerThreads,
              layerSessions,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            clearIfCurrent: () => Ref.set(cleared, true),
            delegatedCompletion: {
              parentRunId,
              generation: 1,
              messageId: delegatedMessageId,
            },
          });
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);
          assert.isTrue(yield* Ref.get(cleared));

          const dispositions = (yield* Queue.takeAll(disposed)) as ReadonlyArray<{
            type: string;
            taskId: string;
          }>;
          assert.deepEqual(
            dispositions.map((command) => command.taskId),
            ["node-provider-continuation-first", "node-provider-continuation-second"],
          );
          for (const command of dispositions) {
            assert.equal(command.type, "delegated_task.completion-delivery.dispose");
          }

          yield* TestClock.adjust("1 hour");
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);
          assert.equal(yield* Queue.size(disposed), 0);
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "clears the adapter's sticky continuation flag when a non-delegated wake is refused",
    () => {
      return Effect.gen(function* () {
        const requested = yield* Ref.make(true);
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: () =>
            Effect.fail(
              new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                projectId: ProjectId.make("project-provider-continuation-disabled"),
                instanceId: ProviderInstanceId.make("instance-provider-continuation-disabled"),
              }) as never,
            ),
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              ProviderContinuationRequests.layer,
              layerThreads,
              layerSessions,
            ),
          ),
        );

        // ACP clears its sticky continuation flag on raw dispatch failure; pre-recovery would prevent that cleanup.
        const dispatchIfCurrent = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(effect);
            if (Exit.isFailure(exit)) {
              yield* Ref.set(requested, false);
              return yield* Effect.failCause(exit.cause);
            }
            return Option.some(exit.value);
          });

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer(request(dispatchIfCurrent));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.isFalse(
            yield* Ref.get(requested),
            "a disabled instance must still clear the adapter's sticky offer flag",
          );
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  const wakeSessionId = ProviderSessionId.make("session-provider-continuation-wake");
  it.effect.each([
    ["the session that started it", wakeSessionId],
    ["nothing when the adapter names no session", undefined],
  ] as const)("refusing a buffered wake on a disabled instance detaches %s", ([, startedBy]) =>
    Effect.gen(function* () {
      const commands = yield* Queue.unbounded<{
        readonly type: string;
        readonly messageId?: MessageId;
        readonly providerThreadId?: ProviderThreadId;
        readonly providerSessionId?: ProviderSessionId;
      }>();
      const sentinelMessageId = MessageId.make("message-provider-continuation-sentinel");
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () => Effect.succeed(projection),
        dispatch: (command) =>
          command.type === "message.dispatch" && command.messageId !== sentinelMessageId
            ? Effect.fail(
                new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                  projectId: ProjectId.make("project-provider-continuation-disabled"),
                  instanceId: ProviderInstanceId.make("instance-provider-continuation-disabled"),
                }) as never,
              )
            : Queue.offer(commands, command).pipe(Effect.as({} as never)),
      });
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            ProviderContinuationRequests.layer,
            layerThreads,
            layerSessions,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          ...request(),
          ...(startedBy === undefined ? {} : { providerSessionId: startedBy }),
        });
        // Requests are handled in order, so the sentinel arrives after the refusal settles.
        yield* requests.offer({ ...request(), messageId: sentinelMessageId });
        const first = yield* Queue.take(commands);
        assert.deepEqual(
          first.type === "message.dispatch"
            ? [first.type, first.messageId]
            : [first.type, first.providerThreadId, first.providerSessionId],
          startedBy === undefined
            ? ["message.dispatch", sentinelMessageId]
            : ["provider-session.detach-idle", providerThreadId, wakeSessionId],
        );
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
        Effect.scoped,
      );
    }),
  );

  it.effect(
    "clears a sticky continuation offer for an adapter whose dispatchIfCurrent does not self-clear on failure",
    () => {
      return Effect.gen(function* () {
        const wakeHeld = yield* Ref.make(true);
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: () =>
            Effect.fail(
              new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                projectId: ProjectId.make("project-provider-continuation-disabled"),
                instanceId: ProviderInstanceId.make("instance-provider-continuation-disabled"),
              }) as never,
            ),
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              ProviderContinuationRequests.layer,
              layerThreads,
              layerSessions,
            ),
          ),
        );

        // Muse forwards dispatch failures unchanged; clearIfCurrent must release its sticky wake flag.
        const dispatchIfCurrent = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.asSome(effect);

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            ...request(dispatchIfCurrent),
            clearIfCurrent: () => Ref.set(wakeHeld, false),
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.isFalse(
            yield* Ref.get(wakeHeld),
            "a disabled instance must clear the offer via the explicit callback " +
              "when the adapter itself does not clear on dispatch failure",
          );
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "clears a sticky continuation offer when a non-delegated wake dispatch fails generically",
    () => {
      return Effect.gen(function* () {
        const cleared = yield* Deferred.make<void>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: (command) =>
            Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: CommandId.make(String(command.commandId)),
                commandType: command.type,
                cause: new Error("SQLITE_FULL: database or disk is full"),
              }),
            ),
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              ProviderContinuationRequests.layer,
              layerThreads,
              layerSessions,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            ...request(),
            clearIfCurrent: () => Deferred.succeed(cleared, undefined),
          });
          yield* Deferred.await(cleared);
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "drops stopped and disposed delegated completions instead of reviving them after recovery",
    () => {
      return Effect.gen(function* () {
        for (const disposition of ["stopped", "disposed"] as const) {
          const dispatched = yield* Queue.unbounded<unknown>();
          yield* Effect.gen(function* () {
            const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
            yield* requests.offer({
              threadId,
              providerThreadId,
              driver,
              detail: null,
              delivery: "message_text",
              delegatedCompletion: {
                parentRunId,
                generation: 1,
                messageId: delegatedMessageId,
              },
            });
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
          }).pipe(
            Effect.provide(
              layerTest({
                dispatched,
                getThreadRecords: () => Effect.succeed(delegatedProjection(disposition)),
              }),
            ),
            Effect.scoped,
          );
        }
      });
    },
  );

  it.effect("does not redispatch a persisted delegated completion message during recovery", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () =>
              Effect.succeed({
                ...delegatedProjection(),
                messages: [{ id: delegatedMessageId }],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("declines a timer wake once the last two agent turns were no-ops", () => {
    const quiet = {
      thread: { archivedAt: null, deletedAt: null },
      messages: [
        { id: "m1", createdBy: "agent" },
        { id: "m2", createdBy: "agent" },
      ],
      runs: [
        { id: "r1", ordinal: 1, status: "completed", userMessageId: "m1" },
        { id: "r2", ordinal: 2, status: "completed", userMessageId: "m2" },
      ],
      turnItems: [
        { runId: "r1", type: "dynamic_tool", toolName: "mcp__t3-code__task_status" },
        { runId: "r2", type: "assistant_message" },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const busy = {
      ...quiet,
      turnItems: [{ runId: "r2", type: "command_execution" }],
    } as unknown as OrchestrationV2ThreadProjection;
    const wakeOf = (source: object) => ({
      ...request(),
      notification: { source, outcome: "updated", summary: "s" } as never,
    });
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer(wakeOf({ kind: "background_task" }));
        yield* requests.offer(wakeOf({ kind: "subagent" }));
        const command = (yield* Queue.take(dispatched)) as { readonly notification: object };
        assert.deepEqual((command.notification as { source: object }).source, {
          kind: "subagent",
        });
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)), "the timer wake was declined");
      }).pipe(
        Effect.provide(layerTest({ dispatched, getThreadRecords: () => Effect.succeed(quiet) })),
        Effect.scoped,
      );
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer(wakeOf({ kind: "background_task" }));
        yield* Queue.take(dispatched);
      }).pipe(
        Effect.provide(layerTest({ dispatched, getThreadRecords: () => Effect.succeed(busy) })),
        Effect.scoped,
      );
    });
  });

  it.effect("dispatches a current request exactly once", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer(request());
        yield* Queue.take(dispatched);
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("drops a request invalidated while projection is blocked", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const projectionEntered = yield* Deferred.make<void>();
      const releaseProjection = yield* Deferred.make<void>();
      const guardCompleted = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard(guardCompleted);
        const dispatchIfCurrent = yield* guard.capture;
        yield* requests.offer(request(dispatchIfCurrent));
        yield* Deferred.await(projectionEntered);
        yield* guard.invalidate;
        yield* Deferred.succeed(releaseProjection, undefined);
        yield* Deferred.await(guardCompleted);
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () =>
              Deferred.succeed(projectionEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseProjection)),
                Effect.as(projection),
              ),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("does not revive an old request when a later generation is current", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const firstProjectionEntered = yield* Deferred.make<void>();
      const releaseFirstProjection = yield* Deferred.make<void>();
      let projectionCalls = 0;
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard();
        const first = yield* guard.capture;
        yield* requests.offer(request(first, "A"));
        yield* Deferred.await(firstProjectionEntered);
        const second = yield* guard.capture;
        yield* requests.offer(request(second, "B"));
        yield* Deferred.succeed(releaseFirstProjection, undefined);
        const command = yield* Queue.take(dispatched);
        assert.equal((command as { readonly text?: unknown }).text, "B");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => {
              projectionCalls += 1;
              return projectionCalls === 1
                ? Deferred.succeed(firstProjectionEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirstProjection)),
                    Effect.as(projection),
                  )
                : Effect.succeed(projection);
            },
          }),
        ),
        Effect.scoped,
      );
    });
  });
  it.effect(
    "a wake held by another thread's parent lock does not delay other threads' wakes",
    () => {
      return Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        const blockedChildId = ThreadId.make("thread-provider-continuation-blocked-child");
        const dispatchedAt = new Map<ThreadId, number>();
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({ ...request(), threadId: blockedChildId });
          yield* requests.offer(request());
          yield* TestClock.adjust("10 minutes");
          yield* Queue.take(dispatched);
          yield* Queue.take(dispatched);
          assert.equal(dispatchedAt.get(blockedChildId), 10 * 60 * 1000);
          assert.equal(dispatchedAt.get(threadId), 0);
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () => Effect.succeed(projection),
              // Models the child's message intake waiting on its coordinator's dispatch lock.
              beforeDispatch: (dispatchThreadId) =>
                (dispatchThreadId === blockedChildId
                  ? Effect.sleep("10 minutes")
                  : Effect.void
                ).pipe(
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.map((now) => void dispatchedAt.set(dispatchThreadId, now)),
                ),
            }),
          ),
          Effect.scoped,
        );
      });
    },
  );
});
