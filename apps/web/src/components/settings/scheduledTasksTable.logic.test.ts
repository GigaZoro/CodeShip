import type { ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scheduledTaskRowStatus } from "./scheduledTasksTable.logic";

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
