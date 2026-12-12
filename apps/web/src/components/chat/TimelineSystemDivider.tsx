import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

type DividerTone = "neutral" | "danger" | "accent";

export function TimelineDivider({
  children,
  tone,
}: {
  children: ReactNode;
  tone?: DividerTone | undefined;
}) {
  const line = (
    <span
      aria-hidden
      className={cn(
        "h-px flex-1",
        tone === "accent"
          ? "bg-primary/40"
          : tone === "danger"
            ? "bg-destructive/30"
            : "bg-border/70",
      )}
    />
  );
  return (
    <span
      className={cn(
        "flex w-full min-w-0 items-center gap-2 py-2 text-xs text-muted-foreground",
        tone === "danger" && "text-destructive-foreground",
        tone === "accent" && "text-primary",
      )}
    >
      {line}
      {children}
      {line}
    </span>
  );
}

export function TimelineSystemDivider(props: {
  readonly label: ReactNode;
  readonly detail?: ReactNode | null;
  readonly tone?: DividerTone;
  readonly icon?: LucideIcon;
  readonly showDetailSeparator?: boolean;
  readonly wrapDetail?: boolean;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const Icon = props.icon;
  const content = (
    <>
      <span
        className={cn(
          "inline-flex min-w-0 items-center gap-1.5 align-middle font-medium",
          props.wrapDetail && "shrink-0 whitespace-nowrap",
        )}
      >
        {Icon ? <Icon aria-hidden className="size-3 shrink-0" /> : null}
        {props.label}
      </span>
      {props.detail ? (
        <span
          className={cn(
            "min-w-0 opacity-70",
            props.wrapDetail ? "ms-1.5 wrap-anywhere" : "inline-flex items-center",
            typeof props.detail === "string" &&
              (props.wrapDetail ? "whitespace-pre-wrap" : "max-w-80 truncate"),
          )}
        >
          {props.showDetailSeparator === false ? null : "·\u00a0"}
          {props.detail}
        </span>
      ) : null}
    </>
  );

  return (
    <TimelineDivider tone={props.tone}>
      {props.onAction ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={props.actionLabel}
              onClick={props.onAction}
              className={cn(
                "min-w-0 cursor-pointer rounded-full border border-border/70 bg-background px-2.5 py-1 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                props.wrapDetail ? "text-center" : "flex items-center gap-1.5",
              )}
            />
          }
          label={props.actionLabel}
        >
          {content}
        </SharedTooltipTrigger>
      ) : (
        <span
          className={cn(
            "min-w-0 rounded-full px-2 py-1",
            props.wrapDetail ? "text-center" : "flex flex-wrap items-center justify-center gap-1.5",
          )}
        >
          {content}
        </span>
      )}
    </TimelineDivider>
  );
}
