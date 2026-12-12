import { t } from "~/i18n";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  useLayoutEffect,
  useState,
  type MouseEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ScrollArea } from "../ui/scroll-area";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverCreateHandle } from "../ui/popover";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { useChatCanvas } from "./ChatCanvasContext";
import { THREAD_DETAILS_CARD_GAP } from "./threadDetailsCardLayout";
import { observeResize } from "../../lib/observeResize";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";

export function ThreadDetailsCard({
  threadRef,
  isDraft,
  anchor,
  handle,
  onContextMenu,
  children,
}: {
  threadRef: ScopedThreadRef;
  isDraft: boolean;
  anchor: RefObject<Element | null>;
  handle: ReturnType<typeof PopoverCreateHandle>;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const detailsArea = workspaceAreaProps("details", 3, t("Thread details"));
  const canvas = useChatCanvas();
  const preferredPlacement = canvas?.preferredDetailsCard ?? null;
  const placement = canvas?.detailsCardPlacement ?? null;
  const topInset = canvas?.detailsCardTopInset ?? 0;
  const inlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state, threadRef, "inline", isDraft),
  );
  const popoverOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state, threadRef, "popover", isDraft),
  );
  // With its column closed, the card floats over the chat as it does where no column fits.
  const mode = placement && inlineOpen ? "inline" : "popover";
  // With shift collision handling the positioner can report the full viewport as available.
  const maxHeight =
    mode === "inline" && placement
      ? placement.height
      : `max(0px, calc(min(var(--available-height, 100dvh), 100dvh - var(--anchor-height, 0px) - ${topInset}px) - 1rem))`;
  const measureDetailsCard = canvas?.measureDetailsCard;
  const cardWidth = preferredPlacement?.width;
  // The mode derives from canvas measurements, the preview frame and the
  // column choice, which live in three stores, so no single write site sees the
  // card leave popover mode. A flag left set would reopen the popover unasked
  // when the card returns to popover mode.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover flag in the right panel store when the derived mode turns inline
  useLayoutEffect(() => {
    if (mode === "inline" && popoverOpen)
      useRightPanelStore.getState().setThreadPanelPopoverOpen(threadRef, false);
  }, [mode, popoverOpen, threadRef]);
  const [contentElement, setContentElement] = useState<HTMLDivElement | null>(null);
  const { environmentId, threadId } = threadRef;
  // Only the laid-out DOM knows the card's height, and the canvas keeps preview frames clear of it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the card's DOM height via ResizeObserver and reports it to the canvas
  useLayoutEffect(() => {
    const element = contentElement;
    if (!element || cardWidth === undefined || !measureDetailsCard) return;
    const measure = () => {
      const frame = element.closest<HTMLElement>("[data-thread-details-card]");
      measureDetailsCard({
        threadRef: { environmentId, threadId },
        width: cardWidth,
        fullContentHeight:
          element.offsetHeight + (frame ? frame.offsetHeight - frame.clientHeight : 0),
      });
    };
    measure();
    return observeResize(element, measure);
  }, [contentElement, cardWidth, measureDetailsCard, environmentId, threadId]);
  const card = (
    <div
      className="dropdown-glass isolate contain-paint grid grid-rows-[minmax(0,1fr)] overflow-hidden rounded-2xl"
      style={{ maxHeight }}
      onContextMenu={onContextMenu}
      data-thread-details-card
    >
      <ScrollArea scrollFade className="min-h-0">
        <div ref={setContentElement}>{children}</div>
      </ScrollArea>
    </div>
  );
  return (
    <Popover
      handle={handle}
      modal="trap-focus"
      open={mode === "popover" && popoverOpen}
      onOpenChange={(open, details) => {
        const target =
          details.reason === "focus-out"
            ? (details.event as FocusEvent).relatedTarget
            : details.reason === "outside-press"
              ? details.event.target
              : null;
        if (!open && target instanceof Element && target.closest("[data-thread-find-bar]")) {
          details.cancel();
          return;
        }
        useRightPanelStore.getState().setThreadPanelPopoverOpen(threadRef, open);
      }}
    >
      {mode === "inline" && placement ? (
        <aside
          {...detailsArea}
          data-workspace-focus-key={`details:${threadRef.environmentId}:${threadRef.threadId}`}
          // Skip the return transition to avoid overlapping the rising preview.
          className={cn(
            "absolute z-20",
            topInset > 0 && "transition-[top] duration-150 ease-out motion-reduce:transition-none",
          )}
          style={{
            insetInlineEnd: placement.right,
            top: placement.y,
            width: placement.width,
            maxHeight,
          }}
          data-thread-details-panel="inline"
        >
          {card}
        </aside>
      ) : null}
      {/* Rendered in both modes: base-ui keeps a popup that unmounts mid-open
          mounted, because its exit animation never finishes. Staying in the tree
          lets it close cleanly when the card switches inline. */}
      <PopoverPopup
        {...(mode === "popover" ? detailsArea : {})}
        role="dialog"
        data-workspace-focus-key={`details:${threadRef.environmentId}:${threadRef.threadId}`}
        initialFocus={() => {
          requestWorkspaceFocus({ area: "details" });
          return false;
        }}
        anchor={anchor}
        align="end"
        // Account for the find panel's 8px card padding.
        alignOffset={THREAD_DETAILS_CARD_GAP - 8}
        collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
        side="bottom"
        sideOffset={topInset}
        variant="panel"
        padding="none"
      >
        {mode === "popover" ? (
          <div className="relative" data-thread-details-panel="popover">
            {card}
            {/* Focus stays inside while it floats, so keyboard and touch screen reader users need a
                way out. It shows on the card's own surface only while focused. */}
            <span className="pointer-events-none absolute end-2 bottom-2 rounded-md bg-popover opacity-0 shadow-md focus-within:pointer-events-auto focus-within:opacity-100">
              <PopoverClose data-ui-usage="close" render={<Button variant="outline" size="sm" />}>
                {t("Close thread details")}
              </PopoverClose>
            </span>
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
