import { machineKey, type ManualStepsView } from "@t3tools/client-runtime/state/manualSteps";
import { isThreadWorking, threadAwaitsUser } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

export interface MachineThreadCounts {
  readonly working: number;
  readonly needsYou: number;
}

type CountedThread = Pick<EnvironmentThreadShell, "archivedAt"> &
  Parameters<typeof isThreadWorking>[0] &
  Parameters<typeof threadAwaitsUser>[0];

/** A thread waiting on the user is counted there only, so the two columns never add a thread twice. */
export function countMachineThreads(threads: readonly CountedThread[]): MachineThreadCounts {
  let working = 0;
  let needsYou = 0;
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    if (threadAwaitsUser(thread)) needsYou += 1;
    else if (isThreadWorking(thread)) working += 1;
  }
  return { working, needsYou };
}

/**
 * Manual steps are filed under the machine's name, not its environment id, so the count follows
 * the name under the manual-steps view's own spelling-insensitive key (`machineKey`); two machines
 * that share a name share a count.
 */
export function manualStepCountsByMachine(view: ManualStepsView | null): Map<string, number> {
  const counts = new Map<string, number>();
  if (view?.status !== "listed") return counts;
  const add = (machine: string, amount: number) =>
    counts.set(machineKey(machine), (counts.get(machineKey(machine)) ?? 0) + amount);
  for (const failure of view.readFailures) add(failure.machine, 1);
  for (const group of view.groups) add(group.machine, group.steps.length + group.detected.length);
  for (const step of view.classes.flatMap((entry) => entry.steps)) add(step.machine, 1);
  return counts;
}

export type MachineSortKey =
  | "machine"
  | "state"
  | "working"
  | "needsYou"
  | "manual"
  | "cpu"
  | "memory"
  | "diskFree"
  | "tightest";

export interface MachineSort {
  readonly key: MachineSortKey;
  readonly direction: "asc" | "desc";
}

/** Counts and loads open with the most, names and room left with the first, least room first. */
const DESCENDING_FIRST: ReadonlySet<MachineSortKey> = new Set([
  "working",
  "needsYou",
  "manual",
  "cpu",
  "memory",
]);

export function firstSortDirection(key: MachineSortKey): MachineSort["direction"] {
  return DESCENDING_FIRST.has(key) ? "desc" : "asc";
}

export type SortableMachineRow = { readonly label: string } & {
  readonly [Key in Exclude<MachineSortKey, "machine">]: number | null;
};

/** A machine with no reading stays last whichever way the column runs. */
export function sortMachineRows<T extends SortableMachineRow>(
  rows: readonly T[],
  sort: MachineSort,
): T[] {
  const sign = sort.direction === "asc" ? 1 : -1;
  return rows.toSorted((left, right) => {
    if (sort.key === "machine") return sign * left.label.localeCompare(right.label);
    const a = left[sort.key];
    const b = right[sort.key];
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    return sign * (a - b) || left.label.localeCompare(right.label);
  });
}
