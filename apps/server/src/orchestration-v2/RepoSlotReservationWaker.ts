import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
  `the launch for ${reservation.scopeKey} in ${reservation.repositoryKeys[0]}`;

const retryHint = (reservation: Reservation) =>
  `capPriority: "blocker" and scopeKey: ${JSON.stringify(reservation.scopeKey)}`;

const offerText = (reservation: Reservation) =>
  `${reservation.slots === 0 ? "A machine seat" : "A repository slot"} is free for ${describeWork(reservation)}. It is held for this chat for ${Duration.toMinutes(RepoSlotReservations.OFFER_HOLD)} minutes: retry the launch now with ${retryHint(reservation)}. Ordinary work cannot take it meanwhile.`;

const lapseText = (reservation: Reservation) =>
  `Your place in line for ${describeWork(reservation)} lapsed after ${Duration.toHours(RepoSlotReservations.RESERVATION_LAPSE)} hours without a free slot. Retry the launch with ${retryHint(reservation)} if it is still needed; a refusal holds a new place.`;

const infeasibleText = (
  reservation: Reservation,
  decision: RepoConcurrencyAdmission.RepoConcurrencyDecision,
) =>
  `Your place in line for ${describeWork(reservation)} was dropped because it no longer fits the current capacity. ${RepoConcurrencyAdmission.formatBatchLimitReason(decision)}`;

type WakeNotice =
  | { readonly kind: "offer" }
  | { readonly kind: "lapse" }
  | {
      readonly kind: "infeasible";
      readonly decision: RepoConcurrencyAdmission.RepoConcurrencyDecision;
    };

const wakeContent = (
  reservation: Reservation,
  notice: WakeNotice,
): { readonly text: string; readonly summary: string } => {
  switch (notice.kind) {
    case "offer":
      return {
        text: offerText(reservation),
        summary:
          reservation.slots === 0
            ? "A machine seat is held for this chat"
            : "A repository slot is held for this chat",
      };
    case "lapse":
      return {
        text: lapseText(reservation),
        summary: "The wait for a repository slot lapsed",
      };
    case "infeasible":
      return {
        text: infeasibleText(reservation, notice.decision),
        summary: "The reserved launch no longer fits capacity",
      };
  }
};

/**
 * Wakes the chat of each waiting blocker reservation, oldest first, once its repository has room
 * for it, and ends reservations whose chat is closed, whose offer expired, whose wait lapsed, or
 * whose launch no longer fits current capacity. Every open-chat ending dispatches its wake before
 * mutating or removing the place, so a failed wake retries on the next sweep.
 */
export const make = Effect.gen(function* () {
  const reservations = yield* RepoSlotReservations.RepoSlotReservations;
  const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;

  const wake = Effect.fn("RepoSlotReservationWaker.wake")(function* (
    reservation: Reservation,
    notice: WakeNotice,
  ) {
    const { kind } = notice;
    const key = `${kind}:${reservation.requesterThreadId}:${reservation.projectId}:${reservation.scopeKey}:${reservation.renewedAtMs}`;
    const messageId = MessageId.make(`message:repo-slot-reservation:${key}`);
    const { text, summary } = wakeContent(reservation, notice);
    const dispatchWith = (commandId: CommandId) =>
      engine.dispatch({
        type: "message.dispatch",
        commandId,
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
      });
    // Keep one deterministic id on the first attempt so an accepted wake dedups across crashes;
    // a rejected receipt answers every replay of its id, so retry with a fresh id if it was rejected.
    const baseCommandId = CommandId.make(`server:repo-slot-reservation:${key}`);
    return yield* dispatchWith(baseCommandId).pipe(
      Effect.catchTags({
        OrchestratorCommandPreviouslyRejectedError: () =>
          Effect.flatMap(random.uuidV4(), (retryId) =>
            dispatchWith(CommandId.make(`server:repo-slot-reservation:${key}:retry:${retryId}`)),
          ),
      }),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logError("repo-slot-reservations.wake-failed", {
          threadId: reservation.requesterThreadId,
          projectId: reservation.projectId,
          scopeKey: reservation.scopeKey,
          kind,
          error,
        }).pipe(Effect.as(false)),
      ),
    );
  });

  const logDrop = (reservation: Reservation, reason: string) =>
    Effect.logInfo("repo-slot-reservations.dropped", {
      threadId: reservation.requesterThreadId,
      projectId: reservation.projectId,
      scopeKey: reservation.scopeKey,
      reason,
    });

  const dropSilent = Effect.fn("RepoSlotReservationWaker.dropSilent")(function* (
    reservation: Reservation,
    reason: RepoSlotReservations.SilentDropReason,
  ) {
    if (yield* reservations.drop(reservation, { silent: reason })) {
      yield* logDrop(reservation, reason);
    }
  });

  const dropAfterWake = Effect.fn("RepoSlotReservationWaker.dropAfterWake")(function* (
    reservation: Reservation,
    reason: "lapsed" | "infeasible",
    notice: Exclude<WakeNotice, { readonly kind: "offer" }>,
  ) {
    if (yield* reservations.drop(reservation, { tell: wake(reservation, notice) })) {
      yield* logDrop(reservation, reason);
    }
  });

  const consider = Effect.fn("RepoSlotReservationWaker.consider")(function* (
    reservation: Reservation,
    nowMs: number,
  ) {
    const requester = yield* projections.getThreadShell(reservation.requesterThreadId);
    if (requester === null || requester.archivedAt !== null) {
      yield* dropSilent(
        reservation,
        requester === null ? "requester_deleted" : "requester_archived",
      );
      return;
    }
    const expired = !RepoSlotReservations.isLive(reservation, nowMs);
    if (reservation.offeredAtMs !== undefined) {
      if (expired) yield* dropSilent(reservation, "offer_not_taken");
      return;
    }
    if (expired) {
      yield* dropAfterWake(reservation, "lapsed", { kind: "lapse" });
      return;
    }
    const decision = yield* admission.check({
      projectId: reservation.projectId,
      requesterThreadId: reservation.requesterThreadId,
      assumeActiveThreadId: reservation.requesterThreadId,
      priority: "blocker",
      scopeKey: reservation.scopeKey,
      requestedCount: reservation.seats,
      ...(reservation.delegatingThreadId === undefined
        ? {}
        : { delegatingThreadId: reservation.delegatingThreadId }),
      ...(reservation.checkoutPath === undefined ? {} : { checkoutPath: reservation.checkoutPath }),
      ...(reservation.createsWorktree ? { createsWorktree: true } : {}),
    });
    if (!decision.allowed) {
      if (decision.batchLimit !== undefined) {
        yield* dropAfterWake(reservation, "infeasible", { kind: "infeasible", decision });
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
