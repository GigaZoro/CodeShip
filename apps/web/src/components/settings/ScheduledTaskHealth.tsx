import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { scheduledTaskHealth } from "@t3tools/client-runtime/scheduled-task-attention";
import { taskHealthSummary } from "@t3tools/client-runtime/scheduled-task-pins";
import { useState } from "react";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { tn } from "~/i18n";

export function normalProcesses(count: number) {
  return tn(count, "{count} process normal", "{count} processes normal");
}

// Keep automatic folding separate from explicit, saved collapses so a newly late task reappears.
export function useNormalGroupExpansion() {
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  return {
    expanded,
    toggleNormal: (key: string) =>
      setExpanded((current) =>
        current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key],
      ),
  };
}

const outcomeColors = {
  destructive: "text-destructive",
  "success-foreground": "text-success-foreground",
  "muted-foreground": "text-muted-foreground",
  "info-foreground": "text-info-foreground",
};

export function TaskHealth({
  tasks,
  id,
  pausedLabelVisible = false,
}: {
  readonly tasks: ReadonlyArray<Parameters<typeof scheduledTaskHealth>[0]>;
  readonly id?: string;
  readonly pausedLabelVisible?: boolean;
}) {
  const nowMs = useNowMinuteMs();
  const { health, state, outcomes, history, worked } = taskHealthSummary(tasks, nowMs);
  return (
    <span
      id={id}
      className="flex w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      {!(pausedLabelVisible && health.state === "paused") && (
        <span
          className={
            health.state === "down"
              ? "font-medium text-destructive"
              : health.state === "late"
                ? "font-medium text-warning-foreground"
                : "font-medium text-foreground"
          }
        >
          {state}
        </span>
      )}
      <span className="truncate">{worked}</span>
      {outcomes.length > 0 && (
        <SharedTooltipTrigger
          label={history}
          render={
            <span
              role="img"
              aria-label={history}
              className="inline-flex shrink-0 font-mono font-semibold"
            />
          }
        >
          {outcomes.map((item, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- Each slot represents a fixed position in the strip, including identical consecutive results.
            <span key={index} aria-hidden className={outcomeColors[item.tone]}>
              {item.symbol}
            </span>
          ))}
        </SharedTooltipTrigger>
      )}
    </span>
  );
}
