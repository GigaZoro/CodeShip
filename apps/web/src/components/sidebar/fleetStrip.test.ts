import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarMachine } from "./SidebarFolderHeader";
import {
  MAX_FLEET_STRIP_VISIBLE,
  formatFleetStripAccessibleLabel,
  selectFleetStripEntries,
  sliceFleetStripEntries,
} from "./fleetStrip";

const NOW = DateTime.makeUnsafe("2026-12-02T05:00:00.000Z");
const PROJECT_ID = ProjectId.make("project-1");
const PROVIDER_ID = ProviderInstanceId.make("codex");

function makeMachine(overrides: Partial<SidebarMachine> = {}): SidebarMachine {
  const environmentId = overrides.environmentId ?? EnvironmentId.make("env-local");
  return {
    environmentId,
    label: "Local",
    machineKind: "desktop",
    disconnected: false,
    availability: "live",
    enabled: true,
    lastSeenAt: null,
    ...overrides,
  };
}

function makeRawThread(
  overrides: Omit<Partial<OrchestrationV2ThreadShell>, "id"> & {
    readonly id: string;
    readonly title: string;
  },
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(overrides.id);
  return {
    projectId: PROJECT_ID,
    providerInstanceId: PROVIDER_ID,
    modelSelection: { instanceId: PROVIDER_ID, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make("run-1"),
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
    id: threadId,
  };
}

describe("fleetStrip", () => {
  it("skips ready, archived, and deleted threads", () => {
    const machine = makeMachine();
    const threads = [
      makeRawThread({ id: "t-ready", title: "Ready chat", status: "completed" }),
      makeRawThread({
        id: "t-archived",
        title: "Archived working",
        status: "running",
        activeRunId: RunId.make("run-a"),
        archivedAt: NOW,
      }),
      makeRawThread({
        id: "t-deleted",
        title: "Deleted working",
        status: "running",
        activeRunId: RunId.make("run-d"),
        deletedAt: NOW,
      }),
      makeRawThread({
        id: "t-working",
        title: "Active working",
        status: "running",
        activeRunId: RunId.make("run-w"),
      }),
    ];

    const entries = selectFleetStripEntries([machine], [threads]);
    expect(entries.map((entry) => entry.threadId)).toEqual([ThreadId.make("t-working")]);
  });

  it("sorts active chats by status priority and deterministic tie-breakers", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const machineA = makeMachine({ environmentId: envA, label: "Alpha" });
    const machineB = makeMachine({ environmentId: envB, label: "Beta" });

    const threadsA: OrchestrationV2ThreadShell[] = [
      makeRawThread({
        id: "t-wait",
        title: "Waiting chat",
        status: "running",
        activeRunId: RunId.make("run-wait"),
        blockedOnThreadWait: true,
        pendingBackgroundTasks: [
          {
            id: "bg-1",
            kind: "subagent",
            label: "Child",
            status: "running",
            awaited: true,
          } as never,
        ],
      }),
      makeRawThread({
        id: "t-work-b",
        title: "beta task",
        status: "running",
        activeRunId: RunId.make("run-wb"),
      }),
      makeRawThread({
        id: "t-limit",
        title: "Limited chat",
        status: "failed",
        lastErrorClass: "usage_limit",
      }),
      makeRawThread({
        id: "t-req",
        title: "Guest request chat",
        pendingGuestMessageCount: 1,
      }),
      makeRawThread({
        id: "t-app",
        title: "Approval chat",
        pendingRuntimeRequest: {
          requestId: RuntimeRequestId.make("req-1"),
          kind: "command_approval",
          title: "Run tests",
        } as never,
      }),
    ];

    const threadsB: OrchestrationV2ThreadShell[] = [
      makeRawThread({
        id: "t-work-a2",
        title: "Alpha task",
        status: "running",
        activeRunId: RunId.make("run-wa2"),
      }),
      makeRawThread({
        id: "t-fail",
        title: "Failed chat",
        status: "failed",
      }),
      makeRawThread({
        id: "t-input",
        title: "Question chat",
        pendingRuntimeRequest: {
          requestId: RuntimeRequestId.make("req-2"),
          kind: "user_input",
          title: "Pick an option",
        } as never,
      }),
    ];

    const threadsSameTitleA = [
      ...threadsA,
      makeRawThread({
        id: "t-work-a1",
        title: "Alpha task",
        status: "running",
        activeRunId: RunId.make("run-wa1"),
        goal: {
          status: "active",
          label: "Ship it",
          updatedAt: NOW,
        } as never,
      }),
    ];

    const entries = selectFleetStripEntries([machineA, machineB], [threadsSameTitleA, threadsB]);

    expect(entries.map((entry) => [entry.status, entry.threadId, entry.icon])).toEqual([
      ["approval", ThreadId.make("t-app"), "approval"],
      ["input", ThreadId.make("t-input"), "input"],
      ["request", ThreadId.make("t-req"), "request"],
      ["failed", ThreadId.make("t-fail"), "failed"],
      ["limited", ThreadId.make("t-limit"), "limited"],
      ["working", ThreadId.make("t-work-a1"), "goal"],
      ["working", ThreadId.make("t-work-a2"), "working"],
      ["working", ThreadId.make("t-work-b"), "working"],
      ["waiting", ThreadId.make("t-wait"), "waiting"],
    ]);
  });

  it("formats plain-word accessible labels for single-machine, multi-machine, and offline states", () => {
    expect(
      formatFleetStripAccessibleLabel({
        title: "Fix auth",
        statusLabel: "Approval",
        machineLabel: "Mac mini",
        machineCount: 1,
      }),
    ).toBe("Fix auth, Approval");

    expect(
      formatFleetStripAccessibleLabel({
        title: "Fix auth",
        statusLabel: "Approval",
        machineLabel: "Mac mini",
        machineCount: 2,
      }),
    ).toBe("Fix auth, Approval, on Mac mini");

    const live = makeMachine({ environmentId: EnvironmentId.make("env-1"), label: "Laptop" });
    const offline = makeMachine({
      environmentId: EnvironmentId.make("env-2"),
      label: "Mac mini",
      disconnected: true,
      availability: "offline",
    });
    const [entry] = selectFleetStripEntries(
      [live, offline],
      [
        [],
        [
          makeRawThread({
            id: "t-offline",
            title: "Build release",
            pendingRuntimeRequest: {
              requestId: RuntimeRequestId.make("req-offline"),
              kind: "command_approval",
              title: "Approve",
            } as never,
          }),
        ],
      ],
    );

    expect(entry).toMatchObject({
      icon: "offline",
      accessibleLabel: "Build release, Offline, last known status: Approval, on Mac mini",
    });
  });

  it("caps visible entries at MAX_FLEET_STRIP_VISIBLE and computes overflowCount", () => {
    const machine = makeMachine();
    const threads = Array.from({ length: MAX_FLEET_STRIP_VISIBLE + 3 }, (_, index) =>
      makeRawThread({
        id: `t-${String(index).padStart(2, "0")}`,
        title: `Thread ${String(index).padStart(2, "0")}`,
        status: "running",
        activeRunId: RunId.make(`run-${index}`),
      }),
    );

    const entries = selectFleetStripEntries([machine], [threads]);
    const { visibleEntries, overflowCount } = sliceFleetStripEntries(entries);
    expect(MAX_FLEET_STRIP_VISIBLE).toBe(12);
    expect(visibleEntries).toHaveLength(12);
    expect(overflowCount).toBe(3);
  });
});
