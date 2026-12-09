// @effect-diagnostics nodeBuiltinImport:off -- Reads the tracked ship skill beside the repo root.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "@effect/vitest";

import { settleRefusals } from "./settleGate.ts";

const passed = { command: "vp run check:changed", status: "exited", exitCode: 0 } as const;
const landed = { unmergedCommitCount: 0, changedFileCount: 0 };

describe("settleRefusals", () => {
  it.each([
    ["landed work with a passing check", { unmergedWork: landed, receipts: [passed] }, 0],
    [
      "unmerged commits",
      { unmergedWork: { ...landed, unmergedCommitCount: 3 }, receipts: [passed] },
      1,
    ],
    [
      "uncommitted files",
      { unmergedWork: { ...landed, changedFileCount: 2 }, receipts: [passed] },
      1,
    ],
    [
      "a failed unmerged-work check",
      { unmergedWork: { checkFailed: "boom" }, receipts: [passed] },
      1,
    ],
    ["no receipts", { unmergedWork: landed, receipts: [] }, 1],
    [
      "a newest check that failed after an older pass",
      { unmergedWork: landed, receipts: [{ ...passed, exitCode: 1 }, passed] },
      1,
    ],
    [
      "a failed unrelated command after a pass",
      {
        unmergedWork: landed,
        receipts: [{ command: "ls nope", status: "exited", exitCode: 2 }, passed],
      },
      0,
    ],
    [
      "a check still running",
      { unmergedWork: landed, receipts: [{ ...passed, status: "running", exitCode: null }] },
      1,
    ],
    [
      "a flaky failure fixed by a newer pass",
      { unmergedWork: landed, receipts: [passed, { ...passed, exitCode: 1 }] },
      0,
    ],
    [
      "a newer pass run through pnpm exec after a failed vitest run",
      {
        unmergedWork: landed,
        receipts: [
          { command: "pnpm exec vp test run a.test.ts", status: "exited", exitCode: 0 },
          { command: "npx vitest run a.test.ts", status: "exited", exitCode: 1 },
        ],
      },
      0,
    ],
    ["a thread without a worktree", { unmergedWork: null, receipts: [passed] }, 0],
  ] as const)("%s", (_name, facts, refusals) => {
    expect(settleRefusals({ codeOutcome: true, ...facts })).toHaveLength(refusals);
  });

  it("asks a no-code outcome for no receipts, but still refuses unmerged work", () => {
    expect(settleRefusals({ codeOutcome: false, unmergedWork: null, receipts: [] })).toEqual([]);
    expect(
      settleRefusals({
        codeOutcome: false,
        unmergedWork: { ...landed, unmergedCommitCount: 1 },
        receipts: [],
      }),
    ).toHaveLength(1);
  });

  it("ship skill never auto-settles human-started threads unasked or with retained worktrees", () => {
    const shipSkill = NodeFS.readFileSync(
      new URL("../../../../.agents/skills/ship/SKILL.md", import.meta.url),
      "utf8",
    );
    const reportStep = shipSkill.slice(shipSkill.indexOf("## 8. Report and settle"));
    expect(reportStep).toMatch(/never auto-settle a human-started/i);
    expect(reportStep).toMatch(/createdBy !== "user"/);
    expect(reportStep).toMatch(/worktree release failed and was retained/i);
  });
});
