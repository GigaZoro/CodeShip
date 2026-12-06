import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentThreadShells } from "../../state/threads";
import { countMachineThreads, type MachineThreadCounts } from "./machineTable";

/**
 * One machine's counts, cached per environment so a thread update on one machine recounts that
 * machine only. Null is unknown (no snapshot yet), not zero; a snapshot of no threads is a real
 * zero. It hands back its previous value while the counts are unchanged.
 */
const environmentThreadCountsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): MachineThreadCounts | null => {
    const threads = get(environmentThreadShells.environmentPresentedThreadsAtom(environmentId));
    const next = threads === null ? null : countMachineThreads(threads);
    const previous = get.self<MachineThreadCounts | null>();
    return Option.isSome(previous) && sameCounts(previous.value, next) ? previous.value : next;
  }),
);

function sameCounts(a: MachineThreadCounts | null, b: MachineThreadCounts | null): boolean {
  return (
    a === b || (a !== null && b !== null && a.working === b.working && a.needsYou === b.needsYou)
  );
}

/**
 * Every listed machine's counts in one atom, keyed by content because callers derive the list each
 * render. It hands back its previous map while the counts are unchanged, so a thread update that
 * moves no count does not re-render the rows.
 */
export const machineThreadCountsAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const next = new Map<EnvironmentId, MachineThreadCounts | null>(
      (environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])).map(
        (environmentId) => [environmentId, get(environmentThreadCountsAtom(environmentId))],
      ),
    );
    const previous = get.self<typeof next>();
    return Option.isSome(previous) && sameMaps(previous.value, next) ? previous.value : next;
  }),
);

function sameMaps(
  a: ReadonlyMap<EnvironmentId, MachineThreadCounts | null>,
  b: ReadonlyMap<EnvironmentId, MachineThreadCounts | null>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [environmentId, counts] of a) {
    if (!b.has(environmentId) || !sameCounts(counts, b.get(environmentId) ?? null)) return false;
  }
  return true;
}
