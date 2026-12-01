import { describe, expect, it } from "vite-plus/test";

import {
  NOTIFICATION_SOUND_BURST_MS,
  NOTIFICATION_SOUND_MAX_PER_WINDOW,
  NOTIFICATION_SOUND_RATE_WINDOW_MS,
  createNotificationSoundGate,
} from "./notificationSoundGate";

const at = (now: number, event: "done" | "needsYou" | "failed", threadIsFocused = false) => ({
  event,
  now,
  threadIsFocused,
});

/** Checks the event and, when it may play, records it as started. */
const play = (
  gate: ReturnType<typeof createNotificationSoundGate>,
  request: ReturnType<typeof at>,
) => {
  const allowed = gate.allows(request);
  if (allowed) gate.record(request.event, request.now);
  return allowed;
};

describe("createNotificationSoundGate", () => {
  it("drops same-priority events inside a burst and plays again after it", () => {
    const gate = createNotificationSoundGate();
    expect(play(gate, at(0, "done"))).toBe(true);
    expect(play(gate, at(1, "done"))).toBe(false);
    expect(play(gate, at(NOTIFICATION_SOUND_BURST_MS - 1, "done"))).toBe(false);
    expect(play(gate, at(NOTIFICATION_SOUND_BURST_MS, "done"))).toBe(true);
  });

  it("plays a higher-priority event once within a burst and drops lower ones", () => {
    const gate = createNotificationSoundGate();
    expect(play(gate, at(0, "done"))).toBe(true);
    expect(play(gate, at(100, "needsYou"))).toBe(true);
    expect(play(gate, at(200, "needsYou"))).toBe(false);
    expect(play(gate, at(300, "done"))).toBe(false);
    expect(play(gate, at(400, "failed"))).toBe(true);
    expect(play(gate, at(500, "failed"))).toBe(false);
    expect(play(gate, at(600, "needsYou"))).toBe(false);
  });

  it("allows at most four sounds per rolling window", () => {
    const gate = createNotificationSoundGate();
    const step = NOTIFICATION_SOUND_BURST_MS;
    for (let index = 0; index < NOTIFICATION_SOUND_MAX_PER_WINDOW; index += 1) {
      expect(play(gate, at(index * step, "done"))).toBe(true);
    }
    expect(play(gate, at(NOTIFICATION_SOUND_MAX_PER_WINDOW * step, "done"))).toBe(false);
    expect(play(gate, at(NOTIFICATION_SOUND_RATE_WINDOW_MS, "done"))).toBe(true);
  });

  it("stays silent for the focused thread without using the budget", () => {
    const gate = createNotificationSoundGate();
    for (let index = 0; index < 10; index += 1) {
      expect(play(gate, at(index * 2000, "failed", true))).toBe(false);
    }
    expect(play(gate, at(20_000, "done"))).toBe(true);
  });

  it("leaves no budget used and opens no burst when a check is not recorded", () => {
    const gate = createNotificationSoundGate();
    for (let index = 0; index < 2 * NOTIFICATION_SOUND_MAX_PER_WINDOW; index += 1) {
      expect(gate.allows(at(0, "done"))).toBe(true);
    }
    expect(gate.allows(at(0, "failed"))).toBe(true);
    expect(play(gate, at(1, "done"))).toBe(true);
  });
});
