import { isWebhookDedupeTemplate, scheduledTaskThreadMode } from "@t3tools/contracts";
import type {
  EnvironmentId,
  ModelSelection,
  ServerConfig,
  ProjectId,
  ProviderDriverKind,
  RuntimeMode,
  ScheduledTask,
  ScheduledTaskSharedRunOn,
  ScheduledTaskThreadMode,
  ScheduledTaskUpsertSchedule,
  ScheduledTaskWebhookSignature,
  ThreadId,
} from "@t3tools/contracts";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import {
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import {
  promptFileDraft,
  type PromptFileDraft,
} from "@t3tools/client-runtime/scheduled-task-prompt-file";
import {
  liveRunLimitDraft,
  runConditionDraft,
  type RunConditionDraft,
} from "@t3tools/client-runtime/scheduled-task-run-condition";
import {
  resolveScheduledTaskDefaultModelSelection,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";
import { buildModelOptions, resolveNewTaskModelSelection } from "../../lib/modelOptions";

export function scheduledTaskDefaultModel(
  config: ServerConfig | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
  inherited: ModelSelection | null,
): ModelSelection | null {
  const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectDefaultSelection =
    resolveScheduledTaskDefaultModelSelection(settings, project?.id ?? null, project) ?? inherited;
  return resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection,
    stickySelection: null,
    modelOptions: buildModelOptions(
      config,
      projectDefaultSelection,
      undefined,
      project?.id ?? null,
    ),
  });
}

export type ScheduleDraft = {
  readonly mode: "fixed_time" | "once" | "interval" | "webhook";
  readonly timeOfDay: string;
  /** ISO time for a one-time run. Empty until the user picks the "Once" mode. */
  readonly runAt: string;
  readonly weekdays: ReadonlyArray<number>;
  readonly intervalMinutes: string;
  readonly signature: ScheduledTaskWebhookSignature | null;
  readonly maxDeliveryAgeMinutes: string;
  readonly replayKey: string;
  readonly coalesceKey: string;
  readonly coalesceWindowSeconds: string;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  /** The filter rows the form opened with. */
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
};

export const DEFAULT_SCHEDULE: ScheduleDraft = {
  mode: "fixed_time",
  timeOfDay: "09:00",
  runAt: "",
  weekdays: [1, 2, 3, 4, 5],
  intervalMinutes: "15",
  signature: null,
  maxDeliveryAgeMinutes: "",
  replayKey: "",
  coalesceKey: "",
  coalesceWindowSeconds: "",
  filters: [],
  savedFilters: [],
};

export function scheduleDraftForTask(task: Pick<ScheduledTask, "schedule">): ScheduleDraft {
  switch (task.schedule.type) {
    case "fixed_time":
      return {
        ...DEFAULT_SCHEDULE,
        timeOfDay: task.schedule.timeOfDay,
        weekdays: task.schedule.weekdays?.length
          ? [...new Set(task.schedule.weekdays)].sort((a, b) => a - b)
          : [0, 1, 2, 3, 4, 5, 6],
      };
    case "once":
      return { ...DEFAULT_SCHEDULE, mode: "once", runAt: task.schedule.runAt };
    case "interval":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "interval",
        intervalMinutes: String(Math.max(1, task.schedule.everyMs / 60_000)),
      };
    case "webhook":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "webhook",
        signature: task.schedule.signature,
        replayKey: task.schedule.dedupe?.replayKey ?? "",
        coalesceKey: task.schedule.dedupe?.coalesceKey ?? "",
        coalesceWindowSeconds:
          task.schedule.dedupe?.coalesceWindowSeconds === undefined
            ? ""
            : String(task.schedule.dedupe.coalesceWindowSeconds),
        maxDeliveryAgeMinutes:
          task.schedule.maxDeliveryAgeMinutes == null
            ? ""
            : String(task.schedule.maxDeliveryAgeMinutes),
        filters: webhookFilterDrafts(task.schedule.filters),
        savedFilters: webhookFilterDrafts(task.schedule.filters),
      };
  }
}

export function parseIntervalMinutes(value: string): number {
  return Number(value.trim().replace(",", "."));
}

export function scheduleFromDraft(draft: ScheduleDraft): ScheduledTaskUpsertSchedule | null {
  if (draft.mode === "webhook") {
    const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
    if (maxDeliveryAgeMinutes === undefined) return null;
    const replayKey = draft.replayKey.trim();
    const coalesceKey = draft.coalesceKey.trim();
    if ([replayKey, coalesceKey].some((key) => key && !isWebhookDedupeTemplate(key))) return null;
    const coalesceWindowSeconds = draft.coalesceWindowSeconds?.trim()
      ? Number(draft.coalesceWindowSeconds)
      : undefined;
    if (
      coalesceWindowSeconds !== undefined &&
      (!Number.isInteger(coalesceWindowSeconds) ||
        coalesceWindowSeconds < 10 ||
        coalesceWindowSeconds > 3600)
    )
      return null;
    const parsedFilters = parseWebhookFilterDrafts(draft.filters);
    if (!("filters" in parsedFilters)) return null;
    // No secret is sent, so the server keeps the stored one.
    return {
      type: "webhook",
      signature: draft.signature,
      maxDeliveryAgeMinutes,
      ...(replayKey || coalesceKey || coalesceWindowSeconds !== undefined
        ? {
            dedupe: {
              ...(replayKey ? { replayKey } : {}),
              ...(coalesceKey ? { coalesceKey } : {}),
              ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
            },
          }
        : { dedupe: {} }),
      // Only edited filters are sent; the server keeps the stored ones otherwise.
      ...(webhookFilterDraftsChanged(draft.savedFilters, draft.filters)
        ? { filters: parsedFilters.filters }
        : {}),
    };
  }
  if (draft.mode === "once") {
    const runAt = new Date(draft.runAt);
    return Number.isNaN(runAt.getTime()) ? null : { type: "once", runAt: runAt.toISOString() };
  }
  if (draft.mode === "interval") {
    const minutes = parseIntervalMinutes(draft.intervalMinutes);
    const everyMs = Math.round(minutes * 60_000);
    return minutes >= 1 && Number.isSafeInteger(everyMs) ? { type: "interval", everyMs } : null;
  }
  const weekdays = [...new Set(draft.weekdays)].sort((a, b) => a - b);
  if (
    !/^([01]?\d|2[0-3]):[0-5]\d$/.test(draft.timeOfDay) ||
    weekdays.length === 0 ||
    weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  ) {
    return null;
  }
  return {
    type: "fixed_time",
    timeOfDay: draft.timeOfDay,
    ...(weekdays.length === 7 ? {} : { weekdays }),
  };
}

type Workspace = "worktree" | "root" | "existing_worktree";
export type ScheduledTaskDraft = PromptFileDraft & {
  readonly task: ScheduledTask | null;
  readonly title: string;
  readonly description: string;
  readonly prompt: string;
  /** The label tasks are listed and paused under; empty for none. */
  readonly group: string;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly modelSelection: ModelSelection | null;
  readonly modelSelectionIsExplicit: boolean;
  /** Runs the scheduled tasks default model instead of `modelSelection`. */
  readonly followsDefaultModel: boolean;
  /** Null follows the schedule's default until the user picks. */
  readonly catchUpMissedRun: boolean | null;
  /** Kept on every machine and synced. The editor lists no machines, so stored exclusions stay as they are. */
  readonly shared: boolean;
  readonly sharedExcludedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /** Machines not connected here that the user took out of the project's machine order. */
  readonly sharedRemovedMachineIds: ReadonlyArray<EnvironmentId>;
  readonly sharedRunOn: ScheduledTaskSharedRunOn;
  readonly schedule: ScheduleDraft;
  readonly runCondition: RunConditionDraft;
  readonly delegateProviders: ReadonlyArray<ProviderDriverKind>;
  readonly maxLiveRuns: string;
  readonly threadMode: ScheduledTaskThreadMode;
  readonly workspace: Workspace;
  readonly baseRef: string;
  readonly checkoutPath: string;
  readonly enabled: boolean;
  readonly startFromOrigin: boolean;
  readonly runtimeMode: RuntimeMode;
};

function draftSignature(draft: ScheduledTaskDraft): string {
  return JSON.stringify([
    draft.title,
    draft.description.trim(),
    draft.prompt,
    draft.promptSource,
    draft.promptFile.trim(),
    draft.group,
    draft.projectId,
    draft.threadId,
    draft.modelSelection?.instanceId,
    draft.modelSelection?.model,
    draft.modelSelection?.quotaAwareAuto === true,
    [...(draft.modelSelection?.options ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((option) => [option.id, option.value]),
    draft.followsDefaultModel,
    draft.catchUpMissedRun,
    draft.shared,
    draft.sharedRunOn,
    draft.sharedRemovedMachineIds,
    draft.schedule.mode,
    draft.schedule.timeOfDay,
    draft.schedule.runAt,
    [...draft.schedule.weekdays].sort((a, b) => a - b),
    draft.schedule.intervalMinutes,
    draft.schedule.maxDeliveryAgeMinutes,
    draft.schedule.replayKey,
    draft.schedule.coalesceKey,
    draft.schedule.coalesceWindowSeconds,
    draft.schedule.filters.map(({ path, op, value }) => [path, op, value]),
    draft.runCondition.command.trim(),
    draft.runCondition.command.trim() === "" ? null : draft.runCondition.timeoutSeconds.trim(),
    draft.delegateProviders,
    draft.maxLiveRuns.trim(),
    draft.threadMode,
    draft.workspace,
    draft.baseRef,
    draft.checkoutPath,
    draft.enabled,
    draft.startFromOrigin,
    draft.runtimeMode,
  ]);
}

/**
 * The target cannot store a check this draft carries, so saving there would silently drop it.
 * An unknown target (`null`: its config has not arrived) is not an older one, so it gets no verdict.
 */
export function runConditionLostOnTarget(input: {
  readonly targetSupportsRunConditions: boolean | null;
  readonly draft: Pick<ScheduledTaskDraft, "schedule" | "runCondition">;
}): boolean {
  return (
    input.targetSupportsRunConditions === false &&
    input.draft.schedule.mode !== "webhook" &&
    input.draft.runCondition.command.trim() !== ""
  );
}

export function hasScheduledTaskDraftChanges(
  initial: ScheduledTaskDraft,
  current: ScheduledTaskDraft,
): boolean {
  return draftSignature(initial) !== draftSignature(current);
}

export function moveDraftToThread(
  draft: ScheduledTaskDraft,
  thread: { readonly id: ThreadId; readonly projectId: ProjectId },
): ScheduledTaskDraft {
  return {
    ...withDraftProject(draft, thread.projectId),
    threadId: thread.id,
    threadMode: draft.threadMode === "new_thread" ? "continue" : draft.threadMode,
  };
}

/** Leaves the thread but keeps the mode. Matches MCP: new threads stay out of the shared checkout. */
export function unbindDraftFromThread(draft: ScheduledTaskDraft): ScheduledTaskDraft {
  if (draft.threadId === null) return draft;
  return {
    ...draft,
    threadId: null,
    ...(draft.workspace === "root"
      ? { workspace: "worktree" as const, startFromOrigin: true }
      : {}),
  };
}

export function changeDraftProject(
  draft: ScheduledTaskDraft,
  projectId: ProjectId,
): ScheduledTaskDraft {
  if (projectId === draft.projectId) return draft;
  return withDraftProject(unbindDraftFromThread(draft), projectId);
}

/** The draft on another project, without the removals it made from the old project's machine order. */
function withDraftProject(draft: ScheduledTaskDraft, projectId: ProjectId): ScheduledTaskDraft {
  if (projectId === draft.projectId) return draft;
  return { ...draft, projectId, sharedRemovedMachineIds: [] };
}

export function createDraft(
  projectId: ProjectId | null,
  modelSelection: ModelSelection | null,
): ScheduledTaskDraft {
  return {
    task: null,
    title: "",
    description: "",
    prompt: "",
    ...promptFileDraft(null),
    group: "",
    projectId,
    threadId: null,
    modelSelection,
    modelSelectionIsExplicit: false,
    followsDefaultModel: true,
    catchUpMissedRun: null,
    shared: false,
    sharedExcludedEnvironmentIds: [],
    sharedRemovedMachineIds: [],
    sharedRunOn: "every",
    schedule: DEFAULT_SCHEDULE,
    runCondition: runConditionDraft(null),
    delegateProviders: [],
    maxLiveRuns: liveRunLimitDraft(null),
    threadMode: "new_thread",
    workspace: "worktree",
    baseRef: "",
    checkoutPath: "",
    enabled: true,
    startFromOrigin: true,
    runtimeMode: "full-access",
  };
}

/** A new task like an existing one. It stores nothing yet, so its webhook filters are all sent. */
export function duplicateDraft(task: ScheduledTask, title: string): ScheduledTaskDraft {
  // A copy never shares the original's thread; a bound task's copy starts its own.
  const draft = unbindDraftFromThread(editDraft(task));
  return {
    ...draft,
    task: null,
    title,
    schedule: { ...draft.schedule, savedFilters: [] },
    savedPromptFile: null,
    promptLastRead: null,
  };
}

export function editDraft(task: ScheduledTask): ScheduledTaskDraft {
  return {
    task,
    title: task.title,
    description: task.description ?? "",
    prompt: task.prompt,
    ...promptFileDraft(task),
    group: task.group ?? "",
    projectId: task.projectId,
    threadId: task.threadId,
    modelSelection: task.modelSelection,
    modelSelectionIsExplicit: true,
    followsDefaultModel: task.followsDefaultModel === true,
    catchUpMissedRun: task.catchUpMissedRun ?? null,
    shared: task.shared != null,
    sharedExcludedEnvironmentIds: task.shared?.excludedEnvironmentIds ?? [],
    sharedRemovedMachineIds: [],
    sharedRunOn: task.shared?.runOn ?? "every",
    schedule: scheduleDraftForTask(task),
    runCondition: runConditionDraft(task),
    delegateProviders: task.delegateProviders ?? [],
    maxLiveRuns: liveRunLimitDraft(task),
    threadMode: scheduledTaskThreadMode(task),
    workspace: task.workspaceStrategy.type,
    baseRef: task.workspaceStrategy.type === "worktree" ? task.workspaceStrategy.baseRef : "",
    checkoutPath:
      task.workspaceStrategy.type === "existing_worktree"
        ? task.workspaceStrategy.worktreePath
        : "",
    enabled: task.enabled,
    startFromOrigin:
      task.workspaceStrategy.type === "worktree"
        ? (task.workspaceStrategy.startFromOrigin ?? false)
        : true,
    runtimeMode: task.runtimeMode,
  };
}
