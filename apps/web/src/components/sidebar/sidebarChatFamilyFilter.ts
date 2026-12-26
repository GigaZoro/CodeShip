import { resolveThreadStatus } from "@t3tools/client-runtime/state/thread-status";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { useAtomValue } from "@effect/atom-react";
import { chatParentRef } from "@t3tools/client-runtime/chat-origin";
import {
  type ChatFamily,
  type ChatParentOpenState,
  type NestedChatRow,
  nestChatRows,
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

export interface AgentRollup {
  agents: number;
  working: number;
  failed: number;
  idleUnmerged: number;
}

export type SidebarChatRow = NestedChatRow<EnvironmentThreadShell> & {
  readonly rollup?: AgentRollup;
};

export function sidebarChatFamilies(
  threads: readonly EnvironmentThreadShell[],
  groupUnlisted: boolean,
) {
  const { keyOf, parentKeyOf } = SIDEBAR_CHAT_NESTING;
  const allOpen = new Map(threads.map((thread) => [keyOf(thread), true]));
  const families = nestChatRows(threads, SIDEBAR_CHAT_NESTING, { openState: allOpen });
  const listed: NestedChatRow<EnvironmentThreadShell>[] = [];
  const unlisted: EnvironmentThreadShell[] = [];
  let missing = false;
  for (const row of families) {
    if (row.depth === 0) {
      const parent = parentKeyOf(row.thread);
      missing = groupUnlisted && parent !== null && !allOpen.has(parent);
    }
    if (missing) unlisted.push(row.thread);
    else listed.push(row);
  }
  return { listed, unlisted };
}

export function sidebarWorkstreamRows(threads: readonly EnvironmentThreadShell[], nest: boolean) {
  if (!nest) return { rows: threads.map((thread) => ({ thread, depth: 0 })), roots: threads };
  const { listed } = sidebarChatFamilies(threads, false);
  return { rows: listed, roots: listed.filter((row) => row.depth === 0).map((row) => row.thread) };
}

export function sidebarChatRows(
  threads: readonly EnvironmentThreadShell[],
  options: {
    readonly openState: ChatParentOpenState;
    readonly revealKey: string | null;
    readonly groupUnlisted: boolean;
    readonly unlandedRuns?: ReadonlyMap<string, string>;
  },
) {
  const { listed: families, unlisted } = sidebarChatFamilies(threads, options.groupUnlisted);
  const rows: SidebarChatRow[] = [];
  // A single disclosure exposes even a deeply delegated chain.
  for (let start = 0; start < families.length;) {
    const root = families[start]!;
    const expanded = options.openState.get(root.key) === true;

    let end = start + 1;
    while (end < families.length && families[end]!.depth > 0) end++;
    if (end === start + 1) {
      rows.push({ ...root, expanded: false });
    } else {
      const rollup = { agents: end - start - 1, working: 0, failed: 0, idleUnmerged: 0 };
      rows.push({ ...root, expanded, childCount: rollup.agents, rollup });
      for (let index = start + 1; index < end; index++) {
        const child = families[index]!;
        const status = resolveThreadStatus(child.thread);
        if (status === "working") rollup.working++;
        else if (status === "failed") rollup.failed++;
        else if (
          (status === "ready" ||
            (status === "waiting" && child.thread.runtime?.status === "idle")) &&
          ((child.thread.worktreePath &&
            child.thread.latestRun?.status === "completed" &&
            options.unlandedRuns?.get(child.key) === child.thread.latestRun.runId) ||
            visibleThreadPullRequests(child.thread.pullRequests).some(
              (link) => link.snapshot?.state === "open",
            ))
        )
          rollup.idleUnmerged++;
        if (expanded || child.key === options.revealKey) {
          rows.push({ ...child, depth: 1, parentKey: root.key, expanded: false, childCount: 0 });
        }
      }
    }
    start = end;
  }
  return { rows, unlisted };
}
