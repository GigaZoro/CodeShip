import type { CSSProperties } from "react";

import type { EnvironmentId } from "@t3tools/contracts";

import { useIdentityRail } from "../hooks/useIdentityRail";
import type { ProjectFaviconProject } from "./ProjectFavicon";
import { cn } from "~/lib/utils";

/**
 * A 2px rail inside a `relative` row, or a 1px hairline along a header's bottom edge. Colour never
 * stands alone: the row keeps its machine badge or project label, and forced colours swap the
 * rail for a short tag. Both are decoration, so neither is announced.
 */
export function IdentityRail(props: {
  environmentId: EnvironmentId;
  project: Pick<ProjectFaviconProject, "title" | "projectIcon"> | null;
  placement: "row" | "header";
}) {
  const { placement } = props;
  const rail = useIdentityRail(props.environmentId, props.project);
  if (!rail) return null;
  const style = {
    "--identity-rail-light": rail.light,
    "--identity-rail-dark": rail.dark,
  } as CSSProperties;
  return (
    <span
      aria-hidden
      data-identity-rail={rail.color}
      style={style}
      className={cn(
        "pointer-events-none absolute bg-(--identity-rail-light) dark:bg-(--identity-rail-dark) forced-colors:bg-transparent",
        placement === "row" ? "inset-y-0 left-0 w-0.5" : "inset-x-0 bottom-0 h-px",
      )}
    >
      <span
        data-identity-rail-tag
        className={cn(
          "hidden font-mono text-4xs leading-none text-foreground forced-colors:block",
          placement === "row" ? "absolute top-0 left-0.5" : "absolute bottom-px left-1",
        )}
      >
        {rail.tag}
      </span>
    </span>
  );
}
