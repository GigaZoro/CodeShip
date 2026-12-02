import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useRouter } from "@tanstack/react-router";
import { memo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { cn } from "../../lib/utils";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams, resolveActiveThreadRouteRef } from "../../threadRoutes";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import {
  selectFleetStripEntries,
  sliceFleetStripEntries,
  type FleetStripEntry,
} from "./fleetStrip";
import { THREAD_ROW_STATUS_ICONS } from "./threadRowStatus";
import { useSidebarMachines } from "./useSidebarMachines";
import { t, tn } from "~/i18n";

const fleetStripThreadsAtom = environmentAtomList(
  "fleetStripThreads",
  environmentThreadShells.environmentThreadsAtom,
);

export interface FleetStripViewProps {
  readonly entries: readonly FleetStripEntry[];
  readonly currentThreadKey: string | null;
  readonly onOpen: (entry: FleetStripEntry) => void;
}

export const FleetStripView = memo(function FleetStripView({
  entries,
  currentThreadKey,
  onOpen,
}: FleetStripViewProps) {
  const { visibleEntries, overflowCount } = sliceFleetStripEntries(entries);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  if (visibleEntries.length === 0) {
    return (
      <div
        role="region"
        aria-label={t("Active chats")}
        className="flex h-8 w-full min-w-0 shrink-0 items-center overflow-hidden px-2"
      >
        <span className="truncate text-xs text-sidebar-muted-foreground">
          {t("No active chats")}
        </span>
      </div>
    );
  }

  const activeIndex =
    activeKey !== null ? visibleEntries.findIndex((entry) => entry.key === activeKey) : -1;
  const effectiveActiveKey =
    activeIndex >= 0 ? visibleEntries[activeIndex]!.key : visibleEntries[0]!.key;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = toolbarRef.current
      ? Array.from(
          toolbarRef.current.querySelectorAll<HTMLButtonElement>("button[data-fleet-strip-item]"),
        )
      : [];
    const targetButton =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLButtonElement>("button[data-fleet-strip-item]")
        : null;
    const focusedIndex = targetButton ? buttons.indexOf(targetButton) : -1;
    const fallbackIndex = visibleEntries.findIndex((entry) => entry.key === effectiveActiveKey);
    const baseIndex = focusedIndex >= 0 ? focusedIndex : Math.max(0, fallbackIndex);

    let nextIndex: number | null = null;
    switch (event.key) {
      case "ArrowRight":
        nextIndex = Math.min(visibleEntries.length - 1, baseIndex + 1);
        break;
      case "ArrowLeft":
        nextIndex = Math.max(0, baseIndex - 1);
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = visibleEntries.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextEntry = visibleEntries[nextIndex];
    if (!nextEntry) return;
    setActiveKey(nextEntry.key);
    buttons[nextIndex]?.focus();
  };

  return (
    <TooltipProvider delay={150} closeDelay={0} timeout={400}>
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label={t("Active chats")}
        onKeyDown={handleKeyDown}
        className="flex h-8 w-full min-w-0 shrink-0 items-center gap-0.5 overflow-hidden px-2"
      >
        {visibleEntries.map((entry) => {
          const Icon = THREAD_ROW_STATUS_ICONS[entry.icon];
          const isCurrent = currentThreadKey === entry.key;
          const isActive = effectiveActiveKey === entry.key;
          return (
            <Tooltip key={entry.key}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-fleet-strip-item="true"
                    aria-label={entry.accessibleLabel}
                    aria-current={isCurrent ? "page" : undefined}
                    tabIndex={isActive ? 0 : -1}
                    onFocus={() => setActiveKey(entry.key)}
                    onClick={() => onOpen(entry)}
                    className={cn(
                      "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      isCurrent && "bg-sidebar-row-active",
                    )}
                  />
                }
              >
                <Icon aria-hidden className={cn("size-3.5 shrink-0", entry.className)} />
              </TooltipTrigger>
              <TooltipPopup side="top">{entry.accessibleLabel}</TooltipPopup>
            </Tooltip>
          );
        })}
        {overflowCount > 0 ? (
          <span
            className="ms-0.5 shrink-0 px-1 text-xs font-medium tabular-nums text-sidebar-muted-foreground"
            aria-label={tn(overflowCount, "{count} more active chat", "{count} more active chats")}
          >
            +{overflowCount}
          </span>
        ) : null}
      </div>
    </TooltipProvider>
  );
});

function SidebarFleetStripContent() {
  const machines = useSidebarMachines();
  const threadsByMachine = useAtomValue(
    fleetStripThreadsAtom(environmentIdsKey(machines.map((machine) => machine.environmentId))),
  );
  const entries = selectFleetStripEntries(machines, threadsByMachine);
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const routeTarget = useThreadRouteTarget();
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeThreadRef = resolveActiveThreadRouteRef(routeTarget, routeDraftThread);
  const currentThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;

  const handleOpen = (entry: FleetStripEntry) => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(entry.environmentId, entry.threadId)),
    });
  };

  return (
    <FleetStripView entries={entries} currentThreadKey={currentThreadKey} onOpen={handleOpen} />
  );
}

export const SidebarFleetStrip = memo(function SidebarFleetStrip() {
  const enabled = useClientSettings((s) => s.sidebarFleetStripEnabled);
  if (!enabled) return null;
  return <SidebarFleetStripContent />;
});
