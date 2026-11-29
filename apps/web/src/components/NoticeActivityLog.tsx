import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import {
  ActivityIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  HourglassIcon,
  InfoIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { t, tn } from "~/i18n";
import { cn } from "~/lib/utils";

import { RelativeTime } from "./RelativeTime";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import { activityLogEntries, noticeLog, type NoticeRecord } from "./ui/toastNoticeLog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

/** Shorter than this, "Resolved after" would only restate the time beside it. */
const MIN_SHOWN_DURATION_MS = 1_000;

// Static even for "loading": a spinner here would repaint for as long as the popover is open.
const ENTRY_ICONS = {
  error: { Icon: CircleAlertIcon, className: "text-destructive" },
  info: { Icon: InfoIcon, className: "text-info" },
  loading: { Icon: HourglassIcon, className: "text-muted-foreground" },
  success: { Icon: CircleCheckIcon, className: "text-success" },
  warning: { Icon: TriangleAlertIcon, className: "text-warning" },
} as const;

function useActivityEntries(): ReadonlyArray<NoticeRecord> {
  const records = useSyncExternalStore(noticeLog.subscribe, noticeLog.getSnapshot);
  const clearedAt = useSyncExternalStore(noticeLog.subscribe, noticeLog.clearedAt);
  return activityLogEntries(records, clearedAt);
}

function EntryIcon({ type }: { type: string }) {
  const entry = Object.hasOwn(ENTRY_ICONS, type)
    ? ENTRY_ICONS[type as keyof typeof ENTRY_ICONS]
    : ENTRY_ICONS.info;
  return <entry.Icon aria-hidden className={cn("mt-0.5 size-3.5 shrink-0", entry.className)} />;
}

function outcomeLabel(record: NoticeRecord): string {
  if (record.outcome === "open") return t("Ongoing");
  const lasted = record.endedAt === null ? 0 : record.endedAt - record.firstAt;
  // A coalesced entry spans several notices, so first-to-end is not how long one lasted.
  if (record.count > 1 || lasted < MIN_SHOWN_DURATION_MS) return t("Resolved");
  return t("Resolved after {duration}", { duration: formatDuration(lasted) });
}

function EntryTime({ at }: { at: number }) {
  const timestamp = new Date(at).toISOString();
  return (
    <time className="shrink-0 text-xs text-muted-foreground" dateTime={timestamp}>
      <RelativeTime timestamp={timestamp} />
    </time>
  );
}

function ActivityEntry({ record, isNew }: { record: NoticeRecord; isNew: boolean }) {
  const action = record.outcome === "open" ? record.actionProps : undefined;
  return (
    <li className="flex gap-2 border-b border-border/60 py-2.5 last:border-b-0">
      <EntryIcon type={record.type} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 font-medium text-sm">{record.title}</span>
          {isNew ? (
            <span className="shrink-0 font-medium text-primary text-xs">{t("New")}</span>
          ) : null}
          <EntryTime at={record.lastAt} />
        </div>
        {record.description ? (
          <div className="text-muted-foreground text-xs">{record.description}</div>
        ) : null}
        {record.expandableContent ? (
          <div className="max-h-32 overflow-auto rounded-md bg-muted/50 p-2 text-xs">
            {record.expandableContent}
          </div>
        ) : null}
        <div className="flex items-center gap-2 text-muted-foreground text-xs">
          <span>{outcomeLabel(record)}</span>
          {record.count > 1 ? (
            <span className="tabular-nums">
              {tn(record.count, "{count} time", "{count} times")}
            </span>
          ) : null}
          {action ? (
            <Button
              {...action}
              className="ml-auto"
              onClick={(event) => {
                noticeLog.markClicked(record.id);
                action.onClick?.(event);
              }}
              size="xs"
              variant="outline"
            />
          ) : null}
        </div>
      </div>
    </li>
  );
}

/**
 * Background notices that do not need the user now (slow requests, host recoveries, clone
 * progress) land here instead of the toast stack. No live region: the toast stack announces
 * what matters, and these would only interrupt.
 */
export function NoticeActivityLog({ onBackdrop }: { onBackdrop: boolean }) {
  const entries = useActivityEntries();
  const seenAt = useSyncExternalStore(noticeLog.subscribe, noticeLog.lastSeenAt);
  // What was unseen when the popover opened, so those entries stay marked New while it is open.
  const [newSince, setNewSince] = useState(seenAt);
  const unseen = entries.filter((record) => record.lastAt > seenAt).length;
  const hasEnded = entries.some((record) => record.outcome !== "open");
  const label =
    unseen > 0 ? t("Background notices, {count} new", { count: unseen }) : t("Background notices");

  return (
    <Popover
      onOpenChange={(open) => {
        if (open) setNewSince(noticeLog.lastSeenAt());
        // On close as well: entries that arrived while it was open were seen too.
        noticeLog.markSeen();
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  aria-label={label}
                  className={cn(
                    "relative [-webkit-app-region:no-drag]",
                    onBackdrop && "top-auto translate-y-0",
                  )}
                  size="icon-sm"
                  variant={onBackdrop ? "media-navigation" : "ghost"}
                />
              }
            />
          }
        >
          <ActivityIcon className="size-3.5" />
          {/* A shape cue as well as a colour: the dot is absent when nothing is new. */}
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-primary ring-2 ring-background",
              unseen === 0 && "invisible",
            )}
            data-slot="activity-unseen-dot"
          />
        </TooltipTrigger>
        <TooltipPopup side="bottom">{label}</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="start" padding="compact" width="md">
        <div className="mb-1 flex items-center gap-2">
          <PopoverTitle className="min-w-0 flex-1">{t("Background notices")}</PopoverTitle>
          <Button
            disabled={!hasEnded}
            onClick={() => noticeLog.clearEnded()}
            size="xs"
            variant="ghost"
          >
            {t("Clear resolved")}
          </Button>
        </div>
        {entries.length > 0 ? (
          <ul>
            {entries.map((record) => (
              <ActivityEntry isNew={record.lastAt > newSince} key={record.id} record={record} />
            ))}
          </ul>
        ) : (
          <p className="py-3 text-muted-foreground text-xs">
            {t("Background updates such as slow requests and clone progress show here.")}
          </p>
        )}
      </PopoverPopup>
    </Popover>
  );
}
