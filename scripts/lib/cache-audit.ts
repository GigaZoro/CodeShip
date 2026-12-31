// What the daily uncached comparison (`vp run cache:audit`) found, and whether check:changed may replay cached passes.
// Node built-ins only: the scheduler's run condition (scripts/cache-audit.ts) reads this without an install.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const HOUR = 60 * 60 * 1000;
/** A cached pass counts only this long after the last clean comparison started. */
export const FRESH_MS = 48 * HOUR;
/** The comparison runs daily, so a longer silence means its schedule or the comparison itself is broken. */
export const SILENT_MS = 36 * HOUR;
/** Below a day, so a comparison that ended late does not push the next one past its slot. */
export const DUE_MS = 20 * HOUR;

export const AUDIT_COMMAND = "vp run cache:audit";

export interface Suspension {
  readonly since: string;
  readonly commit: string;
  /** The recorded group or task whose pass an uncached run contradicted. */
  readonly record: string;
}

export interface AuditRun {
  readonly at: string;
  readonly commit: string;
  readonly outcome: "clean" | "contradiction" | "incomplete";
  readonly compared: number;
  readonly notes: ReadonlyArray<string>;
}

export interface CacheAudit {
  /** When the last clean comparison started, as an ISO time. */
  readonly cleanAt?: string;
  readonly lastRun?: AuditRun;
  /** Checks whose cached passes no run replays, by test file or `<package>#<task>`. */
  readonly suspended: Readonly<Record<string, Suspension>>;
}

const auditFile = (directory: string) => NodePath.join(directory, "cache-audit.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSuspension = (value: unknown): value is Suspension =>
  isRecord(value) &&
  typeof value.since === "string" &&
  typeof value.commit === "string" &&
  typeof value.record === "string";

const isAudit = (value: unknown): value is CacheAudit =>
  isRecord(value) &&
  (value.cleanAt === undefined || typeof value.cleanAt === "string") &&
  isRecord(value.suspended) &&
  Object.values(value.suspended).every(isSuspension);

/** The recorded audit. A file that cannot be read answers its reason, and no pass may be replayed on it. */
export function readCacheAudit(directory: string): CacheAudit & { readonly unreadable?: string } {
  let text: string;
  try {
    text = NodeFS.readFileSync(auditFile(directory), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { suspended: {} };
    return { suspended: {}, unreadable: String(error) };
  }
  try {
    const audit: unknown = JSON.parse(text);
    if (isAudit(audit)) return audit;
  } catch {
    // Falls through to the same answer as JSON of another shape.
  }
  return { suspended: {}, unreadable: `${auditFile(directory)} holds no audit` };
}

export function updateCacheAudit(directory: string, update: (audit: CacheAudit) => CacheAudit) {
  const { unreadable: _, ...audit } = readCacheAudit(directory);
  NodeFS.mkdirSync(directory, { recursive: true });
  // Written then renamed, so a check that starts now never reads half of it.
  const temp = `${auditFile(directory)}.${process.pid}`;
  NodeFS.writeFileSync(temp, `${JSON.stringify(update(audit), undefined, 2)}\n`);
  NodeFS.renameSync(temp, auditFile(directory));
}

const hours = (ms: number) => `${Math.floor(ms / HOUR)}h`;

/** Milliseconds since the last clean comparison; undefined without one, or when its time is unusable or ahead of `now`. */
export function cleanAge(audit: CacheAudit, now: number) {
  const age = now - Date.parse(audit.cleanAt ?? "");
  return age >= 0 ? age : undefined;
}

/** Whether a run may replay cached passes at all, and the lines it prints when it may not or soon may not. */
export function cacheTrust(audit: CacheAudit & { readonly unreadable?: string }, now: number) {
  const age = cleanAge(audit, now);
  const trusted = audit.unreadable === undefined && age !== undefined && age <= FRESH_MS;
  const lines: Array<string> = [];
  const last = audit.lastRun;
  const ended =
    last === undefined || last.outcome === "clean"
      ? ""
      : ` The last one, at ${last.commit.slice(0, 12)}, ended ${last.outcome}: ${last.notes[0] ?? "no reason recorded"}`;
  if (!trusted) {
    const why =
      audit.unreadable !== undefined
        ? `the cache audit cannot be read (${audit.unreadable})`
        : age === undefined
          ? "this clone has no clean uncached comparison"
          : `the last clean uncached comparison is ${hours(age)} old (limit ${hours(FRESH_MS)})`;
    lines.push(
      `check:changed: running every check uncached: ${why}. Run \`${AUDIT_COMMAND}\`.${ended}`,
    );
  }
  if (age !== undefined && age > SILENT_MS) {
    lines.push(
      `ALERT: no uncached comparison of the check cache has succeeded for ${hours(age)} (limit ${hours(SILENT_MS)}). ` +
        `Its scheduled task on this machine is off or failing.${ended}`,
    );
  }
  const suspended = Object.keys(audit.suspended).sort();
  if (suspended.length > 0) {
    lines.push(
      `ALERT: an uncached run contradicted the cached pass of ${suspended.join(", ")}, so no run replays it.`,
    );
  }
  return { trusted, lines };
}

/** A cached pass that this commit's inputs would replay now. */
export type CachedClaim =
  | { readonly kind: "tests"; readonly files: ReadonlyArray<string> }
  | { readonly kind: "task"; readonly check: string };

export const claimName = (claim: CachedClaim) =>
  claim.kind === "tests" ? claim.files.join(", ") : claim.check;

/** What an uncached run made of the checks. A check in neither list has no outcome. */
export interface UncachedOutcomes {
  readonly passed: ReadonlySet<string>;
  readonly failed: ReadonlySet<string>;
}

const checksOf = (claim: CachedClaim) => (claim.kind === "tests" ? claim.files : [claim.check]);

/** The claims the uncached run did not bear out in full, which have to run again as recorded. */
export const unconfirmedClaims = (claims: ReadonlyArray<CachedClaim>, outcomes: UncachedOutcomes) =>
  claims.filter((claim) => !checksOf(claim).every((check) => outcomes.passed.has(check)));

export interface Contradiction {
  readonly claim: CachedClaim;
  readonly checks: ReadonlyArray<string>;
}

/**
 * Judges each unconfirmed claim by its own rerun. Only a second failure of exactly what was recorded contradicts
 * the pass: other files in the group, or a flaky test, can fail the first run.
 */
export function judgeClaims(claims: ReadonlyArray<CachedClaim>, rerun: UncachedOutcomes) {
  const contradictions: Array<Contradiction> = [];
  const flaky: Array<CachedClaim> = [];
  const unsettled: Array<CachedClaim> = [];
  for (const claim of claims) {
    const checks = checksOf(claim);
    const failed = checks.filter((check) => rerun.failed.has(check));
    if (failed.length > 0) contradictions.push({ claim, checks: failed });
    else if (checks.every((check) => rerun.passed.has(check))) flaky.push(claim);
    else unsettled.push(claim);
  }
  return { contradictions, flaky, unsettled };
}

/** The audit after a comparison: only a clean one renews trust, and a tracker that missed an edit ends it at once. */
export function recordComparison(
  audit: CacheAudit,
  run: AuditRun,
  found: {
    readonly contradictions: ReadonlyArray<Contradiction>;
    readonly trackerBroken: boolean;
  },
): CacheAudit {
  const { cleanAt, ...rest } = audit;
  const suspended = { ...audit.suspended };
  for (const { claim, checks } of found.contradictions) {
    for (const check of checks) {
      suspended[check] ??= { since: run.at, commit: run.commit, record: claimName(claim) };
    }
  }
  const renewed = found.trackerBroken ? undefined : run.outcome === "clean" ? run.at : cleanAt;
  return {
    ...rest,
    ...(renewed === undefined ? {} : { cleanAt: renewed }),
    lastRun: run,
    suspended,
  };
}
