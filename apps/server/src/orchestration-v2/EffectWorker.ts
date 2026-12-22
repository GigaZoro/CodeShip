import { CommandId, type RunId } from "@t3tools/contracts/baseSchemas";
import { timeoutAwakeOrElse } from "@t3tools/shared/AwakeTime";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { recordMissedSteer } from "./StopDecisionEvidence.ts";

import {
  increment,
  metricAttributes,
  orchestrationEffectClaimsTotal,
  orchestrationEffectQueueWait,
} from "../observability/Metrics.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { EFFECT_TYPE_POLICY } from "./EffectPolicy.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  continueRestartedRun,
  RestartResumeRequest,
  RestartRunPreparation,
} from "./RestartContinuation.ts";

const isProviderTurnControlError = Schema.is(ProviderTurnControlService.ProviderTurnControlError);

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectExecutionError = Schema.is(OrchestrationEffectExecutionError);

class EffectExecutionAbandonedError extends Schema.TaggedError<EffectExecutionAbandonedError>()(
  "EffectExecutionAbandonedError",
  { effectType: Schema.String, timeoutSeconds: Schema.optional(Schema.Number) },
) {
  override get message() {
    if (this.timeoutSeconds === undefined)
      return `The ${this.effectType} operation was interrupted before it returned.`;
    return `Timed out after ${this.timeoutSeconds} awake seconds waiting for ${this.effectType}.`;
  }
}
const isAbandonedExecution = Schema.is(EffectExecutionAbandonedError);

// A compound restart still owes detach and start even if the old turn has stopped.
function failureDisposition(
  effect: EffectOutbox.OrchestrationEffectV2,
  cause: Cause.Cause<unknown>,
) {
  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (!isOrchestrationEffectExecutionError(failure)) return "retryable";
  const control = failure.cause;
  if (isAbandonedExecution(control)) return "permanent_failure";
  if (
    effect.request.type === "provider-turn.steer" &&
    isProviderTurnControlError(control) &&
    control.operation === "steer" &&
    control.disposition === "permanent_failure"
  ) {
    return "permanent_failure";
  }
  if (
    effect.request.type !== "provider-turn.interrupt" ||
    !isProviderTurnControlError(control) ||
    control.operation !== "interrupt" ||
    control.threadId !== effect.threadId ||
    control.providerTurnId !== effect.request.providerTurnId
  ) {
    return "retryable";
  }
  return control.disposition ?? "retryable";
}

// Keep an owner for starting runs when persistence or restart cleanup fails.
const ownsStartingRun = (effectType: EffectOutbox.OrchestrationEffectV2["request"]["type"]) =>
  effectType === "provider-turn.start" || effectType === "provider-turn.restart";

const cannotSettleRun = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists(
      (error) =>
        isOrchestrationEffectExecutionError(error) &&
        ProviderTurnStartService.isProviderTurnStartRunStateMissingError(error.cause),
    ),
  );

export interface OrchestrationEffectExecutorV2Shape {
  readonly onAbandoned?: (
    effect: EffectOutbox.OrchestrationEffectV2,
    cause: EffectExecutionAbandonedError,
  ) => Effect.Effect<void, OrchestrationEffectExecutionError>;
  readonly execute: (
    effect: EffectOutbox.OrchestrationEffectV2,
    options?: {
      readonly willRetry: boolean;
      readonly advanceSteer?: EffectOutbox.EffectOutboxV2Shape["advanceSteer"];
    },
  ) => Effect.Effect<void, OrchestrationEffectExecutionError>;
}

export class OrchestrationEffectExecutorV2 extends Context.Service<
  OrchestrationEffectExecutorV2,
  OrchestrationEffectExecutorV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectExecutorV2") {}

export const layerExecutor: Layer.Layer<
  OrchestrationEffectExecutorV2,
  never,
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunFinalizationService.RunFinalizationService
  | CheckpointRollbackService.CheckpointRollbackServiceV2
  | ProviderTurnControlService.ProviderTurnControlServiceV2
  | ProviderTurnStartService.ProviderTurnStartServiceV2
  | RuntimeRequestService.RuntimeRequestServiceV2
  | ThreadTitleRegenerationService.ThreadTitleRegenerationService
  | ThreadManagementService.ThreadManagementService
  | ProjectionStore.ProjectionStoreV2
  | ProjectionMaintenance.ProjectionMaintenanceV2
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  OrchestrationEffectExecutorV2,
  Effect.gen(function* () {
    const runFinalization = yield* RunFinalizationService.RunFinalizationService;
    const resourceCleanup = yield* ResourceCleanupService.ResourceCleanupService;
    const checkpointRollback = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const providerTurnControl = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
    const evidenceSql = yield* Effect.serviceOption(SqlClient.SqlClient);
    const providerTurnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
    const runtimeRequests = yield* RuntimeRequestService.RuntimeRequestServiceV2;
    const threadTitleRegeneration =
      yield* ThreadTitleRegenerationService.ThreadTitleRegenerationService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const restartResumeRequest = yield* RestartResumeRequest;
    const restartRunPreparation = yield* RestartRunPreparation;
    const startRun = (
      effect: EffectOutbox.OrchestrationEffectV2,
      runId: RunId,
      willRetry: boolean,
    ) =>
      providerTurnStart.start({ threadId: effect.threadId, runId, willRetry }).pipe(
        Effect.catchCauseIf(
          (cause) => !willRetry && !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning(
              "Last run start attempt failed",
              { effectId: effect.id, effectType: effect.request.type, runId },
              cause,
            ).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
                  // A failed read cannot identify the attempt. Keep retry ownership
                  // rather than settling whichever attempt happens to be current.
                  if (
                    !ProviderTurnStartService.isProviderTurnStartError(failure) ||
                    failure.attemptId === undefined ||
                    failure.rootNodeId === undefined
                  ) {
                    return Effect.failCause(cause);
                  }
                  return providerTurnStart.failStartingRun({
                    threadId: effect.threadId,
                    runId,
                    attemptId: failure.attemptId,
                    rootNodeId: failure.rootNodeId,
                    cause: failure.cause,
                  });
                }),
              ),
            ),
        ),
      );
    // Execution is interrupted independently of settlement. Restore visible state here because
    // an interrupt-only exit deliberately skips the ordinary final-attempt handlers.
    const onAbandoned = Effect.fn("EffectWorker.settleAbandoned")(
      function* (effect: EffectOutbox.OrchestrationEffectV2, cause: EffectExecutionAbandonedError) {
        const { request, threadId } = effect;
        switch (request.type) {
          case "provider-turn.interrupt":
            if (request.subagent === undefined)
              yield* threads.dispatch({
                type: "thread.interrupt.unresponsive",
                commandId: CommandId.make(`${effect.id}:unresponsive`),
                threadId,
                providerTurnId: request.providerTurnId,
                providerThreadId: request.providerThreadId,
              });
            break;
          case "runtime-request.respond":
            yield* threads.dispatch({
              type: "runtime-request.delivery.fail",
              commandId: CommandId.make(`${effect.commandId}:delivery-failed`),
              threadId,
              requestId: request.requestId,
            });
            break;
          case "provider-turn.start":
          case "provider-turn.restart": {
            const context = yield* projectionStore.getTurnStartContext(threadId, request.runId);
            const run = context.runs.find((row) => row.id === request.runId);
            if (
              run?.status !== "starting" ||
              run.activeAttemptId === null ||
              run.rootNodeId === null
            )
              break;
            yield* providerTurnStart.failStartingRun({
              threadId,
              runId: request.runId,
              cause,
              attemptId:
                request.type === "provider-turn.restart"
                  ? (request.attemptId ?? run.activeAttemptId)
                  : run.activeAttemptId,
              rootNodeId:
                request.type === "provider-turn.restart"
                  ? (request.rootNodeId ?? run.rootNodeId)
                  : run.rootNodeId,
            });
            break;
          }
          case "workspace.prepare":
            yield* threads.dispatch({
              type: "prepared-run.fail",
              commandId: CommandId.make(`${effect.commandId}:fail`),
              threadId,
              runId: request.runId,
              failure: makeProviderFailure({
                cause,
                message: cause.message,
                class: "transport_error",
                retryable: false,
              }),
            });
            break;
          case "thread-title.generate":
            yield* threads.dispatch({
              type: "thread.title.regeneration.complete",
              commandId: CommandId.make(`${effect.commandId}:title-complete`),
              threadId,
              requestId: effect.commandId,
              ...(request.kind.type === "regenerate"
                ? { outcome: { status: "failed" as const, message: cause.message } }
                : {}),
            });
            break;
          case "provider-runtime.continue":
            yield* threads.recoverDelegatedTask(threadId, { sourceRunId: request.sourceRunId });
            break;
        }
      },
      (self, effect) =>
        self.pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationEffectExecutionError({
                effectId: effect.id,
                effectType: effect.request.type,
                cause,
              }),
          ),
        ),
    );
    return OrchestrationEffectExecutorV2.of({
      onAbandoned,
      execute: Effect.fn("OrchestrationEffectExecutorV2.execute")(function (effect, options) {
        const willRetry = options?.willRetry ?? false;
        switch (effect.request.type) {
          case "provider-runtime.continue": {
            const sourceRunId = effect.request.sourceRunId;
            return continueRestartedRun({
              threadId: effect.threadId,
              sourceRunId,
              ...(effect.request.processLossCount === undefined
                ? {}
                : { processLossCount: effect.request.processLossCount }),
              ...(effect.request.cause === undefined ? {} : { cause: effect.request.cause }),
            }).pipe(
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.provideService(ServerSettings.ServerSettingsService, settings),
              Effect.provideService(RestartResumeRequest, restartResumeRequest),
              Effect.onError((cause) =>
                willRetry || Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : threads.recoverDelegatedTask(effect.threadId, { sourceRunId }).pipe(
                      Effect.catchCause((recoverCause) =>
                        Cause.hasInterruptsOnly(recoverCause)
                          ? Effect.interrupt
                          : Effect.logError("orchestration-v2.delegated-task-recover-failed", {
                              effectId: effect.id,
                              cause: Cause.pretty(recoverCause),
                            }),
                      ),
                    ),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.detach":
            return providerSessions
              .detach({
                providerSessionId: effect.request.providerSessionId,
                threadId: effect.threadId,
                ...(effect.request.detail === undefined ? {} : { detail: effect.request.detail }),
                ...(effect.request.revokeMcpCredential === undefined
                  ? {}
                  : { revokeMcpCredential: effect.request.revokeMcpCredential }),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-session.apply-model-selection":
            return providerTurnControl
              .applyModelSelection({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                modelSelection: effect.request.modelSelection,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-session.apply-thread-title":
            return providerTurnControl
              .applyThreadTitle({ threadId: effect.threadId, title: effect.request.title })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-turn.start":
            return startRun(effect, effect.request.runId, willRetry).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "provider-turn.interrupt": {
            const request = effect.request;
            return providerTurnControl
              .interrupt({
                threadId: effect.threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                ...(request.subagent === undefined
                  ? {}
                  : {
                      subagent: {
                        ...request.subagent,
                        requestedAt: DateTime.makeUnsafe(effect.createdAt),
                      },
                    }),
              })
              .pipe(
                Effect.tapError((cause) =>
                  request.subagent === undefined
                    ? Effect.void
                    : Effect.logWarning("orchestration-v2.subagent-stop-failed", {
                        effectId: effect.id,
                        cause,
                      }),
                ),
                Effect.map((outcome) => ({ unresponsive: false, outcome }) as const),
                // Settling here would end the run while the agent may still be running; the
                // user decides with Force stop instead.
                Effect.catchIf(
                  (cause) => request.subagent === undefined && cause.unresponsive === true,
                  () => Effect.succeed({ unresponsive: true, outcome: undefined } as const),
                ),
                Effect.catchIf(
                  (cause) =>
                    request.subagent === undefined &&
                    cause.disposition === "already_satisfied" &&
                    cause.operation === "interrupt" &&
                    cause.threadId === effect.threadId &&
                    cause.providerTurnId === request.providerTurnId,
                  () => Effect.succeed({ unresponsive: false, outcome: undefined } as const),
                ),
                Effect.andThen(({ unresponsive, outcome }) =>
                  unresponsive
                    ? threads.dispatch({
                        type: "thread.interrupt.unresponsive",
                        commandId: CommandId.make(`${effect.id}:unresponsive`),
                        threadId: effect.threadId,
                        providerThreadId: request.providerThreadId,
                        providerTurnId: request.providerTurnId,
                      })
                    : request.subagent !== undefined && outcome === undefined
                      ? Effect.void
                      : threads.dispatch({
                          type: "thread.background-work.settle",
                          commandId: CommandId.make(`${effect.id}:background-work-settled`),
                          ...(request.subagent === undefined || outcome === undefined
                            ? {}
                            : {
                                subagent: {
                                  id: request.subagent.id,
                                  stoppedAt: DateTime.makeUnsafe(effect.createdAt),
                                  outcome,
                                },
                              }),
                          threadId: effect.threadId,
                          providerThreadId: request.providerThreadId,
                          providerTurnId: request.providerTurnId,
                        }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: request.type,
                      cause,
                    }),
                ),
              );
          }
          case "steer.delivery.reconcile":
            return threads.reconcileSteerDelivery(effect.threadId, effect.id, effect.request).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "provider-turn.steer": {
            const request = effect.request;
            return Effect.gen(function* () {
              let delivery =
                request.delivery ?? (effect.attemptCount > 1 ? "unconfirmed" : "queued");
              const controlError = (cause: unknown) =>
                new ProviderTurnControlService.ProviderTurnControlError({
                  threadId: effect.threadId,
                  operation: "steer",
                  providerTurnId: request.providerTurnId,
                  disposition: "permanent_failure",
                  cause,
                });
              const advance = Effect.fn("EffectWorker.advanceSteer")(function* (
                from: "queued" | "unconfirmed",
                to: Exclude<EffectOutbox.SteerDelivery, "queued">,
              ) {
                if (!options?.advanceSteer || effect.leaseOwner === null) {
                  return yield* controlError("A steer requires a live outbox claim.");
                }
                const changed = yield* options.advanceSteer({
                  effectId: effect.id,
                  workerId: effect.leaseOwner,
                  from,
                  to,
                });
                if (!changed) return yield* controlError("The steer no longer owns this delivery.");
                delivery = to;
              });
              if (delivery === "unconfirmed") {
                return yield* controlError(
                  "Provider delivery could not be confirmed. Automatic resend is unsafe.",
                );
              }
              if (delivery === "queued") {
                let admitted = false;
                const result = yield* Effect.result(
                  providerTurnControl.steer({
                    threadId: effect.threadId,
                    providerSessionId: request.providerSessionId,
                    providerThreadId: request.providerThreadId,
                    providerTurnId: request.providerTurnId,
                    messageId: request.messageId,
                    ...(request.modelSelection === undefined
                      ? {}
                      : { modelSelection: request.modelSelection }),
                    authorizeSend: advance("queued", "unconfirmed").pipe(
                      Effect.mapError((cause) =>
                        isProviderTurnControlError(cause)
                          ? cause
                          : new ProviderTurnControlService.ProviderTurnControlError({
                              threadId: effect.threadId,
                              operation: "steer",
                              providerTurnId: request.providerTurnId,
                              cause,
                            }),
                      ),
                      Effect.tap(() =>
                        Effect.sync(() => {
                          admitted = true;
                        }),
                      ),
                    ),
                  }),
                );
                if (Result.isFailure(result)) {
                  const error = result.failure;
                  if (
                    Option.isSome(evidenceSql) &&
                    (error.beforeSend || error.requiresNewTurn || error.steerDeclined)
                  ) {
                    yield* recordMissedSteer(
                      evidenceSql.value,
                      request.providerTurnId,
                      request.messageId,
                    );
                  }
                  if (!error.steerDeclined && !error.requiresNewTurn) return yield* error;
                  yield* advance(
                    admitted ? "unconfirmed" : "queued",
                    error.steerDeclined ? "declined" : "requires_new_turn",
                  );
                } else {
                  // A superseded delegated cohort is a no-op, not an acknowledgement.
                  if (!admitted) return;
                  yield* advance("unconfirmed", "accepted");
                }
              }
              const messageId = request.messageId;
              const projection = yield* threads.getThreadRecords(
                effect.threadId,
                ["messages", "runs"],
                { messageIds: [messageId] },
              );
              // A local follow-up must never revive a thread retired during the handoff.
              if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null)
                return;
              const message = projection.messages.find((item) => item.id === messageId);
              if (delivery === "accepted") {
                if (message?.delegatedCompletion !== undefined) {
                  yield* threads.dispatch({
                    type: "notification.delivery.accept",
                    commandId: CommandId.make(`command:mailbox-accepted:${effect.id}`),
                    threadId: effect.threadId,
                    messageId,
                  });
                }
                return;
              }
              const run = projection.runs.find((item) => item.id === message?.runId);
              if (message === undefined || run === undefined) {
                return yield* controlError("The steering message or its source run is missing.");
              }
              const declined = delivery === "declined";
              // Notifications must be queued messages.
              const queued =
                message.delegatedCompletion !== undefined ||
                message.notification !== undefined ||
                declined;
              // Reuse message ids and receipts so retries cannot duplicate messages or follow-ups.
              yield* threads
                .dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`command:steer-follow-up:${effect.id}`),
                  threadId: effect.threadId,
                  demandSourceRunId: run.id,
                  messageId: message.id,
                  // Also fence mailbox and task notices. Otherwise dispatch can immediately
                  // steer them back into the turn that just refused them.
                  ...(queued ? { steerFollowUpOfRunId: run.id } : {}),
                  ...(request.steerFollowUpAfterRunOrdinal !== undefined
                    ? {
                        steerFollowUpAfterRunOrdinal: request.steerFollowUpAfterRunOrdinal,
                      }
                    : {}),
                  text: message.text,
                  ...(message.context ? { context: message.context } : {}),
                  attachments: message.attachments,
                  ...(declined && request.modelSelection !== undefined
                    ? { modelSelection: request.modelSelection }
                    : message.delegatedCompletion === undefined
                      ? {}
                      : { modelSelection: run.modelSelection }),
                  dispatchMode: {
                    type: queued ? "queue_after_active" : "start_immediately",
                  },
                  createdBy: message.createdBy,
                  creationSource: message.creationSource,
                  ...(message.delegatedCompletion === undefined
                    ? {}
                    : { delegatedCompletion: message.delegatedCompletion }),
                  ...(message.notification === undefined
                    ? {}
                    : { notification: message.notification }),
                  ...(message.scheduledTaskId === undefined
                    ? {}
                    : { scheduledTaskId: message.scheduledTaskId }),
                  ...(message.senderThreadId === undefined
                    ? {}
                    : { senderThreadId: message.senderThreadId }),
                  ...(message.linkedSender === undefined
                    ? {}
                    : { linkedSender: message.linkedSender }),
                })
                .pipe(
                  // A disabled instance cannot retry this completed turn; its result stands.
                  Effect.catchTags({
                    ThreadManagementProviderInstanceDisabledError: (disabledError) =>
                      Effect.logInfo("orchestration-v2.effect-worker.steer-follow-up-disabled", {
                        threadId: effect.threadId,
                        messageId: message.id,
                        projectId: disabledError.projectId,
                        instanceId: disabledError.instanceId,
                      }),
                  }),
                );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-turn.restart": {
            const restart = effect.request;
            return providerTurnControl
              .interruptAndAwaitTerminal({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                providerTurnId: effect.request.providerTurnId,
                interruptedAttemptId: effect.request.interruptedAttemptId,
                ...(effect.request.sessionTransition?.type === "replace"
                  ? {
                      replacementProviderSessionId:
                        effect.request.sessionTransition.replacementProviderSessionId,
                    }
                  : {}),
              })
              .pipe(
                Effect.andThen(
                  effect.request.sessionTransition?.type === "replace"
                    ? providerSessions.detach({
                        providerSessionId: effect.request.providerSessionId,
                        threadId: effect.threadId,
                        detail: "Selection change requires a provider session restart.",
                      })
                    : effect.request.sessionTransition?.type === "detach"
                      ? providerSessions.detach({
                          providerSessionId: effect.request.providerSessionId,
                          threadId: effect.threadId,
                          detail: "Provider thread handoff replaced this session binding.",
                        })
                      : Effect.void,
                ),
                Effect.matchCauseEffect({
                  onSuccess: () => startRun(effect, restart.runId, willRetry),
                  // Failed interruption or detach must not report the old process stopped,
                  // so the run it was to start fails after the last attempt instead.
                  // The enclosing execute span covers this handler.
                  onFailure: Effect.fnUntraced(function* (cause) {
                    const { runId, attemptId, rootNodeId } = restart;
                    if (
                      willRetry ||
                      Cause.hasInterruptsOnly(cause) ||
                      attemptId === undefined ||
                      rootNodeId === undefined
                    ) {
                      return yield* Effect.failCause(cause);
                    }
                    yield* Effect.logWarning(
                      "Last restart attempt could not stop the previous turn",
                      { effectId: effect.id, runId },
                      cause,
                    );
                    return yield* providerTurnStart.failStartingRun({
                      threadId: effect.threadId,
                      runId,
                      attemptId,
                      rootNodeId,
                    });
                  }),
                }),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "runtime-request.respond": {
            const requestId = effect.request.requestId;
            return runtimeRequests
              .respond({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                requestId: effect.request.requestId,
                ...(effect.request.decision === undefined
                  ? {}
                  : { decision: effect.request.decision }),
                ...(effect.request.feedback === undefined
                  ? {}
                  : { feedback: effect.request.feedback }),
                ...(effect.request.answers === undefined
                  ? {}
                  : { answers: effect.request.answers }),
              })
              .pipe(
                Effect.tapCause((cause) =>
                  willRetry || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : threads
                        .dispatch({
                          type: "runtime-request.delivery.fail",
                          commandId: CommandId.make(`${effect.commandId}:delivery-failed`),
                          threadId: effect.threadId,
                          requestId,
                        })
                        .pipe(
                          Effect.catchCause((recordCause) =>
                            Cause.hasInterruptsOnly(recordCause)
                              ? Effect.interrupt
                              : Effect.logWarning("Failed to record answer delivery failure", {
                                  effectId: effect.id,
                                  cause: recordCause,
                                }),
                          ),
                        ),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "provider-thread.rollback":
            return checkpointRollback
              .execute({
                threadId: effect.threadId,
                providerThreadId: effect.request.providerThreadId,
                checkpointId: effect.request.checkpointId,
                scopeId: effect.request.scopeId,
                requestId: effect.commandId,
                ...(effect.request.restoreFiles === undefined
                  ? {}
                  : { restoreFiles: effect.request.restoreFiles }),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.gen(function* () {
                    const failure = Cause.findErrorOption(cause);
                    const requiresRecovery =
                      Option.isSome(failure) &&
                      failure.value.reason === "worktree-recovery-required";
                    if (Cause.hasInterruptsOnly(cause) || (willRetry && !requiresRecovery))
                      return yield* Effect.failCause(cause);
                    const recordFailure = threads
                      .dispatch({
                        type: "checkpoint.rollback.fail",
                        commandId: CommandId.make(`${effect.commandId}:rollback-failed`),
                        threadId: effect.threadId,
                        requestId: effect.commandId,
                        message: Option.match(failure, {
                          onNone: () => CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
                          onSome: CheckpointRollbackService.rollbackFailureClientMessage,
                        }),
                      })
                      .pipe(Effect.asVoid);
                    // Once the owner starts recovery, a delayed rollback could undo that new turn.
                    if (requiresRecovery) return yield* recordFailure;
                    yield* recordFailure.pipe(
                      Effect.catchCause((recordCause) =>
                        Cause.hasInterruptsOnly(recordCause)
                          ? Effect.interrupt
                          : Effect.logWarning("Failed to record rollback failure", {
                              effectId: effect.id,
                              cause: recordCause,
                            }),
                      ),
                    );
                    return yield* Effect.failCause(cause);
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "checkpoint.capture": {
            const recover = threads.recoverDelegatedTask(effect.threadId, {
              completedRunId: effect.request.runId,
            });
            return runFinalization
              .finalize({
                threadId: effect.threadId,
                runId: effect.request.runId,
                scopeId: effect.request.scopeId,
                willRetry,
              })
              .pipe(
                // Completion bookkeeping must survive a missed live run update, including capture retries.
                Effect.tapError(() => (willRetry ? Effect.void : recover)),
                Effect.andThen(recover),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "scheduled-tasks.cleanup":
            return resourceCleanup.cleanupScheduledTasks(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          // Archive and delete queue this one per-thread teardown, so it also releases the
          // thread's device claims; the devices stay booted for other threads.
          case "terminal.cleanup":
            return Effect.partition(
              [
                resourceCleanup.cleanupTerminals(effect.threadId),
                resourceCleanup.cleanupDevices(effect.threadId),
              ],
              (cleanup) => cleanup,
            ).pipe(
              Effect.flatMap(([, [failure]]) =>
                failure === undefined ? Effect.void : Effect.fail(failure),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "preview.cleanup":
            return resourceCleanup.cleanupPreviews(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "attachment.cleanup": {
            const request = effect.request;
            return Effect.gen(function* () {
              // Another message or answer may share the file, or a stale queued edit may restore it.
              const referenced = new Set(
                request.skipReferenced
                  ? yield* projectionStore.getThreadAttachmentIds(effect.threadId, {
                      includeShownByLiveFork: true,
                    })
                  : [],
              );
              yield* resourceCleanup.cleanupAttachments(
                request.attachmentIds.filter((id) => !referenced.has(id)),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "thread-content.purge":
            return projectionMaintenance.purgeDeletedThread(effect.threadId).pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "thread-title.generate":
            return threadTitleRegeneration
              .execute({
                threadId: effect.threadId,
                requestId: effect.commandId,
                kind: effect.request.kind,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "workspace.prepare":
            return restartRunPreparation({
              commandId: effect.commandId,
              threadId: effect.threadId,
              runId: effect.request.runId,
            });
          case "delegated-tasks.stop":
            return threads
              .stopDelegatedTasks({
                threadId: effect.threadId,
                commandId: effect.commandId,
                reason: effect.request.reason,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
        }
      }),
    });
  }),
);

// Racing an operation directly joins its finalizers. The worker owns only the join, so even a
// non-cooperative provider cannot delay cancellation. Only the claim owner may settle the row.
const interruptibleJoin = (
  effect: EffectOutbox.OrchestrationEffectV2,
  execution: Effect.Effect<void, OrchestrationEffectExecutionError>,
) =>
  Effect.acquireUseRelease(
    execution.pipe(Effect.interruptible, Effect.forkDetach({ startImmediately: true })),
    Fiber.await,
    (fiber) =>
      Effect.sync(() => {
        if (fiber.pollUnsafe() === undefined) fiber.interruptUnsafe();
      }),
  ).pipe(
    Effect.flatMap((exit) => {
      // Interrupting the worker interrupts Fiber.await itself. An interrupt *returned*
      // by the child instead leaves a live owner responsible for this FIFO head.
      if (Exit.isSuccess(exit)) return Effect.void;
      if (!Cause.hasInterruptsOnly(exit.cause)) return Effect.failCause(exit.cause);
      const effectType = effect.request.type;
      return Effect.fail(
        new OrchestrationEffectExecutionError({
          effectId: effect.id,
          effectType,
          cause: new EffectExecutionAbandonedError({ effectType }),
        }),
      );
    }),
  );

const boundExecution =
  (effect: EffectOutbox.OrchestrationEffectV2) =>
  (execution: Effect.Effect<void, OrchestrationEffectExecutionError>) => {
    const effectType = effect.request.type;
    // These operations own ordered filesystem writes. Their own service must finish or compensate
    // before the next turn can touch the worktree.
    if (effectType === "checkpoint.capture" || effectType === "provider-thread.rollback")
      return execution;
    const { timeoutSeconds } = EFFECT_TYPE_POLICY[effectType];
    return interruptibleJoin(effect, execution).pipe(
      timeoutAwakeOrElse({
        duration: Duration.seconds(timeoutSeconds),
        orElse: () =>
          Effect.fail(
            new OrchestrationEffectExecutionError({
              effectId: effect.id,
              effectType,
              cause: new EffectExecutionAbandonedError({ effectType, timeoutSeconds }),
            }),
          ),
      }),
    );
  };

export class OrchestrationEffectWorkerError extends Schema.TaggedError<OrchestrationEffectWorkerError>()(
  "OrchestrationEffectWorkerError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectWorkerError = Schema.is(OrchestrationEffectWorkerError);

// Only the claiming worker settles its row, and a running row blocks every later effect on its
// thread until the server restarts. onError masks interruption, so retries must restore it.
const isLockTimeout = (error: EffectOutbox.EffectOutboxError) =>
  SqlError.isSqlError(error.cause) && error.cause.reason._tag === "LockTimeoutError";
const lockRetrySchedule = Schedule.spaced(Duration.millis(100));
const retryWhileLocked = <A>(settlement: Effect.Effect<A, EffectOutbox.EffectOutboxError>) =>
  Effect.interruptible(
    Effect.retry(settlement, { schedule: lockRetrySchedule, while: isLockTimeout }),
  );

type ClaimFilter = Omit<Parameters<EffectOutbox.EffectOutboxV2Shape["claimNext"]>[0], "workerId">;

export interface OrchestrationEffectWorkerV2Shape {
  readonly awaitWork: Effect.Effect<void>;
  readonly runOnce: (
    input?: EffectOutbox.SlowEffectClaimLimit,
  ) => Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly runRecoveryOnce: Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly nextClaimableAt: (
    input?: EffectOutbox.SlowEffectClaimLimit,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, OrchestrationEffectWorkerError>;
  readonly drain: (maxEffects?: number) => Effect.Effect<number, OrchestrationEffectWorkerError>;
}

export class OrchestrationEffectWorkerV2 extends Context.Service<
  OrchestrationEffectWorkerV2,
  OrchestrationEffectWorkerV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectWorkerV2") {}

export interface OrchestrationEffectWorkerOptions {
  readonly workerId?: string;
  readonly maxAttempts?: number;
}

export const layerWithOptions = (
  options: OrchestrationEffectWorkerOptions = {},
): Layer.Layer<
  OrchestrationEffectWorkerV2,
  never,
  EffectOutbox.EffectOutboxV2 | OrchestrationEffectExecutorV2
> =>
  Layer.effect(
    OrchestrationEffectWorkerV2,
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const executor = yield* OrchestrationEffectExecutorV2;
      const workerPrefix = options.workerId ?? `orchestration-v2:${process.pid}`;
      const incarnation = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      let claimSequence = 0;
      const lostClaim = (effectId: string, workerId: string) =>
        outbox
          .get(effectId)
          .pipe(
            Effect.map(
              (current) =>
                !Option.exists(
                  current,
                  (row) => row.status === "running" && row.leaseOwner === workerId,
                ),
            ),
          );
      const requeueClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : outbox
              .retry({
                effectId: effect.id,
                workerId: effect.leaseOwner!,
                error: `Worker failed before settling the claimed effect: ${Cause.pretty(cause)}`,
                delayMs: 0,
              })
              .pipe(
                retryWhileLocked,
                Effect.flatMap((requeued) =>
                  requeued
                    ? Effect.logWarning("Requeued effect after unexpected worker failure", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      })
                    : Effect.logWarning("Could not requeue effect after worker lost its lease", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      }),
                ),
                Effect.catchCause((requeueCause) =>
                  Cause.hasInterruptsOnly(requeueCause)
                    ? Effect.interrupt
                    : Effect.logError("Failed to requeue effect after unexpected worker failure", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                        error: Cause.pretty(requeueCause),
                      }),
                ),
              );
      const terminalizeClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return outbox
          .fail({
            effectId: effect.id,
            workerId: effect.leaseOwner!,
            error: `Worker failed to settle a process-bound effect after execution started: ${Cause.pretty(cause)}`,
          })
          .pipe(
            retryWhileLocked,
            Effect.flatMap((failed) =>
              failed
                ? Effect.logError("Terminalized process-bound effect after settlement failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                  })
                : Effect.logWarning(
                    "Could not terminalize process-bound effect after worker lost its lease",
                    {
                      effectId: effect.id,
                      effectType: effect.request.type,
                    },
                  ),
            ),
            Effect.catchCause((failCause) =>
              Cause.hasInterruptsOnly(failCause)
                ? Effect.interrupt
                : Effect.logError(
                    "Failed to terminalize process-bound effect after settlement failure",
                    {
                      effectId: effect.id,
                      effectType: effect.request.type,
                      error: Cause.pretty(failCause),
                    },
                  ),
            ),
          );
      };
      const recoverPostSuccessSettlement = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        EffectOutbox.REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.some(
          (effectType) => effectType === effect.request.type,
        )
          ? requeueClaim(effect, cause)
          : terminalizeClaim(effect, cause);

      // The worker probes for work repeatedly, including when the outbox is empty.
      const runOnce = Effect.fnUntraced(
        function* (filter: ClaimFilter = {}) {
          // Even the same process can claim a rearmed effect. Its previous owner must lose writes.
          const workerId = `${workerPrefix}:${incarnation}:${++claimSequence}`;
          const claimExit = yield* Effect.exit(outbox.claimNext({ workerId, ...filter }));
          yield* increment(orchestrationEffectClaimsTotal, {
            result: Exit.isFailure(claimExit)
              ? "error"
              : Option.isNone(claimExit.value)
                ? "empty"
                : "claimed",
          });
          if (Exit.isFailure(claimExit)) return yield* Effect.failCause(claimExit.cause);
          const claimed = claimExit.value;
          if (Option.isNone(claimed)) {
            return false;
          }
          const effect = claimed.value;
          const maxAttempts = Math.max(
            1,
            options.maxAttempts ?? EFFECT_TYPE_POLICY[effect.request.type].maxAttempts,
          );
          // Arm cancellation before rereading durable state to close the read-to-registration race.
          const cancellation = outbox
            .awaitCancellation(effect.id, workerId)
            .pipe(Effect.as("cancelled" as const));
          const cancelledBeforeExecution = yield* Effect.gen(function* () {
            const claimedAt = DateTime.toEpochMillis(yield* DateTime.now);
            const eligibleAt = Math.max(
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.createdAt)),
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.availableAt)),
            );
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationEffectQueueWait,
                metricAttributes({ effect_type: effect.request.type }),
              ),
              Duration.millis(Math.max(0, claimedAt - eligibleAt)),
            );
            // Recheck durable cancellation after registering the Deferred; cancellation may have committed after claim.
            if (yield* lostClaim(effect.id, workerId)) {
              yield* outbox.clearCancellation(effect.id, workerId);
              return true;
            }
            return false;
          }).pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (cancelledBeforeExecution) return true;

          const execution = executor
            .execute(effect, {
              willRetry: effect.attemptCount < maxAttempts,
              advanceSteer: outbox.advanceSteer,
            })
            .pipe(boundExecution(effect), Effect.as("executed" as const));
          const exit = yield* Effect.exit(Effect.raceFirst(execution, cancellation)).pipe(
            Effect.ensuring(outbox.clearCancellation(effect.id, workerId)),
          );
          if (Exit.isSuccess(exit) && exit.value === "cancelled") {
            return true;
          }
          if (Exit.isSuccess(exit)) {
            return yield* Effect.gen(function* () {
              const completed = yield* outbox.succeed({ effectId: effect.id, workerId });
              if (!completed) {
                if (yield* lostClaim(effect.id, workerId)) return true;
                return yield* new OrchestrationEffectWorkerError({
                  operation: "complete",
                  effectId: effect.id,
                  cause: "The worker no longer owns the effect lease.",
                });
              }
              return true;
            }).pipe(Effect.onError((cause) => recoverPostSuccessSettlement(effect, cause)));
          }

          if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause);
          const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          if (
            isOrchestrationEffectExecutionError(failure) &&
            isAbandonedExecution(failure.cause) &&
            executor.onAbandoned
          ) {
            const current = Option.getOrUndefined(yield* outbox.get(effect.id));
            if (current?.status !== "running" || current.leaseOwner !== workerId) return true;
            yield* interruptibleJoin(current, executor.onAbandoned(current, failure.cause)).pipe(
              timeoutAwakeOrElse({
                duration: "10 seconds",
                orElse: () =>
                  Effect.logError("orchestration-v2.effect-abandonment-recovery-expired", {
                    effectId: effect.id,
                  }),
              }),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logError("orchestration-v2.effect-abandonment-recovery-failed", {
                      effectId: effect.id,
                      cause,
                    }),
              ),
            );
          }
          const error = Cause.pretty(exit.cause);
          const disposition = failureDisposition(effect, exit.cause);
          yield* Effect.logWarning("Orchestration effect execution failed", {
            effectId: effect.id,
            effectType: effect.request.type,
            attemptCount: effect.attemptCount,
            disposition,
            error,
          });
          const updated =
            disposition === "already_satisfied"
              ? yield* outbox
                  .succeed({ effectId: effect.id, workerId })
                  .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
              : disposition === "permanent_failure" ||
                  (effect.attemptCount >= maxAttempts &&
                    (!ownsStartingRun(effect.request.type) || cannotSettleRun(exit.cause)))
                ? yield* outbox
                    .fail({ effectId: effect.id, workerId, error })
                    .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
                : yield* outbox
                    .retry({
                      effectId: effect.id,
                      workerId,
                      error,
                      delayMs: Math.min(30_000, 100 * 2 ** Math.max(0, effect.attemptCount - 1)),
                    })
                    .pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (!updated) {
            if (yield* lostClaim(effect.id, workerId)) return true;
            return yield* new OrchestrationEffectWorkerError({
              operation: "reschedule",
              effectId: effect.id,
              cause: "The worker no longer owns the effect lease.",
            });
          }
          return true;
        },
        (effect, _filter?: ClaimFilter) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isOrchestrationEffectWorkerError(cause)
                ? cause
                : new OrchestrationEffectWorkerError({ operation: "run", cause }),
            ),
          ),
      );

      return OrchestrationEffectWorkerV2.of({
        awaitWork: outbox.awaitAvailable,
        runOnce,
        runRecoveryOnce: runOnce({ excludeRestartContinuations: true }),
        // Idle workers poll this; a span per poll would bury useful traces.
        nextClaimableAt: Effect.fnUntraced(
          function* (input) {
            return yield* outbox.nextClaimableAt(input);
          },
          Effect.mapError(
            (cause) =>
              new OrchestrationEffectWorkerError({
                operation: "next-claimable",
                cause,
              }),
          ),
        ),
        drain: Effect.fn("EffectWorker.drain")(function* (maxEffects = Number.MAX_SAFE_INTEGER) {
          let completed = 0;
          while (completed < maxEffects && (yield* runOnce())) {
            completed += 1;
          }
          return completed;
        }),
      });
    }),
  );

export const layer = layerWithOptions();

export interface OrchestrationEffectDaemonOptions {
  readonly concurrency?: number;
  readonly livenessPollIntervalMs?: number;
}

// A restart resends every cut run at once, and each start can wait minutes on its provider.
const DEFAULT_EFFECT_WORKER_CONCURRENCY = 16;
const DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS = 30_000;
// A provider request can go unanswered indefinitely. After this wait the slot claims other work
// while the execution keeps its running row (which blocks its own thread) and settles it later.
const EFFECT_WORKER_SLOT_WAIT = Duration.seconds(30);

export const runDaemonWithOptions = (options: OrchestrationEffectDaemonOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* OrchestrationEffectWorkerV2;
      const scope = yield* Effect.scope;
      const requestedConcurrency = options.concurrency ?? DEFAULT_EFFECT_WORKER_CONCURRENCY;
      const concurrency = Number.isFinite(requestedConcurrency)
        ? Math.max(1, Math.floor(requestedConcurrency))
        : DEFAULT_EFFECT_WORKER_CONCURRENCY;
      const requestedLivenessPollIntervalMs =
        options.livenessPollIntervalMs ?? DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      const livenessPollIntervalMs = Number.isFinite(requestedLivenessPollIntervalMs)
        ? Math.max(1, Math.floor(requestedLivenessPollIntervalMs))
        : DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      // Title generations and provider starts can run for minutes; each leaves a worker free
      // until the slot wait lets its worker go.
      const claimLimits =
        concurrency > 1
          ? { maxRunningSlowEffects: concurrency - 1, workerSlotWait: EFFECT_WORKER_SLOT_WAIT }
          : {};
      // Notifications wake promptly; availableAt persists retry timing, and liveness polling recovers missed wakeups.
      const runWorker = Effect.gen(function* () {
        while (true) {
          const attempt = yield* worker.runOnce(claimLimits).pipe(
            Effect.map((worked) => (worked ? ("worked" as const) : ("idle" as const))),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Orchestration effect worker failed", cause).pipe(
                    Effect.as("failed" as const),
                  ),
            ),
            Effect.forkIn(scope),
          );
          const outcome = yield* Fiber.join(attempt).pipe(
            timeoutAwakeOrElse({
              duration: EFFECT_WORKER_SLOT_WAIT,
              orElse: () => Effect.succeed("worked" as const),
            }),
          );
          if (outcome === "worked") {
            yield* Effect.yieldNow;
            continue;
          }
          if (outcome === "failed") {
            // Failed claims can leave overdue rows; cool off instead of rescheduling at the one-millisecond floor.
            yield* Effect.sleep(Duration.millis(Math.min(1_000, livenessPollIntervalMs)));
            continue;
          }

          const nextClaimableAt = yield* worker
            .nextClaimableAt(claimLimits)
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning(
                      "Failed to read the next orchestration effect deadline",
                      cause,
                    ).pipe(Effect.as(Option.none<DateTime.Utc>())),
              ),
            );
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const sleepMs = Option.match(nextClaimableAt, {
            onNone: () => livenessPollIntervalMs,
            onSome: (availableAt) => {
              const untilAvailable = DateTime.toEpochMillis(availableAt) - now;
              return Math.min(livenessPollIntervalMs, untilAvailable > 0 ? untilAvailable : 25);
            },
          });
          yield* Effect.raceFirst(
            worker.awaitWork.pipe(Effect.as("notified" as const)),
            Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as("scheduled" as const)),
          );
        }
      });

      return yield* Effect.all(
        Array.from({ length: concurrency }, () => runWorker),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
    }),
  );

export const runDaemon = runDaemonWithOptions();
