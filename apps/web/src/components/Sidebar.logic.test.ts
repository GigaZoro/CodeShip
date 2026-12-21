import { THREAD_STATUS_TEXT } from "@t3tools/client-runtime/state/thread-activity-announcement";
import { resolveThreadStatus } from "@t3tools/client-runtime/state/thread-status";
import { threadNeedsYouReason } from "@t3tools/client-runtime/state/thread-inbox";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { isThreadWorking as isSidebarThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import * as DateTime from "effect/DateTime";
import { deriveActiveWorkStartedAt } from "../session-logic.ts";
import { describe, expect, it } from "vite-plus/test";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import {
  capSidebarFolderThreads,
  keepsSidebarFolderPreviewPlace,
  resolveSidebarSelectableThreads,
  partitionSidebarUserFolders,
  sidebarNestedParentRowId,
  newThreadAsksForProject,
  ADD_PROJECT_SCOPE_ITEM_VALUE,
  filterSidebarProjectScopeItems,
  resolveScopedNewThreadProjectRef,
  deleteSelectedThreadEntries,
  getFallbackThreadIdAfterDelete,
  hasUnseenCompletion,
  orderItemsByPreferredIds,
  buildBulkPinContextMenuItem,
  pinOrderKeyBetween,
  resolveSidebarSweepKeys,
  resolveSidebarRowStatus,
  resolveThreadStatusPill,
  resolveWindowTitleThreadStatus,
  resolveWorkingStartedAt,
  searchSidebarThreads,
  shouldRecedeSidebarThread,
  sortInboxThreadsByReturn,
  resolveSidebarDropTarget,
  planSidebarThreadDrop,
  sidebarDropOrders,
  resolveSidebarReorderableThreadKeys,
  sortPinnedThreadsForSidebar,
  sortProjectsByRecentActivity,
  shouldNavigateAfterThreadPark,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
  resolveSidebarDropVerb,
  groupSidebarThreadsByMachine,
  groupSidebarThreadsByMachineAndProject,
  groupSidebarThreadsByProject,
  resolveSidebarFolderDot,
  resolveSidebarScopedProjectKeys,
  sidebarFolderExpansionKeys,
  sortSidebarMachines,
  resolveNextThreadAfterPark,
  sidebarSectionsListThread,
  withoutRemovedCheckout,
} from "./Sidebar.logic";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  activeThreadSortKey,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import { resolveProjectExpanded } from "../uiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";

import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type Project,
  type Thread,
} from "../types";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";
import {
  completeSidebarRouteReveal,
  pendingSidebarRouteReveal,
  markSidebarRouteRevealWidened,
  resolveSidebarRouteReveal,
} from "./sidebar/routeReveal";

const localEnvironmentId = EnvironmentId.make("environment-local");

describe("deleteSelectedThreadEntries", () => {
  const entries = [{ threadKey: "one" }, { threadKey: "two" }, { threadKey: "three" }] as const;
  const success = AsyncResult.success(undefined);
  const failure = AsyncResult.failure(Cause.fail(new Error("Delete failed")));
  const interrupted = AsyncResult.failure(Cause.interrupt());

  it("waits for each delete and excludes only earlier successes from worktree checks", async () => {
    let resolveDelete!: (result: typeof success) => void;
    const pendingDelete = new Promise<typeof success>((resolve) => {
      resolveDelete = resolve;
    });
    const worktreeChecks: { threadKey: string; deletedThreadKeys: string[] }[] = [];
    const deletion = deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }, deletedThreadKeys) => {
        worktreeChecks.push({ threadKey, deletedThreadKeys: [...deletedThreadKeys] });
        return threadKey === "one" ? pendingDelete : success;
      },
    });

    expect(worktreeChecks).toEqual([{ threadKey: "one", deletedThreadKeys: [] }]);
    resolveDelete(success);
    const outcome = await deletion;

    expect(worktreeChecks).toEqual([
      { threadKey: "one", deletedThreadKeys: [] },
      { threadKey: "two", deletedThreadKeys: ["one"] },
      { threadKey: "three", deletedThreadKeys: ["one", "two"] },
    ]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["one", "two", "three"]),
      firstFailure: null,
    });
  });

  it("continues after ordinary failures and keeps the first failure", async () => {
    const laterFailure = AsyncResult.failure(Cause.fail(new Error("Later failure")));
    const deletedKeysAtLastEntry: string[][] = [];
    const outcome = await deleteSelectedThreadEntries({
      entries: [...entries, { threadKey: "four" }],
      delete: async ({ threadKey }, deletedThreadKeys) => {
        if (threadKey === "one") return failure;
        if (threadKey === "three") return laterFailure;
        if (threadKey === "four") deletedKeysAtLastEntry.push([...deletedThreadKeys]);
        return success;
      },
    });

    expect(deletedKeysAtLastEntry).toEqual([["two"]]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["two", "four"]),
      firstFailure: failure,
    });
  });

  it.each([
    { firstResult: success, deletedThreadKeys: new Set(["one"]), firstFailure: null },
    { firstResult: failure, deletedThreadKeys: new Set<string>(), firstFailure: failure },
  ])("stops on interruption and preserves earlier results %#", async (testCase) => {
    const attemptedThreadKeys: string[] = [];
    const outcome = await deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }) => {
        attemptedThreadKeys.push(threadKey);
        return threadKey === "one" ? testCase.firstResult : interrupted;
      },
    });

    expect(attemptedThreadKeys).toEqual(["one", "two"]);
    expect(outcome).toEqual({
      deletedThreadKeys: testCase.deletedThreadKeys,
      firstFailure: testCase.firstFailure,
    });
  });
});

function makeLatestRun(overrides?: {
  completedAt?: string | null;
  startedAt?: string | null;
}): NonNullable<Thread["latestRun"]> {
  return {
    runId: "turn-1" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt:
      overrides?.startedAt !== undefined ? overrides.startedAt : "2026-03-09T10:00:00.000Z",
    completedAt:
      overrides?.completedAt !== undefined ? overrides.completedAt : "2026-03-09T10:05:00.000Z",
  };
}

describe("withoutRemovedCheckout", () => {
  const worktree = { branch: "t3/task", worktreePath: "/worktrees/task" };
  const local = { branch: "main", worktreePath: null };
  const removed = { branch: null, worktreePath: null };
  const tracking = { trackedFolders: [{ path: "/work/wrapper/api" }] };

  it.each([
    {
      why: "status still loading",
      thread: worktree,
      isRepo: undefined,
      project: null,
      to: worktree,
    },
    { why: "a live checkout", thread: worktree, isRepo: true, project: null, to: worktree },
    { why: "a removed worktree", thread: worktree, isRepo: false, project: null, to: removed },
    {
      why: "a removed worktree of a project tracking nothing",
      thread: worktree,
      isRepo: false,
      project: { trackedFolders: [] },
      to: removed,
    },
    {
      why: "a plain task folder of a project with tracked folders",
      thread: worktree,
      isRepo: false,
      project: tracking,
      to: worktree,
    },
    {
      why: "a local thread whose project folder is not a repository",
      thread: local,
      isRepo: false,
      project: tracking,
      to: removed,
    },
  ])("$why", ({ thread, isRepo, project, to }) => {
    expect(withoutRemovedCheckout(thread, { isRepo }, project)).toEqual(to);
  });
});

describe("orderItemsByPreferredIds", () => {
  it("resolves legacy preference aliases without materializing project state", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: "physical-a", cwd: "/work/a" },
        { id: "physical-b", cwd: "/work/b" },
        { id: "physical-c", cwd: "/work/c" },
      ],
      preferredIds: ["legacy:/work/c", "legacy:/work/a"],
      getId: (project) => project.id,
      getPreferenceIds: (project) => [project.id, `legacy:${project.cwd}`],
    });

    expect(ordered.map((project) => project.id)).toEqual([
      "physical-c",
      "physical-a",
      "physical-b",
    ]);
  });
});

describe("shouldRecedeSidebarThread", () => {
  it("keeps a usage-limited thread prominent", () => {
    expect(
      shouldRecedeSidebarThread({
        status: "limited",
        isUnread: false,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(false);
  });
});

describe("resolveWindowTitleThreadStatus", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const idle = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun: null,
  };

  it("titles the window with live work and requests only", () => {
    const cases = [
      [{ ...idle, hasPendingApprovals: true, runtime }, THREAD_STATUS_TEXT.approval],
      [{ ...idle, hasPendingUserInput: true }, THREAD_STATUS_TEXT.input],
      [
        { ...idle, runtime: { ...runtime, status: "preparing" as const } },
        THREAD_STATUS_TEXT.working,
      ],
      [{ ...idle, runtime }, THREAD_STATUS_TEXT.working],
      [{ ...idle, runtime, pendingGuestMessageCount: 1 }, THREAD_STATUS_TEXT.working],
      [{ ...idle, runtime, blockedOnThreadWait: true }, THREAD_STATUS_TEXT.working],
      [{ ...idle, runtime: { ...runtime, status: "idle" as const } }, null],
      [{ ...idle, runtime: { ...runtime, status: "failed" as const } }, null],
      [{ ...idle, runtime: { ...runtime, status: "completed" as const } }, null],
      [idle, null],
    ] as const;
    for (const [thread, title] of cases) {
      expect(resolveWindowTitleThreadStatus(thread)).toBe(title);
    }
  });
});

describe("resolveSidebarRowStatus", () => {
  const failedRuntime = {
    status: "failed" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: "Provider turn failed.",
    updatedAt: "2026-03-09T10:05:00.000Z",
  };
  const failed = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    runtime: failedRuntime,
    latestRun: { ...makeLatestRun(), status: "failed" as const },
  };

  it("settles a failure the user opened to ready, without showing Done", () => {
    expect(resolveSidebarRowStatus({ ...failed, lastVisitedAt: undefined })).toBe("failed");

    const opened = { ...failed, lastVisitedAt: "2026-03-09T10:06:00.000Z" };
    expect(resolveSidebarRowStatus(opened)).toBe("ready");
    expect(hasUnseenCompletion(opened)).toBe(false);
    // A runtime failure without a failed run has no date, so a visit cannot settle it.
    expect(resolveSidebarRowStatus({ ...opened, latestRun: null })).toBe("failed");
  });

  it("does not show a stopped run as an unseen completion", () => {
    for (const status of ["interrupted", "cancelled"] as const) {
      const stopped = {
        ...failed,
        runtime: { ...failedRuntime, status, lastError: null },
        latestRun: { ...makeLatestRun(), status },
        lastVisitedAt: "2026-03-09T10:01:00.000Z",
      };
      expect(hasUnseenCompletion(stopped)).toBe(false);
      expect(resolveThreadStatusPill({ thread: stopped })).toBeNull();
    }
  });
});

describe("searchSidebarThreads", () => {
  const searchThread = (id: string, title: string, latestUserMessageAt: string) => ({
    environmentId: localEnvironmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    latestUserMessageAt,
    opens: null,
  });
  const threads = [
    searchThread("thread-1", "Fix workspace search", "2026-10-20T00:00:00.000Z"),
    searchThread("thread-2", "Review providers", "2026-10-22T00:00:00.000Z"),
    searchThread("thread-3", "WORKTREE cleanup", "2026-09-01T00:00:00.000Z"),
    searchThread("thread-4", "Homework notes", "2026-10-22T00:00:00.000Z"),
  ];
  const now = Date.parse("2026-10-23T00:00:00.000Z");
  const contentKeys = (...ids: ReadonlyArray<string>) =>
    new Set(
      ids.map((id) =>
        threadSearchMatchKey({ environmentId: localEnvironmentId, threadId: ThreadId.make(id) }),
      ),
    );

  it("ranks word matches by recent use, then lists message matches once", () => {
    expect(searchSidebarThreads(threads, "work", contentKeys("thread-1", "thread-2"), now)).toEqual(
      {
        titleMatches: [threads[0], threads[2], threads[3]],
        contentMatches: [threads[1]],
      },
    );
  });
});

describe("resolveWorkingStartedAt", () => {
  const runtime = {
    status: "running" as const,
    providerName: "Codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    activeRunId: RunId.make("turn-1"),
    lastError: null,
    updatedAt: "2026-03-09T10:02:00.000Z",
  };

  it("does not invent a start from activity updates when the newest run completed", () => {
    expect(
      resolveWorkingStartedAt({
        latestRun: makeLatestRun(),
        runtime,
      }),
    ).toBeNull();
  });

  it.each(["queued", "cancelled"] as const)(
    "shares the detail timer when a newer run is %s",
    (status) => {
      const activityStartedAt = "2026-03-09T10:00:00.000Z";
      const latestRun = {
        ...makeLatestRun(),
        runId: RunId.make("newer-run"),
        status,
        startedAt: null,
        completedAt: status === "queued" ? null : "2026-03-09T10:05:00.000Z",
      };
      for (const updatedAt of ["2026-03-09T10:30:00.000Z", "2026-03-09T10:50:00.000Z"]) {
        const activeRuntime = { ...runtime, updatedAt, activityStartedAt };
        expect(resolveWorkingStartedAt({ latestRun, runtime: activeRuntime })).toBe(
          activityStartedAt,
        );
        expect(deriveActiveWorkStartedAt(latestRun, activeRuntime, updatedAt)).toBe(
          activityStartedAt,
        );
      }
      expect(
        deriveActiveWorkStartedAt(
          latestRun,
          { ...runtime, activityStartedAt: null },
          "2026-03-09T10:50:00.000Z",
        ),
      ).toBeNull();
    },
  );
});

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "plan" as const,
    latestRun: null,
    lastVisitedAt: undefined,
    runtime: {
      status: "running" as const,
      providerName: "Codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      activeRunId: "turn-1" as never,
      lastError: null,
      updatedAt: "2026-03-09T10:00:00.000Z",
    },
  };

  it.each([
    ["connecting", "connecting", "Connecting"],
    ["reconnecting", "reconnecting", "Reconnecting"],
    ["offline", "offline", "Offline"],
    ["error", "offline", "Offline"],
    ["unsupported", "offline", "Offline"],
    ["available", "offline", "Offline"],
    ["connected", "working", "Working"],
    [undefined, "working", "Working"],
  ] as const)(
    "presents cached running work with connection phase %s",
    (connectionPhase, status, label) => {
      const thread = { ...baseThread, connectionPhase };
      expect(resolveThreadStatusPill({ thread })).toMatchObject({
        label,
        pulse: status === "working",
      });
      expect(thread.runtime.status).toBe("running");
    },
  );

  it("keeps cached requests and terminal outcomes when the connection is lost", () => {
    const thread = { ...baseThread, connectionPhase: "reconnecting" as const };
    expect(
      resolveThreadStatusPill({ thread: { ...thread, hasPendingApprovals: true } })?.label,
    ).toBe("Pending Approval");
    expect(
      resolveThreadStatusPill({ thread: { ...thread, hasPendingUserInput: true } })?.label,
    ).toBe("Awaiting Input");
    for (const status of ["failed", "completed", "cancelled", "interrupted", "idle"] as const) {
      const online = {
        ...baseThread,
        runtime: { ...baseThread.runtime, status, activeRunId: null },
      };
      const disconnected = { ...online, connectionPhase: "reconnecting" as const };
      expect(resolveThreadStatus(disconnected)).toBe(resolveThreadStatus(online));
      expect(resolveThreadStatusPill({ thread: disconnected })).toEqual(
        resolveThreadStatusPill({ thread: online }),
      );
    }
  });

  it("shows an active thread wait without a pulse and resumes Working when it ends", () => {
    const blocked = { ...baseThread, blockedOnThreadWait: true };
    expect(resolveThreadStatus(blocked)).toBe("waiting");
    expect(resolveThreadStatusPill({ thread: blocked })).toMatchObject({
      label: "Waiting",
      pulse: false,
    });

    const resumed = { ...blocked, blockedOnThreadWait: false };
    expect(resolveThreadStatus(resumed)).toBe("working");
    expect(resolveThreadStatusPill({ thread: resumed })).toMatchObject({
      label: "Working",
      pulse: true,
    });
  });

  it("shows Stalled in place of Working or Starting once the run stalls", () => {
    for (const status of ["running", "starting"] as const) {
      const thread = { ...baseThread, runtime: { ...baseThread.runtime, status } };
      expect(resolveThreadStatusPill({ thread, stalled: true })).toMatchObject({
        label: "Stalled",
        pulse: false,
      });
    }
  });

  it("shows waiting (not pulsing Starting) for an idle thread with a queued run", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          runtime: {
            ...baseThread.runtime,
            status: "queued",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({
      label: "Waiting",
      pulse: false,
    });
  });

  it("shows waiting for an idle thread with pending background tasks", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          pendingBackgroundTasks: [
            { taskId: "bg-1", description: "Watch build", kind: "monitor", awaited: true },
          ],
          runtime: {
            ...baseThread.runtime,
            status: "idle",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({
      label: "Waiting",
      colorClass: "text-sidebar-muted-foreground calm:text-calm-quiet",
      dotClass:
        "bg-sidebar-muted-foreground calm:bg-transparent calm:ring-1 calm:ring-inset calm:ring-calm-quiet",
      pulse: false,
    });
  });

  it("keeps a failed run's usage limit ahead of the background work it waits on", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestRun: { ...makeLatestRun(), status: "failed" },
          pendingBackgroundTasks: [
            { taskId: "bg-1", description: "Watch build", kind: "monitor", awaited: true },
          ],
          runtime: {
            ...baseThread.runtime,
            status: "failed",
            activeRunId: null,
            lastErrorClass: "usage_limit",
          },
        },
      }),
    ).toMatchObject({ label: "Limited" });
  });

  it("counts the held work, and shows it once a failed parent's failure was seen", () => {
    const children = [
      { taskId: "child-1", description: "Review", kind: "subagent" as const },
      { taskId: "dev", description: "Dev server", kind: "command" as const },
    ];
    const failed = {
      ...baseThread,
      latestRun: { ...makeLatestRun(), status: "failed" as const },
      pendingBackgroundTasks: children,
      runtime: { ...baseThread.runtime, status: "failed" as const, activeRunId: null },
    };
    const seen = { ...failed, lastVisitedAt: "2026-03-09T10:06:00.000Z" };
    const limitedSeen = {
      ...seen,
      runtime: { ...seen.runtime, lastErrorClass: "usage_limit" as const },
    };
    expect(
      [failed, seen, limitedSeen].map((thread) => {
        const pill = resolveThreadStatusPill({ thread });
        return [pill?.label, pill?.waitingOn];
      }),
    ).toEqual([
      ["Failed", undefined],
      ["Waiting", 1],
      ["Waiting", 1],
    ]);
  });

  it("shows plan ready when a settled plan turn has a proposed plan ready for follow-up", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: makeLatestRun(),
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "Plan ready", pulse: false });
  });

  it("does not manufacture completed state without a client visit marker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestRun: makeLatestRun(),
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toBeNull();
  });

  it("shows completed when there is an unseen completion and no active blocker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: makeLatestRun(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "Done", pulse: false });
  });

  it("gives each grey Calm pill its own dot shape, since Calm drops their colors and pulse", () => {
    const settled = { ...baseThread.runtime, status: "completed" as const, activeRunId: null };
    const pills = [
      resolveThreadStatusPill({ thread: baseThread }),
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          runtime: settled,
          pendingBackgroundTasks: [
            { taskId: "bg-1", description: "Watch build", kind: "monitor", awaited: true },
          ],
        },
      }),
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: makeLatestRun(),
          runtime: settled,
        },
      }),
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: makeLatestRun(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: settled,
        },
      }),
    ];
    const calmShapes = pills.map((pill) =>
      (pill?.dotClass ?? "")
        .split(" ")
        .filter((name) => name.startsWith("calm:"))
        .join(" "),
    );
    expect(pills.map((pill) => pill?.label)).toEqual(["Working", "Waiting", "Plan ready", "Done"]);
    expect(new Set(calmShapes).size).toBe(pills.length);
  });

  it("shows failed, not completed, when the unseen run failed", () => {
    const failed = {
      ...baseThread,
      interactionMode: "default" as const,
      latestRun: { ...makeLatestRun(), status: "failed" as const },
      lastVisitedAt: "2026-03-09T10:04:00.000Z",
      runtime: {
        ...baseThread.runtime,
        status: "failed" as const,
        activeRunId: null,
        lastError: "Provider turn failed.",
      },
    };
    expect(resolveThreadStatusPill({ thread: failed })).toMatchObject({
      label: "Failed",
      pulse: false,
    });
    // The failure sends the thread to the inbox, so its pill must not say it is still waiting.
    const watching = {
      ...failed,
      pendingBackgroundTasks: [
        {
          taskId: "pr-watch",
          description: "Watching pull request #7",
          kind: "monitor" as const,
          awaited: true as const,
        },
      ],
    };
    expect(isSidebarThreadWorking(watching)).toBe(false);
    expect(resolveThreadStatusPill({ thread: watching })).toMatchObject({ label: "Failed" });
    // A run blocked on another thread is still waiting, as its sidebar row says.
    const blocked = {
      ...watching,
      runtime: { ...failed.runtime, status: "running" as const },
      blockedOnThreadWait: true,
    };
    expect(resolveSidebarRowStatus(blocked)).toBe("waiting");
    expect(resolveThreadStatusPill({ thread: blocked })).toMatchObject({ label: "Waiting" });
  });

  it("shows failed, not plan ready, when a plan run proposed a plan and then failed", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: { ...makeLatestRun(), status: "failed" },
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: { ...baseThread.runtime, status: "failed", activeRunId: null },
        },
      }),
    ).toMatchObject({ label: "Failed" });
  });

  it("drops the failed pill once the failure has been seen", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: { ...makeLatestRun(), status: "failed" },
          lastVisitedAt: "2026-03-09T10:06:00.000Z",
          runtime: { ...baseThread.runtime, status: "failed", activeRunId: null },
        },
      }),
    ).toBeNull();
  });
});

function makeProject(overrides: Partial<Project> = {}): Project {
  const { defaultModelSelection, ...rest } = overrides;
  return {
    id: ProjectId.make("project-1"),
    environmentId: localEnvironmentId,
    title: "Project",
    workspaceRoot: "/tmp/project",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...defaultModelSelection,
    },
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    scripts: [],
    ...rest,
  };
}

function makeThread(overrides: ThreadFixtureOverrides = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...overrides?.modelSelection,
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-09T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("getFallbackThreadIdAfterDelete", () => {
  it("skips other threads being deleted in the same action", () => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-newest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:10:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-next"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:07:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      deletedThreadIds: new Set([ThreadId.make("thread-active"), ThreadId.make("thread-newest")]),
      sortOrder: "created_at",
      now: "2026-03-09T10:10:00.000Z",
      delegatedUnderParent: new Set(),
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-next"));
  });

  it.each([
    [
      "snoozed",
      { snoozedUntil: "2099-01-01T00:00:00.000Z", snoozedAt: "2026-03-09T10:06:00.000Z" },
    ],
    ["delegated", { id: ThreadId.make("thread-delegated") }],
    ["settled", { settledOverride: "settled", settledAt: "2026-03-09T10:06:00.000Z" }],
    [
      "side chat",
      {
        lineage: {
          rootThreadId: ThreadId.make("thread-visible"),
          parentThreadId: ThreadId.make("thread-visible"),
          relationshipToParent: "fork",
          sideChat: true,
        },
      },
    ],
    [
      "subagent",
      {
        lineage: {
          rootThreadId: ThreadId.make("thread-visible"),
          parentThreadId: ThreadId.make("thread-visible"),
          relationshipToParent: "subagent",
        },
      },
    ],
  ] as const)("skips a %s thread the sidebar does not list", (_state, parked) => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-visible"),
          createdAt: "2026-03-09T10:01:00.000Z",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-parked"),
          createdAt: "2026-03-09T10:02:00.000Z",
          updatedAt: "2026-03-09T10:06:00.000Z",
          ...parked,
        }),
        makeThread({
          id: ThreadId.make("thread-active"),
          createdAt: "2026-03-09T10:03:00.000Z",
          updatedAt: "2026-03-09T10:03:00.000Z",
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      sortOrder: "created_at",
      now: "2026-03-09T10:10:00.000Z",
      delegatedUnderParent: new Set([
        threadKey({
          environmentId: localEnvironmentId,
          threadId: ThreadId.make("thread-delegated"),
        }),
      ]),
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-visible"));
  });
});

describe("sortProjectsByRecentActivity", () => {
  it("keeps identical project ids in different environments separate", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const sharedProjectId = ProjectId.make("shared-project");
    const projects = [
      makeProject({
        environmentId: localEnvironmentId,
        id: sharedProjectId,
        title: "Local project",
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: sharedProjectId,
        title: "Remote project",
      }),
    ];
    const threads = [
      makeThread({
        environmentId: localEnvironmentId,
        projectId: sharedProjectId,
        updatedAt: "2026-03-09T10:02:00.000Z",
      }),
      makeThread({
        environmentId: remoteEnvironmentId,
        projectId: sharedProjectId,
        updatedAt: "2026-03-09T10:10:00.000Z",
      }),
    ];

    const sorted = sortProjectsByRecentActivity(projects, threads);

    expect(sorted.map((project) => project.title)).toEqual(["Remote project", "Local project"]);
  });

  it("does not use archived threads as project activity", () => {
    const projects = [
      makeProject({
        id: ProjectId.make("project-visible"),
        title: "Visible project",
        updatedAt: "2026-03-09T10:01:00.000Z",
      }),
      makeProject({
        id: ProjectId.make("project-archived"),
        title: "Archived-only project",
        updatedAt: "2026-03-09T10:00:00.000Z",
      }),
    ];
    const threads = [
      makeThread({
        id: ThreadId.make("thread-visible"),
        projectId: ProjectId.make("project-visible"),
        updatedAt: "2026-03-09T10:02:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("thread-archived"),
        projectId: ProjectId.make("project-archived"),
        updatedAt: "2026-03-09T10:10:00.000Z",
        archivedAt: "2026-03-09T10:11:00.000Z",
      }),
    ];

    const sorted = sortProjectsByRecentActivity(projects, threads);

    expect(sorted.map((project) => project.title)).toEqual([
      "Visible project",
      "Archived-only project",
    ]);
  });
});

describe("pinOrderKeyBetween", () => {
  it("stays strictly ordered under repeated top insertion", () => {
    let head: string | null = null;
    const keys: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(null, head)!;
      expect(key).not.toBeNull();
      if (head !== null) expect(key < head).toBe(true);
      keys.push(key);
      head = key;
    }
    expect(new Set(keys).size).toBe(100);
  });

  it("stays strictly ordered under repeated middle insertion", () => {
    let low = pinOrderKeyBetween(null, null)!;
    let high = pinOrderKeyBetween(low, null)!;
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(low, high)!;
      expect(low < key && key < high).toBe(true);
      if (i % 2 === 0) low = key;
      else high = key;
    }
  });

  it("returns null for corrupt or out-of-order bounds instead of throwing", () => {
    expect(pinOrderKeyBetween("z", "a")).toBeNull();
    expect(pinOrderKeyBetween("A!", null)).toBeNull();
    expect(pinOrderKeyBetween(null, "ma")).toBeNull();
    expect(pinOrderKeyBetween("m", "m")).toBeNull();
  });
});

describe("buildBulkPinContextMenuItem", () => {
  it("offers Pin only when a selected thread is unpinned", () => {
    expect(buildBulkPinContextMenuItem({ unpinnedCount: 0 })).toBeNull();
    expect(buildBulkPinContextMenuItem({ unpinnedCount: 3 })).toEqual({
      id: "pin",
      label: "Pin (3)",
    });
  });
});

describe("sortPinnedThreadsForSidebar", () => {
  const pinnable = (input: { id: string; createdAt: string; pinOrderKey?: string | null }) => ({
    id: input.id,
    createdAt: input.createdAt,
    pinOrderKey: input.pinOrderKey ?? null,
  });

  it("sorts keyed threads by key ahead of keyless threads in creation order", () => {
    const sorted = sortPinnedThreadsForSidebar([
      pinnable({ id: "keyless-old", createdAt: "2026-03-09T08:00:00.000Z" }),
      pinnable({ id: "second", createdAt: "2026-03-09T09:00:00.000Z", pinOrderKey: "t" }),
      pinnable({ id: "keyless-new", createdAt: "2026-03-09T12:00:00.000Z" }),
      pinnable({ id: "first", createdAt: "2026-03-09T07:00:00.000Z", pinOrderKey: "g" }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual([
      "first",
      "second",
      "keyless-new",
      "keyless-old",
    ]);
  });

  it("breaks equal keys by id so raced writes render identically everywhere", () => {
    const sorted = sortPinnedThreadsForSidebar([
      pinnable({ id: "b", createdAt: "2026-03-09T10:00:00.000Z", pinOrderKey: "m" }),
      pinnable({ id: "a", createdAt: "2026-03-09T11:00:00.000Z", pinOrderKey: "m" }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual(["a", "b"]);
  });
});

describe("resolveSidebarSweepKeys", () => {
  const ordered = ["a", "b", "c", "d", "blocked"];
  const canSettle = (key: string) => key !== "blocked";

  it("leaves out rows that cannot settle and rows that left the list", () => {
    expect(resolveSidebarSweepKeys(ordered, "c", "blocked", canSettle)).toEqual(["c", "d"]);
    expect(resolveSidebarSweepKeys(ordered, "gone", "a", canSettle)).toEqual([]);
  });
});

describe("navigation after parking a thread", () => {
  it.each([
    ["settle", "settled", null, "thread", true],
    ["settle", "active", null, "thread", false],
    ["settle", "settled", null, "other-thread", false],
    ["snooze", null, "2099-01-01T00:00:00.000Z", "thread", true],
    ["snooze", null, null, "thread", false],
    ["snooze", null, "2026-09-12T09:00:00.000Z", "thread", false],
    ["snooze", null, "2099-01-01T00:00:00.000Z", "thread", false, true],
    ["snooze", null, "2099-01-01T00:00:00.000Z", "other-thread", false],
  ] as const)(
    "%s with state %s / %s on %s navigates: %s",
    (
      action,
      settledOverride,
      snoozedUntil,
      currentThreadKey,
      expected,
      hasPendingApprovals: boolean = false,
    ) => {
      expect(
        shouldNavigateAfterThreadPark({
          threadKey: "thread",
          currentThreadKey,
          action,
          now: "2026-09-12T10:00:00.000Z",
          thread: {
            settledOverride,
            snoozedUntil,
            snoozedAt: null,
            session: null,
            latestTurn: null,
            hasPendingApprovals,
            hasPendingUserInput: false,
          },
        }),
      ).toBe(expected);
    },
  );
});

describe("resolveNextThreadAfterPark", () => {
  const orderedKeys = ["a", "b", "c", "d"];
  it.each<{
    name: string;
    working: string[];
    parked: string[];
    expected: string | null;
  }>([
    { name: "skips threads that are still working", working: ["c"], parked: [], expected: "d" },
    { name: "skips parked threads", working: [], parked: ["c"], expected: "d" },
    { name: "wraps past the end of the list", working: ["c", "d"], parked: [], expected: "a" },
    {
      name: "opens a working thread when nothing else remains",
      working: ["a", "c", "d"],
      parked: [],
      expected: "c",
    },
    {
      name: "finds nothing when the rest is parked",
      working: [],
      parked: ["a", "c", "d"],
      expected: null,
    },
  ])("$name", ({ working, parked, expected }) => {
    expect(
      resolveNextThreadAfterPark({
        orderedKeys,
        currentKey: "b",
        isParked: (key) => parked.includes(key),
        isWorking: (key) => working.includes(key),
      }),
    ).toBe(expected);
  });
});

describe("unseen completion with background work", () => {
  it.each([
    {
      roster: "dev server",
      task: { kind: "command" },
      status: "ready",
      receded: false,
      pill: "Done",
    },
    {
      roster: "dev server watchdog",
      task: { kind: "monitor" },
      status: "ready",
      receded: false,
      pill: "Done",
    },
    {
      roster: "awaited command",
      task: { kind: "command", awaited: true },
      status: "waiting",
      receded: true,
      pill: "Waiting",
    },
  ] as const)("presents a completed thread with a $roster roster", (expected) => {
    const thread = presentThreadShell(localEnvironmentId, {
      ...makeThreadFixture().source,
      latestRunId: RunId.make("run-background-completion"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-06-20T00:59:00.000Z"),
      pendingBackgroundTasks: [{ taskId: "background-work", ...expected.task }],
    });
    const status = resolveThreadStatus(thread);
    const isUnread = hasUnseenCompletion(thread);

    expect(isUnread).toBe(true);
    expect(status).toBe(expected.status);
    expect(
      shouldRecedeSidebarThread({
        status,
        isUnread,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(expected.receded);
    expect(isSidebarThreadWorking(thread)).toBe(expected.receded);
    expect(resolveThreadStatusPill({ thread })).toMatchObject({ label: expected.pill });
  });
});

describe("Working shelf (beta)", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const backgroundTask = {
    taskId: "bg-1",
    description: "Watch build",
    kind: "monitor" as const,
    awaited: true as const,
  };
  const idle = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    latestRun: makeLatestRun(),
    runtime: null,
  };
  const waiting = {
    ...idle,
    runtime: { ...runtime, status: "idle" as const },
    pendingBackgroundTasks: [backgroundTask],
  };

  it("folds away running threads and threads waiting on background work only", () => {
    expect(isSidebarThreadWorking({ ...idle, runtime })).toBe(true);
    expect(isSidebarThreadWorking(waiting)).toBe(true);
    expect(isSidebarThreadWorking(idle)).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingApprovals: true })).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingUserInput: true })).toBe(false);
    expect(
      isSidebarThreadWorking({
        ...waiting,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe(false);
  });

  it("keeps a ready plan in the inbox while background work runs", () => {
    expect(
      isSidebarThreadWorking({
        ...waiting,
        interactionMode: "plan",
        hasActionableProposedPlan: true,
      }),
    ).toBe(false);
  });

  describe("sortInboxThreadsByReturn", () => {
    const thread = (
      id: string,
      input: { createdAt: string; completedAt?: string | null; unsettledAt?: string },
    ) => ({
      id: ThreadId.make(id),
      environmentId: localEnvironmentId,
      createdAt: input.createdAt,
      unsettledAt: input.unsettledAt ?? null,
      latestRun:
        input.completedAt === undefined
          ? null
          : { ...makeLatestRun({ completedAt: input.completedAt }), requestedAt: input.createdAt },
    });

    it("puts the thread that finished last on top, whatever its age", () => {
      const sorted = sortInboxThreadsByReturn([
        thread("new", { createdAt: "2026-03-09T11:00:00.000Z" }),
        thread("old-finished-now", {
          createdAt: "2026-03-01T09:00:00.000Z",
          completedAt: "2026-03-09T12:00:00.000Z",
        }),
        thread("reopened", {
          createdAt: "2026-03-02T09:00:00.000Z",
          unsettledAt: "2026-03-09T11:30:00.000Z",
        }),
      ]);
      expect(sorted.map((entry) => entry.id)).toEqual(["old-finished-now", "reopened", "new"]);
    });

    it("counts a return the server does not stamp, like an approval request", () => {
      const waiting = thread("asks-approval", {
        createdAt: "2026-03-09T09:00:00.000Z",
        completedAt: null,
      });
      const finished = thread("finished", {
        createdAt: "2026-03-09T09:30:00.000Z",
        completedAt: "2026-03-09T11:00:00.000Z",
      });
      expect(sortInboxThreadsByReturn([finished, waiting]).map((entry) => entry.id)).toEqual([
        "finished",
        "asks-approval",
      ]);
      expect(
        sortInboxThreadsByReturn([finished, waiting], (entry) =>
          entry === waiting ? Date.parse("2026-03-09T11:05:00.000Z") : undefined,
        ).map((entry) => entry.id),
      ).toEqual(["asks-approval", "finished"]);
    });
  });

  describe("dragging", () => {
    const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
    const row = (key: string, section: SidebarSection): SidebarListItem => ({
      kind: "thread",
      key,
      section,
    });
    const items: readonly SidebarListItem[] = [
      marker("pinned-header"),
      row("p1", "pinned"),
      marker("pinned-divider"),
      row("a1", "active"),
      row("a2", "active"),
      marker("working-header"),
      row("w1", "working"),
      marker("settled-header"),
      row("s1", "settled"),
    ];

    it("never drops into the Working shelf, and keeps it out of the inbox order", () => {
      expect(resolveSidebarDropTarget(items, "a1", "w1")).toBeNull();
      expect(resolveSidebarDropTarget(items, "p1", "a2")).toEqual({
        section: "active",
        pinnedOrder: [],
        activeOrder: ["a1", "a2", "p1"],
      });
      expect(resolveSidebarDropVerb("active", "working")).toBeNull();
    });

    it("pins after a closed Pinned shelf's rows, and keeps a listed pin where it is", () => {
      const closed: readonly SidebarListItem[] = [
        marker("pinned-header"),
        row("p2", "pinned"),
        marker("pinned-divider"),
        row("a1", "active"),
        row("a2", "active"),
      ];
      const pinnedKeysById = new Map([
        ["p1", "f"],
        ["p2", "m"],
      ]);
      const plan = (activeKey: string, activeSection: SidebarSection) =>
        planSidebarThreadDrop({
          activeKey,
          activeSection,
          target: resolveSidebarDropTarget(closed, activeKey, "sidebar-marker-pinned-header", [
            "p1",
            "p2",
          ])!,
          pinnedOrder: ["p1", "p2"],
          pinnedKeysById,
          activeOrder: ["a1", "a2"],
          activeKeysById: new Map(),
        });
      const pin = plan("a2", "active");
      expect(pin.kind === "pin" && pin.order).toEqual(["p1", "p2", "a2"]);
      expect(pin.kind === "pin" && pin.orderKey! > "m").toBe(true);
      expect(plan("p2", "pinned")).toEqual({ kind: "none" });
    });

    it.each([
      ["pinned", "p1"],
      ["active", "a2"],
      ["settled", "s1"],
    ] as const)(
      "does not move a Working thread into %s when its reference drag ends in the sidebar",
      (section, overKey) => {
        const target = resolveSidebarDropTarget(items, "w1", overKey);
        expect(target?.section).toBe(section);
        expect(
          planSidebarThreadDrop({
            activeKey: "w1",
            activeSection: "working",
            target: target!,
            pinnedOrder: ["p1"],
            pinnedKeysById: new Map([["p1", "m"]]),
            activeOrder: ["a1", "a2"],
            activeKeysById: new Map([
              ["a1", "f"],
              ["a2", "t"],
            ]),
            activeTimeOrdered: true,
          }),
        ).toEqual({ kind: "none" });
      },
    );

    describe("with child chats nested under their parent", () => {
      const nested: readonly SidebarListItem[] = [
        marker("pinned-header"),
        row("p1", "pinned"),
        marker("pinned-divider"),
        row("a1", "active"),
        row("c1", "active"),
        row("a2", "active"),
      ];
      const plan = (activeKey: string, activeSection: SidebarSection, overId: string) =>
        planSidebarThreadDrop({
          activeKey,
          activeSection,
          target: resolveSidebarDropTarget(nested, activeKey, overId)!,
          pinnedOrder: ["p1"],
          pinnedKeysById: new Map([["p1", "m"]]),
          activeOrder: ["c1", "a1", "a2"],
          activeKeysById: new Map([
            ["c1", "c"],
            ["a1", "f"],
            ["a2", "t"],
          ]),
          topLevelKeys: new Set(["p1", "a1", "a2"]),
        });

      it.each([
        ["a top-level row dropped between a parent and its child", "a2", "c1"],
        ["a child dropped inside its own section", "c1", "a2"],
      ] as const)("leaves the order alone for %s", (_, activeKey, overId) => {
        expect(plan(activeKey, "active", overId)).toEqual({ kind: "none" });
      });

      it("orders top-level rows only, so a child keeps following its parent", () => {
        const moved = plan("a2", "active", "a1");
        expect(moved.kind === "move-active" && moved.order).toEqual(["a2", "a1"]);
        expect(moved.kind === "move-active" && moved.assignments.map(({ id }) => id)).toEqual([
          "a2",
        ]);
      });

      it("still pins a child dragged out of its section", () => {
        const pinned = plan("c1", "active", "p1");
        expect(pinned.kind === "pin" && pinned.order).toEqual(["c1", "p1"]);
      });
    });

    it("arranges the rows it can write when another row's server cannot store an order", () => {
      const plan = planSidebarThreadDrop({
        activeKey: "a2",
        activeSection: "active",
        target: {
          section: "active",
          pinnedOrder: [],
          activeOrder: ["offline", "a2", "a1"],
        },
        pinnedOrder: [],
        pinnedKeysById: new Map(),
        activeOrder: ["offline", "a1", "a2"],
        activeKeysById: new Map([
          ["offline", null],
          ["a1", null],
          ["a2", null],
        ]),
        activeReorderableKeys: new Set(["a1", "a2"]),
      });
      expect(plan.kind).toBe("move-active");
      if (plan.kind !== "move-active") return;
      expect(plan.assignments.map(({ id }) => id)).toEqual(["a2", "a1"]);
      const [a2, a1] = plan.assignments.map(({ orderKey }) => orderKey);
      expect(a2! < a1!).toBe(true);

      const above = planSidebarThreadDrop({
        activeKey: "a2",
        activeSection: "active",
        target: { section: "active", pinnedOrder: [], activeOrder: ["a2", "offline"] },
        pinnedOrder: [],
        pinnedKeysById: new Map(),
        activeOrder: ["offline", "a2"],
        activeKeysById: new Map([
          ["offline", "m"],
          ["a2", "t"],
        ]),
        activeReorderableKeys: new Set(["a2"]),
      });
      expect(above.kind === "move-active" && above.assignments[0]!.orderKey < "m").toBe(true);
    });

    describe("reordering with cached offline configuration", () => {
      const onlineEnvironmentId = EnvironmentId.make("online");
      const offlineEnvironmentId = EnvironmentId.make("offline");
      const capabilities = {
        repositoryIdentity: true,
        threadPinning: true,
        threadPinReorder: true,
        threadActiveReorder: true,
      };
      const config = (environmentId: EnvironmentId) => ({
        environment: {
          environmentId,
          label: environmentId,
          platform: { os: "linux" as const, arch: "x64" as const },
          serverVersion: "0.1.1",
          capabilities,
        },
      });
      const serverConfigs = new Map([
        [onlineEnvironmentId, config(onlineEnvironmentId)],
        [offlineEnvironmentId, config(offlineEnvironmentId)],
      ]);
      const thread = (
        id: string,
        environmentId = onlineEnvironmentId,
        key: string | null = null,
      ) => ({
        id: ThreadId.make(id),
        environmentId,
        createdAt: `2026-03-09T${id === "offline" ? "12" : id === "online" ? "11" : "10"}:00:00.000Z`,
        activeOrderKey: key,
        pinOrderKey: key,
      });
      const keyOf = (entry: ReturnType<typeof thread>) =>
        scopedThreadKey(scopeThreadRef(entry.environmentId, entry.id));
      const online = thread("online");
      const offline = thread("offline", offlineEnvironmentId);
      const membership = (connectedEnvironmentIds = [onlineEnvironmentId]) =>
        resolveSidebarReorderableThreadKeys({
          threads: [online, offline],
          serverConfigs,
          connectedEnvironmentIds,
        });
      const planDrop = (input: {
        section: "active" | "pinned";
        rows: ReturnType<typeof thread>[];
        moved: ReturnType<typeof thread>;
        order: ReturnType<typeof thread>[];
        from?: "active" | "pinned";
        connectedEnvironmentIds?: EnvironmentId[];
      }) => {
        const writable = resolveSidebarReorderableThreadKeys({
          threads: input.rows,
          serverConfigs,
          connectedEnvironmentIds: input.connectedEnvironmentIds ?? [onlineEnvironmentId],
        });
        const sort = (rows: typeof input.rows) =>
          input.section === "active"
            ? sortActiveThreadsByOrderKey(rows)
            : sortPinnedThreadsByOrderKey(rows);
        const originalOrder = sort(input.rows).map(keyOf);
        const targetOrder = input.order.map(keyOf);
        const keysById = new Map(
          input.rows.map((entry) => [
            keyOf(entry),
            input.section === "active" ? activeThreadSortKey(entry) : entry.pinOrderKey,
          ]),
        );
        const plan = planSidebarThreadDrop({
          activeKey: keyOf(input.moved),
          activeSection: input.from ?? input.section,
          target: { section: input.section, pinnedOrder: targetOrder, activeOrder: targetOrder },
          pinnedOrder: originalOrder,
          activeOrder: originalOrder,
          pinnedKeysById: keysById,
          activeKeysById: keysById,
          reorderableKeys: writable.draggableThreadKeys,
          activeReorderableKeys: writable.activeReorderableThreadKeys,
        });
        const assignments =
          plan.kind === "move-active" || plan.kind === "reorder-pinned"
            ? plan.assignments
            : plan.kind === "pin"
              ? [
                  ...plan.extraAssignments,
                  ...(plan.orderKey === undefined
                    ? []
                    : [{ id: keyOf(input.moved), orderKey: plan.orderKey }]),
                ]
              : [];
        const assignedKeys = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
        const actualOrder = sort(
          input.rows.map((entry) => ({
            ...entry,
            activeOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.activeOrderKey,
            pinOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.pinOrderKey,
          })),
        ).map(keyOf);

        return { plan, assignments, actualOrder, targetOrder };
      };

      it("excludes cached capable offline rows from both writable sets", () => {
        const writable = membership();

        expect([...writable.draggableThreadKeys]).toEqual([keyOf(online)]);
        expect([...writable.activeReorderableThreadKeys]).toEqual([keyOf(online)]);
        expect(serverConfigs.has(offlineEnvironmentId)).toBe(true);
      });

      it("updates membership through disconnect, reconnect, and missing configuration", () => {
        expect(membership([]).draggableThreadKeys.size).toBe(0);
        const connected = membership([onlineEnvironmentId, offlineEnvironmentId]);
        expect(connected.draggableThreadKeys.size).toBe(2);
        expect(connected.activeReorderableThreadKeys.size).toBe(2);

        const changed = resolveSidebarReorderableThreadKeys({
          threads: [online, offline],
          connectedEnvironmentIds: [onlineEnvironmentId, offlineEnvironmentId],
          serverConfigs: new Map([[onlineEnvironmentId, config(onlineEnvironmentId)]]),
        });
        expect([...changed.draggableThreadKeys]).toEqual([keyOf(online)]);
        expect([...changed.activeReorderableThreadKeys]).toEqual([keyOf(online)]);
      });

      it.each(["active", "pinned"] as const)(
        "replans a disconnected drag source in %s",
        (section) => {
          const bound = thread("offline", offlineEnvironmentId, "m");
          const moved = thread("online", onlineEnvironmentId, "t");
          const input = { section, rows: [bound, moved], moved, order: [moved, bound] };
          expect(planDrop(input).plan.kind).toBe(
            section === "active" ? "move-active" : "reorder-pinned",
          );

          const disconnected = planDrop({ ...input, connectedEnvironmentIds: [] });

          expect(disconnected.plan).toEqual({ kind: "none" });
          expect(disconnected.assignments).toEqual([]);
        },
      );

      it.each(["active", "pinned"] as const)("preserves a keyed offline bound in %s", (section) => {
        const bound = thread("offline", offlineEnvironmentId, "m");
        const moved = thread("online", onlineEnvironmentId, "t");
        const result = planDrop({ section, rows: [bound, moved], moved, order: [moved, bound] });

        expect(result.plan.kind).toBe(section === "active" ? "move-active" : "reorder-pinned");
        expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(moved)]);
        expect(result.actualOrder).toEqual(result.targetOrder);
      });

      it("rejects rebalancing a keyed offline bound in pinned", () => {
        const bound = thread("offline", offlineEnvironmentId, "m");
        const neighbor = thread("neighbor");
        const result = planDrop({
          section: "pinned",
          rows: [bound, online, neighbor],
          moved: online,
          order: [bound, neighbor, online],
        });

        expect(result.plan).toEqual({ kind: "none" });
        expect(result.assignments).toEqual([]);
      });

      it("rejects crossing the frozen keyless boundary in pinned", () => {
        const bound = { ...offline, createdAt: "2026-03-09T10:00:00.000Z" };
        const result = planDrop({
          section: "pinned",
          rows: [bound, online],
          moved: online,
          order: [bound, online],
        });

        expect(result.plan).toEqual({ kind: "none" });
        expect(result.assignments).toEqual([]);
      });

      it.each([
        ["an unarranged", null],
        ["an arranged", "m"],
      ] as const)("moves %s thread anywhere around an offline one in active", (_, key) => {
        const neighbor = thread("neighbor");
        const moved = {
          ...thread("moved", onlineEnvironmentId, key),
          createdAt: "2026-03-09T09:00:00.000Z",
        };
        const rows = [offline, neighbor, moved];
        for (const order of [
          [moved, offline, neighbor],
          [offline, moved, neighbor],
        ]) {
          const result = planDrop({ section: "active", rows, moved, order });
          expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(moved)]);
          expect(result.actualOrder).toEqual(result.targetOrder);
        }
      });

      it.each(["active", "pinned"] as const)(
        "allows realizable moves beside a frozen keyless row in %s",
        (section) => {
          const neighbor = thread("neighbor");
          const order =
            section === "active" ? [offline, neighbor, online] : [online, neighbor, offline];
          const result = planDrop({
            section,
            rows: [offline, online, neighbor],
            moved: online,
            order,
          });

          expect(result.plan.kind).toBe(section === "active" ? "move-active" : "reorder-pinned");
          expect(result.assignments.length).toBeGreaterThan(0);
          expect(result.assignments.every(({ id }) => id !== keyOf(offline))).toBe(true);
          expect(result.actualOrder).toEqual(result.targetOrder);
        },
      );

      it("checks fallback assignments to other rows at the pinned boundary", () => {
        const neighbor = thread("neighbor");
        const result = planDrop({
          section: "pinned",
          rows: [offline, online, neighbor],
          moved: online,
          order: [online, offline, neighbor],
        });

        expect(result.plan).toEqual({ kind: "none" });
      });

      it("rejects impossible pin placement across the pinned boundary", () => {
        const result = planDrop({
          section: "pinned",
          rows: [offline, online],
          moved: online,
          order: [offline, online],
          from: "active",
        });

        expect(result.plan).toEqual({ kind: "none" });
      });

      it("unpins a thread above an offline one in active", () => {
        const result = planDrop({
          section: "active",
          rows: [offline, online],
          moved: online,
          order: [online, offline],
          from: "pinned",
        });

        expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(online)]);
        expect(result.actualOrder).toEqual(result.targetOrder);
      });
    });

    it("only changes lifecycle when the inbox is time-ordered", () => {
      const base = {
        pinnedOrder: ["p1"],
        pinnedKeysById: new Map([["p1", "m"]]),
        activeOrder: ["a1", "a2"],
        activeKeysById: new Map([
          ["a1", "f"],
          ["a2", "t"],
        ]),
        activeTimeOrdered: true,
      };
      expect(
        planSidebarThreadDrop({
          ...base,
          activeKey: "a1",
          activeSection: "active",
          target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a2", "a1"] },
        }),
      ).toEqual({ kind: "none" });
      expect(
        planSidebarThreadDrop({
          ...base,
          activeKey: "p1",
          activeSection: "pinned",
          target: { section: "active", pinnedOrder: [], activeOrder: ["a1", "p1", "a2"] },
        }),
      ).toEqual({
        kind: "move-active",
        order: null,
        assignments: [],
        unpin: true,
        unsettle: false,
        unsnooze: false,
      });
    });
  });
});

describe("pendingSidebarRouteReveal", () => {
  it("keeps a revealed thread settled across a mount that reads no route params", () => {
    const reveal = { observedKey: null, pendingKey: null, widenedKey: null };
    expect(pendingSidebarRouteReveal(reveal, "env:a1")).toBe("env:a1");
    completeSidebarRouteReveal(reveal);

    // Back from Settings: location commits before the thread match does.
    expect(pendingSidebarRouteReveal(reveal, null)).toBeNull();
    expect(pendingSidebarRouteReveal(reveal, "env:a1")).toBeNull();

    expect(pendingSidebarRouteReveal(reveal, "env:b1")).toBe("env:b1");
  });

  it("keeps a pending reveal through a render without route params", () => {
    const reveal = { observedKey: null, pendingKey: null, widenedKey: null };
    pendingSidebarRouteReveal(reveal, "env:a1");
    expect(pendingSidebarRouteReveal(reveal, null)).toBeNull();
    expect(pendingSidebarRouteReveal(reveal, "env:a1")).toBe("env:a1");
  });
});

describe("resolveSidebarRouteReveal", () => {
  const scopedProjectKeys = new Set(["environment-test:project-scoped"]);
  const hidden = makeThreadFixture({ projectId: ProjectId.make("project-other") });
  const hiddenKey = "environment-test:thread-test";
  const findThread = (key: string) => (key === hiddenKey ? hidden : undefined);

  it("widens the scope for a newly opened thread the scope hides", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: "environment-test:other", pendingKey: null, widenedKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        delegatedUnderParent: new Set(),
        findThread,
        listsThread: () => true,
      }),
    ).toEqual({ pendingKey: hiddenKey, widensScope: true });
  });

  it("never widens for a thread whose reveal already completed", () => {
    // A remount's once-per-mount scroll must keep the scope the user chose.
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: hiddenKey, pendingKey: null, widenedKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        delegatedUnderParent: new Set(),
        findThread,
        listsThread: () => true,
      }),
    ).toEqual({ pendingKey: null, widensScope: false });
  });

  it("widens again for a thread reopened before the thread between them listed its row", () => {
    // The user scoped away from the open thread, then went to a thread whose row
    // never mounted, then came back.
    const reveal = { observedKey: hiddenKey, pendingKey: null, widenedKey: null };
    const resolve = (routeKey: string) =>
      resolveSidebarRouteReveal({
        reveal,
        routeKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        delegatedUnderParent: new Set(),
        findThread,
        listsThread: () => true,
      });
    resolve("environment-test:unlisted");
    expect(resolve(hiddenKey)).toEqual({ pendingKey: hiddenKey, widensScope: true });
  });

  it("widens once per route change, so a scope picked afterwards stands", () => {
    const reveal = { observedKey: "environment-test:other", pendingKey: null, widenedKey: null };
    const resolve = (routeKey: string, chosen: ReadonlySet<string>) =>
      resolveSidebarRouteReveal({
        reveal,
        routeKey,
        isSearching: false,
        scopedProjectKeys: chosen,
        delegatedUnderParent: new Set(),
        findThread,
        listsThread: () => true,
      });
    expect(resolve(hiddenKey, scopedProjectKeys).widensScope).toBe(true);
    markSidebarRouteRevealWidened(reveal);
    const another = new Set(["environment-test:project-another"]);
    expect(resolve(hiddenKey, another).widensScope).toBe(false);
    resolve("environment-test:other", another);
    expect(resolve(hiddenKey, another).widensScope).toBe(true);
  });

  it("never widens, but keeps the scroll pending, when no scope lists the thread's row", () => {
    const reveal = { observedKey: "environment-test:other", pendingKey: null, widenedKey: null };
    const resolve = (chosen: ReadonlySet<string>) =>
      resolveSidebarRouteReveal({
        reveal,
        routeKey: hiddenKey,
        isSearching: false,
        scopedProjectKeys: chosen,
        delegatedUnderParent: new Set(),
        findThread,
        listsThread: () => false,
      });
    expect(resolve(scopedProjectKeys)).toEqual({ pendingKey: hiddenKey, widensScope: false });
    expect(resolve(new Set(["environment-test:project-another"]))).toEqual({
      pendingKey: hiddenKey,
      widensScope: false,
    });
  });

  it("holds a pending reveal without widening while searching", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: hiddenKey, pendingKey: hiddenKey, widenedKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: true,
        scopedProjectKeys,
        delegatedUnderParent: new Set(),
        findThread,
        listsThread: () => true,
      }),
    ).toEqual({ pendingKey: hiddenKey, widensScope: false });
  });
});

describe("sidebarSectionsListThread", () => {
  const base = {
    statusFilter: "all",
    tagFilter: new Set<string>(),
    locallyUnreadKeys: new Set<string>(),
    hiddenTaskThreadKeys: new Set<string>(),
    nowMs: Date.parse("2026-06-20T12:00:05.000Z"),
  } as const;
  const shell = (overrides: Partial<ReturnType<typeof makeThreadFixture>["source"]> = {}) =>
    presentThreadShell(localEnvironmentId, { ...makeThreadFixture().source, ...overrides });
  const keyOf = (thread: ReturnType<typeof shell>) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

  it("lists an ordinary matching thread", () => {
    expect(sidebarSectionsListThread(shell(), base)).toBe(true);
  });

  it("does not list a thread the Needs you box holds", () => {
    const waiting = shell({
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request-approval"),
        kind: "command",
        createdAt: DateTime.makeUnsafe("2026-06-20T12:00:00.000Z"),
      },
    });
    expect(threadNeedsYouReason(waiting, { now: "2026-06-20T12:00:05.000Z" })).toBe("approval");
    expect(sidebarSectionsListThread(waiting, base)).toBe(false);
  });

  it("does not list a scheduled task's hidden thread or one the tag filter hides", () => {
    const thread = shell();
    expect(
      sidebarSectionsListThread(thread, {
        ...base,
        hiddenTaskThreadKeys: new Set([keyOf(thread)]),
      }),
    ).toBe(false);
    expect(sidebarSectionsListThread(thread, { ...base, tagFilter: new Set(["bug"]) })).toBe(false);
  });

  it("files a stalled run under Needs you rather than Working", () => {
    const runId = RunId.make("run-stalled");
    const stalled = {
      ...shell({
        status: "running",
        latestRunId: runId,
        activeRunId: runId,
        createdBy: "agent",
        updatedAt: DateTime.makeUnsafe("2026-06-20T11:50:05.000Z"),
      }),
      stalledAfterMs: 10 * 60_000,
    };
    expect(sidebarSectionsListThread(stalled, { ...base, statusFilter: "attention" })).toBe(true);
    expect(sidebarSectionsListThread(stalled, { ...base, statusFilter: "working" })).toBe(false);
  });

  it("reads a snooze wake from the epoch clock in every time zone", () => {
    const snoozed = shell({
      status: "completed",
      latestRunId: RunId.make("run-snoozed"),
      snoozedAt: DateTime.makeUnsafe("2026-06-20T08:00:00.000Z"),
      snoozedUntil: DateTime.makeUnsafe("2026-06-20T14:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-06-20T07:00:00.000Z"),
    });
    const needsYou = { ...base, statusFilter: "attention" } as const;
    expect(sidebarSectionsListThread(snoozed, needsYou)).toBe(false);
    expect(
      sidebarSectionsListThread(snoozed, {
        ...needsYou,
        nowMs: Date.parse("2026-06-20T14:00:01Z"),
      }),
    ).toBe(true);
  });
});

describe("sidebarFolderExpansionKeys", () => {
  it("honors a collapse the legacy sidebar saved under a member's cwd", () => {
    const keys = sidebarFolderExpansionKeys({
      projectKey: "github.com/pingdotgg/t3code",
      memberProjects: [{ physicalProjectKey: "local:/code/t3code", workspaceRoot: "/code/t3code" }],
    });
    const cwdKey = keys.at(-1)!;

    expect(resolveProjectExpanded({}, keys)).toBe(true);
    expect(resolveProjectExpanded({ [cwdKey]: false }, keys)).toBe(false);
    expect(resolveProjectExpanded({ [keys[0]!]: true, [cwdKey]: false }, keys)).toBe(true);
  });
});

describe("groupSidebarThreadsByProject", () => {
  it("puts each thread in its project's folder and drops empty projects unless kept", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const t3code = ProjectId.make("t3code");
    const t3codeRemote = ProjectId.make("t3code-remote");
    const fleet = ProjectId.make("fleet");
    const thread = (id: string, environmentId: EnvironmentId, projectId: ProjectId) => ({
      id,
      environmentId,
      projectId,
    });
    const groups = [
      {
        projectKey: "t3code",
        memberProjectRefs: [
          { environmentId: localEnvironmentId, projectId: t3code },
          { environmentId: remoteEnvironmentId, projectId: t3codeRemote },
        ],
      },
      {
        projectKey: "fleet",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: fleet }],
      },
      {
        projectKey: "notes",
        memberProjectRefs: [
          { environmentId: localEnvironmentId, projectId: ProjectId.make("notes") },
        ],
      },
    ];

    const threads = [
      thread("a", localEnvironmentId, t3code),
      thread("orphan", localEnvironmentId, ProjectId.make("deleted")),
      thread("b", remoteEnvironmentId, t3codeRemote),
    ];
    const summarize = (keepEmpty: (group: (typeof groups)[number]) => boolean) =>
      groupSidebarThreadsByProject(groups, threads, keepEmpty).map((folder) => ({
        projectKey: folder.group.projectKey,
        threads: folder.threads.map((entry) => entry.id),
      }));

    expect(summarize(() => true)).toEqual([
      { projectKey: "t3code", threads: ["a", "b"] },
      { projectKey: "fleet", threads: [] },
      { projectKey: "notes", threads: [] },
    ]);
    expect(summarize(() => false)).toEqual([{ projectKey: "t3code", threads: ["a", "b"] }]);
    // A pinned project keeps its empty folder while other empty projects drop out.
    expect(summarize((group) => group.projectKey === "fleet")).toEqual([
      { projectKey: "t3code", threads: ["a", "b"] },
      { projectKey: "fleet", threads: [] },
    ]);
  });
});

describe("partitionSidebarUserFolders", () => {
  const thread = (id: string, folder?: string | null) => ({ id, folder });

  it("lists only active and working chats in folders and leaves every settled chat on its shelf", () => {
    const active = [thread("a1", "Autopilot"), thread("a2"), thread("a3", "autopilot ")];
    const working = thread("w1", "AUTOPILOT");
    const settled = [thread("s1", "Autopilot"), thread("s2", "Other"), thread("s3")];
    const result = partitionSidebarUserFolders({
      saved: ["Empty", "Autopilot"],
      active,
      folderActive: [active[0]!, active[1]!, working, active[2]!],
      settled,
    });
    expect(
      result.folders.map(({ entry, threads }) => [entry.name, threads.map((row) => row.id)]),
    ).toEqual([["Autopilot", ["a1", "w1", "a3"]]]);
    expect(result.active).toEqual([active[1]]);
    expect(result.settled).toEqual(settled);
  });

  it("hides a saved folder after its last chat settles without losing folder membership", () => {
    const settled = [thread("s1", "Family")];
    const result = partitionSidebarUserFolders({
      saved: ["Family"],
      active: [],
      folderActive: [],
      settled,
    });
    expect(result.folders).toEqual([]);
    expect(result.settled).toEqual([{ id: "s1", folder: "Family" }]);
  });

  it("filters only settled rows by normalized folder, keeping active rows in place", () => {
    const active = [thread("a", "Other")];
    const result = partitionSidebarUserFolders({
      saved: [],
      active,
      folderActive: active,
      settledFolder: "delivery",
      settled: [thread("x", "Delivery "), thread("y", "Other"), thread("z")],
    });
    expect(result.settled.map((row) => row.id)).toEqual(["x"]);
    expect(result.folders[0]?.threads).toEqual(active);
  });

  it("lists no folder for a thread outside Active and Settled", () => {
    // Pinned and snoozed threads sit in neither list, so they name no folder here.
    const result = partitionSidebarUserFolders({
      saved: [],
      active: [thread("a1")],
      folderActive: [thread("a1")],
      settled: [],
    });
    expect(result.folders).toEqual([]);
    expect(result.active.map((entry) => entry.id)).toEqual(["a1"]);
  });
});

describe("groupSidebarThreadsByMachine", () => {
  it("lists this machine first and the rest by name, offline or not, dropping empty ones unless kept", () => {
    const machine = (id: string, label: string, disconnected = false) => ({
      environmentId: EnvironmentId.make(id),
      label,
      disconnected,
    });
    const machines = [
      machine("cloud", "Cloud sandbox", true),
      machine("vps", "Hetzner VPS"),
      machine("idle", "Build box"),
      machine("environment-local", "MacBook Pro"),
    ];
    const threads = [
      { id: "a", environmentId: EnvironmentId.make("vps") },
      { id: "b", environmentId: localEnvironmentId },
      { id: "c", environmentId: EnvironmentId.make("cloud") },
      { id: "d", environmentId: EnvironmentId.make("vps") },
    ];
    const summarize = (keep: readonly string[]) =>
      groupSidebarThreadsByMachine(
        sortSidebarMachines(machines, localEnvironmentId),
        threads,
        new Set(keep.map((id) => EnvironmentId.make(id))),
      ).map((folder) => [folder.machine.label, folder.threads.map((entry) => entry.id)]);

    expect(summarize([])).toEqual([
      ["MacBook Pro", ["b"]],
      ["Cloud sandbox", ["c"]],
      ["Hetzner VPS", ["a", "d"]],
    ]);
    expect(summarize(["idle"])).toEqual([
      ["MacBook Pro", ["b"]],
      ["Build box", []],
      ["Cloud sandbox", ["c"]],
      ["Hetzner VPS", ["a", "d"]],
    ]);
  });
});

describe("groupSidebarThreadsByMachineAndProject", () => {
  it("splits a project across machines and starts each folder's threads on its own machine", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const member = (environmentId: EnvironmentId, id: string) => ({
      environmentId,
      id,
      projectId: ProjectId.make(id),
    });
    const t3codeLocal = member(localEnvironmentId, "t3code");
    const t3codeRemote = member(remoteEnvironmentId, "t3code-remote");
    const fleet = member(localEnvironmentId, "fleet");
    const group = (projectKey: string, members: (typeof t3codeLocal)[]) => ({
      projectKey,
      environmentId: members[0]!.environmentId,
      id: members[0]!.id,
      memberProjects: members,
      memberProjectRefs: members.map(({ environmentId, projectId }) => ({
        environmentId,
        projectId,
      })),
    });
    const thread = (id: string, project: typeof t3codeLocal) => ({
      id,
      environmentId: project.environmentId,
      projectId: project.projectId,
    });
    const summarize = (keepEmpty: boolean) =>
      groupSidebarThreadsByMachineAndProject({
        machines: [
          { environmentId: localEnvironmentId },
          { environmentId: remoteEnvironmentId },
          { environmentId: EnvironmentId.make("idle") },
        ],
        groups: [group("t3code", [t3codeLocal, t3codeRemote]), group("fleet", [fleet])],
        threads: [thread("a", t3codeRemote), thread("b", t3codeLocal), thread("c", t3codeRemote)],
        keepEnvironmentIds: new Set(),
        keepEmptyProjects: () => keepEmpty,
      }).map((folder) => [
        folder.machine.environmentId,
        folder.projects.map((project) => [
          project.group.projectKey,
          project.member.id,
          project.threads.map((entry) => entry.id),
        ]),
      ]);

    expect(summarize(false)).toEqual([
      [localEnvironmentId, [["t3code", "t3code", ["b"]]]],
      [remoteEnvironmentId, [["t3code", "t3code-remote", ["a", "c"]]]],
    ]);
    expect(summarize(true)).toEqual([
      [
        localEnvironmentId,
        [
          ["t3code", "t3code", ["b"]],
          ["fleet", "fleet", []],
        ],
      ],
      [remoteEnvironmentId, [["t3code", "t3code-remote", ["a", "c"]]]],
    ]);
  });
});

describe("resolveSidebarScopedProjectKeys", () => {
  it("narrows the chosen projects, or every project, to the chosen machines", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const t3code = {
      memberProjectRefs: [
        { environmentId: localEnvironmentId, projectId: "t3code" },
        { environmentId: remoteEnvironmentId, projectId: "t3code-remote" },
      ],
    };
    const fleet = {
      memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: "fleet" }],
    };
    const resolve = (chosenProjectGroups: (typeof t3code)[], machines: EnvironmentId[]) => {
      const keys = resolveSidebarScopedProjectKeys({
        projectGroups: [t3code, fleet],
        chosenProjectGroups,
        chosenEnvironmentIds: new Set(machines),
      });
      return keys === null ? null : [...keys];
    };

    expect(resolve([], [])).toBeNull();
    expect(resolve([], [remoteEnvironmentId])).toEqual(["environment-remote:t3code-remote"]);
    expect(resolve([t3code], [localEnvironmentId])).toEqual(["environment-local:t3code"]);
    expect(resolve([fleet], [remoteEnvironmentId])).toEqual([]);
  });
});

describe("resolveSidebarSelectableThreads", () => {
  const ordered = ["env:now", "env:later", "env:pinned", "env:active"];
  const listed = new Set(ordered);

  it("keeps rows in the Needs you box out of a Shift-click range and the shown keys", () => {
    const store = useThreadSelectionStore.getState();
    using _reset = { [Symbol.dispose]: () => useThreadSelectionStore.getState().clearSelection() };
    const boxed = resolveSidebarSelectableThreads({
      orderedThreadKeys: ordered,
      listedThreadKeys: listed,
      boxedThreadKeys: ["env:now", "env:later"],
    });
    // With nothing selected, the open box row is the range's anchor.
    store.rangeSelectTo("env:active", boxed.orderedKeys, "env:now");
    expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual(["env:active"]);
    expect(["env:later", "env:pinned", "env:gone"].map(boxed.has)).toEqual([false, true, false]);

    const empty = resolveSidebarSelectableThreads({
      orderedThreadKeys: ordered,
      listedThreadKeys: listed,
      boxedThreadKeys: [],
    });
    expect(empty.orderedKeys).toBe(ordered);
    expect(empty.has("env:later")).toBe(true);
  });
});

describe("capSidebarFolderThreads", () => {
  it("lists the newest threads and keeps later ones the user needs", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const keep = (id: string) => id === "e";

    expect(capSidebarFolderThreads(ids, 5, keep)).toEqual({ visible: ids, overflow: [] });
    expect(capSidebarFolderThreads(ids, 2, keep)).toEqual({
      visible: ["a", "b", "e"],
      overflow: ["c", "d"],
    });
    // Folding one thread would only swap it for a "Show 1 more" row.
    expect(capSidebarFolderThreads(ids, 3, keep)).toEqual({ visible: ids, overflow: [] });
    expect(capSidebarFolderThreads(ids, 1, keep, 3)).toEqual({
      visible: ["a", "b", "e"],
      overflow: ["c", "d"],
    });
    expect(capSidebarFolderThreads(ids, 1, keep, 4)).toEqual({ visible: ids, overflow: [] });
  });

  it("counts a parent and the chats under it as one row, and pages in chats", () => {
    // "a1" and "c1" sit under "a", "d1" under "d"; each family moves as one row.
    const ids = ["a", "a1", "c1", "b", "c", "d", "d1", "e"];
    const familyOf = (id: string) => (id === "a1" || id === "c1" ? "a" : id === "d1" ? "d" : id);
    const keep = (id: string) => id === "d1";

    expect(capSidebarFolderThreads(ids, 2, keep, undefined, familyOf)).toEqual({
      visible: ["a", "a1", "c1", "b", "d", "d1"],
      overflow: ["c", "e"],
    });
    expect(capSidebarFolderThreads(ids, 1, () => false, 4, familyOf)).toEqual({
      visible: ["a", "a1", "c1", "b"],
      overflow: ["c", "d", "d1", "e"],
    });
  });
});

describe("resolveSidebarFolderDot", () => {
  it("flags the most urgent hidden thread and stays quiet otherwise", () => {
    const idle = {
      hasActionableProposedPlan: false,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      interactionMode: "default" as const,
      latestRun: makeLatestRun(),
      lastVisitedAt: "2026-03-09T10:06:00.000Z",
      runtime: null,
    };
    const runtime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-03-09T10:00:00.000Z",
    };
    const working = { ...idle, runtime };
    const unread = { ...idle, lastVisitedAt: "2026-03-09T10:04:00.000Z" };
    const limited = {
      ...idle,
      runtime: { ...runtime, status: "failed" as const, lastErrorClass: "usage_limit" as const },
    };

    expect(resolveSidebarFolderDot([idle])).toBeNull();
    // A waiting thread stays quiet even with an unread completion, like its row.
    expect(
      resolveSidebarFolderDot([{ ...unread, runtime: { ...runtime, status: "idle" as const } }]),
    ).toBeNull();
    expect(resolveSidebarFolderDot([idle, working])).toBe("working");
    expect(resolveSidebarFolderDot([working, unread])).toBe("unread");
    expect(resolveSidebarFolderDot([unread, limited])).toBe("attention");
    // Past a folder's preview, an unread completion folds; work that needs the user stays.
    expect(keepsSidebarFolderPreviewPlace(unread)).toBe(false);
    expect(keepsSidebarFolderPreviewPlace(idle)).toBe(false);
    expect(keepsSidebarFolderPreviewPlace(limited)).toBe(true);
    expect(keepsSidebarFolderPreviewPlace(working)).toBe(true);
    expect(
      keepsSidebarFolderPreviewPlace({
        ...unread,
        latestRun: { ...makeLatestRun(), status: "failed" as const },
      }),
    ).toBe(true);
  });
});

describe("newThreadAsksForProject", () => {
  it("opens the picker when several projects are open, or only archived ones exist", () => {
    const ungrouped = { project: false, machine: false };
    expect(newThreadAsksForProject(ungrouped, 2, 3)).toBe(true);
    expect(newThreadAsksForProject(ungrouped, 0, 2)).toBe(true);
    expect(newThreadAsksForProject(ungrouped, 1, 3)).toBe(false);
    expect(newThreadAsksForProject(ungrouped, 0, 0)).toBe(false);
    expect(newThreadAsksForProject({ project: true, machine: false }, 2, 2)).toBe(false);
  });
});

describe("resolveScopedNewThreadProjectRef", () => {
  const local = { environmentId: "env-local", projectId: "api" };
  const remote = { environmentId: "env-remote", projectId: "api-remote" };
  const api = { environmentId: "env-local", id: "api", memberProjectRefs: [local, remote] };
  const web = {
    environmentId: "env-local",
    id: "web",
    memberProjectRefs: [{ environmentId: "env-local", projectId: "web" }],
  };
  const viewedWeb = { environmentId: "env-local", projectId: "web" };

  it("starts in the one scoped project even while another project's thread is open", () => {
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: viewedWeb,
      }),
    ).toBe(local);
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: null,
      }),
    ).toBe(local);
  });

  it("keeps the viewed thread's environment when that thread is in the scoped project", () => {
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: { environmentId: "env-remote", projectId: "api-remote" },
      }),
    ).toBe(remote);
  });

  it("leaves Shift+click, no scope and several scoped projects to the existing rule", () => {
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: true,
        scopedProjectGroups: [api],
        viewed: viewedWeb,
      }),
    ).toBeNull();
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [],
        viewed: viewedWeb,
      }),
    ).toBeNull();
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api, web],
        viewed: viewedWeb,
      }),
    ).toBeNull();
  });
});

describe("filterSidebarProjectScopeItems", () => {
  it("hides Add project and All projects while searching", () => {
    const items = [
      { value: ADD_PROJECT_SCOPE_ITEM_VALUE, label: "Add project" },
      { value: "all", label: "All projects" },
      { value: "p1", label: "project" },
    ];
    const filter = (query: string) =>
      filterSidebarProjectScopeItems({
        items,
        query,
        matches: (item, q) => item.label.includes(q),
      }).map((item) => item.value);

    expect(filter("")).toEqual([ADD_PROJECT_SCOPE_ITEM_VALUE, "all", "p1"]);
    expect(filter("project")).toEqual(["p1"]);
  });
});

describe("sidebarNestedParentRowId", () => {
  const copies = new Set(["parent-in-folder"]);
  it.each([
    {
      name: "a Working row under a parent copied from a folder",
      parent: "parent-in-folder",
      working: true,
      expected: "copy:parent-in-folder",
    },
    {
      name: "a Working row under a parent only on the shelf",
      parent: "shelf-parent",
      working: true,
      expected: "shelf-parent",
    },
    {
      name: "a folder row under its parent",
      parent: "parent-in-folder",
      working: false,
      expected: "parent-in-folder",
    },
  ])("$name", ({ parent, working, expected }) => {
    expect(sidebarNestedParentRowId(parent, working, copies)).toBe(expected);
  });
});

describe("sidebarDropOrders", () => {
  it("keeps a child whose parent is in another list top-level, and its key in the order", () => {
    const chat = (key: string, parent: string | null = null) => ({ key, parent });
    const keyOf = (thread: { key: string }) => thread.key;
    const orders = sidebarDropOrders(
      [chat("p1")],
      [chat("c1", "f1"), chat("a1"), chat("a2", "a1")],
      { keyOf, parentKeyOf: (thread) => thread.parent },
      keyOf,
    );
    expect(orders.activeKeys).toEqual(["c1", "a1", "a2"]);
    expect([...orders.topLevelKeys!].toSorted()).toEqual(["a1", "c1", "p1"]);
  });
});
