import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as UpdateDrain from "../cloud/updateDrain.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoSlotReservations from "../peer/RepoSlotReservations.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * How often waiting reservations are checked against their repository. Ordinary starts already
 * leave the reserved slot free, so this only bounds how late the waiting chat hears of it.
 */
const SWEEP_INTERVAL = Duration.seconds(30);

type Reservation = RepoSlotReservations.SlotReservation;

const describeWork = (reservation: Reservation) =>
  `${reservation.scopeKey === undefined ? "your blocked launch" : `the launch for ${reservation.scopeKey}`} in ${reservation.repositoryKeys[0]}`;

const offerText = (reservation: Reservation) =>
  `${reservation.slots === 0 ? "A machine seat" : "A repository slot"} is free for ${describeWork(reservation)}. It is held for this chat for ${Duration.toMinutes(RepoSlotReservations.OFFER_HOLD)} minutes: retry the launch now with capPriority: "blocker". Ordinary work cannot take it meanwhile.`;

const lapseText = (reservation: Reservation) =>
  `Your place in line for ${describeWork(reservation)} lapsed after ${Duration.toHours(RepoSlotReservations.RESERVATION_LAPSE)} hours without a free slot. Retry the launch with capPriority: "blocker" if it is still needed; a refusal holds a new place.`;

const infeasibleText = (
  reservation: Reservation,
  decision: RepoConcurrencyAdmission.RepoConcurrencyDecision,
) =>
  `Your place in line for ${describeWork(reservation)} was dropped because it no longer fits the current capacity. ${RepoConcurrencyAdmission.formatBatchLimitReason(decision)}`;

/**
 * Wakes the chat of each waiting blocker reservation, oldest first, once its repository has room
 * for it, and drops reservations that ended: a chat archived or deleted, an offer not taken in
 * time, a wait that lapsed, or a launch that no longer fits current capacity (waking the chat on
 * lapse or capacity drop).
 */
export const make = Effect.gen(function* () {
  const reservations = yield* RepoSlotReservations.RepoSlotReservations;
  const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;

  const wake = Effect.fn("RepoSlotReservationWaker.wake")(function* (
    reservation: Reservation,
    notice:
      | { readonly kind: "offer" }
      | { readonly kind: "lapse" }
      | {
          readonly kind: "infeasible";
          readonly decision: RepoConcurrencyAdmission.RepoConcurrencyDecision;
        },
  ) {
    const { kind } = notice;
    const key = `${kind}:${reservation.requesterThreadId}:${reservation.projectId}:${reservation.renewedAtMs}`;
    const messageId = MessageId.make(`message:repo-slot-reservation:${key}`);
    const text =
      notice.kind === "offer"
        ? offerText(reservation)
        : notice.kind === "lapse"
          ? lapseText(reservation)
          : infeasibleText(reservation, notice.decision);
    const summary =
      kind === "offer"
        ? reservation.slots === 0
          ? "A machine seat is held for this chat"
          : "A repository slot is held for this chat"
        : kind === "lapse"
          ? "The wait for a repository slot lapsed"
          : "The reserved launch no longer fits capacity";
    return yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:repo-slot-reservation:${key}`),
        threadId: reservation.requesterThreadId,
        demandId: null,
        messageId,
        text,
        notification: {
          wakeEventIds: [messageId],
          source: { kind: "system" },
          outcome: "updated",
          summary,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logError("repo-slot-reservations.wake-failed", {
            threadId: reservation.requesterThreadId,
            kind,
            error,
          }).pipe(Effect.as(false)),
        ),
      );
  });

  const drop = Effect.fn("RepoSlotReservationWaker.drop")(function* (
    reservation: Reservation,
    reason: string,
  ) {
    const dropped = yield* reservations.drop(reservation);
    if (dropped) {
      yield* Effect.logInfo("repo-slot-reservations.dropped", {
        threadId: reservation.requesterThreadId,
        projectId: reservation.projectId,
        reason,
      });
    }
    return dropped;
  });

  const consider = Effect.fn("RepoSlotReservationWaker.consider")(function* (
    reservation: Reservation,
    nowMs: number,
  ) {
    const requester = yield* projections.getThreadShell(reservation.requesterThreadId);
    if (requester === null || requester.archivedAt !== null) {
      yield* drop(reservation, requester === null ? "requester_deleted" : "requester_archived");
      return;
    }
    const expired = !RepoSlotReservations.isLive(reservation, nowMs);
    if (reservation.offeredAtMs !== undefined) {
      if (expired) yield* drop(reservation, "offer_not_taken");
      return;
    }
    if (expired) {
      if (yield* drop(reservation, "lapsed")) yield* wake(reservation, { kind: "lapse" });
      return;
    }
    const decision = yield* admission.check({
      projectId: reservation.projectId,
      requesterThreadId: reservation.requesterThreadId,
      assumeActiveThreadId: reservation.requesterThreadId,
      priority: "blocker",
      requestedCount: reservation.seats,
      ...(reservation.delegatingThreadId === undefined
        ? {}
        : { delegatingThreadId: reservation.delegatingThreadId }),
      ...(reservation.checkoutPath === undefined ? {} : { checkoutPath: reservation.checkoutPath }),
      ...(reservation.createsWorktree ? { createsWorktree: true } : {}),
    });
    if (!decision.allowed) {
      if (decision.batchLimit !== undefined) {
        if (yield* drop(reservation, "infeasible")) {
          yield* wake(reservation, { kind: "infeasible", decision });
        }
        return;
      }
      const waitsForSeat = decision.gateFailure === "machine_full";
      if (waitsForSeat !== reservation.waitsForSeat) {
        yield* reservations.markWaitsForSeat(reservation, waitsForSeat);
      }
      return;
    }
    // Held only once the chat was told, so a failed wake is offered again on the next sweep.
    yield* reservations.offer(reservation, nowMs, wake(reservation, { kind: "offer" }));
  });

  /** One pass over the line, oldest first: an offered reservation still counts ahead of newer ones. */
  const sweep = Effect.fn("RepoSlotReservationWaker.sweep")(function* () {
    const waiting = yield* reservations.list;
    if (waiting.length === 0) return;
    const nowMs = yield* Clock.currentTimeMillis;
    for (const reservation of waiting) {
      yield* consider(reservation, nowMs).pipe(
        Effect.catch((error) =>
          Effect.logWarning("repo-slot-reservations.unreadable", {
            threadId: reservation.requesterThreadId,
            error,
          }),
        ),
      );
    }
  });

  return { sweep };
});

/** Runs only where the server admits implementation work against a repository cap. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const reservations = yield* Effect.serviceOption(RepoSlotReservations.RepoSlotReservations);
    const admission = yield* Effect.serviceOption(
      RepoConcurrencyAdmission.RepoConcurrencyAdmission,
    );
    if (Option.isNone(reservations) || Option.isNone(admission)) return;
    const waker = yield* make.pipe(
      Effect.provideService(RepoSlotReservations.RepoSlotReservations, reservations.value),
      Effect.provideService(RepoConcurrencyAdmission.RepoConcurrencyAdmission, admission.value),
    );
    const scheduler = yield* Scheduler.Scheduler;
    let nextSweepNanos = 0n;
    yield* scheduler.register(
      "repo-slot-reservations",
      Effect.gen(function* () {
        const now = yield* Clock.monotonicTimeNanos;
        if (now < nextSweepNanos) return;
        nextSweepNanos = now + Duration.toNanosUnsafe(SWEEP_INTERVAL);
        // A chat woken during an update would start a turn the restart cuts.
        if (yield* UpdateDrain.isDraining()) return;
        yield* waker.sweep();
      }),
    );
  }),
);
