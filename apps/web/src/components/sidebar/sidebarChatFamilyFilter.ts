import { useAtomValue } from "@effect/atom-react";
import { chatParentRef } from "@t3tools/client-runtime/chat-origin";
import {
  type ChatFamily,
  type ChatNestingAccessors,
  chatFamily,
  chatParentOpenStateAtom,
  setChatParentOpen,
} from "@t3tools/client-runtime/chat-nesting";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadShells } from "../../state/threads";

export const SIDEBAR_CHAT_NESTING: ChatNestingAccessors<EnvironmentThreadShell> = {
  keyOf: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  parentKeyOf: (thread) => {
    const parent = chatParentRef(thread);
    return parent === null ? null : scopedThreadKey(parent);
  },
};

/** A new object per request, so asking for the same chat again starts a fresh filter. */
export interface FamilyFocusRequest {
  readonly focusKey: string;
}

const familyFocusRequestAtom = Atom.make<FamilyFocusRequest | null>(null).pipe(Atom.keepAlive);

export interface ResolvedFamilyFocus {
  readonly request: FamilyFocusRequest;
  /** Null once the focus chat is gone; the request then stays ended. */
  readonly family: ChatFamily | null;
}

export function resolveFamilyFocus<T>(
  request: FamilyFocusRequest | null,
  previous: ResolvedFamilyFocus | null,
  threads: ReadonlyArray<T>,
  accessors: ChatNestingAccessors<T>,
): ResolvedFamilyFocus | null {
  if (request === null) return null;
  // Ending is one-way: a chat that comes back later must not bring the filter back with it.
  if (previous?.request === request && previous.family === null) return previous;
  return { request, family: chatFamily(threads, accessors, request.focusKey) };
}

const resolvedFamilyFocusAtom = Atom.make((get): ResolvedFamilyFocus | null => {
  const request = get(familyFocusRequestAtom);
  if (request === null) return null;
  return resolveFamilyFocus(
    request,
    get.self<ResolvedFamilyFocus | null>().pipe(Option.getOrNull),
    get(environmentThreadShells.quietThreadShellsAtom),
    SIDEBAR_CHAT_NESTING,
  );
}).pipe(Atom.keepAlive);

export interface SidebarChatFamilyFocus extends ChatFamily {
  readonly focusKey: string;
}

/** The family the sidebar alone lists, or null while no family filter is shown. */
const sidebarChatFamilyFocusAtom = Atom.make((get): SidebarChatFamilyFocus | null => {
  const resolved = get(resolvedFamilyFocusAtom);
  return resolved?.family ? { ...resolved.family, focusKey: resolved.request.focusKey } : null;
});

export function useSidebarChatFamilyFocus(): SidebarChatFamilyFocus | null {
  return useAtomValue(sidebarChatFamilyFocusAtom);
}

/** Lists only `focusKey`'s family and unfolds its root; null shows every chat again. */
export function setSidebarChatFamilyFocus(focusKey: string | null): void {
  appAtomRegistry.set(familyFocusRequestAtom, focusKey === null ? null : { focusKey });
  const rootKey = appAtomRegistry.get(sidebarChatFamilyFocusAtom)?.rootKey;
  if (rootKey === undefined) return;
  appAtomRegistry.set(
    chatParentOpenStateAtom,
    setChatParentOpen(appAtomRegistry.get(chatParentOpenStateAtom), rootKey, true),
  );
}

const hasChildChatsAtom = Atom.family((threadKey: string) =>
  Atom.make((get) =>
    get(environmentThreadShells.quietThreadShellsAtom).some(
      (thread) => SIDEBAR_CHAT_NESTING.parentKeyOf(thread) === threadKey,
    ),
  ),
);

/** Whether any listed chat came from this one; re-renders only when that answer changes. */
export function useHasChildChats(threadKey: string | null): boolean {
  return useAtomValue(threadKey === null ? NO_CHILDREN_ATOM : hasChildChatsAtom(threadKey));
}

const NO_CHILDREN_ATOM = Atom.make(false);
