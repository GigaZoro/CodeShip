import { RegistryContext } from "@effect/atom-react";
import type { AsyncResult, Atom } from "effect/reactivity";
import { useContext, useEffect, useState } from "react";

import { decodePeerTargets, encodePeerTargets, type PeerTarget } from "./peerTargets";

/**
 * Each read starts a provider on the other machine, so a fleet of dozens is read a few at a
 * time rather than all at once.
 */
const MAX_PEER_READS_IN_FLIGHT = 4;

export type PeerRead<A> = AsyncResult.AsyncResult<A, unknown>;

export interface PeerReads<A> {
  /** Per peer, in order; null until that peer's read has started. */
  readonly reads: ReadonlyArray<PeerRead<A> | null>;
  readonly total: number;
  /** Peers whose read has finished, with a list or a failure. */
  readonly settled: number;
}

const isSettled = (read: PeerRead<unknown> | null) =>
  read !== null && read._tag !== "Initial" && !read.waiting;

interface ReadSlot {
  held: boolean;
  unsubscribe: () => void;
}

/**
 * One in-flight count for the page's whole life: changing the peers must not start a fresh
 * allowance while the old list's reads still run. Those linger, subscribed, until they settle.
 */
class ReadSlots {
  private inFlight = 0;
  private wake: () => void = () => {};
  private readonly lingering = new Set<ReadSlot>();

  hasRoom() {
    return this.inFlight < MAX_PEER_READS_IN_FLIGHT;
  }

  /** The queue to start when a slot frees: the current peer list's. */
  startQueueWith(wake: () => void) {
    this.wake = wake;
  }

  acquire(): ReadSlot {
    this.inFlight += 1;
    return { held: true, unsubscribe: () => {} };
  }

  release(slot: ReadSlot, retired: boolean) {
    if (!slot.held) return;
    slot.held = false;
    this.inFlight -= 1;
    if (retired) {
      this.lingering.delete(slot);
      slot.unsubscribe();
    }
    this.wake();
  }

  /** A peer list ended: settled reads unsubscribe now, the others when they settle. */
  retire(slots: ReadonlyArray<ReadSlot>) {
    for (const slot of slots) {
      if (slot.held) this.lingering.add(slot);
      else slot.unsubscribe();
    }
  }

  /** The page unmounted: every read still running is let go. */
  dispose() {
    this.wake = () => {};
    for (const slot of this.lingering) this.release(slot, true);
  }
}

/**
 * Reads every peer with at most MAX_PEER_READS_IN_FLIGHT in flight; the next starts when one
 * settles (an answer and no refresh running). `readFor` must be stable: subscribing starts a
 * read. Answers stay subscribed until the peers change or the page unmounts.
 */
export function usePeerReads<A>(
  peers: ReadonlyArray<PeerTarget>,
  readFor: (peer: PeerTarget) => Atom.Atom<PeerRead<A>>,
): PeerReads<A> {
  const registry = useContext(RegistryContext);
  const key = encodePeerTargets(peers);
  const [slots] = useState(() => new ReadSlots());
  const [state, setState] = useState<{
    readonly key: string;
    readonly reads: ReadonlyArray<PeerRead<A> | null>;
  }>({ key, reads: [] });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds one registry subscription per started peer read until the peers change or the page unmounts, and mirrors what they answer
  useEffect(() => {
    const targets = decodePeerTargets(key);
    const reads: Array<PeerRead<A> | null> = targets.map(() => null);
    const started: Array<ReadSlot> = [];
    // A cursor object, not `let`: React Compiler cannot lower `++` on a variable a closure captures.
    const cursor = { next: 0 };
    let active = true;
    const startMore = () => {
      if (!active) return;
      while (slots.hasRoom() && cursor.next < targets.length) {
        const index = cursor.next;
        cursor.next += 1;
        const slot = slots.acquire();
        started.push(slot);
        slot.unsubscribe = registry.subscribe(
          readFor(targets[index]!),
          (read) => {
            reads[index] = read;
            if (active) setState({ key, reads: [...reads] });
            if (isSettled(read)) slots.release(slot, !active);
          },
          { immediate: true },
        );
      }
    };
    slots.startQueueWith(startMore);
    startMore();
    return () => {
      active = false;
      slots.retire(started);
    };
  }, [registry, slots, key, readFor]);

  // After the reads' effect, so on unmount its cleanup has already handed over what still runs.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the registry subscriptions of reads still running when the page unmounts
  useEffect(() => () => slots.dispose(), [slots]);

  const reads = state.key === key ? state.reads : [];
  const padded = peers.map((_, index) => reads[index] ?? null);
  return { reads: padded, total: peers.length, settled: padded.filter(isSettled).length };
}
