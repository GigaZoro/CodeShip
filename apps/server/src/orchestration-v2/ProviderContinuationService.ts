import { CommandId, type MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2CompletionDeliveryHold,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { hashUnit } from "./NetworkRecoveryPlan.ts";
import { isNoOpRun, isPollWake, noOpStreakRunIds } from "./NoOpTurns.ts";
import {
  PROVIDER_TURNED_OFF_FOR_PROJECT,
  unsentCompletionDelivery,
} from "./NotificationMailbox.ts";

const SUSPENDED_FOR_EVENT = "Thread is waiting for an event after consecutive no-op turns.";
const CONTINUATION_MESSAGE_TEXT = "Background task completed.";
// A stuck ingestor delays a wake by this much at most, and never blocks it.
export const EMITTED_EVENTS_STORE_TIMEOUT = "5 seconds";

type DelegatedCompletion = NonNullable<
  ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
>;

function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  const taskList = taskIds.join(", ");
  return taskIds.length === 1
    ? `Delegated task ${taskList} reached a terminal state. Use task_status with taskId ${taskList} to read the result.`
    : `Delegated tasks ${taskList} reached terminal states. Use task_status with each taskId to read the results.`;
}

/** A finished task's parent is waiting for it, so a refusal this old is a fault, not a race. */
const COMPLETION_HOLD_AFTER_MS = 30_000;
const FIRST_RETRY_MS = 100;
/** Bounds how long a chat waits after its account, model or limit is fixed elsewhere. */
const MAX_COMPLETION_RETRY_MS = 5 * 60_000;
/** Keeps the wakes one outage refused from all retrying together. */
const RETRY_JITTER = 0.2;
const MAX_HOLD_REASON_CHARS = 500;

interface RefusedCompletion {
  /** Monotonic, so a clock change cannot shorten or stretch the wait. */
  readonly since: number;
  /** The hold as last read or recorded; `undefined` while none is known. */
  readonly hold: OrchestrationV2CompletionDeliveryHold | undefined;
}

/** Waits as long again as the refusals have lasted, so a short race stays quick. */
function completionRetryDelayMs(retryKey: string, refusedForMs: number): number {
  const delay = Math.min(Math.max(refusedForMs, FIRST_RETRY_MS), MAX_COMPLETION_RETRY_MS);
  return Math.round(delay * (1 - RETRY_JITTER * hashUnit(retryKey)));
}

const isAutoRouteUnavailable = Schema.is(Orchestrator.OrchestratorAutoRouteUnavailableError);

/** Only text written for people; any other failure stays in the log. */
function holdReason(cause: Cause.Cause<unknown>): string | null {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (!isAutoRouteUnavailable(error)) return null;
  return error.detail.trim().slice(0, MAX_HOLD_REASON_CHARS).trimEnd() || null;
}

function delegatedCompletionRetryKey(
  request: ProviderContinuationRequests.ProviderContinuationRequest,
  completion: DelegatedCompletion,
): string {
  return `${request.threadId}:${completion.parentRunId}:${completion.generation}:${completion.messageId}`;
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    // A chat gives its machine seat back while it waits, so its result waits in line for one.
    // Without admission nothing counts seats or runs the line, so every result just starts.
    const waitsForSeat = Option.isSome(
      yield* Effect.serviceOption(RepoConcurrencyAdmission.RepoConcurrencyAdmission),
    );
    const deliversResult = waitsForSeat ? { deliversResult: true as const } : {};
    const refusals = yield* Ref.make<ReadonlyMap<string, RefusedCompletion>>(new Map());
    const retries = yield* FiberMap.make<string>();
    const continuations = yield* KeyedLock.makeRunner<ThreadId>();

    const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) =>
      Number(nanos / 1_000_000n),
    );

    const forgetRefusals = (key: string) =>
      Ref.update(refusals, (current) => {
        if (!current.has(key)) return current;
        const updated = new Map(current);
        updated.delete(key);
        return updated;
      }).pipe(Effect.andThen(FiberMap.remove(retries, key)));

    // A restart forgets the refusals but not the hold, so the wake tries once and backs off again.
    // Each stored start counts once: after a clock change a second reading would move the wait.
    const resumeHold = Effect.fn("ProviderContinuationService.resumeHold")(function* (
      key: string,
      hold: OrchestrationV2CompletionDeliveryHold,
    ) {
      const heldForMs = (yield* Clock.currentTimeMillis) - Date.parse(hold.since);
      const heldSince = (yield* monotonicMillis) - Math.max(0, heldForMs);
      yield* Ref.update(refusals, (current) => {
        const refusal = current.get(key);
        const since =
          refusal?.hold?.since === hold.since
            ? refusal.since
            : Math.min(heldSince, refusal?.since ?? heldSince);
        return new Map(current).set(key, { since, hold });
      });
    });

    const recordHold = Effect.fn("ProviderContinuationService.recordHold")(function* (input: {
      readonly request: ProviderContinuationRequests.ProviderContinuationRequest;
      readonly completion: DelegatedCompletion;
      readonly hold: OrchestrationV2CompletionDeliveryHold;
      readonly refusedForMs: number;
      readonly cause: Cause.Cause<unknown>;
    }) {
      const { completion, request } = input;
      yield* Effect.logError("orchestration-v2.provider-continuation.completion-undelivered", {
        threadId: request.threadId,
        parentRunId: completion.parentRunId,
        refusedForMs: input.refusedForMs,
        cause: input.cause,
      });
      return yield* Effect.gen(function* () {
        yield* threads.dispatch({
          type: "delegated_task.completion-delivery.hold",
          commandId: yield* ids.allocate.command({
            fixtureName: "delegated-completion",
            commandName: "hold",
          }),
          threadId: request.threadId,
          parentRunId: completion.parentRunId,
          generation: completion.generation,
          messageId: completion.messageId,
          ...input.hold,
        });
        return true;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.provider-continuation.hold-unrecorded", {
            threadId: request.threadId,
            parentRunId: completion.parentRunId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    });

    const retryRefusedCompletion = Effect.fn("ProviderContinuationService.retryRefusedCompletion")(
      function* (
        request: ProviderContinuationRequests.ProviderContinuationRequest,
        completion: DelegatedCompletion,
        cause: Cause.Cause<unknown>,
      ) {
        const key = delegatedCompletionRetryKey(request, completion);
        const now = yield* monotonicMillis;
        const refusal = (yield* Ref.get(refusals)).get(key) ?? { since: now, hold: undefined };
        const refusedForMs = now - refusal.since;
        const refusedSince = DateTime.subtract(yield* DateTime.now, { milliseconds: refusedForMs });
        const hold = {
          since: refusal.hold?.since ?? DateTime.formatIso(refusedSince),
          reason: holdReason(cause),
        };
        const isNewHold =
          refusedForMs >= COMPLETION_HOLD_AFTER_MS &&
          (refusal.hold === undefined || refusal.hold.reason !== hold.reason);
        const recorded =
          isNewHold && (yield* recordHold({ request, completion, hold, refusedForMs, cause }));
        yield* Ref.update(refusals, (current) =>
          new Map(current).set(key, recorded ? { ...refusal, hold } : refusal),
        );
        // A later offer of the same wake replaces this one, so a wake never has two retry loops.
        yield* FiberMap.run(
          retries,
          key,
          Effect.sleep(completionRetryDelayMs(key, refusedForMs)).pipe(
            Effect.andThen(requests.offer({ ...request, recheck: false })),
          ),
        );
      },
    );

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

    const dispatchContinuation = Effect.fn("ProviderContinuationService.dispatchContinuation")(
      function* (request: ProviderContinuationRequests.ProviderContinuationRequest) {
        // Decided before anything can fail: a failed recheck would count as one more refusal.
        if (
          request.recheck === true &&
          request.delegatedCompletion !== undefined &&
          (yield* Ref.get(refusals)).has(
            delegatedCompletionRetryKey(request, request.delegatedCompletion),
          )
        )
          return;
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
            yield* forgetRefusals(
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
          const unsent = unsentCompletionDelivery(projection, request.delegatedCompletion);
          if (unsent === undefined) {
            yield* forgetRefusals(retryKey);
            return;
          }
          const { delivery, queuesBehindRunId } = unsent;
          if (delivery.held !== undefined) yield* resumeHold(retryKey, delivery.held);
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
              ...deliversResult,
              ...(queuesBehindRunId === undefined
                ? {}
                : { steerFollowUpOfRunId: queuesBehindRunId }),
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
          yield* forgetRefusals(retryKey);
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
            ...(request.delivery === "message_text" ? deliversResult : {}),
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
                yield* retryRefusedCompletion(request, request.delegatedCompletion, cause);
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
