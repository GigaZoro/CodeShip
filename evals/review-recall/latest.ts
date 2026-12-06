// The weekly task's record of each route's last qualifying result.
import type { BaselineRoute, RouteSummary, Summary } from "./grade.ts";

export interface LatestRoute extends BaselineRoute {
  readonly route: Extract<RouteSummary, { status: "run" }>;
  readonly recordedAt: string;
  readonly repoHead: string | null;
  /** The fewest valid samples any scored case of the route was graded over. */
  readonly samples: number;
  /** What the run asked for; more than `samples` when some replies failed. */
  readonly samplesRequested: number;
}

/** One entry per route, each from the newest run in which that route qualified. */
export interface Latest {
  readonly version: 1;
  readonly routes: Readonly<Record<string, LatestRoute>>;
}

export type PublishedSummary = Summary & {
  readonly generatedAt: string;
  readonly repoHead: string | null;
};

/**
 * A few replies can time out or come back unreadable; more than this many cases that nothing scored
 * or that fewer valid samples than requested scored, and the route is not scored.
 */
export const MAX_UNSCORED = 5;

/**
 * Folds a run into the record. A route replaces its entry only when the run scored it over every
 * case with at most a few left out; any other route keeps its earlier entry, so a run of one
 * provider does not erase the baselines of the rest.
 */
export function mergeLatest(
  previous: Latest | undefined,
  summary: PublishedSummary,
  options: { readonly maxUnscored?: number; readonly expectedCases?: number } = {},
): Latest {
  const { maxUnscored = MAX_UNSCORED, expectedCases } = options;
  const total = summary.cases.seeded + summary.cases.escaped + summary.cases.control;
  const wholeSet = expectedCases === undefined || total === expectedCases;
  const routes: Record<string, LatestRoute> = { ...previous?.routes };
  for (const route of summary.routes) {
    if (route.status !== "run" || !wholeSet) continue;
    if (route.unscored.length + route.undersampled.length > maxUnscored) continue;
    routes[route.id] = {
      route,
      caseInputs: summary.caseInputs,
      recordedAt: summary.generatedAt,
      repoHead: summary.repoHead,
      samples: Math.min(
        summary.samples,
        ...Object.values(route.cases).map(({ samples }) => samples),
      ),
      samplesRequested: summary.samples,
    };
  }
  return { version: 1, routes };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads a record this publisher wrote. Anything else, such as an older format or a per-run summary,
 * is refused: folding a run into it would silently start a record over or corrupt one.
 */
export function readLatest(text: string, path: string): Latest {
  const refusal = `${path} is not a review-recall record. Expected {"version":1,"routes":{"<route id>":{...}}}, as the publisher writes it; move the file aside to start a new record.`;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(refusal);
  }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.routes)) throw new Error(refusal);
  return value as unknown as Latest;
}
