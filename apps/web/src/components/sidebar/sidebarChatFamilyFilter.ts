import { create } from "zustand";

/** The thread whose family (its root chat and every chat under it) the sidebar alone lists. */
const useSidebarChatFamilyFilterStore = create<{ readonly focusKey: string | null }>(() => ({
  focusKey: null,
}));

export function useSidebarChatFamilyFocusKey(): string | null {
  return useSidebarChatFamilyFilterStore((state) => state.focusKey);
}

/** Null shows every chat again. */
export function setSidebarChatFamilyFocus(focusKey: string | null): void {
  useSidebarChatFamilyFilterStore.setState({ focusKey });
}
