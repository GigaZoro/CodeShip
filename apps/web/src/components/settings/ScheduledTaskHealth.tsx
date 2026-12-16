import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { scheduledTaskHealth } from "@t3tools/client-runtime/scheduled-task-attention";
import { formatTimeAgo } from "@t3tools/client-runtime/scheduled-task-pins";
import { useState } from "react";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { t, tn } from "~/i18n";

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

function outcomeDisplay(outcome: string) {
  switch (outcome) {
    case "completed":
      return { symbol: "✓", label: t("completed"), color: "text-success-foreground" };
    case "no_work":
      return { symbol: "–", label: t("No work"), color: "text-muted-foreground" };
    case "unknown":
      return { symbol: "?", label: t("Unknown"), color: "text-muted-foreground" };
    case "succeeded":
      return { symbol: "·", label: t("started"), color: "text-muted-foreground" };
    case "skipped":
      return { symbol: "–", label: t("skipped"), color: "text-muted-foreground" };
    case "failed":
      return { symbol: "×", label: t("failed"), color: "text-destructive" };
    case "running":
      return { symbol: "●", label: t("running"), color: "text-info-foreground" };
    default:
      return { symbol: "?", label: outcome, color: "text-muted-foreground" };
  }
}

const severity = { down: 4, late: 3, unknown: 2, paused: 1, up: 0 };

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
  const health = tasks
    .map((task) => scheduledTaskHealth(task, nowMs))
    .reduce((a, b) => (severity[b.state] > severity[a.state] ? b : a));
  const state = {
    up: t("Up"),
    unknown: t("Unknown"),
    late: t("Late"),
    down: t("Down"),
    paused: t("Paused"),
  }[health.state];
  const outcomes = health.outcomes.toReversed().map(outcomeDisplay);
  const history = t("Recent runs, oldest first: {runs}", {
    runs: outcomes.map((item) => item.label).join(", "),
  });
  const worked =
    health.lastWorkedAt === null && outcomes.length === 0
      ? t("Not run yet")
      : health.lastWorkedAt === null
        ? t("No confirmed work")
        : t("Worked {ago}", { ago: formatTimeAgo(health.lastWorkedAt, nowMs) });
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
            <span key={index} aria-hidden className={item.color}>
              {item.symbol}
            </span>
          ))}
        </SharedTooltipTrigger>
      )}
    </span>
  );
}
