import {
  CommandId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as UpdateDrain from "../cloud/updateDrain.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { autoBlockedNoticeId, autoBlockedWaitKey } from "./QueuedRunOrder.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** The first wait after a try, doubled up to the maximum while the run keeps needing a route. */
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;

/** A route can start provider processes to verify funding, so few threads get one at a time. */
const ROUTING_CONCURRENCY = 4;

const settledTaskStatuses: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/**
 * Gives queued Auto messages the route they need before they can start: their account changed, or
 * ran out, after they were queued. Funding is verified outside the thread's lock, and a message
 * that finds no account keeps its place, holds no repository slot and is tried again. The chat
 * that delegated it is told once per wait.
 */
export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const due = DueHint.make();
  const permit = yield* Semaphore.make(1);
  const retries = new Map<RunId, { readonly delayMs: number; readonly atMs: number }>();
  const notices = new Map<
    string,
    { readonly parentThreadId: ThreadId; readonly messageId: MessageId } | null
  >();
  let watched: ReadonlySet<ThreadId> = new Set();

  const tellParent = Effect.fn("QueuedAutoRouteWorker.tellParent")(function* (
    run: OrchestrationV2Run,
    key: string,
  ) {
    const child = yield* projections.getThread(run.threadId);
    const parentThreadId = child.lineage.parentThreadId;
    const taskId =
      run.delegatedTaskId ??
      (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
    if (
      parentThreadId === null ||
      taskId === undefined ||
      child.lineage.relationshipToParent !== "subagent"
    ) {
      return null;
    }
    const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    });
    const task = parent.subagents.find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.childThreadId === child.id,
    );
    if (
      task === undefined ||
      settledTaskStatuses.has(task.status) ||
      task.completionDelivery?.state === "disposed" ||
      parent.thread.archivedAt !== null ||
      parent.thread.deletedAt !== null
    ) {
      return null;
    }
    const label = reportLabel(task.title?.trim() || task.prompt);
    const messageId = autoBlockedNoticeId(key);
    // The ids are the wait's own, so a restart that repeats the notice adds nothing.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:queued-auto-blocked:${key}`),
      threadId: parentThreadId,
      demandId: run.demandId ?? null,
      messageId,
      text: `Delegated task ${task.id} is still waiting to start: Auto finds no account with verified room for it. It starts by itself once an account has room, and holds no slot until then. You need to do nothing. If it cannot wait, stop it with task_cancel and delegate it again on a model you name.`,
      notification: {
        wakeEventIds: [messageId],
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: child.id },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} waits for an account with room`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return { parentThreadId, messageId };
  });

  /** A notice the parent has not read yet is wrong once the wait is over. */
  const withdrawNotice = Effect.fn("QueuedAutoRouteWorker.withdrawNotice")(function* (
    key: string,
    notice: { readonly parentThreadId: ThreadId; readonly messageId: MessageId },
  ) {
    const { runs } = yield* projections.getThreadRecords(notice.parentThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const queued = runs.find((run) => run.userMessageId === notice.messageId);
    if (queued === undefined) return;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`server:queued-auto-blocked-cancel:${key}`),
      threadId: notice.parentThreadId,
      runId: queued.id,
    });
  });

  const logged =
    (message: string, fields: Record<string, unknown>) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning(message, { ...fields, cause }).pipe(Effect.as(undefined)),
        ),
      );

  const sweepDue = Effect.fn("QueuedAutoRouteWorker.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const runs = yield* projections.getQueuedAutoRuns().pipe(NodeSqliteClient.inBackground);
    watched = new Set(runs.map((run) => run.threadId));
    const waitingIds = new Set(runs.map((run) => run.id));
    // A run that lost its new route at once waits out the delay before the next check too.
    for (const [runId, retry] of retries)
      if (!waitingIds.has(runId) && retry.atMs <= nowMs) retries.delete(runId);

    const blocked = new Map<string, OrchestrationV2Run>();
    for (const run of runs) {
      const key = autoBlockedWaitKey(run);
      if (key !== undefined) blocked.set(key, run);
    }
    for (const [key, notice] of notices) {
      if (blocked.has(key)) continue;
      notices.delete(key);
      if (notice !== null)
        yield* withdrawNotice(key, notice).pipe(
          logged("orchestration-v2.queued-auto-route.withdraw-notice-failed", { key }),
        );
    }
    // A draining server starts nothing, and its end wakes this worker.
    if (runs.length === 0 || (yield* UpdateDrain.isDraining())) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    let noticeFailed = false;
    for (const [key, run] of blocked) {
      if (notices.has(key)) continue;
      const notice = yield* tellParent(run, key).pipe(
        logged("orchestration-v2.queued-auto-route.notice-failed", {
          threadId: run.threadId,
          runId: run.id,
        }),
      );
      if (notice === undefined) noticeFailed = true;
      else notices.set(key, notice);
    }
    const needRoute = runs.filter((run) => run.queueNeedsAutoRoute === true);
    let checkFailed = false;
    yield* Effect.forEach(
      new Set(needRoute.map((run) => run.threadId)),
      (threadId) =>
        threads
          .routeQueuedRun(threadId, (runId) => (retries.get(runId)?.atMs ?? 0) <= nowMs)
          .pipe(
            Effect.map((runId) => {
              if (runId === null) return;
              const last = retries.get(runId)?.delayMs;
              const delayMs = last === undefined ? RETRY_MIN_MS : Math.min(last * 2, RETRY_MAX_MS);
              retries.set(runId, { delayMs, atMs: nowMs + delayMs });
            }),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("orchestration-v2.queued-auto-route.route-failed", {
                  threadId,
                  cause,
                }).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      checkFailed = true;
                    }),
                  ),
                ),
            ),
          ),
      { concurrency: ROUTING_CONCURRENCY, discard: true },
    );
    // A run behind a turn, or behind another message, has no retry: the change that lets it start
    // wakes this worker.
    const nextMs = Math.min(
      noticeFailed || checkFailed ? nowMs + RETRY_MIN_MS : Infinity,
      ...needRoute.map((run) => retries.get(run.id)?.atMs ?? Infinity),
    );
    yield* due.record(readVersion, nextMs, nowMs);
  });
  // A change during an older read must get its own sweep, even before the next scheduler tick.
  const sweep = permit.withPermit(sweepDue());
  return {
    /** Sweeps when a run is due for another try by now. */
    sweep,
    /** Sweeps at once, for a change to a queued Auto run or to a thread one waits on. */
    queueChanged: due.invalidate.pipe(Effect.andThen(sweep)),
    affectedBy: (event: OrchestrationV2DomainEvent) =>
      (event.type === "run.created" || event.type === "run.updated") &&
      (watched.has(event.threadId) ||
        (event.payload.status === "queued" &&
          (event.payload.queueNeedsAutoRoute === true ||
            event.payload.queueAutoBlockedAt !== undefined))),
  };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const worker = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    const sink = yield* EventSink.EventSinkV2;
    // The first sweep can finish before the subscription opens. Replay changes from before that read.
    const afterSequence = yield* sink.latestSequence().pipe(Effect.orDie);
    yield* scheduler.register("queued-auto-route", worker.sweep);
    // A sweep reads every waiting run. One pending wake covers every change since its last read.
    const wakes = yield* Queue.dropping<void>(1);
    const sweepOnWake = worker.queueChanged.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning("orchestration-v2.queued-auto-route.sweep-failed", { cause }),
      ),
    );
    yield* forkParked(Queue.take(wakes).pipe(Effect.andThen(sweepOnWake), Effect.forever));
    yield* forkParked(
      UpdateDrain.watchDraining.pipe(
        Stream.zipWithPrevious,
        Stream.filter(
          ([previous, current]) => Option.isSome(previous) && previous.value && !current,
        ),
        Stream.runForEach(() => Queue.offer(wakes, undefined)),
      ),
    );
    yield* forkParked(
      sink
        .stream({ afterSequence })
        .pipe(
          Stream.runForEachArray((events) =>
            events.some(({ event }) => worker.affectedBy(event))
              ? Queue.offer(wakes, undefined)
              : Effect.void,
          ),
        ),
    );
  }),
);
