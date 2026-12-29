import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

type LetGo = <A, E, R>(wait: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/** Lets the caller of the start that runs give up a wait, unless nobody can interrupt that caller. */
const CancellableWait = Context.Reference<LetGo>("@t3tools/shared/protectedStart/CancellableWait", {
  defaultValue: () => (wait) => wait,
});

/**
 * Runs the start of a process without interruption, as an interrupt would lose a child that has
 * started. The spawner can still be interrupted in what it does `beforeStart`. For the start alone:
 * a clean-up inside it that starts a process of its own is given up as well.
 */
export const protectStart = <A, E, R>(start: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(CancellableWait, (outer) =>
    Effect.uninterruptibleMask((restore) => {
      // A release that the start adds to its scope keeps these services, and may start a process.
      let isStarting = true;
      return start.pipe(
        Effect.provideService(CancellableWait, (wait) =>
          isStarting ? outer(restore(wait)) : wait,
        ),
        Effect.ensuring(
          Effect.sync(() => {
            isStarting = false;
          }),
        ),
      );
    }),
  );

/** What a spawner does before a process starts. Nothing is lost when that is given up. */
export const beforeStart = <A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(CancellableWait, (letGo) => letGo(wait));
