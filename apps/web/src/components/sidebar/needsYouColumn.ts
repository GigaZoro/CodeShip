import { createContext } from "react";

/**
 * Ref callback for the chat's details column slot. Without a registered slot, as in narrow chats,
 * Needs you stays in the thread list.
 */
export const NeedsYouSlotContext = createContext<
  (element: HTMLElement | null) => void | (() => void)
>(() => undefined);

/** What the box needs with each of its lists at its floor, which the box sets on its host. */
export const NEEDS_YOU_FLOOR_VARIABLE = "--needs-you-floor";

/**
 * A host gives the box 40% of its column, more when the box's floors need it, up to 60%: past
 * that the threads above would have too little left.
 */
export const NEEDS_YOU_HOST_CAP_CLASS = "max-h-[min(60%,max(40%,var(--needs-you-floor,0px)))]";

/** The box's slot at the foot of the chat's details column. */
export const NEEDS_YOU_DETAILS_SLOT_CLASS = `absolute right-3 bottom-3 z-20 flex w-(--thread-details-panel-width) flex-col gap-2 ${NEEDS_YOU_HOST_CAP_CLASS}`;
