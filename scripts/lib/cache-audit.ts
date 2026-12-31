// What the daily uncached comparison (`vp run cache:audit`) found, and whether check:changed may replay cached passes.
// Node built-ins only: the scheduler's run condition (scripts/cache-audit.ts) reads this without an install.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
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

/** What a comparison found wrong, by the time it started and the commit it ran at. */
interface Finding {
  readonly since: string;
  readonly commit: string;
}

export interface Suspension extends Finding {
  /** The recorded group or task whose pass an uncached run contradicted. */
  readonly record: string;
}

const OUTCOMES = ["clean", "contradiction", "incomplete"] as const;

export interface AuditRun {
  readonly at: string;
  readonly commit: string;
  readonly outcome: (typeof OUTCOMES)[number];
  readonly compared: number;
  readonly notes: ReadonlyArray<string>;
}

/** Every time is an ISO string. */
export interface CacheAudit {
  /** Changes whenever recorded passes turn out wrong, so that nothing recorded or begun under an earlier one counts. */
  readonly epoch: string;
  /** When this clone started to expect comparisons, from which the silence of one that never had any counts. */
  readonly since: string;
  /** When the last clean comparison started. */
  readonly cleanAt?: string;
  readonly lastRun?: AuditRun;
  /** Set while the cache is known to miss edits, until a comparison is clean again. */
  readonly distrusted?: Finding;
  /** Checks whose cached passes no run replays, by test file or `<package>#<task>`. */
  readonly suspended: Readonly<Record<string, Suspension>>;
}

/** Nothing in a clone where no check has run yet. A file that cannot be read answers its reason instead. */
export interface RecordedAudit {
  readonly audit?: CacheAudit;
  readonly unreadable?: string;
}

export const auditFile = (directory: string) => NodePath.join(directory, "cache-audit.json");

export const newAudit = (since: string): CacheAudit => ({
  epoch: NodeCrypto.randomUUID(),
  since,
  suspended: {},
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTime = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));

const isFinding = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && isTime(value.since) && typeof value.commit === "string";

const isRun = (value: unknown) =>
  isRecord(value) &&
  isTime(value.at) &&
  typeof value.commit === "string" &&
  OUTCOMES.some((outcome) => outcome === value.outcome) &&
  typeof value.compared === "number" &&
  Array.isArray(value.notes) &&
  value.notes.every((note) => typeof note === "string");

const isAudit = (value: unknown): value is CacheAudit =>
  isRecord(value) &&
  typeof value.epoch === "string" &&
  isTime(value.since) &&
  (value.cleanAt === undefined || isTime(value.cleanAt)) &&
  (value.lastRun === undefined || isRun(value.lastRun)) &&
  (value.distrusted === undefined || isFinding(value.distrusted)) &&
  isRecord(value.suspended) &&
  Object.values(value.suspended).every(
    (suspension) => isFinding(suspension) && typeof suspension.record === "string",
  );

export function readCacheAudit(directory: string): RecordedAudit {
  let text: string;
  try {
    text = NodeFS.readFileSync(auditFile(directory), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    return { unreadable: String(error) };
  }
  try {
    const audit: unknown = JSON.parse(text);
    if (isAudit(audit)) return { audit };
  } catch {
    // Falls through to the same answer as JSON of another shape.
  }
  return { unreadable: `${auditFile(directory)} holds no audit` };
}

/** Replaces the recorded audit. Only `updateCacheAudit` (compare-cached-passes.ts) may, which holds the lock for it. */
export function writeCacheAudit(directory: string, audit: CacheAudit) {
  NodeFS.mkdirSync(directory, { recursive: true });
  // Written then renamed, so a check that starts now never reads half of it.
  const temp = `${auditFile(directory)}.${process.pid}`;
  NodeFS.writeFileSync(temp, `${JSON.stringify(audit, undefined, 2)}\n`);
  NodeFS.renameSync(temp, auditFile(directory));
}

const hours = (ms: number) => `${Math.floor(ms / HOUR)}h`;

/** Milliseconds since `time`; undefined without one, or when it is ahead of `now`. */
function ageOf(time: string | undefined, now: number) {
  const age = now - Date.parse(time ?? "");
  return age >= 0 ? age : undefined;
}

/** Whether the scheduled comparison should run now. */
export function auditDue({ audit }: RecordedAudit, now: number) {
  const age = ageOf(audit?.cleanAt, now);
  return age === undefined || age > DUE_MS || audit?.distrusted !== undefined;
}

/** Whether a run may replay cached passes at all, and the lines it prints when it may not or soon may not. */
export function cacheTrust({ audit, unreadable }: RecordedAudit, now: number) {
  const age = ageOf(audit?.cleanAt, now);
  const lines: Array<string> = [];
  const last = audit?.lastRun;
  const ended =
    last === undefined || last.outcome === "clean"
      ? ""
      : ` The last one, at ${last.commit.slice(0, 12)}, ended ${last.outcome}: ${last.notes[0] ?? "no reason recorded"}`;
  const untrusted =
    unreadable !== undefined
      ? `the cache audit cannot be read (${unreadable})`
      : audit?.distrusted !== undefined
        ? `the comparison at ${audit.distrusted.commit.slice(0, 12)} found that the cache misses edits`
        : age === undefined
          ? "this clone has no clean uncached comparison"
          : age > FRESH_MS
            ? `the last clean uncached comparison is ${hours(age)} old (limit ${hours(FRESH_MS)})`
            : undefined;
  if (untrusted !== undefined) {
    lines.push(
      `check:changed: running every check uncached: ${untrusted}. Run \`${AUDIT_COMMAND}\`.${ended}`,
    );
  }
  if (audit !== undefined) {
    // A clone that never had a clean comparison has been waiting for one since it started to expect them.
    const silence = age ?? ageOf(audit.since, now);
    if (silence === undefined || silence > SILENT_MS) {
      const lasted = silence === undefined ? "an unknown time" : hours(silence);
      lines.push(
        `ALERT: no uncached comparison of the check cache has succeeded for ${lasted} (limit ${hours(SILENT_MS)}). ` +
          `Its scheduled task on this machine is off or failing.${ended}`,
      );
    }
    const suspended = Object.keys(audit.suspended).sort();
    if (suspended.length > 0) {
      lines.push(
        `ALERT: an uncached run contradicted the cached pass of ${suspended.join(", ")}, so no run replays it.`,
      );
    }
  }
  return { trusted: untrusted === undefined, lines };
}

/** A cached pass that this commit's inputs would replay now. */
export type CachedClaim =
  | { readonly kind: "tests"; readonly files: ReadonlyArray<string> }
  | { readonly kind: "task"; readonly check: string };

export const claimName = (claim: CachedClaim) =>
  claim.kind === "tests" ? claim.files.join(", ") : claim.check;

const checksOf = (claim: CachedClaim) => (claim.kind === "tests" ? claim.files : [claim.check]);

/** What one uncached test group or task came to. */
export interface UncachedResult {
  /** The group's files in their order, or the task. */
  readonly checks: ReadonlyArray<string>;
  /** Unsettled unless it ran to its own end: one that never started, or was stopped, says nothing about its checks. */
  readonly outcome: "passed" | "failed" | "unsettled";
  /** The checks its failures name. A group can fail without naming any. */
  readonly failing: ReadonlyArray<string>;
}

export type UncachedRun = ReadonlyArray<UncachedResult>;

export type Verdict =
  | { readonly verdict: "confirmed" | "flaky" | "undecided" }
  | { readonly verdict: "contradicted"; readonly checks: ReadonlyArray<string> };

/**
 * Judges a cached pass by the uncached runs so far: the first ran every check in groups of its own, and each later
 * one ran the claim exactly as recorded. Only two failures of the same check contradict the pass, since a flaky
 * test, or another one in the group, can fail a single run.
 */
export function judgeClaim(claim: CachedClaim, runs: ReadonlyArray<UncachedRun>): Verdict {
  const checks = checksOf(claim);
  const own = new Set(checks);
  const asRecorded = checks.join("\0");
  const failures = new Map<string, number>();
  let passed = false;
  for (const [index, run] of runs.entries()) {
    const exact = run.filter((result) => result.checks.join("\0") === asRecorded);
    const results =
      index === 0 ? run.filter(({ checks }) => checks.some((c) => own.has(c))) : exact;
    const failed = results.filter(({ outcome }) => outcome === "failed");
    const named = failed.flatMap(({ failing }) => failing.filter((check) => own.has(check)));
    // Without a name, only a run of exactly these checks tells whose failure it was.
    const unnamed = exact.some(({ outcome, failing }) => outcome === "failed" && !failing.length);
    for (const key of new Set(unnamed ? [...named, asRecorded] : named)) {
      failures.set(key, (failures.get(key) ?? 0) + 1);
    }
    const passing = new Set(
      results.flatMap(({ outcome, checks }) => (outcome === "passed" ? checks : [])),
    );
    passed ||= checks.every((check) => passing.has(check));
  }
  const twice = [...failures].flatMap(([key, count]) => (count > 1 ? [key] : []));
  if (twice.length > 0) {
    return { verdict: "contradicted", checks: twice.includes(asRecorded) ? checks : twice };
  }
  if (!passed) return { verdict: "undecided" };
  return { verdict: failures.size > 0 ? "flaky" : "confirmed" };
}

/** What no run of these brought to an end, by the groups and tasks of the first, which ran every check. */
export function unsettledChecks([first = [], ...later]: ReadonlyArray<UncachedRun>) {
  const settled = new Set(
    later.flat().flatMap(({ outcome, checks }) => (outcome === "unsettled" ? [] : checks)),
  );
  return first.filter(
    ({ outcome, checks }) =>
      outcome === "unsettled" && !checks.every((check) => settled.has(check)),
  );
}

export interface Contradiction {
  readonly claim: CachedClaim;
  readonly checks: ReadonlyArray<string>;
}

/** What a comparison found, and the epoch it started in. */
export interface Found {
  readonly epoch: string;
  readonly contradictions: ReadonlyArray<Contradiction>;
  readonly trackerBroken: boolean;
}

/**
 * The audit after a comparison. Only a clean one renews trust, unless another comparison found wrong passes
 * meanwhile: this one never looked for those.
 */
export function recordComparison(audit: CacheAudit, run: AuditRun, found: Found): CacheAudit {
  const superseded = run.outcome === "clean" && audit.epoch !== found.epoch;
  const lastRun: AuditRun = superseded
    ? {
        ...run,
        outcome: "incomplete",
        notes: ["another comparison found wrong passes while this one ran", ...run.notes],
      }
    : run;
  const { distrusted, ...rest } = audit;
  const suspended = { ...audit.suspended };
  for (const { claim, checks } of found.contradictions) {
    for (const check of checks) {
      suspended[check] ??= { since: run.at, commit: run.commit, record: claimName(claim) };
    }
  }
  const clean = lastRun.outcome === "clean";
  const missing = found.trackerBroken ? { since: run.at, commit: run.commit } : distrusted;
  const wrong = found.trackerBroken || found.contradictions.length > 0;
  return {
    ...rest,
    ...(wrong ? { epoch: NodeCrypto.randomUUID() } : {}),
    ...(clean ? { cleanAt: run.at } : {}),
    ...(clean || missing === undefined ? {} : { distrusted: missing }),
    lastRun,
    suspended,
  };
}
