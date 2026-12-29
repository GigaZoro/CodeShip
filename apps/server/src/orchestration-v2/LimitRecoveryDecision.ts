import {
  CommandId,
  MessageId,
  type RunId,
  type ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderInstanceBackgroundAllowed,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { resolveSelectableModel } from "@t3tools/shared/model";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { usageHoldMs } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import {
  type AccountEligibility,
  type AccountRoutingContext,
  accountsWithRoom,
  autoLimitFailoverTarget,
  failoverLimitedLaunch,
  isAutoThread,
  type McpSignIns,
  MIN_FAILOVER_WAIT_MS,
  modelWithRoom,
  recoveryReach,
  recoveryRoomAt,
  routeAccount,
  scheduledFallbackFailoverTarget,
} from "./AccountRouting.ts";
import type { DispatchCommand } from "./CommandPolicy.ts";
import { hashUnit } from "./NetworkRecoveryPlan.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import { continuationSource } from "./RestartBackgroundNote.ts";
import { waitingRunId } from "./ResumeEligibility.ts";
import { boundedCandidates, evidenceKey } from "./StopDecisionEvidence.ts";

// How a thread stopped by a usage limit continues. The recovery sweep acts on these decisions, and
// the queue asks the same ones before it starts work behind such a stop: when it judged by rules of
// its own, both waited for the other (AB#14880).

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

// A resume that hits a usage limit again waits this much longer past the reset each time, so a
// provider that keeps reporting a near reset cannot be hammered. The cap bounds the wait.
const RESUME_BACKOFF_BASE_MS = 30_000;
const RESUME_BACKOFF_CAP_MS = 30 * 60_000;

/**
 * Full-jitter backoff after `failures` resumes in a row hit a limit again, derived from the stop so
 * every sweep reads the same instant: a random draw would move the due time each tick.
 */
export function resumeBackoffMs(failures: number, seed: string): number {
  if (failures <= 0) return 0;
  const ceiling = Math.min(RESUME_BACKOFF_CAP_MS, RESUME_BACKOFF_BASE_MS * 2 ** (failures - 1));
  return Math.floor(hashUnit(seed) * ceiling);
}

/** The first instant the reset-time resume may run: the reset, plus the backoff its failed resumes earned. */
export function limitResumeNotBeforeMs(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "id" | "latestRunId" | "usageLimitResetAt" | "latestRunResumeDepth"
  >,
): number {
  const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
  return (
    resetMs +
    resumeBackoffMs(
      thread.latestRunResumeDepth ?? 0,
      `${thread.id}:${thread.latestRunId}:${thread.usageLimitResetAt}`,
    )
  );
}

type ArmCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "thread.limit-recovery.arm" }
>;

/** Where the thread's next turn runs, and when it has room there (see `recoveryRoomAt`). */
export interface LimitRecoveryTarget {
  readonly selection: ModelSelection;
  readonly roomAtMs: number;
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  target: LimitRecoveryTarget | null = null,
): ArmCommand | DispatchCommand | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  // The resume refuses a thread moved to another account since its stop, so none is promised either.
  if (
    thread.latestRunProviderInstanceId != null &&
    thread.latestRunProviderInstanceId !== thread.providerInstanceId
  )
    return null;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.limit-recovery.arm",
      // A switch to another account clears the recovery; the way back must be able to arm it again.
      commandId: CommandId.make(
        `limit-arm:${identity}:${DateTime.toEpochMillis(thread.updatedAt)}`,
      ),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        // Settings never turn auto-resume off on the person's behalf; leaving it out keeps it unset.
        ...(autoResume ? { autoResume } : {}),
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  // Before the reset, the next turn may still run where it has room: on a model or account the
  // limit does not hold, or where it stopped once the hold there lifted.
  const early = resetMs > nowMs ? target : null;
  if (
    !recovery.autoResume ||
    (resetMs > nowMs && (early === null || early.roomAtMs > nowMs)) ||
    // Resumes that hit the limit again back off past the reset instead of retrying on it.
    (early === null && nowMs < limitResumeNotBeforeMs(thread)) ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  // The target is part of an early resume's id, so a refused one does not block the reset's.
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}${
    early === null ? "" : `:${early.selection.instanceId}:${early.selection.model}`
  }`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    ...(early === null ? {} : { modelSelection: early.selection }),
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    ...(thread.allowUsageReserve === undefined
      ? {}
      : { allowUsageReserve: thread.allowUsageReserve }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

/** One limited thread with everything its recovery is decided from. */
export type LimitRecoveryInput = AccountRoutingContext &
  McpSignIns & {
    readonly settings: Pick<ServerSettingsValue, "redeemUsageResets">;
    readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
  };

/**
 * Where a limited thread's next turn runs, and when it has room there. Null when that account
 * cannot run it.
 */
export function limitRecoveryTarget({
  thread,
  ...input
}: LimitRecoveryInput): LimitRecoveryTarget | null {
  if (thread.latestRunProviderInstanceId == null || thread.latestRunModel == null) return null;
  const routingInput = {
    ...input,
    ...(thread.allowUsageReserve === undefined
      ? {}
      : { allowUsageReserve: thread.allowUsageReserve }),
  };
  const selection = routeAccount({
    ...routingInput,
    selection: thread.modelSelection,
    projectId: thread.projectId,
    currentInstanceId: thread.providerInstanceId,
  });
  // Another account is account switching's move, so a reset minutes away is waited out here too.
  if (
    selection.instanceId !== thread.latestRunProviderInstanceId &&
    (!isProviderInstanceBackgroundAllowed(input.settings, selection.instanceId) ||
      !(Date.parse(thread.usageLimitResetAt ?? "") > input.nowMs + MIN_FAILOVER_WAIT_MS))
  )
    return null;
  const roomAtMs = recoveryRoomAt({
    ...routingInput,
    selection,
    projectId: thread.projectId,
    stopped: { instanceId: thread.latestRunProviderInstanceId, model: thread.latestRunModel },
  });
  return roomAtMs === null ? null : { selection, roomAtMs };
}

const LIMIT_RESET_RESUME: ProjectionStore.LimitContinuationKind = "limit-reset-resume";

/**
 * Continues a limited thread's run, restarting it when its provider holds it, optionally on another
 * account.
 */
function continueLimitedRun(
  kind: ProjectionStore.LimitContinuationKind,
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  runId: RunId,
  target?: ModelSelection,
): DispatchCommand {
  const heldAttemptId = thread.status === "running" ? thread.heldAttemptId : undefined;
  // A held run keeps its id across restarts, so its attempt tells each hold apart. The target is
  // part of the id so a refused switch does not block trying another account.
  const stoppedModel = thread.latestRunModel ?? thread.modelSelection.model;
  const sameAccountModelSwitch =
    target !== undefined &&
    target.instanceId === thread.providerInstanceId &&
    target.model !== stoppedModel
      ? target.model
      : undefined;
  const identity = [thread.id, runId, heldAttemptId, target?.instanceId, sameAccountModelSwitch]
    .filter((part) => part !== undefined)
    .join(":");
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`${kind}:${identity}`),
    messageId: MessageId.make(`${kind}:${identity}`),
    threadId: thread.id,
    automaticContinuationOfRunId: runId,
    // A stopped run reuses the manual resume guard: it must still be the thread's latest.
    ...(heldAttemptId === undefined
      ? { manualContinuationOfRunId: runId }
      : { expectedHeldAttemptId: heldAttemptId }),
    ...(target === undefined ? {} : { modelSelection: target }),
    ...(thread.allowUsageReserve === undefined
      ? {}
      : { allowUsageReserve: thread.allowUsageReserve }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode:
      heldAttemptId === undefined
        ? { type: "start_immediately" }
        : { type: "restart_active", targetRunId: runId },
    createdBy: "user",
    creationSource: "server",
  };
}

/** The search for another account of `current`'s driver that could run the thread's next turn. */
export function otherAccountSearch<Input extends AccountRoutingContext & McpSignIns>(
  input: Input,
  thread: Pick<ProjectionStore.ProjectionSignedOutCandidate, "projectId" | "modelSelection">,
  current: Input["providers"][number],
) {
  return {
    ...input,
    background: true,
    funding: "recovery" as const,
    driver: current.driver,
    projectId: thread.projectId,
    model: thread.modelSelection.model,
    exceptInstanceId: current.instanceId,
  };
}

export function isNullResetZeroWorkFailoverCandidate(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "status" | "lastErrorClass" | "usageLimitResetAt" | "latestRunWorkDone"
  >,
): boolean {
  return (
    thread.status === "failed" &&
    thread.lastErrorClass === "usage_limit" &&
    thread.usageLimitResetAt == null &&
    thread.latestRunWorkDone === false
  );
}

export function scheduledFallbacksFor(
  thread: Pick<ProjectionStore.ProjectionLimitRecoveryCandidate, "scheduledFallbacks">,
): ReadonlyArray<ModelSelection> | undefined {
  return thread.scheduledFallbacks?.workDone === false
    ? thread.scheduledFallbacks.selections
    : undefined;
}

/** The search for another account of its driver that a limited thread could move to, or null when it stays. */
export function failoverSearch({ thread, ...input }: LimitRecoveryInput) {
  const runId = waitingRunId(thread, input.nowMs);
  if (runId === null) return null;
  const current = input.providers.find(
    (provider) => provider.instanceId === thread.providerInstanceId,
  );
  if (current === undefined) return null;
  const limitEndMs =
    thread.usageLimitResetAt != null
      ? Date.parse(thread.usageLimitResetAt)
      : isNullResetZeroWorkFailoverCandidate(thread)
        ? DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) +
          usageHoldMs(current.usageLimits)
        : NaN;
  // A reset minutes away is cheaper to wait out; an expired hold or reset is not failover's job.
  if (!(limitEndMs > input.nowMs + MIN_FAILOVER_WAIT_MS)) return null;
  return {
    ...otherAccountSearch(input, thread, current),
    ...(thread.allowUsageReserve === undefined
      ? {}
      : { allowUsageReserve: thread.allowUsageReserve }),
    ...(scheduledFallbacksFor(thread) !== undefined ? { preferEarliestReset: true } : {}),
    runId,
  };
}

/**
 * Moves a thread stopped or held by a usage limit to an account of its driver with plan usage left,
 * else to another provider's plan usage (a zero-work scheduled run: its saved fallbacks), else to
 * prepaid credits. `limitReach` says which of these the thread may use.
 */
export function limitFailoverCommand(input: LimitRecoveryInput): DispatchCommand | null {
  return limitFailoverDecision(input).command;
}

export function limitFailoverDecision(input: LimitRecoveryInput, switching = true) {
  const search = switching ? failoverSearch(input) : null;
  const candidateReasons = new Map<string, AccountEligibility | "source_account">();
  const observe = (instanceId: ProviderInstanceId, reason: AccountEligibility) => {
    candidateReasons.set(
      evidenceKey(instanceId),
      instanceId === input.thread.providerInstanceId ? "source_account" : reason,
    );
  };
  const observeFallback = (instanceId: ProviderInstanceId, reason: AccountEligibility) => {
    if (instanceId === input.thread.providerInstanceId) return;
    const id = evidenceKey(instanceId);
    const existing = candidateReasons.get(id);
    if (
      existing === undefined ||
      existing === "driver_pinned" ||
      reason === "eligible" ||
      (existing === "account_unavailable" && reason === "usage_limited")
    ) {
      candidateReasons.set(id, reason);
    }
  };
  const autoThread = isAutoThread(input.thread);
  const reach = recoveryReach(input.thread);
  const sameProvider =
    search === null || autoThread
      ? undefined
      : accountsWithRoom(search, observe).find(
          (account) => account.instanceId !== search.exceptInstanceId,
        );
  const namedTarget = (): ModelSelection | undefined => {
    const { thread } = input;
    if (sameProvider?.onCredits !== false && reach.kind === "any_provider") {
      const route = failoverLimitedLaunch(
        {
          ...input,
          projectId: thread.projectId,
          selection: thread.modelSelection,
          ...(thread.allowUsageReserve === undefined
            ? {}
            : { allowUsageReserve: thread.allowUsageReserve }),
          recheck: {
            threadLimited: false,
            staysOnAccount: false,
            runtimeMode: thread.runtimeMode,
            reach,
          },
        },
        observeFallback,
      );
      if (route.failover !== null) return route.selection;
    }
    return (
      sameProvider && {
        ...thread.modelSelection,
        instanceId: sameProvider.instanceId,
        model: sameProvider.model,
      }
    );
  };
  const scheduledFallbacks = scheduledFallbacksFor(input.thread);
  const target: ModelSelection | undefined =
    search === null
      ? undefined
      : autoThread
        ? autoLimitFailoverTarget(
            {
              ...input,
              projectId: input.thread.projectId,
              selection: input.thread.modelSelection,
              ...(input.thread.allowUsageReserve === undefined
                ? {}
                : { allowUsageReserve: input.thread.allowUsageReserve }),
              ...(input.thread.runtimeMode === undefined
                ? {}
                : { runtimeMode: input.thread.runtimeMode }),
              ...(scheduledFallbacks === undefined
                ? {}
                : { fallbackModelSelections: scheduledFallbacks, scheduled: true }),
              routingConstraints: input.thread.routingConstraints,
              ownProviderOnly: reach.kind === "own_provider",
            },
            (instanceId, reason) => {
              if (instanceId === input.thread.providerInstanceId) {
                candidateReasons.set(evidenceKey(instanceId), "source_account");
              } else {
                observeFallback(instanceId, reason);
              }
            },
          )
        : reach.kind === "saved_fallbacks"
          ? scheduledFallbackFailoverTarget(
              {
                ...input,
                projectId: input.thread.projectId,
                selection: input.thread.modelSelection,
                ...(input.thread.allowUsageReserve === undefined
                  ? {}
                  : { allowUsageReserve: input.thread.allowUsageReserve }),
                ...(input.thread.runtimeMode === undefined
                  ? {}
                  : { runtimeMode: input.thread.runtimeMode }),
                fallbackModelSelections: reach.selections,
              },
              sameProvider,
              observeFallback,
            )
          : namedTarget();
  const candidates = Array.from(candidateReasons, ([id, reason]) => ({ id, reason }));
  const command =
    search === null || target === undefined
      ? null
      : continueLimitedRun("limit-failover", input.thread, search.runId, target);
  const reason = !switching
    ? "switching_disabled"
    : search === null
      ? "search_not_applicable"
      : target !== undefined
        ? "selected"
        : "no_eligible_account";
  return {
    command,
    evidence: {
      reason,
      ...boundedCandidates(candidates, target ? evidenceKey(target.instanceId) : null),
      selected: target === undefined ? null : evidenceKey(target.instanceId),
    },
  };
}

/** The waiting thread's own account and run, when this machine redeems banked usage resets. */
function resetCreditAccount({ thread, ...input }: LimitRecoveryInput) {
  const runId = waitingRunId(thread, input.nowMs);
  if (runId === null || !input.settings.redeemUsageResets) return null;
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === thread.providerInstanceId,
  );
  return provider === undefined ? null : { provider, runId };
}

/**
 * Continues a limited thread on its own account once that account has room again before the
 * reset, as after a redeemed banked reset, when this machine redeems them. A reset-credit resume
 * that hits a usage limit again on the same account and model without doing work stops here, so a
 * model-locked account cannot loop.
 */
export function resetCreditResumeCommand(input: LimitRecoveryInput): DispatchCommand | null {
  const { thread } = input;
  const account = resetCreditAccount(input);
  if (account === null) return null;
  const model = modelWithRoom(account.provider, {
    ...input,
    projectId: thread.projectId,
    model: thread.modelSelection.model,
    ...(thread.allowUsageReserve === undefined
      ? {}
      : { allowUsageReserve: thread.allowUsageReserve }),
  });
  if (model === null) return null;
  if (
    !thread.latestRunWorkDone &&
    thread.latestRunUserMessageId?.startsWith(`${LIMIT_RESET_RESUME}:`)
  ) {
    const latestRunModel =
      thread.latestRunModel == null
        ? null
        : (resolveSelectableModel(
            account.provider.driver,
            thread.latestRunModel,
            account.provider.models,
          ) ?? thread.latestRunModel);
    if (latestRunModel === null || latestRunModel === model) return null;
  }
  return continueLimitedRun(LIMIT_RESET_RESUME, thread, account.runId);
}

/**
 * The command that arms or sends this run's reset-time resume once the reset, its backoff and any
 * snooze have passed; null when nothing will resume it then.
 */
export function resetResumeCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  nowMs: number,
): ArmCommand | DispatchCommand | null {
  const snoozedUntilMs =
    thread.snoozedUntil == null ? 0 : DateTime.toEpochMillis(thread.snoozedUntil);
  return limitRecoveryCommand(
    thread,
    true,
    Math.max(nowMs, limitResumeNotBeforeMs(thread), snoozedUntilMs),
  );
}

/**
 * The commands the sweep would send to continue this limited run now, or within minutes at its
 * reset. While one of them can still succeed, queued work must leave the turn to it; behind any
 * other stop it may start on an account with room.
 */
export function limitedRunRecoveryCommands(
  input: LimitRecoveryInput,
): ReadonlyArray<ArmCommand | DispatchCommand> {
  const { thread, nowMs } = input;
  const soonMs = nowMs + MIN_FAILOVER_WAIT_MS;
  // A snooze that ends with the wait does not put the resume off.
  if (waitingRunId(thread, soonMs) === null) return [];
  if (Date.parse(thread.usageLimitResetAt ?? "") <= soonMs) {
    const resume = resetResumeCommand(thread, nowMs);
    return resume === null ? [] : [resume];
  }
  const target = limitRecoveryTarget(input);
  return [
    limitFailoverCommand(input),
    resetCreditResumeCommand(input),
    target !== null && target.roomAtMs <= nowMs
      ? limitRecoveryCommand(thread, true, nowMs, false, target)
      : null,
  ].filter((command) => command !== null);
}

/**
 * The provider's latest run stopped on its usage limit and nothing ran after it.
 * With `now` (automatic starts), a run on another provider since does not lift
 * a reported reset still in the future; an unknown reset is lifted, as transient 429s are.
 */
export function usageLimitHoldsQueue(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerSessions">,
  providerInstanceId: ModelSelection["instanceId"],
  now?: DateTime.Utc,
): boolean {
  let latestSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  for (const session of projection.providerSessions) {
    if (
      session.providerInstanceId === providerInstanceId &&
      (latestSession === undefined ||
        DateTime.isGreaterThan(session.updatedAt, latestSession.updatedAt))
    ) {
      latestSession = session;
    }
  }
  const limited = usageLimitBlockedRun(
    projection.runs.filter((run) => run.providerInstanceId === providerInstanceId),
    projection.turnItems,
    latestSession?.lastError ?? null,
  );
  if (limited === null) return false;
  if (latestExecutedRun(projection.runs)?.id === limited.id) return true;
  if (now === undefined) return false;
  const resetAt = latestRootProviderFailure(limited, projection.turnItems)?.resetAt;
  return resetAt != null && Date.parse(resetAt) > DateTime.toEpochMillis(now);
}

/**
 * Automatic work waits for the turn a usage limit stopped, whatever account its message names:
 * starting it anywhere would drop the claim recovery has on that turn. A task's next occurrence
 * replaces its own stopped run instead, which recovery then skips. With automatic recovery off,
 * nothing would start the waiting work again.
 */
export function limitedTurnGoesFirst(
  projection: Parameters<typeof usageLimitHoldsQueue>[0] &
    Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  scheduledTaskId: ScheduledTaskId | undefined,
  settings: Pick<ServerSettingsValue, "autoResumeLimitedThreads">,
): boolean {
  const stopped = latestExecutedRun(projection.runs);
  if (
    !settings.autoResumeLimitedThreads ||
    stopped?.status !== "failed" ||
    stopped.providerInstanceId !== projection.thread.providerInstanceId ||
    !usageLimitHoldsQueue(projection, stopped.providerInstanceId)
  )
    return false;
  if (scheduledTaskId === undefined) return true;
  const { userMessageId } = continuationSource(stopped, projection);
  return (
    projection.messages.find((message) => message.id === userMessageId)?.scheduledTaskId !==
    scheduledTaskId
  );
}
