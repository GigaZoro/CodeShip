import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ServerSettings,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { allAgentsClearAtom, isAllAgentsClear, type AllClearThreadInput } from "./allClear";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");
const PROJECT_ID = ProjectId.make("project-1");
const NOW = DateTime.makeUnsafe("2026-12-02T07:00:00.000Z");
const providerInstanceId = ProviderInstanceId.make("codex");

const readyThread: AllClearThreadInput = {
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  runtime: null,
  latestRun: { status: "completed" },
  archivedAt: null,
  deletedAt: null,
};

const runningRuntime = {
  status: "running" as const,
  activeRunId: RunId.make("run-1"),
  providerInstanceId,
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-12-02T07:00:00.000Z",
};

function makeV2ThreadShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make(`run-${id}`),
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

interface SeedMachine {
  readonly environmentId: EnvironmentId;
  readonly enabled?: boolean;
  readonly unsupportedReason?: string;
  readonly phase?: SupervisorConnectionState["phase"];
  readonly shellStatus?: EnvironmentShellState["status"];
  readonly hasSnapshot?: boolean;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly settings?: ServerSettings | null;
}

function makeProductionRegistry(
  machines: ReadonlyArray<SeedMachine>,
  catalogReady = true,
): AtomRegistry.AtomRegistry {
  const catalog: EnvironmentCatalogState = {
    isReady: catalogReady,
    entries: new Map(
      machines.map((machine) => [
        machine.environmentId,
        {
          target:
            machine.environmentId === LOCAL
              ? new PrimaryConnectionTarget({
                  environmentId: machine.environmentId,
                  label: machine.environmentId,
                  httpBaseUrl: `https://${machine.environmentId}.example.test`,
                  wsBaseUrl: `wss://${machine.environmentId}.example.test`,
                })
              : new BearerConnectionTarget({
                  environmentId: machine.environmentId,
                  connectionId: machine.environmentId,
                  label: machine.environmentId,
                }),
          profile: Option.none(),
          enabled: machine.enabled ?? true,
          ...(machine.unsupportedReason === undefined
            ? {}
            : { unsupportedReason: machine.unsupportedReason }),
        },
      ]),
    ),
  };

  const initialValues = [
    [environmentCatalog.catalogValueAtom, catalog] as const,
    ...machines.flatMap((machine) => {
      const phase = machine.phase ?? "connected";
      const shellStatus = machine.shellStatus ?? "live";
      const hasSnapshot = machine.hasSnapshot ?? shellStatus !== "empty";
      const snapshot: OrchestrationV2ShellSnapshot | null = hasSnapshot
        ? {
            schemaVersion: 1,
            snapshotSequence: 1,
            projects: [],
            threads: [...(machine.threads ?? [])],
            archivedThreads: [],
          }
        : null;
      const shellState: EnvironmentShellState = {
        ...EMPTY_SHELL_STATE,
        status: shellStatus,
        snapshot: Option.fromNullishOr(snapshot),
        error: Option.none(),
        generation: hasSnapshot ? 1 : 0,
      };

      return [
        [
          environmentCatalog.stateAtom(machine.environmentId),
          AsyncResult.success({
            ...AVAILABLE_CONNECTION_STATE,
            desired: machine.enabled ?? true,
            phase,
          }),
        ] as const,
        [
          environmentShell.stateAtom(machine.environmentId),
          AsyncResult.success(shellState),
        ] as const,
        [threadEnvironment.snapshotAtom(machine.environmentId), snapshot] as const,
        [
          serverEnvironment.settingsValueAtom(machine.environmentId),
          machine.settings === undefined ? DEFAULT_SERVER_SETTINGS : machine.settings,
        ] as const,
      ];
    }),
  ];

  return AtomRegistry.make({ initialValues });
}

describe("isAllAgentsClear", () => {
  it("returns false when there are no active threads", () => {
    expect(isAllAgentsClear([])).toBe(false);
    expect(isAllAgentsClear([{ ...readyThread, archivedAt: "2026-12-02T06:00:00.000Z" }])).toBe(
      false,
    );
    expect(isAllAgentsClear([{ ...readyThread, deletedAt: "2026-12-02T06:00:00.000Z" }])).toBe(
      false,
    );
  });

  it("returns true when every non-archived, non-deleted thread is ready", () => {
    expect(isAllAgentsClear([readyThread])).toBe(true);
    expect(
      isAllAgentsClear([
        readyThread,
        { ...readyThread, latestRun: null },
        { ...readyThread, runtime: runningRuntime, archivedAt: "2026-12-02T06:00:00.000Z" },
        { ...readyThread, latestRun: { status: "failed" }, deletedAt: "2026-12-02T06:00:00.000Z" },
      ]),
    ).toBe(true);
  });

  it.each([
    ["working", { ...readyThread, runtime: runningRuntime }],
    ["waiting on thread", { ...readyThread, runtime: runningRuntime, blockedOnThreadWait: true }],
    ["waiting idle", { ...readyThread, runtime: { ...runningRuntime, status: "idle" as const } }],
    ["approval", { ...readyThread, hasPendingApprovals: true }],
    ["subagent approval", { ...readyThread, pendingSubagentRequest: "approval" as const }],
    ["input", { ...readyThread, hasPendingUserInput: true }],
    ["subagent input", { ...readyThread, pendingSubagentRequest: "user_input" as const }],
    ["guest request", { ...readyThread, pendingGuestMessageCount: 1 }],
    [
      "usage limited",
      {
        ...readyThread,
        runtime: {
          ...runningRuntime,
          status: "failed" as const,
          lastErrorClass: "usage_limit" as const,
        },
      },
    ],
    [
      "runtime failed",
      { ...readyThread, runtime: { ...runningRuntime, status: "failed" as const } },
    ],
    ["latest run failed", { ...readyThread, latestRun: { status: "failed" as const } }],
  ] satisfies ReadonlyArray<readonly [string, AllClearThreadInput]>)(
    "returns false when any active thread is %s",
    (_label, nonReady) => {
      expect(isAllAgentsClear([readyThread, nonReady])).toBe(false);
    },
  );
});

describe("allAgentsClearAtom", () => {
  it("returns false when a tag-hidden thread on an enabled machine is still running", () => {
    const visibleReady = makeV2ThreadShell("visible-ready");
    const hiddenRunning = makeV2ThreadShell("hidden-running", {
      activeRunId: RunId.make("run-hidden"),
      status: "running",
      tags: ["background"],
    });
    const registry = makeProductionRegistry([
      {
        environmentId: LOCAL,
        threads: [visibleReady, hiddenRunning],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          hideTaggedThreads: true,
          hiddenThreadTags: ["background"],
        },
      },
    ]);
    try {
      expect(registry.get(environmentThreadShells.quietThreadShellsAtom)).toHaveLength(1);
      expect(registry.get(environmentThreadShells.threadShellsAtom)).toHaveLength(2);
      expect(registry.get(allAgentsClearAtom)).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  it("ignores disabled machines even when they hold running threads or are offline", () => {
    const registry = makeProductionRegistry([
      {
        environmentId: LOCAL,
        threads: [makeV2ThreadShell("local-ready")],
      },
      {
        environmentId: REMOTE,
        enabled: false,
        phase: "offline",
        shellStatus: "cached",
        threads: [
          makeV2ThreadShell("remote-running", {
            activeRunId: RunId.make("run-remote"),
            status: "running",
          }),
        ],
      },
    ]);
    try {
      expect(registry.get(allAgentsClearAtom)).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  it.each([
    ["offline with cached shell", { phase: "offline" as const, shellStatus: "cached" as const }],
    ["connecting", { phase: "connecting" as const, shellStatus: "synchronizing" as const }],
    [
      "connected but still synchronizing",
      { phase: "connected" as const, shellStatus: "synchronizing" as const },
    ],
    [
      "connected with empty shell",
      { phase: "connected" as const, shellStatus: "empty" as const, hasSnapshot: false },
    ],
    [
      "enabled but unsupported",
      {
        phase: "connected" as const,
        shellStatus: "live" as const,
        unsupportedReason: "Server update required",
      },
    ],
  ])("returns false when another enabled machine is %s", (_label, remoteOverrides) => {
    const registry = makeProductionRegistry([
      {
        environmentId: LOCAL,
        threads: [makeV2ThreadShell("local-ready")],
      },
      {
        environmentId: REMOTE,
        threads: [makeV2ThreadShell("remote-ready")],
        ...remoteOverrides,
      },
    ]);
    try {
      expect(registry.get(allAgentsClearAtom)).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  it("returns false while the catalog is not ready or primary discovery has not landed", () => {
    const unready = makeProductionRegistry(
      [{ environmentId: LOCAL, threads: [makeV2ThreadShell("local-ready")] }],
      false,
    );
    const missingPrimary = makeProductionRegistry([
      { environmentId: REMOTE, threads: [makeV2ThreadShell("remote-ready")] },
    ]);
    try {
      expect(unready.get(allAgentsClearAtom)).toBe(false);
      expect(missingPrimary.get(allAgentsClearAtom)).toBe(false);
    } finally {
      unready.dispose();
      missingPrimary.dispose();
    }
  });

  it("returns true when all enabled machines are connected with live shells and all active threads are ready", () => {
    const registry = makeProductionRegistry([
      {
        environmentId: LOCAL,
        threads: [
          makeV2ThreadShell("local-ready"),
          makeV2ThreadShell("local-hidden-ready", { tags: ["background"] }),
        ],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          hideTaggedThreads: true,
          hiddenThreadTags: ["background"],
        },
      },
      {
        environmentId: REMOTE,
        threads: [makeV2ThreadShell("remote-idle", { latestRunId: null, status: "idle" })],
      },
    ]);
    try {
      expect(registry.get(allAgentsClearAtom)).toBe(true);
    } finally {
      registry.dispose();
    }
  });
});
