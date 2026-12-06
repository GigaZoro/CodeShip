import { resourceSeverityLabel } from "@t3tools/client-runtime/host-resources";
import { formatPercent } from "@t3tools/shared/usageFormat";
import { OctagonAlertIcon, TriangleAlertIcon } from "lucide-react";
import { useId } from "react";

import { cn } from "~/lib/utils";
import { t } from "~/i18n";

const tones = {
  default: { fillClassName: "bg-foreground/72", Icon: null },
  warning: { fillClassName: "bg-warning", Icon: TriangleAlertIcon },
  error: { fillClassName: "bg-error", Icon: OctagonAlertIcon },
};

const layoutClassName = {
  default: "inline-grid grid-cols-[auto_minmax(2rem,1fr)_auto] gap-x-2",
  subgrid: "col-span-full grid grid-cols-subgrid",
  // For a table cell, whose headers already show what the label names.
  bar: "grid grid-cols-[minmax(1rem,1fr)_auto] gap-x-1.5",
  stack: "grid grid-cols-[minmax(0,1fr)_auto] gap-x-1 gap-y-0.5",
};

function boundedPercent(value: number | null): number | undefined {
  return value !== null && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : undefined;
}

export function MeterCell({
  label,
  value,
  tone = "default",
  tick,
  valueText,
  layout = "default",
  className,
  segments,
  largeValue = false,
}: {
  readonly label: string;
  /** Percentage from 0 to 100, or null for an unavailable reading. */
  readonly value: number | null;
  readonly tone?: keyof typeof tones;
  /** Optional marker position on the same percentage scale as value. */
  readonly tick?: number;
  readonly valueText?: string;
  readonly layout?: keyof typeof layoutClassName;
  readonly className?: string;
  /** Coloured contributions, each sized against the full meter scale. */
  readonly segments?: readonly { key: string; percent: number; color: string }[];
  readonly largeValue?: boolean;
}) {
  const nameId = useId();
  const percent = boundedPercent(value);
  const tickPercent = boundedPercent(tick ?? null);
  const text =
    valueText ?? (percent === undefined ? t("Not reported") : formatPercent(percent / 100, 0));
  const { Icon, fillClassName } = tones[tone];
  const severity = resourceSeverityLabel(tone);
  return (
    <span
      role={percent === undefined ? undefined : "meter"}
      aria-label={percent !== undefined && severity === null ? label : undefined}
      aria-labelledby={percent !== undefined && severity !== null ? nameId : undefined}
      aria-valuemin={percent === undefined ? undefined : 0}
      aria-valuemax={percent === undefined ? undefined : 100}
      aria-valuenow={percent}
      aria-valuetext={percent === undefined ? undefined : text}
      className={cn("items-center", layoutClassName[layout], className)}
    >
      <span
        className={cn(
          "text-muted-foreground",
          layout === "bar" && "sr-only",
          layout === "stack" && "truncate",
        )}
      >
        {label}
      </span>
      {layout === "stack" ? " " : null}
      <span
        aria-hidden
        className={cn(
          "relative flex h-1.5 min-w-0 overflow-hidden rounded-full bg-muted",
          layout === "stack" && "col-span-full row-start-2",
        )}
      >
        {segments ? (
          segments.map((segment) => (
            <span
              key={segment.key}
              className="h-full shrink-0 border-e border-background"
              style={{ width: `${segment.percent}%`, backgroundColor: segment.color }}
            />
          ))
        ) : percent !== undefined ? (
          <span
            className={cn("block h-full rounded-full", fillClassName)}
            style={{ width: `${percent}%` }}
          />
        ) : null}
        {tickPercent !== undefined && percent !== undefined ? (
          <span
            data-slot="meter-tick"
            className="absolute inset-y-0 w-px bg-foreground"
            style={{ left: `clamp(0px, ${tickPercent}%, calc(100% - 1px))` }}
          />
        ) : null}
      </span>
      <span
        className={cn(
          "inline-flex items-center justify-end gap-1 whitespace-nowrap text-foreground tabular-nums",
          largeValue && "text-xl leading-none font-semibold",
        )}
      >
        {Icon ? <Icon aria-hidden className="size-3 shrink-0" /> : null}
        {text}
        {severity === null ? null : (
          <span id={nameId} className="sr-only">
            {percent === undefined
              ? severity
              : t("{label} {value}, {severity}", { label, value: text, severity })}
          </span>
        )}
      </span>
    </span>
  );
}
