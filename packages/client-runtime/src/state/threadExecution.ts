import { markedTextEnglish } from "../errors/translatable.ts";
import { markMessage } from "@t3tools/shared/markedMessage";
import { msg, t, tn, type Message } from "@t3tools/shared/i18n";
import {
  isContinuableFailure,
  latestExecutedRun,
  latestRootProviderFailure,
  latestRootProviderFailureItem,
  latestUnheldRun,
  runDidWork,
  threadErrorSummary,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  AUTHENTICATION_FAILED_FAILURE_CODE,
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  latestProviderTurnForAttempt,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2Subagent,
  type OrchestrationV2ProviderSession,
  type ProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderModel,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2UndeliveredResultKind,
  type OrchestrationV2UndeliveredResultSummary,
  orchestrationV2RunWorkStartedAt,
  REASONING_EFFORT_OPTION_IDS,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  backgroundTaskHoldsCompletion,
  backgroundWorkTaskKey,
  resolvePendingBackgroundItem,
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  deriveUndeliveredDelegatedResults,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentLabel,
  getProviderOptionStatedValue,
  resolveSelectableModel,
  withLegacyOptionSelections,
} from "@t3tools/shared/model";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as DateTime from "effect/DateTime";

import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
  type ThreadRunSummary,
  type ThreadRuntimeSummary,
  type ThreadStructure,
  type ThreadStructureRuntime,
  type ThreadStructureTurnItem,
} from "./models.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import {
  pendingTaskSubagent,
  resolveSubagentStopTarget,
  type SubagentStopTarget,
} from "./subagentRuntime.ts";
import { commandDisplayText } from "../work-log/commandLabel.ts";
import { formatSubagentDisplayTitle } from "./subagentDisplay.ts";

const ACTIVITY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const INTERRUPTIBLE_RUN_STATUSES = new Set(["preparing", "starting", "running"]);
// Preparing runs show their workspace setup instead.
const PROVIDER_STARTING_RUN_STATUSES = new Set(["starting", "running"]);

const EMPTY_EXTENSION_STATUSES: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]> =
  [];

/** Only the selected provider's current session can supply transient extension status. */
export function deriveProviderExtensionStatuses(
  projection:
    | (Pick<ThreadStructure, "thread"> & {
        readonly providerThreads: ReadonlyArray<
          Pick<
            ThreadStructure["providerThreads"][number],
            "id" | "providerSessionId" | "providerInstanceId"
          >
        >;
        readonly providerSessions: ReadonlyArray<
          Pick<
            OrchestrationV2ProviderSession,
            "id" | "providerInstanceId" | "status" | "extensionStatuses"
          >
        >;
      })
    | null,
) {
  if (projection === null) return EMPTY_EXTENSION_STATUSES;
  const instanceId = projection.thread.modelSelection.instanceId;
  const activeThread = projection.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  if (activeThread !== undefined && activeThread.providerInstanceId !== instanceId)
    return EMPTY_EXTENSION_STATUSES;
  const session = projection.providerSessions.findLast(
    (session) =>
      session.providerInstanceId === instanceId &&
      (activeThread === undefined || session.id === activeThread.providerSessionId),
  );
  return session === undefined || session.status === "stopped"
    ? EMPTY_EXTENSION_STATUSES
    : (session.extensionStatuses ?? EMPTY_EXTENSION_STATUSES);
}

function latestMatchingRun(
  projection: ThreadStructure,
  predicate: (run: OrchestrationV2ThreadProjection["runs"][number]) => boolean,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  return projection.runs.reduce<OrchestrationV2ThreadProjection["runs"][number] | null>(
    (latest, candidate) =>
      predicate(candidate) && (latest === null || candidate.ordinal > latest.ordinal)
        ? candidate
        : latest,
    null,
  );
}

// Phases a provider can report while it prepares a turn; an unknown one keeps the plain label.
function providerStartingPhase(phase: string | undefined, provider: string) {
  switch (phase) {
    case "plugins":
      return markMessage(msg("Loading {provider} plugins"), { provider });
    case "mcp":
      return markMessage(msg("Starting {provider} MCP servers"), { provider });
    case "hooks":
      return markMessage(msg("Loading {provider} hooks"), { provider });
    case "skills":
      return markMessage(msg("Loading {provider} rules and skills"), { provider });
    case "resume":
      return markMessage(msg("Resuming {provider} session"), { provider });
    case "connecting":
      return markMessage(msg("Connecting to {provider}"), { provider });
    default:
      return markMessage(msg("Starting {provider}"), { provider });
  }
}

/** The instances a client knows, so a run names its provider before the provider session exists. */
export type ProviderDrivers = ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>;

/** A provider that has not produced output yet: its logo, and the step it reports. */
export function presentProviderStarting(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind | undefined;
  readonly phase?: string | undefined;
}): Pick<
  ThreadRunSummary,
  "providerStartingLabel" | "providerStartingLabelMsg" | "providerStarting"
> {
  const name = input.driver === undefined ? undefined : PROVIDER_DISPLAY_NAMES[input.driver];
  const label = name === undefined ? msg("Starting") : providerStartingPhase(input.phase, name);
  return {
    providerStartingLabel: markedTextEnglish([label]),
    providerStartingLabelMsg: label,
    ...(input.driver === undefined
      ? {}
      : { providerStarting: { instanceId: input.instanceId, driver: input.driver } }),
  };
}

// A session shared by several threads names the one thread its phase describes.
function startupPhaseFor(
  projection: ThreadStructure,
  session: OrchestrationV2ProviderSession | undefined,
) {
  return session?.startupPhaseThreadId === undefined ||
    session.startupPhaseThreadId === projection.thread.id
    ? session?.startupPhase
    : undefined;
}

function providerStarting(
  run: OrchestrationV2ThreadProjection["runs"][number],
  session: OrchestrationV2ProviderSession | undefined,
  phase: string | undefined,
  providers: ProviderDrivers | undefined,
) {
  return presentProviderStarting({
    instanceId: run.providerInstanceId,
    driver:
      session?.driver ??
      providers?.find((provider) => provider.instanceId === run.providerInstanceId)?.driver,
    phase,
  });
}

// A phase only describes a run that has not answered yet.
function runHasProviderOutput(projection: ThreadStructure, runId: RunId) {
  return projection.turnItems.some(
    (item) => item.runId === runId && item.providerTurnId !== null && item.type !== "user_message",
  );
}

function summarizeThreadRun(
  projection: ThreadStructure,
  run: OrchestrationV2ThreadProjection["runs"][number],
  providers?: ProviderDrivers,
): ThreadRunSummary {
  const turnStatus = ACTIVITY_RUN_STATUSES.has(run.status)
    ? latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.status
    : undefined;
  const session = projection.providerSessions.findLast(
    (candidate) => candidate.providerInstanceId === run.providerInstanceId,
  );
  const phase = startupPhaseFor(projection, session);
  return {
    runId: run.id,
    status: run.status,
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
    assistantMessageId:
      projection.messages.findLast(
        (message) => message.runId === run.id && message.role === "assistant",
      )?.id ?? null,
    // A run counts as running before its provider opens; until a turn appears,
    // the provider can still be launching for minutes. Some providers keep
    // preparing after their turn opens and report that step until the first output.
    ...(turnStatus === undefined
      ? PROVIDER_STARTING_RUN_STATUSES.has(run.status)
        ? providerStarting(run, session, phase, providers)
        : {}
      : turnStatus === "pending" || turnStatus === "running"
        ? phase === undefined || runHasProviderOutput(projection, run.id)
          ? {}
          : providerStarting(run, session, phase, providers)
        : { turnEnded: true }),
    ...(run.sourcePlanRef === undefined ? {} : { sourcePlanRef: run.sourcePlanRef }),
  };
}

function presentedUsageLimitRun(
  projection: ThreadStructure,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  const providerSession = projection.providerSessions.findLast(
    (session) => session.providerInstanceId === projection.thread.providerInstanceId,
  );
  return usageLimitRunPresentedAsLatest(
    projection.runs,
    projection.turnItems,
    providerSession?.lastError ?? null,
  );
}

function presentedLatestRun(
  projection: ThreadStructure,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  return presentedUsageLimitRun(projection) ?? latestUnheldRun(projection.runs);
}

export function deriveLatestThreadRun(projection: ThreadStructure): ThreadRunSummary | null {
  const run = presentedLatestRun(projection);
  return run === null ? null : summarizeThreadRun(projection, run);
}

export function deriveThreadActivityRun(
  projection: ThreadStructure,
  providers?: ProviderDrivers,
): ThreadRunSummary | null {
  const run =
    latestMatchingRun(projection, (candidate) => ACTIVITY_RUN_STATUSES.has(candidate.status)) ??
    presentedLatestRun(projection);
  return run === null ? null : summarizeThreadRun(projection, run, providers);
}

/**
 * Provider-native subagent threads never get app runs: their work is a runless
 * root turn whose status follows the subagent.
 */
export function deriveRunlessWorkStartedAt(projection: ThreadStructure): string | null {
  const status = deriveProviderSubagentStatus(projection);
  return status !== null && isOrchestrationV2WorkActive(status.status) ? status.startedAt : null;
}

export interface ProviderSubagentStatus {
  readonly status: OrchestrationV2ExecutionNode["status"];
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export function deriveProviderSubagentStatus(
  projection: ThreadStructure,
): ProviderSubagentStatus | null {
  if (!isProviderNativeSubagentThread(projection.thread)) return null;
  const node = projection.nodes.findLast(
    (candidate) => candidate.kind === "root_turn" && candidate.runId === null,
  );
  if (node === undefined) return null;
  return {
    status: node.status,
    startedAt: node.startedAt === null ? null : DateTime.formatIso(node.startedAt),
    completedAt: node.completedAt === null ? null : DateTime.formatIso(node.completedAt),
  };
}

export function deriveReportedModelSelection(projection: ThreadStructure): ModelSelection | null {
  const providerThread = projection.providerThreads.find(
    (candidate) =>
      candidate.id === projection.thread.activeProviderThreadId &&
      candidate.providerInstanceId === projection.thread.modelSelection.instanceId,
  );
  return providerThread?.nativeMetadata?.modelSelection ?? null;
}

export function formatModelSelectionEffort(
  selection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel> = [],
  reportedSelection?: ModelSelection | null,
): string | null {
  const caps = models.find((model) => model.slug === selection.model)?.capabilities;
  if (!caps) return null;
  const options = withLegacyOptionSelections(caps.optionDescriptors, selection.options);
  const current = options ? { ...selection, options } : selection;
  const selectDescriptors = (caps.optionDescriptors ?? []).filter(
    (candidate) => candidate.type === "select",
  );
  const reasoningDescriptors = [
    ...selectDescriptors.filter((candidate) => candidate.role === "reasoning"),
    ...REASONING_EFFORT_OPTION_IDS.flatMap((id) => {
      const descriptor = selectDescriptors.find(
        (candidate) => candidate.id === id && candidate.role !== "reasoning",
      );
      return descriptor ? [descriptor] : [];
    }),
  ];
  for (const descriptor of reasoningDescriptors) {
    const value = getProviderOptionStatedValue(descriptor.id, current, reportedSelection);
    if (value === undefined && descriptor.id !== "variant") continue;
    if (typeof value === "boolean") continue;
    // Bypass picker normalization so an obsolete choice cannot become a catalog default.
    const label = getProviderOptionCurrentLabel(
      { ...descriptor, currentValue: value },
      current,
      reportedSelection,
    );
    if (label) return label;
  }
  return null;
}

/** A reported model the picker catalog does not know, such as `claude-opus-5[1m]`, keeps its raw effort. */
export function formatSubagentEffort(input: {
  readonly modelSlug: string | null;
  readonly modelSelection: ModelSelection | undefined;
  readonly provider: Pick<ServerProvider, "driver" | "models"> | undefined;
}): string | null {
  const { modelSlug, modelSelection: selection, provider } = input;
  if (!provider || !selection || !modelSlug) return null;
  const selectionSlug =
    resolveSelectableModel(provider.driver, selection.model, provider.models) ??
    selection.model.trim();
  if (selectionSlug !== modelSlug) return null;
  if (provider.models.some((model) => model.slug === modelSlug)) {
    return formatModelSelectionEffort({ ...selection, model: modelSlug }, provider.models);
  }
  return readSelectedEffortValue(selection);
}

/** The raw saved effort, preferring the option the model marks as its reasoning control. */
export function readSelectedEffortValue(
  selection: ModelSelection | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> = [],
): string | null {
  const ids = [
    ...descriptors.flatMap((descriptor) =>
      descriptor.type === "select" && descriptor.role === "reasoning" ? [descriptor.id] : [],
    ),
    ...REASONING_EFFORT_OPTION_IDS,
  ];
  return (
    ids
      .map((id) => getModelSelectionStringOptionValue(selection, id))
      .find((value) => value && value !== DEFAULT_VARIANT_CHOICE_ID) ?? null
  );
}

const SUBAGENT_STATUS_LABELS: Record<OrchestrationV2ExecutionNode["status"], Message> = {
  idle: msg("Idle"),
  pending: msg("Working"),
  running: msg("Working"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  interrupted: msg("Interrupted"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  rolled_back: msg("Cancelled"),
};

export function formatProviderSubagentStatus(
  status: ProviderSubagentStatus | null,
  nowMs: number,
  resolve: typeof t = t,
): string {
  if (status === null) return resolve(msg("Starting"));
  const label = resolve(SUBAGENT_STATUS_LABELS[status.status]);
  const live = isOrchestrationV2WorkActive(status.status);
  if (!live && status.status !== "completed") return label;
  const start = status.startedAt === null ? Number.NaN : Date.parse(status.startedAt);
  const end = live
    ? nowMs
    : status.completedAt === null
      ? Number.NaN
      : Date.parse(status.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return label;
  const elapsed = formatDuration(Math.max(1_000, Math.floor((end - start) / 1_000) * 1_000));
  return live
    ? resolve(msg("{label} {elapsed}"), { label, elapsed })
    : resolve(msg("{label} in {elapsed}"), { label, elapsed });
}

/** The run a manual continuation resumes; the server holds the queue until it does. */
export function deriveResumableRunId(
  projection: Pick<
    ThreadStructure,
    "runs" | "turnItems" | "attempts" | "providerTurns" | "providerThreads" | "providerSessions"
  >,
  runtime: Pick<ThreadStructureRuntime, "lastErrorClass"> | null,
): RunId | null {
  const run = latestExecutedRun(projection.runs);
  const failure = latestRootProviderFailure(run, projection.turnItems);
  const resumable =
    run !== null &&
    (run.status === "interrupted" ||
      (isContinuableFailure(failure) &&
        runtime?.lastErrorClass === failure?.class &&
        (failure?.code !== AUTHENTICATION_FAILED_FAILURE_CODE ||
          runDidWork(run.id, projection.turnItems))));
  if (!resumable) return null;
  // Without native resume the server can only resend a message the provider never received.
  if (
    runProviderSession(projection, run)?.capabilities.turns.supportsNativeResume === false &&
    unsentManualContinuationSource({ manualContinuationOfRunId: run.id }, projection) === undefined
  ) {
    return null;
  }
  return run.id;
}

function runProviderSession(
  projection: Pick<ThreadStructure, "providerThreads" | "providerSessions">,
  run: ThreadStructure["runs"][number],
) {
  const sessionId = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  )?.providerSessionId;
  return sessionId == null
    ? projection.providerSessions.findLast(
        (session) => session.providerInstanceId === run.providerInstanceId,
      )
    : projection.providerSessions.find((session) => session.id === sessionId);
}

/**
 * Whether Resume can start: the run's continuation, else the held queue. The server refuses that
 * continuation while any request is pending, so the queue must not be released in its place.
 */
export function canResumeThread(
  projection: Pick<ThreadStructure, "runtimeRequests">,
  resumableRunId: RunId | null,
  queueHeld: boolean,
): boolean {
  if (resumableRunId === null) return queueHeld;
  return !projection.runtimeRequests.some((request) => request.status === "pending");
}

export function deriveThreadRuntime(
  projection: ThreadStructure & Pick<OrchestrationV2ThreadProjection, "updatedAt">,
): ThreadRuntimeSummary | null {
  const runtime = deriveThreadStructureRuntime(projection);
  return runtime === null
    ? null
    : { ...runtime, updatedAt: DateTime.formatIso(projection.updatedAt) };
}

/** The runtime summary a thread's structure determines: all of it but `updatedAt`. */
export function deriveThreadStructureRuntime(
  projection: ThreadStructure,
): ThreadStructureRuntime | null {
  const latestRun = deriveLatestThreadRun(projection);
  const providerSession = projection.providerSessions.findLast(
    (session) => session.providerInstanceId === projection.thread.providerInstanceId,
  );
  const usageLimitedRun = presentedUsageLimitRun(projection);
  const latestRunProjection = presentedLatestRun(projection);
  const activityRun = deriveThreadActivityRun(projection);
  const liveActivityRun = latestMatchingRun(projection, (run) =>
    ACTIVITY_RUN_STATUSES.has(run.status),
  );
  const backgroundWorkHoldsRun = backgroundWorkHoldsCompletion(
    derivePendingBackgroundWork({
      latestRun: latestRunProjection,
      providerThreads: projection.providerThreads,
      turnItems: projection.turnItems,
      activeProviderThreadId: projection.thread.activeProviderThreadId,
      runs: projection.runs,
      pullRequests: projection.thread.pullRequests,
    }),
  );
  const hasUndeliveredResults =
    (deriveUndeliveredDelegatedResults({
      subagents: projection.subagents,
      runs: projection.runs,
    })?.count ?? 0) > 0;
  // A pull request watch or undelivered delegated result can hold a thread between runs.
  if (latestRun === null && !backgroundWorkHoldsRun && !hasUndeliveredResults) return null;
  const activeRunId =
    latestMatchingRun(projection, (run) => INTERRUPTIBLE_RUN_STATUSES.has(run.status))?.id ?? null;
  const hasLiveOrQueuedRun =
    activeRunId !== null ||
    liveActivityRun !== null ||
    activityRun?.status === "queued" ||
    latestRun?.status === "queued";
  const failureItem = latestRootProviderFailureItem(latestRunProjection, projection.turnItems);
  const sessionError = providerSession?.lastError ?? null;
  return {
    status: usageLimitedRun
      ? "failed"
      : (backgroundWorkHoldsRun || (!hasLiveOrQueuedRun && hasUndeliveredResults)) &&
          latestRunProjection?.status !== "failed"
        ? "idle"
        : (activityRun?.status ?? "idle"),
    activeRunId,
    activityStartedAt:
      liveActivityRun === null
        ? null
        : DateTime.formatIso(orchestrationV2RunWorkStartedAt(liveActivityRun)),
    providerInstanceId: projection.thread.providerInstanceId,
    providerName: providerSession?.driver ?? null,
    ...threadErrorSummary(failureItem?.failure ?? null, sessionError),
    lastErrorSource: threadErrorSource(failureItem, sessionError, projection),
  };
}

const isoOrEmpty = (at: DateTime.Utc | null) => (at === null ? "" : DateTime.formatIso(at));

/**
 * A session error belongs to the latest ended run, as that run's failure when the text matches.
 * Session timestamps are not used: providers rewrite them on unrelated updates.
 */
function threadErrorSource(
  failureItem: ReturnType<typeof latestRootProviderFailureItem>,
  sessionError: string | null,
  projection: Pick<ThreadStructure, "runs" | "turnItems">,
): string | null {
  const itemSource = (item: NonNullable<typeof failureItem>) =>
    `${item.id}@${isoOrEmpty(item.completedAt)}`;
  if (
    failureItem !== null &&
    (sessionError === null || sessionError === failureItem.failure.message)
  ) {
    return itemSource(failureItem);
  }
  if (sessionError === null) return null;
  let ended: ThreadStructure["runs"][number] | null = null;
  for (const run of projection.runs) {
    if (run.status !== "failed" && run.status !== "completed") continue;
    if (ended === null || run.ordinal > ended.ordinal) ended = run;
  }
  if (ended === null) return null;
  const endedFailure =
    failureItem?.runId === ended.id
      ? failureItem
      : latestRootProviderFailureItem(ended, projection.turnItems);
  return endedFailure?.failure.message === sessionError
    ? itemSource(endedFailure)
    : `${ended.id}@${isoOrEmpty(ended.completedAt)}`;
}

export interface UsageLimitNoticeRows {
  readonly itemIds: ReadonlySet<ThreadStructureTurnItem["id"]>;
  /** Hidden only when its text reads as the provider's limit message; see PROVIDER_LIMIT_NOTICE. */
  readonly providerNoticeItemId: ThreadStructureTurnItem["id"] | null;
}

// Claude Code's own limit messages, such as "You've hit your 5-hour limit · resets 7:10am".
const PROVIDER_LIMIT_NOTICE =
  /^(?:You[’']ve hit your (?:(?:5-hour|session|weekly|usage) )?limit|You[’']re out of extra usage|Claude AI usage limit reached)(?: · resets (?:[1-9]|1[0-2])(?::[0-5]\d)?(?:am|pm)(?: \([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*\))?)?\.?$/i;

/**
 * The timeline rows that repeat a usage-limit pause while its recovery notice shows: the run's
 * limit failure, Claude's pause notices, and the provider's own limit message. They return to
 * history once another run executes.
 */
export function deriveUsageLimitNoticeRows(
  projection: ThreadStructure,
): UsageLimitNoticeRows | null {
  const runtime = deriveThreadStructureRuntime(projection);
  const run = presentedLatestRun(projection);
  if (runtime?.status !== "failed" || runtime.lastErrorClass !== "usage_limit" || run === null) {
    return null;
  }
  const failure = latestRootProviderFailure(run, projection.turnItems);
  const itemIds = new Set<ThreadStructureTurnItem["id"]>();
  let failedProviderTurnId: ThreadStructureTurnItem["providerTurnId"] = null;
  for (const item of projection.turnItems) {
    if (item.runId !== run.id) continue;
    if (
      item.type === "error" &&
      item.status === "failed" &&
      item.nodeId === run.rootNodeId &&
      item.failure.class === "usage_limit"
    ) {
      itemIds.add(item.id);
      if (item.failure === failure) failedProviderTurnId = item.providerTurnId;
    }
  }
  let providerNotice: ThreadStructureTurnItem | null = null;
  if (failedProviderTurnId !== null) {
    for (const item of projection.turnItems) {
      if (item.runId !== run.id || item.providerTurnId !== failedProviderTurnId) continue;
      if (
        item.type === "system_notice" &&
        item.nodeId === run.rootNodeId &&
        item.parentItemId === null &&
        item.nativeItemRef?.driver === "claudeAgent" &&
        item.nativeItemRef.nativeId?.startsWith(`usage-limit:${failedProviderTurnId}:`) === true
      ) {
        itemIds.add(item.id);
      }
      if (
        item.type === "assistant_message" &&
        item.parentItemId === null &&
        (providerNotice === null || item.ordinal > providerNotice.ordinal)
      ) {
        providerNotice = item;
      }
    }
  }
  return { itemIds, providerNoticeItemId: providerNotice?.id ?? null };
}

export function withoutUsageLimitNoticeRows<
  Row extends OrchestrationV2ThreadProjection["visibleTurnItems"][number],
>(rows: ReadonlyArray<Row>, notice: UsageLimitNoticeRows | null): ReadonlyArray<Row> {
  if (notice === null) return rows;
  const hidden = ({ item }: Row) =>
    notice.itemIds.has(item.id) ||
    (item.id === notice.providerNoticeItemId &&
      item.type === "assistant_message" &&
      PROVIDER_LIMIT_NOTICE.test(item.text.trim()));
  return rows.some(hidden) ? rows.filter((row) => !hidden(row)) : rows;
}

/** Whether a usage-limit recovery holds the thread's snooze, so its notice offers Wake now. */
export function limitRecoveryOwnsSnooze(input: {
  readonly runId: RunId | null | undefined;
  readonly resetAt: string | null | undefined;
  readonly recovery: OrchestrationV2LimitRecovery | null | undefined;
  readonly snoozedUntil: string | null | undefined;
}): boolean {
  const { runId, resetAt, recovery, snoozedUntil } = input;
  return (
    recovery?.snooze === true &&
    runId != null &&
    recovery.runId === runId &&
    resetAt != null &&
    recovery.resetAt === resetAt &&
    snoozedUntil != null &&
    Date.parse(snoozedUntil) === Date.parse(resetAt)
  );
}

export function threadRuntimeHasInterruptibleRun(
  runtime: ThreadStructureRuntime | null | undefined,
): boolean {
  return (
    (threadRuntimeIsActive(runtime) || runtime?.status === "queued") &&
    runtime?.activeRunId !== null &&
    runtime?.activeRunId !== undefined
  );
}

type BackgroundWorkKind = OrchestrationV2PendingBackgroundTask["kind"];

const BACKGROUND_WORK_KINDS: Record<
  BackgroundWorkKind,
  {
    readonly order: number;
    /** The kind as a row's secondary line names it. */
    readonly label: Message;
    readonly singular: Message;
    readonly waitingOnOne: Message;
    readonly runningOne: Message;
  }
> = {
  subagent: {
    order: 0,
    label: msg("Subagent"),
    singular: msg("subagent"),
    waitingOnOne: msg("Waiting on a subagent"),
    runningOne: msg("Running a subagent"),
  },
  command: {
    order: 1,
    label: msg("Command"),
    singular: msg("command"),
    waitingOnOne: msg("Waiting on a command"),
    runningOne: msg("Running a command"),
  },
  monitor: {
    order: 2,
    label: msg("Monitor"),
    singular: msg("monitor"),
    waitingOnOne: msg("Waiting on a monitor"),
    runningOne: msg("Running a monitor"),
  },
  background_task: {
    order: 3,
    label: msg("Background task"),
    singular: msg("background task"),
    waitingOnOne: msg("Waiting on a background task"),
    runningOne: msg("Running a background task"),
  },
};

export function backgroundWorkKindLabel(kind: BackgroundWorkKind): string {
  return t(BACKGROUND_WORK_KINDS[kind].label);
}

function backgroundWorkCount(kind: BackgroundWorkKind, count: number): string {
  switch (kind) {
    case "subagent":
      return tn(count, "{count} subagent", "{count} subagents");
    case "command":
      return tn(count, "{count} command", "{count} commands");
    case "monitor":
      return tn(count, "{count} monitor", "{count} monitors");
    case "background_task":
      return tn(count, "{count} background task", "{count} background tasks");
  }
}

export interface RunStopPresentation {
  /** `unresponsive`: the provider did not confirm the stop in time, so Force stop is offered. */
  readonly state: "stopping" | "unresponsive";
  readonly runId: ThreadStructure["runs"][number]["id"];
  readonly requestedAt: string;
  /** The run already ended; the Stop targeted its background work. */
  readonly background: boolean;
}

/**
 * A Stop the provider has not finished yet. It stays `stopping` while the agent winds down,
 * since some providers confirm the request before the turn actually ends. On a run that
 * already ended, only an unanswered Stop of its background work counts.
 */
export function presentRunStop(
  projection: Pick<ThreadStructure, "runs" | "turnItems">,
): RunStopPresentation | null {
  let active: ThreadStructure["runs"][number] | null = null;
  let latest: ThreadStructure["runs"][number] | null = null;
  for (const candidate of projection.runs) {
    // Queued follow-ups never ran, so they hold no Stop of their own.
    if (candidate.status !== "queued" && candidate.ordinal > (latest?.ordinal ?? -1))
      latest = candidate;
    if (
      INTERRUPTIBLE_RUN_STATUSES.has(candidate.status) &&
      candidate.ordinal > (active?.ordinal ?? -1)
    )
      active = candidate;
  }
  const run = active ?? latest;
  if (run === null) return null;
  let request:
    | Extract<ThreadStructure["turnItems"][number], { type: "run_interrupt_request" }>
    | undefined;
  for (const item of projection.turnItems) {
    if (item.runId !== run.id) continue;
    if (item.type === "run_interrupt_result") return null;
    if (item.type === "run_interrupt_request") request = item;
  }
  if (request === undefined || (active === null && request.unresponsiveAt === undefined))
    return null;
  return {
    state: request.unresponsiveAt === undefined ? "stopping" : "unresponsive",
    runId: run.id,
    requestedAt: DateTime.formatIso(request.startedAt ?? request.updatedAt),
    background: active === null,
  };
}

interface BackgroundWorkContext {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly runIsLive?: boolean;
}

export interface PendingBackgroundWorkItem {
  readonly key: string;
  readonly task: OrchestrationV2PendingBackgroundTask;
  readonly item: ThreadStructureTurnItem | undefined;
  readonly held: boolean;
  readonly stopTarget: SubagentStopTarget | null;
  readonly taskId: string;
  readonly kind: BackgroundWorkKind;
  readonly label: string;
  readonly childThreadId: ThreadId | undefined;
  /** The linked environment a delegated task runs in, for offline cues. */
  readonly remote:
    | { readonly environmentId: EnvironmentId; readonly threadId: ThreadId; readonly label: string }
    | undefined;
  readonly startedAtMs: number | null;
}

export interface PendingBackgroundWorkPresentation {
  readonly title: string;
  readonly items: ReadonlyArray<PendingBackgroundWorkItem>;
  readonly waiting: boolean;
}

export interface UndeliveredResultPresentationItem {
  readonly taskId: string;
  readonly kind: OrchestrationV2UndeliveredResultKind;
  readonly label: string;
  readonly childThreadId: ThreadId | undefined;
  readonly remote:
    | { readonly environmentId: EnvironmentId; readonly threadId: ThreadId; readonly label: string }
    | undefined;
}

export interface UndeliveredResultsPresentation {
  readonly title: string;
  readonly count: number;
  readonly items: ReadonlyArray<UndeliveredResultPresentationItem>;
}

function joinWithAnd(parts: ReadonlyArray<string>, resolve: typeof t): string {
  if (parts.length <= 1) return parts.join("");
  return resolve(msg("{head} and {last}"), {
    head: parts.slice(0, -1).join(", "),
    last: parts.at(-1) ?? "",
  });
}

// The Claude adapter forces a stuck query closed after 10 seconds.
export const BACKGROUND_WORK_STOP_RETRY_AFTER_MS = 10_000;

export interface BackgroundWorkStopRequest {
  readonly threadKey: string;
  readonly taskIds: ReadonlyArray<string>;
  readonly retryAt: number | null;
}

/** Acceptance does not end the tasks, so an accepted Stop stays pending while they are listed. */
export function isBackgroundWorkStopPending(
  request: BackgroundWorkStopRequest | null,
  threadKey: string,
  tasks: ReadonlyArray<Pick<OrchestrationV2PendingBackgroundTask, "taskId">>,
  retryExpired: boolean,
): boolean {
  if (request === null || request.threadKey !== threadKey || retryExpired) return false;
  return request.retryAt === null || tasks.some((task) => request.taskIds.includes(task.taskId));
}

export interface ThreadFooterRowModel {
  readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
  readonly background: PendingBackgroundWorkPresentation | null;
}

export function deriveThreadFooterRowModel(
  input: BackgroundWorkContext & {
    readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
    readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
    readonly slottedApprovalChildKeys?: ReadonlySet<string> | undefined;
  },
  resolve: typeof t = t,
): ThreadFooterRowModel {
  const { childThreadInputs, slottedApprovalChildKeys } = input;
  return {
    childThreadInputs: slottedApprovalChildKeys?.size
      ? childThreadInputs.filter(
          (child) =>
            !child.hasPendingApprovals ||
            child.hasPendingUserInput ||
            !slottedApprovalChildKeys.has(
              scopedThreadKey({ environmentId: child.environmentId, threadId: child.id }),
            ),
        )
      : childThreadInputs,
    background: presentPendingBackgroundWork(input.tasks, resolve, input),
  };
}

function backgroundSubagent(
  task: OrchestrationV2PendingBackgroundTask,
  item: ThreadStructureTurnItem | undefined,
  context: BackgroundWorkContext | undefined,
) {
  if (!context || task.kind !== "subagent") return undefined;
  const source = task.sourceThreadId ?? context.threadId;
  const records = context.subagents.filter(
    (record) =>
      record.threadId === source &&
      (task.runId === undefined || record.runId === task.runId) &&
      !record.command,
  );
  if (item?.type === "subagent") return records.find((record) => record.id === item.subagentId);
  if (task.remoteChild || task.itemId || task.nativeItemId) return undefined;
  return pendingTaskSubagent(
    task,
    records.filter((record) => !record.remoteChild),
  );
}

export function presentPendingBackgroundWork(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  resolve: typeof t = t,
  context?: BackgroundWorkContext,
): PendingBackgroundWorkPresentation | null {
  if (tasks.length === 0) return null;
  const items = tasks
    .map((task): PendingBackgroundWorkItem => {
      const item =
        context && resolvePendingBackgroundItem(task, context.turnItems, context.threadId);
      const subagent = item?.type === "subagent" ? item : undefined;
      const record = backgroundSubagent(task, item, context);
      const remote =
        task.kind === "subagent"
          ? (task.remoteChild ?? subagent?.remoteChild ?? record?.remoteChild)
          : undefined;
      const startedAt = item?.startedAt ?? task.startedAt;
      const description = task.description?.trim();
      const label =
        description === undefined
          ? undefined
          : task.kind === "subagent"
            ? formatSubagentDisplayTitle(description).trim()
            : task.kind === "command" || task.kind === "monitor"
              ? commandDisplayText(description)
              : description;
      return {
        key: JSON.stringify([
          context?.environmentId,
          context?.threadId,
          backgroundWorkTaskKey(task),
        ]),
        task,
        item,
        held: backgroundTaskHoldsCompletion(task),
        stopTarget: record ? resolveSubagentStopTarget(record) : null,
        taskId: task.taskId,
        kind: task.kind,
        label:
          label === undefined || label.length === 0
            ? resolve(BACKGROUND_WORK_KINDS[task.kind].singular)
            : label,
        childThreadId:
          task.kind === "subagent"
            ? (remote?.threadId ??
              task.childThreadId ??
              subagent?.childThreadId ??
              record?.childThreadId ??
              undefined)
            : undefined,
        remote,
        startedAtMs: startedAt == null ? null : DateTime.toEpochMillis(startedAt),
      };
    })
    // `map` returned a new array; Hermes has no `toSorted`.
    .sort(
      (left, right) =>
        BACKGROUND_WORK_KINDS[left.kind].order - BACKGROUND_WORK_KINDS[right.kind].order,
    );
  const waiting = !context?.runIsLive && items.some((item) => item.held);
  const titled = waiting ? items.filter((item) => item.held) : items;
  // The call that launched the work completes while the work runs on, so only an item that has yet
  // to start says anything about the work itself.
  if (
    context &&
    !waiting &&
    items.some(({ item }) => item?.status === "pending" || item?.status === "waiting")
  ) {
    return { title: resolve(msg("Background work")), items, waiting };
  }
  const [only] = titled;
  if (titled.length === 1 && only !== undefined) {
    const kindLabels = BACKGROUND_WORK_KINDS[only.kind];
    const named = only.label !== resolve(kindLabels.singular);
    const title = named
      ? waiting
        ? resolve(msg("Waiting · {label}"), { label: only.label })
        : resolve(msg("Running · {label}"), { label: only.label })
      : resolve(waiting ? kindLabels.waitingOnOne : kindLabels.runningOne);
    return { title, items, waiting };
  }
  const counts = new Map<BackgroundWorkKind, number>();
  for (const item of titled) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  const groups = Array.from(counts, ([kind, count]) => backgroundWorkCount(kind, count));
  const joined = joinWithAnd(groups, resolve);
  return {
    title: waiting
      ? resolve(msg("Waiting on {groups}"), { groups: joined })
      : resolve(msg("Running {groups}"), { groups: joined }),
    items,
    waiting,
  };
}

/** Finished delegated tasks and commands whose results are still waiting to wake this thread. */
export function presentUndeliveredResults(
  summary: OrchestrationV2UndeliveredResultSummary | null | undefined,
  resolve: typeof t = t,
): UndeliveredResultsPresentation | null {
  if (summary == null || summary.count === 0) return null;
  const items = summary.items
    .map((item): UndeliveredResultPresentationItem => {
      const raw = item.label?.trim();
      const label =
        raw === undefined
          ? undefined
          : item.kind === "subagent"
            ? formatSubagentDisplayTitle(raw).trim()
            : commandDisplayText(raw);
      return {
        taskId: item.taskId,
        kind: item.kind,
        label:
          label === undefined || label.length === 0
            ? resolve(BACKGROUND_WORK_KINDS[item.kind].singular)
            : label,
        childThreadId: item.childThreadId,
        remote: item.remoteChild,
      };
    })
    .sort(
      (left, right) =>
        BACKGROUND_WORK_KINDS[left.kind].order - BACKGROUND_WORK_KINDS[right.kind].order,
    );
  const [only] = items;
  if (summary.count === 1 && only !== undefined) {
    const named = only.label !== resolve(BACKGROUND_WORK_KINDS[only.kind].singular);
    return {
      title: named
        ? resolve(msg("Waiting to continue · {label}"), { label: only.label })
        : resolve(msg("Waiting to continue")),
      count: 1,
      items,
    };
  }
  if (summary.counts !== undefined) {
    const groups: Array<string> = [];
    if (summary.counts.subagent > 0) {
      groups.push(backgroundWorkCount("subagent", summary.counts.subagent));
    }
    if (summary.counts.command > 0) {
      groups.push(backgroundWorkCount("command", summary.counts.command));
    }
    if (groups.length > 0) {
      return {
        title: resolve(msg("Waiting to continue · {groups}"), {
          groups: joinWithAnd(groups, resolve),
        }),
        count: summary.count,
        items,
      };
    }
  }
  if (summary.count > items.length) {
    return {
      title: tn(
        summary.count,
        "Waiting to continue · {count} task",
        "Waiting to continue · {count} tasks",
      ),
      count: summary.count,
      items,
    };
  }
  const counts = new Map<OrchestrationV2UndeliveredResultKind, number>();
  for (const item of items) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  const groups = Array.from(counts, ([kind, count]) => backgroundWorkCount(kind, count));
  const joined = joinWithAnd(groups, resolve);
  return {
    title: resolve(msg("Waiting to continue · {groups}"), { groups: joined }),
    count: summary.count,
    items,
  };
}

const HELD_BACKGROUND_WORK_PREVIEW_LIMIT = 5;

/** The work a thread's run waits on, as a preview lists it: the first few and how many more. */
export function previewHeldBackgroundWork(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  limit = HELD_BACKGROUND_WORK_PREVIEW_LIMIT,
): {
  readonly items: ReadonlyArray<PendingBackgroundWorkItem>;
  /** Every held item, past the limit, for what a headline says about all of them. */
  readonly held: ReadonlyArray<PendingBackgroundWorkItem>;
  readonly overflow: number;
} {
  const held =
    presentPendingBackgroundWork(tasks.filter(backgroundTaskHoldsCompletion))?.items ?? [];
  return { items: held.slice(0, limit), held, overflow: Math.max(0, held.length - limit) };
}

export interface ProviderGoalPresentation {
  readonly title: string;
  readonly objective: string;
  readonly usage: string | null;
  readonly canResume: boolean;
}

const PROVIDER_GOAL_TITLES: Record<OrchestrationV2ProviderGoal["status"], Message> = {
  active: msg("Pursuing goal"),
  paused: msg("Goal paused"),
  blocked: msg("Goal blocked"),
  usage_limited: msg("Goal hit a usage limit"),
  budget_limited: msg("Goal reached its token budget"),
  complete: msg("Goal complete"),
};

function formatGoalTokens(tokens: number): string {
  if (tokens < 1_000) return `${tokens}`;
  const thousands = Math.round(tokens / 1_000);
  if (thousands < 1_000) return `${thousands}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

export function presentProviderGoal(
  goal: OrchestrationV2ProviderGoal,
  working: boolean,
  resolve: typeof t = t,
): ProviderGoalPresentation {
  const usage: Array<string> = [];
  if (goal.tokensUsed !== undefined && goal.tokensUsed > 0) {
    // Codex goal accounting excludes cached input, unlike total thread usage.
    usage.push(
      goal.tokenBudget == null
        ? resolve("{used} uncached tokens", { used: formatGoalTokens(goal.tokensUsed) })
        : resolve("{used} / {budget} uncached tokens", {
            used: formatGoalTokens(goal.tokensUsed),
            budget: formatGoalTokens(goal.tokenBudget),
          }),
    );
  }
  if (goal.timeUsedSeconds !== undefined && goal.timeUsedSeconds >= 60) {
    usage.push(
      resolve("{duration} active", { duration: formatDuration(goal.timeUsedSeconds * 1_000) }),
    );
  }
  if (goal.checks !== undefined && goal.checks > 0) {
    usage.push(tn(goal.checks, "{count} check", "{count} checks"));
  }
  return {
    title:
      goal.status === "active" && !working
        ? resolve("Goal set")
        : resolve(PROVIDER_GOAL_TITLES[goal.status]),
    objective: goal.objective,
    usage: usage.length === 0 ? null : usage.join(" · "),
    canResume: goal.status !== "active" && goal.status !== "complete",
  };
}

export function notificationChildThreadId(
  source: OrchestrationV2NotificationSource,
): ThreadId | undefined {
  switch (source.kind) {
    case "subagent":
    case "delegated_task":
      return source.childThreadId;
    case "command":
    case "monitor":
    case "background_task":
    case "system":
      return undefined;
    default:
      source satisfies never;
      return undefined;
  }
}
