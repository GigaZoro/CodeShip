import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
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
import {
  autoBlockedNoticeId,
  autoBlockedWaitKey,
  delegatedTaskIdOf,
  delegatorAwaitsTask,
  isOpenChat,
} from "./QueuedRunOrder.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** The first wait after a try, doubled up to the maximum while the chat keeps asking for the same. */
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;

/** A route can start provider processes to verify funding, so few threads get one at a time. */
const ROUTING_CONCURRENCY = 4;

/** What changes the route a waiting chat asks for, or which of its messages starts next. */
const ROUTE_CHANGES: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "thread.metadata-updated",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "thread.runtime-mode-updated",
]);

/** A chat's last try, timed from its end. `request` is unknown while its chat cannot be read. */
interface Attempt {
  readonly request: ThreadManagementService.QueuedRouteRequest | undefined;
  readonly delayMs: number;
  readonly atMs: number;
}

const currentTimeMs = Effect.map(DateTime.now, DateTime.toEpochMillis);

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
  const attempts = new Map<ThreadId, Attempt>();
  /** The chat told about each wait, or null for a wait that nobody delegated. */
  const told = new Map<string, ThreadId | null>();
  let watched: ReadonlySet<ThreadId> = new Set();
  /** The chat each untold wait still has to reach, whose opening is the time to tell it. */
  let untold = new Map<string, ThreadId>();

  /** Every waiting run, since a run behind a full page needs its turn as much as the first. */
  const readWaiting = Effect.fn("QueuedAutoRouteWorker.readWaiting")(function* () {
    const waiting: Array<OrchestrationV2Run> = [];
    for (;;) {
      const last = waiting.at(-1);
      const page = yield* projections
        .getQueuedAutoRuns(
          last && {
            after: { requestedAt: last.requestedAt, ordinal: last.ordinal, runId: last.id },
          },
        )
        .pipe(NodeSqliteClient.inBackground);
      waiting.push(...page);
      if (page.length < ProjectionStore.QUEUED_AUTO_RUNS_LIMIT) return waiting;
    }
  });

  /**
   * Tells the chat that delegated the work, once per wait. Nothing while that chat is closed. Answers
   * whether to try again soon, since the chat turned the notice down and yet awaits the task.
   */
  const tellParent = Effect.fn("QueuedAutoRouteWorker.tellParent")(function* (
    run: OrchestrationV2Run,
    key: string,
  ) {
    const child = yield* projections.getThread(run.threadId);
    const parentThreadId = child.lineage.parentThreadId;
    const taskId = delegatedTaskIdOf(child, run);
    if (parentThreadId === null || taskId === undefined) {
      told.set(key, null);
      return false;
    }
    const messageId = autoBlockedNoticeId(key);
    // Watched before it is read, and until the notice is through or not awaited any more, so a chat
    // that opens at any moment in between still wakes this worker.
    untold.set(key, parentThreadId);
    const readTask = projections
      .getThreadRecords(parentThreadId, ["subagents", "messages"], {
        subagentIds: [taskId],
        messageIds: [messageId],
      })
      .pipe(
        Effect.map(({ thread, subagents, messages }) => {
          const hasNotice = messages.some((message) => message.id === messageId);
          if (hasNotice) told.set(key, parentThreadId);
          const awaited = subagents.find(
            (task) => task.id === taskId && delegatorAwaitsTask(thread, task, child.id),
          );
          if (hasNotice || (isOpenChat(thread) && awaited === undefined)) untold.delete(key);
          return hasNotice ? undefined : awaited;
        }),
      );
    const task = yield* readTask;
    if (task === undefined) return false;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const { storedEvents } = yield* orchestrator.dispatch({
      type: "message.dispatch",
      // A notice the chat turned down is sent again later, which an equal id would not do.
      commandId: CommandId.make(`server:queued-auto-blocked:${key}:${yield* currentTimeMs}`),
      threadId: parentThreadId,
      demandId: run.demandId ?? null,
      messageId,
      text: `Delegated task ${task.id} is waiting for an account: Auto finds none with verified room for its next message. It goes on by itself once an account has room, and holds no slot until then. You need to do nothing. If it cannot wait, stop it with task_cancel and delegate it again on a model you name.`,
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
    const delivered = storedEvents.some(
      ({ event }) => event.type === "message.updated" && event.payload.id === messageId,
    );
    if (delivered) {
      told.set(key, parentThreadId);
      untold.delete(key);
      return false;
    }
    // It closed, or stopped awaiting the task, meanwhile. If it opened again since, the event of
    // that may have passed before this worker watched it.
    return (yield* readTask) !== undefined;
  });

  /** A notice the parent has not read yet is wrong once the wait is over. */
  const withdrawNotice = Effect.fn("QueuedAutoRouteWorker.withdrawNotice")(function* (
    key: string,
    parentThreadId: ThreadId,
  ) {
    const { runs } = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const queued = runs.find((run) => run.userMessageId === autoBlockedNoticeId(key));
    if (queued === undefined) return;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`server:queued-auto-blocked-cancel:${key}`),
      threadId: parentThreadId,
      runId: queued.id,
    });
  });

  /** Whether it worked. A failure is logged, and leaves the rest of the sweep to go on. */
  const succeeds =
    (message: string, fields: Record<string, unknown>) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.as(true),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning(message, { ...fields, cause }).pipe(Effect.as(false)),
        ),
      );

  /**
   * Asks for a route for the chat's next message, unless the same question waits out its delay. A
   * failed check waits like a refused one, or every change in the queue would repeat it at once. A
   * failure before the question is known waits too, whatever the chat asked the last time.
   */
  const tryRoute = Effect.fn("QueuedAutoRouteWorker.tryRoute")(function* (threadId: ThreadId) {
    const last = attempts.get(threadId);
    const waits = last !== undefined && last.atMs > (yield* currentTimeMs);
    if (waits && last.request === undefined) return;
    const asked: { request?: ThreadManagementService.QueuedRouteRequest } = {};
    const succeeded = yield* threads
      .routeQueuedRun(threadId, (request) => {
        if (waits && Equal.equals(request, last.request)) return false;
        asked.request = request;
        return true;
      })
      .pipe(succeeds("orchestration-v2.queued-auto-route.route-failed", { threadId }));
    if (succeeded && asked.request === undefined) {
      // Its next message is behind a turn or another message, whose end wakes this worker.
      if (!waits) attempts.delete(threadId);
      return;
    }
    const sameRequest =
      last !== undefined &&
      (asked.request === undefined ||
        last.request === undefined ||
        Equal.equals(asked.request, last.request));
    const delayMs = sameRequest ? Math.min(last.delayMs * 2, RETRY_MAX_MS) : RETRY_MIN_MS;
    attempts.set(threadId, {
      request: asked.request,
      delayMs,
      atMs: (yield* currentTimeMs) + delayMs,
    });
  });

  const sweepDue = Effect.fn("QueuedAutoRouteWorker.sweep")(function* () {
    const startedMs = yield* currentTimeMs;
    if (yield* due.isIdle(startedMs)) return;
    const readVersion = yield* due.version;
    const runs = yield* readWaiting();
    watched = new Set(runs.map((run) => run.threadId));
    untold = new Map();
    // A chat that loses its new route at once waits out the delay before the next check too.
    for (const [threadId, attempt] of attempts)
      if (!watched.has(threadId) && attempt.atMs <= startedMs) attempts.delete(threadId);

    const blocked = new Map<string, OrchestrationV2Run>();
    for (const run of runs) {
      const key = autoBlockedWaitKey(run);
      if (key !== undefined) blocked.set(key, run);
    }
    for (const [key, parentThreadId] of told) {
      if (blocked.has(key)) continue;
      told.delete(key);
      if (parentThreadId !== null)
        yield* withdrawNotice(key, parentThreadId).pipe(
          succeeds("orchestration-v2.queued-auto-route.withdraw-notice-failed", { key }),
        );
    }
    // A draining server starts nothing, and its end wakes this worker.
    if (runs.length === 0 || (yield* UpdateDrain.isDraining())) {
      yield* due.record(readVersion, Infinity, startedMs);
      return;
    }
    let noticeDue = false;
    for (const [key, run] of blocked) {
      if (told.has(key)) continue;
      const succeeded = yield* tellParent(run, key).pipe(
        Effect.tap((again) =>
          Effect.sync(() => {
            noticeDue ||= again;
          }),
        ),
        succeeds("orchestration-v2.queued-auto-route.notice-failed", {
          threadId: run.threadId,
          runId: run.id,
        }),
      );
      noticeDue ||= !succeeded;
    }
    const needRoute = new Set(
      runs.filter((run) => run.queueNeedsAutoRoute === true).map((run) => run.threadId),
    );
    yield* Effect.forEach(needRoute, tryRoute, {
      concurrency: ROUTING_CONCURRENCY,
      discard: true,
    });
    const endedMs = yield* currentTimeMs;
    const nextMs = Math.min(
      noticeDue ? endedMs + RETRY_MIN_MS : Infinity,
      ...Array.from(needRoute, (threadId) => attempts.get(threadId)?.atMs ?? Infinity),
    );
    yield* due.record(readVersion, nextMs, endedMs);
  });
  // A change during an older read must get its own sweep, even before the next scheduler tick.
  const sweep = permit.withPermit(sweepDue());
  return {
    /** Sweeps when a chat is due for another try by now. */
    sweep,
    /** Sweeps at once, for a change to a queued Auto run or to a thread one waits on. */
    queueChanged: due.invalidate.pipe(Effect.andThen(sweep)),
    affectedBy: (event: OrchestrationV2DomainEvent) =>
      (watched.has(event.threadId) && ROUTE_CHANGES.has(event.type)) ||
      ((event.type === "run.created" || event.type === "run.updated") &&
        event.payload.status === "queued" &&
        (event.payload.queueNeedsAutoRoute === true ||
          event.payload.queueAutoBlockedAt !== undefined)) ||
      ("settledOverride" in event.payload &&
        isOpenChat(event.payload) &&
        [...untold.values()].includes(event.threadId)),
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
