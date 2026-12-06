import { threadNeedsYouReason } from "@t3tools/client-runtime/state/thread-inbox";
import { Atom } from "effect/reactivity";
import * as Option from "effect/Option";

import { environmentThreadShells } from "../../state/threads";
import { countNeedsYouReasons, type NeedsYouBreakdown } from "./sidebarNavRailCounts";

/**
 * Atoms notify by reference, so each summary hands back its previous value while the new one
 * says the same thing; the rail then re-renders only when a count or label changes.
 */
function derivedSummary<T>(label: string, compute: (get: Atom.AtomContext) => T) {
  return Atom.make((get) => {
    const next = compute(get);
    const previous = Option.getOrNull(get.self<T>());
    return previous !== null && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
  }).pipe(Atom.withLabel(`web:sidebar-rail:${label}`));
}

export const needsYouBreakdownAtom = derivedSummary<NeedsYouBreakdown>("needs-you", (get) => {
  const now = new Date().toISOString();
  return countNeedsYouReasons(
    get(environmentThreadShells.needsYouThreadsAtom).threads.flatMap(
      (thread) => threadNeedsYouReason(thread, { now }) ?? [],
    ),
  );
});
