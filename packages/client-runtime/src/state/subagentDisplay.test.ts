import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isBackgroundCommand,
  subagentCardDetail,
  subagentDetailPreview,
  subagentGroupSummary,
  subagentTitle,
  waitingOnTasksLabel,
} from "./subagentDisplay.js";

describe("background command presentation", () => {
  const agent = { origin: "app_owned", childThreadId: null, status: "failed" } as const;
  const command = {
    ...agent,
    command: { command: "vp test run", cwd: "/repo", logPath: "/logs/test", timeoutMinutes: 5 },
  };

  it("counts commands separately from agents without changing the failure signal", () => {
    expect(subagentGroupSummary([command, command])).toEqual({
      label: "2 commands",
      failed: true,
      active: false,
    });
    expect(subagentGroupSummary([agent, agent]).label).toBe("2 subagents");
    expect(subagentGroupSummary([command, { ...agent, status: "running" }])).toEqual({
      label: "2 tasks",
      failed: true,
      active: true,
    });
  });

  it.each([
    { title: "Unit tests", prompt: "vp test run", expected: "Unit tests" },
    { title: null, prompt: "vp test run", expected: "vp test run" },
    { title: " ", prompt: " vp test run ", expected: "vp test run" },
    { title: null, prompt: " ", expected: "Subagent" },
  ])("titles a task called $title that was asked for $prompt", ({ title, prompt, expected }) => {
    expect(subagentTitle({ title, prompt })).toBe(expected);
  });

  it.each([
    { tasks: [command], label: "Waiting on a command" },
    { tasks: [command, command], label: "Waiting on 2 commands" },
    { tasks: [command, agent], label: "Waiting on 2 tasks" },
    { tasks: [agent], label: "Waiting on a subagent" },
    { tasks: [agent, agent], label: "Waiting on 2 subagents" },
  ])("says what a parked run waits on: $label", ({ tasks, label }) => {
    expect(waitingOnTasksLabel(tasks)).toBe(label);
  });

  it("requires an app-owned command without a local or remote child", () => {
    expect(isBackgroundCommand({ ...command, origin: "provider_native" })).toBe(false);
    const threadId = ThreadId.make("child");
    const remoteChild = { threadId, environmentId: EnvironmentId.make("linked"), label: "remote" };
    expect(isBackgroundCommand({ ...command, childThreadId: threadId })).toBe(false);
    expect(isBackgroundCommand({ ...command, remoteChild })).toBe(false);
  });
});

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });
});

it.each([279, 280, 281])("preserves the preview boundary at %i characters", (length) => {
  const result = "x".repeat(length);
  expect(subagentDetailPreview({ status: "completed", result })).toBe(
    length > 280 ? "x".repeat(280) + "…" : result,
  );
});

it("normalizes Unicode whitespace and ignores a large hidden suffix", () => {
  const progress = " \u00a0Reading\tfiles\n" + "x".repeat(1_000_000);
  expect(subagentDetailPreview({ status: "running", progress })).toBe(
    "Reading files " + "x".repeat(266) + "…",
  );
  expect(
    subagentDetailPreview({ status: "completed", result: "x".repeat(280) + " \n\u2028" }),
  ).toBe("x".repeat(280));
  expect(subagentDetailPreview({ status: "completed", result: "x".repeat(279) + " \n y" })).toBe(
    "x".repeat(279) + "…",
  );
  expect(
    subagentDetailPreview({ status: "running", progress: "\uFEFF\u2029", result: " Done " }),
  ).toBe("Done");
  expect(subagentDetailPreview({ status: "failed", result: "x".repeat(279) + "😀" })).toBe(
    "x".repeat(279) + "…",
  );
});

describe("subagentCardDetail", () => {
  it.each([
    ["![screenshot](screenshots/shot.png) Verified", "screenshot Verified"],
    ["[docs](https://en.wikipedia.org/wiki/T3_(protocol))", "docs"],
    ["[report](outputs/report%20(final).md)", "report"],
    ["[report](outputs/report\\(final.md)", "report"],
  ])("strips image and link markup from %s", (detail, expected) => {
    expect(subagentCardDetail(detail)).toBe(expected);
  });
});
