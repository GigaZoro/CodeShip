import { scopeThreadRef } from "./environment/scoped.ts";
import type { ScheduledTaskId, ScopedThreadRef } from "@t3tools/contracts";
import { t } from "@t3tools/shared/i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";

export type ChatOrigin =
  | { readonly kind: "parent"; readonly parentRef: ScopedThreadRef }
  | { readonly kind: "scheduled"; readonly scheduledTaskId: ScheduledTaskId };

type ChatParentSource = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "delegatedFrom" | "launchedFrom" | "forkedFrom"
>;

type ChatOriginSource = ChatParentSource & Pick<EnvironmentThreadShell, "scheduledTaskId">;

/**
 * The chat this one came from: the linked environment's delegator, the launcher, or the thread
 * a run was forked from. Subagents keep their breadcrumb and are not covered here.
 */
export function chatParentRef(thread: ChatParentSource): ScopedThreadRef | null {
  const parent =
    thread.delegatedFrom ??
    (thread.launchedFrom
      ? { environmentId: thread.environmentId, threadId: thread.launchedFrom.threadId }
      : thread.forkedFrom?.type === "run"
        ? { environmentId: thread.environmentId, threadId: thread.forkedFrom.threadId }
        : null);
  if (parent === null) return null;
  const isSelf = parent.environmentId === thread.environmentId && parent.threadId === thread.id;
  return isSelf ? null : scopeThreadRef(parent.environmentId, parent.threadId);
}

/** A parent wins over a schedule. */
export function deriveChatOrigin(thread: ChatOriginSource): ChatOrigin | null {
  const parentRef = chatParentRef(thread);
  if (parentRef !== null) return { kind: "parent", parentRef };
  if (thread.scheduledTaskId !== null) {
    return { kind: "scheduled", scheduledTaskId: thread.scheduledTaskId };
  }
  return null;
}

export interface ChatOriginView {
  readonly kind: ChatOrigin["kind"] | null;
  /** The parent to open; null until this client has loaded its shell. */
  readonly parentRef: ScopedThreadRef | null;
  /** "from <parent>" or "scheduled: <task>"; null when there is no origin or the parent is unloaded. */
  readonly text: string | null;
}

const NO_ORIGIN: ChatOriginView = { kind: null, parentRef: null, text: null };

/**
 * `names` carry the parent's title and the scheduled task's title as far as this client has
 * them; a task that is not loaded or was deleted reads "Scheduled run".
 */
export function resolveChatOriginView(
  origin: ChatOrigin | null,
  names: { readonly parentTitle: string | null; readonly taskTitle: string | null },
): ChatOriginView {
  if (origin === null) return NO_ORIGIN;
  if (origin.kind === "parent") {
    return names.parentTitle === null
      ? { kind: "parent", parentRef: null, text: null }
      : {
          kind: "parent",
          parentRef: origin.parentRef,
          text: t("from {title}", { title: names.parentTitle }),
        };
  }
  return {
    kind: "scheduled",
    parentRef: null,
    text:
      names.taskTitle === null
        ? t("Scheduled run")
        : t("scheduled: {title}", { title: names.taskTitle }),
  };
}
