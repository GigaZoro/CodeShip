import { BRAND_MARK_CUTS, BRAND_MARK_GRID } from "@t3tools/shared/brandMark";
import type { SVGProps } from "react";

export function CodeShipMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      aria-hidden
      focusable="false"
      {...props}
      viewBox={`0 0 ${BRAND_MARK_GRID} ${BRAND_MARK_GRID}`}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d={BRAND_MARK_CUTS.standard} fill="currentColor" />
    </svg>
  );
}
