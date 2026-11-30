import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/**
 * Runs effects one at a time per key, and those under different keys side by side. A key's gate
 * lives only while an effect holds or waits on it, so the map stays as small as the work in flight.
 */
export function makeKeyedGate() {
  const gates = new Map<string, { readonly gate: Semaphore.Semaphore; pending: number }>();
  return <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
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
      (entry) => entry.gate.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.pending -= 1;
          if (entry.pending === 0) gates.delete(key);
        }),
    );
}
