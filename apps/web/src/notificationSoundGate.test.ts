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

describe("createNotificationSoundGate", () => {
  it("drops same-priority events inside a burst and plays again after it", () => {
    const gate = createNotificationSoundGate();
    expect(gate.shouldPlay(at(0, "done"))).toBe(true);
    expect(gate.shouldPlay(at(NOTIFICATION_SOUND_BURST_MS - 1, "done"))).toBe(false);
    expect(gate.shouldPlay(at(NOTIFICATION_SOUND_BURST_MS - 1, "done"))).toBe(false);
    expect(gate.shouldPlay(at(NOTIFICATION_SOUND_BURST_MS, "done"))).toBe(true);
  });

  it("plays a higher-priority event once within a burst and drops lower ones", () => {
    const gate = createNotificationSoundGate();
    expect(gate.shouldPlay(at(0, "done"))).toBe(true);
    expect(gate.shouldPlay(at(100, "needsYou"))).toBe(true);
    expect(gate.shouldPlay(at(200, "needsYou"))).toBe(false);
    expect(gate.shouldPlay(at(300, "done"))).toBe(false);
    expect(gate.shouldPlay(at(400, "failed"))).toBe(true);
    expect(gate.shouldPlay(at(500, "failed"))).toBe(false);
    expect(gate.shouldPlay(at(600, "needsYou"))).toBe(false);
  });

  it("allows at most four sounds per rolling window", () => {
    const gate = createNotificationSoundGate();
    const step = NOTIFICATION_SOUND_BURST_MS;
    for (let index = 0; index < NOTIFICATION_SOUND_MAX_PER_WINDOW; index += 1) {
      expect(gate.shouldPlay(at(index * step, "done"))).toBe(true);
    }
    expect(gate.shouldPlay(at(NOTIFICATION_SOUND_MAX_PER_WINDOW * step, "done"))).toBe(false);
    expect(gate.shouldPlay(at(NOTIFICATION_SOUND_RATE_WINDOW_MS, "done"))).toBe(true);
  });

  it("stays silent for the focused thread without using the budget", () => {
    const gate = createNotificationSoundGate();
    for (let index = 0; index < 10; index += 1) {
      expect(gate.shouldPlay(at(index * 2000, "failed", true))).toBe(false);
    }
    expect(gate.shouldPlay(at(20_000, "done"))).toBe(true);
  });
});
