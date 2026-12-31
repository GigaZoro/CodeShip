import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import type { AutomationRepair, ScopedThreadRef } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  OperatorBlocker,
  OperatorBlockerKind,
  OperatorBlockerSelection,
} from "@t3tools/client-runtime/state/operator-blockers";
import { signInWalkEntries } from "@t3tools/client-runtime/state/manualStepsSignIn.logic";
import type { DetectedManualStepEntry } from "@t3tools/client-runtime/state/manualSteps";
import { memoryStarvationText } from "@t3tools/client-runtime/scheduled-task-run-condition";
import { describeUsageHold } from "@t3tools/client-runtime/usage-holds";
import { Link } from "@tanstack/react-router";
import {
  ChevronRightIcon,
  CircleDollarSignIcon,
  HandIcon,
  KeyRoundIcon,
  MemoryStickIcon,
  PauseCircleIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "~/lib/utils";
import { useThreadTitle } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { RetryAccountButton } from "../chat/RetryAccountButton";
import { detectedStepText } from "../manualSteps/detectedManualStep";
import { Button, InlineButton } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { toastManager } from "../ui/toast";
import { t, tn } from "~/i18n";

/** The heading of a collapsible group in the box, so System items and repairs read alike. */
const GROUP_TOGGLE_CLASS =
  "flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none select-none hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

type UsageHoldBlocker = Extract<OperatorBlocker, { kind: "usage-hold" }>;

export type SystemBlockerSelection = Pick<
  OperatorBlockerSelection<unknown>,
  "blockers" | "visible" | "hidden" | "batches"
>;

export type AutomationRepairGroup = {
  readonly key: string;
  readonly reason: AutomationRepair["reason"];
  readonly detail: string | undefined;
  readonly threads: ReadonlyArray<Pick<EnvironmentThreadShell, "id" | "environmentId" | "title">>;
};

/** Releases an account's hold, so its next turn tries it again. */
function useRetryUsageHold() {
  const retryUsageLimit = useAtomCommand(serverEnvironment.retryUsageLimit, {
    reportFailure: false,
  });
  const checkApiCredit = useAtomCommand(serverEnvironment.checkApiCredit, { reportFailure: false });
  return async ({ hold }: UsageHoldBlocker) => {
    const result = await (hold.hold.apiCredit ? checkApiCredit : retryUsageLimit)({
      environmentId: hold.environmentId,
      input: { instanceId: hold.instanceId },
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  };
}

function HoldRetryButton(props: {
  readonly blocker: UsageHoldBlocker;
  /** The id of the row's note that an API-credit check can bill. */
  readonly describedBy?: string;
}) {
  const { hold } = props.blocker;
  const retry = useRetryUsageHold();
  const action = hold.hold.apiCredit
    ? serverEnvironment.checkApiCredit
    : serverEnvironment.retryUsageLimit;
  const canRetry = useAtomValue(action.permissionAtom(hold.environmentId));
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  if (!canRetry) return null;
  return (
    <RetryAccountButton
      apiCredit={hold.hold.apiCredit === true}
      variant="outline"
      compact
      accountName={`${hold.accountName} (${hold.machine})`}
      {...(props.describedBy === undefined ? {} : { describedBy: props.describedBy })}
      formatTime={(isoDate) => formatUpcomingTimestamp(isoDate, timestampFormat)}
      onRetry={() => retry(props.blocker)}
    />
  );
}

/** Opens the chat that waits for a step; hidden while this client is not connected to its machine. */
function StepChatLink({ chat }: { readonly chat: ScopedThreadRef }) {
  const title = useThreadTitle(chat);
  if (title === null) return null;
  return (
    <InlineButton
      tone="muted"
      render={
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId: chat.environmentId, threadId: chat.threadId }}
        />
      }
      aria-label={t("Open chat: {chat}", { chat: title })}
    >
      {t("Open chat")}
    </InlineButton>
  );
}

function BlockerRow(props: {
  readonly blocker: OperatorBlocker;
  readonly onSignIn: (entries: ReadonlyArray<DetectedManualStepEntry>) => void;
  readonly index: number;
  /** The group's first action, which a short box keeps whole in view. */
  readonly lead: boolean;
}) {
  const { blocker } = props;
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const noteId = useId();
  let note: string | null = null;
  let icon = <HandIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  let title: string;
  let machineName: string | null = null;
  let detail: string;
  let action: ReactNode;
  switch (blocker.kind) {
    case "provider-sign-in":
    case "mcp-sign-in": {
      const text = detectedStepText(blocker.entry);
      const { machine } = blocker.entry.step;
      icon = <KeyRoundIcon aria-hidden className="size-3.5 shrink-0 text-destructive-foreground" />;
      title = text.step;
      // Not beside the title, where a long account name would cut it off.
      detail = `${machine}: ${text.detail}`;
      action = (
        <Button
          size="xs"
          variant="outline"
          aria-label={`${text.step} (${machine})`}
          onClick={() => props.onSignIn([blocker.entry])}
        >
          {t("Sign in")}
        </Button>
      );
      break;
    }
    case "usage-hold": {
      const { accountName, hold, machine } = blocker.hold;
      icon = <PauseCircleIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />;
      title = accountName;
      if (hold.apiCredit === true) {
        detail = `${machine}: ${t("API credit exhausted")}`;
        // Checking API credit can issue a billable request, so the row says so before the click.
        // The Usage page explains the check in full; this column has room for one line.
        note = t("The check may be billed");
      } else {
        // Beside the account, so the usual reason fits on one line and the row keeps to 44px.
        machineName = machine;
        detail = describeUsageHold(hold, (isoDate) =>
          formatUpcomingTimestamp(isoDate, timestampFormat),
        );
      }
      action = hold.chargeStopped ? null : (
        <HoldRetryButton blocker={blocker} {...(note === null ? {} : { describedBy: noteId })} />
      );
      break;
    }
    case "memory-starved": {
      const { starvation } = blocker;
      icon = <MemoryStickIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />;
      title = t("Scheduled runs skipped for memory");
      machineName = starvation.machine;
      detail = memoryStarvationText(starvation, (isoDate) =>
        formatDayAwareTimestamp(isoDate, timestampFormat),
      );
      action = (
        <InlineButton
          render={<Link to="/scheduled-tasks" />}
          aria-label={t("Open scheduled tasks on {machine}", { machine: starvation.machine })}
        >
          {t("Open")}
        </InlineButton>
      );
      break;
    }
    case "manual-step": {
      const { lead, machines, steps } = blocker;
      if (lead.kind === "needs-you") {
        icon = (
          <CircleDollarSignIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
        );
      }
      title = blocker.label;
      if (steps.length > 1) {
        machineName = machines.join(", ");
        detail = `${tn(steps.length, "{count} step", "{count} steps")} · ${lead.title}`;
      } else {
        detail = lead.machine;
      }
      action = (
        <span className="flex flex-col items-end gap-2">
          <InlineButton
            render={<Link to="/manual-steps" search={{ step: lead.threadId }} />}
            aria-label={t("Open manual step: {step}", { step: lead.title })}
          >
            {t("Open")}
          </InlineButton>
          {lead.chat ? <StepChatLink chat={lead.chat} /> : null}
        </span>
      );
      break;
    }
  }
  return (
    <li
      data-system-row={props.index}
      data-needs-you-lead={props.lead ? "" : undefined}
      data-ui-usage={`system-blocker:${blocker.kind}`}
      className="flex min-h-11 list-none items-start gap-1.5 rounded-md px-2 py-1"
    >
      {/* Centres the icon on the 20px title line. */}
      <span className="mt-[3px] flex shrink-0">{icon}</span>
      <span className="min-w-0 flex-1">
        {note === null ? (
          <span className="line-clamp-2 text-sm wrap-anywhere">
            {title}
            {machineName === null ? null : (
              <span className="text-xs text-muted-foreground"> {machineName}</span>
            )}
          </span>
        ) : (
          // A one-line title keeps what the click costs in view when the list shows a single row.
          <>
            <span className="flex text-sm">
              <MiddleTruncate value={title} />
            </span>
            <span id={noteId} className="block text-xs text-muted-foreground">
              {note}
            </span>
          </>
        )}
        <span className="line-clamp-3 text-xs wrap-anywhere text-muted-foreground">{detail}</span>
      </span>
      {/* The size of the Sign in and Retry buttons that share this column. */}
      <span className="shrink-0 text-xs">{action}</span>
    </li>
  );
}

const BATCH_LABELS: Record<
  Exclude<OperatorBlockerKind, "manual-step" | "memory-starved">,
  (count: number) => { readonly text: string; readonly name: string }
> = {
  "provider-sign-in": (count) => ({
    text: t("Sign in to all ({count})", { count }),
    name: tn(
      count,
      "Sign in to all {count} expired provider sign-in",
      "Sign in to all {count} expired provider sign-ins",
    ),
  }),
  "mcp-sign-in": (count) => ({
    text: t("Sign in to all ({count})", { count }),
    name: tn(
      count,
      "Sign in to all {count} MCP server sign-in",
      "Sign in to all {count} MCP server sign-ins",
    ),
  }),
  "usage-hold": (count) => ({
    text: t("Retry all ({count})", { count }),
    name: tn(count, "Retry all {count} held account", "Retry all {count} held accounts"),
  }),
};

/**
 * Things that stop agents until the user acts: expired sign-ins, MCP sign-ins, machines whose
 * memory refuses every scheduled run, held accounts and manual steps. It sits under the threads
 * that wait on an answer and collapses to three rows; "and N more" lists the rest in place, each
 * with its own action.
 */
export function SidebarNeedsYouSystemGroup(props: {
  readonly selection: SystemBlockerSelection;
  /** Starts the guided sign-in walk, which the sidebar owns so it outlives this group. */
  readonly onSignIn: (entries: ReadonlyArray<DetectedManualStepEntry>) => void;
}) {
  const { blockers, visible, hidden, batches } = props.selection;
  const [open, setOpen] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? blockers : visible;
  const [retryingAll, setRetryingAll] = useState(false);
  const retry = useRetryUsageHold();
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const focusedRow = useRef<number | null>(null);
  const rowKeys = shown.map((blocker) => blocker.key).join("\n");

  // A resolved row leaves the list and takes focus with it; the next row, or the group's own
  // button when none is left, keeps the keyboard where the user was working.
  const lastRowKeys = useRef(rowKeys);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus after a row unmounts
  useEffect(() => {
    if (lastRowKeys.current === rowKeys) return;
    lastRowKeys.current = rowKeys;
    const root = rootRef.current;
    const index = focusedRow.current;
    if (root === null || index === null || document.activeElement !== document.body) return;
    const rows = root.querySelectorAll<HTMLElement>("[data-system-row]");
    const target = rows[Math.min(index, rows.length - 1)]?.querySelector<HTMLElement>("button, a");
    // The last blocker took the whole group with it, so the box's own first row is next.
    const box = root.closest("section");
    const next =
      target ??
      root.querySelector<HTMLElement>("[data-system-toggle]") ??
      box?.querySelector<HTMLElement>("[data-sidebar-row]") ??
      // Only the while-away strip is left.
      box?.querySelector<HTMLElement>("button:not(:disabled), a[href]");
    // Focusing a row of this group records it again.
    focusedRow.current = null;
    // The rows scroll in a short box, so the next one may sit out of view.
    next?.scrollIntoView({ block: "nearest" });
    next?.focus({ preventScroll: true });
  }, [rowKeys]);

  // A busy button drops focus without a blur that says where the user went next, so a click or
  // focus outside the group is what tells that they left.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the document
  useEffect(() => {
    const forgetRow = (event: Event) => {
      if (!rootRef.current?.contains(event.target as Node)) focusedRow.current = null;
    };
    document.addEventListener("pointerdown", forgetRow, true);
    document.addEventListener("focusin", forgetRow, true);
    return () => {
      document.removeEventListener("pointerdown", forgetRow, true);
      document.removeEventListener("focusin", forgetRow, true);
    };
  }, []);

  // Stays mounted while empty, so the effect above can still move focus when the last row goes.
  if (blockers.length === 0) return <div ref={rootRef} />;

  const retryAll = async (holds: ReadonlyArray<UsageHoldBlocker>) => {
    setRetryingAll(true);
    const results = await Promise.allSettled(holds.map((blocker) => retry(blocker)));
    setRetryingAll(false);
    const failed = results.filter((result) => result.status === "rejected").length;
    const stillLimited = results.filter(
      (result) => result.status === "fulfilled" && result.value.limitedUntil !== undefined,
    ).length;
    const released = holds.length - failed - stillLimited;
    toastManager.add({
      type: failed + stillLimited > 0 ? "warning" : "success",
      title: tn(released, "Released {count} account", "Released {count} accounts"),
      description:
        failed + stillLimited > 0
          ? t("{limited} still limited, {failed} could not be released.", {
              limited: stillLimited,
              failed,
            })
          : t("Their next turns try them again."),
      data: { source: "user-action" },
    });
  };
  const batchAction = (batch: (typeof batches)[number], index: number) => {
    const label = BATCH_LABELS[batch.kind](batch.members.length);
    const run =
      batch.kind === "usage-hold"
        ? () => void retryAll(batch.members)
        : () => props.onSignIn(signInWalkEntries(batch.members.map((blocker) => blocker.entry)));
    return (
      <Button
        key={batch.kind}
        data-needs-you-lead={index === 0 ? "" : undefined}
        size="xs"
        variant="outline"
        aria-label={label.name}
        disabled={batch.kind === "usage-hold" && retryingAll}
        onClick={run}
      >
        {label.text}
      </Button>
    );
  };

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={t("System items")}
      data-testid="sidebar-needs-you-system"
      data-sidebar-tree-exempt=""
      className="contents"
      onFocus={(event) => {
        const row = (event.target as HTMLElement).closest<HTMLElement>("[data-system-row]");
        focusedRow.current = row ? Number(row.dataset.systemRow) : null;
      }}
      onBlur={({ relatedTarget, target }) => {
        // The document listeners above see focus that goes somewhere else.
        if (relatedTarget !== null) return;
        // With no destination the user left, unless the button went away, is busy, or the
        // whole window lost focus. A removal finishes after this handler, so look then.
        queueMicrotask(() => {
          if (
            target.isConnected &&
            !target.matches(":disabled") &&
            document.activeElement !== target
          ) {
            focusedRow.current = null;
          }
        });
      }}
    >
      <button
        type="button"
        data-system-toggle=""
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((current) => !current)}
        className={GROUP_TOGGLE_CLASS}
      >
        <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0", open && "rotate-90")} />
        <span className="min-w-0 flex-1 truncate text-left">{t("System items")}</span>
        <span className="tabular-nums">{blockers.length}</span>
      </button>
      <div id={listId} hidden={!open} className="contents">
        {batches.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 px-2 pb-1">{batches.map(batchAction)}</div>
        ) : null}
        <ul aria-label={t("Blocked by the system")} className="flex flex-col gap-px">
          {shown.map((blocker, index) => (
            <BlockerRow
              key={blocker.key}
              blocker={blocker}
              index={index}
              lead={index === 0 && batches.length === 0}
              onSignIn={props.onSignIn}
            />
          ))}
          {hidden > 0 ? (
            <li className="list-none px-2 pt-0.5 text-xs">
              <InlineButton
                tone="muted"
                aria-expanded={showAll}
                onClick={() => setShowAll((current) => !current)}
              >
                {showAll ? t("Show fewer") : t("and {count} more", { count: hidden })}
              </InlineButton>
            </li>
          ) : null}
        </ul>
      </div>
    </div>
  );
}

/** Repairs are informational. Keep these out of the system count and the retry-all actions. */
export function AutomationRepairRows(props: {
  groups: ReadonlyArray<AutomationRepairGroup>;
  onOpen: (ref: ScopedThreadRef) => void;
}) {
  const [open, setOpen] = useState(true);
  const listId = useId();
  if (props.groups.length === 0) return null;
  const label = t("Automation could not fix these problems");
  const chatCount = props.groups.reduce((sum, group) => sum + group.threads.length, 0);
  return (
    <section aria-label={label} className="contents">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((current) => !current)}
        className={GROUP_TOGGLE_CLASS}
      >
        <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0", open && "rotate-90")} />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        <span className="tabular-nums">{chatCount}</span>
      </button>
      <ul id={listId} hidden={!open} aria-label={label} className="px-2 pb-1">
        {props.groups.map((group) => {
          const cause =
            group.reason === "unlanded"
              ? t("Unmerged changes")
              : group.reason === "stalled"
                ? t("Run stalled")
                : (group.detail ?? t("Run failed"));
          return (
            <li key={group.key} className="list-none">
              <details className="group/repair">
                <summary className="flex cursor-pointer list-none items-start gap-1 rounded-sm py-1 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon
                    aria-hidden
                    className="mt-[3px] size-3.5 shrink-0 text-muted-foreground group-open/repair:rotate-90"
                  />
                  {/* A raw error can run for lines; the whole text shows once its cause opens. */}
                  <span className="line-clamp-2 min-w-0 wrap-anywhere group-open/repair:line-clamp-none">
                    {cause} · {tn(group.threads.length, "{count} chat", "{count} chats")}
                  </span>
                </summary>
                {group.threads.map((thread) => {
                  const ref = scopeThreadRef(thread.environmentId, thread.id);
                  return (
                    <button
                      type="button"
                      className="block min-h-7 w-full rounded-sm py-1 ps-4.5 pe-2 text-start text-sm wrap-anywhere hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      key={scopedThreadKey(ref)}
                      onClick={() => props.onOpen(ref)}
                    >
                      {threadDisplayTitle(thread)}
                    </button>
                  );
                })}
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
