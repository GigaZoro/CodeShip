import { Link } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  runningChildrenChipLabel,
  runningChildrenSummary,
  type RunningChildThread,
} from "@t3tools/client-runtime/state/threads";
import { CornerDownRightIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { tn } from "~/i18n";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

const RUNNING_CHILDREN_PREVIEW_LIMIT = 5;
const RUNNING_CHILDREN_MENU_LIMIT = 20;

// The menu portals out of the row, so its clicks still reach the row's handlers.
const stopRowEvent = (event: MouseEvent) => event.stopPropagation();

/** The row chip for child chats that still work on a parent; it opens a menu of them. */
export function RunningChildrenChip({
  threads,
  open,
  onOpenChange,
}: {
  threads: ReadonlyArray<RunningChildThread>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const shown = threads.slice(0, RUNNING_CHILDREN_MENU_LIMIT);
  const overflow = threads.length - shown.length;
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      <MenuTrigger
        render={
          <button
            type="button"
            data-row-marker="runningChildren"
            aria-label={runningChildrenSummary(threads.length)}
            onClick={stopRowEvent}
            onDoubleClick={stopRowEvent}
            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <CornerDownRightIcon aria-hidden className="size-3 shrink-0" />
        <span aria-hidden>{runningChildrenChipLabel(threads.length)}</span>
      </MenuTrigger>
      <MenuPopup side="bottom" align="start">
        <MenuGroup>
          <MenuGroupLabel>{runningChildrenSummary(threads.length)}</MenuGroupLabel>
          {shown.map((child) => (
            <MenuItem
              key={`${child.environmentId}:${child.threadId}`}
              onClick={stopRowEvent}
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(
                    scopeThreadRef(child.environmentId, child.threadId),
                  )}
                />
              }
            >
              <span className="min-w-0 truncate">{child.title}</span>
            </MenuItem>
          ))}
          {overflow > 0 ? (
            <MenuGroupLabel>{tn(overflow, "+{count} more", "+{count} more")}</MenuGroupLabel>
          ) : null}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

/** The hover card's list of running child chats; the row chip's menu opens them. */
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
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="text-foreground/75">{runningChildrenSummary(threads.length)}</div>
        {shown.map((child) => (
          <div
            key={`${child.environmentId}:${child.threadId}`}
            className="min-w-0 truncate text-foreground/85"
          >
            {child.title}
          </div>
        ))}
        {overflow > 0 ? (
          <div className="text-muted-foreground">
            {tn(overflow, "+{count} more", "+{count} more")}
          </div>
        ) : null}
      </div>
    </div>
  );
}
