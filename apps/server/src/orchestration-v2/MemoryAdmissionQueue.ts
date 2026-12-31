import {
  CommandId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { MemoryShortage } from "@t3tools/contracts/hostMemory";
import {
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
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
  const admission = yield* Effect.serviceOption(RepoConcurrencyAdmission.RepoConcurrencyAdmission);
  const due = DueHint.make();
  const permit = yield* Semaphore.make(1);
  // Runs this server already told they wait for memory; a run that stops waiting is told again.
  const told = new Set<RunId>();
  let commandSeq = 0;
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
      Effect.map(
        (result) =>
          !result.replayed &&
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
  const repairRunStillActive = (threadId: ThreadId, runId: RunId) =>
    MemoryAdmission.isActiveAdmittedRepairRun(
      (targetThreadId, targetRunId) =>
        projections.getRun(targetThreadId, targetRunId).pipe(NodeSqliteClient.inBackground),
      threadId,
      runId,
    );
  const admitQueuedRun = Effect.fn("MemoryAdmissionQueue.admitQueuedRun")(function* (
    run: OrchestrationV2Run,
    liveShortage: MemoryShortage | null,
    nowMs: number,
  ) {
    const decision = yield* MemoryAdmission.admitRepairMemoryStart({
      admission: memory,
      capExemption: run.memoryAdmission?.repair === true ? "incident" : undefined,
      liveShortage,
      isStillActive: () => repairRunStillActive(run.threadId, run.id),
    });
    if (!decision.admitted) return false;
    const { claim } = decision;
    return yield* Effect.gen(function* () {
      const committed = yield* dispatchAdmit({
        type: "run.memory-admit",
        commandId: CommandId.make(`command:memory-admit:${run.id}:${nowMs}:${++commandSeq}`),
        threadId: run.threadId,
        runId: run.id,
      });
      if (claim !== null) {
        if (committed) yield* claim.bind(run.id);
        else yield* claim.release;
      }
      return committed;
    }).pipe(Effect.onInterrupt(() => (claim === null ? Effect.void : claim.release)));
  });
  const needsDiskCheck = (run: OrchestrationV2Run) =>
    run.status === "preparing" &&
    run.workspacePreparation?.type === "worktree" &&
    Option.isSome(admission);
  const diskWait = Effect.fn("MemoryAdmissionQueue.diskWait")(function* (
    run: OrchestrationV2Run,
    blocked: Map<ProjectId, string>,
  ) {
    if (!needsDiskCheck(run) || Option.isNone(admission)) return;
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
    const message = RepoConcurrencyAdmission.formatRepoCapQueuedReason(refusal);
    blocked.set(thread.projectId, message);
    return message;
  });
  const markDiskWait = (run: OrchestrationV2Run, reason: string, nowMs: number) =>
    run.memoryAdmission?.diskFull
      ? Effect.void
      : dispatchWait({
          type: "run.memory-wait",
          disk: "wait",
          commandId: CommandId.make(`command:disk-wait:${run.id}:${nowMs}:${++commandSeq}`),
          threadId: run.threadId,
          runId: run.id,
          shortage: reason,
        }).pipe(Effect.asVoid);
  const readPage = (offset = 0) =>
    projections.getMemoryAdmissionQueue(offset).pipe(NodeSqliteClient.inBackground);
  const sweepDue = Effect.fn("MemoryAdmissionQueue.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const first = yield* readPage();
    const { waiting, admittedStarting } = first;
    const repairCandidates = first.repairCandidates ?? [
      ...waiting.filter(
        (run) => run.memoryAdmission?.repair === true && !run.memoryAdmission.diskFull,
      ),
      ...waiting.filter(
        (run) => run.memoryAdmission?.repair === true && run.memoryAdmission.diskFull === true,
      ),
      ...(first.nextRepair !== undefined &&
      first.nextRepair !== null &&
      !waiting.some((run) => run.id === first.nextRepair!.id)
        ? [first.nextRepair]
        : []),
    ];
    const pageWaitingIds = new Set(waiting.map((run) => run.id));
    const waitingIds = new Set(pageWaitingIds);
    for (const repair of repairCandidates) waitingIds.add(repair.id);
    for (const runId of told) if (!waitingIds.has(runId)) told.delete(runId);
    // A start holds the queue until an update of its own ends it. Setup scripts and resumes can
    // outlast any fixed limit; the provider's start limits, Stop or a restart end one that hangs.
    if ((waiting.length === 0 && repairCandidates.length === 0) || admittedStarting) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    if (yield* UpdateDrain.isDraining()) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    const sampleFreshShortage = () =>
      DateTime.now.pipe(
        Effect.flatMap((now) => currentShortage.refresh(DateTime.toEpochMillis(now))),
      );
    const initialShortage = yield* currentShortage(nowMs);
    const blocked = new Map<ProjectId, string>();
    const diskBlockedIds = new Set<RunId>();
    const diskClearIds = new Set<RunId>();
    let memorySampleFresh = initialShortage === null;
    const sweepHealthyPages = Effect.fnUntraced(function* () {
      let page = first;
      while (true) {
        const candidates =
          page === first && page.waiting.length === 0 && repairCandidates.length > 0
            ? repairCandidates
            : page.waiting;
        for (const next of candidates) {
          if (needsDiskCheck(next)) memorySampleFresh = false;
          const reason = yield* diskWait(next, blocked);
          if (!reason) {
            diskClearIds.add(next.id);
            if (!memorySampleFresh) {
              const refreshed = yield* sampleFreshShortage();
              memorySampleFresh = true;
              if (refreshed !== null) return refreshed;
            }
            yield* admitQueuedRun(next, null, nowMs);
            return "done" as const;
          }
          diskBlockedIds.add(next.id);
          memorySampleFresh = false;
          yield* markDiskWait(next, reason, nowMs);
        }
        if (page.nextOffset === undefined) break;
        memorySampleFresh = false;
        page = yield* readPage(page.nextOffset);
        if (page.admittedStarting) return "done" as const;
      }
      yield* due.record(readVersion, nowMs + MemoryAdmission.SHORTAGE_RECHECK_MS, nowMs);
      return "done" as const;
    });
    const healthyResult = initialShortage === null ? yield* sweepHealthyPages() : initialShortage;
    if (healthyResult === "done") return;
    let shortage = healthyResult;
    let admittedRepairRunId: RunId | undefined;
    let effectiveShortage = shortage.shortage;
    let recoveredToHealthy = false;
    if (repairCandidates.length > 0) {
      let eligibleRepair: OrchestrationV2Run | undefined;
      for (const candidate of repairCandidates) {
        if (diskBlockedIds.has(candidate.id)) continue;
        if (!diskClearIds.has(candidate.id)) {
          if (needsDiskCheck(candidate)) memorySampleFresh = false;
          const reason = yield* diskWait(candidate, blocked);
          if (reason) {
            diskBlockedIds.add(candidate.id);
            memorySampleFresh = false;
            yield* markDiskWait(candidate, reason, nowMs);
            continue;
          }
          diskClearIds.add(candidate.id);
        }
        eligibleRepair = candidate;
        break;
      }
      if (eligibleRepair !== undefined) {
        // Never judge a queued repair start against a cached shortage reading: sample memory fresh
        // and update the shared shortage cache so healthy recovery takes effect immediately.
        let liveShortage: MemoryShortage | null;
        if (memorySampleFresh) {
          liveShortage = shortage.shortage;
        } else {
          const refreshed = yield* sampleFreshShortage();
          if (refreshed !== null) shortage = refreshed;
          liveShortage = refreshed?.shortage ?? null;
          memorySampleFresh = true;
        }
        if (liveShortage !== null) effectiveShortage = liveShortage;
        else recoveredToHealthy = true;
        if (yield* admitQueuedRun(eligibleRepair, liveShortage, nowMs)) {
          if (liveShortage === null) return;
          admittedRepairRunId = eligibleRepair.id;
        }
      }
    }
    if (recoveredToHealthy) {
      yield* due.record(readVersion, nowMs, nowMs);
      return;
    }
    const toNotify = [...waiting, ...repairCandidates.filter((run) => !pageWaitingIds.has(run.id))];
    for (const run of toNotify) {
      if (
        run.id === admittedRepairRunId ||
        diskBlockedIds.has(run.id) ||
        told.has(run.id) ||
        run.memoryAdmission?.diskFull
      )
        continue;
      const committed = yield* dispatchWait({
        type: "run.memory-wait",
        commandId: CommandId.make(`command:memory-wait:${run.id}:${nowMs}:${++commandSeq}`),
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
