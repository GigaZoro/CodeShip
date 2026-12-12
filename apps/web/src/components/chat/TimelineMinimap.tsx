import { t } from "~/i18n";
import { resolveTimelineMinimapPreview, type TimelineMinimapItem } from "./timelineMinimapItems";
import { useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ChevronDownIcon, ChevronUpIcon, StarIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapNavigationInteractive,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS,
} from "./MessagesTimeline.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { useAssistantMessageText } from "../../state/entities";

// A release outside the window can skip `mouseup`, so the next button-free
// `mousemove` also counts.
function onMouseButtonsReleased(onRelease: () => void): () => void {
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return;
    stop();
    onRelease();
  };
  const stop = () => {
    window.removeEventListener("mouseup", check);
    window.removeEventListener("mousemove", check);
  };
  window.addEventListener("mouseup", check);
  window.addEventListener("mousemove", check);
  return stop;
}

export interface TimelineMinimapPosition {
  /** The prompt on screen, as an index into the minimap's prompts. */
  readonly currentPromptIndex: number | null;
  /** Whether the list sits at its exact bottom, or follows it down from there. */
  readonly atEnd: boolean;
}

/**
 * Where the viewport sits, sampled once a frame while the timeline scrolls or lays out. It is
 * a store rather than timeline state, so scrolling past a turn re-renders the minimap's
 * buttons instead of the whole conversation timeline.
 */
export function createTimelineMinimapPositionStore() {
  let position: TimelineMinimapPosition = { currentPromptIndex: null, atEnd: false };
  const listeners = new Set<() => void>();
  return {
    read: () => position,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Notifies only when the prompt or the end state changed. */
    write: (next: TimelineMinimapPosition) => {
      if (
        next.currentPromptIndex === position.currentPromptIndex &&
        next.atEnd === position.atEnd
      ) {
        return;
      }
      position = next;
      for (const listener of listeners) listener();
    },
  };
}

export type TimelineMinimapPositionStore = ReturnType<typeof createTimelineMinimapPositionStore>;

export function TimelineMinimap({
  threadDetailRef,
  bottomInset = 0,
  hasPersistentGutter,
  hitStrip: { left: hitStripLeft, width: hitStripWidth },
  position,
  items,
  promptItems,
  stripMap,
  unseenTopPercent,
  onWheel,
  onSelect,
}: {
  threadDetailRef: ScopedThreadRef | null;
  bottomInset?: number;
  hasPersistentGutter: boolean;
  hitStrip: { left: number; width: number };
  position: TimelineMinimapPositionStore;
  items: ReadonlyArray<TimelineMinimapItem>;
  promptItems: ReadonlyArray<TimelineMinimapItem>;
  stripMap: Map<string, HTMLSpanElement>;
  /** Where the "new since your last visit" divider sits on the rail; null when there is none. */
  unseenTopPercent: number | null;
  onWheel: (event: WheelEvent) => void;
  onSelect: (item: TimelineMinimapItem) => void;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const { currentPromptIndex, atEnd } = useSyncExternalStore(position.subscribe, position.read);
  const wheelTargetRef = (node: HTMLDivElement | null) => {
    if (!node) return;
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  };

  const pressedOnStripRef = useRef(false);
  const [passThrough, setPassThrough] = useState(false);

  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const selected = resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null);
  const liveText = useAssistantMessageText(threadDetailRef, selected?.streamingItemId);
  const activeItem = resolveTimelineMinimapPreview(selected, liveText);
  const activeMessageLabel =
    activeItem?.role === "assistant"
      ? t("Assistant message")
      : (activeItem?.userText ?? t("User message"));
  const navigationInteractive =
    resolveTimelineMinimapNavigationInteractive(hitStripWidth) && !passThrough;
  const activeTopPercent =
    resolvedActiveIndex === null
      ? 0
      : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length);
  const resolvedPromptIndex =
    currentPromptIndex !== null &&
    currentPromptIndex >= 0 &&
    currentPromptIndex < promptItems.length
      ? currentPromptIndex
      : null;
  const currentPrompt = resolvedPromptIndex === null ? undefined : promptItems[resolvedPromptIndex];
  const previousItem =
    resolvedPromptIndex === null ? undefined : promptItems[resolvedPromptIndex - 1];
  const nextItem =
    resolvedPromptIndex === null || atEnd ? undefined : promptItems[resolvedPromptIndex + 1];

  const resolveActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length,
      railTop: rect.top,
      railHeight: rect.height,
      pointerY: event.clientY,
    });
  };

  const updateActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const nextIndex = resolveActiveIndexFromPointer(event);
    setActiveIndex(nextIndex);
  };

  const moveActiveIndex = (delta: number) => {
    setActiveIndex((current) => {
      const base = current ?? 0;
      return Math.max(0, Math.min(items.length - 1, base + delta));
    });
  };

  if (items.length < TIMELINE_MINIMAP_MIN_ITEMS && !items[0]?.starredMessageId) {
    return null;
  }

  return (
    <div
      className={cn(
        "group/minimap pointer-events-none absolute start-0 top-0 z-20",
        hasPersistentGutter
          ? "opacity-100"
          : "hidden opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 [@media(pointer:fine)]:block",
      )}
      style={{ width: hitStripLeft + hitStripWidth, bottom: bottomInset }}
      data-testid="timeline-minimap"
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
      ref={wheelTargetRef}
    >
      <div className="relative h-full w-full select-none">
        <div
          className={cn(
            "absolute top-1/2 max-h-[max(0px,calc(100%-4rem))] -translate-y-1/2",
            hitStripWidth > 0 && !passThrough ? "pointer-events-auto" : "pointer-events-none",
          )}
          onMouseDown={() => {
            if (pressedOnStripRef.current) return;
            pressedOnStripRef.current = true;
            onMouseButtonsReleased(() => {
              pressedOnStripRef.current = false;
            });
          }}
          onMouseMove={(event) => {
            if (event.buttons === 0 || pressedOnStripRef.current || passThrough) return;
            setPassThrough(true);
            onMouseButtonsReleased(() => setPassThrough(false));
          }}
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            insetInlineStart: hitStripLeft,
            width: hitStripWidth,
          }}
        >
          <TimelineMinimapNavigationButton
            direction="previous"
            disabled={previousItem === undefined}
            interactive={navigationInteractive}
            onClick={() => {
              if (previousItem) onSelect(previousItem);
            }}
          />
          <button
            aria-label={
              activeItem?.starredMessageId
                ? t("Jump to starred message: {text}", {
                    text:
                      activeItem.role === "assistant"
                        ? (activeItem.assistantText ?? activeMessageLabel)
                        : activeMessageLabel,
                  })
                : t("Jump to message: {text}", { text: activeMessageLabel })
            }
            className="absolute inset-y-0 start-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            onBlur={() => setActiveIndex(null)}
            onClick={(event) => {
              const nextIndex =
                event.detail === 0
                  ? (resolvedActiveIndex ?? 0)
                  : resolveActiveIndexFromPointer(event);
              const selectedItem = nextIndex === null ? null : (items[nextIndex] ?? null);
              if (selectedItem) {
                onSelect(selectedItem);
              }
              event.currentTarget.blur();
            }}
            onFocus={() =>
              setActiveIndex(
                (current) =>
                  current ?? (currentPrompt ? Math.max(0, items.indexOf(currentPrompt)) : 0),
              )
            }
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveActiveIndex(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveActiveIndex(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(items.length - 1);
              } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                if (activeItem) {
                  onSelect(activeItem);
                }
              }
            }}
            onMouseLeave={() => setActiveIndex(null)}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return;
              updateActiveIndexFromPointer(event);
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          >
            {items.map((item, index) => {
              const top = `${resolveTimelineMinimapTopPercent(index, items.length)}%`;
              const activeDistance =
                resolvedActiveIndex === null ? null : Math.abs(index - resolvedActiveIndex);
              const starred = item.starredMessageId !== null;
              return (
                // Compositor-friendly on purpose: in-view state and the hover
                // fisheye animate constantly (every scroll tick and streaming
                // update flips a band of strips), so the strip animates only
                // transform and opacity.
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute start-0 origin-left rtl:origin-right -translate-y-1/2 transition-transform duration-150",
                    starred
                      ? "size-2 text-primary opacity-80 transition-[transform,opacity] data-[in-view=true]:opacity-100"
                      : "chat-status-dot h-0.5 w-6 max-w-full rounded-full after:absolute after:inset-0 after:rounded-full after:bg-foreground/55 after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100",
                    starred
                      ? activeDistance === 0 && "scale-150"
                      : [
                          activeDistance === 0
                            ? "bg-muted-foreground/60"
                            : "bg-muted-foreground/25",
                          activeDistance === 0
                            ? "scale-x-100"
                            : activeDistance === 1
                              ? "scale-x-[0.667]"
                              : activeDistance === 2
                                ? "scale-x-[0.417]"
                                : "scale-x-[0.333]",
                        ],
                  )}
                  data-in-view="false"
                  data-minimap-strip
                  key={item.id}
                  ref={(node) => {
                    if (node) {
                      stripMap.set(item.id, node);
                    } else {
                      stripMap.delete(item.id);
                    }
                  }}
                  style={{ top }}
                >
                  {starred ? <StarIcon className="size-full fill-current" /> : null}
                </span>
              );
            })}
            {unseenTopPercent === null ? null : (
              // A dot, not a strip, so the mark reads by shape as well as by its accent colour.
              <span
                aria-hidden="true"
                className="chat-status-dot pointer-events-none absolute -start-[3px] size-1.5 -translate-y-1/2 rounded-full bg-primary"
                data-minimap-unseen
                style={{ top: `${unseenTopPercent}%` }}
              />
            )}
            {activeItem ? (
              // Display-only: it overlaps the message column, and the strip keeps tracking beneath it.
              <span
                className="pointer-events-none absolute start-8 w-[min(20rem,calc(100cqi-5rem))] -translate-y-1/2"
                style={{ top: `${activeTopPercent}%` }}
              >
                <span className="dropdown-glass block rounded-xl p-3 text-start text-popover-foreground shadow-xl shadow-black/25">
                  <span className="block max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium leading-5">
                    {activeMessageLabel}
                  </span>
                  {activeItem.assistantText ? (
                    <span
                      className="mt-1 max-h-[3.75rem] overflow-hidden text-muted-foreground text-sm leading-5"
                      style={{
                        display: "-webkit-box",
                        WebkitBoxOrient: "vertical",
                        WebkitLineClamp: 3,
                      }}
                    >
                      {activeItem.assistantText}
                    </span>
                  ) : null}
                </span>
              </span>
            ) : null}
          </button>
          <TimelineMinimapNavigationButton
            direction="next"
            disabled={nextItem === undefined}
            interactive={navigationInteractive}
            onClick={() => {
              if (nextItem) onSelect(nextItem);
            }}
          />
        </div>
      </div>
    </div>
  );
}

function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  onClick: () => void;
}) {
  const previous = direction === "previous";
  const label = previous ? t("Previous turn") : t("Next turn");
  const Icon = previous ? ChevronUpIcon : ChevronDownIcon;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "absolute start-1 z-10 inline-flex -translate-x-1/2 rtl:translate-x-1/2 opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100",
              interactive ? "pointer-events-auto" : "pointer-events-none",
              previous ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]",
            )}
          />
        }
      >
        <Button
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          size="icon-micro"
          type="button"
          variant="ghost-muted"
        >
          <Icon className="size-4 text-foreground/90" />
        </Button>
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  );
}
