import type { ThreadStatus } from "@t3tools/client-runtime/state/thread-status";

export type StatusMomentKind = "done" | "needsYou" | "failed";

/** Transitions closer together than this fold into the moment that opened the burst. */
export const STATUS_MOMENT_COALESCE_MS = 1500;
/** Longer than the longest one-shot animation in index.css, so a row clears its marker after it. */
export const STATUS_MOMENT_DURATION_MS = 500;

export interface StatusMomentSnapshot {
  readonly key: string;
  readonly status: ThreadStatus;
  /** Changes each time the thread finishes a run. */
  readonly completedAt: string | null;
  /** A finished turn the user has not opened; a completion on a seen thread has no marker to settle into. */
  readonly unseen: boolean;
}

interface StatusMomentThreadMemory {
  readonly kind: Exclude<StatusMomentKind, "done"> | null;
  readonly completedAt: string | null;
}

export interface StatusMomentMemory {
  readonly threads: ReadonlyMap<string, StatusMomentThreadMemory>;
  /** Monotonic time of the last emitted moment. */
  readonly lastEmittedAtMs: number | null;
  readonly seq: number;
}

export interface StatusMoment {
  readonly key: string;
  readonly kind: StatusMomentKind;
  readonly seq: number;
}

export const EMPTY_STATUS_MOMENT_MEMORY: StatusMomentMemory = {
  threads: new Map(),
  lastEmittedAtMs: null,
  seq: 0,
};

function persistentKind(status: ThreadStatus): StatusMomentThreadMemory["kind"] {
  if (status === "approval" || status === "input" || status === "request") return "needsYou";
  if (status === "failed" || status === "limited") return "failed";
  return null;
}

const KIND_RANK: Record<StatusMomentKind, number> = { failed: 0, needsYou: 1, done: 2 };

/**
 * Finds the status transitions worth a one-shot moment. A thread seen for the first time only
 * records its state, so loading the app or reconnecting plays nothing. One moment opens a burst:
 * the most urgent transition whose row `canPlay` it; the 1.5 s window starts only when one plays.
 */
export function nextStatusMoments(
  previous: StatusMomentMemory,
  snapshots: ReadonlyArray<StatusMomentSnapshot>,
  nowMs: number,
  canPlay: (key: string, kind: StatusMomentKind) => boolean = () => true,
): { readonly memory: StatusMomentMemory; readonly moments: ReadonlyArray<StatusMoment> } {
  const threads = new Map<string, StatusMomentThreadMemory>();
  const transitions: Array<{ key: string; kind: StatusMomentKind }> = [];
  for (const snapshot of snapshots) {
    const kind = persistentKind(snapshot.status);
    threads.set(snapshot.key, { kind, completedAt: snapshot.completedAt });
    const before = previous.threads.get(snapshot.key);
    if (before === undefined) continue;
    if (kind !== null) {
      if (kind !== before.kind) transitions.push({ key: snapshot.key, kind });
    } else if (
      snapshot.unseen &&
      snapshot.completedAt !== null &&
      snapshot.completedAt !== before.completedAt
    ) {
      transitions.push({ key: snapshot.key, kind: "done" });
    }
  }
  const folded =
    previous.lastEmittedAtMs !== null &&
    nowMs - previous.lastEmittedAtMs < STATUS_MOMENT_COALESCE_MS;
  const chosen = folded
    ? undefined
    : transitions
        .toSorted((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind])
        .find(({ key, kind }) => canPlay(key, kind));
  if (chosen === undefined) return { memory: { ...previous, threads }, moments: [] };
  const seq = previous.seq + 1;
  return {
    memory: { threads, lastEmittedAtMs: nowMs, seq },
    moments: [{ key: chosen.key, kind: chosen.kind, seq }],
  };
}

/** The `data-status-moment` value for a row marker, set only while a moment of that marker plays. */
export function statusMomentAttribute(
  playing: StatusMomentKind | null,
  marker: string | null,
): StatusMomentKind | undefined {
  if (playing === null || marker === null) return undefined;
  const markerKind = playing === "done" ? "doneUnread" : playing;
  return markerKind === marker ? playing : undefined;
}
