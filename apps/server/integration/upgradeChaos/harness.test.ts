import { describe, expect, it, vi } from "@effect/vitest";

import { killIfRunning, liveAgentPids } from "./harness.ts";

// The process that runs this test has the pid every agent below wrote with.
const REUSED_PID = process.pid;
const AFTER_ITS_START = Date.parse("2100-01-01T00:00:00Z");
const BEFORE_ITS_START = Date.parse("2000-01-01T00:00:00Z");
const agentEvent = (agentId: string, event: string, at = AFTER_ITS_START) => ({
  agentId,
  pid: REUSED_PID,
  at,
  event,
});

// Windows gives a new process the pid of one that ended, often within seconds.
describe("liveAgentPids with a reused pid", () => {
  it("finds a live agent that got the pid of one that exited", async () => {
    const recorded = [
      agentEvent("exited", "started"),
      agentEvent("exited", "exit"),
      agentEvent("live", "started"),
    ];
    expect(await liveAgentPids(recorded, new Set())).toEqual([REUSED_PID]);
  });

  it("finds a live agent that got the pid of one the test killed", async () => {
    const recorded = [agentEvent("killed", "started"), agentEvent("live", "started")];
    expect(await liveAgentPids(recorded, new Set(["killed"]))).toEqual([REUSED_PID]);
  });

  it("leaves out a pid whose last agent exited, though a crashed one had it before", async () => {
    const recorded = [
      agentEvent("crashed", "started"),
      agentEvent("exited", "started"),
      agentEvent("exited", "exit"),
    ];
    expect(await liveAgentPids(recorded, new Set())).toEqual([]);
  });

  it("leaves out a stranger that got the pid of an agent that ended without an exit", async () => {
    const recorded = [agentEvent("crashed", "started", BEFORE_ITS_START)];
    expect(await liveAgentPids(recorded, new Set())).toEqual([]);
  });
});

// The cleanup looks up start times before it kills, which gives an agent time to exit by itself.
describe("killIfRunning", () => {
  it("accepts a process that already ended", () => {
    const beyondEveryPid = 2 ** 31 - 1;
    expect(() => killIfRunning(beyondEveryPid)).not.toThrow();
  });

  it("reports a process it may not kill", () => {
    const refused = Object.assign(new Error("not permitted"), { code: "EPERM" });
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw refused;
    });
    try {
      expect(() => killIfRunning(REUSED_PID)).toThrow(refused);
    } finally {
      kill.mockRestore();
    }
  });
});
