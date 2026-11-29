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
    emit: (event: A): Effect.Effect<void> =>
      Queue.offer(queue, event).pipe(
        Effect.map((offered) => {
          if (offered) accepted += 1;
        }),
      ),
    accepted: Effect.sync(() => accepted),
  };
};
