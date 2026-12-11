import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as ProjectionStore from "./ProjectionStore.ts";
import { CONTINUE_PROMPT } from "./RestartContinuation.ts";

// Power cuts and provider outages can last most of a day; an older stop is left to the user.
export const MAX_NETWORK_FAILURE_AGE_MS = 24 * 60 * 60_000;
// Wait before each resume, counted from the failure. The first only waits for the network.
// A resumed run that fails again while the probe says online points at a flaky link or a
// provider-side outage, so later resumes back off, and after the last one the thread stays failed.
export const RESUME_DELAYS_MS = [0, 60_000, 5 * 60_000];
// The same for an overloaded provider API. Nothing tells when it has room again, so the waits grow
// until together they outlast an outage of several hours.
const OVERLOAD_RESUME_DELAYS_MS = [2, 5, 10, 20, 40, 60, 60, 60].map((minutes) => minutes * 60_000);
// Adds up to this share of the wait, so the threads one outage stopped do not return together.
const OVERLOAD_JITTER = 0.5;
// A resumed run whose agent still worked this long after it started made progress, so its failure
// starts a fresh count. How long the run lasted says nothing: a CLI can retry its API for minutes.
const PROGRESS_MS = 2 * 60_000;

const RESUME_ID = /^(network|overload)-resume:(\d+):/;

/** A number from 0 to 1 that is always the same for this text, for jitter every sweep agrees on. */
export function hashUnit(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  }
  return (hash >>> 0) / 0x1_0000_0000;
}

/** Which resume of an unbroken chain this one is, 1-based, and which delays the chain is on. */
function nextResume({
  run,
  overloaded,
  lastWorkAt,
}: ProjectionStore.ProjectionNetworkRecoveryCandidate): {
  readonly kind: "network" | "overload";
  readonly attempt: number;
} {
  const previous = RESUME_ID.exec(run.userMessageId);
  const progressed =
    run.startedAt !== null &&
    lastWorkAt !== null &&
    DateTime.toEpochMillis(lastWorkAt) - DateTime.toEpochMillis(run.startedAt) >= PROGRESS_MS;
  if (previous === null || progressed) {
    return { kind: overloaded ? "overload" : "network", attempt: 1 };
  }
  return {
    // A connection lost during an outage must not end its chain on the shorter network delays.
    kind: overloaded || previous[1] === "overload" ? "overload" : "network",
    attempt: Number(previous[2]) + 1,
  };
}

export interface NetworkRecoveryPlan {
  readonly dueAtMs: number;
  readonly command: Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" | "prepared-run.retry" }
  >;
}

/**
 * The resume for a thread a lost connection or an overloaded provider API stopped, and when it is
 * due; null to leave it.
 * `runRetries` counts the retries of the run this server already made.
 */
export function networkRecoveryPlan(
  candidate: ProjectionStore.ProjectionNetworkRecoveryCandidate,
  nowMs: number,
  runRetries = 0,
): NetworkRecoveryPlan | null {
  const { run } = candidate;
  if (run.status !== "failed" || run.completedAt === null) return null;
  const failedAtMs = DateTime.toEpochMillis(run.completedAt);
  if (nowMs - failedAtMs > MAX_NETWORK_FAILURE_AGE_MS) return null;
  if (candidate.undelivered) {
    // The agent never saw the message, so run the same run again. A retry
    // reuses the run, so the run cannot carry the count the way a resume's message does.
    const delays = candidate.overloaded ? OVERLOAD_RESUME_DELAYS_MS : RESUME_DELAYS_MS;
    const delayMs = delays[runRetries];
    if (delayMs === undefined) return null;
    const jitterMs = candidate.overloaded
      ? Math.floor(delayMs * OVERLOAD_JITTER * hashUnit(run.id))
      : 0;
    const prefix = candidate.overloaded ? "overload-retry-run" : "network-retry-run";
    return {
      dueAtMs: failedAtMs + delayMs + jitterMs,
      command: {
        type: "prepared-run.retry",
        automatic: true,
        commandId: CommandId.make(`${prefix}:${runRetries + 1}:${run.id}`),
        threadId: candidate.threadId,
        runId: run.id,
      },
    };
  }
  const { kind, attempt } = nextResume(candidate);
  const delayMs = (kind === "overload" ? OVERLOAD_RESUME_DELAYS_MS : RESUME_DELAYS_MS)[attempt - 1];
  if (delayMs === undefined) return null;
  const jitterMs =
    kind === "overload" ? Math.floor(delayMs * OVERLOAD_JITTER * hashUnit(run.id)) : 0;
  // One id per failed run: a repeated tick or a second server cannot resume it twice.
  const id = `${kind}-resume:${attempt}:${run.id}`;
  return {
    dueAtMs: failedAtMs + delayMs + jitterMs,
    command: candidate.heldQueue
      ? {
          type: "prepared-run.retry",
          automatic: true,
          commandId: CommandId.make(id),
          threadId: candidate.threadId,
          runId: run.id,
        }
      : {
          type: "message.dispatch",
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          threadId: candidate.threadId,
          // The manual resume guard: the failed run must still be the thread's latest.
          manualContinuationOfRunId: run.id,
          automaticContinuationOfRunId: run.id,
          text: CONTINUE_PROMPT,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        },
  };
}

type Projections = ProjectionStore.ProjectionStoreV2["Service"];

interface RecoveryState {
  readonly refused: Set<CommandId>;
  readonly runRetries: Map<OrchestrationV2Run["id"], number>;
}

// A refused plan and an in-place retry count belong to this server's projection store.
const recoveryStates = new WeakMap<Projections, RecoveryState>();

function stateFor(projections: Projections) {
  let state = recoveryStates.get(projections);
  if (state === undefined) {
    state = { refused: new Set(), runRetries: new Map() };
    recoveryStates.set(projections, state);
  }
  return state;
}

export const networkRecoveryPlans = Effect.fn("NetworkRecoveryPlan.list")(function* (
  projections: Projections,
  now: DateTime.Utc,
  enabled: boolean,
  threadId?: ThreadId,
) {
  if (!enabled) return [];
  const nowMs = DateTime.toEpochMillis(now);
  const candidates = yield* projections.getNetworkRecoveryCandidates({
    now,
    since: DateTime.makeUnsafe(nowMs - MAX_NETWORK_FAILURE_AGE_MS),
    ...(threadId === undefined ? {} : { threadId }),
  });
  const state = stateFor(projections);
  return candidates.flatMap((candidate) => {
    const plan = networkRecoveryPlan(candidate, nowMs, state.runRetries.get(candidate.run.id) ?? 0);
    return plan === null || state.refused.has(plan.command.commandId)
      ? []
      : [
          {
            ...plan,
            providerInstanceId: candidate.run.providerInstanceId,
            heldQueue: candidate.heldQueue === true,
            undelivered: candidate.undelivered,
          },
        ];
  });
});

export function recordNetworkRecoveryRetry(
  projections: Projections,
  runId: OrchestrationV2Run["id"],
) {
  const { runRetries } = stateFor(projections);
  runRetries.set(runId, (runRetries.get(runId) ?? 0) + 1);
}

export function recordNetworkRecoveryRefusal(projections: Projections, commandId: CommandId) {
  stateFor(projections).refused.add(commandId);
}
