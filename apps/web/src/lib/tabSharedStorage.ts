import type { StateCreator } from "zustand";

import { createMemoryStorage, type StateStorage } from "./storage";

export interface TabSharedStorage<Saved> {
  /** What is stored now, by any tab. The same object until the stored text changes. */
  readonly read: () => Saved | null;
  readonly write: (value: Saved) => {
    /** False when the browser refused the write, for example because storage is full. */
    readonly written: boolean;
    /** False for a refused write and for the in-memory fallback, which a reload empties. */
    readonly durable: boolean;
  };
}

// Accessing localStorage itself can throw SecurityError before get/set.
function resolveBaseStorage(): { storage: StateStorage; durable: boolean } {
  try {
    if (typeof localStorage !== "undefined") {
      return { storage: localStorage, durable: true };
    }
  } catch {}
  return { storage: createMemoryStorage(), durable: false };
}

/** This browser's localStorage, or one that lasts until a reload where the browser has none. */
export const { storage: browserStorage, durable: browserStorageIsDurable } = resolveBaseStorage();

/** One localStorage entry that every open tab reads and writes. */
export function createTabSharedStorage<Saved>(options: {
  readonly key: string;
  readonly version: number;
  /** Turns stored data into a valid value; throws when none of it is usable. */
  readonly restore: (state: unknown) => Saved;
}): TabSharedStorage<Saved> {
  let last: { readonly raw: string; readonly value: Saved } | null = null;
  return {
    read: () => {
      try {
        const raw = browserStorage.getItem(options.key);
        if (typeof raw !== "string" || raw.length === 0) return null;
        if (raw === last?.raw) return last.value;
        const state = (JSON.parse(raw) as { state?: unknown } | null)?.state;
        if (!state) return null;
        last = { raw, value: options.restore(state) };
        return last.value;
      } catch (error) {
        console.error(`[TAB-STORAGE] Could not read ${options.key}.`, error);
        return null;
      }
    },
    write: (value) => {
      const raw = JSON.stringify({ version: options.version, state: value });
      try {
        browserStorage.setItem(options.key, raw);
      } catch (error) {
        console.error(`[TAB-STORAGE] Could not save ${options.key} (storage quota?).`, error);
        return { written: false, durable: false };
      }
      last = { raw, value };
      return { written: true, durable: browserStorageIsDurable };
    },
  };
}

type Change<State> = Partial<State> | ((state: State) => State | Partial<State>);

/**
 * Applies a change to what is stored now; false when the browser refused to store the result.
 * A change that returns its state unchanged only takes over what other tabs stored.
 */
export type SetShared<State> = (
  change: Change<State>,
  /** A refused change stays in this tab's memory and is saved with the next one, or is undone. */
  whenRefused?: "keep" | "undo",
) => boolean;

/**
 * Zustand's `persist` for text the user has not sent yet. `persist` saves its tab's whole memory,
 * so two open tabs erase each other's text; here a change applies to what is stored at that
 * moment, and a tab takes over what the others store.
 */
export function shareBetweenTabs<State extends Saved, Saved extends object>(
  initializer: (set: SetShared<State>, get: () => State) => State,
  options: {
    readonly key: string;
    readonly version: number;
    readonly restore: (state: unknown) => Saved;
    /** The part of the state to store. */
    readonly select: (state: State) => Saved;
  },
): StateCreator<State> {
  return (setMemory, get, api) => {
    const storage = createTabSharedStorage(options);
    /** The stored value this tab's memory is built on. */
    let base: Saved | null = null;
    // Changes the browser refused to store, repeated over whatever other tabs store meanwhile.
    let refused: Array<(state: State) => State | Partial<State>> = [];

    const takeOver = () => {
      const stored = storage.read();
      if (stored === null || stored === base) return;
      base = stored;
      const state: State = { ...get(), ...stored };
      for (const change of refused) Object.assign(state, change(state));
      setMemory(state);
    };
    const set: SetShared<State> = (partial, whenRefused = "keep") => {
      takeOver();
      const change = typeof partial === "function" ? partial : () => partial;
      const before = get();
      const changed = change(before);
      if (changed === before) return true;
      const after = { ...before, ...changed };
      const saved = options.select(after);
      const { written } = storage.write(saved);
      if (written) {
        base = saved;
        refused = [];
      } else if (whenRefused === "undo") {
        return false;
      } else {
        refused.push(change);
      }
      setMemory(after);
      return written;
    };

    api.setState = (change: Change<State>) => {
      set(change);
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("storage", (event) => {
        if (event.key === null || event.key === options.key) takeOver();
      });
    }
    base = storage.read();
    return { ...initializer(set, get), ...base };
  };
}
