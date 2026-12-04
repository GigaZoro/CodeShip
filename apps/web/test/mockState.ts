import { useSyncExternalStore } from "react";

/**
 * Test state that a mocked hook reads reactively. The React Compiler memoizes components,
 * so a same-props `rerender` reaches only the root: a hook below it must subscribe, and
 * `set` (inside `act`) tells every subscriber to re-render.
 */
export interface MockState<T> {
  readonly get: () => T;
  /** Replaces the value, or applies an updater to it, and notifies subscribers. */
  readonly set: (next: T | ((current: T) => T)) => void;
  /** The mocked hook body: `useThing: () => state.use()`. Accepts a selector. */
  readonly use: <R = T>(select?: (value: T) => R) => R;
  readonly subscribe: (listener: () => void) => () => void;
}

export function mockState<T>(initial: T): MockState<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const get = () => value;
  return {
    get,
    subscribe,
    set(next) {
      value = typeof next === "function" ? (next as (current: T) => T)(value) : next;
      for (const listener of [...listeners]) listener();
    },
    use<R = T>(select?: (current: T) => R): R {
      // The snapshot stays the stored value so selectors that build objects cannot loop.
      const current = useSyncExternalStore(subscribe, get);
      return select ? select(current) : (current as unknown as R);
    },
  };
}
