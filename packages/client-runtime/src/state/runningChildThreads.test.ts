import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectHeldChildKeys,
  collectRunningChildThreads,
  mergeRunningChildIndexes,
} from "./runningChildThreads.ts";
import { threadKey } from "./entities.ts";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");

type ShellInput = Partial<
  Pick<
    OrchestrationV2ThreadShell,
    | "status"
    | "activityRunStatus"
    | "pendingRuntimeRequest"
    | "pendingBackgroundTasks"
    | "delegatedFrom"
    | "launchedFrom"
    | "forkedFrom"
    | "archivedAt"
    | "deletedAt"
  >
> & { readonly parentThreadId?: string; readonly rootThreadId?: string };

function shell(id: string, input: ShellInput = {}): OrchestrationV2ThreadShell {
  const { parentThreadId, rootThreadId, ...fields } = input;
  return {
    id: ThreadId.make(id),
    title: `Title ${id}`,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    archivedAt: null,
    deletedAt: null,
    forkedFrom: null,
    lineage: {
      parentThreadId: parentThreadId === undefined ? null : ThreadId.make(parentThreadId),
      relationshipToParent: parentThreadId === undefined ? null : "subagent",
      rootThreadId: ThreadId.make(rootThreadId ?? id),
      sideChat: false,
    },
    ...fields,
  } as unknown as OrchestrationV2ThreadShell;
}

function subagentTask(
  task: Partial<Extract<OrchestrationV2PendingBackgroundTask, { kind: "subagent" }>>,
): OrchestrationV2PendingBackgroundTask {
  return { taskId: "task", kind: "subagent", ...task } as OrchestrationV2PendingBackgroundTask;
}

const settled = (status: OrchestrationV2ThreadShell["status"]) => ({ status });

type EnvironmentThreads = ReadonlyArray<readonly [EnvironmentId, OrchestrationV2ThreadShell[]]>;

/** Parent to child refs, after every environment merges and held children drop out. */
function derive(threads: EnvironmentThreads) {
  const merged = mergeRunningChildIndexes(
    threads.map(([environmentId, shells]) => collectRunningChildThreads(environmentId, shells)),
    threads.map(([environmentId, shells]) => collectHeldChildKeys(environmentId, shells)),
  );
  return Object.fromEntries(
    [...merged].map(([parentKey, children]) => [
      parentKey.replace("\u0000", ":"),
      children.map((child) => `${child.environmentId}:${child.threadId}`),
    ]),
  );
}

const idle = { status: "idle" } as const;

describe("running child threads", () => {
  it.each<{
    readonly name: string;
    readonly threads: EnvironmentThreads;
    readonly expected: Record<string, ReadonlyArray<string>>;
  }>([
    {
      name: "a lineage child counts under its parent",
      threads: [
        [
          LOCAL,
          [
            shell("parent", idle),
            shell("child", { parentThreadId: "parent", rootThreadId: "parent" }),
          ],
        ],
      ],
      expected: { "local:parent": ["local:child"] },
    },
    {
      name: "a lineage root counts when no direct parent is known",
      threads: [[LOCAL, [shell("child", { rootThreadId: "root" })]]],
      expected: { "local:root": ["local:child"] },
    },
    {
      name: "a chat launched from another counts under its launcher",
      threads: [
        [LOCAL, [shell("child", { launchedFrom: { threadId: ThreadId.make("launcher") } })]],
      ],
      expected: { "local:launcher": ["local:child"] },
    },
    {
      name: "a fork of a run counts under the chat it forked from",
      threads: [
        [
          LOCAL,
          [
            shell("fork", {
              forkedFrom: { type: "run", threadId: ThreadId.make("source"), runId: "run" },
            } as ShellInput),
          ],
        ],
      ],
      expected: { "local:source": ["local:fork"] },
    },
    {
      name: "a delegated chat counts under its delegator in the other environment",
      threads: [
        [
          REMOTE,
          [
            shell("delegate", {
              delegatedFrom: {
                environmentId: LOCAL,
                threadId: ThreadId.make("delegator"),
                title: "Delegator",
              },
            } as ShellInput),
          ],
        ],
      ],
      expected: { "local:delegator": ["remote:delegate"] },
    },
    {
      name: "a chat that names itself as its parent is ignored",
      threads: [
        [
          LOCAL,
          [shell("self", { launchedFrom: { threadId: ThreadId.make("self") } }), shell("alone")],
        ],
      ],
      expected: {},
    },
    {
      name: "a child its parent holds as background work is left to Waiting on",
      threads: [
        [
          LOCAL,
          [
            shell("parent", {
              pendingBackgroundTasks: [subagentTask({ childThreadId: ThreadId.make("held") })],
            }),
            shell("held", { parentThreadId: "parent" }),
            shell("free", { parentThreadId: "parent" }),
          ],
        ],
      ],
      expected: { "local:parent": ["local:free"] },
    },
    {
      name: "a delegated child held through its remote task is left out",
      threads: [
        [
          LOCAL,
          [
            shell("delegator", {
              pendingBackgroundTasks: [
                subagentTask({
                  remoteChild: {
                    environmentId: REMOTE,
                    threadId: ThreadId.make("delegate"),
                    label: "Remote",
                  },
                }),
              ],
            }),
          ],
        ],
        [
          REMOTE,
          [
            shell("delegate", {
              delegatedFrom: {
                environmentId: LOCAL,
                threadId: ThreadId.make("delegator"),
                title: "Delegator",
              },
            } as ShellInput),
          ],
        ],
      ],
      expected: {},
    },
    {
      name: "settled and archived children are left out",
      threads: [
        [
          LOCAL,
          [
            shell("done", { parentThreadId: "parent", ...settled("completed") }),
            shell("broke", { parentThreadId: "parent", ...settled("failed") }),
            shell("archived", {
              parentThreadId: "parent",
              archivedAt: "2026-11-30T00:00:00.000Z",
            } as unknown as ShellInput),
            shell("deleted", {
              parentThreadId: "parent",
              deletedAt: "2026-11-30T00:00:00.000Z",
            } as unknown as ShellInput),
            shell("broke-holding", {
              parentThreadId: "parent",
              ...settled("failed"),
              pendingBackgroundTasks: [subagentTask({})],
              pendingRuntimeRequest: { kind: "command" },
            } as unknown as ShellInput),
          ],
        ],
      ],
      expected: {},
    },
    {
      name: "a request the run does not stop for is not running work",
      threads: [
        [
          LOCAL,
          [
            shell("refreshing", {
              parentThreadId: "parent",
              ...idle,
              pendingRuntimeRequest: { kind: "auth_refresh" },
            } as ShellInput),
            shell("async-question", {
              parentThreadId: "parent",
              ...idle,
              pendingRuntimeRequest: { kind: "user_input", blocking: false },
            } as ShellInput),
          ],
        ],
      ],
      expected: {},
    },
    {
      name: "an archived parent's held tasks no longer hide its children",
      threads: [
        [
          LOCAL,
          [
            shell("parent", {
              archivedAt: "2026-11-30T00:00:00.000Z",
              pendingBackgroundTasks: [subagentTask({ childThreadId: ThreadId.make("child") })],
            } as unknown as ShellInput),
            shell("child", { parentThreadId: "parent" }),
          ],
        ],
      ],
      expected: { "local:parent": ["local:child"] },
    },
    {
      name: "a child asking for input or waiting on its own background work still counts",
      threads: [
        [
          LOCAL,
          [
            shell("asking", {
              parentThreadId: "parent",
              ...idle,
              pendingRuntimeRequest: { kind: "user_input" },
            } as ShellInput),
            shell("waiting", {
              parentThreadId: "parent",
              ...idle,
              pendingBackgroundTasks: [subagentTask({})],
            }),
          ],
        ],
      ],
      expected: { "local:parent": ["local:asking", "local:waiting"] },
    },
  ])("$name", ({ threads, expected }) => {
    expect(derive(threads)).toEqual(expected);
  });

  it("names a subagent child by its display title", () => {
    const index = collectRunningChildThreads(LOCAL, [
      { ...shell("helper", { parentThreadId: "parent" }), title: "Subagent: /root/code_review" },
      { ...shell("launched", { launchedFrom: { threadId: ThreadId.make("parent") } }) },
    ]);
    expect(
      index
        .get(threadKey({ environmentId: LOCAL, threadId: ThreadId.make("parent") }))
        ?.map((child) => child.title),
    ).toEqual(["Code Review", "Title launched"]);
  });
});
