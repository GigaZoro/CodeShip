import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { makeThreadFixture } from "../../test-fixtures";
import {
  sidebarChatRows,
  SIDEBAR_CHAT_NESTING,
  resolveFamilyFocus,
} from "./sidebarChatFamilyFilter";

const accessors = {
  keyOf: (thread: { key: string }) => thread.key,
  parentKeyOf: (thread: { parent: string | null }) => thread.parent,
};
const family = [
  { key: "root", parent: null },
  { key: "child", parent: "root" },
];

describe("resolveFamilyFocus", () => {
  it("stays ended when the focus chat comes back, until a new request", () => {
    const request = { focusKey: "child" };
    const shown = resolveFamilyFocus(request, null, family, accessors);
    expect(shown?.family?.rootKey).toBe("root");

    const ended = resolveFamilyFocus(request, shown, [family[0]!], accessors);
    expect(ended?.family).toBeNull();
    expect(resolveFamilyFocus(request, ended, family, accessors)?.family).toBeNull();

    const again = resolveFamilyFocus({ focusKey: "child" }, ended, family, accessors);
    expect(again?.family?.rootKey).toBe("root");
  });
});

describe("sidebarChatRows", () => {
  const base = presentThreadShell(EnvironmentId.make("local"), makeThreadFixture().source);
  const chat = (id: string, parent?: string) => ({
    ...base,
    id: ThreadId.make(id),
    launchedFrom: parent ? { threadId: ThreadId.make(parent) } : null,
  });
  const key = SIDEBAR_CHAT_NESTING.keyOf;
  it("keeps 145 active chats within 40 rows and exposes each of 108 descendants in one expansion", () => {
    const roots = Array.from({ length: 37 }, (_, i) => chat("root" + i));
    const children = Array.from({ length: 108 }, (_, i) =>
      chat(
        "child" + i,
        i % 4 === 3 ? "child" + (i - 1) : i % 4 === 2 ? "other-section" : "root" + (i % 37),
      ),
    );
    const threads = [...roots, ...children];
    const list = (open?: string, revealKey?: string) =>
      sidebarChatRows(threads, {
        openState: new Map(open ? [[open, true]] : []),
        revealKey: revealKey ?? null,
        groupUnlisted: true,
      });
    const collapsed = list();
    expect(collapsed.rows.length + Number(collapsed.unlisted.length > 0)).toBeLessThanOrEqual(40);
    expect(collapsed.unlisted).toHaveLength(54);
    const reachable = [
      ...collapsed.unlisted,
      ...roots.flatMap((root) =>
        list(key(root))
          .rows.filter((row) => row.depth > 0)
          .map((row) => row.thread),
      ),
    ];
    expect(reachable.map(key).sort()).toEqual(children.map(key).sort());
    expect(list(undefined, key(children[0]!)).rows.map((row) => row.thread)).toContain(children[0]);
  });

  it("counts only current checkout observations on the same machine and clears them after a clean pass", () => {
    const root = chat("root");
    const child = {
      ...chat("child", "root"),
      worktreePath: "/checkout",
      latestRun: {
        runId: RunId.make("current"),
        status: "completed" as const,
        requestedAt: base.updatedAt,
        startedAt: base.updatedAt,
        completedAt: base.updatedAt,
        assistantMessageId: null,
      },
    };
    const count = (unlandedRuns: ReadonlyMap<string, string>) =>
      sidebarChatRows([root, child], {
        openState: new Map(),
        revealKey: null,
        groupUnlisted: true,
        unlandedRuns,
      }).rows[0]?.rollup?.idleUnmerged;
    expect(count(new Map([[key(child), "current"]]))).toBe(1);
    expect(count(new Map([[key(child), "previous"]]))).toBe(0);
    expect(
      count(new Map([[key({ ...child, environmentId: EnvironmentId.make("remote") }), "current"]])),
    ).toBe(0);
    expect(count(new Map())).toBe(0);
  });

  it("counts failed descendants, working agents and idle open PRs without inferring work from checkout paths", () => {
    const runtime = {
      activeRunId: null,
      providerName: null,
      providerInstanceId: base.providerInstanceId,
      lastError: null,
      updatedAt: base.updatedAt,
    };
    const root = chat("root");
    const link = {
      host: "example.com",
      repository: "a/b",
      number: 1,
      url: "https://example.com/a/b/1",
      source: "agent" as const,
      linkedAt: base.updatedAt,
      stack: null,
      snapshot: {
        state: "open" as const,
        title: "Change",
        headBranch: "feature",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: base.updatedAt,
      },
    };
    const threads = [
      root,
      { ...chat("busy", "root"), runtime: { ...runtime, status: "running" as const } },
      { ...chat("failed", "busy"), runtime: { ...runtime, status: "failed" as const } },
      { ...chat("idle", "root"), pullRequests: [link, link] },
      { ...chat("unknown", "root"), worktreePath: "/work" },
    ];
    const options = { openState: new Map(), revealKey: null, groupUnlisted: true };
    const result = sidebarChatRows(threads, options);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.rollup).toEqual({ agents: 4, working: 1, failed: 1, idleUnmerged: 1 });
    expect(
      sidebarChatRows(threads, { ...options, openState: new Map([[key(root), true]]) }).rows,
    ).toHaveLength(5);
  });
});
