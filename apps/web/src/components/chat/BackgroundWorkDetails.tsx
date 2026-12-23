import { t } from "~/i18n";
import { AuthOrchestrationReadScope, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  backgroundWorkKindLabel,
  type PendingBackgroundWorkItem,
  type PendingBackgroundWorkPresentation,
} from "@t3tools/client-runtime/state/thread-execution";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { use, useRef, useState, useSyncExternalStore } from "react";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { tickTextContent } from "~/lib/tickTextContent";
import { useEnvironmentScope } from "~/state/session";
import { Button } from "../ui/button";
import {
  ControlledOpenContext,
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { ShellCommandBlock } from "./ShellCommandBlock";

export function LiveDurationText({
  environmentId,
  startedAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: number;
}) {
  const ref = tickTextContent(
    (now) => formatLiveDuration(toServerClock(environmentId, now) - startedAt, t),
    true,
  );
  return <span ref={ref} className="shrink-0 tabular-nums" />;
}

function SelectedCommand({
  row,
  environmentId,
}: {
  readonly row: PendingBackgroundWorkItem;
  readonly environmentId: EnvironmentId;
}) {
  const open = use(ControlledOpenContext);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const { visible } = useSyncExternalStore(subscribeDocumentActivity, getDocumentActivity);
  const streamsOutput = useCommandOutputStreaming(environmentId);
  if (!canRead) return <p>{t("Command details unavailable")}</p>;
  const item = row.item;
  const runner = item?.type === "subagent" ? item.command : undefined;
  const command =
    runner?.command ?? (item?.type === "command_execution" ? item.input : row.task.command);
  return (
    <>
      {command ? (
        <details className="space-y-2">
          <summary className="cursor-pointer">{t("Command details")}</summary>
          <div className="rounded-md border border-border bg-muted/20 p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
            <ShellCommandBlock command={command} />
          </div>
          {runner ? (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt>{t("Working folder")}</dt>
              <dd className="font-mono wrap-anywhere">{runner.cwd}</dd>
              <dt>{t("Time limit")}</dt>
              <dd>{t("{count}m", { count: runner.timeoutMinutes })}</dd>
            </dl>
          ) : null}
        </details>
      ) : (
        <p>{t("Command details unavailable")}</p>
      )}
      {item?.type === "command_execution" && item.status === "running" && streamsOutput ? (
        open && visible ? (
          <div className="font-mono text-xs whitespace-pre-wrap wrap-anywhere">
            <CommandOutputPanel
              environmentId={environmentId}
              threadId={item.threadId}
              itemId={item.id}
            />
          </div>
        ) : null
      ) : (
        <p className="text-xs text-muted-foreground">{t("Live output unavailable")}</p>
      )}
    </>
  );
}

function taskLabel(row: PendingBackgroundWorkItem) {
  const { item, task } = row;
  const command =
    item?.type === "subagent"
      ? item.command?.command
      : item?.type === "command_execution"
        ? item.input
        : task.command;
  return !task.description || task.description.trim() === command?.trim()
    ? backgroundWorkKindLabel(row.kind)
    : row.label;
}

function taskPhase(row: PendingBackgroundWorkItem, chatWaits: boolean) {
  if (isPullRequestWatchTask(row.task)) return t("Watching pull request");
  switch (row.item?.status) {
    case "pending":
      return t("Queued");
    case "waiting":
      return t("Waiting");
    default:
      // The launching call can be complete or not loaded while the work itself goes on.
      return chatWaits ? t("Waiting") : t("Running");
  }
}

interface DetailsInput {
  readonly environmentId: EnvironmentId;
  readonly ownerKey: string;
  readonly background: PendingBackgroundWorkPresentation | null;
  readonly runIsLive: boolean;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
}

export function useBackgroundWorkDetails(input: DetailsInput) {
  const [selection, setSelection] = useState<{ ownerKey: string; key: string } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const fallback = useRef<HTMLSpanElement>(null);
  const { background, ownerKey, environmentId, onOpenThread, runIsLive } = input;
  const rows = background?.items ?? [];
  const selected = rows.find((row) => row.key === selection?.key);
  const open = selection?.ownerKey === ownerKey;
  if (selection && !open) setSelection(null);
  const select = (key: string) => setSelection({ ownerKey, key });
  const show = () => {
    const initial = rows.find((row) => row.held) ?? rows[0];
    if (initial) select(initial.key);
  };
  const child = selected?.childThreadId;
  const multiple = rows.length > 1;
  // Whether the chat waits is the status line's decision: during a live run, held work just runs.
  const chatWaits = background?.waiting === true && selected?.held === true;
  const phase = selected ? taskPhase(selected, chatWaits) : t("This work is no longer pending.");
  const backgroundWorkDetails = (
    <>
      <span
        ref={fallback}
        tabIndex={-1}
        className="sr-only focus:not-sr-only focus:absolute focus:z-10 focus:rounded-sm focus:bg-background focus:px-2 focus:outline-2 focus:outline-ring"
      >
        {t("Background work")}
      </span>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) setSelection(null);
        }}
      >
        <DialogPopup finalFocus={() => trigger.current ?? fallback.current}>
          <DialogHeader>
            <DialogTitle>{t("Background work")}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3 text-sm">
              {multiple || (!selected && rows.length > 0) ? (
                <ul className="space-y-1 pointer-coarse:space-y-3">
                  {rows.map((row, index) => (
                    <li key={row.key} className="flex items-center justify-between gap-2">
                      <div className="grid min-w-0">
                        <Button
                          size="sm"
                          variant={row === selected ? "secondary" : "ghost"}
                          aria-pressed={row === selected}
                          onClick={() => select(row.key)}
                        >
                          <span className="truncate">
                            {index + 1}. {taskLabel(row)}
                          </span>
                        </Button>
                      </div>
                      {row.startedAtMs === null ? null : (
                        <LiveDurationText
                          environmentId={environmentId}
                          startedAt={row.startedAtMs}
                        />
                      )}
                    </li>
                  ))}
                </ul>
              ) : null}
              {selected ? (
                <h3 className="font-medium wrap-anywhere">{taskLabel(selected)}</h3>
              ) : null}
              <div className="flex items-center gap-2">
                <span role="status">{phase}</span>
                {selected && !multiple && selected.startedAtMs !== null ? (
                  <LiveDurationText
                    environmentId={environmentId}
                    startedAt={selected.startedAtMs}
                  />
                ) : null}
              </div>
              {selected?.item?.type === "subagent" && selected.item.progress ? (
                <p className="whitespace-pre-wrap wrap-anywhere">{selected.item.progress}</p>
              ) : null}
              {chatWaits ? <p>{t("The chat is waiting for this work to finish.")}</p> : null}
              {selected &&
              (selected.kind === "command" || selected.kind === "monitor") &&
              !isPullRequestWatchTask(selected.task) ? (
                <SelectedCommand key={selected.key} row={selected} environmentId={environmentId} />
              ) : null}
              {child ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSelection(null);
                    onOpenThread(child, selected?.remote?.environmentId ?? environmentId);
                  }}
                >
                  {t("Open subagent")}
                </Button>
              ) : null}
              {rows.length ? (
                <p className="text-xs text-muted-foreground">
                  {runIsLive
                    ? t("Stop in the composer stops the active turn.")
                    : multiple
                      ? t("Stop all stops all background work in this chat.")
                      : t("Stop stops the background work in this chat.")}
                </p>
              ) : null}
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
  return { backgroundWorkDetails, detailsTrigger: trigger, showDetails: show };
}
