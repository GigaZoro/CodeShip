import {
  EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskOneMachineDecision,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getFormattingLocale } from "~/i18n";
import { lastOneMachineDecisionLabel, scheduledTaskRowStatus } from "./scheduledTasksTable.logic";

const copy = (patch: Partial<ScheduledTask>) =>
  ({ enabled: true, lastRunStatus: "never", ...patch }) as ScheduledTask;

describe("scheduledTaskRowStatus", () => {
  it("is active for an enabled task that is not failing", () => {
    expect(scheduledTaskRowStatus([copy({ lastRunStatus: "succeeded" })])).toBe("active");
  });

  it("is paused when no copy is enabled", () => {
    expect(scheduledTaskRowStatus([copy({ enabled: false }), copy({ enabled: false })])).toBe(
      "paused",
    );
  });

  it("is running while any copy runs", () => {
    expect(scheduledTaskRowStatus([copy({}), copy({ lastRunStatus: "running" })])).toBe("running");
  });

  it("lets one failing copy mark the whole shared task, even when paused", () => {
    expect(
      scheduledTaskRowStatus([copy({ enabled: false }), copy({ lastRunStatus: "failed" })]),
    ).toBe("failing");
  });

  it("does not call a held-occurrence skip a failure", () => {
    expect(
      scheduledTaskRowStatus([copy({ lastRunStatus: "failed", lastActualRunFailed: false })]),
    ).toBe("active");
  });
});

describe("lastOneMachineDecisionLabel", () => {
  const LAPTOP = EnvironmentId.make("laptop");
  const HOME_PC = EnvironmentId.make("home-pc");
  const at = "2027-01-01T09:00:00.000Z";
  const time = new Date(at).toLocaleString(getFormattingLocale());
  const view = {
    oneMachine: true,
    labelOf: (id: EnvironmentId) => (id === LAPTOP ? "Laptop" : "Home PC"),
  };
  const label = (decision: Partial<ScheduledTaskOneMachineDecision> | null, shown = view) =>
    lastOneMachineDecisionLabel(shown, LAPTOP, {
      lastOneMachineDecision:
        decision === null ? null : { at, ranOn: HOME_PC, unchecked: [], ...decision },
    });

  it.each([
    ["ran it", { outcome: "ran" }, `Skipped ${time}: Home PC ran it`],
    ["found no work", { outcome: "no_work" }, `Skipped ${time}: Home PC found no work`],
    [
      "was not seen running it",
      { outcome: "unknown" },
      `Skipped ${time}: Home PC took it, but was not seen running it`,
    ],
    ["had it, by an older version's word", {}, `Skipped ${time}: Home PC ran it`],
    [
      "follows another version",
      { otherVersion: true },
      `Skipped ${time}: Home PC runs another version of T3.CodeShip. Update both machines.`,
    ],
  ] as const)("names the other machine that %s", (_name, decision, text) => {
    expect(label(decision)).toBe(text);
  });

  it("names this machine when it ran the occurrence, and none that could not confirm it", () => {
    expect(label({ ranOn: null })).toBe(`Laptop ran it last, at ${time}`);
    expect(label({ ranOn: null, unconfirmed: true })).toBe(
      `Skipped ${time}: too few machines answered to confirm it`,
    );
  });

  it("says nothing before a decision, or for a task each machine runs", () => {
    expect(label(null)).toBeNull();
    expect(label({ outcome: "ran" }, { ...view, oneMachine: false })).toBeNull();
  });
});
