import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { commandReceipt, commandReceiptText } from "./commandReceipt.ts";

type CommandItem = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

const at = (iso: string) => DateTime.makeUnsafe(iso);

function commandItem(fields: Partial<CommandItem> = {}): CommandItem {
  return {
    id: TurnItemId.make("command"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: at("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: "vp test run",
    ...fields,
  };
}

describe("commandReceipt", () => {
  it("reports every field the adapter filled", () => {
    const receipt = commandReceipt(
      commandItem({
        startedAt: at("2026-09-08T00:00:00.000Z"),
        completedAt: at("2026-09-08T00:00:02.500Z"),
        exitCode: 1,
        outputOmitted: true,
        outputLineCount: 14,
      }),
    );
    expect(receipt).toEqual({ status: "failed", durationMs: 2_500, exitCode: 1, outputLines: 14 });
    expect(receipt && commandReceiptText(receipt)).toBe("2.5s · exit 1 · 14 lines");
  });

  it.each([
    ["start and end stamped at once", "2026-09-08T00:00:01.000Z", "2026-09-08T00:00:01.000Z"],
    ["an end before the start", "2026-09-08T00:00:02.000Z", "2026-09-08T00:00:01.000Z"],
    ["no start", null, "2026-09-08T00:00:01.000Z"],
    ["no end", "2026-09-08T00:00:01.000Z", null],
  ])("omits the duration for %s", (_name, started, completed) => {
    const receipt = commandReceipt(
      commandItem({
        startedAt: started === null ? null : at(started),
        completedAt: completed === null ? null : at(completed),
      }),
    );
    expect(receipt?.durationMs).toBeNull();
  });

  it.each([
    ["clean output", { output: "ok\n" }, "succeeded"],
    ["failure text in the output", { output: "bash: nope: command not found" }, "failed"],
    ["the wire's failure flag", { outputOmitted: true, outputIndicatesFailure: true }, "failed"],
    ["a failed item", { status: "failed" }, "failed"],
    ["an interrupted item", { status: "interrupted" }, "stopped"],
    ["a cancelled item", { status: "cancelled" }, "stopped"],
  ] as const)("without an exit code, derives the status from %s", (_name, fields, status) => {
    const receipt = commandReceipt(commandItem(fields));
    expect(receipt).toMatchObject({ status, exitCode: null });
  });

  it("trusts a zero exit code over failure text", () => {
    expect(
      commandReceipt(commandItem({ exitCode: 0, output: "ENOENT: no such file" }))?.status,
    ).toBe("succeeded");
  });

  it("treats a clean rg/grep no-match exit 1 as succeeded, but fails on exit 2 or error output", () => {
    expect(
      commandReceipt(
        commandItem({
          input: 'rg -n "missing" src/',
          exitCode: 1,
          output: "Command exited with code 1.\n\nNo output from the command.",
        }),
      )?.status,
    ).toBe("succeeded");
    expect(
      commandReceipt(
        commandItem({
          input: 'rg -n "missing" /nope',
          exitCode: 2,
          output: "rg: /nope: No such file or directory",
        }),
      )?.status,
    ).toBe("failed");
    expect(
      commandReceipt(
        commandItem({
          input: 'rg -n "[bad" src/',
          exitCode: 1,
          outputOmitted: true,
          outputIndicatesFailure: true,
        }),
      )?.status,
    ).toBe("failed");
  });

  it.each([
    ["the wire's line count", { outputOmitted: true, outputLineCount: 3 }, 3],
    ["the fetched output", { output: "a\nb\n" }, 2],
    ["blank output", { output: "\n" }, null],
    ["no output", {}, null],
  ] as const)("counts output lines from %s", (_name, fields, lines) => {
    expect(commandReceipt(commandItem(fields))?.outputLines).toBe(lines);
  });

  it.each(["running", "pending", "waiting"] as const)("has no receipt while %s", (status) => {
    expect(commandReceipt(commandItem({ status }))).toBeNull();
  });

  it("has no receipt for other items", () => {
    expect(commandReceipt(undefined)).toBeNull();
  });

  it("writes nothing when the adapter reported only the status", () => {
    const receipt = commandReceipt(commandItem());
    expect(receipt && commandReceiptText(receipt)).toBe("");
  });
});
