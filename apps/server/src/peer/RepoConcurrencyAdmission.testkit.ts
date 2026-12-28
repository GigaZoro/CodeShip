import * as Effect from "effect/Effect";

import {
  layerTest,
  type RepoConcurrencyCheckInput,
  type RepoConcurrencyDecision,
} from "./RepoConcurrencyAdmission.ts";

/** A repository at its limit of four, all four taken on this machine. */
export const repoAtCap: RepoConcurrencyDecision = {
  allowed: false,
  activeCount: 4,
  requestedCount: 1,
  limit: 4,
  repoKey: "github.com/gigazoro/codeship",
  breakdown: [{ environmentId: "local", label: "local", count: 4 }],
};

export const refuseNewWorktree = ({ createsWorktree }: RepoConcurrencyCheckInput) =>
  Effect.succeed(
    createsWorktree
      ? {
          ...repoAtCap,
          diskShortage: { volume: "worktree" as const, freeBytes: 1234 },
        }
      : undefined,
  );

/**
 * An admission with room for `slots.free` more starts, as a repository near its cap has: each
 * start it admits takes one, and with none free it refuses with `repoAtCap`.
 */
export const layerFreeSlots = (
  slots: { free: number },
  onReserve?: (input: RepoConcurrencyCheckInput) => void,
) =>
  layerTest({
    withReservation: (input, use) =>
      Effect.gen(function* () {
        onReserve?.(input);
        const decision = {
          ...repoAtCap,
          allowed: slots.free > 0,
          activeCount: repoAtCap.limit - slots.free,
        };
        if (slots.free <= 0) return { admitted: false as const, decision };
        slots.free -= 1;
        return { admitted: true as const, decision, value: yield* use(decision) };
      }),
  });
