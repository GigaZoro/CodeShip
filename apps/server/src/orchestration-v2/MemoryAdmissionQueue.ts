import { CommandId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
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
// Terminal runs without `memoryAdmission` also wake the queue so a queued repair can claim the
// repair slot immediately when a prior repair finishes while memory stays in the reserve.
const affectsQueue = (event: OrchestrationV2DomainEvent) =>
  (event.type === "run.created" && event.payload.memoryAdmission !== undefined) ||
  (event.type === "run.updated" &&
    (event.payload.memoryAdmission !== undefined ||
      isOrchestrationV2TerminalRunStatus(event.payload.status)));

/**
 * Starts the automatic starts the orchestrator held back (restart, network and usage-limit
 * continuations): none while memory is short, then one at a time, each once the one before it
 * has started its provider session, the run that stopped first first.
 */
export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const memory = yield* MemoryAdmission.MemoryAdmission;
  const due = DueHint.make();
  const permit = yield* Semaphore.make(1);
  // Runs this server already told they wait for memory; a run that stops waiting is told again.
  const told = new Set<RunId>();
  const currentShortage = MemoryAdmission.holdShortage(memory.shortage);
  /** Whether the wait notification committed; a failure is logged and retried on the next sweep. */
  const dispatchWait = (command: Extract<QueueCommand, { readonly type: "run.memory-wait" }>) =>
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
  /** Whether run.memory-admit actually stored an admission update rather than returning empty. */
  const dispatchAdmit = (command: Extract<QueueCommand, { readonly type: "run.memory-admit" }>) =>
    orchestrator.dispatch(command).pipe(
      Effect.map((result) =>
        result.storedEvents.some(
          ({ event }) =>
            event.type === "run.updated" &&
            event.runId === command.runId &&
            event.payload.memoryAdmission?.admittedAt !== undefined,
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.memory-admission.dispatch-failed", {
          threadId: command.threadId,
          runId: command.runId,
          commandType: command.type,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
  const sweepDue = Effect.fn("MemoryAdmissionQueue.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const {
      waiting,
      nextRepair = null,
      admittedStarting,
    } = yield* projections.getMemoryAdmissionQueue().pipe(NodeSqliteClient.inBackground);
    const repairRun =
      nextRepair ?? waiting.find((run) => run.memoryAdmission?.repair === true) ?? null;
    const waitingIds = new Set(waiting.map((run) => run.id));
    if (repairRun !== null) waitingIds.add(repairRun.id);
    for (const runId of told) if (!waitingIds.has(runId)) told.delete(runId);
    const [next] = waiting;
    // A start holds the queue until an update of its own ends it. Setup scripts and resumes can
    // outlast any fixed limit; the provider's start limits, Stop or a restart end one that hangs.
    if ((next === undefined && repairRun === null) || admittedStarting) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    if (yield* UpdateDrain.isDraining()) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    const repairStillActive = (id: string) =>
      MemoryAdmission.isActiveRepairThread(projections.getThreadShell, ThreadId.make(id));
    const shortage = yield* currentShortage(nowMs);
    if (shortage === null) {
      const target = next ?? repairRun!;
      const repairDecision =
        target.memoryAdmission?.repair === true
          ? yield* MemoryAdmission.admitRepairMemoryStart({
              admission: memory,
              capExemption: "incident",
              liveShortage: null,
              isStillActive: repairStillActive,
            })
          : null;
      const claim = repairDecision?.admitted ? repairDecision.claim : null;
      const committed = yield* dispatchAdmit({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:memory-admit:${target.id}:${nowMs}`),
        threadId: target.threadId,
        runId: target.id,
      });
      if (claim !== null) {
        if (committed) yield* claim.bind(target.threadId);
        else yield* claim.release;
      }
      return;
    }
    let admittedRepairRunId: RunId | undefined;
    let effectiveShortage = shortage.shortage;
    if (repairRun !== null) {
      // Never judge a queued repair start against a cached shortage reading: sample memory fresh
      // so a drop below the hard floor immediately blocks admission.
      const liveShortage = yield* memory.shortage;
      if (liveShortage === null) {
        const decision = yield* MemoryAdmission.admitRepairMemoryStart({
          admission: memory,
          capExemption: "incident",
          liveShortage: null,
          isStillActive: repairStillActive,
        });
        if (decision.admitted) {
          const committed = yield* dispatchAdmit({
            type: "run.memory-admit",
            commandId: CommandId.make(`command:memory-admit:${repairRun.id}:${nowMs}`),
            threadId: repairRun.threadId,
            runId: repairRun.id,
          });
          if (decision.claim !== null) {
            if (committed) yield* decision.claim.bind(repairRun.threadId);
            else yield* decision.claim.release;
          }
          if (committed) return;
        }
      } else {
        effectiveShortage = liveShortage;
        if (!MemoryAdmission.isBelowMemoryHardFloor(liveShortage)) {
          const decision = yield* MemoryAdmission.admitRepairMemoryStart({
            admission: memory,
            capExemption: "incident",
            liveShortage,
            isStillActive: repairStillActive,
          });
          if (decision.admitted) {
            const committed = yield* dispatchAdmit({
              type: "run.memory-admit",
              commandId: CommandId.make(`command:memory-admit:${repairRun.id}:${nowMs}`),
              threadId: repairRun.threadId,
              runId: repairRun.id,
            });
            if (decision.claim !== null) {
              if (committed) yield* decision.claim.bind(repairRun.threadId);
              else yield* decision.claim.release;
            }
            if (committed) admittedRepairRunId = repairRun.id;
          }
        }
      }
    }
    const toNotify =
      repairRun !== null && !waiting.some((run) => run.id === repairRun.id)
        ? [...waiting, repairRun]
        : waiting;
    for (const run of toNotify) {
      if (run.id === admittedRepairRunId || told.has(run.id)) continue;
      const committed = yield* dispatchWait({
        type: "run.memory-wait",
        commandId: CommandId.make(`command:memory-wait:${run.id}:${nowMs}`),
        threadId: run.threadId,
        runId: run.id,
        shortage: MemoryAdmission.describeMemoryShortage(effectiveShortage),
      });
      if (committed) told.add(run.id);
    }
    if (admittedRepairRunId === undefined) {
      yield* due.record(
        readVersion,
        shortage.readAtMs + MemoryAdmission.SHORTAGE_RECHECK_MS,
        nowMs,
      );
    }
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
