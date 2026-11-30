import { chatParentRef } from "@t3tools/client-runtime/chat-origin";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { readThreadShell } from "../state/entities";

/** The chat this one came from, once its shell is loaded here; null otherwise. */
export function readLoadedChatParentRef(
  thread: Parameters<typeof chatParentRef>[0],
): ScopedThreadRef | null {
  const ref = chatParentRef(thread);
  return ref !== null && readThreadShell(ref) !== null ? ref : null;
}
