import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import { t, msg } from "~/i18n";
import type {
  EnvironmentId,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderSession,
  OrchestrationV2UndeliveredResultSummary,
  ThreadId,
} from "@t3tools/contracts";
import type { SubagentStopTarget } from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type PendingBackgroundWorkPresentation,
  presentProviderGoal,
  presentUndeliveredResults,
  type RunStopPresentation,
} from "@t3tools/client-runtime/state/thread-execution";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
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
import { Fragment, type Ref } from "react";

import { HeldWorkHeadline, HeldWorkStateText } from "../HeldWorkState";
import { LiveDurationText } from "./BackgroundWorkDetails";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type { ThreadNotice } from "./threadNoticeSlot.logic";
import type { ThreadNowItem } from "./ThreadNow";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function extensionStatusBannerItem(
  statuses: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>,
): ThreadNotice | null {
  if (statuses.length === 0) return null;
  return {
    id: "pi-extension-status",
    producer: "extensionStatus",
    variant: "default",
    icon: <span>▸</span>,
    title: (
      <output>
        {t("Pi · {statuses}", { statuses: statuses.map((status) => status.text).join(" · ") })}
      </output>
    ),
  };
}

/** Subagents and side chats waiting on the user, unless the parent is itself waiting on them. */
export function childInputNowItem(
  input: {
    readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
    readonly parentAwaitingUser: boolean;
    // A task delegated to a linked environment lives there, not where the parent runs.
    readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
  },
  resolve: typeof t = t,
) {
  const { childThreadInputs, onOpenThread } = input;
  const first = childThreadInputs[0];
  if (!first || input.parentAwaitingUser) return null;
  const title = childThreadInputsTitle(childThreadInputs, resolve);
  return {
    id: `child-input:${first.id}`,
    key: scopedThreadKey({ environmentId: first.environmentId, threadId: first.id }),
    announce: title,
    // The only line at the end of the timeline that needs you gets the info color.
    icon: first.hasPendingApprovals ? (
      <ShieldQuestionIcon className="text-info-foreground" />
    ) : (
      <MessageCircleIcon className="text-info-foreground" />
    ),
    title,
    waitingLabel: childThreadInputs.every((child) => child.lineage.sideChat === true)
      ? resolve(msg("Side chat waiting"))
      : resolve(msg("Subagent waiting")),
    description: childThreadInputs.map((child, index) => (
      <Fragment key={scopedThreadKey({ environmentId: child.environmentId, threadId: child.id })}>
        {index > 0 ? " " : null}
        <span className="whitespace-nowrap">
          <InlineButton tone="muted" onClick={() => onOpenThread(child.id, child.environmentId)}>
            {threadDisplayTitle(child, resolve)}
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
export function goalNowItem(
  input: {
    readonly threadId: ThreadId;
    readonly goal: OrchestrationV2ProviderGoal;
    readonly isWorking: boolean;
    readonly onSendCommand: (text: string, failureMessage: string) => Promise<void>;
  },
  resolve: typeof t = t,
) {
  const { isWorking, onSendCommand } = input;
  const presentation = presentProviderGoal(input.goal, isWorking, resolve);
  return {
    id: `goal:${input.threadId}`,
    icon: <TargetIcon />,
    title: presentation.title,
    announce: presentation.title,
    meta: presentation.usage,
    actions: (
      <>
        <Popover>
          <PopoverTrigger render={<InlineButton />}>{t("Details")}</PopoverTrigger>
          <PopoverPopup side="top" width="md" padding="compact" aria-label={t("Goal objective")}>
            <p className="whitespace-pre-wrap wrap-anywhere text-sm">{presentation.objective}</p>
          </PopoverPopup>
        </Popover>
        {presentation.canResume && !isWorking ? (
          <>
            <InlineButton
              onClick={() =>
                void onSendCommand("/goal resume", resolve(msg("Failed to resume goal.")))
              }
            >
              {t("Resume")}
            </InlineButton>
            <span aria-hidden>·</span>
          </>
        ) : null}
        <InlineButton
          tone="muted"
          onClick={() => void onSendCommand("/goal clear", resolve(msg("Failed to clear goal.")))}
        >
          {t("Clear")}
        </InlineButton>
      </>
    ),
  };
}

/** A Stop the provider has not finished; Force stop once it stops answering. */
export function runStopNowItem(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly stop: RunStopPresentation;
  readonly canForceStop: boolean;
  readonly forceStopping: boolean;
  readonly onForceStop: () => void;
}) {
  const unresponsive = input.stop.state === "unresponsive";
  const requestedAtMs = Date.parse(input.stop.requestedAt);
  const title = unresponsive ? t("Agent not responding to Stop") : t("Stopping");
  return {
    id: `run-stop:${input.threadId}`,
    icon: unresponsive ? (
      <TriangleAlertIcon className="text-warning-foreground" />
    ) : (
      <CircleStopIcon />
    ),
    announce: title,
    title,
    description: unresponsive
      ? t("It may be short on memory. Force stop kills its processes.")
      : undefined,
    meta: <LiveDurationText environmentId={input.environmentId} startedAt={requestedAtMs} />,
    actions:
      unresponsive && input.canForceStop ? (
        <InlineButton disabled={input.forceStopping} onClick={input.onForceStop}>
          {input.forceStopping ? t("Force stopping...") : t("Force stop")}
        </InlineButton>
      ) : null,
  };
}

/** A working thread quiet past its stall limit, with how long since its last event. */
export function stalledNowItem(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly lastEventAt: number;
}) {
  const title = t("Stalled: no events from the agent");
  return {
    id: `stalled:${input.threadId}`,
    icon: <TimerOffIcon className="text-warning-foreground" />,
    title,
    announce: title,
    meta: <LiveDurationText environmentId={input.environmentId} startedAt={input.lastEventAt} />,
    actions: null,
  };
}

export function backgroundWorkNowItem(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly presentation: PendingBackgroundWorkPresentation | null;
  readonly detailsTrigger: Ref<HTMLButtonElement>;
  readonly showDetails: () => void;
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
  readonly stoppingTaskId: string | null;
  readonly onStopTask: (key: string, target: SubagentStopTarget) => void;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
}) {
  const { presentation, environmentId, onOpenThread } = input;
  if (!presentation) return null;
  const rows = presentation.items;
  const only = rows.length === 1 ? rows[0] : undefined;
  const state = (row: (typeof rows)[number]) => (
    <>
      {row.held ? (
        <HeldWorkStateText
          item={row}
          environmentId={environmentId}
          childThreadId={row.childThreadId}
        />
      ) : null}
      {row.startedAtMs === null ? null : (
        <LiveDurationText environmentId={environmentId} startedAt={row.startedAtMs} />
      )}
    </>
  );
  const open = (row: (typeof rows)[number]) => {
    const child = row.childThreadId;
    return child ? (
      <InlineButton
        tone="muted"
        aria-label={t("Open {task}", { task: row.label })}
        onClick={() => onOpenThread(child, row.remote?.environmentId ?? environmentId)}
      >
        {t("Open")}
      </InlineButton>
    ) : null;
  };
  return {
    id: `background-work:${input.threadId}`,
    key: `background-work:${scopedThreadKey(input)}`,
    icon: rows.every((row) => row.kind !== "subagent") ? <TerminalIcon /> : <CircleDashedIcon />,
    title:
      !only && presentation.waiting ? (
        <HeldWorkHeadline items={rows.filter((row) => row.held)} fallback={presentation.title} />
      ) : (
        presentation.title
      ),
    announce: presentation.waiting ? t("Waiting for background work") : t("Background work"),
    description: only?.item?.type === "subagent" ? only.item.progress : undefined,
    meta: only ? state(only) : null,
    rows: only
      ? undefined
      : rows.map((row) => {
          const { stopTarget } = row;
          return (
            <li key={row.key} className="flex min-w-0 items-center gap-2.5">
              <span className="min-w-0 flex-1 truncate">
                <span className="text-foreground/80">{row.label}</span>
                {row.item?.type === "subagent" && row.item.progress ? (
                  <span className="ms-1.5 text-muted-foreground">{row.item.progress}</span>
                ) : null}
              </span>
              {state(row)}
              {open(row)}
              {stopTarget ? (
                <InlineButton
                  tone="muted"
                  aria-label={t("Stop {task}", { task: row.label })}
                  disabled={input.stopDisabled || input.stoppingTaskId !== null}
                  onClick={() => input.onStopTask(row.key, stopTarget)}
                >
                  {input.stoppingTaskId === row.key ? t("Stopping...") : t("Stop")}
                </InlineButton>
              ) : null}
            </li>
          );
        }),
    actions: (
      <>
        <InlineButton ref={input.detailsTrigger} aria-haspopup="dialog" onClick={input.showDetails}>
          {t("Details")}
        </InlineButton>
        {only ? open(only) : null}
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

/**
 * Finished delegated tasks and commands whose results have not yet been delivered to this thread.
 * Never offers Stop, which belongs strictly to executing work and would discard saved results.
 */
export function undeliveredResultsNowItem(
  input: {
    readonly threadId: ThreadId;
    readonly summary: OrchestrationV2UndeliveredResultSummary | null | undefined;
    readonly onOpenThread: (threadId: ThreadId) => void;
  },
  resolve: typeof t = t,
): ThreadNowItem | null {
  const presentation = presentUndeliveredResults(input.summary, resolve);
  if (presentation === null) return null;
  const [only] =
    presentation.items.length === 1 && presentation.count === 1 ? presentation.items : [];
  const onlyThreadId = only?.childThreadId;
  const allCommands =
    input.summary?.counts !== undefined
      ? input.summary.counts.subagent === 0 && input.summary.counts.command > 0
      : presentation.items.every((item) => item.kind === "command");
  return {
    id: `undelivered-results:${input.threadId}`,
    icon: allCommands ? <TerminalIcon /> : <CircleDashedIcon />,
    title: presentation.title,
    rows: only
      ? undefined
      : presentation.items.map((item) => (
          <li key={item.taskId} className="flex min-w-0 items-center gap-2.5">
            <span className="min-w-0 flex-1 truncate">
              <span className="text-foreground/80">{item.label}</span>
            </span>
            <span className="shrink-0">{resolve(msg("Finished · waiting to continue"))}</span>
            {item.childThreadId === undefined ? null : (
              <InlineButton
                tone="muted"
                aria-label={t("Open {task}", { task: item.label })}
                onClick={() => input.onOpenThread(item.childThreadId!)}
              >
                {t("Open")}
              </InlineButton>
            )}
          </li>
        )),
    actions:
      only !== undefined ? (
        <>
          <span className="shrink-0">{resolve(msg("Finished · waiting to continue"))}</span>
          {onlyThreadId === undefined ? null : (
            <InlineButton tone="muted" onClick={() => input.onOpenThread(onlyThreadId)}>
              {t("Open")}
            </InlineButton>
          )}
        </>
      ) : undefined,
  };
}

/** The local checkout moved off the branch this thread last ran on. */
export function branchMismatchBannerItem(
  input: {
    readonly mismatchKey: string;
    readonly mismatch: { readonly threadBranch: string; readonly currentBranch: string };
    readonly restoreDisabled: boolean;
    readonly restoring: boolean;
    readonly onRestore: () => void;
    readonly onDismiss: () => void;
  },
  resolve: typeof t = t,
): ThreadNotice {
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
    dismissLabel: resolve(msg("Dismiss branch change notice")),
    onDismiss: input.onDismiss,
  };
}
