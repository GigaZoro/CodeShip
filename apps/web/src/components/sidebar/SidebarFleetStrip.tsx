import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useRouter } from "@tanstack/react-router";
import {
  memo,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { cn } from "../../lib/utils";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams, resolveActiveThreadRouteRef } from "../../threadRoutes";
import { useListDeadlineClock } from "../Sidebar.logic";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import {
  DEFAULT_FLEET_STRIP_CAPACITY,
  DEFAULT_ROOT_FONT_SIZE_PX,
  computeFleetStripCapacity,
  selectFleetStripEntries,
  sliceFleetStripEntries,
  type FleetStripEntry,
} from "./fleetStrip";
import { THREAD_ROW_STATUS_ICONS } from "./threadRowStatus";
import { useSidebarMachines } from "./useSidebarMachines";
import { t, tn } from "~/i18n";
import { observeResize } from "~/lib/observeResize";

function readRootFontSizePx(doc: Document | undefined): number {
  const root = doc?.documentElement;
  if (!root) return DEFAULT_ROOT_FONT_SIZE_PX;
  const parsed = Number.parseFloat(getComputedStyle(root).fontSize);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ROOT_FONT_SIZE_PX;
}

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
  const [stripMetrics, setStripMetrics] = useState<{
    readonly inlineWidthPx: number | null;
    readonly rootFontSizePx: number;
  }>(() => ({
    inlineWidthPx: null,
    rootFontSizePx: readRootFontSizePx(typeof document === "undefined" ? undefined : document),
  }));
  const [focusState, setFocusState] = useState<{
    readonly key: string;
    readonly index: number;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const hasFocusWithinRef = useRef(false);
  const lastActiveIndexRef = useRef(0);

  const observeStripRef = (element: HTMLDivElement | null) => {
    toolbarRef.current = element;
    if (!element) return;
    const doc = element.ownerDocument;
    const syncStripMetrics = (measuredWidthPx?: number) => {
      const widthCandidate =
        measuredWidthPx ?? (element.getBoundingClientRect().width || element.offsetWidth);
      const nextRootFontSizePx = readRootFontSizePx(doc);
      setStripMetrics((prev) => {
        const nextInlineWidthPx = widthCandidate > 0 ? widthCandidate : prev.inlineWidthPx;
        if (
          prev.inlineWidthPx === nextInlineWidthPx &&
          prev.rootFontSizePx === nextRootFontSizePx
        ) {
          return prev;
        }
        return {
          inlineWidthPx: nextInlineWidthPx,
          rootFontSizePx: nextRootFontSizePx,
        };
      });
    };

    syncStripMetrics();
    const stopResize = observeResize(element, ([entry]) => {
      if (!entry) return;
      syncStripMetrics(entry.borderBoxSize[0]?.inlineSize ?? element.offsetWidth);
    });
    const root = doc.documentElement;
    if (!root) {
      return stopResize;
    }
    const rootObserver = new MutationObserver(() => {
      syncStripMetrics();
    });
    rootObserver.observe(root, {
      attributes: true,
      attributeFilter: ["style", "class"],
    });
    return () => {
      stopResize();
      rootObserver.disconnect();
    };
  };

  const maxVisible =
    stripMetrics.inlineWidthPx === null
      ? DEFAULT_FLEET_STRIP_CAPACITY
      : computeFleetStripCapacity(
          stripMetrics.inlineWidthPx,
          entries.length,
          stripMetrics.rootFontSizePx,
        );
  const { visibleEntries, overflowCount } = sliceFleetStripEntries(entries, maxVisible);

  const matchedIndex =
    focusState !== null ? visibleEntries.findIndex((entry) => entry.key === focusState.key) : -1;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus to the clamped roving item when the focused chat leaves or reorders
  useLayoutEffect(() => {
    if (visibleEntries.length === 0) {
      hasFocusWithinRef.current = false;
      lastActiveIndexRef.current = 0;
      return;
    }
    const nextIndex =
      matchedIndex >= 0
        ? matchedIndex
        : Math.min(lastActiveIndexRef.current, visibleEntries.length - 1);
    lastActiveIndexRef.current = nextIndex;
    if (!hasFocusWithinRef.current) return;
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    const buttons = Array.from(
      toolbar.querySelectorAll<HTMLButtonElement>("button[data-fleet-strip-item]"),
    );
    const targetButton = buttons[nextIndex];
    if (targetButton && document.activeElement !== targetButton) {
      targetButton.focus();
    }
  }, [matchedIndex, visibleEntries]);

  if (visibleEntries.length === 0) {
    return (
      <div
        ref={observeStripRef}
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

  const effectiveIndex =
    matchedIndex >= 0
      ? matchedIndex
      : focusState !== null
        ? Math.min(focusState.index, visibleEntries.length - 1)
        : 0;
  const effectiveActiveKey = visibleEntries[effectiveIndex]!.key;

  const handleToolbarBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    if (event.relatedTarget !== null) {
      hasFocusWithinRef.current = false;
      return;
    }
    // Blink fires focusout with relatedTarget === null before unlinking a removed child;
    // clear only when the blurred button stayed mounted and focus left the toolbar.
    const blurredButton =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLButtonElement>("button[data-fleet-strip-item]")
        : null;
    queueMicrotask(() => {
      if (
        blurredButton &&
        toolbarRef.current?.contains(blurredButton) &&
        !toolbarRef.current.contains(document.activeElement)
      ) {
        hasFocusWithinRef.current = false;
      }
    });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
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
    const baseIndex = focusedIndex >= 0 ? focusedIndex : effectiveIndex;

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
    hasFocusWithinRef.current = true;
    lastActiveIndexRef.current = nextIndex;
    setFocusState({ key: nextEntry.key, index: nextIndex });
    buttons[nextIndex]?.focus();
  };

  return (
    <TooltipProvider delay={150} closeDelay={0} timeout={400}>
      <div
        ref={observeStripRef}
        role="toolbar"
        aria-label={t("Active chats")}
        onBlur={handleToolbarBlur}
        onKeyDown={handleKeyDown}
        className="flex h-8 w-full min-w-0 shrink-0 items-center gap-0.5 overflow-hidden px-2"
      >
        {visibleEntries.map((entry, index) => {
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
                    onFocus={() => {
                      hasFocusWithinRef.current = true;
                      lastActiveIndexRef.current = index;
                      setFocusState((prev) =>
                        prev?.key === entry.key && prev.index === index
                          ? prev
                          : { key: entry.key, index },
                      );
                    }}
                    onClick={() => onOpen(entry)}
                    className={cn(
                      "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md outline-hidden hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring forced-colors:outline-none forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid forced-colors:focus-visible:-outline-offset-2 forced-colors:focus-visible:outline-ring",
                      isCurrent &&
                        "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-1 forced-colors:outline-solid forced-colors:-outline-offset-1 forced-colors:outline-ring",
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
          <span className="ms-0.5 shrink-0 px-1 text-xs font-medium tabular-nums text-sidebar-muted-foreground">
            <span aria-hidden="true">+{overflowCount}</span>
            <span className="sr-only">
              {tn(overflowCount, "{count} more active chat", "{count} more active chats")}
            </span>
          </span>
        ) : null}
      </div>
    </TooltipProvider>
  );
});

function SidebarFleetStripContent() {
  const machines = useSidebarMachines();
  const threads = useAtomValue(environmentThreadShells.listedThreadShellsAtom);
  const deadlineClock = useListDeadlineClock(threads);
  const entries = selectFleetStripEntries(machines, threads, deadlineClock);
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
