import type { ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { t } from "@t3tools/shared/i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";

export type ChatOrigin =
  | { readonly kind: "parent"; readonly parentThreadId: ThreadId }
  | { readonly kind: "scheduled"; readonly scheduledTaskId: ScheduledTaskId | null };

type ChatOriginSource = Pick<
  EnvironmentThreadShell,
  "id" | "launchedFrom" | "forkedFrom" | "scheduledTaskId"
>;

/** The chat this one was launched or forked from, in the same environment. */
export function chatParentThreadId(thread: ChatOriginSource): ThreadId | null {
  const parentId =
    thread.launchedFrom?.threadId ??
    (thread.forkedFrom?.type === "run" ? thread.forkedFrom.threadId : null);
  return parentId === null || parentId === thread.id ? null : parentId;
}

/**
 * Where a chat came from. A parent wins over a schedule; a scheduled run has no task id
 * when its opening message predates task ids.
 */
export function deriveChatOrigin(thread: ChatOriginSource): ChatOrigin | null {
  const parentThreadId = chatParentThreadId(thread);
  if (parentThreadId !== null) return { kind: "parent", parentThreadId };
  if (thread.scheduledTaskId !== null) {
    return { kind: "scheduled", scheduledTaskId: thread.scheduledTaskId };
  }
  return null;
}

/**
 * The line that says where a chat came from, or null when the name it needs has not loaded.
 * `names` carry the parent's title and the scheduled task's title as far as the client has them.
 */
export function chatOriginText(
  origin: ChatOrigin,
  names: { readonly parentTitle: string | null; readonly taskTitle: string | null },
): string | null {
  if (origin.kind === "parent") {
    return names.parentTitle === null ? null : t("from {title}", { title: names.parentTitle });
  }
  return names.taskTitle === null
    ? t("Scheduled run")
    : t("scheduled: {title}", { title: names.taskTitle });
}
