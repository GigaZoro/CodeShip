import { machineKey } from "@t3tools/client-runtime/state/manualSteps";
import { describe, expect, it } from "vite-plus/test";

import {
  countMachineThreads,
  manualStepCountsByMachine,
  sortMachineRows,
  type MachineSortKey,
} from "./machineTable";

const base = {
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  pendingGuestMessageCount: 0,
  interactionMode: "default",
  hasActionableProposedPlan: false,
  latestRun: null,
  archivedAt: null,
} as const;

describe("countMachineThreads", () => {
  it("counts a thread waiting on the user once, as needing you, and skips archived ones", () => {
    const counts = countMachineThreads([
      { ...base, runtime: { status: "running", activeRunId: "r1" } },
      { ...base, hasPendingApprovals: true, runtime: { status: "running", activeRunId: "r2" } },
      { ...base, hasPendingUserInput: true, runtime: null },
      { ...base, archivedAt: "2026-12-01T00:00:00.000Z", hasPendingApprovals: true, runtime: null },
      { ...base, runtime: null },
    ] as never);
    expect(counts).toEqual({ working: 1, needsYou: 2 });
  });
});

describe("manualStepCountsByMachine", () => {
  it("counts listed steps and detected sign-ins under the machine's name", () => {
    const counts = manualStepCountsByMachine({
      status: "listed",
      count: 7,
      readFailures: [{ machine: "Server" }],
      groups: [
        { machine: "Desk", steps: [{ machine: "Desk" }, { machine: "Desk" }], detected: [{}] },
        { machine: "Server", steps: [], detected: [{}] },
      ],
      classes: [{ steps: [{ machine: "Desk" }, { machine: "Server" }] }],
    } as never);
    expect(counts.get(machineKey("Desk"))).toBe(4);
    expect(counts.get(machineKey("Server"))).toBe(3);
  });

  it("files spellings of one machine together, as the manual-steps view does", () => {
    const counts = manualStepCountsByMachine({
      status: "listed",
      count: 2,
      readFailures: [],
      groups: [{ machine: "build_01", steps: [{ machine: "build_01" }], detected: [] }],
      classes: [{ steps: [{ machine: "Build-01" }] }],
    } as never);
    expect(counts.get(machineKey("Build-01"))).toBe(2);
  });

  it("is empty until the steps are listed", () => {
    expect(manualStepCountsByMachine({ status: "loading" }).size).toBe(0);
    expect(manualStepCountsByMachine(null).size).toBe(0);
  });
});

describe("sortMachineRows", () => {
  const none = { state: 0, needsYou: 0, manual: 0, memory: null };
  const rows = [
    { ...none, id: "a", label: "Desk", working: 1, cpu: 0.5, diskFree: null, tightest: 40 },
    { ...none, id: "b", label: "Server", working: 3, cpu: null, diskFree: 10, tightest: null },
    { ...none, id: "c", label: "Air", working: 2, cpu: 0.1, diskFree: 99, tightest: 5 },
  ];
  const ids = (key: MachineSortKey, direction: "asc" | "desc") =>
    sortMachineRows(rows, { key, direction }).map((row) => row.id);

  it("orders by a column in either direction", () => {
    expect(ids("machine", "asc")).toEqual(["c", "a", "b"]);
    expect(ids("working", "desc")).toEqual(["b", "c", "a"]);
  });

  it("keeps machines without a reading last whichever way the column runs", () => {
    expect(ids("cpu", "asc")).toEqual(["c", "a", "b"]);
    expect(ids("cpu", "desc")).toEqual(["a", "c", "b"]);
    expect(ids("diskFree", "asc")).toEqual(["b", "c", "a"]);
    expect(ids("tightest", "desc")).toEqual(["a", "c", "b"]);
  });
});
