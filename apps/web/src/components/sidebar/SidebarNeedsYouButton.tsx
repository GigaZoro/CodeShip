import { ShieldQuestionMarkIcon } from "lucide-react";
import { useRef, type ReactNode, type RefObject } from "react";

import { t } from "~/i18n";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { RailCountBadge } from "./SidebarNavRailBadge";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

/**
 * Opens the Needs you box over the thread list when the chat has no Details column to hold it,
 * so the box never takes the list's height. `count` is what the box's heading counts.
 * Kept mounted until `onCloseComplete` fires so Base UI finishes closing if the box empties or
 * moves mid-open.
 */
export function SidebarNeedsYouButton(props: {
  shown: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseComplete: () => void;
  count: number;
  /** The sidebar's header, which the box spans below, as wide as the Details column at most. */
  anchor: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const returnFocusOnCloseRef = useRef(false);
  const label = props.count > 0 ? t("Needs you ({count})", { count: props.count }) : t("Needs you");
  const isOpen = props.shown && props.open;

  return (
    <Popover
      open={isOpen}
      onOpenChange={(nextOpen, details) => {
        returnFocusOnCloseRef.current =
          !nextOpen && (details.reason === "escape-key" || details.reason === "trigger-press");
        props.onOpenChange(nextOpen);
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) props.onCloseComplete();
      }}
    >
      {props.shown ? (
        // The button clips what it holds, so the count sits beside it; a fixed margin keeps the search field steady across count changes.
        <span className="relative mr-1 flex shrink-0">
          <PopoverTrigger
            render={
              <SidebarHeaderIconButton label={label} tooltip={isOpen ? null : t("Needs you")} />
            }
          >
            <ShieldQuestionMarkIcon aria-hidden />
          </PopoverTrigger>
          <RailCountBadge count={props.count} />
        </span>
      ) : null}
      <PopoverPopup
        aria-label={t("Needs you")}
        anchor={props.anchor}
        side="bottom"
        align="center"
        sideOffset={-4}
        variant="panel"
        padding="none"
        touchBackdrop
        finalFocus={(closeType) => {
          const allow = returnFocusOnCloseRef.current;
          returnFocusOnCloseRef.current = false;
          return allow && closeType === "keyboard";
        }}
      >
        {props.shown ? (
          // The box's host: it scrolls its lists within what the window leaves below the header.
          <div
            className="flex max-h-[min(40rem,calc(var(--available-height)-1rem))] flex-col"
            onClick={(event) => {
              // Router <Link> calls preventDefault() for SPA navigation, so only skip modified/non-primary clicks.
              if (
                event.button === 0 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.shiftKey &&
                !event.altKey &&
                event.target instanceof Element &&
                event.target.closest("a[href]")
              ) {
                props.onOpenChange(false);
              }
            }}
          >
            {props.children}
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
