import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { resolveThreadStatus } from "./state/threadStatus.ts";
import { chatParentRef } from "./chatOrigin.ts";
import { scopedThreadKey, scopeThreadRef } from "./environment/scoped.ts";
import {
  type ChatNestingAccessors,
  type ChatParentOpenState,
  type NestedChatRow,
  nestChatRows,
} from "./chatNesting.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

export const SIDEBAR_CHAT_NESTING: ChatNestingAccessors<EnvironmentThreadShell> = {
  keyOf: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  parentKeyOf: (thread) => {
    const parent = chatParentRef(thread);
    return parent === null ? null : scopedThreadKey(parent);
  },
};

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
