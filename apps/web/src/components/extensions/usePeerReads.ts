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

/**
 * Reads every peer with at most MAX_PEER_READS_IN_FLIGHT in flight: the next peer's read starts
 * as an earlier one settles. `readFor` must be a stable function, and an atom is only subscribed
 * once its turn comes, which is what starts the read. Every read stays subscribed until the peers
 * change or the page unmounts, so answers stay on screen as later ones arrive.
 */
export function usePeerReads<A>(
  peers: ReadonlyArray<PeerTarget>,
  readFor: (peer: PeerTarget) => Atom.Atom<PeerRead<A>>,
): PeerReads<A> {
  const registry = useContext(RegistryContext);
  const key = encodePeerTargets(peers);
  const [state, setState] = useState<{
    readonly key: string;
    readonly reads: ReadonlyArray<PeerRead<A> | null>;
  }>({ key, reads: [] });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds one registry subscription per started peer read until the peers change or the page unmounts, and mirrors what they answer
  useEffect(() => {
    const targets = decodePeerTargets(key);
    const reads: Array<PeerRead<A> | null> = targets.map(() => null);
    const unsubscribes: Array<() => void> = [];
    let next = 0;
    let inFlight = 0;
    let active = true;
    const startMore = () => {
      if (!active) return;
      while (inFlight < MAX_PEER_READS_IN_FLIGHT && next < targets.length) {
        const index = next++;
        const target = targets[index]!;
        inFlight += 1;
        let finished = false;
        unsubscribes.push(
          registry.subscribe(
            readFor(target),
            (read) => {
              reads[index] = read;
              if (active) setState({ key, reads: [...reads] });
              if (!finished && isSettled(read)) {
                finished = true;
                inFlight -= 1;
                startMore();
              }
            },
            { immediate: true },
          ),
        );
      }
    };
    startMore();
    return () => {
      active = false;
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [registry, key, readFor]);

  const reads = state.key === key ? state.reads : [];
  const padded = peers.map((_, index) => reads[index] ?? null);
  return { reads: padded, total: peers.length, settled: padded.filter(isSettled).length };
}
