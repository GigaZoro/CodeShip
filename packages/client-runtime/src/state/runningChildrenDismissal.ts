import { threadDisplayTitle } from "./sideChatTitle.ts";
import { t, tn } from "@t3tools/shared/i18n";

import { threadKey } from "./entities.ts";
import type { RunningChildThread } from "./runningChildThreads.ts";

export type { RunningChildThread };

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
  const named = children.slice(0, NAMED_CHILDREN_LIMIT).map((child) => threadDisplayTitle(child));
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
    // Plain keys, not plural forms: a language's "one" form can cover 21, 31 and so on.
    stopLabel:
      action === "settle"
        ? count === 1
          ? t("Stop it and settle")
          : t("Stop them and settle")
        : count === 1
          ? t("Stop it and archive")
          : t("Stop them and archive"),
    keepLabel: action === "settle" ? t("Keep running and settle") : t("Keep running and archive"),
    cancelLabel: t("Cancel"),
  };
}

/** Going ahead with settling or archiving, and the running children to stop first. */
export interface RunningChildrenDecision {
  readonly stop: ReadonlyArray<RunningChildThread>;
}

const NOTHING_TO_STOP: RunningChildrenDecision = { stop: [] };

/**
 * Asks about running children before settling or archiving; null when the user cancels.
 * Nothing to ask answers at once, so actions without running children stay synchronous. The
 * caller stops the chosen children only after its other checks pass, so cancelling a later
 * question leaves them running.
 */
export function decideRunningChildren(input: {
  readonly action: ParentDismissalAction;
  readonly children: ReadonlyArray<RunningChildThread>;
  readonly choose: (warning: RunningChildrenWarning) => Promise<RunningChildrenChoice>;
}): RunningChildrenDecision | Promise<RunningChildrenDecision | null> {
  const warning = runningChildrenWarning(input.action, input.children);
  if (warning === null) return NOTHING_TO_STOP;
  return input
    .choose(warning)
    .then((choice) =>
      choice === "cancel" ? null : choice === "stop" ? { stop: input.children } : NOTHING_TO_STOP,
    );
}

/** Whether every child stopped; the parent stays put otherwise. `stopChild` reports failures. */
export async function stopRunningChildren(
  children: ReadonlyArray<RunningChildThread>,
  stopChild: (child: RunningChildThread) => Promise<boolean>,
): Promise<boolean> {
  const stopped = await Promise.all(children.map(stopChild));
  return stopped.every(Boolean);
}

/**
 * The order settling or archiving follows: the running-children question, then the caller's other
 * `checks` (such as unmerged work), then stopping the chosen children. A cancelled question or a
 * declined check stops nothing; a failed stop returns false, so the parent stays put. Synchronous
 * when there is nothing to ask or stop and `checks` answers at once.
 */
export function confirmThenStop(input: {
  readonly decision: RunningChildrenDecision | Promise<RunningChildrenDecision | null>;
  readonly checks?: () => boolean | Promise<boolean>;
  readonly stop: (children: ReadonlyArray<RunningChildThread>) => Promise<boolean>;
}): boolean | Promise<boolean> {
  const checks = input.checks ?? (() => true);
  if (!(input.decision instanceof Promise) && input.decision.stop.length === 0) return checks();
  return Promise.resolve(input.decision).then(async (decision) => {
    if (decision === null || !(await checks())) return false;
    return decision.stop.length === 0 || input.stop(decision.stop);
  });
}
