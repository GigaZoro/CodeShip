import { chatParentRef } from "@t3tools/client-runtime/chat-origin";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { readThreadShell } from "../state/entities";

type ChatParentThread = Parameters<typeof chatParentRef>[0];

/** The chat this one came from, once its shell is loaded here; null otherwise. */
export function readLoadedChatParentRef(
  thread: ChatParentThread & Partial<Pick<EnvironmentThreadShell, "scheduledTaskId">>,
): ScopedThreadRef | null {
  const ref = chatParentRef(thread);
  return ref !== null && readThreadShell(ref) !== null ? ref : null;
}
