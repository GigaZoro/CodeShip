import type { TurnTokenUsage } from "@t3tools/contracts";

export interface RequestAttempt {
  readonly attemptId: string;
  readonly parentAttemptId?: string;
  readonly kind: "native" | "managed" | "review" | "repair";
  readonly status: "running" | "completed" | "failed" | "timedOut" | "abandoned";
  /** Increasing revisions order out-of-order full snapshots of the same attempt. */
  readonly revision?: number;
  readonly startedAtMs?: number | null;
  readonly endedAtMs?: number | null;
  readonly usage?: TurnTokenUsage;
  readonly costUsd?: number;
  /** The named attempt's provider ledger already contains this native child's token usage. */
  readonly usageIncludedInAttemptId?: string;
}

export interface RequestAccountingInput {
  readonly demandId: string | null;
  readonly startedAtMs: number | null;
  readonly endedAtMs: number | null;
  readonly verified: boolean;
  readonly firstPassVerified?: boolean | null;
  /** Set false if the capture started late or may have missed launched work. */
  readonly lifecycleObserved?: boolean;
  readonly attempts: readonly RequestAttempt[];
}

type Coverage = TurnTokenUsage["usageStatus"];

interface Resources {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly tokenCoverage: Coverage;
  readonly costUsd: number | null;
  readonly costCoverage: Coverage;
  readonly attemptMs: number | null;
  readonly attemptTimeCoverage: Coverage;
}

function knownSum(values: readonly (number | null | undefined)[]): number | null {
  let total: number | null = null;
  for (const value of values) {
    if (value != null) total = (total ?? 0) + value;
  }
  return total;
}

function coverage(values: readonly Coverage[], lifecycleObserved = true): Coverage {
  if (values.every((value) => value === "unavailable")) return "unavailable";
  return lifecycleObserved && values.every((value) => value === "complete")
    ? "complete"
    : "partial";
}

function elapsedMs(start: number | null | undefined, end: number | null | undefined) {
  if (start == null || end == null) return null;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    throw new Error(`Invalid elapsed time from ${start} to ${end}.`);
  }
  return end - start;
}

function collectAttempts(records: readonly RequestAttempt[]) {
  const attempts = new Map<string, RequestAttempt>();
  for (const attempt of records) {
    const previous = attempts.get(attempt.attemptId);
    if (previous !== undefined) {
      if (
        previous.kind !== attempt.kind ||
        (previous.parentAttemptId !== undefined &&
          attempt.parentAttemptId !== undefined &&
          previous.parentAttemptId !== attempt.parentAttemptId)
      ) {
        throw new Error(`Conflicting identity for attempt "${attempt.attemptId}".`);
      }
      const revision = attempt.revision ?? 0;
      const previousRevision = previous.revision ?? 0;
      if (
        revision < previousRevision ||
        (revision === previousRevision &&
          previous.status !== "running" &&
          attempt.status === "running")
      ) {
        continue;
      }
    }
    attempts.set(attempt.attemptId, attempt);
  }
  return attempts;
}

function attemptLineageObserved(
  attempts: ReadonlyMap<string, RequestAttempt>,
  parentOf: (attempt: RequestAttempt) => string | undefined,
) {
  const visited = new Set<string>();
  let complete = true;
  for (const entry of attempts.values()) {
    const path = new Set<string>();
    let attempt: RequestAttempt | undefined = entry;
    while (attempt !== undefined && !visited.has(attempt.attemptId)) {
      if (path.has(attempt.attemptId)) {
        throw new Error(`Cyclic ancestry for attempt "${attempt.attemptId}".`);
      }
      path.add(attempt.attemptId);
      const parentId = parentOf(attempt);
      if (parentId === undefined) break;
      attempt = attempts.get(parentId);
      if (attempt === undefined) complete = false;
    }
    for (const id of path) visited.add(id);
  }
  return complete;
}

function attemptResources(
  attempt: RequestAttempt,
  attempts: ReadonlyMap<string, RequestAttempt>,
  nativeParents: ReadonlySet<string>,
): Resources {
  const usage = attempt.usage;
  const coveringAttempt =
    attempt.usageIncludedInAttemptId === undefined
      ? undefined
      : attempts.get(attempt.usageIncludedInAttemptId);
  const tokensIncluded =
    coveringAttempt?.usage?.usageStatus === "complete" &&
    coveringAttempt.usage.otherUsage !== undefined;
  const localCommandComplete =
    usage?.localCommand === true &&
    usage.usageStatus === "complete" &&
    usage.otherUsage === undefined;
  const inputTokens = tokensIncluded
    ? null
    : localCommandComplete
      ? 0
      : knownSum([usage?.localCommand ? null : usage?.inputTokens, usage?.otherUsage?.inputTokens]);
  const outputTokens = tokensIncluded
    ? null
    : localCommandComplete
      ? 0
      : knownSum([
          usage?.localCommand ? null : usage?.outputTokens,
          usage?.otherUsage?.outputTokens,
        ]);
  const totalTokens = knownSum([inputTokens, outputTokens]);
  const attemptMs = elapsedMs(attempt.startedAtMs, attempt.endedAtMs);
  const costUsd = attempt.costUsd ?? null;
  const terminal = attempt.status !== "running";
  const hasNativeUsage =
    usage?.hasSubagents !== true ||
    usage.otherUsage !== undefined ||
    nativeParents.has(attempt.attemptId);
  const tokensComplete =
    terminal &&
    (tokensIncluded ||
      (usage?.usageStatus === "complete" &&
        hasNativeUsage &&
        inputTokens !== null &&
        outputTokens !== null));

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    tokenCoverage: tokensComplete ? "complete" : totalTokens === null ? "unavailable" : "partial",
    costUsd,
    costCoverage: costUsd === null ? "unavailable" : terminal ? "complete" : "partial",
    attemptMs,
    attemptTimeCoverage: attemptMs === null ? "unavailable" : terminal ? "complete" : "partial",
  };
}

function summarizeResources(resources: readonly Resources[], lifecycleObserved = true): Resources {
  return {
    inputTokens: knownSum(resources.map((value) => value.inputTokens)),
    outputTokens: knownSum(resources.map((value) => value.outputTokens)),
    totalTokens: knownSum(resources.map((value) => value.totalTokens)),
    tokenCoverage: coverage(
      resources.map((value) => value.tokenCoverage),
      lifecycleObserved,
    ),
    costUsd: knownSum(resources.map((value) => value.costUsd)),
    costCoverage: coverage(
      resources.map((value) => value.costCoverage),
      lifecycleObserved,
    ),
    attemptMs: knownSum(resources.map((value) => value.attemptMs)),
    attemptTimeCoverage: coverage(
      resources.map((value) => value.attemptTimeCoverage),
      lifecycleObserved,
    ),
  };
}

export function accountRequest(input: RequestAccountingInput) {
  const { firstPassVerified = input.verified ? null : false } = input;
  if (firstPassVerified === true && !input.verified) {
    throw new Error("First-pass verification requires eventual verification.");
  }
  const attempts = collectAttempts(input.attempts);
  const parentLineageObserved = attemptLineageObserved(
    attempts,
    (attempt) => attempt.parentAttemptId,
  );
  const ledgerLineageObserved = attemptLineageObserved(
    attempts,
    (attempt) => attempt.usageIncludedInAttemptId,
  );
  const lifecycleObserved =
    input.lifecycleObserved !== false && parentLineageObserved && ledgerLineageObserved;
  const attemptList = [...attempts.values()];
  const nativeParents = new Set(
    attemptList.flatMap((attempt) =>
      attempt.kind === "native" && attempt.parentAttemptId !== undefined
        ? [attempt.parentAttemptId]
        : [],
    ),
  );

  return {
    demandId: input.demandId,
    firstPassVerified,
    verified: input.verified,
    elapsedMs: elapsedMs(input.startedAtMs, input.endedAtMs),
    lifecycleObserved,
    attempts: attemptList,
    resources: summarizeResources(
      attemptList.map((attempt) => attemptResources(attempt, attempts, nativeParents)),
      lifecycleObserved,
    ),
  };
}

function mean(value: number | null, count: number) {
  return value === null ? null : value / count;
}

export function accountRequests(inputs: readonly RequestAccountingInput[]) {
  const requests = inputs.map(accountRequest);
  const demands = new Set<string>();
  const attempts = new Set<string>();
  let verified = 0;
  let firstPassVerified = 0;
  let firstPassUnknown = 0;
  for (const request of requests) {
    if (request.demandId !== null) {
      if (demands.has(request.demandId)) {
        throw new Error(`More than one request for demand "${request.demandId}".`);
      }
      demands.add(request.demandId);
    }
    for (const attempt of request.attempts) {
      if (attempts.has(attempt.attemptId)) {
        throw new Error(`Attempt "${attempt.attemptId}" belongs to more than one request.`);
      }
      attempts.add(attempt.attemptId);
    }
    if (request.verified) verified++;
    if (request.firstPassVerified === true) firstPassVerified++;
    if (request.firstPassVerified === null) firstPassUnknown++;
  }
  const elapsed = knownSum(requests.map((request) => request.elapsedMs));
  const elapsedCoverage = coverage(
    requests.map((request) => (request.elapsedMs === null ? "unavailable" : "complete")),
  );
  const resources = summarizeResources(requests.map((request) => request.resources));
  return {
    requests,
    totals: {
      originalRequests: requests.length,
      firstPassVerified,
      firstPassUnknown,
      verified,
      unknownDemands: requests.length - demands.size,
      elapsedMs: elapsed,
      elapsedCoverage,
      resources,
    },
    perVerifiedCompletion:
      verified === 0
        ? null
        : {
            elapsedMs: mean(elapsed, verified),
            elapsedCoverage,
            resources: {
              ...resources,
              inputTokens: mean(resources.inputTokens, verified),
              outputTokens: mean(resources.outputTokens, verified),
              totalTokens: mean(resources.totalTokens, verified),
              costUsd: mean(resources.costUsd, verified),
              attemptMs: mean(resources.attemptMs, verified),
            },
          },
  };
}
