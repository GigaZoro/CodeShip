import type { ProjectThreadState } from "@t3tools/client-runtime/state/thread-status";

export type ProjectsOverviewFilter = Exclude<ProjectThreadState, "quiet"> | "all";

export interface ProjectThreadCounts {
  readonly attention: number;
  readonly working: number;
  readonly done: number;
  readonly open: number;
}

export const EMPTY_PROJECT_THREAD_COUNTS: ProjectThreadCounts = {
  attention: 0,
  working: 0,
  done: 0,
  open: 0,
};

export function countProjectThreads<T>(
  threads: readonly T[],
  stateOf: (thread: T) => ProjectThreadState,
): ProjectThreadCounts {
  const counts = { attention: 0, working: 0, done: 0, quiet: 0 };
  for (const thread of threads) counts[stateOf(thread)] += 1;
  return {
    attention: counts.attention,
    working: counts.working,
    done: counts.done,
    open: threads.length,
  };
}

export function addProjectThreadCounts(
  left: ProjectThreadCounts,
  right: ProjectThreadCounts,
): ProjectThreadCounts {
  return {
    attention: left.attention + right.attention,
    working: left.working + right.working,
    done: left.done + right.done,
    open: left.open + right.open,
  };
}

export interface ProjectsSearch {
  readonly show?: Exclude<ProjectsOverviewFilter, "all">;
  readonly q?: string;
  /** The settings key of the project whose settings sheet is open. */
  readonly project?: string;
  /** The machine the project's sheet edits; absent edits every machine with the project. */
  readonly machine?: string;
  /** The checkout (physical project key) the sheet edits; absent edits every checkout. */
  readonly checkout?: string;
  /** Whether the Defaults sheet is open; the project's sheet wins when both are asked for. */
  readonly defaults?: true;
}

const MAX_QUERY_LENGTH = 200;
// A separate-mode key holds the environment id and the checkout's full path.
const MAX_SCOPE_KEY_LENGTH = 4096;

const nonBlank = (value: unknown, maxLength: number) =>
  typeof value === "string" && value.trim().length > 0 ? value.slice(0, maxLength) : undefined;

/** The page's filter, search and open sheet live in its address, so going back returns to the same view. */
export function validateProjectsSearch(raw: Record<string, unknown>): ProjectsSearch {
  const project = nonBlank(raw.project, MAX_SCOPE_KEY_LENGTH);
  const query = nonBlank(raw.q, MAX_QUERY_LENGTH);
  const machine = nonBlank(raw.machine, MAX_SCOPE_KEY_LENGTH);
  const checkout = nonBlank(raw.checkout, MAX_SCOPE_KEY_LENGTH);
  return {
    ...(raw.show === "attention" || raw.show === "working" || raw.show === "done"
      ? { show: raw.show }
      : {}),
    ...(query !== undefined ? { q: query } : {}),
    ...(project !== undefined
      ? {
          project,
          ...(machine !== undefined ? { machine } : {}),
          ...(checkout !== undefined ? { checkout } : {}),
        }
      : raw.defaults === true
        ? { defaults: true }
        : {}),
  };
}

export function matchesProjectsOverviewFilter(
  state: ProjectThreadState,
  filter: ProjectsOverviewFilter,
): boolean {
  return filter === "all" || state === filter;
}

/** Folds case and accents so "codeship" finds "T3.CodeShip". */
export function matchesProjectSearch(name: string, query: string): boolean {
  const fold = (value: string) =>
    value.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();
  const needle = fold(query.trim());
  return needle.length === 0 || fold(name).includes(needle);
}
