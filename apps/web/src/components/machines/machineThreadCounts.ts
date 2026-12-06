import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentThreadShells } from "../../state/threads";
import { countMachineThreads, type MachineThreadCounts } from "./machineTable";

/**
 * Every listed machine's counts in one atom, keyed by content because callers derive the list each
 * render. It hands back its previous map while the counts are unchanged, so a thread update that
 * moves no count does not re-render the rows.
 */
export const machineThreadCountsAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const next = new Map<EnvironmentId, MachineThreadCounts | null>(
      (environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])).map(
        (environmentId) => {
          const threads = get(
            environmentThreadShells.environmentPresentedThreadsAtom(environmentId),
          );
          return [
            environmentId,
            // No snapshot is unknown, not zero; a snapshot of no threads is a real zero.
            threads === null ? null : countMachineThreads(threads),
          ] as const;
        },
      ),
    );
    const previous = Option.getOrNull(get.self<typeof next>());
    return previous !== null && JSON.stringify([...previous]) === JSON.stringify([...next])
      ? previous
      : next;
  }),
);
