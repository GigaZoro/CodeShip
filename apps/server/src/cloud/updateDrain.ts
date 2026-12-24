import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/** Shared drain state for automatic and manual updates. */
export interface DrainState {
  /** Active drains: overlapping waits stay draining until all finish. */
  readonly holders: number;
  /** The drains that also hold a message a person sends. */
  readonly peopleHolders: number;
  /** Starts mid-dispatch: a drain waits until each admitted start has registered. */
  readonly admitting: number;
  /** When the last drain ended, or this server started: a restart ends the update that asked. */
  readonly endedAtMs?: number;
}

const RESUME_AFTER_DRAIN_MS = 10 * 60 * 1000;

/**
 * What a drain holds. An automatic update drains for hours, so it holds only automatic starts
 * (scheduled runs, wakes, async delegations) and a person's message still starts. A manual update
 * and the minutes after a handoff, before the server stops, hold everything.
 */
export type DrainHolds = "automatic" | "everything";

export const isDrainHolds = (value: unknown): value is DrainHolds =>
  value === "automatic" || value === "everything";

/** Who asks for a start: a person by hand (a message, Retry, Send now) or anything automatic. */
export type StartedBy = "automatic" | "person";

export class UpdateDrain extends Context.Reference<SubscriptionRef.SubscriptionRef<DrainState>>(
  "t3/cloud/UpdateDrain",
  {
    defaultValue: () =>
      Effect.runSync(SubscriptionRef.make({ holders: 0, peopleHolders: 0, admitting: 0 })),
  },
) {}

export const layer = Layer.effect(
  UpdateDrain,
  Effect.flatMap(Clock.currentTimeMillis, (endedAtMs) =>
    SubscriptionRef.make<DrainState>({ holders: 0, peopleHolders: 0, admitting: 0, endedAtMs }),
  ),
);

const take = (drain: SubscriptionRef.SubscriptionRef<DrainState>, holds: DrainHolds) =>
  SubscriptionRef.update(drain, (state) => ({
    ...state,
    holders: state.holders + 1,
    peopleHolders: state.peopleHolders + (holds === "everything" ? 1 : 0),
  }));
const give = (drain: SubscriptionRef.SubscriptionRef<DrainState>, holds: DrainHolds) =>
  Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
    SubscriptionRef.update(drain, (state) => {
      const holders = Math.max(0, state.holders - 1);
      return {
        ...state,
        holders,
        peopleHolders: Math.max(0, state.peopleHolders - (holds === "everything" ? 1 : 0)),
        ...(holders === 0 ? { endedAtMs: nowMs } : {}),
      };
    }),
  );

export const drainHoldsStart = (state: DrainState, startedBy: StartedBy) =>
  (startedBy === "person" ? state.peopleHolders : state.holders) > 0;

export const getDrainStateRef = (drain: SubscriptionRef.SubscriptionRef<DrainState>) =>
  SubscriptionRef.get(drain);

const holdsStart = drainHoldsStart;

const awaitAdmissions = (drain: SubscriptionRef.SubscriptionRef<DrainState>) =>
  SubscriptionRef.changes(drain).pipe(
    Stream.filter((state) => state.admitting === 0),
    Stream.runHead,
  );

// Registration and the final drain check must agree even if a holder arrives during dispatch.
export const tryAdmitStartRef = (
  drain: SubscriptionRef.SubscriptionRef<DrainState>,
  startedBy: StartedBy = "automatic",
) =>
  Effect.acquireRelease(
    SubscriptionRef.modify(drain, (state) =>
      holdsStart(state, startedBy)
        ? ([false, state] as const)
        : ([true, { ...state, admitting: state.admitting + 1 }] as const),
    ),
    (admitted) =>
      admitted
        ? SubscriptionRef.update(drain, (state) => ({
            ...state,
            admitting: Math.max(0, state.admitting - 1),
          }))
        : Effect.void,
  );

export const tryAdmitStart = Effect.flatMap(UpdateDrain, tryAdmitStartRef);

/**
 * Acquires a drain holder immediately in the calling fiber and releases it once `duration`
 * elapses or `scope` closes. Used after an accepted update handoff so closing a client drain
 * stream cannot briefly drop `holders` to 0 before the process receives SIGTERM.
 */
export const holdInBackgroundRef = (
  drain: SubscriptionRef.SubscriptionRef<DrainState>,
  scope: Scope.Scope,
  duration: Duration.Input,
  onExpired: Effect.Effect<void> = Effect.void,
): Effect.Effect<Effect.Effect<void>> =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      let released = false;
      const releaseOnce = Effect.uninterruptible(
        Effect.suspend(() => {
          if (released) return Effect.void;
          released = true;
          return give(drain, "everything");
        }),
      );
      yield* take(drain, "everything");
      yield* Scope.addFinalizer(scope, releaseOnce).pipe(Effect.onError(() => releaseOnce));
      const fiber = yield* Effect.sleep(duration).pipe(
        Effect.andThen(onExpired),
        Effect.ensuring(releaseOnce),
        Effect.forkIn(scope),
        Effect.onError(() => releaseOnce),
      );
      return Effect.uninterruptible(Fiber.interrupt(fiber).pipe(Effect.andThen(releaseOnce)));
    }),
  );

/** Holds what `holds` names for the life of `effect`, however it ends. */
export const whileDraining = Effect.fn("cloud.update_drain.while_draining")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  holds: DrainHolds,
) {
  const drain = yield* UpdateDrain;
  return yield* Effect.acquireUseRelease(
    take(drain, holds),
    () => awaitAdmissions(drain).pipe(Effect.andThen(effect)),
    () => give(drain, holds),
  );
});

/** Holds what `holds` names until the scope closes. */
export const drainUntilClosed = Effect.fn("cloud.update_drain.drain_until_closed")(function* (
  holds: DrainHolds,
) {
  const drain = yield* UpdateDrain;
  yield* Effect.acquireRelease(take(drain, holds), () => give(drain, holds));
  yield* awaitAdmissions(drain);
});

export const isDrainingRef = (drain: SubscriptionRef.SubscriptionRef<DrainState>) =>
  SubscriptionRef.get(drain).pipe(Effect.map((state) => state.holders > 0));

/** Whether a drain holds starts, or ended so recently that what it held may not have started yet. */
export const isDrainingOrResumingRef = (drain: SubscriptionRef.SubscriptionRef<DrainState>) =>
  Effect.zipWith(
    SubscriptionRef.get(drain),
    Clock.currentTimeMillis,
    ({ holders, endedAtMs }, nowMs) =>
      holders > 0 || (endedAtMs !== undefined && nowMs - endedAtMs < RESUME_AFTER_DRAIN_MS),
  );

export const isDraining = Effect.fn("cloud.update_drain.is_draining")(function* () {
  return yield* isDrainingRef(yield* UpdateDrain);
});

export const watchDrainingRef = (
  drain: SubscriptionRef.SubscriptionRef<DrainState>,
): Stream.Stream<boolean> =>
  SubscriptionRef.changes(drain).pipe(
    Stream.map((state) => state.holders > 0),
    Stream.changes,
  );

/** Whether a drain holds a person's starts too, on each change. */
export const watchHoldingPeopleRef = (
  drain: SubscriptionRef.SubscriptionRef<DrainState>,
): Stream.Stream<boolean> =>
  SubscriptionRef.changes(drain).pipe(
    Stream.map((state) => state.peopleHolders > 0),
    Stream.changes,
  );

export const watchDraining: Stream.Stream<boolean> = Stream.unwrap(
  Effect.map(UpdateDrain, watchDrainingRef),
);
