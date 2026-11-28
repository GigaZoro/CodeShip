import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  ThreadId,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";

export type ThreadTreeThread = Pick<
  EnvironmentThreadShell,
  | "archivedAt"
  | "createdAt"
  | "creationSource"
  | "delegatedFrom"
  | "environmentId"
  | "id"
  | "lineage"
>;

// The thread whose row a thread without its own row shows under; null for a listed thread.
function threadTreeRawParentKey(
  thread: ThreadTreeThread,
  delegatedUnderParent: ReadonlySet<string>,
): string | null {
  if (!isListedThreadLineage(thread.lineage)) {
    const parentId = thread.lineage.parentThreadId;
    return parentId === null
      ? null
      : scopedThreadKey(scopeThreadRef(thread.environmentId, parentId));
  }
  const delegatedFrom = thread.delegatedFrom;
  return delegatedFrom != null &&
    delegatedUnderParent.has(
      threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
    )
    ? scopedThreadKey(scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId))
    : null;
}

// Provider-native subagents stay in their parent chat's task list, as Claude desktop keeps them
// out of its session list; open side chats, CodeShip subagents and delegated tasks nest in the tree.
function threadTreeParentKey(
  thread: ThreadTreeThread,
  delegatedUnderParent: ReadonlySet<string>,
): string | null {
  return thread.archivedAt !== null || isProviderNativeSubagentThread(thread)
    ? null
    : threadTreeRawParentKey(thread, delegatedUnderParent);
}

export interface ThreadTreeOmittedChild {
  readonly child: ScopedThreadRef;
  readonly delegated: boolean;
  readonly hidesTags: boolean;
}

export function threadTreeChildFamilyPlan(
  parentRoot: ScopedThreadRef,
  hints: readonly ThreadTreeOmittedChild[],
  loaded: ReadonlyMap<string, unknown>,
  filtered: boolean,
  expanded: boolean,
) {
  let missingCount = 0;
  const families = new Map<string, ScopedThreadRef>();
  for (const { child, delegated, hidesTags } of hints) {
    const needsRow = filtered || hidesTags;
    if (!needsRow && !loaded.has(scopedThreadKey(child))) missingCount++;
    if (needsRow || expanded) {
      const family = delegated ? child : parentRoot;
      families.set(scopedThreadKey(family), family);
    }
  }
  return { missingCount, families: [...families.values()] };
}

/** The open child chats nested under each listed row, by the parent's scoped key, newest first. */
export function groupThreadTreeChildren<T extends ThreadTreeThread>(
  threads: readonly T[],
  delegatedUnderParent: ReadonlySet<string>,
  matches?: (thread: T) => boolean,
): ReadonlyMap<string, readonly T[]> {
  const children = new Map<string, T[]>();
  for (const thread of threads) {
    const parentKey = threadTreeParentKey(thread, delegatedUnderParent);
    if (parentKey === null) continue;
    if (matches !== undefined && !matches(thread)) continue;
    const siblings = children.get(parentKey);
    if (siblings) siblings.push(thread);
    else children.set(parentKey, [thread]);
  }
  for (const siblings of children.values()) {
    siblings.sort((left, right) =>
      left.createdAt === right.createdAt
        ? left.id < right.id
          ? 1
          : -1
        : left.createdAt < right.createdAt
          ? 1
          : -1,
    );
  }
  return children;
}

/**
 * The rows from the open thread's listed ancestor down to the open thread, by scoped key.
 * The path ends at the deepest thread the tree shows, so a provider-native subagent or an
 * archived child resolves to the chat that started it. A broken chain (missing parent, cycle)
 * resolves to the thread alone, which then matches no row.
 */
export function resolveThreadTreeRoutePath<T extends ThreadTreeThread>(
  routeKey: string,
  findThread: (key: string) => T | undefined,
  delegatedUnderParent: ReadonlySet<string>,
): readonly string[] {
  const chain: T[] = [];
  const visited = new Set<string>();
  let key: string | null = routeKey;
  while (key !== null) {
    const thread = findThread(key);
    if (thread === undefined || visited.has(key)) return [routeKey];
    visited.add(key);
    chain.push(thread);
    key = threadTreeRawParentKey(thread, delegatedUnderParent);
  }
  const path: string[] = [];
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const thread = chain[index]!;
    if (path.length > 0 && threadTreeParentKey(thread, delegatedUnderParent) === null) break;
    path.push(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
  }
  return path;
}

export function createOmittedSidebarChildrenAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<{ readonly snapshot: Option.Option<OrchestrationV2ShellSnapshot> }>;
  readonly hiddenThreadTagsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<string> | ReadonlySet<string> | null>;
}): Atom.Atom<ReadonlyMap<string, readonly ThreadTreeOmittedChild[]>> {
  const omittedByEnvironment = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const { snapshot } = get(input.stateValueAtom(environmentId));
      return Option.getOrNull(snapshot)?.omittedSidebarChildren;
    }),
  );

  return Atom.make((get) => {
    const children = new Map<string, ThreadTreeOmittedChild[]>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const omitted = get(omittedByEnvironment(environmentId));
      if (omitted === undefined) continue;
      const hiddenTags = get(input.hiddenThreadTagsAtom(environmentId));
      const hidesTags =
        hiddenTags !== null && ("size" in hiddenTags ? hiddenTags.size > 0 : hiddenTags.length > 0);
      for (const [id, parent] of Object.entries(omitted)) {
        const delegated = typeof parent !== "string";
        const key = scopedThreadKey(
          delegated ? parent.delegatedFrom : scopeThreadRef(environmentId, parent),
        );
        const hint: ThreadTreeOmittedChild = {
          child: scopeThreadRef(environmentId, ThreadId.make(id)),
          delegated,
          hidesTags,
        };
        const siblings = children.get(key);
        if (siblings) siblings.push(hint);
        else children.set(key, [hint]);
      }
    }
    return children;
  });
}
