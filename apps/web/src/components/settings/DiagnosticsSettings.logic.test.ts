import { DateTime } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  formatDiagnosticsDuration,
  formatShortProcessName,
  groupRecentFailures,
} from "./DiagnosticsSettings.logic";

it("groups repeated failures without losing any occurrence or combining distinct causes", () => {
  const latest = {
    name: "sync",
    cause: "read:failed",
    durationMs: 42,
    endedAt: DateTime.makeUnsafe(3000),
    traceId: "trace-1",
    spanId: "span-1",
  };
  const differentCause = { ...latest, cause: "write:failed", spanId: "span-2" };
  const older = { ...latest, durationMs: 18, endedAt: DateTime.makeUnsafe(1000), spanId: "span-3" };
  const differentName = { ...latest, name: "sync:read", cause: "failed", spanId: "span-4" };
  expect(groupRecentFailures([latest, differentCause, older, differentName])).toEqual([
    [latest, older],
    [differentCause],
    [differentName],
  ]);
});

describe("formatDiagnosticsDuration", () => {
  it("prints durations that round up to a second in seconds", () => {
    expect([999.4, 999.6, 1_000].map(formatDiagnosticsDuration)).toEqual(["999 ms", "1 s", "1 s"]);
  });
});

describe("formatShortProcessName", () => {
  it("keeps a character whole when a long process name is cut", () => {
    const name = formatShortProcessName(`/tmp/${"n".repeat(38)}😀tail-of-a-long-name`);
    expect(name).toBe(`${"n".repeat(38)}...`);
  });
});
