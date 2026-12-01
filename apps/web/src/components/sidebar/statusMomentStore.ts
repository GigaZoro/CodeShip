import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  hasUnseenCompletion,
  resolveThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { isListedThreadLineage } from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";
import { useEffect, useState } from "react";

import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import {
  EMPTY_STATUS_MOMENT_MEMORY,
  nextStatusMoments,
  STATUS_MOMENT_DURATION_MS,
  type StatusMoment,
  type StatusMomentKind,
  type StatusMomentMemory,
  type StatusMomentSnapshot,
} from "./statusMoments";

const listeners = new Map<string, Set<(moment: StatusMoment) => void>>();

export function publishStatusMoment(moment: StatusMoment): void {
  for (const listener of listeners.get(moment.key) ?? []) listener(moment);
}

/** Plays a moment on the rows mounted when a transition happens; a row mounted later plays nothing. */
export function startStatusMoments(registry: AtomRegistry.AtomRegistry): () => void {
  let memory: StatusMomentMemory = EMPTY_STATUS_MOMENT_MEMORY;
  const update = () => {
    const liveEnvironmentIds = registry.get(liveShellEnvironmentIdsAtom);
    const snapshots: StatusMomentSnapshot[] = [];
    const localVisits = useUiStateStore.getState().threadLastVisitedAtById;
    for (const thread of registry.get(environmentThreadShells.quietThreadShellsAtom)) {
      if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) continue;
      if (!liveEnvironmentIds.has(thread.environmentId)) continue;
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localVisits[key]);
      snapshots.push({
        key,
        status: resolveThreadStatus(thread),
        completedAt: thread.latestRun?.completedAt ?? null,
        unseen: hasUnseenCompletion({ ...thread, lastVisitedAt }),
      });
    }
    const next = nextStatusMoments(memory, snapshots, performance.now(), (key) =>
      listeners.has(key),
    );
    memory = next.memory;
    for (const moment of next.moments) publishStatusMoment(moment);
  };
  const unsubscribes = [
    registry.subscribe(environmentThreadShells.quietThreadShellsAtom, update),
    registry.subscribe(liveShellEnvironmentIdsAtom, update),
  ];
  update();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

/** The moment playing on this row now, or null; it clears itself once the one-shot has run. */
export function useStatusMoment(threadKey: string): StatusMomentKind | null {
  const [playing, setPlaying] = useState<StatusMomentKind | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to a store outside React; a row only learns of transitions after it mounted
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listener = (moment: StatusMoment) => {
      clearTimeout(timer);
      setPlaying(moment.kind);
      timer = setTimeout(() => setPlaying(null), STATUS_MOMENT_DURATION_MS + 100);
    };
    const set = listeners.get(threadKey) ?? new Set();
    set.add(listener);
    listeners.set(threadKey, set);
    return () => {
      clearTimeout(timer);
      set.delete(listener);
      if (set.size === 0) listeners.delete(threadKey);
    };
  }, [threadKey]);
  return playing;
}
