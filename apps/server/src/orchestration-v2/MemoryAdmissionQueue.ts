import { CommandId, type ProjectId, type RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as UpdateDrain from "../cloud/updateDrain.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

type QueueCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "run.memory-admit" | "run.memory-wait" }
>;

// Every run the queue holds carries its admission record on each of its own updates, so the one
// that ends its start (running, waiting, failed, cancelled or cut by a restart) sweeps it too.
const affectsQueue = (event: OrchestrationV2DomainEvent) =>
  (event.type === "run.created" || event.type === "run.updated") &&
  event.payload.memoryAdmission !== undefined;

/**
 * Starts the automatic starts the orchestrator held back (restart, network and usage-limit
 * continuations): none while memory is short, then one at a time, each once the one before it
 * has started its provider session, the run that stopped first first.
 */
export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const memory = yield* MemoryAdmission.MemoryAdmission;
  const admission = yield* Effect.serviceOption(RepoConcurrencyAdmission.RepoConcurrencyAdmission);
  const due = DueHint.make();
  const permit = yield* Semaphore.make(1);
  // Runs this server already told they wait for memory; a run that stops waiting is told again.
  const told = new Set<RunId>();
  const currentShortage = MemoryAdmission.holdShortage(memory.shortage);
  /** Whether the command committed; a failure is logged and the next sweep tries again. */
  const dispatch = (command: QueueCommand) =>
    orchestrator.dispatch(command).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.memory-admission.dispatch-failed", {
          threadId: command.threadId,
          runId: command.runId,
          commandType: command.type,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
  const diskWait = Effect.fn("MemoryAdmissionQueue.diskWait")(function* (
    run: OrchestrationV2Run,
    blocked: Map<ProjectId, string>,
  ) {
    if (
      run.status !== "preparing" ||
      run.workspacePreparation?.type !== "worktree" ||
      Option.isNone(admission)
    )
      return;
    // Preparation re-reads this thread and settles a failed read. A missing thread
    // here must not prevent a sweep of every other chat on the server.
    const thread = yield* projections.getThread(run.threadId).pipe(
      NodeSqliteClient.inBackground,
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.memory-admission.thread-read-failed", {
          threadId: run.threadId,
          runId: run.id,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (!thread || (thread.worktreePath !== null && thread.branch !== null)) return;
    const reason = blocked.get(thread.projectId);
    if (reason) return reason;
    const refusal = yield* admission.value.checkDisk({
      projectId: thread.projectId,
      createsWorktree: true,
    });
    if (!refusal) return;
    const { message } = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(refusal);
    blocked.set(thread.projectId, message);
    return message;
  });
  const readPage = (offset = 0) =>
    projections.getMemoryAdmissionQueue(offset).pipe(NodeSqliteClient.inBackground);
  const sweepDue = Effect.fn("MemoryAdmissionQueue.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const first = yield* readPage();
    const { waiting, admittedStarting } = first;
    const waitingIds = new Set(waiting.map((run) => run.id));
    for (const runId of told) if (!waitingIds.has(runId)) told.delete(runId);
    // A start holds the queue until an update of its own ends it. Setup scripts and resumes can
    // outlast any fixed limit; the provider's start limits, Stop or a restart end one that hangs.
    if (waiting.length === 0 || admittedStarting) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    if (yield* UpdateDrain.isDraining()) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    const shortage = yield* currentShortage(nowMs);
    if (shortage === null) {
      const blocked = new Map<ProjectId, string>();
      let page = first;
      while (true) {
        for (const next of page.waiting) {
          const reason = yield* diskWait(next, blocked);
          if (!reason) {
            yield* dispatch({
              type: "run.memory-admit",
              commandId: CommandId.make(`command:memory-admit:${next.id}:${nowMs}`),
              threadId: next.threadId,
              runId: next.id,
            });
            return;
          }
          if (next.memoryAdmission?.diskFull) continue;
          yield* dispatch({
            type: "run.memory-wait",
            disk: "wait",
            commandId: CommandId.make(`command:disk-wait:${next.id}:${nowMs}`),
            threadId: next.threadId,
            runId: next.id,
            shortage: reason,
          });
        }
        if (page.nextOffset === undefined) break;
        page = yield* readPage(page.nextOffset);
        if (page.admittedStarting) return;
      }
      yield* due.record(readVersion, nowMs + MemoryAdmission.SHORTAGE_RECHECK_MS, nowMs);
      return;
    }
    for (const run of waiting) {
      if (told.has(run.id) || run.memoryAdmission?.diskFull) continue;
      const committed = yield* dispatch({
        type: "run.memory-wait",
        commandId: CommandId.make(`command:memory-wait:${run.id}:${nowMs}`),
        threadId: run.threadId,
        runId: run.id,
        shortage: MemoryAdmission.describeMemoryShortage(shortage.shortage),
      });
      if (committed) told.add(run.id);
    }
    yield* due.record(readVersion, shortage.readAtMs + MemoryAdmission.SHORTAGE_RECHECK_MS, nowMs);
  });
  // A change during an older read must get its own sweep, even before the next scheduler tick.
  const sweep = permit.withPermit(sweepDue());
  return {
    /** Sweeps when the last sweep left something to recheck by now. */
    sweep,
    /** Sweeps at once, for a change to the queue: a run began to wait, was admitted or started. */
    queueChanged: due.invalidate.pipe(Effect.andThen(sweep)),
  };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const queue = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    const sink = yield* EventSink.EventSinkV2;
    // The first sweep can finish before the subscription opens. Replay changes from before that read.
    const afterSequence = yield* sink.latestSequence().pipe(Effect.orDie);
    yield* scheduler.register("memory-admission", queue.sweep);
    // A sweep reads the whole queue. One pending wake covers every change since its last read.
    const wakes = yield* Queue.dropping<void>(1);
    const sweepOnWake = queue.queueChanged.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning("orchestration-v2.memory-admission.sweep-failed", { cause }),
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
            events.some(({ event }) => affectsQueue(event))
              ? Queue.offer(wakes, undefined)
              : Effect.void,
          ),
        ),
    );
  }),
);
