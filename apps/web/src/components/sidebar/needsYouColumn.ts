import type { RuntimeRequestId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { createContext } from "react";

/** Only fully visible queue links can replace a return link beneath the draft. */
export const visibleNeedsYouAtom = Atom.make<ReadonlyMap<string, RuntimeRequestId | null>>(
  new Map(),
);

/**
 * Ref callback for the chat's details column slot. Without a registered slot, as in narrow chats,
 * Needs you opens from a button in the sidebar header.
 */
export const NeedsYouSlotContext = createContext<
  (element: HTMLElement | null) => void | (() => void)
>(() => undefined);

/** Whether Needs you is currently floating inside the sidebar header popover rather than docked. */
export const NeedsYouFloatingContext = createContext(false);

/** Count shown on the Needs you heading and its header button: waiting threads plus system blockers. */
export function needsYouBadgeCount(waitingThreads: number, systemBlockers: number): number {
  return waitingThreads + systemBlockers;
}

/** What the box needs with each of its lists at its floor, which the box sets on its host. */
export const NEEDS_YOU_FLOOR_VARIABLE = "--needs-you-floor";

/**
 * The details column gives the box 40% of its height, more when the box's floors need it, up to
 * 60%.
 */
const NEEDS_YOU_HOST_CAP_CLASS = "max-h-[min(60%,max(40%,var(--needs-you-floor,0px)))]";

/** The box's slot at the foot of the chat's details column. */
export const NEEDS_YOU_DETAILS_SLOT_CLASS = `absolute right-3 bottom-3 z-20 flex w-(--thread-details-panel-width) flex-col gap-2 ${NEEDS_YOU_HOST_CAP_CLASS}`;
