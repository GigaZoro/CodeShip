import { useEffect, useRef, type FocusEvent, type RefObject } from "react";

import { t } from "~/i18n";

/**
 * Keeps the keyboard in the sidebar when the Needs you box empties or moves to its other host:
 * either unmounts the focused control, so this lives with the sidebar. `boxHost` is where the box
 * is drawn, null while hidden. Spread the returned props on the box and give `fallbackRef` to a
 * stable sidebar element built from `needsYouFocusTargetProps()`.
 */
export function useNeedsYouFocusFallback(
  boxHost: HTMLElement | "sidebar" | null,
  fallbackRef: RefObject<HTMLElement | null>,
) {
  const focusInside = useRef(false);
  const drawnIn = useRef(boxHost);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus after the box unmounts
  useEffect(() => {
    if (drawnIn.current === boxHost) return;
    if (focusInside.current && document.activeElement === document.body) {
      fallbackRef.current?.focus({ preventScroll: true });
    }
    focusInside.current = false;
    drawnIn.current = boxHost;
  }, [boxHost, fallbackRef]);
  return {
    onFocus: () => {
      focusInside.current = true;
    },
    // Focus moving to another control of the box stays inside; moving anywhere else leaves.
    // With no destination, a removed element loses focus too, and only one still in the page
    // means the user left. Its removal finishes after the handler, so that one is read later.
    onBlur: (event: FocusEvent<HTMLElement>) => {
      const box = event.currentTarget;
      const next = event.relatedTarget;
      if (next !== null) {
        if (!(next instanceof Node && box.contains(next))) focusInside.current = false;
        return;
      }
      const target = event.target;
      queueMicrotask(() => {
        if (target instanceof Node && target.isConnected) focusInside.current = false;
      });
    },
  };
}

/** The sidebar element that takes focus when the box empties: a named group, not a bare div. */
export function needsYouFocusTargetProps() {
  return { tabIndex: -1, role: "group", "aria-label": t("Threads") } as const;
}
