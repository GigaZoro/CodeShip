import { useEffect, useRef, type FocusEvent, type RefObject } from "react";

import { t } from "~/i18n";

/**
 * Keeps the keyboard in the sidebar when the Needs you box empties under it. The box unmounts
 * with its last row, so nothing inside it can own the fallback: this lives with the sidebar,
 * which stays. Spread the returned props on the box and give `fallbackRef` to a stable sidebar
 * element built from `needsYouFocusTargetProps()`.
 */
export function useNeedsYouFocusFallback(
  boxShown: boolean,
  fallbackRef: RefObject<HTMLElement | null>,
) {
  const focusInside = useRef(false);
  const wasShown = useRef(boxShown);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus after the box unmounts
  useEffect(() => {
    if (
      wasShown.current &&
      !boxShown &&
      focusInside.current &&
      document.activeElement === document.body
    ) {
      fallbackRef.current?.focus({ preventScroll: true });
    }
    if (!boxShown) focusInside.current = false;
    wasShown.current = boxShown;
  }, [boxShown, fallbackRef]);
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
