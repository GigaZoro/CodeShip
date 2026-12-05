import { describe, expect, it } from "@effect/vitest";

import { settleRefusals, type SettleGateInput } from "./settleGate.ts";

const passed = { command: "vp run check:changed", status: "exited", exitCode: 0 } as const;
const landed = { unmergedCommitCount: 0, changedFileCount: 0 };
const committed = { kind: "git", commits: 2 } as const;
const noCommits = { kind: "git", commits: 0 } as const;

const refusals = (input: Partial<SettleGateInput>) =>
  settleRefusals({
    passive: false,
    commits: committed,
    unmergedWork: landed,
    receipts: [],
    ...input,
  });

describe("settleRefusals", () => {
  it.each([
    ["landed work with a passing check", { receipts: [passed] }, 0],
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
    ["no receipts", { receipts: [] }, 1],
    [
      "a newest check that failed after an older pass",
      { receipts: [{ ...passed, exitCode: 1 }, passed] },
      1,
    ],
    [
      "a failed unrelated command after a pass",
      { receipts: [{ command: "ls nope", status: "exited", exitCode: 2 }, passed] },
      0,
    ],
    ["a check still running", { receipts: [{ ...passed, status: "running", exitCode: null }] }, 1],
    [
      "a flaky failure fixed by a newer pass",
      { receipts: [passed, { ...passed, exitCode: 1 }] },
      0,
    ],
    ["a thread in the project's own checkout", { unmergedWork: null, commits: null }, 0],
    ["a removed folder, which cannot show it made no commit", { commits: { kind: "missing" } }, 1],
    [
      "an unreadable Git history",
      { commits: { kind: "unreadable", detail: "The HEAD reflog is empty" } },
      1,
    ],
  ] as const)("%s", (_name, facts, count) => {
    expect(refusals(facts)).toHaveLength(count);
  });

  it("settles a scratch-folder run that wrote only temporary files without a receipt", () => {
    expect(
      refusals({
        commits: { kind: "outside_git" },
        receipts: [{ command: "node plan.mjs > tmp/plan.json", status: "exited", exitCode: 0 }],
      }),
    ).toEqual([]);
  });

  it("settles a worktree run that made no commit without a receipt", () => {
    expect(refusals({ commits: noCommits, receipts: [] })).toEqual([]);
  });

  it("still asks a run that committed changes, and has landed them, for a passing check", () => {
    const [reason] = refusals({ commits: committed, receipts: [] });
    expect(reason).toContain(
      "because it made 2 commit(s) in its folder since it started, and none ran",
    );
  });

  it("asks a passive thread for no receipts, but still refuses its unmerged work", () => {
    expect(refusals({ passive: true, receipts: [] })).toEqual([]);
    expect(
      refusals({ passive: true, unmergedWork: { ...landed, unmergedCommitCount: 1 } }),
    ).toHaveLength(1);
  });

  it("names each receipt it saw and why it did not count", () => {
    const [reason] = refusals({
      receipts: [
        { command: "node tools/delivery-dispatch.mjs plan", status: "exited", exitCode: 0 },
        { ...passed, exitCode: 1 },
        passed,
      ],
    });
    expect(reason).toContain(
      "Receipts seen, newest first: `node tools/delivery-dispatch.mjs plan` (exited, exit 0): not a check or test; `vp run check:changed` (exited, exit 1): the newest check, which did not pass; `vp run check:changed` (exited, exit 0): an older check, replaced by a newer one.",
    );
  });

  it("caps the receipts it names", () => {
    const [reason] = refusals({
      receipts: Array.from({ length: 8 }, (_, index) => ({
        command: `echo ${index}`,
        status: "exited" as const,
        exitCode: 0,
      })),
    });
    expect(reason).toContain("`echo 4`");
    expect(reason).not.toContain("`echo 5`");
    expect(reason).toContain("and 3 more.");
  });

  it("says when the thread has no receipts at all", () => {
    expect(refusals({})[0]).toContain("This thread has no t3_command_run receipts.");
  });
});
