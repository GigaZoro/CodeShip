import type { KeyboardEvent } from "react";

/** Escape empties a search that has text. An empty one leaves the key to the page. */
export function clearSearchOnEscape(
  event: KeyboardEvent<HTMLInputElement>,
  query: string,
  clear: () => void,
): void {
  if (event.key !== "Escape") return;
  // An input method uses Escape to cancel the word being composed, so the page must not see it.
  if (event.nativeEvent.isComposing || event.keyCode === 229) {
    event.stopPropagation();
    return;
  }
  if (query.length === 0) return;
  event.preventDefault();
  clear();
}
