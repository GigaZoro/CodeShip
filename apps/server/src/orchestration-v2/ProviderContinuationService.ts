import { CommandId, type MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import type * as Orchestrator from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { isNoOpRun, isPollWake, noOpStreakRunIds } from "./NoOpTurns.ts";
import {
  isUndeliveredMailboxSteer,
  PROVIDER_TURNED_OFF_FOR_PROJECT,
} from "./NotificationMailbox.ts";

const SUSPENDED_FOR_EVENT = "Thread is waiting for an event after consecutive no-op turns.";
const CONTINUATION_MESSAGE_TEXT = "Background task completed.";
// A stuck ingestor delays a wake by this much at most, and never blocks it.
export const EMITTED_EVENTS_STORE_TIMEOUT = "5 seconds";

function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  const taskList = taskIds.join(", ");
  return taskIds.length === 1
    ? `Delegated task ${taskList} reached a terminal state. Use task_status with taskId ${taskList} to read the result.`
    : `Delegated tasks ${taskList} reached terminal states. Use task_status with each taskId to read the results.`;
}

function currentDelegatedCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
) {
  const sourceRun = projection.runs.find((candidate) => candidate.id === completion.parentRunId);
  const delivery = sourceRun?.delegatedCompletion?.delivery;
  const alreadyDispatched = projection.messages.some(
    (message) => message.id === completion.messageId,
  );
  if (
    sourceRun?.delegatedCompletion?.disposition !== "open" ||
    delivery === null ||
    delivery === undefined ||
    delivery.generation !== completion.generation ||
    delivery.messageId !== completion.messageId ||
    (alreadyDispatched && !isUndeliveredMailboxSteer(projection, completion.messageId))
  ) {
    return undefined;
  }
  return delivery;
}

/** A finished task's parent is waiting for it, so a refusal this old is a fault, not a race. */
const UNDELIVERED_COMPLETION_REPORT_MS = 60_000;

interface RefusedCompletion {
  readonly attempts: number;
  readonly since: number;
  readonly reported: boolean;
}

function delegatedCompletionRetryKey(
  request: ProviderContinuationRequests.ProviderContinuationRequest,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
): string {
  return `${request.threadId}:${completion.parentRunId}:${completion.generation}:${completion.messageId}`;
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const retryAttempts = yield* Ref.make(new Map<string, RefusedCompletion>());
    const continuations = yield* KeyedLock.makeRunner<ThreadId>();

    const clearRetryAttempt = (key: string) =>
      Ref.update(retryAttempts, (current) => {
        if (!current.has(key)) return current;
        const updated = new Map(current);
        updated.delete(key);
        return updated;
      });

    const nextRetry = Effect.fn("ProviderContinuationService.nextRetry")(function* (key: string) {
      const now = Number((yield* Clock.monotonicTimeNanos) / 1_000_000n);
      return yield* Ref.modify(retryAttempts, (current) => {
        const { attempts, since, reported } = current.get(key) ?? {
          attempts: 0,
          since: now,
          reported: false,
        };
        const report = !reported && now - since >= UNDELIVERED_COMPLETION_REPORT_MS;
        const updated = new Map(current);
        updated.set(key, { attempts: attempts + 1, since, reported: reported || report });
        return [
          {
            delay: Math.min(100 * 2 ** Math.min(attempts, 6), 5_000),
            attempts: attempts + 1,
            refusedForMs: now - since,
            report,
          },
          updated,
        ] as const;
      });
    });

    // Cancelling or stopping a queued continuation ends it unstarted; only the request can release the adapter's wake latch.
    const releaseIfNeverStarted = Effect.fn("ProviderContinuationService.releaseIfNeverStarted")(
      function* (
        request: ProviderContinuationRequests.ProviderContinuationRequest,
        messageId: MessageId,
        dispatched: Orchestrator.OrchestratorV2DispatchResult,
      ) {
        const onRunEndedWithoutStarting = request.onRunEndedWithoutStarting;
        if (onRunEndedWithoutStarting === undefined) return;
        const runId = dispatched.storedEvents.flatMap(({ event }) =>
          event.type === "run.created" && event.payload.userMessageId === messageId
            ? [event.payload.id]
            : [],
        )[0];
        if (runId === undefined) return;
        yield* threads
          .streamStoredEventsFrom({
            threadId: request.threadId,
            afterSequence: dispatched.sequence,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === runId &&
                isOrchestrationV2TerminalRunStatus(event.payload.status),
            ),
            Stream.runHead,
            Effect.flatMap((ended) =>
              Option.isSome(ended) &&
              ended.value.event.type === "run.updated" &&
              ended.value.event.payload.startedAt === null
                ? onRunEndedWithoutStarting()
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-continuation.run-watch-failed", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                cause,
              }),
            ),
            Effect.forkScoped,
          );
      },
    );

    // Only this worker's fiber waits here, never the event pump or a subscriber that stores events.
    const awaitEmittedEventsStored = Effect.fn(
      "ProviderContinuationService.awaitEmittedEventsStored",
    )(function* (request: ProviderContinuationRequests.ProviderContinuationRequest) {
      const emitted = request.emittedEvents;
      if (emitted === undefined) return;
      const stored = yield* sessions
        .awaitEventsStored({
          providerSessionId: emitted.providerSessionId,
          emitterId: emitted.emitterId,
          emittedEvents: emitted.count,
        })
        .pipe(Effect.timeoutOption(EMITTED_EVENTS_STORE_TIMEOUT));
      if (Option.isSome(stored) && stored.value) return;
      yield* Effect.logWarning("orchestration-v2.provider-continuation.emitted-events-unstored", {
        threadId: request.threadId,
        providerThreadId: request.providerThreadId,
        providerSessionId: emitted.providerSessionId,
        timedOut: Option.isNone(stored),
      });
    });

    // After consecutive turns that changed nothing, only an event (a finished task, a pull-request
    // change, a message) starts the thread again; a timer wake would just poll once more.
    const isSuspendedForEvent = Effect.fn("ProviderContinuationService.isSuspendedForEvent")(
      function* (
        request: ProviderContinuationRequests.ProviderContinuationRequest,
        projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      ) {
        if (!isPollWake(request.notification)) return false;
        const candidates = noOpStreakRunIds(projection, () => true);
        if (candidates === null) return false;
        const { turnItems } = yield* threads.getThreadRecords(request.threadId, ["turnItems"], {
          turnItemRunIds: [...candidates],
        });
        return (
          noOpStreakRunIds(projection, (runId) =>
            isNoOpRun(turnItems.filter((item) => item.runId === runId)),
          ) !== null
        );
      },
    );

    /**
     * Files a result whose settled thread lost its checkout, and says whether it did. This runs
     * before any provider or account check, because no turn follows. Only the missing folder
     * decides: the release record can be gone, and another checkout can hold the branch by now.
     */
    const fileAfterRelease = Effect.fn("ProviderContinuationService.fileAfterRelease")(function* (
      { worktreePath, settledOverride, id: threadId }: OrchestrationV2ThreadProjection["thread"],
      completion: NonNullable<
        ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
      >,
    ) {
      if (settledOverride !== "settled" || worktreePath === null) return false;
      const checkoutExists = yield* fileSystem.exists(worktreePath).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not look for a settled thread's checkout; its result wakes it", {
            threadId,
            cause,
          }).pipe(Effect.as(true)),
        ),
      );
      if (checkoutExists) return false;
      const filed = yield* threads.dispatch({
        type: "delegated_task.completion-delivery.file",
        commandId: yield* ids.allocate.command({
          fixtureName: "delegated-completion",
          commandName: "file",
        }),
        threadId,
        parentRunId: completion.parentRunId,
        generation: completion.generation,
        messageId: completion.messageId,
        missingWorktreePath: worktreePath,
      });
      return filed.storedEvents.length > 0;
    });

    const dispatchContinuation = Effect.fn("ProviderContinuationService.dispatchContinuation")(
      function* (request: ProviderContinuationRequests.ProviderContinuationRequest) {
        yield* awaitEmittedEventsStored(request);
        const projection = yield* threads.getThreadRecords(
          request.threadId,
          ["messages", "runs", "providerTurns"],
          {
            messageIds:
              request.delegatedCompletion === undefined
                ? []
                : [request.delegatedCompletion.messageId],
          },
        );
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          yield* Effect.logInfo("orchestration-v2.provider-continuation.thread-archived", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
          });
          if (request.delegatedCompletion !== undefined) {
            yield* clearRetryAttempt(
              delegatedCompletionRetryKey(request, request.delegatedCompletion),
            );
          }
          if (request.clearIfCurrent !== undefined) {
            yield* request.clearIfCurrent();
          } else if (request.dispatchIfCurrent !== undefined) {
            yield* request.dispatchIfCurrent(Effect.void);
          }
          return;
        }
        if (request.delegatedCompletion !== undefined) {
          const retryKey = delegatedCompletionRetryKey(request, request.delegatedCompletion);
          const delivery = currentDelegatedCompletionDelivery(
            projection,
            request.delegatedCompletion,
          );
          if (
            delivery === undefined ||
            (yield* fileAfterRelease(projection.thread, request.delegatedCompletion))
          ) {
            yield* clearRetryAttempt(retryKey);
            return;
          }
          const commandId = yield* ids.allocate.command({
            fixtureName: "delegated-completion",
            commandName: "dispatch",
          });
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: request.threadId,
              messageId: delivery.messageId,
              text: delegatedCompletionText(delivery.taskIds),
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: request.delegatedCompletion.parentRunId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementProviderInstanceDisabledError: (error) =>
                  Effect.logInfo(
                    "orchestration-v2.provider-continuation.delegated-completion-disabled",
                    {
                      threadId: request.threadId,
                      projectId: error.projectId,
                      instanceId: error.instanceId,
                    },
                  ).pipe(
                    Effect.andThen(
                      Effect.forEach(
                        delivery.taskIds,
                        (taskId) =>
                          ids.allocate
                            .command({
                              fixtureName: "delegated-completion",
                              commandName: "dispose-disabled",
                            })
                            .pipe(
                              Effect.flatMap((disposeCommandId) =>
                                threads.dispatch({
                                  type: "delegated_task.completion-delivery.dispose",
                                  commandId: disposeCommandId,
                                  parentThreadId: request.threadId,
                                  taskId,
                                }),
                              ),
                            ),
                        { discard: true },
                      ),
                    ),
                    Effect.andThen(
                      request.clearIfCurrent !== undefined
                        ? request.clearIfCurrent()
                        : request.dispatchIfCurrent !== undefined
                          ? request.dispatchIfCurrent(Effect.void)
                          : Effect.void,
                    ),
                  ),
              }),
            );
          yield* clearRetryAttempt(retryKey);
          return;
        }
        if (yield* isSuspendedForEvent(request, projection)) {
          yield* Effect.logInfo("orchestration-v2.provider-continuation.suspended-for-event", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
          });
          if (request.clearIfCurrent !== undefined) yield* request.clearIfCurrent();
          if (request.providerSessionId !== undefined) {
            yield* threads.dispatch({
              type: "provider-session.detach-idle",
              commandId: CommandId.make(
                `provider-continuation:suspend:${request.threadId}:${request.providerSessionId}`,
              ),
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              providerSessionId: request.providerSessionId,
              reason: SUSPENDED_FOR_EVENT,
            });
          }
          return;
        }
        const messageId =
          request.messageId ??
          (yield* ids.allocate.message({
            threadId: request.threadId,
            ordinal: projection.messages.length + 1,
          }));
        const commandId = CommandId.make(`provider-continuation:${messageId}`);
        const dispatch = threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: request.threadId,
            messageId,
            ...(request.demandSourceRunId === undefined
              ? {}
              : { demandSourceRunId: request.demandSourceRunId }),
            text: request.detail ?? CONTINUATION_MESSAGE_TEXT,
            notification: request.notification ?? {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            // Only buffered wakes use creationSource "provider"; Claude would drain an empty buffer instead of prompting message_text.
            creationSource: request.delivery === "message_text" ? "server" : "provider",
          })
          .pipe(Effect.tap((dispatched) => releaseIfNeverStarted(request, messageId, dispatched)));
        // Refused, a buffered wake's turn would keep working with no run; it ends with the session
        // that started it, unless that session has since moved on or taken a run.
        const stopRefusedWake =
          request.providerSessionId === undefined
            ? Effect.void
            : threads.dispatch({
                type: "provider-session.detach-idle",
                commandId: CommandId.make(`provider-continuation:detach:${messageId}`),
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                providerSessionId: request.providerSessionId,
                reason: PROVIDER_TURNED_OFF_FOR_PROJECT,
              });
        // Catch after dispatchIfCurrent so adapters see raw failures first; clearIfCurrent is idempotent and covers others.
        const logInstanceDisabled = (
          error: ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
        ) =>
          Effect.logInfo("orchestration-v2.provider-continuation.instance-disabled", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
            projectId: error.projectId,
            instanceId: error.instanceId,
          }).pipe(
            Effect.andThen(
              request.clearIfCurrent !== undefined ? request.clearIfCurrent() : Effect.void,
            ),
            Effect.andThen(stopRefusedWake),
          );
        if (request.dispatchIfCurrent === undefined) {
          yield* dispatch.pipe(
            Effect.catchTags({
              ThreadManagementProviderInstanceDisabledError: logInstanceDisabled,
            }),
          );
          return;
        }
        yield* request.dispatchIfCurrent(dispatch).pipe(
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: logInstanceDisabled,
          }),
        );
      },
    );

    yield* requests.take.pipe(
      Effect.flatMap((request) =>
        dispatchContinuation(request).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("orchestration-v2.provider-continuation.dispatch-failed", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                cause,
              });
              if (request.delegatedCompletion !== undefined) {
                const completion = request.delegatedCompletion;
                const retryKey = delegatedCompletionRetryKey(request, completion);
                const retry = yield* nextRetry(retryKey);
                if (retry.report) {
                  yield* Effect.logError(
                    "orchestration-v2.provider-continuation.completion-undelivered",
                    {
                      threadId: request.threadId,
                      parentRunId: completion.parentRunId,
                      attempts: retry.attempts,
                      refusedForMs: retry.refusedForMs,
                      cause,
                    },
                  );
                }
                yield* Effect.gen(function* () {
                  yield* Effect.sleep(`${retry.delay} millis`);
                  const projection = yield* threads.getThreadRecords(
                    request.threadId,
                    ["messages", "runs", "providerTurns"],
                    {
                      messageIds:
                        request.delegatedCompletion === undefined
                          ? []
                          : [request.delegatedCompletion.messageId],
                    },
                  );
                  if (currentDelegatedCompletionDelivery(projection, completion) !== undefined) {
                    yield* requests.offer(request);
                  } else {
                    yield* clearRetryAttempt(retryKey);
                  }
                }).pipe(
                  Effect.catchCause((retryCause) =>
                    Effect.logWarning("orchestration-v2.provider-continuation.retry-check-failed", {
                      threadId: request.threadId,
                      providerThreadId: request.providerThreadId,
                      cause: retryCause,
                    }).pipe(Effect.andThen(requests.offer(request))),
                  ),
                  Effect.forkScoped,
                );
              } else if (request.clearIfCurrent !== undefined) {
                yield* request.clearIfCurrent();
              }
            }),
          ),
          // A dispatch can wait on its parent's lock, so only its own thread's later requests queue behind it.
          (handled) => continuations.run(request.threadId, handled),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
