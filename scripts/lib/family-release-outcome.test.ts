// @effect-diagnostics nodeBuiltinImport:off - reads the message Node's assert writes.
import * as NodeUtil from "node:util";
import { describe, expect, it } from "vite-plus/test";
import {
  assertLastRun,
  assertReleaseOutcome,
  releaseRows,
  serverProblems,
} from "./family-release-outcome.ts";

const queued = { path: "/checkout", state: "active", stage: "queued", body: "{}" };
const rows = releaseRows(queued);
const released = { row: rows.released, directory: false, registered: false };
const kept = { row: queued, directory: true, registered: true };

const thrownBy = (check: () => void) => {
  try {
    check();
  } catch (error) {
    return error;
  }
  return undefined;
};
const failure = (input: Parameters<typeof assertReleaseOutcome>[0]) =>
  thrownBy(() => assertReleaseOutcome(input));

describe("assertReleaseOutcome", () => {
  it("releases a settled family whose member's last run failed", () => {
    const input = { scenario: "failed", queued, reason: undefined } as const;
    expect(failure({ ...input, actual: released })).toBeUndefined();
    expect(failure({ ...input, actual: kept })).toMatchObject({ code: "ERR_ASSERTION" });
  });

  it("keeps a failed chat that was reopened after its request", () => {
    const input = { scenario: "failed-reopened", queued, reason: undefined } as const;
    expect(failure({ ...input, actual: kept })).toBeUndefined();
    expect(failure({ ...input, actual: released })).toMatchObject({ code: "ERR_ASSERTION" });
  });

  it.each([
    ["without an entry in cleanup's report", undefined, "cleanup reported no entry"],
    ["with cleanup's reason", "Open terminal", "Open terminal"],
  ])("names the scenario and shows both values %s", (_, reason, detail) => {
    const error = failure({ scenario: "singleton", queued, actual: kept, reason });

    expect(error).toMatchObject({ code: "ERR_ASSERTION", actual: kept, expected: released });
    // check:changed runs tests with colors on, and Node then puts codes between a sign and its value.
    const message = NodeUtil.stripVTControlCharacters(String(error));
    expect(message).toContain("singleton");
    expect(message).toContain(detail);
    expect(message).toMatch(/\+\s+stage: 'queued'/);
    expect(message).toMatch(/-\s+stage: 'released'/);
  });

  it.each([
    ["its folder", { ...released, directory: true }],
    ["its Git registration", { ...released, registered: true }],
  ])("fails when a released checkout still has %s", (_, actual) => {
    expect(failure({ scenario: "singleton", queued, actual, reason: undefined })).toMatchObject({
      code: "ERR_ASSERTION",
    });
  });
});

describe("assertLastRun", () => {
  const phase = "resuming the failed checkout";
  const chat = {
    thread: { id: "thread-7" },
    runs: [
      { id: "run-1", status: "failed" },
      { id: "run-2", status: "failed" },
    ],
    turnItems: [
      { type: "error", runId: "run-1", failure: { message: "An earlier failure" } },
      {
        type: "error",
        runId: "run-2",
        failure: { message: "Could not start", detail: "SpawnError EBUSY" },
      },
    ],
  } as const;

  it("passes when the last run ended as expected", () => {
    expect(thrownBy(() => assertLastRun(chat, "failed", phase))).toBeUndefined();
  });

  it("says where, which chat and why when the last run ended another way", () => {
    const error = thrownBy(() => assertLastRun(chat, "completed", phase));

    expect(error).toMatchObject({
      code: "ERR_ASSERTION",
      actual: "failed",
      expected: "completed",
    });
    expect(String(error)).toContain(
      "While resuming the failed checkout, the last run of thread-7 ended failed, not completed: Could not start SpawnError EBUSY",
    );
  });

  it("says so when the run recorded no error", () => {
    const silent = { ...chat, turnItems: [] };

    expect(String(thrownBy(() => assertLastRun(silent, "completed", phase)))).toContain(
      "it recorded no error",
    );
  });
});

describe("serverProblems", () => {
  const warning = ["[03:21:48.300] WARN (#3): keybindings failed {", "  path: '/x'", "}"];

  it("keeps only the warnings and errors of a server log, with their details", () => {
    const error = [
      "[03:21:48.202] ERROR (#2): provider-turn-start.failed",
      "  {",
      "    code: 'workspace_missing'",
      "  }",
    ];
    const log = ["[03:21:48.100] INFO (#1): listening", ...error, ...warning, ""].join("\n");

    expect(serverProblems(log)).toBe([...error, ...warning].join("\n"));
  });

  it("leaves out the pairing banner right after a warning, its QR code included", () => {
    const banner = [
      "T3.CodeShip server is ready.",
      "Token: PAIRING",
      "Pairing URL: http://127.0.0.1:5000/pair#token=PAIRING",
      "",
      "  █▀▀▀█ ▄▀  ",
      "",
    ];

    expect(serverProblems([...warning, ...banner].join("\n"))).toBe(warning.join("\n"));
  });

  it("redacts a credential inside a warning", () => {
    expect(serverProblems("[03:21:48.300] WARN (#3): refused token=PAIRING")).not.toContain(
      "PAIRING",
    );
  });
});
