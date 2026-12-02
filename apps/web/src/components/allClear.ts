import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadStatus,
  type ThreadStatusInput,
} from "@t3tools/client-runtime/state/thread-status";

export type AllClearThreadInput = ThreadStatusInput &
  Pick<EnvironmentThreadShell, "archivedAt" | "deletedAt">;

export function isAllAgentsClear(threads: readonly AllClearThreadInput[]): boolean {
  let hasActiveThread = false;
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    hasActiveThread = true;
    if (resolveThreadStatus(thread) !== "ready") return false;
  }
  return hasActiveThread;
}
