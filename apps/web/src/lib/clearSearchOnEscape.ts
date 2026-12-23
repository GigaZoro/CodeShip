import type { KeyboardEvent } from "react";

/** Escape empties a search that has text. An empty one leaves the key to the page. */
export function clearSearchOnEscape(
  event: KeyboardEvent<HTMLInputElement>,
  query: string,
  clear: () => void,
): void {
  if (event.key !== "Escape" || query.length === 0) return;
  // An input method uses Escape to cancel the word being composed.
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  clear();
}
