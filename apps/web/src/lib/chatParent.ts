import { chatParentThreadId } from "@t3tools/client-runtime/chat-origin";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { readThreadShell } from "../state/entities";

/** The chat this one came from, once its shell is loaded here; null otherwise. */
export function readLoadedChatParentRef(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "launchedFrom" | "forkedFrom">,
): ScopedThreadRef | null {
  const parentId = chatParentThreadId({ ...thread, scheduledTaskId: null });
  if (parentId === null) return null;
  const ref = scopeThreadRef(thread.environmentId, parentId);
  return readThreadShell(ref) === null ? null : ref;
}
