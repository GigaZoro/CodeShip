import { compareModelVersions, type AutoModelVersion } from "@t3tools/shared/serverSettings";

/** Where a model stands among the versions of its family that one request can compare. */
export interface VersionStanding {
  /** Request-local ordinal of its family, or null when its version is unknown. */
  readonly family: number | null;
  /** How many newer versions of the family there are. */
  readonly versionsBehind: number;
}

export function versionStandings(
  models: ReadonlyArray<AutoModelVersion | null>,
): ReadonlyArray<VersionStanding> {
  const known = models.filter((model) => model !== null);
  const families = [...Map.groupBy(known, ({ family }) => family)].map(([family, members]) => ({
    family,
    versions: [...new Set(members.map(({ version }) => version))].sort((a, b) =>
      compareModelVersions(b, a),
    ),
  }));
  return models.map((model) => {
    if (model === null) return { family: null, versionsBehind: 0 };
    const family = families.findIndex((entry) => entry.family === model.family);
    return { family, versionsBehind: families[family]!.versions.indexOf(model.version) };
  });
}

/**
 * Whether `newer` runs instead of `older`, two versions of one model. Allowance left on an older
 * version is no reason to use it. Only a lower risk is.
 */
export const supersedes = <T extends VersionStanding>(
  newer: T,
  older: T,
  risk: (row: T) => number,
) =>
  newer.family !== null &&
  newer.family === older.family &&
  newer.versionsBehind < older.versionsBehind &&
  risk(newer) <= risk(older);

/**
 * `rows` in their order, except that a newer version moves up to the first one it replaces, the
 * newest in front. No other model then gains from the exchange, and none loses its place to it.
 */
export function newestInPlace<T extends VersionStanding>(
  rows: ReadonlyArray<T>,
  risk: (row: T) => number = () => 0,
): T[] {
  return rows
    .map((row, index) => ({
      row,
      place: rows.findIndex((other, i) => i === index || supersedes(row, other, risk)),
    }))
    .sort((a, b) => a.place - b.place || a.row.versionsBehind - b.row.versionsBehind)
    .map(({ row }) => row);
}
