import { t, tn } from "@t3tools/shared/i18n";

import { threadKey } from "./entities.ts";
import type { RunningChildThread } from "./runningChildThreads.ts";

export type ParentDismissalAction = "settle" | "archive";

export type RunningChildrenChoice = "stop" | "keep" | "cancel";

/** The question asked before settling or archiving chats whose children still run. */
export interface RunningChildrenWarning {
  readonly count: number;
  readonly title: string;
  readonly message: string;
  readonly stopLabel: string;
  readonly keepLabel: string;
  readonly cancelLabel: string;
}

const NAMED_CHILDREN_LIMIT = 3;

/** Each running child once, though several of the chats being dismissed share it. */
export function runningChildrenOfParents(
  childrenByParent: Iterable<ReadonlyArray<RunningChildThread>>,
): ReadonlyArray<RunningChildThread> {
  const seen = new Set<string>();
  const children: RunningChildThread[] = [];
  for (const siblings of childrenByParent) {
    for (const child of siblings) {
      const key = threadKey(child);
      if (seen.has(key)) continue;
      seen.add(key);
      children.push(child);
    }
  }
  return children;
}

export function runningChildrenWarning(
  action: ParentDismissalAction,
  children: ReadonlyArray<RunningChildThread>,
): RunningChildrenWarning | null {
  const count = children.length;
  if (count === 0) return null;
  const named = children.slice(0, NAMED_CHILDREN_LIMIT).map((child) => child.title);
  const more = count - named.length;
  const names =
    more > 0 ? [...named, t("and {count} more", { count: more })].join("\n") : named.join("\n");
  return {
    count,
    title:
      action === "settle"
        ? tn(
            count,
            "Settle while {count} child chat is still running?",
            "Settle while {count} child chats are still running?",
          )
        : tn(
            count,
            "Archive while {count} child chat is still running?",
            "Archive while {count} child chats are still running?",
          ),
    message: names,
    stopLabel: action === "settle" ? t("Stop them and settle") : t("Stop them and archive"),
    keepLabel: action === "settle" ? t("Keep running and settle") : t("Keep running and archive"),
    cancelLabel: t("Cancel"),
  };
}

/**
 * Whether settling or archiving goes ahead. With running children it asks first, and stops
 * them before going ahead when the user chose that. `stopChild` reports its own failures.
 */
export async function resolveRunningChildrenBeforeDismissal(input: {
  readonly action: ParentDismissalAction;
  readonly children: ReadonlyArray<RunningChildThread>;
  readonly choose: (warning: RunningChildrenWarning) => Promise<RunningChildrenChoice>;
  readonly stopChild: (child: RunningChildThread) => Promise<unknown>;
}): Promise<boolean> {
  const warning = runningChildrenWarning(input.action, input.children);
  if (warning === null) return true;
  const choice = await input.choose(warning);
  if (choice === "cancel") return false;
  if (choice === "stop") await Promise.all(input.children.map(input.stopChild));
  return true;
}
