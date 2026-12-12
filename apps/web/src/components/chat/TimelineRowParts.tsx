import { t } from "~/i18n";
import { type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const MESSAGE_HEADING_LEVEL = 3;

export function MessageAuthorHeading({ children }: { children: string }) {
  return <h3 className="sr-only select-none">{children}</h3>;
}

export function TimelineRowTimestamp({
  createdAt,
  timestampFormat,
  className,
  alwaysVisible = false,
}: {
  createdAt: string;
  timestampFormat: TimestampFormat;
  className?: string;
  alwaysVisible?: boolean;
}) {
  const timestamp = (
    <SharedTooltipTrigger
      render={
        <span
          className={cn(
            "me-1 shrink-0 whitespace-nowrap text-muted-foreground text-xs tabular-nums",
            !alwaysVisible &&
              "pointer-events-none absolute end-0 top-1/2 -translate-y-1/2 bg-background ps-1 opacity-0 before:absolute before:inset-y-0 before:end-full before:w-4 before:bg-linear-to-r before:from-transparent before:to-background rtl:before:bg-linear-to-l group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:opacity-100",
          )}
        />
      }
      label={formatChatTimestampTooltip(createdAt, timestampFormat, t)}
    >
      {formatDayAwareTimestamp(createdAt, timestampFormat, undefined, undefined, t)}
    </SharedTooltipTrigger>
  );
  // The zero-width anchor follows the label, before any trailing controls.
  return alwaysVisible ? (
    timestamp
  ) : (
    <span className={cn("relative w-0 shrink-0 self-center", className)}>{timestamp}</span>
  );
}

export function ActivityShimmerOverlay({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className={cn("live-activity-focus-aligned block text-foreground", className)}>
          {children}
        </span>
      </span>
    </span>
  );
}
