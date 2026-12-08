import {
  sparklineGeometry,
  type MonitoringFindingSparkline,
} from "@t3tools/client-runtime/monitoring";

import { t } from "~/i18n";

const WIDTH = 84;
const HEIGHT = 22;

/**
 * Static SVG sparkline of the rolling 7-day share of chats hit, by settle day. Gaps days with
 * fewer than 5 chats, shows "Rare" for low-volume codes, and draws unmarked ticks on fix dates.
 */
export function MonitoringSparkline({
  sparkline,
}: {
  readonly sparkline: MonitoringFindingSparkline;
}) {
  if (sparkline.rare) {
    return (
      <span
        className="inline-flex h-5.5 items-center text-2xs text-muted-foreground"
        aria-label={t("Too few hits to plot a 7-day trend (by day settled).")}
      >
        {t("Rare")}
      </span>
    );
  }

  const geometry = sparklineGeometry(sparkline, WIDTH, HEIGHT);

  return (
    <span className="inline-flex flex-col items-end gap-0.5">
      <svg
        width={WIDTH}
        height={HEIGHT}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={t("Share of chats hit, 7-day rolling, by day settled")}
        className="overflow-visible text-foreground/70"
      >
        <line
          x1={2}
          y1={HEIGHT - 2}
          x2={WIDTH - 2}
          y2={HEIGHT - 2}
          stroke="currentColor"
          strokeOpacity={0.18}
          strokeWidth={1}
        />
        {geometry.ticks.map((tick) => (
          <line
            key={tick.day}
            x1={tick.x}
            y1={1}
            x2={tick.x}
            y2={HEIGHT - 1}
            stroke="currentColor"
            strokeOpacity={0.45}
            strokeWidth={1}
            strokeDasharray="2 2"
          />
        ))}
        {geometry.paths.map((d) => (
          <path
            key={d}
            d={d}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
        {geometry.singleDots.map((dot) => (
          <circle key={`${dot.x}:${dot.y}`} cx={dot.x} cy={dot.y} r={1.5} fill="currentColor" />
        ))}
      </svg>
      <span className="text-3xs leading-none text-muted-foreground">{t("by day settled")}</span>
    </span>
  );
}
