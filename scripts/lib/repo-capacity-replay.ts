import { isLandingRecordSchema } from "@t3tools/shared/landingMetrics";

export const HOUR_MS = 3_600_000;
const RETRY_MS = 120_000;

type Bucket =
  | "zombieHolder"
  | "otherRepoOpen"
  | "placementOnly"
  | "trulyFull"
  | "quota"
  | "unknown";

export interface Skip {
  readonly taskId: string;
  readonly scheduledFor: number;
  readonly at: number;
  readonly repo?: string;
  readonly activeCount?: number;
  readonly limit?: number;
  readonly retryAt?: number;
}

export interface Holder {
  readonly repo: string;
  readonly slotId: string;
  readonly from: number;
  readonly until: number;
}

export interface DecisionEvidence {
  readonly quota?: "blocked" | "available";
  readonly otherRepos?: "open" | "full";
  readonly placement?: "sent-to-server" | "no-opening";
  readonly liveSlots?: number;
  readonly limit?: number;
}

export interface Landing {
  readonly repo: string;
  readonly branch: string;
  readonly head: string;
  readonly startedAt: number;
  readonly at: number;
  readonly waitMs?: number;
  readonly rechecked?: boolean;
}

export const skipKey = ({ taskId, scheduledFor }: Pick<Skip, "taskId" | "scheduledFor">) =>
  JSON.stringify([taskId, scheduledFor]);

export function parseLandings(repo: string, lines: string) {
  const landings: Landing[] = [];
  for (const line of lines.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = readJson(line);
    if (row?.status !== "landed" || !isLandingRecordSchema(row.schema)) continue;
    const startedAt = timestamp(row.startedAt);
    if (
      startedAt === undefined ||
      typeof row.durationMs !== "number" ||
      !Number.isSafeInteger(row.durationMs) ||
      row.durationMs < 0 ||
      typeof row.branch !== "string" ||
      typeof row.head !== "string"
    )
      continue;
    const phases = record(row.phases);
    const wait = phases?.waitForTurn;
    landings.push({
      repo,
      branch: row.branch,
      head: row.head,
      startedAt,
      at: startedAt + row.durationMs,
      ...(phases && row.remote !== true
        ? { rechecked: Object.hasOwn(phases, "underTurnCheck") }
        : {}),
      ...(typeof wait === "number" && wait >= 0 ? { waitMs: wait } : {}),
    });
  }
  return landings;
}

const record = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function readJson(line: string) {
  try {
    return record(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export function timestamp(value: unknown) {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

export function parseLaunchJournal(text: string) {
  const skips: Skip[] = [];
  for (const line of text.split(/\r?\n/)) {
    const row = readJson(line);
    if (row?.milestone !== "skipped" || row.detail !== "repo_capacity") continue;
    if (typeof row.taskId !== "string" || typeof row.runId !== "string") continue;
    const prefix = row.taskId + ":";
    const suffix = ":repo_capacity";
    if (!row.runId.startsWith(prefix) || !row.runId.endsWith(suffix)) continue;
    const scheduledFor = timestamp(row.runId.slice(prefix.length, -suffix.length));
    const at = timestamp(row.time);
    if (scheduledFor !== undefined && at !== undefined)
      skips.push({ taskId: row.taskId, scheduledFor, at });
  }
  return skips;
}

export function parseCapacityLog(text: string) {
  const byOccurrence = new Map<string, Pick<Skip, "repo" | "activeCount" | "limit" | "retryAt">>();
  // The scheduler's retained boot log prints annotations as an inspected object.
  for (const match of text.matchAll(
    /Deferring a schedule task run: repository concurrency cap reached\r?\n\s*\{([^}]+)\}/g,
  )) {
    const fields = match[1] ?? "";
    const taskId = /\btaskId: '([^']+)'/.exec(fields)?.[1];
    const scheduledFor = timestamp(/\bscheduledFor: '([^']+)'/.exec(fields)?.[1]);
    const repo = /\brepoKey: '([^']+)'/.exec(fields)?.[1];
    if (!taskId || scheduledFor === undefined || !repo) continue;
    const activeCount = /\bactiveCount: (\d+)/.exec(fields)?.[1];
    const limit = /\blimit: (\d+)/.exec(fields)?.[1];
    const retryAt = timestamp(/\bretryAt: '([^']+)'/.exec(fields)?.[1]);
    byOccurrence.set(skipKey({ taskId, scheduledFor }), {
      repo,
      ...(activeCount === undefined ? {} : { activeCount: Number(activeCount) }),
      ...(limit === undefined ? {} : { limit: Number(limit) }),
      ...(retryAt === undefined ? {} : { retryAt }),
    });
  }
  return byOccurrence;
}

function classify(skip: Skip, holders: readonly Holder[], evidence?: DecisionEvidence): Bucket {
  if (evidence?.quota === "blocked") return "quota";
  if (
    skip.repo &&
    skip.activeCount !== undefined &&
    skip.limit !== undefined &&
    skip.limit > 0 &&
    skip.activeCount >= skip.limit
  ) {
    const staleSlots = new Set(
      holders
        .filter(({ repo, from, until }) => repo === skip.repo && from <= skip.at && skip.at < until)
        .map(({ slotId }) => slotId),
    );
    if (staleSlots.size >= skip.activeCount + 1 - skip.limit) return "zombieHolder";
  }
  if (evidence?.otherRepos === "open") return "otherRepoOpen";
  if (evidence?.placement === "sent-to-server") return "placementOnly";
  if (
    evidence?.quota === "available" &&
    evidence.otherRepos === "full" &&
    evidence.placement === "no-opening" &&
    evidence.liveSlots !== undefined &&
    evidence.limit !== undefined &&
    evidence.limit > 0 &&
    evidence.liveSlots >= evidence.limit
  )
    return "trulyFull";
  return "unknown";
}

export function replayCapacity(input: {
  readonly skips: readonly Skip[];
  readonly holders?: readonly Holder[];
  readonly landings?: readonly Landing[];
  readonly evidence?: ReadonlyMap<string, DecisionEvidence>;
  readonly since: number;
  readonly until: number;
}) {
  const { since, until } = input;
  // SQLite completions precede journal appends and give the precise retry anchor when retained.
  const skips = new Map<string, Skip>();
  for (const skip of input.skips) {
    if (skip.at < since || skip.at >= until) continue;
    const key = skipKey(skip);
    const previous = skips.get(key);
    if (previous === undefined || skip.at < previous.at) skips.set(key, skip);
  }

  const distinctLandings = new Map<string, Landing>();
  for (const landing of input.landings ?? []) {
    const key = JSON.stringify([landing.repo, landing.head]);
    const previous = distinctLandings.get(key);
    if (
      previous === undefined ||
      (previous.rechecked === undefined && landing.rechecked !== undefined)
    ) {
      distinctLandings.set(key, landing);
    }
  }
  const landings = [...distinctLandings.values()].sort((a, b) => a.at - b.at);
  const recentLandings = landings.filter((landing) => landing.at >= since && landing.at < until);
  const counts = {
    zombieHolder: 0,
    otherRepoOpen: 0,
    placementOnly: 0,
    trulyFull: 0,
    quota: 0,
    unknown: 0,
  };
  const lastAttempt = new Map<string, Skip>();
  const full = { nextHourLandings: 0, waitSamples: 0, waitMs: 0 };
  let retriesWithEvidence = 0;
  for (const skip of [...skips.values()].sort((a, b) => a.at - b.at)) {
    const previous = lastAttempt.get(skip.taskId);
    lastAttempt.set(skip.taskId, skip);
    // Journal writes can lag the scheduler transaction by up to one second in this replay.
    const distanceFromRetry =
      previous === undefined ? Infinity : previous.at + RETRY_MS - skip.scheduledFor;
    const bucket = classify(skip, input.holders ?? [], input.evidence?.get(skipKey(skip)));
    if (
      distanceFromRetry >= 0 &&
      distanceFromRetry <= 1_000 &&
      (previous?.retryAt === undefined || previous.retryAt === skip.scheduledFor)
    ) {
      if (bucket !== "unknown") retriesWithEvidence++;
      continue;
    }
    counts[bucket]++;
    if (bucket !== "trulyFull" || skip.repo === undefined) continue;
    const next = recentLandings.find(
      (landing) =>
        landing.repo === skip.repo && landing.at > skip.at && landing.at <= skip.at + HOUR_MS,
    );
    if (next === undefined) continue;
    full.nextHourLandings++;
    if (next.waitMs === undefined) continue;
    full.waitSamples++;
    full.waitMs += next.waitMs;
  }

  const opportunities = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const classified = opportunities - counts.unknown;
  const rechecked = recentLandings.filter((row) => row.rechecked === true).length;
  const measuredRechecks = recentLandings.filter((row) => row.rechecked !== undefined).length;
  return {
    attempts: skips.size,
    retriesWithEvidence,
    opportunities,
    classified,
    coverage: opportunities === 0 ? null : classified / opportunities,
    meetsCoverageTarget: opportunities > 0 && classified * 10 >= opportunities * 9,
    counts,
    full: {
      nextHourLandings: full.nextHourLandings,
      waitSamples: full.waitSamples,
      meanWaitForTurnMs: full.waitSamples === 0 ? null : full.waitMs / full.waitSamples,
    },
    landings: {
      landed: recentLandings.length,
      rechecked,
      measuredRechecks,
      recheckedShare: measuredRechecks === 0 ? null : rechecked / measuredRechecks,
    },
  };
}
