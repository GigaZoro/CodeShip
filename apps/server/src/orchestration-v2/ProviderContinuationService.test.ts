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
  OrchestrationV2Notification,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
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

const layerSessions = Layer.merge(
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
    awaitEventsStored: () => Effect.succeed(true),
  }),
  FileSystem.layerNoop({}),
);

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
        FileSystem.layerNoop({}),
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

  it.effect("reports a completion as an error once it has been refused for a minute", () =>
    Effect.gen(function* () {
      const errors: Array<unknown> = [];
      const attempts = yield* Ref.make(0);
      const refusing = yield* Ref.make(true);
      const delivered = yield* Queue.unbounded<unknown>();
      const layerContinuations = layerTest({
        dispatched: delivered,
        getThreadRecords: () => Effect.succeed(delegatedProjection()),
        beforeDispatch: () =>
          Ref.update(attempts, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(refusing)),
            Effect.flatMap((refused) => (refused ? Effect.die("no verified route") : Effect.void)),
          ),
      }).pipe(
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
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const offer = requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
        });
        const wait = (seconds: number) =>
          Effect.forEach(
            Array.from({ length: seconds }),
            () => TestClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow)),
            { discard: true },
          );
        yield* offer;
        yield* wait(55);
        assert.isAbove(yield* Ref.get(attempts), 5);
        assert.isEmpty(errors);
        yield* wait(60);
        assert.lengthOf(errors, 1);
        const [report] = errors as [readonly [string, Record<string, unknown>]];
        assert.equal(report[0], "orchestration-v2.provider-continuation.completion-undelivered");
        assert.equal(report[1].threadId, threadId);
        assert.equal(report[1].parentRunId, parentRunId);
        assert.include(String(report[1].cause), "no verified route");

        // A delivery ends the count, so a later refusal starts a new minute.
        yield* Ref.set(refusing, false);
        yield* wait(6);
        assert.equal(yield* Queue.size(delivered), 1);
        yield* Ref.set(refusing, true);
        yield* offer;
        yield* wait(55);
        assert.lengthOf(errors, 1);
      }).pipe(Effect.provide(layerContinuations), Effect.scoped);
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

describe("a delegated wake of a settled thread", () => {
  const worktreePath = "/released/checkout";

  /** The commands one wake dispatched, up to an unrelated wake of the same thread queued after it. */
  const commandsFor = (input: {
    readonly exists: Effect.Effect<boolean, PlatformError.PlatformError>;
    readonly settled?: boolean;
    readonly records?: boolean;
    readonly providerDisabled?: boolean;
  }) =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<string>();
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.succeed({
            ...delegatedProjection(),
            thread: {
              id: threadId,
              archivedAt: null,
              deletedAt: null,
              settledOverride: input.settled === false ? null : "settled",
              worktreePath,
            },
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) => {
          const isDelegatedWake =
            command.type === "message.dispatch" && command.delegatedCompletion !== undefined;
          const name =
            command.type === "message.dispatch" && !isDelegatedWake ? "sentinel" : command.type;
          return Queue.offer(dispatched, name).pipe(
            Effect.andThen(
              isDelegatedWake && input.providerDisabled === true
                ? Effect.fail(
                    new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                      projectId: ProjectId.make("project-provider-continuation-disabled"),
                      instanceId: ProviderInstanceId.make(
                        "instance-provider-continuation-disabled",
                      ),
                    }) as never,
                  )
                : Effect.succeed({ storedEvents: input.records === false ? [] : [{}] } as never),
            ),
          );
        },
      });
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            ProviderContinuationRequests.layer,
            layerThreads,
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
            FileSystem.layerNoop({
              exists: (path) =>
                path === worktreePath ? input.exists : Effect.die(`unexpected path ${path}`),
            }),
          ),
        ),
      );
      return yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          ...request(),
          delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
        });
        yield* requests.offer(request());
        const commands: Array<string> = [];
        for (
          let command = yield* Queue.take(dispatched);
          command !== "sentinel";
          command = yield* Queue.take(dispatched)
        )
          commands.push(command);
        return commands;
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
        Effect.scoped,
      );
    });

  const FILE = "delegated_task.completion-delivery.file";
  const DISPOSE = "delegated_task.completion-delivery.dispose";
  const gone = Effect.succeed(false);
  const unreadable = Effect.fail(
    PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "exists",
      pathOrDescriptor: worktreePath,
    }),
  );

  it.effect.each([
    {
      name: "files the result when the checkout is gone, even with its provider turned off",
      input: { exists: gone, providerDisabled: true },
      expected: [FILE],
    },
    {
      name: "wakes the thread when nothing was filed",
      input: { exists: gone, records: false },
      expected: [FILE, "message.dispatch"],
    },
    {
      name: "wakes the thread when its checkout is still there",
      input: { exists: Effect.succeed(true) },
      expected: ["message.dispatch"],
    },
    {
      name: "wakes the thread when its checkout cannot be read",
      input: { exists: unreadable },
      expected: ["message.dispatch"],
    },
    {
      name: "keeps the provider check for a thread that is not settled",
      input: { exists: gone, settled: false, providerDisabled: true },
      expected: ["message.dispatch", DISPOSE, DISPOSE],
    },
  ])("$name", ({ input, expected }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* commandsFor(input), expected);
    }),
  );
});
