import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * Runs effects one at a time per key, and those under different keys side by side. A key's gate
 * lives only while an effect holds or waits on it, so the map stays as small as the work in flight.
 *
 * A caller inside `Effect.uninterruptibleMask` passes its `restore` so the wait for the key stays
 * interruptible while the effect itself keeps running under the caller's mask once it holds the key.
 */
export function makeKeyedGate() {
  const gates = new Map<string, { readonly gate: Semaphore.Semaphore; pending: number }>();
  return <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
    restore: Restore = (waiting) => waiting,
  ): Effect.Effect<A, E, R> =>
    // Find and register in one uninterruptible step whose release is already armed; yielding
    // between them would open a second gate or leave an entry no release removes.
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const held = gates.get(key);
        const entry = held ?? { gate: Semaphore.makeUnsafe(1), pending: 0 };
        if (held === undefined) gates.set(key, entry);
        entry.pending += 1;
        return entry;
      }),
      // takeScoped takes the permit and arms its release in one masked step, so only the wait
      // itself answers to `restore`; an interrupt can never land between taking and arming.
      (entry) =>
        Effect.scopedWith((scope) =>
          restore(entry.gate.takeScoped(1)).pipe(Scope.provide(scope), Effect.andThen(effect)),
        ),
      (entry) =>
        Effect.sync(() => {
          entry.pending -= 1;
          if (entry.pending === 0) gates.delete(key);
        }),
    );
}
