import {
  presentThreadShell,
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
} from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarMachine } from "./SidebarFolderHeader";
import {
  DEFAULT_FLEET_STRIP_CAPACITY,
  MAX_FLEET_STRIP_VISIBLE,
  computeFleetStripCapacity,
  formatFleetStripAccessibleLabel,
  overflowBadgeWidthPx,
  selectFleetStripEntries,
  sliceFleetStripEntries,
} from "./fleetStrip";

const NOW = DateTime.makeUnsafe("2026-12-02T05:00:00.000Z");
const NOW_MS = DateTime.toEpochMillis(NOW);
const TWO_MINUTES_EARLIER = DateTime.makeUnsafe("2026-12-02T04:58:00.000Z");
const PROJECT_ID = ProjectId.make("project-1");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const DEFAULT_ENV_ID = EnvironmentId.make("env-local");

function makeMachine(overrides: Partial<SidebarMachine> = {}): SidebarMachine {
  const environmentId = overrides.environmentId ?? DEFAULT_ENV_ID;
  return {
    environmentId,
    name: "Local",
    label: "Local",
    machineKind: "desktop",
    disconnected: false,
    availability: "live",
    enabled: true,
    lastSeenAt: null,
    ...overrides,
  };
}

interface MakeThreadShellInput extends Omit<Partial<OrchestrationV2ThreadShell>, "id" | "title"> {
  readonly id: string;
  readonly title: string;
  readonly environmentId?: EnvironmentId;
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly pendingSubagentRequest?: PendingSubagentRequest | null;
  readonly stalledAfterMs?: number;
}

function makeThreadShell(input: MakeThreadShellInput): EnvironmentThreadShell {
  const {
    id,
    title,
    environmentId = DEFAULT_ENV_ID,
    hasPendingApprovals,
    hasPendingUserInput,
    pendingSubagentRequest = null,
    stalledAfterMs,
    ...rawOverrides
  } = input;
  const threadId = ThreadId.make(id);
  const raw: OrchestrationV2ThreadShell = {
    id: threadId,
    projectId: PROJECT_ID,
    title,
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
    ...rawOverrides,
  };
  const shell = presentThreadShell(environmentId, raw, pendingSubagentRequest);
  return {
    ...shell,
    ...(hasPendingApprovals === undefined ? {} : { hasPendingApprovals }),
    ...(hasPendingUserInput === undefined ? {} : { hasPendingUserInput }),
    ...(stalledAfterMs === undefined ? {} : { stalledAfterMs }),
  };
}

describe("fleetStrip", () => {
  it("skips ready, archived, deleted, and switched-off machine threads and excludes disabled machines from machineCount", () => {
    const enabledMachine = makeMachine({ environmentId: DEFAULT_ENV_ID, label: "Laptop" });
    const disabledEnv = EnvironmentId.make("env-disabled");
    const disabledMachine = makeMachine({
      environmentId: disabledEnv,
      label: "Disabled box",
      enabled: false,
    });
    const unreferencedEnv = EnvironmentId.make("env-unknown");

    const threads: EnvironmentThreadShell[] = [
      makeThreadShell({ id: "t-ready", title: "Ready chat", status: "completed" }),
      makeThreadShell({
        id: "t-archived",
        title: "Archived working",
        status: "running",
        activeRunId: RunId.make("run-a"),
        archivedAt: NOW,
      }),
      makeThreadShell({
        id: "t-deleted",
        title: "Deleted working",
        status: "running",
        activeRunId: RunId.make("run-d"),
        deletedAt: NOW,
      }),
      makeThreadShell({
        id: "t-disabled",
        environmentId: disabledEnv,
        title: "Switched-off machine chat",
        hasPendingApprovals: true,
      }),
      makeThreadShell({
        id: "t-unknown",
        environmentId: unreferencedEnv,
        title: "Unknown machine chat",
        status: "running",
        activeRunId: RunId.make("run-u"),
      }),
      makeThreadShell({
        id: "t-working",
        title: "Active working",
        status: "running",
        activeRunId: RunId.make("run-w"),
      }),
    ];

    const entries = selectFleetStripEntries([enabledMachine, disabledMachine], threads, NOW_MS);
    expect(entries.map((entry) => entry.threadId)).toEqual([ThreadId.make("t-working")]);
    expect(entries[0]?.accessibleLabel).toBe("Active working, Working");
  });

  it("sorts live statuses (including stalled and subagent-blocked) before offline last-known entries", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const envOffline = EnvironmentId.make("env-offline");
    const machineA = makeMachine({ environmentId: envA, label: "Alpha" });
    const machineB = makeMachine({ environmentId: envB, label: "Beta" });
    const machineOffline = makeMachine({
      environmentId: envOffline,
      label: "Mac mini",
      disconnected: true,
      availability: "offline",
    });

    const threads: EnvironmentThreadShell[] = [
      makeThreadShell({
        id: "t-offline-approval",
        environmentId: envOffline,
        title: "Offline approval chat",
        hasPendingApprovals: true,
      }),
      makeThreadShell({
        id: "t-offline-working",
        environmentId: envOffline,
        title: "Offline working chat",
        status: "running",
        activeRunId: RunId.make("run-off-w"),
      }),
      makeThreadShell({
        id: "t-wait",
        environmentId: envA,
        title: "Waiting chat",
        status: "running",
        activeRunId: RunId.make("run-wait"),
        blockedOnThreadWait: true,
        pendingBackgroundTasks: [{ taskId: "bg-1", kind: "subagent", awaited: true }],
      }),
      makeThreadShell({
        id: "t-work-b",
        environmentId: envA,
        title: "beta task",
        status: "running",
        activeRunId: RunId.make("run-wb"),
      }),
      makeThreadShell({
        id: "t-limit",
        environmentId: envA,
        title: "Limited chat",
        status: "failed",
        lastErrorClass: "usage_limit",
      }),
      makeThreadShell({
        id: "t-stalled",
        environmentId: envB,
        title: "Stalled chat",
        status: "running",
        activeRunId: RunId.make("run-stalled"),
        updatedAt: TWO_MINUTES_EARLIER,
        stalledAfterMs: 60_000,
      }),
      makeThreadShell({
        id: "t-req",
        environmentId: envA,
        title: "Guest request chat",
        pendingGuestMessageCount: 1,
      }),
      makeThreadShell({
        id: "t-app",
        environmentId: envA,
        title: "Subagent approval chat",
        status: "running",
        activeRunId: RunId.make("run-sub-app"),
        pendingSubagentRequest: "approval",
      }),
      makeThreadShell({
        id: "t-work-a2",
        environmentId: envB,
        title: "Alpha task",
        status: "running",
        activeRunId: RunId.make("run-wa2"),
      }),
      makeThreadShell({
        id: "t-fail",
        environmentId: envB,
        title: "Failed chat",
        status: "failed",
      }),
      makeThreadShell({
        id: "t-input",
        environmentId: envB,
        title: "Question chat",
        hasPendingUserInput: true,
      }),
      makeThreadShell({
        id: "t-work-a1",
        environmentId: envA,
        title: "Alpha task",
        status: "running",
        activeRunId: RunId.make("run-wa1"),
        goal: {
          objective: "Ship it",
          status: "active",
        },
      }),
    ];

    const entries = selectFleetStripEntries([machineA, machineB, machineOffline], threads, NOW_MS);

    expect(entries.map((entry) => [entry.status, entry.threadId, entry.icon])).toEqual([
      ["approval", ThreadId.make("t-app"), "approval"],
      ["input", ThreadId.make("t-input"), "input"],
      ["request", ThreadId.make("t-req"), "request"],
      ["failed", ThreadId.make("t-fail"), "failed"],
      ["working", ThreadId.make("t-stalled"), "stalled"],
      ["limited", ThreadId.make("t-limit"), "limited"],
      ["working", ThreadId.make("t-work-a1"), "goal"],
      ["working", ThreadId.make("t-work-a2"), "working"],
      ["working", ThreadId.make("t-work-b"), "working"],
      ["waiting", ThreadId.make("t-wait"), "waiting"],
      ["approval", ThreadId.make("t-offline-approval"), "offline"],
      ["working", ThreadId.make("t-offline-working"), "offline"],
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

    const envLive = EnvironmentId.make("env-1");
    const envOffline = EnvironmentId.make("env-2");
    const live = makeMachine({ environmentId: envLive, label: "Laptop" });
    const offline = makeMachine({
      environmentId: envOffline,
      label: "Mac mini",
      disconnected: true,
      availability: "offline",
    });
    const [entry] = selectFleetStripEntries(
      [live, offline],
      [
        makeThreadShell({
          id: "t-offline",
          environmentId: envOffline,
          title: "Build release",
          hasPendingApprovals: true,
        }),
      ],
      NOW_MS,
    );

    expect(entry).toMatchObject({
      icon: "offline",
      accessibleLabel: "Build release, Offline, last known status: Approval, on Mac mini",
    });
  });

  it("computes inline-width capacity across root font sizes and scales +N badge reserve by digit count", () => {
    expect(DEFAULT_FLEET_STRIP_CAPACITY).toBe(5);
    expect(computeFleetStripCapacity(0, 10)).toBe(5);
    expect(computeFleetStripCapacity(Number.NaN, 10)).toBe(5);
    expect(computeFleetStripCapacity(24, 10)).toBe(1);
    expect(computeFleetStripCapacity(208, 8, 0)).toBe(6);
    expect(computeFleetStripCapacity(208, 8, Number.NaN)).toBe(6);

    expect(overflowBadgeWidthPx(6, 16)).toBeLessThan(overflowBadgeWidthPx(99, 16));
    expect(overflowBadgeWidthPx(99, 16)).toBeLessThan(overflowBadgeWidthPx(1001, 16));
    expect(overflowBadgeWidthPx(8, 20)).toBeCloseTo((overflowBadgeWidthPx(8, 16) * 20) / 16, 5);

    // 176px -> 160px content: 6 fit without badge, 5 fit with +2 badge reserve
    expect(computeFleetStripCapacity(176, 6)).toBe(6);
    expect(computeFleetStripCapacity(176, 7)).toBe(5);

    // 208px (13rem @ 16px) -> 192px content: 7 fit without badge, 6 fit with +2 badge reserve
    expect(computeFleetStripCapacity(208, 7)).toBe(7);
    expect(computeFleetStripCapacity(208, 8)).toBe(6);

    // 228px @ 16px: 7 fit with 1-digit overflow (+7), drops to 6 for 4-digit overflow (+1001)
    expect(computeFleetStripCapacity(228, 14, 16)).toBe(7);
    expect(computeFleetStripCapacity(228, 1007, 16)).toBe(6);

    // 240px (15rem @ 16px) -> 224px content: 8 fit without badge, 7 fit with +2 badge reserve
    expect(computeFleetStripCapacity(240, 8)).toBe(8);
    expect(computeFleetStripCapacity(240, 9)).toBe(7);

    // 256px (16rem @ 16px) -> 240px content: 9 fit without badge, 8 fit with +2 badge reserve
    expect(computeFleetStripCapacity(256, 9)).toBe(9);
    expect(computeFleetStripCapacity(256, 10)).toBe(8);

    // 260px @ 20px root (13rem): 30px buttons + 2.5px gaps + 20px padding -> 7 without badge, 6 with +8
    expect(computeFleetStripCapacity(260, 7, 20)).toBe(7);
    expect(computeFleetStripCapacity(260, 14, 20)).toBe(6);

    // 400px -> 384px content: clamped to MAX_FLEET_STRIP_VISIBLE (12) with or without overflow
    expect(computeFleetStripCapacity(400, 12)).toBe(12);
    expect(computeFleetStripCapacity(400, 20)).toBe(12);
  });

  it("caps visible entries at maxVisible and computes overflowCount", () => {
    const machine = makeMachine();
    const threads = Array.from({ length: MAX_FLEET_STRIP_VISIBLE + 3 }, (_, index) =>
      makeThreadShell({
        id: `t-${String(index).padStart(2, "0")}`,
        title: `Thread ${String(index).padStart(2, "0")}`,
        status: "running",
        activeRunId: RunId.make(`run-${index}`),
      }),
    );

    const entries = selectFleetStripEntries([machine], threads, NOW_MS);
    const defaultSlice = sliceFleetStripEntries(entries);
    expect(MAX_FLEET_STRIP_VISIBLE).toBe(12);
    expect(defaultSlice.visibleEntries).toHaveLength(12);
    expect(defaultSlice.overflowCount).toBe(3);

    const narrowSlice = sliceFleetStripEntries(entries, 6);
    expect(narrowSlice.visibleEntries).toHaveLength(6);
    expect(narrowSlice.overflowCount).toBe(9);
  });
});
