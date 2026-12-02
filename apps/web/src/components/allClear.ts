import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadStatus,
  type ThreadStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentShell, expectsPrimaryEnvironment } from "../state/shell";
import { environmentThreadShells } from "../state/threads";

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

export const allAgentsClearAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady || catalog.entries.size === 0) return false;
  if (
    expectsPrimaryEnvironment() &&
    !Array.from(catalog.entries.values()).some(
      (entry) => entry.target._tag === "PrimaryConnectionTarget",
    )
  ) {
    return false;
  }

  let hasEnabledEnvironment = false;
  for (const [environmentId, entry] of catalog.entries) {
    if (!entry.enabled) continue;
    hasEnabledEnvironment = true;
    if (entry.unsupportedReason !== undefined) return false;
    const connection = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    if (connection.phase !== "connected") return false;
    const shell = get(environmentShell.stateValueAtom(environmentId));
    if (shell.status !== "live" || Option.isNone(shell.snapshot)) return false;
  }
  if (!hasEnabledEnvironment) return false;

  return isAllAgentsClear(get(environmentThreadShells.threadShellsAtom));
}).pipe(Atom.withLabel("web-all-agents-clear"));
