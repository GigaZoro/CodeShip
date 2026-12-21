import type {
  PinnedTaskRowStatus,
  taskHealthSummary,
} from "@t3tools/client-runtime/scheduled-task-pins";
import { AppText as Text } from "../../components/ui/AppText";

/** Include words for each outcome even when the visible history uses symbols. */
export function TaskHealthLine({
  summary,
  pinnedRun,
}: {
  summary: ReturnType<typeof taskHealthSummary>;
  pinnedRun?: PinnedTaskRowStatus["run"];
}) {
  return (
    <Text className="text-sm text-foreground-muted" accessibilityLabel={summary.accessibilityLabel}>
      {[
        pinnedRun?.status === "paused" && summary.health.state === "paused" ? null : summary.state,
        summary.worked,
        summary.outcomes.map((item) => item.symbol).join(" "),
      ]
        .filter(Boolean)
        .join(" · ")}
    </Text>
  );
}
