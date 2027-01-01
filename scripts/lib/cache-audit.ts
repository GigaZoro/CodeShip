// What the daily uncached comparison (`vp run cache:audit`) found, and whether check:changed may replay cached passes.
// Nothing it imports needs an install: the scheduler's run condition (scripts/cache-audit.ts) reads this without one.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { groupFiles, groupName, isAnyOrder } from "./test-groups.ts";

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
  /** The recorded group or task whose pass an uncached run contradicted, or the canary inputs whose edit it missed. */
  readonly record: string;
}

/** The titles of the work items that a comparison or a recovery calls for. */
export const contradictedTitle = (check: string) => `Cached pass contradicted: ${check}`;
export const MISSED_EDITS_TITLE = "Check cache replays passes after their inputs changed";
/** Audits are replaced whole, so one that broke is worth a look by itself. */
export const LOST_FINDINGS_TITLE = "Cache audit broke with findings that may have no work item";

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
  /**
   * Changes whenever recorded passes turn out wrong. Every store of passes is named or marked by the epoch it was
   * filled in, so that this one write retires them all, whatever else still writes to one.
   */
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
  /**
   * The findings no work item is recorded for, by the item's title. Only `filed` takes one out, so that none is lost
   * where the task stops before it files, or a later comparison is clean.
   */
  readonly unfiled: Readonly<Record<string, Suspension>>;
}

/** Nothing in a clone where no check has run yet. A file that cannot be read answers its reason instead. */
export interface RecordedAudit {
  readonly audit?: CacheAudit;
  readonly unreadable?: string;
}

/** Where a clone, by its shared Git folder, keeps its audit and what its checks record. */
export const auditDirectory = (gitDirectory: string) =>
  NodePath.join(gitDirectory, "t3-check-changed");

export const auditFile = (directory: string) => NodePath.join(directory, "cache-audit.json");

export const newAudit = (since: string): CacheAudit => ({
  epoch: NodeCrypto.randomUUID(),
  since,
  suspended: {},
  unfiled: {},
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Only a time as this file writes it: `Date.parse` also reads one no calendar has, such as February 30, as another day. */
function isTime(value: unknown) {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

const isFinding = (value: unknown): value is Record<string, unknown> & Finding =>
  isRecord(value) && isTime(value.since) && typeof value.commit === "string";

const isRun = (value: unknown) =>
  isRecord(value) &&
  isTime(value.at) &&
  typeof value.commit === "string" &&
  OUTCOMES.some((outcome) => outcome === value.outcome) &&
  typeof value.compared === "number" &&
  Array.isArray(value.notes) &&
  value.notes.every((note) => typeof note === "string");

const isSuspension = (value: unknown): value is Suspension =>
  isFinding(value) && typeof value.record === "string";

/** It names folders, some of which are removed once it changed. */
const EPOCH = /^[\w-]+$/;

const isAudit = (value: unknown): value is CacheAudit =>
  isRecord(value) &&
  typeof value.epoch === "string" &&
  EPOCH.test(value.epoch) &&
  isTime(value.since) &&
  (value.cleanAt === undefined || isTime(value.cleanAt)) &&
  (value.lastRun === undefined || isRun(value.lastRun)) &&
  (value.distrusted === undefined || isFinding(value.distrusted)) &&
  [value.suspended, value.unfiled].every(
    (found) => isRecord(found) && Object.values(found).every(isSuspension),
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

/** Writes the audit beside its place first, so that a check which starts now never reads half of it. */
function writeBeside(directory: string, audit: CacheAudit) {
  NodeFS.mkdirSync(directory, { recursive: true });
  const temp = `${auditFile(directory)}.${process.pid}`;
  NodeFS.writeFileSync(temp, `${JSON.stringify(audit, undefined, 2)}\n`);
  return temp;
}

/** Replaces the recorded audit. Only compare-cached-passes.ts may, which holds the lock for it. */
export const writeCacheAudit = (directory: string, audit: CacheAudit) =>
  NodeFS.renameSync(writeBeside(directory, audit), auditFile(directory));

/**
 * Starts to expect comparisons in a clone that has no audit yet, so that their silence counts from its first check
 * on, whatever stops the comparison itself. Never replaces an audit, not even one started at the same moment.
 */
export function startCacheAudit(directory: string, now: string) {
  if (NodeFS.existsSync(auditFile(directory))) return;
  const temp = writeBeside(directory, newAudit(now));
  try {
    NodeFS.linkSync(temp, auditFile(directory));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  } finally {
    NodeFS.rmSync(temp, { force: true });
  }
}

/** The parts an audit file still has, whatever else in it is broken: none where it was cut short or is no JSON. */
function partsLeft(text: string | undefined): Readonly<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

/** What one of an audit's lists still names; undefined where the list itself is broken. */
function stillNamed(found: unknown, now: string) {
  if (!isRecord(found)) return undefined;
  return Object.fromEntries(
    Object.entries(found).map(([name, finding]) => [
      name,
      isSuspension(finding) ? finding : foundUnreadable(name, now),
    ]),
  );
}

const foundUnreadable = (record: string, now: string): Suspension => ({
  since: now,
  commit: "unknown",
  record,
});

/**
 * What takes the place of an audit file that cannot be read: it trusts no earlier pass, and keeps distrusted and
 * suspended what the file still says and what the caller names. Undefined when the file does not tell what is
 * suspended and `named` is undefined too. Each of these counts as unfiled, since only a search for its item can tell,
 * and so does the loss of the list of unfiled findings, which may have held others.
 */
export function rebuildAudit(
  text: string | undefined,
  named: ReadonlyArray<string> | undefined,
  now: string,
): CacheAudit | undefined {
  const left = partsLeft(text);
  const kept = stillNamed(left.suspended, now);
  if (kept === undefined && named === undefined) return undefined;
  const added = (named ?? []).map((check) => [check, foundUnreadable(check, now)] as const);
  const suspended = { ...Object.fromEntries(added), ...kept };
  // Any trace of this finding counts, a broken one too.
  const broken = left.distrusted === undefined ? undefined : { since: now, commit: "unknown" };
  const distrusted = isFinding(left.distrusted) ? left.distrusted : broken;
  const unfiled = Object.entries(suspended).map(
    ([check, finding]) => [contradictedTitle(check), finding] as const,
  );
  return {
    ...newAudit(now),
    ...(distrusted === undefined ? {} : { distrusted }),
    suspended,
    unfiled: {
      ...(distrusted === undefined
        ? {}
        : { [MISSED_EDITS_TITLE]: { ...distrusted, record: "unknown inputs" } }),
      ...(stillNamed(left.unfiled, now) ?? {
        [LOST_FINDINGS_TITLE]: foundUnreadable("unknown findings", now),
      }),
      ...Object.fromEntries(unfiled),
    },
  };
}

/**
 * Whether a pass recorded under this epoch still counts. One recorded under `null` replayed nothing, so no later
 * finding reaches it. A record without an epoch, or one whose clone's audit cannot be read, proves nothing.
 */
export const passCounts = (directory: string, epoch: unknown) =>
  epoch === null || (typeof epoch === "string" && readCacheAudit(directory).audit?.epoch === epoch);

const hours = (ms: number) => `${Math.floor(ms / HOUR)}h`;

/** Milliseconds since `time`; undefined without one, or when it is ahead of `now`. */
function ageOf(time: string | undefined, now: number) {
  const age = now - Date.parse(time ?? "");
  return age >= 0 ? age : undefined;
}

/** Whether the scheduled comparison should run now. It also files what an earlier one found and nobody filed. */
export function auditDue({ audit }: RecordedAudit, now: number) {
  const age = ageOf(audit?.cleanAt, now);
  return (
    age === undefined ||
    age > DUE_MS ||
    audit?.distrusted !== undefined ||
    Object.keys(audit?.unfiled ?? {}).length > 0
  );
}

/** How the last comparison ended where it was not clean, to follow what that costs. */
const lastEnding = (last: AuditRun | undefined) =>
  last === undefined || last.outcome === "clean"
    ? ""
    : ` The last one, at ${last.commit.slice(0, 12)}, ended ${last.outcome}: ${last.notes[0] ?? "no reason recorded"}`;

/** Why a run may replay no cached pass, as the line it prints; undefined while it may. */
export function whyUncached({ audit, unreadable }: RecordedAudit, now: number) {
  const age = ageOf(audit?.cleanAt, now);
  const reason =
    unreadable !== undefined
      ? `the cache audit cannot be read (${unreadable})`
      : audit?.distrusted !== undefined
        ? `the comparison at ${audit.distrusted.commit.slice(0, 12)} found that the cache misses edits`
        : age === undefined
          ? "this clone has no clean uncached comparison"
          : age > FRESH_MS
            ? `the last clean uncached comparison is ${hours(age)} old (limit ${hours(FRESH_MS)})`
            : undefined;
  return reason === undefined
    ? undefined
    : `check:changed: running every check uncached: ${reason}. Run \`${AUDIT_COMMAND}\`.${lastEnding(audit?.lastRun)}`;
}

/** What someone has to act on, whatever the run that prints it goes on to do. */
export function auditAlerts({ audit, unreadable }: RecordedAudit, now: number) {
  if (unreadable !== undefined) {
    return [
      `ALERT: the cache audit cannot be read (${unreadable}), so nothing tells when a comparison last succeeded. ` +
        "`node scripts/cache-audit.ts recover` replaces it.",
    ];
  }
  if (audit === undefined) return [];
  const alerts: Array<string> = [];
  // A clone that never had a clean comparison has been waiting for one since it started to expect them.
  const silence = ageOf(audit.cleanAt, now) ?? ageOf(audit.since, now);
  if (silence === undefined || silence > SILENT_MS) {
    const lasted = silence === undefined ? "an unknown time" : hours(silence);
    alerts.push(
      `ALERT: no uncached comparison of the check cache has succeeded for ${lasted} (limit ${hours(SILENT_MS)}). ` +
        `Its scheduled task on this machine is off or failing.${lastEnding(audit.lastRun)}`,
    );
  }
  const suspended = Object.keys(audit.suspended).sort();
  if (suspended.length > 0) {
    alerts.push(
      `ALERT: an uncached run contradicted the cached pass of ${suspended.join(", ")}, so no run replays it.`,
    );
  }
  return alerts;
}

/** A cached pass that this commit's inputs would replay now. */
export type CachedClaim =
  | { readonly kind: "tests"; readonly group: ReadonlyArray<string> }
  | { readonly kind: "task"; readonly check: string };

export const claimName = (claim: CachedClaim) =>
  claim.kind === "tests" ? groupName(claim.group) : claim.check;

/** How a run of exactly this pass names it. */
const recordedAs = (claim: CachedClaim) => (claim.kind === "tests" ? claim.group : [claim.check]);

const checksOf = (claim: CachedClaim) => groupFiles(recordedAs(claim));

/**
 * Splits passes to run again into runs no test file is in twice. A failure names its file and not the group it ran
 * in, so in one run of two groups that share a file each would be charged with the other's failure.
 */
export function disjointRuns(claims: ReadonlyArray<CachedClaim>) {
  const runs: Array<{ readonly claims: Array<CachedClaim>; readonly checks: Set<string> }> = [];
  for (const claim of claims) {
    const checks = checksOf(claim);
    let run = runs.find((candidate) => !checks.some((check) => candidate.checks.has(check)));
    if (run === undefined) {
      run = { claims: [], checks: new Set() };
      runs.push(run);
    }
    run.claims.push(claim);
    for (const check of checks) run.checks.add(check);
  }
  return runs.map((run) => run.claims);
}

/** What one uncached test group or task came to. */
export interface UncachedResult {
  /** The test group, or the task. */
  readonly checks: ReadonlyArray<string>;
  /**
   * Unsettled unless the task runner's own summary says that it ran and how it ended: an exit code alone also comes
   * from one that never started or was stopped, which says nothing about its checks.
   */
  readonly outcome: "passed" | "failed" | "unsettled";
  /** The checks its failures name. A group can fail without naming any. */
  readonly failing: ReadonlyArray<string>;
  /** The checks that an attempt named as failing when something stopped it, whatever another attempt came to. */
  readonly interrupted: ReadonlyArray<string>;
}

export type UncachedRun = ReadonlyArray<UncachedResult>;

export type Verdict =
  /** Suspected: failed once, and no other run told yet whether that was the pass or a flaky test. */
  | { readonly verdict: "confirmed" | "flaky" | "suspected" | "undecided" }
  | { readonly verdict: "contradicted"; readonly checks: ReadonlyArray<string> };

/**
 * Judges a cached pass by the uncached runs so far: the first ran every check in groups of its own, no test in random
 * order, and each later one ran the claim exactly as recorded. Only two failures of the same check contradict the pass,
 * since a flaky test, or another one in the group, can fail a single run.
 */
export function judgeClaim(claim: CachedClaim, runs: ReadonlyArray<UncachedRun>): Verdict {
  const checks = checksOf(claim);
  const own = new Set(checks);
  const recorded = recordedAs(claim);
  const asRecorded = recorded.join("\0");
  // A failure that names no check counts against all of them together: for a claim of one check, against that check.
  const whole = checks.join("\0");
  const failures = new Map<string, number>();
  let passed = false;
  for (const [index, run] of runs.entries()) {
    const exact = run.filter((result) => result.checks.join("\0") === asRecorded);
    const results =
      index === 0 && !isAnyOrder(recorded)
        ? run.filter(({ checks }) => checks.some((check) => own.has(check)))
        : exact;
    const failed = results.filter(({ outcome }) => outcome === "failed");
    const named = failed.flatMap(({ failing }) => failing.filter((check) => own.has(check)));
    // Without a name, only a run of exactly these checks tells whose failure it was.
    const unnamed = exact.some(({ outcome, failing }) => outcome === "failed" && !failing.length);
    for (const key of new Set(unnamed ? [...named, whole] : named)) {
      failures.set(key, (failures.get(key) ?? 0) + 1);
    }
    const passing = new Set(
      results.flatMap(({ outcome, checks }) => (outcome === "passed" ? checks : [])),
    );
    passed ||= checks.every((check) => passing.has(check));
  }
  const twice = [...failures].flatMap(([key, count]) => (count > 1 ? [key] : []));
  if (twice.length > 0) {
    return { verdict: "contradicted", checks: twice.includes(whole) ? checks : twice };
  }
  if (failures.size > 0) return { verdict: passed ? "flaky" : "suspected" };
  return { verdict: passed ? "confirmed" : "undecided" };
}

/**
 * What these runs leave open, by the groups and tasks that did not run to their end. The first run had every check,
 * and a later one settles what it left, unless it ran in random order. No other run answers for one that was stopped
 * after it named a failure.
 */
export function unsettledChecks([first = [], ...later]: ReadonlyArray<UncachedRun>) {
  const settled = new Set(
    later
      .flat()
      .flatMap(({ outcome, checks }) =>
        outcome === "unsettled" || isAnyOrder(checks) ? [] : checks,
      ),
  );
  return [
    ...first.filter(
      ({ outcome, interrupted, checks }) =>
        outcome === "unsettled" &&
        interrupted.length === 0 &&
        !checks.every((check) => settled.has(check)),
    ),
    ...[first, ...later].flat().filter(({ interrupted }) => interrupted.length > 0),
  ];
}

export interface Contradiction {
  readonly claim: CachedClaim;
  readonly checks: ReadonlyArray<string>;
}

/** What a comparison found, and the epoch it started in. */
export interface Found {
  readonly epoch: string;
  readonly contradictions: ReadonlyArray<Contradiction>;
  /** The canary's inputs whose edit replayed the old pass. */
  readonly missedEdits: ReadonlyArray<string>;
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
  const unfiled = { ...audit.unfiled };
  const finding = { since: run.at, commit: run.commit };
  for (const { claim, checks } of found.contradictions) {
    for (const check of checks) {
      const contradicted = { ...finding, record: claimName(claim) };
      suspended[check] ??= contradicted;
      unfiled[contradictedTitle(check)] ??= contradicted;
    }
  }
  const missed = found.missedEdits.length > 0;
  if (missed) unfiled[MISSED_EDITS_TITLE] ??= { ...finding, record: found.missedEdits.join(", ") };
  const clean = lastRun.outcome === "clean";
  const missing = missed ? finding : distrusted;
  const wrong = missed || found.contradictions.length > 0;
  return {
    ...rest,
    ...(wrong ? { epoch: NodeCrypto.randomUUID() } : {}),
    ...(clean ? { cleanAt: run.at } : {}),
    ...(clean || missing === undefined ? {} : { distrusted: missing }),
    lastRun,
    suspended,
    unfiled,
  };
}
