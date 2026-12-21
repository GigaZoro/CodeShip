import { cn } from "../../lib/utils";
import type { ThemeColors } from "../../themePalette";

function ThemeWireframePane({
  colors,
  clip,
}: {
  colors: ThemeColors;
  clip?: "left" | "right" | undefined;
}) {
  const line = colors.border;
  return (
    <svg
      aria-hidden
      className={cn("block h-auto w-full", clip === "right" && "absolute inset-0")}
      viewBox="0 0 160 100"
      fill={colors.canvas}
      style={
        clip === undefined
          ? undefined
          : {
              clipPath:
                clip === "left"
                  ? "polygon(0 0, calc(50% - 1px) 0, calc(50% - 1px) 100%, 0 100%)"
                  : "polygon(calc(50% + 1px) 0, 100% 0, 100% 100%, calc(50% + 1px) 100%)",
            }
      }
    >
      <rect width="160" height="100" />
      <rect width="38" height="100" fill={colors.sidebar} />
      <path d="M38 0v100" stroke={line} />
      <rect x="4" y="20" width="30" height="12" rx="3" fill={colors.sidebarRowSelected} />
      <rect x="4" y="21" width="2" height="10" rx="1" fill={colors.accent} />
      <path d="M10 26h18" stroke={colors.accent} strokeWidth="3" strokeLinecap="round" />
      <path
        d="M8 11h13M8 40h21M8 51h16"
        stroke={colors.sidebarMutedForeground}
        strokeOpacity="0.5"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <circle cx="30" cy="51" r="2" fill={colors.error} />
      <rect x="93" y="9" width="57" height="13" rx="6" fill={colors.messageSurface} />
      <path
        d="M104 15h34M50 32h81M50 40h56"
        stroke={colors.textMuted}
        strokeOpacity="0.6"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <rect x="48" y="49" width="102" height="18" rx="5" fill={colors.surface} stroke={line} />
      <path d="M54 55l4-2 4 2v3q0 3-4 5-4-2-4-5z" fill={colors.warning} />
      <path d="M67 58h31" stroke={line} strokeWidth="3" strokeLinecap="round" />
      <rect x="117" y="52" width="29" height="12" rx="4" fill={colors.messageAction} />
      <path
        d="m128 58 2.5 2.5 5-5"
        stroke={colors.messageActionForeground}
        fill="none"
        strokeWidth="2"
      />
      <rect
        x="48"
        y="75"
        width="102"
        height="18"
        rx="6"
        fill={colors.surface}
        stroke={colors.focus}
        strokeWidth="2"
      />
      <path d="M56 84h29" stroke={line} strokeWidth="3" strokeLinecap="round" />
      <circle cx="140" cy="84" r="5" fill={colors.messageAction} />
    </svg>
  );
}

export function ThemeWireframe({
  className,
  panes,
}: {
  className?: string;
  panes: ReadonlyArray<{ colors: ThemeColors; clip?: "left" | "right" }>;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative mx-auto block w-full overflow-hidden rounded-lg border border-border/60",
        className,
      )}
    >
      {panes.map((pane) => (
        <ThemeWireframePane clip={pane.clip} colors={pane.colors} key={pane.clip ?? "pane"} />
      ))}
    </span>
  );
}
