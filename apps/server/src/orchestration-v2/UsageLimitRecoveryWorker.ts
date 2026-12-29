import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AUTH_REFRESH_FAILED_FAILURE_CODE,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { snoozeHoldsStop } from "@t3tools/shared/orchestrationV2ThreadError";
import { canAccountRun } from "@t3tools/shared/serverSettings";
import { AUTH_REFRESH_FAILURE_COOLDOWN_MS } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AccountRouting,
  type AccountRoutingContext,
  accountsWithRoom,
  hasActiveAuthRefreshCooldown,
  isAutoThread,
  type McpSignIns,
  MIN_FAILOVER_WAIT_MS,
  modelWithRoom,
  nextAutoFailoverRoomAt,
  nextCrossProviderRoomAt,
  nextScheduledFallbackFailoverRoomAt,
  readActiveRunCounts,
  readMcpSignIns,
  recoveryReach,
  runLiftsScope,
  nextAccountRoomAt,
  scheduledFallbackFailoverTarget,
} from "./AccountRouting.ts";
import type { DispatchCommand } from "./CommandPolicy.ts";
import { waitingRunId } from "./ResumeEligibility.ts";
import {
  type DispatchRecorder,
  evidenceKey,
  makeDispatchRecorder,
  recordStopDecision,
  recordDispatchFailure,
} from "./StopDecisionEvidence.ts";
import {
  failoverSearch,
  isNullResetZeroWorkFailoverCandidate,
  limitFailoverDecision,
  limitRecoveryCommand,
  type LimitRecoveryTarget,
  limitRecoveryTarget,
  limitResumeNotBeforeMs,
  otherAccountSearch,
  resetCreditResumeCommand,
  scheduledFallbacksFor,
} from "./LimitRecoveryDecision.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { CONTINUE_PROMPT } from "./RestartContinuation.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";

// No event announces a lift (Try again, or a run that got an answer), so a resume waiting on one
// checks again this often.
const LIFT_RECHECK_MS = 60_000;

// Nothing announces that an account's funding check would pass now. Routing remembers a failed one
// for MIN_FAILOVER_WAIT_MS from the moment it asked, a little after the sweep read its clock.
const UNREAD_FUNDING_RECHECK_MS = MIN_FAILOVER_WAIT_MS + LIFT_RECHECK_MS;

// A stop older than this is left to the person, as a lost connection's is.
const MAX_SIGNED_OUT_FAILURE_AGE_MS = 24 * 60 * 60 * 1000;
/** Cap pre-work OAuth refresh failover chains so a fleet-wide outage cannot bounce indefinitely. */
const MAX_AUTH_REFRESH_FAILOVERS = 2;

type SignedOutInput = AccountRoutingContext &
  McpSignIns & {
    readonly thread: ProjectionStore.ProjectionSignedOutCandidate;
  };

function isAuthRefreshFailure(
  thread: Pick<ProjectionStore.ProjectionSignedOutCandidate, "failureCode">,
): boolean {
  return thread.failureCode === AUTH_REFRESH_FAILED_FAILURE_CODE;
}

/** Whether the thread still waits on the account whose login its latest run's failure rejected. */
function waitsOnSignedOutAccount(thread: SignedOutInput["thread"], nowMs: number): boolean {
  return (
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.latestRunProviderInstanceId === thread.providerInstanceId &&
    !snoozeHoldsStop(thread, thread.latestRunId, nowMs)
  );
}

/**
 * The search for another account a thread stopped by a rejected login or a transient OAuth refresh
 * failure could move to, or null when it stays: only before the agent did any work, which a new
 * account would repeat. A rejected login moves while the account reads signed out; a transient
 * OAuth refresh failure moves during its short cooldown without marking the account signed out.
 */
function signedOutSearch({ thread, ...input }: SignedOutInput) {
  if (thread.workDone || !waitsOnSignedOutAccount(thread, input.nowMs)) return null;
  const current = input.providers.find(
    (provider) => provider.instanceId === thread.providerInstanceId,
  );
  if (current === undefined) return null;
  if (isAuthRefreshFailure(thread)) {
    if (thread.authRefreshFailovers >= MAX_AUTH_REFRESH_FAILOVERS) {
      return null;
    }
    const completedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt);
    const withinCooldown =
      input.nowMs - completedAtMs <= AUTH_REFRESH_FAILURE_COOLDOWN_MS ||
      hasActiveAuthRefreshCooldown(current, input.recordedLimits, input.nowMs);
    if (!withinCooldown) return null;
    return {
      ...otherAccountSearch(input, thread, current),
      ...(thread.message.allowUsageReserve === undefined
        ? {}
        : { allowUsageReserve: thread.message.allowUsageReserve }),
      preferEarliestReset: thread.scheduled === true,
    };
  }
  return current.auth.status !== "unauthenticated"
    ? null
    : {
        ...otherAccountSearch(input, thread, current),
        ...(thread.message.allowUsageReserve === undefined
          ? {}
          : { allowUsageReserve: thread.message.allowUsageReserve }),
        preferEarliestReset: thread.scheduled === true,
      };
}

/**
 * The fallback search of a signed-out thread that may fail over: a refresh failure, or a run with
 * scheduled-task fallbacks, can move to them or the workspace's saved fallback. The stopped account
 * is left out whatever the model, since its login is what failed.
 */
function signedOutFallbackInput(input: SignedOutInput) {
  const { thread } = input;
  const search = signedOutSearch(input);
  if (
    search === null ||
    (!isAuthRefreshFailure(thread) && (thread.fallbackModelSelections?.length ?? 0) === 0)
  )
    return null;
  const fallbackModelSelections = [
    ...(thread.fallbackModelSelections ?? []),
    ...(input.settings.fallbackModelSelection == null
      ? []
      : [input.settings.fallbackModelSelection]),
  ];
  if (fallbackModelSelections.length === 0) return null;
  return {
    ...input,
    providers: input.providers.filter(
      (provider) => provider.instanceId !== search.exceptInstanceId,
    ),
    projectId: thread.projectId,
    selection: thread.modelSelection,
    ...(thread.message.allowUsageReserve === undefined
      ? {}
      : { allowUsageReserve: thread.message.allowUsageReserve }),
    ...(thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode }),
    fallbackModelSelections,
  };
}

/**
 * Moves a thread whose run a rejected login or transient OAuth refresh failure stopped before the
 * agent did any work to another account of its driver that can run it, or to a configured fallback
 * selection (as scheduled-fallback failover chooses: plan usage before prepaid credits). The agent
 * never saw the message, so it is sent again with the run's fresh-session choice.
 */
export function signedOutFailoverCommand(input: SignedOutInput): DispatchCommand | null {
  const { thread } = input;
  const search = signedOutSearch(input);
  if (search === null) return null;
  const sameProvider = accountsWithRoom(search).find(
    (account) => account.instanceId !== search.exceptInstanceId,
  );
  const fallbackInput = signedOutFallbackInput(input);
  const modelSelection =
    fallbackInput === null
      ? sameProvider === undefined
        ? undefined
        : {
            ...thread.modelSelection,
            instanceId: sameProvider.instanceId,
            model: sameProvider.model,
          }
      : scheduledFallbackFailoverTarget(fallbackInput, sameProvider);
  if (modelSelection === undefined) return null;
  const authRefresh = isAuthRefreshFailure(thread);
  const id = authRefresh
    ? `${ProjectionStore.AUTH_REFRESH_FAILOVER_MESSAGE_PREFIX}${thread.authRefreshFailovers + 1}:${thread.id}:${thread.latestRunId}:${modelSelection.instanceId}`
    : `signed-out-failover:${thread.id}:${thread.latestRunId}:${modelSelection.instanceId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId: thread.id,
    automaticContinuationOfRunId: thread.latestRunId,
    manualContinuationOfRunId: thread.latestRunId,
    modelSelection,
    ...thread.message,
    ...(thread.freshContext ? { freshContext: true } : {}),
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

const SIGNED_IN_RESUME = "signed-in-resume";

type SignedInResumeInput = SignedOutInput & {
  readonly settings: Pick<ServerSettingsValue, "autoResumeLimitedThreads">;
};

/**
 * Continues a thread a rejected login stopped once a later check reads its account signed in,
 * resending a message the agent did no work on, since it may never have reached the agent. A
 * resume rejected before any work stays for the person: a check cannot see every rejected login.
 */
export function signedInResumeCommand({
  thread,
  ...input
}: SignedInResumeInput): DispatchCommand | null {
  if (
    !input.settings.autoResumeLimitedThreads ||
    !waitsOnSignedOutAccount(thread, input.nowMs) ||
    (!thread.workDone && thread.latestRunUserMessageId.startsWith(`${SIGNED_IN_RESUME}:`))
  )
    return null;
  const account = input.providers.find(
    (provider) => provider.instanceId === thread.providerInstanceId,
  );
  if (
    account === undefined ||
    !canAccountRun(account, input.settings, thread.projectId) ||
    !(Date.parse(account.checkedAt) > DateTime.toEpochMillis(thread.latestRunCompletedAt))
  )
    return null;
  if (
    isAuthRefreshFailure(thread) &&
    (hasActiveAuthRefreshCooldown(account, input.recordedLimits, input.nowMs) ||
      input.nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt) <
        AUTH_REFRESH_FAILURE_COOLDOWN_MS)
  ) {
    return null;
  }
  if (
    thread.message.allowUsageReserve !== undefined &&
    modelWithRoom(account, {
      ...input,
      projectId: thread.projectId,
      model: thread.modelSelection.model,
      allowUsageReserve: thread.message.allowUsageReserve,
    }) === null
  ) {
    return null;
  }
  const id = `${SIGNED_IN_RESUME}:${thread.id}:${thread.latestRunId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId: thread.id,
    automaticContinuationOfRunId: thread.latestRunId,
    manualContinuationOfRunId: thread.latestRunId,
    ...(thread.workDone
      ? {
          text: CONTINUE_PROMPT,
          attachments: [],
          ...(thread.message.allowUsageReserve === undefined
            ? {}
            : { allowUsageReserve: thread.message.allowUsageReserve }),
        }
      : { ...thread.message, ...(thread.freshContext ? { freshContext: true } : {}) }),
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const mcp = yield* ProviderMcp.ProviderMcp;
  const accountRouting = yield* AccountRouting;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  // An account signing in, regaining room, being enabled or having a banked reset redeemed can
  // take a waiting thread.
  yield* forkParked(
    Stream.runForEach(providerRegistry.streamChanges, () =>
      settings.getSettings.pipe(
        Effect.flatMap((current) =>
          current.failoverLimitedThreads ||
          current.autoResumeLimitedThreads ||
          current.redeemUsageResets
            ? due.invalidate
            : Effect.void,
        ),
      ),
    ),
  );
  // Decisions already written, so a stop that looks the same every tick takes no write lock.
  const recentDecisions = new Set<string>();
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    // A lift records no event, so the threads that wait on it are read again here.
    if (yield* accountRouting.releaseAllowedHolds) yield* due.invalidate;
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const switching = preferences.failoverLimitedThreads;
    const resetting = preferences.redeemUsageResets;
    const resuming = preferences.autoResumeLimitedThreads;
    const candidates = yield* projections
      .getLimitRecoveryCandidates({
        now,
        autoResume: resuming,
        snooze: preferences.snoozeLimitedThreads,
        waiting: switching || resetting,
        observeStops: true,
      })
      .pipe(NodeSqliteClient.inBackground);
    const signedOut =
      switching || resuming
        ? yield* projections
            .getSignedOutCandidates({ now, maxAgeMs: MAX_SIGNED_OUT_FAILURE_AGE_MS })
            .pipe(NodeSqliteClient.inBackground)
        : [];
    const canEvaluateCandidate = (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) =>
      !thread.observationOnly || (switching && isNullResetZeroWorkFailoverCandidate(thread));
    const providers =
      candidates.some(canEvaluateCandidate) || signedOut.length > 0
        ? yield* providerRegistry.getProviders
        : null;
    const routing =
      providers === null
        ? null
        : {
            settings: preferences,
            providers,
            activeRuns: switching
              ? yield* readActiveRunCounts(projections.getRunsUnderwayOn, providers).pipe(
                  NodeSqliteClient.inBackground,
                )
              : new Map<ProviderInstanceId, number>(),
            recordedLimits: yield* projections
              .getUsageLimitedProviderInstances(now, runLiftsScope(providers))
              .pipe(NodeSqliteClient.inBackground),
            // A sweep must not start providers, so only the MCP state already loaded counts.
            mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
              settings: preferences,
              providers,
              nowMs,
              mode: "loaded",
            }),
            nowMs,
          };
    const evaluatedCandidates = candidates.filter(canEvaluateCandidate);
    const activeThreads = [...signedOut, ...evaluatedCandidates];
    // Each stopped thread is the requester its prepaid credits are judged for, as at dispatch.
    const creditAccessEntries =
      routing === null
        ? []
        : yield* Effect.forEach(activeThreads, (thread) =>
            accountRouting
              .creditAccess(thread.id)
              .pipe(Effect.map((creditAccess) => [thread.id, creditAccess] as const)),
          );
    const creditAccessByThread = new Map(creditAccessEntries);
    const workspaceFundingByThread =
      routing === null ||
      !switching ||
      accountRouting.workspaceFundingForThreads === undefined ||
      activeThreads.length === 0
        ? new Map()
        : yield* accountRouting.workspaceFundingForThreads({
            threads: [
              ...signedOut.map((thread) => ({
                id: thread.id,
                projectId: thread.projectId,
                worktreePath: thread.worktreePath,
                modelSelection: thread.modelSelection,
                ...(thread.fallbackModelSelections === undefined &&
                preferences.fallbackModelSelection == null
                  ? {}
                  : {
                      fallbackModelSelections: [
                        ...(thread.fallbackModelSelections ?? []),
                        ...(preferences.fallbackModelSelection == null
                          ? []
                          : [preferences.fallbackModelSelection]),
                      ],
                    }),
              })),
              ...evaluatedCandidates.map((thread) => {
                const scheduledFallbacks = scheduledFallbacksFor(thread);
                return {
                  id: thread.id,
                  projectId: thread.projectId,
                  worktreePath: thread.worktreePath,
                  modelSelection: thread.modelSelection,
                  auto: isAutoThread(thread),
                  crossProvider: recoveryReach(thread).kind !== "own_provider",
                  ...(scheduledFallbacks === undefined
                    ? {}
                    : { fallbackModelSelections: scheduledFallbacks }),
                  ...(thread.routingConstraints === undefined
                    ? {}
                    : { routingConstraints: thread.routingConstraints }),
                };
              }),
            ],
            providers: routing.providers,
            settings: routing.settings,
            recordedLimits: routing.recordedLimits,
            nowMs: routing.nowMs,
            creditAccessByThread,
          });
    const routings = new Map(
      routing === null
        ? []
        : creditAccessEntries.map(([threadId, creditAccess]) => {
            const workspaceFundingByModel = workspaceFundingByThread.get(threadId);
            return [
              threadId,
              {
                ...routing,
                creditAccess,
                ...(workspaceFundingByModel === undefined ? {} : { workspaceFundingByModel }),
              },
            ] as const;
          }),
    );
    const routingFor = (thread: { readonly id: ThreadId }) => routings.get(thread.id) ?? null;
    const fundingRecheckAt = (threadId: ThreadId) =>
      [...(routings.get(threadId)?.workspaceFundingByModel?.values() ?? [])].some((byModel) =>
        [...byModel.values()].includes("unknown"),
      )
        ? nowMs + UNREAD_FUNDING_RECHECK_MS
        : Infinity;
    const failoverFor = (thread: { readonly id: ThreadId }) =>
      switching ? routingFor(thread) : null;
    let acted = false;
    let targetRoomAt = Infinity;
    const dispatchContinuation = (
      command: DispatchCommand,
      failureMessage: string,
      recorder?: DispatchRecorder,
    ) =>
      (recorder ? threads.dispatch(command, recorder) : threads.dispatch(command)).pipe(
        Effect.as("dispatched" as const),
        // This exact command was refused on an earlier tick; warning again every tick adds nothing.
        // A snooze the person set meanwhile holds it until the thread wakes.
        Effect.catchTags({
          OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed("refused" as const),
          ThreadManagementProviderInstanceDisabledError: () => Effect.succeed("refused" as const),
          OrchestratorContinuationSnoozedError: () => Effect.succeed("refused" as const),
          OrchestratorRecoveryLimitReachedError: () => Effect.succeed("refused" as const),
          OrchestratorResumeRefusedError: () => Effect.succeed("refused" as const),
          OrchestratorRecoveryDeferredError: (error) =>
            Effect.sync(() => {
              const notBeforeMs =
                error.notBeforeAt === undefined ? NaN : Date.parse(error.notBeforeAt);
              const nextAt =
                Number.isFinite(notBeforeMs) && notBeforeMs > nowMs
                  ? notBeforeMs
                  : nowMs + LIFT_RECHECK_MS;
              targetRoomAt = Math.min(targetRoomAt, nextAt);
              return "refused" as const;
            }),
        }),
        Effect.catchIf(Orchestrator.isStaleDispatchError, () => Effect.succeed("refused" as const)),
        Effect.catchCause((cause) =>
          Effect.logWarning(failureMessage, { threadId: command.threadId, cause }).pipe(
            Effect.as("failed" as const),
          ),
        ),
      );
    for (const thread of signedOut) {
      // Moving needs the account still signed out, resuming it signed in, so at most one applies.
      const failover = failoverFor(thread);
      const routed = routingFor(thread);
      const command =
        (failover === null ? null : signedOutFailoverCommand({ ...failover, thread })) ??
        (routed === null ? null : signedInResumeCommand({ ...routed, thread }));
      if (command === null) {
        if (waitsOnSignedOutAccount(thread, nowMs))
          targetRoomAt = Math.min(targetRoomAt, fundingRecheckAt(thread.id));
        if (isAuthRefreshFailure(thread) && resuming && waitsOnSignedOutAccount(thread, nowMs)) {
          const cooldownEnd =
            DateTime.toEpochMillis(thread.latestRunCompletedAt) + AUTH_REFRESH_FAILURE_COOLDOWN_MS;
          if (cooldownEnd > nowMs) targetRoomAt = Math.min(targetRoomAt, cooldownEnd);
        }
        continue;
      }
      const outcome = yield* dispatchContinuation(
        command,
        "orchestration-v2.signed-out-recovery.dispatch-failed",
      );
      if (outcome !== "refused") acted = true;
    }
    for (const thread of candidates) {
      const routed = routingFor(thread);
      if (thread.latestRunId === null) continue;
      if (!canEvaluateCandidate(thread)) {
        yield* recordStopDecision(
          {
            source: thread.latestRunId,
            heldAttempt: undefined,
            command: null,
            nowMs,
            evidence: {
              reason: switching ? "no_actionable_reset" : "switching_disabled",
              candidates: [],
              omitted: 0,
              selected: null,
            },
          },
          { recent: recentDecisions },
        );
        continue;
      }
      if (routed === null) continue;
      // Another account with room comes first: it costs no banked credit.
      const decision = limitFailoverDecision({ ...routed, thread }, switching);
      const continuation = decision.command ?? resetCreditResumeCommand({ ...routed, thread });
      const source = thread.latestRunId;
      const fallbackEvidence =
        thread.observationOnly && decision.evidence.reason === "search_not_applicable"
          ? {
              reason: "no_actionable_reset" as const,
              candidates: [],
              omitted: 0,
              selected: null,
            }
          : decision.evidence;
      const record = (command: DispatchCommand | null, evidence = fallbackEvidence) =>
        recordStopDecision(
          { source, heldAttempt: thread.heldAttemptId, command, evidence, nowMs },
          { recent: recentDecisions },
        );
      const dispatchRecorded = Effect.fnUntraced(function* (
        command: DispatchCommand,
        evidence: typeof decision.evidence,
        message: string,
      ) {
        const sql = yield* SqlClient.SqlClient;
        const recorder = makeDispatchRecorder(
          { source, heldAttempt: thread.heldAttemptId, command, evidence, nowMs },
          sql,
        );
        const outcome = yield* dispatchContinuation(command, message, recorder);
        // Thread management routes before recording; a dispatch that failed earlier still leaves one.
        const decisionKey = recorder.decisionKey() ?? (yield* record(command, evidence));
        if (outcome !== "dispatched" && decisionKey !== undefined)
          yield* recordDispatchFailure(decisionKey, outcome);
        return outcome;
      });
      const resetEvidence = (
        command: DispatchCommand,
        reason: "reset_credit_room" | "reset_elapsed" | "early_resume_room",
      ) => {
        const selected =
          reason === "reset_elapsed"
            ? null
            : evidenceKey(command.modelSelection?.instanceId ?? thread.providerInstanceId);
        return {
          reason,
          selected,
          candidates: selected === null ? [] : [{ id: selected, reason: "eligible" as const }],
          omitted: 0,
          failover: decision.evidence,
        };
      };
      if (continuation !== null) {
        const outcome = yield* dispatchRecorded(
          continuation,
          decision.command === null
            ? resetEvidence(continuation, "reset_credit_room")
            : decision.evidence,
          "orchestration-v2.limit-continuation.dispatch-failed",
        );
        // A refused command stays refused, so only a dispatch or a failed attempt re-checks next tick.
        if (outcome !== "refused") acted = true;
        if (outcome === "dispatched") continue;
        // A refused or failed one falls through, so the stop still arms its reset-time resume.
      }
      const target = limitRecoveryTarget({ ...routed, thread });
      const recover = (room: LimitRecoveryTarget | null) =>
        limitRecoveryCommand(
          thread,
          preferences.autoResumeLimitedThreads,
          nowMs,
          preferences.snoozeLimitedThreads,
          room,
        );
      const command = recover(target);
      if (continuation === null && command?.type !== "message.dispatch") yield* record(null);
      if (command === null) {
        // The backoff past a reset has no event to end it, so the sweep wakes for it.
        if (
          waitingRunId(thread, nowMs) !== null &&
          thread.limitRecovery?.autoResume &&
          Date.parse(thread.usageLimitResetAt ?? "") <= nowMs &&
          limitResumeNotBeforeMs(thread) > nowMs
        )
          targetRoomAt = Math.min(targetRoomAt, limitResumeNotBeforeMs(thread));
        // A resume that waits only for room on its target checks again when that room comes.
        if (
          target !== null &&
          target.roomAtMs > nowMs &&
          recover({ ...target, roomAtMs: nowMs }) !== null
        )
          targetRoomAt = Math.min(
            targetRoomAt,
            Number.isFinite(target.roomAtMs) ? target.roomAtMs : nowMs + LIFT_RECHECK_MS,
          );
        if (waitingRunId(thread, nowMs) !== null)
          targetRoomAt = Math.min(targetRoomAt, fundingRecheckAt(thread.id));
        const nextFailoverRoomAt = isAutoThread(thread)
          ? nextAutoFailoverRoomAt
          : recoveryReach(thread).kind === "any_provider"
            ? nextCrossProviderRoomAt
            : null;
        if (switching && nextFailoverRoomAt !== null && waitingRunId(thread, nowMs) !== null) {
          const nextRoom = nextFailoverRoomAt({
            ...routed,
            projectId: thread.projectId,
            selection: thread.modelSelection,
            ...(thread.allowUsageReserve === undefined
              ? {}
              : { allowUsageReserve: thread.allowUsageReserve }),
            ...(thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode }),
            routingConstraints: thread.routingConstraints,
            ownProviderOnly: recoveryReach(thread).kind === "own_provider",
          });
          if (nextRoom !== null && nextRoom > nowMs) {
            targetRoomAt = Math.min(targetRoomAt, nextRoom);
          }
        }
        const scheduledFallbacks = scheduledFallbacksFor(thread);
        if (switching && scheduledFallbacks !== undefined && waitingRunId(thread, nowMs) !== null) {
          const nextFallbackRoom = nextScheduledFallbackFailoverRoomAt({
            ...routed,
            projectId: thread.projectId,
            selection: thread.modelSelection,
            ...(thread.allowUsageReserve === undefined
              ? {}
              : { allowUsageReserve: thread.allowUsageReserve }),
            ...(thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode }),
            fallbackModelSelections: scheduledFallbacks,
          });
          if (nextFallbackRoom !== null && nextFallbackRoom > nowMs) {
            targetRoomAt = Math.min(targetRoomAt, nextFallbackRoom);
          }
        }
        continue;
      }
      if (command.type === "thread.limit-recovery.arm") {
        acted = true;
        yield* orchestrator.autoArmLimitRecovery(command).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
      } else {
        const outcome = yield* dispatchRecorded(
          command,
          resetEvidence(
            command,
            command.modelSelection === undefined ? "reset_elapsed" : "early_resume_room",
          ),
          "orchestration-v2.limit-recovery.dispatch-failed",
        );
        if (outcome !== "refused") acted = true;
      }
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections
      .getLimitRecoveryWakeAt(now, { waiting: switching || resetting })
      .pipe(NodeSqliteClient.inBackground);
    // A waiting or signed-out thread can move to another account the moment its limit ends.
    const searches = [
      ...candidates.map((thread) => {
        const failover = failoverFor(thread);
        return failover === null ? null : failoverSearch({ ...failover, thread });
      }),
      ...signedOut.map((thread) => {
        const failover = failoverFor(thread);
        return failover === null ? null : signedOutSearch({ ...failover, thread });
      }),
    ];
    // A signed-out thread that falls back to another provider moves once a fallback account frees.
    const fallbackRoomAts = signedOut.map((thread) => {
      const failover = failoverFor(thread);
      const fallbackInput =
        failover === null ? null : signedOutFallbackInput({ ...failover, thread });
      return fallbackInput === null ? null : nextScheduledFallbackFailoverRoomAt(fallbackInput);
    });
    const accountRoomAt = Math.min(
      ...[
        ...searches.map((search) => (search === null ? null : nextAccountRoomAt(search))),
        ...fallbackRoomAts,
      ].flatMap((at) => (at === null ? [] : [at])),
    );
    yield* due.record(
      readVersion,
      Math.min(wakeAt ?? Infinity, accountRoomAt, targetRoomAt),
      nowMs,
    );
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
