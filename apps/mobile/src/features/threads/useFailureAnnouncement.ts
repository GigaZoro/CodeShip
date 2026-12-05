import { useEffect, useRef } from "react";
import { AccessibilityInfo } from "react-native";

/**
 * Announces a row's failure once, when its call fails while the row is mounted. The row's first
 * message is a silent baseline, so scrolling an old failure into view says nothing.
 */
export function useFailureAnnouncement(message: string | undefined): void {
  const previous = useRef(message);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces a newly failed call to the screen reader through AccessibilityInfo
  useEffect(() => {
    const before = previous.current;
    previous.current = message;
    if (message !== undefined && before === undefined) {
      AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
    }
  }, [message]);
}
