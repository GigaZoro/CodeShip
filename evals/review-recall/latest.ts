// The weekly task's record of each route's last qualifying result.
import type { BaselineRoute, RouteSummary, Summary } from "./grade.ts";

export interface LatestRoute extends BaselineRoute {
  readonly route: Extract<RouteSummary, { status: "run" }>;
  readonly recordedAt: string;
  readonly repoHead: string | null;
  readonly samples: number;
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

/** A few replies can time out or come back unreadable; more than this and the route is not scored. */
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
    if (route.status !== "run" || !wholeSet || route.unscored.length > maxUnscored) continue;
    routes[route.id] = {
      route,
      caseInputs: summary.caseInputs,
      recordedAt: summary.generatedAt,
      repoHead: summary.repoHead,
      samples: summary.samples,
    };
  }
  return { version: 1, routes };
}
