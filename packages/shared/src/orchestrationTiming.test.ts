import { describe, expect, it } from "vite-plus/test";

import { deriveSubagentElapsedMs, formatDuration } from "./orchestrationTiming.ts";
import { formatLiveDuration } from "./orchestrationTimingCopy.ts";

it("keeps integer live timers accurate and never shrinks at minute or hour boundaries", () => {
  let width = 0;
  for (let second = 0; second <= 7200; second++) {
    const label = formatLiveDuration(second * 1000 + 999);
    const parts = /^(?:(\d+)h )?(?:(\d+)m )?(\d+)s$/.exec(label);
    if (
      !parts ||
      label.length < width ||
      Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3]) !== second
    ) {
      throw new Error(`Invalid timer at ${second}s: ${label}`);
    }
    width = label.length;
  }
  expect(formatLiveDuration(3600000)).toBe("1h 00m 00s");
});

describe("deriveSubagentElapsedMs", () => {
  const startedAt = "2026-09-21T12:00:00.000Z";
  const completedAt = "2026-09-21T12:00:10.000Z";
  const now = Date.parse("2026-09-21T13:00:00.000Z");
  it.each(["idle", "completed", "failed"] as const)(
    "does not count the age of %s work with unknown completion timing",
    (status) => {
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt: null }, now)).toBeNull();
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt }, now)).toBe(10_000);
    },
  );
  it("counts a resumed activation despite a stale previous completion timestamp", () => {
    expect(deriveSubagentElapsedMs({ status: "running", startedAt, completedAt }, now)).toBe(
      3_600_000,
    );
    expect(
      deriveSubagentElapsedMs({ status: "running", startedAt: null, completedAt: null }, now),
    ).toBeNull();
  });
});

describe("formatDuration", () => {
  it.each([
    [0, "0ms"],
    [0.2, "1ms"],
    [-5, "0ms"],
    [1_500, "1.5s"],
    [59_000, "59s"],
    [59_500, "1m 0s"],
    [60_000, "1m 0s"],
    [720_000, "12m 0s"],
    [736_000, "12m 16s"],
    [3_600_000, "1h"],
    [3_660_000, "1h 1m 0s"],
  ] as const)("formats %d ms as %s", (durationMs, text) => {
    expect(formatDuration(durationMs)).toBe(text);
  });
});
