import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { RunningChildThread } from "./runningChildThreads.ts";
import {
  decideRunningChildren,
  runningChildrenOfParents,
  runningChildrenWarning,
  stopRunningChildren,
  type RunningChildrenChoice,
  type RunningChildrenDecision,
} from "./runningChildrenDismissal.ts";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");

const child = (id: string, environmentId = LOCAL): RunningChildThread => ({
  environmentId,
  threadId: ThreadId.make(id),
  title: `Child ${id}`,
});

describe("settling or archiving a parent with running children", () => {
  it.each<{
    readonly name: string;
    readonly children: ReadonlyArray<RunningChildThread>;
    readonly choice: RunningChildrenChoice;
    readonly decision: RunningChildrenDecision | null;
    readonly asked: boolean;
  }>([
    {
      name: "goes ahead without asking when nothing runs",
      children: [],
      choice: "cancel",
      decision: { stop: [] },
      asked: false,
    },
    {
      name: "goes ahead, stopping every child on any environment",
      children: [child("a"), child("b", REMOTE)],
      choice: "stop",
      decision: { stop: [child("a"), child("b", REMOTE)] },
      asked: true,
    },
    {
      name: "goes ahead and keeps the children running",
      children: [child("a")],
      choice: "keep",
      decision: { stop: [] },
      asked: true,
    },
    {
      name: "cancels",
      children: [child("a")],
      choice: "cancel",
      decision: null,
      asked: true,
    },
  ])("$name", async ({ children, choice, decision, asked }) => {
    const counts: number[] = [];
    const result = decideRunningChildren({
      action: "settle",
      children,
      choose: async (warning) => {
        counts.push(warning.count);
        return choice;
      },
    });
    // Nothing to ask stays synchronous, so a quick Undo cannot overtake the action.
    expect(result instanceof Promise).toBe(asked);
    expect({ decision: await result, counts }).toEqual({
      decision,
      counts: asked ? [children.length] : [],
    });
  });

  it.each<{
    readonly name: string;
    readonly stopped: ReadonlyArray<boolean>;
    readonly proceeds: boolean;
  }>([
    { name: "goes ahead once every child stopped", stopped: [true, true], proceeds: true },
    { name: "keeps the parent when any stop failed", stopped: [true, false], proceeds: false },
  ])("$name", async ({ stopped, proceeds }) => {
    const children = stopped.map((_, index) => child(`c${index}`));
    const attempts: string[] = [];
    const result = await stopRunningChildren(children, async (running) => {
      attempts.push(running.threadId);
      return stopped[children.indexOf(running)] ?? false;
    });
    expect({ result, attempts }).toEqual({ result: proceeds, attempts: ["c0", "c1"] });
  });

  it("names one child in the stop choice when only one runs", () => {
    expect(runningChildrenWarning("settle", [child("a")])?.stopLabel).toBe("Stop it and settle");
    expect(runningChildrenWarning("archive", [child("a"), child("b")])?.stopLabel).toBe(
      "Stop them and archive",
    );
  });

  it("asks once about each shared child when several parents are dismissed together", () => {
    const shared = child("shared");
    const children = runningChildrenOfParents([
      [shared, child("a")],
      [child("shared"), child("a", REMOTE)],
    ]);
    expect(children.map((entry) => `${entry.environmentId}:${entry.threadId}`)).toEqual([
      "local:shared",
      "local:a",
      "remote:a",
    ]);
  });

  it("names the first children and counts the rest", () => {
    const warning = runningChildrenWarning("archive", [
      child("a"),
      child("b"),
      child("c"),
      child("d"),
      child("e"),
    ]);
    expect(warning?.count).toBe(5);
    expect(warning?.message).toBe("Child a\nChild b\nChild c\nand 2 more");
  });
});
