import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { RunningChildThread } from "./runningChildThreads.ts";
import {
  resolveRunningChildrenBeforeDismissal,
  runningChildrenOfParents,
  runningChildrenWarning,
  type RunningChildrenChoice,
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
    readonly proceeds: boolean;
    readonly asked: boolean;
    readonly stopped: ReadonlyArray<string>;
  }>([
    {
      name: "goes ahead without asking when nothing runs",
      children: [],
      choice: "cancel",
      proceeds: true,
      asked: false,
      stopped: [],
    },
    {
      name: "stops every child, on any environment, then goes ahead",
      children: [child("a"), child("b", REMOTE)],
      choice: "stop",
      proceeds: true,
      asked: true,
      stopped: ["a", "b"],
    },
    {
      name: "keeps the children running and goes ahead",
      children: [child("a")],
      choice: "keep",
      proceeds: true,
      asked: true,
      stopped: [],
    },
    {
      name: "cancels without stopping anything",
      children: [child("a")],
      choice: "cancel",
      proceeds: false,
      asked: true,
      stopped: [],
    },
  ])("$name", async ({ children, choice, proceeds, asked, stopped }) => {
    const counts: number[] = [];
    const stops: string[] = [];
    const result = await resolveRunningChildrenBeforeDismissal({
      action: "settle",
      children,
      choose: async (warning) => {
        counts.push(warning.count);
        return choice;
      },
      stopChild: async (running) => {
        stops.push(running.threadId);
      },
    });
    expect({ result, asked: counts.length > 0, stops }).toEqual({
      result: proceeds,
      asked,
      stops: stopped,
    });
    if (asked) expect(counts).toEqual([children.length]);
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
