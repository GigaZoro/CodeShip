import { Link } from "@tanstack/react-router";
import {
  activeFixChatCount,
  failureRetry,
  fixVerdict,
  missingEnvironments,
  type MonitoringFixChatDisplayStatus,
  type MonitoringFixChatsView,
} from "@t3tools/client-runtime/monitoring";
import {
  formatFixVerdict,
  monitoringFixChatRow,
  type MonitoringFixChatRow,
} from "@t3tools/client-runtime/monitoring-text";
import { ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import {
  refreshMonitoringFixChats,
  useMonitoringFixAgain,
  useMonitoringFixChatDismiss,
  useMonitoringFixChats,
  useMonitoringFixOutcome,
} from "../../state/monitoring";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Skeleton } from "../ui/skeleton";
import { MissingEnvironmentNotes } from "./MonitoringChatList";
import { t } from "~/i18n";

const STATUS_BADGE_VARIANT: Readonly<
  Record<MonitoringFixChatDisplayStatus, "info" | "warning" | "success" | "error" | "outline">
> = {
  running: "info",
  waiting_on_you: "warning",
  settled: "success",
  deleted: "error",
  unknown: "outline",
};

/**
 * Collapsed "Fix chats" section under Weak points. Loads fix-chat history only once expanded so
 * unopened views make no extra RPCs.
 */
export function MonitoringFixChatsSection({
  projectTitleOfKey,
  renderRowExtra,
  initialOpen = false,
  onLoaded,
}: {
  readonly projectTitleOfKey: (key: string) => string;
  readonly renderRowExtra?: ((row: MonitoringFixChatRow) => ReactNode) | undefined;
  readonly initialOpen?: boolean | undefined;
  readonly onLoaded?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [loaded, setLoaded] = useState(initialOpen);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next && !loaded) {
      setLoaded(true);
      onLoaded?.();
    }
  };

  if (!loaded) {
    return (
      <FixChatsShell open={open} onOpenChange={handleOpenChange} heading={t("Fix chats")}>
        {null}
      </FixChatsShell>
    );
  }

  return (
    <LoadedMonitoringFixChatsSection
      open={open}
      onOpenChange={handleOpenChange}
      projectTitleOfKey={projectTitleOfKey}
      renderRowExtra={renderRowExtra}
    />
  );
}

function LoadedMonitoringFixChatsSection({
  open,
  onOpenChange,
  projectTitleOfKey,
  renderRowExtra,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projectTitleOfKey: (key: string) => string;
  readonly renderRowExtra?: ((row: MonitoringFixChatRow) => ReactNode) | undefined;
}) {
  const view = useMonitoringFixChats();
  const heading = view.isLoading
    ? t("Fix chats")
    : t("Fix chats ({count})", { count: activeFixChatCount(view.fixChats) });

  return (
    <FixChatsShell open={open} onOpenChange={onOpenChange} heading={heading}>
      <MonitoringFixChatsBody
        view={view}
        projectTitleOfKey={projectTitleOfKey}
        renderRowExtra={renderRowExtra}
      />
    </FixChatsShell>
  );
}

function FixChatsShell({
  open,
  onOpenChange,
  heading,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly heading: string;
  readonly children: ReactNode;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="flex min-w-0 flex-col">
      <CollapsibleTrigger className="group flex min-h-8 w-full items-center gap-1.5 rounded-md px-1 text-left text-xs font-medium text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground group-data-panel-open:rotate-90"
        />
        <span>{heading}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        {children !== null ? <div className="pt-2">{children}</div> : null}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function MonitoringFixChatsBody({
  view,
  projectTitleOfKey,
  renderRowExtra,
}: {
  readonly view: MonitoringFixChatsView;
  readonly projectTitleOfKey: (key: string) => string;
  readonly renderRowExtra?: ((row: MonitoringFixChatRow) => ReactNode) | undefined;
}) {
  const missing = missingEnvironments(view);
  const retry = failureRetry(view);

  if (view.isLoading) {
    return (
      <div className="flex flex-col gap-2" aria-busy>
        <Skeleton className="h-14 w-full" />
        <Skeleton className="h-14 w-full" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <MissingEnvironmentNotes
        missing={missing}
        retry={retry}
        onRetry={() => {
          void refreshMonitoringFixChats();
        }}
      />
      {view.fixChats.length === 0 ? (
        <p className="px-1 text-xs text-muted-foreground">{t("No fix chats started yet.")}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
          {view.fixChats.map((entry) => {
            const row = monitoringFixChatRow(entry, projectTitleOfKey);
            return <FixChatListRow key={row.key} row={row} extra={renderRowExtra?.(row)} />;
          })}
        </ul>
      )}
    </div>
  );
}

function FixChatListRow({
  row,
  extra,
}: {
  readonly row: MonitoringFixChatRow;
  readonly extra?: ReactNode;
}) {
  const dismiss = useMonitoringFixChatDismiss(row.environmentId);
  const pending = dismiss.isPending(row.threadId);
  const meta = [row.startDate, row.scopeSummary].filter((part) => part !== null).join(" · ");

  return (
    <li className={cn("flex flex-col gap-1.5 px-3 py-2.5", row.dismissed && "opacity-60")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                "text-sm font-medium text-foreground",
                row.dismissed && "line-through text-muted-foreground",
              )}
            >
              {row.weakPointTitle}
            </span>
            <Badge variant={STATUS_BADGE_VARIANT[row.liveStatus]} size="sm">
              {row.statusLabel}
            </Badge>
            {row.dismissed ? (
              <Badge variant="outline" size="sm">
                {t("Not a fix")}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">{meta}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {row.canOpen ? (
            <InlineButton
              tone="muted"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{
                    environmentId: row.environmentId,
                    threadId: row.threadId,
                  }}
                />
              }
            >
              {t("Open chat")}
            </InlineButton>
          ) : null}
          {dismiss.available ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-disabled={pending}
              onClick={() => {
                void dismiss.toggle(row.threadId, !row.dismissed);
              }}
            >
              {row.dismissed ? t("Undo") : t("Not a fix")}
            </Button>
          ) : null}
        </div>
      </div>
      {!row.dismissed && row.liveStatus === "settled" ? <FixChatVerdict row={row} /> : null}
      {extra}
      {dismiss.error !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {dismiss.error}
        </p>
      ) : null}
    </li>
  );
}

function FixChatVerdict({ row }: { readonly row: MonitoringFixChatRow }) {
  const read = useMonitoringFixOutcome(row.environmentId, row.threadId);
  const fixAgain = useMonitoringFixAgain(row.environmentId, row.fixChat);
  if (read.result === null) return null;
  const verdict = fixVerdict(read.result);
  if (verdict === null) return null;
  const formatted = formatFixVerdict(verdict, read.result.fixMoment);
  if (formatted === null) return null;

  const toneClass =
    formatted.tone === "positive"
      ? "text-success-foreground"
      : formatted.tone === "warning"
        ? "text-warning-foreground"
        : "text-muted-foreground";

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className={toneClass}>{formatted.label}</span>
        {formatted.showFixAgain && fixAgain.available ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-disabled={fixAgain.pending}
            onClick={fixAgain.start}
          >
            {fixAgain.pending ? t("Starting chat…") : t("Fix again")}
          </Button>
        ) : null}
      </div>
      {formatted.analyzerNote !== null ? (
        <p className="text-xs text-muted-foreground">{formatted.analyzerNote}</p>
      ) : null}
      {fixAgain.failure !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {fixAgain.failure}
        </p>
      ) : null}
    </div>
  );
}
