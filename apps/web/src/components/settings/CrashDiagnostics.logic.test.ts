import { describe, expect, it } from "vite-plus/test";

import { crashIncidentTitle } from "./CrashDiagnostics.logic";

describe("crashIncidentTitle", () => {
  it("formats each server_start reason cleanly", () => {
    expect(
      crashIncidentTitle({ at: "2026-12-09T00:00:00Z", type: "server_start", reason: "crash" }),
    ).toBe("Server crashed and started again");
    expect(
      crashIncidentTitle({
        at: "2026-12-09T00:00:00Z",
        type: "server_start",
        reason: "host-restart",
      }),
    ).toBe("Server stopped when its computer restarted");
    expect(
      crashIncidentTitle({ at: "2026-12-09T00:00:00Z", type: "server_start", reason: "update" }),
    ).toBe("Server restarted for an update");
    expect(
      crashIncidentTitle({ at: "2026-12-09T00:00:00Z", type: "server_start", reason: "restart" }),
    ).toBe("Server restarted");
    expect(
      crashIncidentTitle({ at: "2026-12-09T00:00:00Z", type: "server_start", reason: "manual" }),
    ).toBe("Server was stopped and started again");
    expect(crashIncidentTitle({ at: "2026-12-09T00:00:00Z", type: "server_start" })).toBe(
      "Server started",
    );
    expect(
      crashIncidentTitle({
        at: "2026-12-09T00:00:00Z",
        type: "server_start",
        reason: "crash",
        securityKill: { agent: "sentineld_helper", at: "2026-12-08T23:00:00Z" },
      }),
    ).toBe("Security software stopped the server");
  });

  it("formats stall, scope_exit, ws_disconnect, and service_membership incidents", () => {
    expect(
      crashIncidentTitle({ at: "2026-12-09T00:00:00Z", type: "stall", durationMs: 3_200 }),
    ).toBe("Server froze for 3.20 s");
    expect(
      crashIncidentTitle({
        at: "2026-12-09T00:00:00Z",
        type: "scope_exit",
        subject: "command",
      }),
    ).toBe("A command process ran out of memory and was stopped");
    expect(
      crashIncidentTitle({ at: "2026-12-09T00:00:00Z", type: "ws_disconnect", count: 4 }),
    ).toBe("4 clients disconnected at once");
    expect(
      crashIncidentTitle({
        at: "2026-12-09T00:00:00Z",
        type: "service_membership",
        subject: "stray-proc",
      }),
    ).toBe("Unexpected processes in the server's service: stray-proc");
  });
});
