import type { NeedsYouReason } from "@t3tools/client-runtime/state/thread-inbox";
import type { ManualStepsView } from "@t3tools/client-runtime/state/manualSteps";

export type NeedsYouBreakdown = Readonly<Record<NeedsYouReason, number>>;

export function countNeedsYouReasons(reasons: ReadonlyArray<NeedsYouReason>): NeedsYouBreakdown {
  const counts = { approval: 0, input: 0, request: 0, failed: 0, limited: 0, stalled: 0 };
  for (const reason of reasons) counts[reason] += 1;
  return counts;
}

export type ManualStepsBadge =
  | { readonly kind: "none" }
  | { readonly kind: "count"; readonly count: number; readonly moneyDecisions: number };

export function manualStepsBadge(view: ManualStepsView | null): ManualStepsBadge {
  if (view?.status !== "listed" || view.count === 0) return { kind: "none" };
  // A class counts once in `count`, so a money class is one money decision.
  const moneyDecisions = view.groups.reduce(
    (total, group) => total + group.steps.filter((step) => step.kind === "needs-you").length,
    view.classes.filter((entry) => entry.kind === "needs-you").length,
  );
  return { kind: "count", count: view.count, moneyDecisions };
}

export interface RailNeedsYou {
  readonly count: number;
  readonly breakdown: NeedsYouBreakdown;
  readonly moneyDecisions: number;
}

/** What the user must decide: threads waiting on them plus money decisions in manual steps. */
export function railNeedsYou(
  breakdown: NeedsYouBreakdown,
  manualSteps: ManualStepsBadge,
): RailNeedsYou {
  const moneyDecisions = manualSteps.kind === "count" ? manualSteps.moneyDecisions : 0;
  const threads = Object.values(breakdown).reduce((total, n) => total + n, 0);
  return { count: threads + moneyDecisions, breakdown, moneyDecisions };
}
