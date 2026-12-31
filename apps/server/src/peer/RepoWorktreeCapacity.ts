import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { timeoutProcess } from "@t3tools/shared/processDeadline";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";

const REFRESH_AFTER_MS = 15_000;
const MAX_SAMPLE_AGE_MS = 60_000;
const INITIAL_SAMPLE_WAIT = "250 millis";
const UNAVAILABLE = "worktree status unavailable";
const UNCOMMITTED = "uncommitted work";
export const UNMERGED = "unmerged commits";
/** The slot is kept because the check has not answered, not because the worktree has work. */
export const CHECK_PENDING = "worktree check pending";
/** Every reason an idle thread's worktree keeps its slot. */
export const WORKTREE_REASONS = [UNAVAILABLE, UNCOMMITTED, UNMERGED, CHECK_PENDING] as const;
/** A clean worktree whose unmerged commits end at the head of a pull request into the default branch. */
export const SUBMITTED = "submitted pull request";

/** The head commit of a pull request and the branch it merges into. */
export interface PullRequestHead {
  readonly sha: string;
  readonly baseBranch: string;
}

interface Worktree {
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly revision: string;
  readonly mergedPullRequestRepositoryKey?: string;
  /** Pull requests whose head, when it is HEAD, makes the worktree's unmerged commits submitted. */
  readonly submittedTo?: ReadonlyArray<PullRequestHead>;
}

const sameHeads = (
  a: ReadonlyArray<PullRequestHead> = [],
  b: ReadonlyArray<PullRequestHead> = [],
) =>
  a.length === b.length &&
  a.every((head, index) => head.sha === b[index]?.sha && head.baseBranch === b[index]?.baseBranch);

interface Sample {
  readonly reason: string | null;
  readonly checkedAtMs: number;
}

interface Entry {
  readonly worktree: Worktree;
  sample: Sample | undefined;
  pending: Deferred.Deferred<void> | undefined;
}

export class RepoWorktreeCapacity extends Context.Service<
  RepoWorktreeCapacity,
  { readonly read: (worktree: Worktree) => Effect.Effect<string | null> }
>()("t3/peer/RepoWorktreeCapacity") {}

const make = Effect.gen(function* () {
  const git = yield* GitWorkflowService.GitWorkflowService;
  const scope = yield* Effect.scope;
  const slots = yield* Semaphore.make(4);
  const cache = new Map<ThreadId, Entry>();
  let lastPruneMs = 0;

  // A remote with no named default branch submits nothing, so its worktree keeps its slot.
  const isSubmitted = Effect.fnUntraced(function* (
    cwd: string,
    heads: ReadonlyArray<PullRequestHead>,
  ) {
    const { commitSha } = yield* git.resolveCommit({ cwd, revision: "HEAD" });
    const atHead = heads.filter((head) => head.sha === commitSha);
    if (atHead.length === 0) return false;
    const defaultBranch = yield* git.resolveDefaultBranchName(
      cwd,
      yield* git.resolvePrimaryRemoteName(cwd),
    );
    return atHead.some((head) => head.baseBranch === defaultBranch);
  });

  const refresh = Effect.fn("RepoWorktreeCapacity.refresh")(function* (
    worktree: Worktree,
    entry: Entry,
  ) {
    const { threadId, cwd, mergedPullRequestRepositoryKey, submittedTo = [] } = worktree;
    if (cache.get(threadId) !== entry) return;
    const reason = yield* git
      .unmergedWork({
        cwd,
        remoteDefault:
          mergedPullRequestRepositoryKey === undefined ? {} : { mergedPullRequestRepositoryKey },
      })
      .pipe(
        Effect.flatMap(({ changedFileCount, unmergedCommitCount }) =>
          changedFileCount > 0
            ? Effect.succeed(UNCOMMITTED)
            : unmergedCommitCount === 0
              ? Effect.succeed(null)
              : submittedTo.length === 0
                ? Effect.succeed(UNMERGED)
                : isSubmitted(cwd, submittedTo).pipe(
                    Effect.map((submitted) => (submitted ? SUBMITTED : UNMERGED)),
                  ),
        ),
        timeoutProcess("10 seconds"),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : entry.sample?.reason === UNAVAILABLE
              ? Effect.succeed(UNAVAILABLE)
              : Effect.logWarning("Repository slot worktree check failed", {
                  threadId,
                  cause,
                }).pipe(Effect.as(UNAVAILABLE)),
        ),
      );
    if (cache.get(threadId) !== entry) return;
    const previous = entry.sample;
    entry.sample = { reason, checkedAtMs: yield* Clock.currentTimeMillis };
    if (reason === null && previous?.reason !== null) {
      yield* Effect.logDebug("Landed or released worktree holds no repository slot", { threadId });
    }
  });

  const getOrRefresh = Effect.fnUntraced(function* (worktree: Worktree) {
    const now = yield* Clock.currentTimeMillis;
    if (now - lastPruneMs >= MAX_SAMPLE_AGE_MS) {
      lastPruneMs = now;
      for (const [threadId, entry] of cache) {
        if (
          entry.pending === undefined &&
          now - (entry.sample?.checkedAtMs ?? 0) >= MAX_SAMPLE_AGE_MS
        ) {
          cache.delete(threadId);
        }
      }
    }

    const previous = cache.get(worktree.threadId);
    const entry: Entry =
      previous?.worktree.cwd === worktree.cwd &&
      previous.worktree.revision === worktree.revision &&
      previous.worktree.mergedPullRequestRepositoryKey ===
        worktree.mergedPullRequestRepositoryKey &&
      sameHeads(previous.worktree.submittedTo, worktree.submittedTo)
        ? previous
        : { worktree, sample: undefined, pending: undefined };
    cache.set(worktree.threadId, entry);
    const age = now - (entry.sample?.checkedAtMs ?? Number.NEGATIVE_INFINITY);
    if (entry.pending === undefined && age >= REFRESH_AFTER_MS) {
      const completion = Deferred.makeUnsafe<void>();
      entry.pending = completion;
      yield* refresh(worktree, entry).pipe(
        slots.withPermits(1),
        Effect.ensuring(
          Effect.sync(() => {
            entry.pending = undefined;
          }).pipe(Effect.andThen(Deferred.succeed(completion, undefined))),
        ),
        Effect.forkIn(scope, { startImmediately: true, uninterruptible: false }),
      );
    }
    return entry;
  }, Effect.uninterruptible);

  const read = Effect.fn("RepoWorktreeCapacity.read")(function* (worktree: Worktree) {
    const entry = yield* getOrRefresh(worktree);
    const now = yield* Clock.currentTimeMillis;
    const currentSample = entry.sample;
    if (currentSample !== undefined && now - currentSample.checkedAtMs < MAX_SAMPLE_AGE_MS) {
      return cache.get(worktree.threadId) === entry ? currentSample.reason : CHECK_PENDING;
    }
    if (entry.pending !== undefined) {
      yield* Deferred.await(entry.pending).pipe(Effect.timeoutOption(INITIAL_SAMPLE_WAIT));
    }
    const sample = entry.sample;
    // Unknown, expired and superseded results retain a slot while the scoped check runs.
    return sample === undefined ||
      now - sample.checkedAtMs >= MAX_SAMPLE_AGE_MS ||
      cache.get(worktree.threadId) !== entry
      ? CHECK_PENDING
      : sample.reason;
  });

  return RepoWorktreeCapacity.of({ read });
});

export const layer = Layer.effect(RepoWorktreeCapacity, make);
