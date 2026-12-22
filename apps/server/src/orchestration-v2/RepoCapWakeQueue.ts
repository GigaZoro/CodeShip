import {
  CommandId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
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
import { LANDING_UNIT_MAX_DEPTH } from "../peer/LandCommand.ts";
import { isLiveImplementationThread } from "../peer/MachinePlacement.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoSlotRelease from "../peer/RepoSlotRelease.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import { isActiveRun } from "./ThreadManagementService.ts";

/**
 * How long a full repository waits before the queue looks again. A slot frees when a thread's turn
 * ends, lands or is settled, which a slot release wakes the queue on, but a thread can also leave
 * the count without an event of its own (its worktree merged elsewhere), so the queue never trusts
 * events alone.
 */
const REPO_CAP_RECHECK_MS = 30_000;

/**
 * How long a send waits before another try after its thread could not start it (a usage limit, a
 * mode above this server's ceiling). Each try is a command with a receipt, and those states end in
 * minutes or hours, so the 30 s recheck would only fill the receipts.
 */
const REPO_CAP_BLOCKED_RETRY_MS = 5 * 60_000;

const isHeldByRepoCap = (run: OrchestrationV2Run) => run.queueHeldByRepoCap === true;

type HeldMessages = ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>;

/** A send joining the held line or changing in it; a slot freeing reaches the queue as a release. */
const changesHeldLine = (event: OrchestrationV2DomainEvent) =>
  (event.type === "run.created" || event.type === "run.updated") && isHeldByRepoCap(event.payload);

/**
 * Starts the messages agents sent to idle implementation threads while their repository was at
 * its cap. Each waits, held, on its thread; this queue admits them oldest first, each through the
 * same reservation a fresh wake takes. A thread that already holds a slot needs room only among
 * the running ones, so idle holders cannot keep each other waiting.
 */
export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  // Optional like every other caller: without it nothing counts threads, so nothing is capped.
  const admission = yield* Effect.serviceOption(RepoConcurrencyAdmission.RepoConcurrencyAdmission);
  const due = DueHint.make();
  const permit = yield* Semaphore.make(1);
  // Whether the last sweep left sends waiting: only then does a slot freeing matter to wake for.
  let waiting = false;
  let attempts = 0;
  const blockedUntilMs = new Map<RunId, number>();

  const threadRuns = (threadId: ThreadId) =>
    projections.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.map(({ runs }) => runs),
      NodeSqliteClient.inBackground,
    );

  /**
   * Whether the run left the line. A run the thread cannot start yet (a usage limit, a mode above
   * this server's ceiling) stays held, and the next sweep looks again.
   */
  const admit = Effect.fn("RepoCapWakeQueue.admit")(function* (
    run: OrchestrationV2Run,
    nowMs: number,
  ) {
    return yield* Effect.gen(function* () {
      const dispatched = yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${run.id}:${nowMs}:${++attempts}`),
        threadId: run.threadId,
        runId: run.id,
      });
      const runsAfter = yield* threadRuns(run.threadId);
      const lifted =
        dispatched.repoCapAdmitted === true ||
        runsAfter.some(isActiveRun) ||
        !runsAfter.some(
          (candidate) => candidate.id === run.id && candidate.queueHeldByRepoCap === true,
        );
      if (lifted) blockedUntilMs.delete(run.id);
      else if (dispatched.deferredByUpdateDrain !== true && !(yield* UpdateDrain.isDraining())) {
        blockedUntilMs.set(run.id, nowMs + REPO_CAP_BLOCKED_RETRY_MS);
      }
      return {
        lifted,
        // A lifted hold may leave the send queued behind other work, such as a worktree's setup.
        started: runsAfter.some(isActiveRun),
        threadStillHasHeld: runsAfter.some(isHeldByRepoCap),
      };
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logError("orchestration-v2.repo-cap-queue.dispatch-failed", {
            threadId: run.threadId,
            runId: run.id,
            cause,
          }).pipe(Effect.as({ lifted: false, started: false, threadStillHasHeld: true })),
      ),
    );
  });

  /** The thread that sent a held run's message, which the gates judge that run by. */
  const sendersOf = (messages: HeldMessages, run: OrchestrationV2Run) => {
    const senderThreadId = messages.get(run.userMessageId)?.senderThreadId;
    return senderThreadId === undefined ? [] : [senderThreadId];
  };

  /** A linked environment's thread sent it, judged there to drain the landing buffer. */
  const linkedSenderDrains = (messages: HeldMessages, run: OrchestrationV2Run) =>
    messages.get(run.userMessageId)?.linkedSender?.drains === true;

  const firstFromDrainSender = Effect.fn("RepoCapWakeQueue.firstFromDrainSender")(function* (
    messages: HeldMessages,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    // One lookup per sender, however many sends it has waiting.
    const checked = new Set<ThreadId>();
    for (const run of runs) {
      if (linkedSenderDrains(messages, run)) return run;
      const [senderThreadId] = sendersOf(messages, run);
      if (senderThreadId === undefined || checked.has(senderThreadId)) continue;
      checked.add(senderThreadId);
      const drains = yield* projections.hasDrainSender([senderThreadId]).pipe(
        Effect.orElseSucceed(() => false),
        NodeSqliteClient.inBackground,
      );
      if (drains) return run;
    }
    return undefined;
  });

  /**
   * The chats that may land a ready change, the one it lands through first, as
   * getThreadsAwaitingLanding's landing units have it: up its delegated-child links to live
   * implementation chats in the same project, which land it by running the landing in its checkout.
   * A chat without a checkout of its own may work in any repository, so it lands its own change.
   */
  const landingChainOf = Effect.fn("RepoCapWakeQueue.landingChainOf")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* projections.findThread(threadId).pipe(NodeSqliteClient.inBackground);
    if (thread === null) return [threadId];
    const chain: Array<ThreadId> = [thread.id];
    let head: OrchestrationV2AppThread = thread;
    for (let depth = 0; depth < LANDING_UNIT_MAX_DEPTH; depth++) {
      const parentThreadId = head.lineage?.parentThreadId;
      if (
        head.lineage?.relationshipToParent !== "subagent" ||
        parentThreadId == null ||
        head.worktreePath === null
      ) {
        break;
      }
      // An unreadable parent ends the chain where it is: the chats below still land the change.
      const parent = yield* projections.findThread(parentThreadId).pipe(
        NodeSqliteClient.inBackground,
        Effect.tapError((cause) =>
          Effect.logWarning("orchestration-v2.repo-cap-queue.chat-read-failed", {
            threadId: parentThreadId,
            cause,
          }),
        ),
        Effect.orElseSucceed(() => null),
      );
      if (
        parent === null ||
        parent.projectId !== head.projectId ||
        !isLiveImplementationThread(parent)
      ) {
        break;
      }
      head = parent;
      chain.unshift(head.id);
    }
    return chain;
  });

  const projectOf = (threadId: ThreadId) =>
    projections.getThread(threadId).pipe(
      Effect.map((thread) => (thread === null ? null : thread.projectId)),
      NodeSqliteClient.inBackground,
    );

  /** `backstop` is the timed recheck; `event` a sweep a change to the line or a release asked for. */
  const sweepDue = Effect.fn("RepoCapWakeQueue.sweep")(function* (
    trigger: "event" | "backstop",
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    let page = yield* projections
      .getRepoCapHeldRuns({ limit: ProjectionStore.REPO_CAP_HELD_RUNS_LIMIT })
      .pipe(NodeSqliteClient.inBackground);
    if (page.length === 0) {
      blockedUntilMs.clear();
      waiting = false;
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    waiting = true;
    // A held send is a start like any other: a draining server starts none, and its end wakes us.
    if (yield* UpdateDrain.isDraining()) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    // Once a repository at its cap refuses its oldest send, later ones for it wait behind that one.
    // A gate refusal holds back only that send: a later one may need no new seat, or clear the gate.
    // Keyed by the repository keys the thread works under, which another project's checkout can
    // share and a worktree of another repository does not.
    const refused = new Set<string>();
    // A refused chat that holds no slot waits for one to free. Only chats that already hold one may
    // start past it: they are what frees slots.
    const slotHoldersOnly = new Set<string>();
    // Once a thread's oldest held send is seen in this sweep, later sends on it wait behind it.
    const seenThreads = new Set<ThreadId>();
    const seenHeldIds = new Set<RunId>();
    let stillWaiting = false;
    let drainedMidSweep = false;
    const considered = new Set<RunId>();
    // Whether each chat a landing chain judged started a send; a started send may not be the one
    // first seen held, so a later chain asks the chat, not its runs.
    const landingChatStarted = new Map<ThreadId, boolean>();
    // Answers whether the chat started a send, so a landing chain can try the next one down.
    const consider = Effect.fn("RepoCapWakeQueue.consider")(function* (
      run: OrchestrationV2Run,
      landsReadyChange = false,
    ) {
      considered.add(run.id);
      seenHeldIds.add(run.id);
      // A drain that began mid-sweep starts nothing; its end wakes the queue.
      if (yield* UpdateDrain.isDraining()) {
        stillWaiting = true;
        drainedMidSweep = true;
        return false;
      }
      const projectId = yield* projectOf(run.threadId);
      if (projectId === null) return false;
      const repository = Option.isNone(admission)
        ? projectId
        : yield* admission.value.repositoryOf({ projectId, wakeThreadId: run.threadId });
      if (refused.has(repository) || seenThreads.has(run.threadId)) {
        stillWaiting = true;
        return false;
      }
      seenThreads.add(run.threadId);
      const runs = yield* threadRuns(run.threadId);
      // A thread that is busy again takes nothing new; its run ending wakes the queue.
      if (runs.some(isActiveRun)) {
        stillWaiting = true;
        return false;
      }
      const messages = yield* projections
        .getMessagesById(
          run.threadId,
          runs.filter((candidate) => candidate.status === "queued").map((r) => r.userMessageId),
        )
        .pipe(NodeSqliteClient.inBackground);
      // The order the thread starts them in, so the run judged is the run started.
      const held = queuedRunsInDeliveryOrder({ runs, messages: [...messages.values()] }).filter(
        isHeldByRepoCap,
      );
      const isBackingOff = (candidate: OrchestrationV2Run) =>
        (blockedUntilMs.get(candidate.id) ?? 0) > nowMs;
      // On a chat with a change ready to land, the send that lands it goes ahead of its others.
      const drain = landsReadyChange
        ? yield* firstFromDrainSender(
            messages,
            held.filter((candidate) => !isBackingOff(candidate)),
          )
        : undefined;
      const head = drain ?? held[0];
      if (head === undefined || isBackingOff(head)) {
        stillWaiting = true;
        return false;
      }
      if (Option.isNone(admission)) {
        const admitted = yield* admit(head, nowMs);
        if (!admitted.lifted || admitted.threadStillHasHeld) stillWaiting = true;
        return admitted.started;
      }
      const reserve = (target: OrchestrationV2Run) =>
        admission.value.withReservation(
          {
            projectId,
            wakeThreadId: target.threadId,
            senderThreadIds: sendersOf(messages, target),
            ...(linkedSenderDrains(messages, target) ? { linkedSenderDrains: true } : {}),
            ...(slotHoldersOnly.has(repository) ? { slotHolderOnly: true } : {}),
            waiter: `repo-cap-wake:${target.id}`,
            trigger,
          },
          () => admit(target, nowMs),
        );
      let result = yield* reserve(head);
      const gate = result.admitted ? undefined : result.decision.gateFailure;
      if (gate === "main_red" && drain === undefined) {
        // Rework waiting behind other messages on this thread still gets to clear the gate.
        const rework = yield* firstFromDrainSender(
          messages,
          held.slice(1).filter((candidate) => !isBackingOff(candidate)),
        );
        if (rework !== undefined) result = yield* reserve(rework);
      }
      if (!result.admitted) {
        if (result.decision.gateFailure === undefined) {
          (result.decision.takesNewSlot === true ? slotHoldersOnly : refused).add(repository);
        }
        stillWaiting = true;
        return false;
      }
      if (!result.value.lifted || result.value.threadStillHasHeld) stillWaiting = true;
      return result.value.started;
    });
    // A change ready to land goes first, longest ready first: its send lands it, freeing its seat.
    const awaitingLanding = yield* projections.getThreadsAwaitingLanding.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("orchestration-v2.repo-cap-queue.awaiting-landing-read-failed", {
          cause,
        }),
      ),
      Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
      NodeSqliteClient.inBackground,
    );
    // Each ready change's send waits on the chat it lands through, read wherever it sits in line.
    // A chat whose read fails keeps its place in line instead of holding up the rest.
    const skipUnreadable =
      (threadId: ThreadId) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("orchestration-v2.repo-cap-queue.chat-read-failed", {
              threadId,
              cause,
            }),
          ),
          Effect.orElseSucceed(() => undefined),
        );
    const considerReadable = (run: OrchestrationV2Run, landsReadyChange = false) =>
      consider(run, landsReadyChange).pipe(
        skipUnreadable(run.threadId),
        Effect.map((started) => {
          if (started === undefined) stillWaiting = true;
          return started === true;
        }),
      );
    // The send of the chat a change lands through goes first, else the closest one below it waiting
    // or the next one down when that one cannot start.
    const landingChains: Array<ReadonlyArray<ThreadId>> = [];
    for (const threadId of awaitingLanding) {
      const chain = yield* landingChainOf(threadId).pipe(skipUnreadable(threadId));
      if (chain !== undefined) landingChains.push(chain);
    }
    for (const chain of landingChains) {
      if (drainedMidSweep) break;
      for (const threadId of chain) {
        const judged = landingChatStarted.get(threadId);
        if (judged === true) break;
        if (judged === false) continue;
        const runs = yield* threadRuns(threadId).pipe(skipUnreadable(threadId));
        const held = runs?.find(isHeldByRepoCap);
        if (held === undefined) continue;
        const started = yield* considerReadable(held, true);
        landingChatStarted.set(threadId, started);
        if (started) break;
      }
    }
    while (!drainedMidSweep && page.length > 0) {
      for (const run of page) {
        if (drainedMidSweep) break;
        if (!considered.has(run.id)) yield* considerReadable(run);
      }
      if (drainedMidSweep || page.length < ProjectionStore.REPO_CAP_HELD_RUNS_LIMIT) break;
      const last = page.at(-1)!;
      page = yield* projections
        .getRepoCapHeldRuns({
          limit: ProjectionStore.REPO_CAP_HELD_RUNS_LIMIT,
          after: { requestedAt: last.requestedAt, ordinal: last.ordinal, runId: last.id },
        })
        .pipe(NodeSqliteClient.inBackground);
    }
    if (!drainedMidSweep) {
      for (const runId of blockedUntilMs.keys()) {
        if (!seenHeldIds.has(runId)) blockedUntilMs.delete(runId);
      }
    }
    waiting = stillWaiting;
    yield* due.record(
      readVersion,
      stillWaiting && !drainedMidSweep ? nowMs + REPO_CAP_RECHECK_MS : Infinity,
      nowMs,
    );
  });
  // A change during an older read must get its own sweep, even before the next scheduler tick.
  return {
    /** Sweeps when the last sweep left something to recheck by now. */
    sweep: permit.withPermit(sweepDue("backstop")),
    /** Sweeps at once, for a change to the line or to what frees a slot. */
    queueChanged: due.invalidate.pipe(Effect.andThen(permit.withPermit(sweepDue("event")))),
    /** Whether the line has sends waiting, as the last sweep saw it. */
    isWaiting: Effect.sync(() => waiting),
  };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const queue = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    const sink = yield* EventSink.EventSinkV2;
    const releases = yield* Effect.serviceOption(RepoSlotRelease.RepoSlotRelease);
    // The first sweep can finish before the subscription opens. Replay changes from before that read.
    const afterSequence = yield* sink.latestSequence().pipe(Effect.orDie);
    yield* scheduler.register("repo-cap-wake", queue.sweep);
    // A sweep reads the whole line. One pending wake covers every change since its last read.
    const wakes = yield* Queue.dropping<void>(1);
    const sweepOnWake = queue.queueChanged.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning("orchestration-v2.repo-cap-queue.sweep-failed", { cause }),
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
      sink.stream({ afterSequence }).pipe(
        Stream.runForEachArray((events) =>
          events.some(({ event }) => changesHeldLine(event))
            ? Queue.offer(wakes, undefined)
            : Effect.void,
        ),
      ),
    );
    // A slot freeing matters only while sends wait for one.
    if (Option.isSome(releases)) {
      yield* forkParked(
        releases.value.releases.pipe(
          Stream.runForEach(() =>
            queue.isWaiting.pipe(
              Effect.flatMap((waiting) =>
                waiting ? Queue.offer(wakes, undefined) : Effect.void,
              ),
            ),
          ),
        ),
      );
    }
  }),
);
