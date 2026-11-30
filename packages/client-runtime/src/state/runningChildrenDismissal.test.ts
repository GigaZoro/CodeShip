import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { RunningChildThread } from "./runningChildThreads.ts";
import {
  confirmThenStop,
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

  it.each<{
    readonly name: string;
    readonly decision: RunningChildrenDecision | null | "asks";
    readonly checks: boolean;
    readonly stopped: boolean;
    readonly proceeds: boolean;
    readonly stops: ReadonlyArray<string>;
    readonly checked: boolean;
    readonly synchronous: boolean;
  }>([
    {
      name: "answers at once with nothing to ask or stop",
      decision: { stop: [] },
      checks: true,
      stopped: true,
      proceeds: true,
      stops: [],
      checked: true,
      synchronous: true,
    },
    {
      name: "cancelling the question skips the checks and stops nothing",
      decision: null,
      checks: true,
      stopped: true,
      proceeds: false,
      stops: [],
      checked: false,
      synchronous: false,
    },
    {
      name: "a declined check stops nothing",
      decision: "asks",
      checks: false,
      stopped: true,
      proceeds: false,
      stops: [],
      checked: true,
      synchronous: false,
    },
    {
      name: "stops the chosen children after the checks pass",
      decision: "asks",
      checks: true,
      stopped: true,
      proceeds: true,
      stops: ["a"],
      checked: true,
      synchronous: false,
    },
    {
      name: "a failed stop keeps the parent",
      decision: "asks",
      checks: true,
      stopped: false,
      proceeds: false,
      stops: ["a"],
      checked: true,
      synchronous: false,
    },
  ])("$name", async ({ decision, checks, stopped, proceeds, stops, checked, synchronous }) => {
    const order: string[] = [];
    const result = confirmThenStop({
      decision:
        decision === "asks"
          ? Promise.resolve({ stop: [child("a")] })
          : decision === null
            ? Promise.resolve(null)
            : decision,
      checks: () => {
        order.push("checks");
        return checks;
      },
      stop: async (children) => {
        order.push(...children.map((running) => `stop ${running.threadId}`));
        return stopped;
      },
    });
    expect(typeof result === "boolean").toBe(synchronous);
    expect({ proceeds: await result, order }).toEqual({
      proceeds,
      order: [...(checked ? ["checks"] : []), ...stops.map((id) => `stop ${id}`)],
    });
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
