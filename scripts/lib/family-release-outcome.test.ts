// @effect-diagnostics nodeBuiltinImport:off - reads the message Node's assert writes.
import * as NodeUtil from "node:util";
import { describe, expect, it } from "vite-plus/test";
import { assertReleaseOutcome, releaseRows } from "./family-release-outcome.ts";

const queued = { path: "/checkout", state: "active", stage: "queued", body: "{}" };
const rows = releaseRows(queued);
const released = { row: rows.released, directory: false, registered: false };
const kept = { row: queued, directory: true, registered: true };

const failure = (input: Parameters<typeof assertReleaseOutcome>[0]) => {
  try {
    assertReleaseOutcome(input);
  } catch (error) {
    return error;
  }
  return undefined;
};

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
