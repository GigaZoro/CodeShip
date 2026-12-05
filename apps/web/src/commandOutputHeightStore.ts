import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

/** Five lines, the capped panel, or most of the window; the toggle steps through them in order. */
const COMMAND_OUTPUT_HEIGHTS = ["lines", "panel", "tall"] as const;
export type CommandOutputHeight = (typeof COMMAND_OUTPUT_HEIGHTS)[number];

const DEFAULT_COMMAND_OUTPUT_HEIGHT: CommandOutputHeight = "panel";

/** Threads remembered beyond this forget their oldest choice first. */
const MAX_REMEMBERED_THREADS = 200;

function isCommandOutputHeight(value: unknown): value is CommandOutputHeight {
  return COMMAND_OUTPUT_HEIGHTS.some((height) => height === value);
}

export function nextCommandOutputHeight(height: CommandOutputHeight): CommandOutputHeight {
  return COMMAND_OUTPUT_HEIGHTS[
    (COMMAND_OUTPUT_HEIGHTS.indexOf(height) + 1) % COMMAND_OUTPUT_HEIGHTS.length
  ]!;
}

interface CommandOutputHeightStore {
  /** Insertion-ordered, most recently set last. */
  readonly byThreadKey: Readonly<Record<string, CommandOutputHeight>>;
  readonly setHeight: (ref: ScopedThreadRef, height: CommandOutputHeight) => void;
}

export const useCommandOutputHeightStore = create<CommandOutputHeightStore>()(
  persist(
    (set) => ({
      byThreadKey: {},
      setHeight: (ref, height) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const { [key]: _previous, ...rest } = state.byThreadKey;
          const keys = Object.keys(rest);
          const kept = keys.slice(Math.max(0, keys.length - (MAX_REMEMBERED_THREADS - 1)));
          return {
            byThreadKey: {
              ...Object.fromEntries(kept.map((kept) => [kept, rest[kept]!])),
              [key]: height,
            },
          };
        }),
    }),
    {
      name: "t3code:command-output-height:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ byThreadKey: state.byThreadKey }),
      merge: (persisted, current) => {
        const stored =
          persisted !== null && typeof persisted === "object" && "byThreadKey" in persisted
            ? persisted.byThreadKey
            : null;
        const byThreadKey: Record<string, CommandOutputHeight> = {};
        if (stored !== null && typeof stored === "object") {
          for (const [key, value] of Object.entries(stored)) {
            if (isCommandOutputHeight(value)) byThreadKey[key] = value;
          }
        }
        return { ...current, byThreadKey };
      },
    },
  ),
);

export function useCommandOutputHeight(ref: ScopedThreadRef): CommandOutputHeight {
  return useCommandOutputHeightStore(
    (state) => state.byThreadKey[scopedThreadKey(ref)] ?? DEFAULT_COMMAND_OUTPUT_HEIGHT,
  );
}
