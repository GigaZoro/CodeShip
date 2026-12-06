import * as Schema from "effect/Schema";
import { ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { t, tn } from "~/i18n";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { RefreshIcon } from "../ui/refresh-icon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function MonitoringSection({
  title,
  description,
  aside,
  children,
  className,
}: {
  readonly title: string;
  readonly description?: string;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <section className={cn("flex min-w-0 flex-col gap-3", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground">{title}</h2>
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

const OPEN_SECTIONS_STORAGE_KEY = "t3code:monitoring-open-sections:v1";
const OpenSections = Schema.Array(Schema.String);
const NONE_OPEN: typeof OpenSections.Type = [];

/** A section for detail beyond triage: closed until opened, and then open until closed again. */
export function CollapsibleMonitoringSection({
  id,
  title,
  description,
  children,
}: {
  /** Names the section in storage, so it must not change with the title or its translation. */
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
}) {
  const [savedIds, saveIds] = useLocalStorage(OPEN_SECTIONS_STORAGE_KEY, NONE_OPEN, OpenSections);
  const saved = savedIds.includes(id);
  // The section keeps its own state so it still opens when the browser refuses the write, and
  // takes the saved one whenever that changes, here or in another tab.
  const [stored, setStored] = useState({ saved, open: saved });
  const state = stored.saved === saved ? stored : { saved, open: saved };
  if (state !== stored) setStored(state);
  const toggle = (next: boolean) => {
    setStored({ saved, open: next });
    saveIds((ids) => {
      const others = ids.filter((other) => other !== id);
      return next ? [...others, id] : others;
    });
  };
  return (
    <Collapsible
      render={<section />}
      className="flex min-w-0 flex-col"
      open={state.open}
      onOpenChange={toggle}
    >
      <h2 className="text-sm font-medium text-foreground">
        <CollapsibleTrigger className="group flex min-h-8 w-full items-center gap-1.5 rounded-md text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
          <ChevronRightIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground group-data-panel-open:rotate-90"
          />
          {title}
        </CollapsibleTrigger>
      </h2>
      <CollapsiblePanel animate={false}>
        <div className="flex flex-col gap-3 pt-2 pb-4">
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
          {children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function MonitoringKpi({
  label,
  value,
  hint,
}: {
  readonly label: string;
  readonly value: string;
  readonly hint?: string | undefined;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-border px-3 py-2.5">
      <dt className="truncate text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate text-lg font-medium tabular-nums text-foreground">{value}</dd>
      {hint ? <dd className="truncate text-xs text-muted-foreground">{hint}</dd> : null}
    </div>
  );
}

/** One truncated line whose full text opens in a tooltip. */
export function MonitoringTruncated({
  text,
  as = "span",
  className,
}: {
  readonly text: string;
  readonly as?: "span" | "code";
  readonly className?: string;
}) {
  const Element = as;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Element className={cn("block truncate", className)}>{text}</Element>}
      />
      <TooltipPopup>
        <span className="block max-w-96 break-words">{text}</span>
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * Environment notices above the filters. The live region stays mounted so screen readers hear
 * notices that arrive later, and takes no room while it is empty.
 */
export function MonitoringEnvironmentNotices({ children }: { readonly children?: ReactNode }) {
  return (
    <div role="status" className="flex flex-col gap-2 text-sm not-empty:mb-4">
      {children}
    </div>
  );
}

/**
 * Analysis progress beside the filters: these counts change while chats settle, so they sit at
 * the end of the filter row instead of pushing the overview down.
 */
export function MonitoringAnalysisNotes({
  stale,
  pending,
  failed,
}: {
  readonly stale: boolean;
  readonly pending: number;
  readonly failed: number;
}) {
  const notes = [
    stale ? t("Showing previous monitoring results.") : null,
    pending > 0
      ? tn(
          pending,
          "{count} settled chat is still being analyzed.",
          "{count} settled chats are still being analyzed.",
        )
      : null,
    failed > 0
      ? tn(failed, "{count} chat could not be analyzed.", "{count} chats could not be analyzed.")
      : null,
  ].filter((note) => note !== null);
  if (notes.length === 0) return null;
  return (
    <ul className="ms-auto flex flex-wrap gap-x-3 text-xs text-muted-foreground">
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  );
}

export function MonitoringRefreshButton({
  refreshing,
  timedOut = false,
  onRefresh,
}: {
  readonly refreshing: boolean;
  readonly timedOut?: boolean;
  readonly onRefresh: () => void;
}) {
  return (
    <>
      <Button
        onClick={refreshing ? undefined : onRefresh}
        aria-label={t("Refresh monitoring")}
        aria-busy={refreshing}
        aria-disabled={refreshing}
        size="icon-sm"
        variant="ghost"
      >
        <RefreshIcon size="sm" refreshing={refreshing} />
      </Button>
      <span role="status" className={timedOut ? "text-xs text-muted-foreground" : "sr-only"}>
        {timedOut ? t("The request timed out.") : refreshing ? t("Refreshing…") : ""}
      </span>
    </>
  );
}
