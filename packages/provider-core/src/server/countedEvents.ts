import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

/**
 * Emits a runtime's events into its queue and counts the ones the queue took. A store wait names
 * this count and only taken events reach the session manager, so an offer the queue refused after
 * it ended or failed must not count, or the wait never ends.
 */
export const countAcceptedEvents = <A, E>(queue: Queue.Enqueue<A, E>) => {
  let accepted = 0;
  return {
    // Only waiting for room is interruptible, so an event the queue took is always counted.
    emit: (event: A): Effect.Effect<void> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          if (Queue.offerUnsafe(queue, event)) {
            accepted += 1;
            return Effect.void;
          }
          return restore(Queue.offer(queue, event)).pipe(
            Effect.map((offered) => {
              if (offered) accepted += 1;
            }),
          );
        }),
      ),
    accepted: Effect.sync(() => accepted),
  };
};
