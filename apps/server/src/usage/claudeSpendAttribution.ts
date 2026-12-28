import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as Duration from "effect/Duration";

// Longer than two billing cycles. Outside this interval an absent launch proves nothing.
export const CLAUDE_LAUNCH_RETENTION_MS = Duration.toMillis(Duration.days(70));

/** One Claude session a CodeShip process ran. Every account's launches are journaled. */
export interface ClaudeLaunch {
  readonly sessionId: string;
  readonly instanceId: string;
  /** The plan whose API credit grant paid for it; null when a plan account ran it. */
  readonly linkedPlanInstanceId: string | null;
  readonly historyDir: string;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

export interface MeteredClaudeAccount {
  readonly instanceId: ProviderInstanceId;
  readonly linkedPlanInstanceId: string;
  readonly sinceMs: number;
  readonly historyDirs: ReadonlySet<string>;
}

type Owner = { readonly rank: 0 | 1 | 2; readonly accounts: ReadonlySet<number> };

/** Widens paid launches, so a stepped clock or a late write cannot drop paid usage. */
const PAID_LAUNCH_SLACK_MS = 60_000;

const NOBODY: ReadonlySet<number> = new Set();

/** When an account had a process running: sorted, and overlapping launches merged. */
function runningWindows(
  launches: ReadonlyArray<{ readonly startedAtMs: number; readonly endedAtMs: number }>,
) {
  const windows: Array<{ readonly from: number; until: number }> = [];
  for (const launch of launches.toSorted((left, right) => left.startedAtMs - right.startedAtMs)) {
    const from = launch.startedAtMs - PAID_LAUNCH_SLACK_MS;
    const until = launch.endedAtMs + PAID_LAUNCH_SLACK_MS;
    const last = windows.at(-1);
    if (last !== undefined && from <= last.until) last.until = Math.max(last.until, until);
    else windows.push({ from, until });
  }
  return windows;
}

function wasRunning(windows: ReturnType<typeof runningWindows>, at: number): boolean {
  let low = 0;
  let high = windows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (windows[middle]!.from <= at) low = middle + 1;
    else high = middle;
  }
  return low > 0 && at <= windows[low - 1]!.until;
}

/** A recreated account keeps its grant, so launches count for every account on the same plan. */
export const launchSpendsGrantOf = (
  launch: ClaudeLaunch,
  account: Pick<MeteredClaudeAccount, "instanceId" | "linkedPlanInstanceId">,
) =>
  launch.linkedPlanInstanceId !== null &&
  (launch.instanceId === account.instanceId ||
    launch.linkedPlanInstanceId === account.linkedPlanInstanceId);

/**
 * Decides which API credit accounts pay for each transcript record. Claude accounts share one
 * history folder, so the launch journal decides, not the folder. Usage no launch explains counts
 * for an account when only API credit accounts use the folder, or when the account had a process
 * running: an agent's own `claude -p` inherits the key.
 */
export function attributeClaudeSpend(input: {
  readonly accounts: ReadonlyArray<MeteredClaudeAccount>;
  /** Oldest first. */
  readonly launches: ReadonlyArray<ClaudeLaunch>;
  readonly planDirs: ReadonlySet<string>;
  readonly files: Iterable<{ readonly dir: string; readonly records: readonly UsageRecord[] }>;
}): (record: UsageRecord, dir: string) => ReadonlyArray<number> {
  const { accounts, planDirs } = input;
  const files = [...input.files];
  const launches = input.launches.map((launch) => ({
    ...launch,
    endedAtMs: launch.endedAtMs ?? Infinity,
    accounts: accounts.flatMap((account, index) =>
      launchSpendsGrantOf(launch, account) ? [index] : [],
    ),
  }));
  const running = accounts.map((_, index) =>
    runningWindows(launches.filter((launch) => launch.accounts.includes(index))),
  );
  const earliestSinceMs = Math.min(...accounts.map((account) => account.sinceMs));
  const bySession = Map.groupBy(launches, (launch) => launch.sessionId);
  bySession.delete("");
  const firstRecordAt = new Map<string, number>();
  for (const { records } of files)
    for (const { sessionId, timestampMs } of records)
      if (timestampMs < (firstRecordAt.get(sessionId) ?? Infinity))
        firstRecordAt.set(sessionId, timestampMs);

  const ownerOf = ({ sessionId, timestampMs }: UsageRecord, dir: string): Owner => {
    const session = bySession.get(sessionId) ?? [];
    const last = session.findLastIndex((launch) => launch.startedAtMs <= timestampMs);
    const planRan = session.some(
      (launch) =>
        launch.linkedPlanInstanceId === null &&
        launch.startedAtMs <= timestampMs &&
        timestampMs <= launch.endedAtMs,
    );
    // An API credit account keeps a session until another launch takes it over.
    const paid = session.filter(
      (launch, index) =>
        launch.linkedPlanInstanceId !== null &&
        launch.startedAtMs - (planRan ? 0 : PAID_LAUNCH_SLACK_MS) <= timestampMs &&
        (index >= last || timestampMs <= launch.endedAtMs),
    );
    if (paid.length > 0)
      return { rank: 2, accounts: new Set(paid.flatMap((launch) => launch.accounts)) };
    if (planRan) return { rank: 1, accounts: NOBODY };
    const onlyPaidDir = !planDirs.has(dir);
    const firstAt = sessionId === "" ? timestampMs : firstRecordAt.get(sessionId)!;
    const charged = accounts.flatMap((account, index) =>
      (onlyPaidDir && account.historyDirs.has(dir)) ||
      wasRunning(running[index]!, timestampMs) ||
      wasRunning(running[index]!, firstAt)
        ? [index]
        : [],
    );
    return { rank: 0, accounts: charged.length === 0 ? NOBODY : new Set(charged) };
  };

  // A forked session copies its messages, the last one under a new time, so the earliest copy
  // says who made the call.
  const firstCopies = new Map<string, Owner & { readonly at: number }>();
  for (const { dir, records } of files)
    for (const record of records) {
      if (record.dedupeKey === null) continue;
      const known = firstCopies.get(record.dedupeKey);
      if (known !== undefined && record.timestampMs > known.at) continue;
      const at = record.timestampMs;
      const owner: Owner =
        at < earliestSinceMs ? { rank: 0, accounts: NOBODY } : ownerOf(record, dir);
      if (known === undefined || at < known.at || owner.rank > known.rank)
        firstCopies.set(record.dedupeKey, { ...owner, at });
      else if (owner.rank === known.rank)
        firstCopies.set(record.dedupeKey, {
          ...known,
          accounts: known.accounts.union(owner.accounts),
        });
    }

  return (record, dir) => {
    const copy = record.dedupeKey === null ? undefined : firstCopies.get(record.dedupeKey);
    const owner = copy ?? ownerOf(record, dir);
    const at = copy?.at ?? record.timestampMs;
    return [...owner.accounts]
      .filter((index) => at >= accounts[index]!.sinceMs)
      .sort((left, right) => left - right);
  };
}
