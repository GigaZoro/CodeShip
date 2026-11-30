import { Link } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  runningChildrenChipLabel,
  runningChildrenSummary,
  type RunningChildThread,
} from "@t3tools/client-runtime/state/threads";
import { CornerDownRightIcon } from "lucide-react";
import type { MouseEvent, PointerEvent } from "react";

import { tn } from "~/i18n";
import { buildThreadRouteParams } from "../../threadRoutes";

const RUNNING_CHILDREN_PREVIEW_LIMIT = 5;

// The hover card portals out of the row, so its events still reach the row's handlers.
const stopRowEvent = (event: MouseEvent | PointerEvent) => event.stopPropagation();

/** The row chip for child chats that still work on a parent. */
export function RunningChildrenChip({ count }: { count: number }) {
  return (
    <span
      data-row-marker="runningChildren"
      className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground"
    >
      <CornerDownRightIcon aria-hidden className="size-3 shrink-0" />
      <span aria-hidden>{runningChildrenChipLabel(count)}</span>
      <span className="sr-only">{runningChildrenSummary(count)}</span>
    </span>
  );
}

/** The hover card's list of running child chats; each title opens its chat. */
export function SidebarThreadRunningChildren({
  threads,
  hoverMarker,
}: {
  threads: ReadonlyArray<RunningChildThread>;
  hoverMarker?: "runningChildren" | undefined;
}) {
  if (threads.length === 0) return null;
  const shown = threads.slice(0, RUNNING_CHILDREN_PREVIEW_LIMIT);
  const overflow = threads.length - shown.length;
  return (
    <div data-hover-marker={hoverMarker} className="flex min-w-0 items-start gap-2">
      <CornerDownRightIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-foreground/75">{runningChildrenSummary(threads.length)}</div>
        <ul className="space-y-0.5">
          {shown.map((child) => (
            <li key={`${child.environmentId}:${child.threadId}`} className="min-w-0">
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(scopeThreadRef(child.environmentId, child.threadId))}
                onPointerDown={stopRowEvent}
                onClick={stopRowEvent}
                className="block min-w-0 truncate rounded-sm px-1 py-0.5 text-foreground/85 hover:bg-accent focus-visible:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                {child.title}
              </Link>
            </li>
          ))}
        </ul>
        {overflow > 0 ? (
          <div className="text-muted-foreground">
            {tn(overflow, "+{count} more", "+{count} more")}
          </div>
        ) : null}
      </div>
    </div>
  );
}
