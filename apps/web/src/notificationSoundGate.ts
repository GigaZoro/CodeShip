export type NotificationSoundEvent = "done" | "needsYou" | "failed";

export const NOTIFICATION_SOUND_BURST_MS = 1500;
export const NOTIFICATION_SOUND_RATE_WINDOW_MS = 60_000;
export const NOTIFICATION_SOUND_MAX_PER_WINDOW = 4;

const PRIORITY: Record<NotificationSoundEvent, number> = { done: 0, needsYou: 1, failed: 2 };

export interface NotificationSoundRequest {
  readonly event: NotificationSoundEvent;
  readonly now: number;
  /** The window is visible and focused on the thread this event belongs to. */
  readonly threadIsFocused: boolean;
}

/**
 * Decides which per-event sounds actually play. Time and focus come from the caller.
 * `allows` only checks; `record` spends budget and opens the burst once a sound has started.
 */
export function createNotificationSoundGate() {
  let burstStart = Number.NEGATIVE_INFINITY;
  let burstPriority = -1;
  let played: number[] = [];

  const recent = (now: number) =>
    played.filter((at) => now - at < NOTIFICATION_SOUND_RATE_WINDOW_MS);

  return {
    allows({ event, now, threadIsFocused }: NotificationSoundRequest): boolean {
      if (threadIsFocused) return false;
      if (recent(now).length >= NOTIFICATION_SOUND_MAX_PER_WINDOW) return false;
      const inBurst = now - burstStart < NOTIFICATION_SOUND_BURST_MS;
      return !inBurst || PRIORITY[event] > burstPriority;
    },
    record(event: NotificationSoundEvent, now: number) {
      played = recent(now);
      if (now - burstStart >= NOTIFICATION_SOUND_BURST_MS) burstStart = now;
      burstPriority = PRIORITY[event];
      played.push(now);
    },
  };
}
