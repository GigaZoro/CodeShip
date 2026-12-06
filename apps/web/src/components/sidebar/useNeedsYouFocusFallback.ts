import { useEffect, useRef, type FocusEvent, type RefObject } from "react";

/**
 * Keeps the keyboard in the sidebar when the Needs you box empties under it. The box unmounts
 * with its last row, so nothing inside it can own the fallback: this lives with the sidebar,
 * which stays. Spread the returned props on the box and give `fallbackRef` to a stable sidebar
 * element with `tabIndex={-1}`.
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
    // A removed element loses focus without a destination too; only one still in the page
    // means the user left the box.
    onBlur: (event: FocusEvent) => {
      const target = event.target;
      queueMicrotask(() => {
        if (event.relatedTarget !== null || (target instanceof Node && target.isConnected)) {
          focusInside.current = false;
        }
      });
    },
  };
}
