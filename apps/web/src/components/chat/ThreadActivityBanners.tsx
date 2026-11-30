import { t, tx } from "~/i18n";
import type {
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderGoal,
  OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import {
  pendingTaskSubagent,
  resolveSubagentStopTarget,
  type SubagentStopTarget,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  presentPendingBackgroundWork,
  presentProviderGoal,
  type RunStopPresentation,
} from "@t3tools/client-runtime/state/thread-execution";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { backgroundTaskHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as DateTime from "effect/DateTime";
import {
  CircleDashedIcon,
  CircleStopIcon,
  GitBranchIcon,
  MessageCircleIcon,
  ShieldQuestionIcon,
  TargetIcon,
  TerminalIcon,
  TimerOffIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Fragment } from "react";
import { tickTextContent } from "~/lib/tickTextContent";
import { HeldWorkHeadline, HeldWorkStateText } from "../HeldWorkState";
import { Button, InlineButton } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ThreadNotice } from "./threadNoticeSlot.logic";
import type { ThreadNowItem } from "./ThreadNow";

/** Subagents and side chats waiting on the user, unless the parent is itself waiting on them. */
export function childInputNowItem(input: {
  readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
  readonly parentAwaitingUser: boolean;
  // A task delegated to a linked environment lives there, not where the parent runs.
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
}): (ThreadNowItem & { readonly waitingLabel: string }) | null {
  const { childThreadInputs, onOpenThread } = input;
  const first = childThreadInputs[0];
  if (!first || input.parentAwaitingUser) return null;
  return {
    id: `child-input:${first.id}`,
    // The only line at the end of the timeline that needs you gets the info color.
    icon: first.hasPendingApprovals ? (
      <ShieldQuestionIcon className="text-info-foreground" />
    ) : (
      <MessageCircleIcon className="text-info-foreground" />
    ),
    title: childThreadInputsTitle(childThreadInputs),
    waitingLabel: childThreadInputs.every((child) => child.lineage.sideChat === true)
      ? t("Side chat waiting")
      : t("Subagent waiting"),
    description: childThreadInputs.map((child, index) => (
      <Fragment key={child.id}>
        {index > 0 ? " " : null}
        <span className="whitespace-nowrap">
          <InlineButton tone="muted" onClick={() => onOpenThread(child.id, child.environmentId)}>
            {child.title}
          </InlineButton>
          {index < childThreadInputs.length - 1 ? "," : null}
        </span>
      </Fragment>
    )),
    actions: (
      <InlineButton onClick={() => onOpenThread(first.id, first.environmentId)}>
        {first.hasPendingApprovals ? t("Open approval") : t("Open question")}
      </InlineButton>
    ),
  };
}

/** The thread's goal, for the end of the timeline. */
export function goalNowItem(input: {
  readonly threadId: ThreadId;
  readonly goal: OrchestrationV2ProviderGoal;
  readonly isWorking: boolean;
  readonly onSendCommand: (text: string, failureMessage: string) => Promise<void>;
}): ThreadNowItem {
  const { isWorking, onSendCommand } = input;
  const presentation = presentProviderGoal(input.goal, isWorking);
  return {
    id: `goal:${input.threadId}`,
    icon: <TargetIcon />,
    title: t("{title}: {objective}", {
      title: presentation.title,
      objective: presentation.objective,
    }),
    description: presentation.usage ?? undefined,
    // Clear stops goal work; Resume would stop unrelated work, so it waits.
    actions: (
      <>
        {presentation.canResume && !isWorking ? (
          <>
            <InlineButton
              onClick={() => void onSendCommand("/goal resume", t("Failed to resume goal."))}
            >
              {t("Resume")}
            </InlineButton>
            <span aria-hidden>·</span>
          </>
        ) : null}
        <InlineButton
          tone="muted"
          onClick={() => void onSendCommand("/goal clear", t("Failed to clear goal."))}
        >
          {t("Clear")}
        </InlineButton>
      </>
    ),
  };
}

/** A Stop the provider has not finished; Force stop once it stops answering. */
export function runStopNowItem(input: {
  readonly threadId: ThreadId;
  readonly stop: RunStopPresentation;
  readonly canForceStop: boolean;
  readonly forceStopping: boolean;
  readonly onForceStop: () => void;
}): ThreadNowItem {
  const unresponsive = input.stop.state === "unresponsive";
  const requestedAtMs = Date.parse(input.stop.requestedAt);
  return {
    id: `run-stop:${input.threadId}`,
    icon: unresponsive ? (
      <TriangleAlertIcon className="text-warning-foreground" />
    ) : (
      <CircleStopIcon />
    ),
    title: unresponsive ? t("Agent not responding to Stop") : t("Stopping"),
    description: unresponsive
      ? t("It may be short on memory. Force stop kills its processes.")
      : undefined,
    actions: (
      <>
        <span
          ref={tickTextContent(
            (nowMs) => formatDuration(Math.max(1_000, nowMs - requestedAtMs)),
            true,
          )}
          className="tabular-nums"
        />
        {unresponsive && input.canForceStop ? (
          <InlineButton disabled={input.forceStopping} onClick={input.onForceStop}>
            {input.forceStopping ? t("Force stopping...") : t("Force stop")}
          </InlineButton>
        ) : null}
      </>
    ),
  };
}

/** A working thread quiet past its stall limit, with how long since its last event. */
export function stalledNowItem(input: {
  readonly threadId: ThreadId;
  readonly lastEventAt: number;
}): ThreadNowItem {
  return {
    id: `stalled:${input.threadId}`,
    icon: <TimerOffIcon className="text-warning-foreground" />,
    title: t("Stalled: no events from the agent"),
    actions: (
      <span
        ref={tickTextContent(
          (nowMs) => formatDuration(Math.max(0, nowMs - input.lastEventAt)),
          true,
        )}
        className="tabular-nums"
      />
    ),
  };
}

/** Background commands and subagents, for the end of the timeline. */
export function backgroundWorkNowItem(input: {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
  /** The task whose own Stop is in flight. */
  readonly stoppingTaskId: string | null;
  readonly onStopTask: (taskId: string, target: SubagentStopTarget) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
}): ThreadNowItem | null {
  const { onOpenThread } = input;
  const presentation = presentPendingBackgroundWork(input.tasks);
  if (presentation === null) return null;
  const rows = presentation.items.map((task) => {
    const itemKey =
      input.tasks.find((pending) => pending.taskId === task.taskId)?.nativeItemId ?? task.taskId;
    // Same key derivePendingBackgroundWork gives turn-item tasks; subagent items carry progress.
    const item = input.turnItems.findLast(
      (candidate) => (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey,
    );
    const subagent = item?.type === "subagent" ? item : undefined;
    const command = item?.type === "command_execution" ? item.input : subagent?.command?.command;
    const childThreadId = task.childThreadId ?? subagent?.childThreadId ?? undefined;
    const record =
      task.kind === "subagent"
        ? (input.subagents.find((candidate) => candidate.id === subagent?.subagentId) ??
          pendingTaskSubagent({ ...task, childThreadId }, input.subagents))
        : undefined;
    return {
      task,
      label:
        command !== undefined && commandDisplayText(command) === task.label ? (
          <span className="font-mono in-data-[slot=popover-popup]:whitespace-pre-wrap">
            {task.label}
          </span>
        ) : task.label.includes("\n") ? (
          <span className="in-data-[slot=popover-popup]:whitespace-pre-wrap">{task.label}</span>
        ) : (
          task.label
        ),
      activity: subagent?.progress?.replace(/\s+/gu, " ").trim() || null,
      startedAtMs: item?.startedAt ? DateTime.toEpochMillis(item.startedAt) : task.startedAtMs,
      childThreadId: childThreadId ?? record?.childThreadId ?? undefined,
      // Commands and monitors have no Stop of their own; the line's Stop ends them.
      stopTarget: record === undefined ? null : resolveSubagentStopTarget(record),
    };
  });
  const heldTaskIds = new Set(
    input.tasks.filter((task) => backgroundTaskHoldsCompletion(task)).map((task) => task.taskId),
  );
  const stateText = (row: (typeof rows)[number], className = "ms-1.5 text-muted-foreground") =>
    heldTaskIds.has(row.task.taskId) ? (
      <HeldWorkStateText
        item={row.task}
        environmentId={input.environmentId}
        childThreadId={row.childThreadId}
        className={className}
      />
    ) : null;
  const [only] = rows.length === 1 ? rows : [];
  const isCommand = (row: (typeof rows)[number]) => row.task.kind !== "subagent";
  const onlyThreadId = only?.childThreadId;
  const startedAtMs = only?.startedAtMs ?? null;
  return {
    id: `background-work:${input.threadId}`,
    icon: rows.every(isCommand) ? <TerminalIcon /> : <CircleDashedIcon />,
    title:
      only && typeof only.label !== "string" && only.task.label !== only.task.kind ? (
        <>
          {presentation.waiting
            ? tx("Waiting · {task}", { task: only.label })
            : tx("Running · {task}", { task: only.label })}
          {stateText(only)}
        </>
      ) : only ? (
        <>
          {presentation.title}
          {stateText(only)}
        </>
      ) : presentation.waiting ? (
        <HeldWorkHeadline
          items={presentation.items.filter((item) => heldTaskIds.has(item.taskId))}
          fallback={presentation.title}
        />
      ) : (
        presentation.title
      ),
    description: only?.activity,
    rows: only
      ? undefined
      : rows.map((row) => {
          const { stopTarget, childThreadId } = row;
          const stopping = input.stoppingTaskId === row.task.taskId;
          return (
            <li key={row.task.taskId} className="flex min-w-0 items-center gap-2.5">
              <span className="min-w-0 flex-1 truncate">
                <span className="text-foreground/80">{row.label}</span>
                {row.activity ? (
                  <span className="ms-1.5 text-muted-foreground/60 light:text-muted-foreground/80">
                    {row.activity}
                  </span>
                ) : null}
                {stateText(row)}
              </span>
              {childThreadId === undefined ? null : (
                <InlineButton
                  tone="muted"
                  aria-label={t("Open {task}", { task: row.task.label })}
                  onClick={() => onOpenThread(childThreadId)}
                >
                  {t("Open")}
                </InlineButton>
              )}
              {stopTarget === null ? null : (
                <InlineButton
                  tone="muted"
                  aria-label={t("Stop {task}", { task: row.task.label })}
                  disabled={input.stopDisabled || input.stoppingTaskId !== null}
                  onClick={() => input.onStopTask(row.task.taskId, stopTarget)}
                >
                  {stopping ? t("Stopping...") : t("Stop")}
                </InlineButton>
              )}
            </li>
          );
        }),
    actions: (
      <>
        {startedAtMs === null ? null : (
          <>
            <span
              ref={tickTextContent(
                (nowMs) => formatDuration(Math.max(1_000, nowMs - startedAtMs)),
                true,
              )}
              className="tabular-nums"
            />
            <span aria-hidden>·</span>
          </>
        )}
        {onlyThreadId === undefined ? null : (
          <InlineButton tone="muted" onClick={() => onOpenThread(onlyThreadId)}>
            {t("Open")}
          </InlineButton>
        )}
        <InlineButton
          tone="muted"
          disabled={input.stopDisabled}
          onClick={() => void input.onStop()}
        >
          {input.stopping ? t("Stopping...") : only ? t("Stop") : t("Stop all")}
        </InlineButton>
      </>
    ),
  };
}

/** The local checkout moved off the branch this thread last ran on. */
export function branchMismatchBannerItem(input: {
  readonly mismatchKey: string;
  readonly mismatch: { readonly threadBranch: string; readonly currentBranch: string };
  readonly restoreDisabled: boolean;
  readonly restoring: boolean;
  readonly onRestore: () => void;
  readonly onDismiss: () => void;
}): ThreadNotice {
  const { mismatch } = input;
  return {
    id: `branch-mismatch:${input.mismatchKey}`,
    producer: "branchMismatch",
    announcement: t("Branch changed from {from}", { from: mismatch.threadBranch }),
    variant: "info",
    icon: <GitBranchIcon />,
    title: (
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="shrink-0 font-normal text-muted-foreground">
          {t("Branch changed from")}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <code className="min-w-0 truncate font-medium text-foreground">
                {mismatch.threadBranch}
              </code>
            }
          />
          <TooltipPopup side="top">
            {t("This thread last ran on {from}. Sending will continue on {to}.", {
              from: mismatch.threadBranch,
              to: mismatch.currentBranch,
            })}
          </TooltipPopup>
        </Tooltip>
      </span>
    ),
    actions: (
      <Button size="xs" variant="ghost" disabled={input.restoreDisabled} onClick={input.onRestore}>
        {input.restoring ? t("Restoring...") : t("Restore branch")}
      </Button>
    ),
    dismissLabel: t("Dismiss branch change notice"),
    onDismiss: input.onDismiss,
  };
}
