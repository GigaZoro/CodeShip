import { BRAND_MARK_CUTS } from "@t3tools/shared/brandMark";
import type { ComponentPropsWithoutRef } from "react";

import { cn } from "~/lib/utils";

export type BrandedScreenKind = "new-chat" | "no-project" | "all-clear" | "launch";

export function BrandedEmptyIllustration({
  kind,
  className,
}: {
  readonly kind: BrandedScreenKind;
  readonly className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 80 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      data-branded-illustration={kind}
      className={cn(
        "h-16 w-20 shrink-0 select-none text-muted-foreground forced-colors:hidden",
        className,
      )}
    >
      {kind === "new-chat" ? (
        <>
          <rect
            x="12"
            y="10"
            width="56"
            height="42"
            rx="8"
            className="text-border"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M22 43h18"
            className="text-muted-foreground/50"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <g className="text-primary/85" transform="translate(29.6 16.4) scale(0.65)">
            <path d={BRAND_MARK_CUTS.standard} fill="currentColor" />
          </g>
          <path
            d="M58 17l1.6 2.9l2.9 1.6l-2.9 1.6l-1.6 2.9l-1.6-2.9l-2.9-1.6l2.9-1.6z"
            className="text-primary/65"
            fill="currentColor"
          />
        </>
      ) : null}

      {kind === "no-project" ? (
        <>
          <path
            d="M12 18a4 4 0 0 1 4-4h14l5 5h29a4 4 0 0 1 4 4v25a4 4 0 0 1-4 4H16a4 4 0 0 1-4-4z"
            className="text-border"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path d="M12 25h56" className="text-border/75" stroke="currentColor" strokeWidth="1.5" />
          <g className="text-muted-foreground/80" transform="translate(30.4 28) scale(0.6)">
            <path d={BRAND_MARK_CUTS.standard} fill="currentColor" />
          </g>
        </>
      ) : null}

      {kind === "all-clear" ? (
        <>
          <path
            d="M12 47h56"
            className="text-border"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M24 52h32"
            className="text-border/65"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M33 47h14"
            className="text-primary/70"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <circle
            cx="40"
            cy="27"
            r="14"
            className="text-success-foreground/35"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M34 27.5l4.2 4.2l8.3-8.7"
            className="text-success-foreground"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : null}

      {kind === "launch" ? (
        <>
          <g className="text-border" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <circle cx="40" cy="30" r="22" />
            <path d="M8 30h8M64 30h8" />
          </g>
          <g className="text-primary" transform="translate(27.2 17.2) scale(0.8)">
            <path d={BRAND_MARK_CUTS.standard} fill="currentColor" />
          </g>
        </>
      ) : null}
    </svg>
  );
}

export function BrandedEmptyScreen({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-branded-empty-entrance=""
      className={cn("flex flex-col items-center text-center", className)}
      {...props}
    />
  );
}
