import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpWorktreeCheck } from "@t3tools/contracts/orchestratorMcp";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { isWorkspaceGitTimeout } from "../workspace/WorkspaceGuardService.ts";

const REFRESH_AFTER_MS = 15_000;
const MAX_SAMPLE_AGE_MS = 60_000;
const CHECK_TIMEOUT = "10 seconds";
const INITIAL_SAMPLE_WAIT = "250 millis";
const UNAVAILABLE = "worktree status unavailable";
const UNCOMMITTED = "uncommitted work";
const UNMERGED = "unmerged commits";
/** The slot is kept because the check has not answered, not because the worktree has work. */
export const CHECK_PENDING = "worktree check pending";
/** Every reason an idle thread's worktree keeps its slot. */
export const WORKTREE_REASONS = [UNAVAILABLE, UNCOMMITTED, UNMERGED, CHECK_PENDING] as const;

interface Worktree {
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly revision: string;
  readonly mergedPullRequestRepositoryKey?: string;
}

/** Why an idle thread's worktree keeps its slot, or null when it keeps none. */
interface WorktreeReading {
  readonly reason: string | null;
  /** Set when the check gave no answer, so a slow or broken check is told apart from work. */
  readonly check?: OrchestratorMcpWorktreeCheck;
}

interface Sample {
  readonly reading: WorktreeReading;
  readonly checkedAtMs: number;
}

interface Entry {
  readonly worktree: Worktree;
  sample: Sample | undefined;
  pending: { readonly done: Deferred.Deferred<void>; readonly sinceMs: number } | undefined;
}

export class RepoWorktreeCapacity extends Context.Service<
  RepoWorktreeCapacity,
  { readonly read: (worktree: Worktree) => Effect.Effect<WorktreeReading> }
>()("t3/peer/RepoWorktreeCapacity") {}

const monotonicMs = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1e6);

const elapsedSince = (startedMs: number) =>
  Effect.map(monotonicMs, (now) => Math.max(0, Math.round(now - startedMs)));

const isVcsProcessTimeout = Schema.is(VcsProcessTimeoutError);

const isTimeout = (error: unknown) =>
  Cause.isTimeoutError(error) || isWorkspaceGitTimeout(error) || isVcsProcessTimeout(error);

// Wrappers such as GitManagerError keep the timeout they report as their `cause`.
const timedOut = (cause: Cause.Cause<unknown>) => {
  const seen = new Set<unknown>();
  let error: unknown = Cause.squash(cause);
  while (typeof error === "object" && error !== null && !seen.has(error)) {
    if (isTimeout(error)) return true;
    seen.add(error);
    error = "cause" in error ? error.cause : undefined;
  }
  return false;
};

const make = Effect.gen(function* () {
  const git = yield* GitWorkflowService.GitWorkflowService;
  const scope = yield* Effect.scope;
  const slots = yield* Semaphore.make(4);
  const cache = new Map<ThreadId, Entry>();
  let lastPruneMs = Number.NEGATIVE_INFINITY;

  const refresh = Effect.fn("RepoWorktreeCapacity.refresh")(function* (
    worktree: Worktree,
    entry: Entry,
  ) {
    const { threadId, cwd, mergedPullRequestRepositoryKey } = worktree;
    if (cache.get(threadId) !== entry) return;
    const startedMs = yield* monotonicMs;
    const reading = yield* git
      .unmergedWork({
        cwd,
        remoteDefault:
          mergedPullRequestRepositoryKey === undefined ? {} : { mergedPullRequestRepositoryKey },
      })
      .pipe(
        Effect.map(({ changedFileCount, unmergedCommitCount }): WorktreeReading => ({
          reason: changedFileCount > 0 ? UNCOMMITTED : unmergedCommitCount > 0 ? UNMERGED : null,
        })),
        Effect.timeout(CHECK_TIMEOUT),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.gen(function* () {
                const check: OrchestratorMcpWorktreeCheck = {
                  outcome: timedOut(cause) ? "timed_out" : "failed",
                  elapsedMs: yield* elapsedSince(startedMs),
                };
                if (entry.sample?.reading.check?.outcome !== check.outcome) {
                  yield* Effect.logWarning("Repository slot worktree check failed", {
                    threadId,
                    ...check,
                    cause,
                  });
                }
                return { reason: UNAVAILABLE, check } satisfies WorktreeReading;
              }),
        ),
      );
    if (cache.get(threadId) !== entry) return;
    const previous = entry.sample;
    entry.sample = { reading, checkedAtMs: yield* monotonicMs };
    if (reading.reason === null && previous?.reading.reason !== null) {
      yield* Effect.logDebug("Landed or released worktree holds no repository slot", { threadId });
    }
  });

  const getOrRefresh = Effect.fnUntraced(function* (worktree: Worktree) {
    const now = yield* monotonicMs;
    if (now - lastPruneMs >= MAX_SAMPLE_AGE_MS) {
      lastPruneMs = now;
      for (const [threadId, entry] of cache) {
        if (
          entry.pending === undefined &&
          now - (entry.sample?.checkedAtMs ?? Number.NEGATIVE_INFINITY) >= MAX_SAMPLE_AGE_MS
        ) {
          cache.delete(threadId);
        }
      }
    }

    const previous = cache.get(worktree.threadId);
    const entry: Entry =
      previous?.worktree.cwd === worktree.cwd &&
      previous.worktree.revision === worktree.revision &&
      previous.worktree.mergedPullRequestRepositoryKey === worktree.mergedPullRequestRepositoryKey
        ? previous
        : { worktree, sample: undefined, pending: undefined };
    cache.set(worktree.threadId, entry);
    const age = now - (entry.sample?.checkedAtMs ?? Number.NEGATIVE_INFINITY);
    if (entry.pending === undefined && age >= REFRESH_AFTER_MS) {
      const done = Deferred.makeUnsafe<void>();
      entry.pending = { done, sinceMs: now };
      yield* refresh(worktree, entry).pipe(
        slots.withPermits(1),
        Effect.ensuring(
          Effect.sync(() => {
            entry.pending = undefined;
          }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
        ),
        Effect.forkIn(scope, { startImmediately: true, uninterruptible: false }),
      );
    }
    return entry;
  }, Effect.uninterruptible);

  // Unknown, expired and superseded results retain a slot while the scoped check runs.
  const pendingReading = Effect.fnUntraced(function* (entry: Entry) {
    // A superseded entry's own check is over; the one for the newer revision is what it waits on.
    const pending = cache.get(entry.worktree.threadId)?.pending ?? entry.pending;
    if (pending === undefined) return { reason: CHECK_PENDING } satisfies WorktreeReading;
    const elapsedMs = yield* elapsedSince(pending.sinceMs);
    return {
      reason: CHECK_PENDING,
      check: { outcome: "pending", elapsedMs },
    } satisfies WorktreeReading;
  });

  const read = Effect.fn("RepoWorktreeCapacity.read")(function* (worktree: Worktree) {
    const entry = yield* getOrRefresh(worktree);
    const now = yield* monotonicMs;
    const currentSample = entry.sample;
    if (currentSample !== undefined && now - currentSample.checkedAtMs < MAX_SAMPLE_AGE_MS) {
      return cache.get(worktree.threadId) === entry
        ? currentSample.reading
        : yield* pendingReading(entry);
    }
    if (entry.pending !== undefined) {
      yield* Deferred.await(entry.pending.done).pipe(Effect.timeoutOption(INITIAL_SAMPLE_WAIT));
    }
    const sample = entry.sample;
    return sample === undefined ||
      now - sample.checkedAtMs >= MAX_SAMPLE_AGE_MS ||
      cache.get(worktree.threadId) !== entry
      ? yield* pendingReading(entry)
      : sample.reading;
  });

  return RepoWorktreeCapacity.of({ read });
});

export const layer = Layer.effect(RepoWorktreeCapacity, make);
