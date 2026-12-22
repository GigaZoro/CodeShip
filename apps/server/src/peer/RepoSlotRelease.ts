import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { RUN_HOLDER_REASONS } from "./MachinePlacement.ts";
import type { RepoConcurrencyDecision } from "./RepoConcurrencyAdmission.ts";
import { isNonImplementationThread } from "./ThreadIntent.ts";

// A run waiting on a person still holds its slot, so only leaving these statuses frees one.
const UNFINISHED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const FINISHED_TASK_STATUSES: ReadonlySet<OrchestrationV2Subagent["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/**
 * Releases remembered per thread, to tell whether one was signalled for a holder. Far more than
 * the threads that end a turn between a refusal and the resync after it.
 */
const RELEASES_REMEMBERED = 1024;

/**
 * The thread an event may free a repository slot from: its turn ended, its landing or check
 * command finished, or it was archived, deleted or settled. `needsThreadLookup` marks a run's
 * thread, which a plan or review chat may own and which holds no slot.
 */
export function releasedThreadOf(
  event: OrchestrationV2DomainEvent,
): { readonly threadId: ThreadId; readonly needsThreadLookup: boolean } | undefined {
  switch (event.type) {
    case "run.created":
    case "run.updated":
      return UNFINISHED_RUN_STATUSES.has(event.payload.status)
        ? undefined
        : { threadId: event.payload.threadId, needsThreadLookup: true };
    case "subagent.updated":
      return event.payload.command !== undefined && FINISHED_TASK_STATUSES.has(event.payload.status)
        ? { threadId: event.payload.threadId, needsThreadLookup: false }
        : undefined;
    case "thread.archived":
    case "thread.deleted":
    case "thread.settled":
      return isNonImplementationThread(event.payload)
        ? undefined
        : { threadId: event.payload.id, needsThreadLookup: false };
    default:
      return undefined;
  }
}

/**
 * Hands a freed implementation slot to whoever waits for one when it frees, instead of at their
 * next timed look. Every waiter looks again from current state on each release, so a lost or
 * duplicated signal costs at most one resync interval, never a double admission: admission still
 * decides under its repository lock.
 */
export class RepoSlotRelease extends Context.Service<
  RepoSlotRelease,
  {
    /** Records that the thread may have freed a slot and wakes every waiter. */
    readonly signal: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Counts releases so far. A waiter reads it before its check and again once its wait is
     * recorded: a change means a slot freed meanwhile, which it would otherwise miss.
     */
    readonly epoch: Effect.Effect<number>;
    /** Whether a release of the thread was signalled after `epoch` was read. */
    readonly releasedSince: (threadId: ThreadId, epoch: number) => Effect.Effect<boolean>;
    /** One element per burst of releases: a waiter busy looking sees the next burst once. */
    readonly releases: Stream.Stream<void>;
  }
>()("t3/peer/RepoSlotRelease") {}

export const make = Effect.gen(function* () {
  const pubsub = yield* PubSub.sliding<void>(1);
  let epoch = 0;
  // Insertion order is release order, so the first entry is the oldest.
  const lastReleaseOf = new Map<ThreadId, number>();
  let forgottenThrough = 0;
  return RepoSlotRelease.of({
    signal: Effect.fn("RepoSlotRelease.signal")((threadId: ThreadId) =>
      Effect.suspend(() => {
        epoch += 1;
        lastReleaseOf.delete(threadId);
        lastReleaseOf.set(threadId, epoch);
        if (lastReleaseOf.size > RELEASES_REMEMBERED) {
          const [oldest, at] = lastReleaseOf.entries().next().value!;
          lastReleaseOf.delete(oldest);
          forgottenThrough = at;
        }
        return PubSub.publish(pubsub, undefined);
      }).pipe(Effect.asVoid),
    ),
    epoch: Effect.sync(() => epoch),
    // A thread forgotten since then may have been released: answer yes rather than claim a miss.
    releasedSince: Effect.fn("RepoSlotRelease.releasedSince")((threadId: ThreadId, since: number) =>
      Effect.sync(() => (lastReleaseOf.get(threadId) ?? 0) > since || forgottenThrough > since),
    ),
    releases: Stream.fromPubSub(pubsub),
  });
});

export const layer = Layer.effect(RepoSlotRelease, make);

/**
 * Why a waiter refused at its last look was admitted by its resync rather than by a release.
 * `run_ended` and `thread_closed` are the causes a release covers: one of them on a resync
 * admission means its signal never came or never woke the waiter.
 */
export type BackstopCause =
  | "resources_freed"
  | "gate_cleared"
  | "limit_raised"
  | "thread_closed"
  | "run_ended"
  | "local_release"
  | "peer_release"
  | "unknown";

export const EVENT_COVERED_CAUSES: ReadonlySet<BackstopCause> = new Set([
  "thread_closed",
  "run_ended",
]);

type Holders = NonNullable<RepoConcurrencyDecision["breakdown"][number]["holders"]>;

const localEntryOf = (decision: RepoConcurrencyDecision) =>
  decision.breakdown.find((entry) => entry.environmentId === "local");

const peerCountOf = (decision: RepoConcurrencyDecision) =>
  decision.breakdown
    .filter((entry) => entry.environmentId !== "local")
    .reduce((sum, entry) => sum + entry.count, 0);

/**
 * Judges a resync admission against the refusal before it. `closedThreadIds` are the refusal's
 * local holders that are archived, deleted, settled or gone now. The returned threads are the
 * holders whose leaving the cause names, which a release should have been signalled for.
 */
export function backstopCause(input: {
  readonly refused: RepoConcurrencyDecision;
  readonly admitted: RepoConcurrencyDecision;
  readonly closedThreadIds: ReadonlySet<ThreadId>;
}): { readonly cause: BackstopCause; readonly threadIds: ReadonlyArray<ThreadId> } {
  const { refused, admitted, closedThreadIds } = input;
  if (refused.diskShortage !== undefined || refused.memoryShortage !== undefined) {
    return { cause: "resources_freed", threadIds: [] };
  }
  if (refused.gateFailure !== undefined) return { cause: "gate_cleared", threadIds: [] };
  if (admitted.limit > refused.limit) return { cause: "limit_raised", threadIds: [] };
  const before: Holders = localEntryOf(refused)?.holders ?? [];
  const now = new Map((localEntryOf(admitted)?.holders ?? []).map((h) => [h.threadId, h]));
  const closed = before.filter((holder) => closedThreadIds.has(holder.threadId));
  if (closed.length > 0) {
    return { cause: "thread_closed", threadIds: closed.map((holder) => holder.threadId) };
  }
  const ended = before.filter((holder) => {
    if (!RUN_HOLDER_REASONS.has(holder.reason)) return false;
    const after = now.get(holder.threadId);
    return after === undefined || !RUN_HOLDER_REASONS.has(after.reason);
  });
  if (ended.length > 0) {
    return { cause: "run_ended", threadIds: ended.map((holder) => holder.threadId) };
  }
  if ((localEntryOf(admitted)?.count ?? 0) < (localEntryOf(refused)?.count ?? 0)) {
    return { cause: "local_release", threadIds: [] };
  }
  if (peerCountOf(admitted) < peerCountOf(refused)) return { cause: "peer_release", threadIds: [] };
  return { cause: "unknown", threadIds: [] };
}
