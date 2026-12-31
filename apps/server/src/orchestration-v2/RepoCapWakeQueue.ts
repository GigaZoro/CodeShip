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
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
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
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  hasEligiblePendingResultClaim,
  intendedQueuedRun,
  isSupersededResume,
  oldestQueuedResult,
  pendingWorkspacePreparation,
  queuedRunsInDeliveryOrder,
} from "./QueuedRunOrder.ts";
import { isActiveRun } from "./ThreadManagementService.ts";

/**
 * How long a full repository waits before the queue looks again. A slot frees when a thread's turn
 * ends, lands or is settled, which the events below wake on, but a thread can also leave the count
 * without an event of its own (its worktree merged elsewhere), so the queue never trusts events
 * alone.
 */
const REPO_CAP_RECHECK_MS = 30_000;

/**
 * How long a send waits before another try after its thread could not start it (a usage limit, a
 * mode above this server's ceiling). Each try is a command with a receipt, and those states end in
 * minutes or hours, so the 30 s recheck would only fill the receipts.
 */
const REPO_CAP_BLOCKED_RETRY_MS = 5 * 60_000;

// A run waiting on a person still holds its slot, so only leaving these statuses frees one.
const unfinishedStatuses: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const isHeldByRepoCap = (run: OrchestrationV2Run) => run.queueHeldByRepoCap === true;

type HeldMessages = ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>;

// A change to the held line, or one that can free a slot, clear an off-cap hold, or unblock a
// skipped result thread while waiting.
const affectsQueue = (
  event: OrchestrationV2DomainEvent,
  waiting: boolean,
  isBlockedResultThread: (threadId: ThreadId) => boolean,
) => {
  if (event.type === "run.created" || event.type === "run.updated") {
    return (
      isHeldByRepoCap(event.payload) ||
      (waiting &&
        (!unfinishedStatuses.has(event.payload.status) ||
          (event.payload.status === "queued" && event.payload.queueHeld !== true)))
    );
  }
  if (!waiting) return false;
  if (
    event.type === "thread.runtime-mode-updated" ||
    event.type === "thread.interaction-mode-updated" ||
    event.type === "thread.metadata-updated" ||
    event.type === "thread.model-selection-updated" ||
    event.type === "thread.provider-switched"
  ) {
    return isBlockedResultThread(event.threadId);
  }
  return (
    event.type === "thread.archived" ||
    event.type === "thread.deleted" ||
    event.type === "thread.settled"
  );
};

/**
 * Starts what waits for this machine on idle implementation threads, each through the reservation a
 * fresh wake takes: first the results of commands and delegates, then the messages agents sent and
 * new agent starts, oldest first. Idle slot holders compete only with the running ones, so they
 * cannot keep each other waiting, and a thread whose own turn completes first starts its own.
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
  const blockedBackoff = new Map<
    RunId,
    {
      readonly untilMs: number;
      readonly snapshot?: RepoConcurrencyAdmission.BlockedResultSnapshot;
    }
  >();
  // The chats whose held result a non-barrier runtime issue keeps from starting (usage limit,
  // mode ceiling, failed setup), leaving free seats to others while validated live under admission.
  let blockedResults = new Map<ThreadId, RepoConcurrencyAdmission.BlockedResultSnapshot>();
  const sameBlockedMap = (
    left: ReadonlyMap<ThreadId, RepoConcurrencyAdmission.BlockedResultSnapshot>,
    right: ReadonlyMap<ThreadId, RepoConcurrencyAdmission.BlockedResultSnapshot>,
  ): boolean => {
    if (left.size !== right.size) return false;
    for (const [threadId, snap] of left) {
      const other = right.get(threadId);
      if (other === undefined || !RepoConcurrencyAdmission.sameBlockedResultSnapshot(snap, other)) {
        return false;
      }
    }
    return true;
  };
  const setBlockedResults = Effect.fnUntraced(function* (
    next: ReadonlyMap<ThreadId, RepoConcurrencyAdmission.BlockedResultSnapshot>,
  ) {
    if (sameBlockedMap(blockedResults, next)) return;
    blockedResults = new Map(next);
    if (Option.isSome(admission))
      yield* admission.value.setBlockedResults?.(blockedResults) ?? Effect.void;
  });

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
    isResult = false,
    preSnapshot?: RepoConcurrencyAdmission.BlockedResultSnapshot,
  ) {
    return yield* Effect.gen(function* () {
      const dispatched = yield* orchestrator.dispatch({
        type: "run.repo-cap-admit",
        commandId: CommandId.make(`command:repo-cap-admit:${run.id}:${nowMs}:${++attempts}`),
        threadId: run.threadId,
        runId: run.id,
      });
      const runsAfter = yield* threadRuns(run.threadId);
      const latestAfter = latestExecutedRun(runsAfter);
      const stillHeld = runsAfter.some(
        (candidate) => candidate.id === run.id && candidate.queueHeldByRepoCap === true,
      );
      let staleOrder = false;
      if ((isResult || run.deliversResult === true) && stillHeld) {
        const queuedMessageIds = runsAfter
          .filter((candidate) => candidate.status === "queued")
          .map((candidate) => candidate.userMessageId);
        const messagesAfter = yield* projections
          .getMessagesById(run.threadId, queuedMessageIds)
          .pipe(NodeSqliteClient.inBackground);
        staleOrder =
          oldestQueuedResult(runsAfter, latestAfter, {
            messages: [...messagesAfter.values()],
            classifyAutomaticCompletions: true,
          })?.id !== run.id;
      }
      if (staleOrder) yield* due.invalidate;
      const lifted =
        dispatched.repoCapAdmitted === true || runsAfter.some(isActiveRun) || !stillHeld;
      let refusalSnapshot: RepoConcurrencyAdmission.BlockedResultSnapshot | undefined;
      if (lifted) blockedBackoff.delete(run.id);
      else if (
        dispatched.deferredByUpdateDrain !== true &&
        !runsAfter.some(
          (candidate) => candidate.status === "queued" && candidate.repoCapStartedByPerson === true,
        ) &&
        !(yield* UpdateDrain.isDraining())
      ) {
        if (isResult) {
          // Bind backoff/exclusion strictly to the state actually judged under the thread lock
          // (or preSnapshot if dispatch did not return one) and never cache a post-lock state
          // that changed concurrently after refusal.
          const judgedSnapshot = dispatched.repoCapRefusalSnapshot ?? preSnapshot;
          const threadAfter = yield* threadOf(run.threadId);
          const postSnapshot =
            threadAfter === null
              ? undefined
              : RepoConcurrencyAdmission.blockedResultSnapshotOf(threadAfter, runsAfter, run.id);
          if (
            judgedSnapshot !== undefined &&
            postSnapshot !== undefined &&
            RepoConcurrencyAdmission.sameBlockedResultSnapshot(judgedSnapshot, postSnapshot)
          ) {
            refusalSnapshot = judgedSnapshot;
            blockedBackoff.set(run.id, {
              untilMs: nowMs + REPO_CAP_BLOCKED_RETRY_MS,
              snapshot: judgedSnapshot,
            });
          } else {
            blockedBackoff.delete(run.id);
            yield* due.invalidate;
          }
        } else {
          blockedBackoff.set(run.id, {
            untilMs: nowMs + REPO_CAP_BLOCKED_RETRY_MS,
          });
        }
      }
      return {
        lifted,
        // A lifted hold may leave the send queued behind other work, such as a worktree's setup.
        started: runsAfter.some(isActiveRun),
        threadStillHasHeld: runsAfter.some(isHeldByRepoCap),
        snapshot: refusalSnapshot,
      };
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logError("orchestration-v2.repo-cap-queue.dispatch-failed", {
            threadId: run.threadId,
            runId: run.id,
            cause,
          }).pipe(
            Effect.as({
              lifted: false,
              started: false,
              threadStillHasHeld: true,
              snapshot: undefined as RepoConcurrencyAdmission.BlockedResultSnapshot | undefined,
            }),
          ),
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

  /** Whether the chat works for a schedule the cap exempts; an unread one waits in line. */
  const skipsRepoCap = (threadId: ThreadId) =>
    projections.getScheduledCapExemption(threadId).pipe(
      Effect.map((exemption) => exemption !== null),
      Effect.tapError((cause) =>
        Effect.logWarning("orchestration-v2.repo-cap-queue.exemption-read-failed", {
          threadId,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => false),
      NodeSqliteClient.inBackground,
    );

  const threadOf = (threadId: ThreadId) =>
    projections.getThread(threadId).pipe(NodeSqliteClient.inBackground);

  const sweepDue = Effect.fn("RepoCapWakeQueue.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    let page = yield* projections
      .getRepoCapHeldRuns({ limit: ProjectionStore.REPO_CAP_HELD_RUNS_LIMIT })
      .pipe(NodeSqliteClient.inBackground);
    if (page.length === 0) {
      yield* setBlockedResults(new Map());
      blockedBackoff.clear();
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
    // What a send must hold to pass one its repository's cap refused: a slot, as those free slots,
    // or after a refused slot holder a running one. A gate refusal holds back only that send.
    // Keyed by the repository keys the thread works under, which another project's checkout can
    // share and a worktree of another repository does not.
    const requiredSlots = new Map<string, "held" | "running">();
    // Once a thread's oldest held send is seen in this sweep, later sends on it wait behind it.
    const seenThreads = new Set<ThreadId>();
    const seenHeldIds = new Set<RunId>();
    let stillWaiting = false;
    let drainedMidSweep = false;
    // Every start needs the same memory, so one refusal answers for the sends behind it.
    let memoryIsShort = false;
    const considered = new Set<RunId>();
    // Whether each chat a landing chain judged started a send; a started send may not be the one
    // first seen held, so a later chain asks the chat, not its runs.
    const landingChatStarted = new Map<ThreadId, boolean>();
    const isBackingOff = (candidate: OrchestrationV2Run) =>
      (blockedBackoff.get(candidate.id)?.untilMs ?? 0) > nowMs;
    /** The held run's chat, judged once a sweep: `busy`, or nothing when it can start nothing now. */
    const openThread = Effect.fn("RepoCapWakeQueue.openThread")(function* (
      run: OrchestrationV2Run,
    ) {
      considered.add(run.id);
      seenHeldIds.add(run.id);
      // A drain that began mid-sweep starts nothing; its end wakes the queue.
      if (yield* UpdateDrain.isDraining()) {
        stillWaiting = true;
        drainedMidSweep = true;
        return undefined;
      }
      const thread = yield* threadOf(run.threadId);
      if (thread === null) return undefined;
      if (seenThreads.has(run.threadId)) {
        stillWaiting = true;
        return undefined;
      }
      seenThreads.add(run.threadId);
      const runs = yield* threadRuns(run.threadId);
      // A thread that is busy again takes nothing new; its run ending wakes the queue.
      if (runs.some(isActiveRun)) {
        stillWaiting = true;
        return "busy" as const;
      }
      const messages = yield* projections
        .getMessagesById(
          run.threadId,
          runs.filter((candidate) => candidate.status === "queued").map((r) => r.userMessageId),
        )
        .pipe(NodeSqliteClient.inBackground);
      // The order the thread starts them in, so the run judged is the run started.
      const ordered = queuedRunsInDeliveryOrder({ runs, messages: [...messages.values()] });
      // A deferred human selection owns this thread's next start; wait for resumeQueuedRuns.
      const intended = intendedQueuedRun(ordered);
      if (intended !== undefined && intended.repoCapStartedByPerson === true) {
        stillWaiting = true;
        return undefined;
      }
      return { thread, runs, messages, held: ordered.filter(isHeldByRepoCap) };
    });
    // Answers whether a non-barrier runtime issue (usage limit, mode ceiling, failed setup)
    // blocked the result, returning a live-validated snapshot. Off-cap barriers, deleted/archived
    // threads, and person-picked runs are evaluated live in SQL under admission, so they never
    // enter the cached exclusion map.
    const considerResult = Effect.fn("RepoCapWakeQueue.considerResult")(function* (
      result: OrchestrationV2Run,
    ) {
      const opened = yield* openThread(result);
      if (opened === "busy" || opened === undefined) return null;
      const latest = latestExecutedRun(opened.runs);
      const messageList = [...opened.messages.values()];
      if (
        opened.runs.some(
          (candidate) =>
            candidate.status === "queued" &&
            candidate.queueHeld === true &&
            candidate.queueHeldByRepoCap !== true &&
            !isSupersededResume(candidate, latest),
        )
      ) {
        stillWaiting = true;
        return null;
      }
      const oldestResult = oldestQueuedResult(opened.runs, latest, {
        messages: messageList,
        classifyAutomaticCompletions: true,
      });
      if (oldestResult !== undefined && oldestResult.id !== result.id) {
        // An older result on the same chat became eligible after held results were read;
        // reject this stale selection and immediately reconsider the queue in arrival order.
        stillWaiting = true;
        yield* due.invalidate;
        return null;
      }
      const currentSnapshot = RepoConcurrencyAdmission.blockedResultSnapshotOf(
        opened.thread,
        opened.runs,
        result.id,
      );
      const { projectId } = opened.thread;
      const backoff = blockedBackoff.get(result.id);
      if (backoff !== undefined && backoff.untilMs > nowMs) {
        if (
          backoff.snapshot !== undefined &&
          RepoConcurrencyAdmission.sameBlockedResultSnapshot(backoff.snapshot, currentSnapshot)
        ) {
          stillWaiting = true;
          return backoff.snapshot;
        }
        // Relevant state changed since refusal: invalidate backoff and re-evaluate immediately.
        blockedBackoff.delete(result.id);
      }
      const outcome = Option.isNone(admission)
        ? { admitted: true as const, value: yield* admit(result, nowMs, true, currentSnapshot) }
        : yield* admission.value.withReservation(
            { projectId, wakeThreadId: result.threadId, resumesResult: result.id },
            () => admit(result, nowMs, true, currentSnapshot),
          );
      if (!outcome.admitted) {
        stillWaiting = true;
        return outcome.decision.gateFailure === "machine_full" ? null : currentSnapshot;
      }
      if (!outcome.value.lifted || outcome.value.threadStillHasHeld) stillWaiting = true;
      return outcome.value.lifted ? null : (outcome.value.snapshot ?? null);
    });
    // Answers whether the chat started a send, so a landing chain can try the next one down.
    const consider = Effect.fn("RepoCapWakeQueue.consider")(function* (
      run: OrchestrationV2Run,
      landsReadyChange = false,
    ) {
      const opened = yield* openThread(run);
      if (opened === undefined || opened === "busy") return false;
      const { thread, runs, messages, held } = opened;
      // One that arrived after this sweep read the results, waits behind an off-cap hold, or was
      // claimed before its wake run exists. Keep the queue waiting until it clears or runs.
      if (
        runs.some(
          (candidate) =>
            candidate.status === "queued" &&
            (candidate.deliversResult === true ||
              messages.get(candidate.userMessageId)?.delegatedCompletion !== undefined),
        ) ||
        hasEligiblePendingResultClaim(runs)
      ) {
        stillWaiting = true;
        return false;
      }
      const { projectId } = thread;
      const repository = Option.isNone(admission)
        ? projectId
        : yield* admission.value.repositoryOf({ projectId, wakeThreadId: run.threadId });
      const lineRequires = requiredSlots.get(repository);
      // What refused an older send does not hold a chat that works for an exempt schedule.
      const isExempt =
        (memoryIsShort || lineRequires !== undefined) && (yield* skipsRepoCap(run.threadId));
      if (memoryIsShort && !isExempt && isLiveImplementationThread(thread)) {
        stillWaiting = true;
        return false;
      }
      const requiresSlot = isExempt ? undefined : lineRequires;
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
            requiresSlot,
            ...(pendingWorkspacePreparation(runs, thread.worktreePath)?.type === "worktree"
              ? { createsWorktree: true }
              : {}),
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
        // Short memory and a new checkout's disk shortage say nothing about slots.
        if (result.decision.memoryShortage !== undefined) memoryIsShort = true;
        else if (
          result.decision.gateFailure === undefined &&
          result.decision.diskShortage === undefined &&
          requiredSlots.get(repository) !== "running"
        ) {
          requiredSlots.set(repository, result.decision.takesNewSlot === true ? "held" : "running");
        }
        stillWaiting = true;
        return false;
      }
      if (!result.value.lifted || result.value.threadStillHasHeld) stillWaiting = true;
      return result.value.started;
    });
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
    // Results come before every send: stream page by page in persisted arrival order without
    // accumulating every payload or copying the blocked map unless an entry changes.
    let blocked: Map<ThreadId, RepoConcurrencyAdmission.BlockedResultSnapshot> | undefined;
    const ensureBlocked = () => (blocked ??= new Map(blockedResults));
    const currentBlocked = () => blocked ?? blockedResults;
    const listedThreads = new Set<ThreadId>();
    let resultAfter: RunId | undefined;
    for (;;) {
      const resultPage = yield* projections
        .getHeldResultRuns({
          limit: ProjectionStore.REPO_CAP_HELD_RUNS_LIMIT,
          after: resultAfter,
        })
        .pipe(NodeSqliteClient.inBackground);
      resultAfter = resultPage.at(-1)?.id;
      for (const result of resultPage) {
        if (drainedMidSweep) break;
        const { threadId } = result;
        listedThreads.add(threadId);
        if (seenThreads.has(threadId)) continue;
        const blockedSnapshot = yield* considerResult(result).pipe(skipUnreadable(threadId));
        if (blockedSnapshot === undefined) {
          // Failed read: keep waiting and never exclude the unreadable chat from result order.
          stillWaiting = true;
          if (currentBlocked().has(threadId)) {
            ensureBlocked().delete(threadId);
            yield* setBlockedResults(ensureBlocked());
          }
        } else if (blockedSnapshot === null) {
          if (currentBlocked().has(threadId)) {
            ensureBlocked().delete(threadId);
            yield* setBlockedResults(ensureBlocked());
          }
        } else {
          const existing = currentBlocked().get(threadId);
          if (
            existing === undefined ||
            !RepoConcurrencyAdmission.sameBlockedResultSnapshot(existing, blockedSnapshot)
          ) {
            ensureBlocked().set(threadId, blockedSnapshot);
            yield* setBlockedResults(ensureBlocked());
          }
        }
      }
      if (drainedMidSweep || resultPage.length < ProjectionStore.REPO_CAP_HELD_RUNS_LIMIT) break;
    }
    if (!drainedMidSweep) {
      let pruned = false;
      for (const threadId of currentBlocked().keys()) {
        if (!listedThreads.has(threadId)) {
          ensureBlocked().delete(threadId);
          pruned = true;
        }
      }
      if (pruned && blocked !== undefined) {
        yield* setBlockedResults(blocked);
      }
    }
    // Then a change ready to land, longest ready first: its send lands it, freeing its seat.
    const awaitingLanding = yield* projections.getThreadsAwaitingLanding.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("orchestration-v2.repo-cap-queue.awaiting-landing-read-failed", {
          cause,
        }),
      ),
      Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
      NodeSqliteClient.inBackground,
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
    // or the next one down when that one cannot start, read wherever it sits in line.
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
      for (const runId of blockedBackoff.keys()) {
        if (!seenHeldIds.has(runId)) blockedBackoff.delete(runId);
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
  const sweep = permit.withPermit(sweepDue());
  return {
    /** Sweeps when the last sweep left something to recheck by now. */
    sweep,
    /** Sweeps at once, for a change to the line or to what frees a slot. */
    queueChanged: due.invalidate.pipe(Effect.andThen(sweep)),
    /** Whether the line has sends waiting, as the last sweep saw it. */
    isWaiting: Effect.sync(() => waiting),
    /** Whether this thread's held result is currently skipped for a runtime refusal. */
    isBlockedResultThread: (threadId: ThreadId) => blockedResults.has(threadId),
  };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const queue = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    const sink = yield* EventSink.EventSinkV2;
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
          Effect.gen(function* () {
            const lineWaiting = yield* queue.isWaiting;
            if (
              events.some(({ event }) =>
                affectsQueue(event, lineWaiting, queue.isBlockedResultThread),
              )
            ) {
              yield* Queue.offer(wakes, undefined);
            }
          }),
        ),
      ),
    );
  }),
);
