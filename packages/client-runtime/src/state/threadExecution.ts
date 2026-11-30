import {
  isContinuableFailure,
  latestExecutedRun,
  latestRootProviderFailure,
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
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderGoal,
  type ServerProviderModel,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ThreadProjection,
  orchestrationV2RunWorkStartedAt,
  REASONING_EFFORT_OPTION_IDS,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  backgroundTaskHoldsCompletion,
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { getProviderOptionCurrentLabel, getProviderOptionStatedValue } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as DateTime from "effect/DateTime";

import {
  threadRuntimeIsActive,
  type ThreadRunSummary,
  type ThreadRuntimeSummary,
  type ThreadStructure,
  type ThreadStructureRuntime,
} from "./models.ts";
import { commandDisplayText } from "../work-log/commandLabel.ts";
import { formatSubagentDisplayTitle } from "./subagentDisplay.ts";
import { msg, t, tn, type Message } from "@t3tools/shared/i18n";

const ACTIVITY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const INTERRUPTIBLE_RUN_STATUSES = new Set(["preparing", "starting", "running"]);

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

function summarizeThreadRun(
  projection: ThreadStructure,
  run: OrchestrationV2ThreadProjection["runs"][number],
): ThreadRunSummary {
  const turnStatus = ACTIVITY_RUN_STATUSES.has(run.status)
    ? latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.status
    : undefined;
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
    ...(turnStatus === undefined || turnStatus === "pending" || turnStatus === "running"
      ? {}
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

export function deriveThreadActivityRun(projection: ThreadStructure): ThreadRunSummary | null {
  const run =
    latestMatchingRun(projection, (candidate) => ACTIVITY_RUN_STATUSES.has(candidate.status)) ??
    presentedLatestRun(projection);
  return run === null ? null : summarizeThreadRun(projection, run);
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
  for (const id of REASONING_EFFORT_OPTION_IDS) {
    const descriptor = caps.optionDescriptors?.find((candidate) => candidate.id === id);
    if (descriptor?.type !== "select") continue;
    const value = getProviderOptionStatedValue(id, selection, reportedSelection);
    if (value === undefined && id !== "variant") continue;
    if (typeof value === "boolean") continue;
    // Bypass picker normalization so an obsolete choice cannot become a catalog default.
    const label = getProviderOptionCurrentLabel(
      { ...descriptor, currentValue: value },
      selection,
      reportedSelection,
    );
    if (label) return label;
  }
  return null;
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
): string {
  if (status === null) return t("Starting");
  const label = t(SUBAGENT_STATUS_LABELS[status.status]);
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
    ? t("{label} {elapsed}", { label, elapsed })
    : t("{label} in {elapsed}", { label, elapsed });
}

/** The run a manual continuation resumes; the server holds the queue until it does. */
export function deriveResumableRunId(
  projection: Pick<ThreadStructure, "runs" | "turnItems">,
  runtime: Pick<ThreadStructureRuntime, "lastErrorClass"> | null,
): RunId | null {
  const run = latestExecutedRun(projection.runs);
  if (run?.status === "interrupted") return run.id;
  const failure = latestRootProviderFailure(run, projection.turnItems);
  return run !== null &&
    isContinuableFailure(failure) &&
    runtime?.lastErrorClass === failure?.class &&
    // Continuing a run whose agent never started would lose its message.
    (failure?.code !== AUTHENTICATION_FAILED_FAILURE_CODE ||
      runDidWork(run.id, projection.turnItems))
    ? run.id
    : null;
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
  // A pull request watch can hold a thread that never ran.
  if (
    latestRun === null &&
    projection.thread.activeProviderThreadId === null &&
    !backgroundWorkHoldsRun
  ) {
    return null;
  }
  const activeRunId =
    latestMatchingRun(projection, (run) => INTERRUPTIBLE_RUN_STATUSES.has(run.status))?.id ?? null;
  return {
    status: usageLimitedRun
      ? "failed"
      : backgroundWorkHoldsRun && latestRunProjection?.status !== "failed"
        ? "idle"
        : (activityRun?.status ?? "idle"),
    activeRunId,
    activityStartedAt:
      liveActivityRun === null
        ? null
        : DateTime.formatIso(orchestrationV2RunWorkStartedAt(liveActivityRun)),
    providerInstanceId: projection.thread.providerInstanceId,
    providerName: providerSession?.driver ?? null,
    ...threadErrorSummary(
      latestRootProviderFailure(latestRunProjection, projection.turnItems),
      providerSession?.lastError ?? null,
    ),
  };
}

export function threadRuntimeHasInterruptibleRun(
  runtime: ThreadStructureRuntime | null | undefined,
): boolean {
  return (
    threadRuntimeIsActive(runtime) &&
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

export interface PendingBackgroundWorkItem {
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

function joinWithAnd(parts: ReadonlyArray<string>): string {
  if (parts.length <= 1) return parts.join("");
  return t("{head} and {last}", { head: parts.slice(0, -1).join(", "), last: parts.at(-1) ?? "" });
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

export function presentPendingBackgroundWork(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
): PendingBackgroundWorkPresentation | null {
  if (tasks.length === 0) return null;
  const items = tasks
    .map((task): PendingBackgroundWorkItem => {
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
        taskId: task.taskId,
        kind: task.kind,
        label:
          label === undefined || label.length === 0
            ? t(BACKGROUND_WORK_KINDS[task.kind].singular)
            : label,
        childThreadId: task.kind === "subagent" ? task.childThreadId : undefined,
        remote: task.kind === "subagent" ? task.remoteChild : undefined,
        startedAtMs: task.startedAt === undefined ? null : DateTime.toEpochMillis(task.startedAt),
      };
    })
    // `map` returned a new array; Hermes has no `toSorted`.
    .sort(
      (left, right) =>
        BACKGROUND_WORK_KINDS[left.kind].order - BACKGROUND_WORK_KINDS[right.kind].order,
    );
  const heldTaskIds = new Set(
    tasks.filter((task) => backgroundTaskHoldsCompletion(task)).map((task) => task.taskId),
  );
  const waiting = heldTaskIds.size > 0;
  // The title names what the run waits on; work it left running stays in the list.
  const titled = waiting ? items.filter((item) => heldTaskIds.has(item.taskId)) : items;
  const [only] = titled;
  if (titled.length === 1 && only !== undefined) {
    const kindLabels = BACKGROUND_WORK_KINDS[only.kind];
    const named = only.label !== t(kindLabels.singular);
    const title = named
      ? waiting
        ? t("Waiting · {label}", { label: only.label })
        : t("Running · {label}", { label: only.label })
      : t(waiting ? kindLabels.waitingOnOne : kindLabels.runningOne);
    return { title, items, waiting };
  }
  const counts = new Map<BackgroundWorkKind, number>();
  for (const item of titled) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  const groups = Array.from(counts, ([kind, count]) => backgroundWorkCount(kind, count));
  const joined = joinWithAnd(groups);
  return {
    title: waiting
      ? t("Waiting on {groups}", { groups: joined })
      : t("Running {groups}", { groups: joined }),
    items,
    waiting,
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
): ProviderGoalPresentation {
  const usage: Array<string> = [];
  if (goal.tokensUsed !== undefined && goal.tokensUsed > 0) {
    // Codex goal accounting excludes cached input, unlike total thread usage.
    usage.push(
      goal.tokenBudget == null
        ? t("{used} uncached tokens", { used: formatGoalTokens(goal.tokensUsed) })
        : t("{used} / {budget} uncached tokens", {
            used: formatGoalTokens(goal.tokensUsed),
            budget: formatGoalTokens(goal.tokenBudget),
          }),
    );
  }
  if (goal.timeUsedSeconds !== undefined && goal.timeUsedSeconds >= 60) {
    usage.push(t("{duration} active", { duration: formatDuration(goal.timeUsedSeconds * 1_000) }));
  }
  if (goal.checks !== undefined && goal.checks > 0) {
    usage.push(tn(goal.checks, "{count} check", "{count} checks"));
  }
  return {
    title:
      goal.status === "active" && !working ? t("Goal set") : t(PROVIDER_GOAL_TITLES[goal.status]),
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
