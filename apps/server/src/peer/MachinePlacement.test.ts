// @effect-diagnostics nodeBuiltinImport:off - holds a landing lock the way the landing script does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";

import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { countWaitForTurn } from "@t3tools/shared/landingMetrics";
import { EnvironmentId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
  OrchestratorMcpMachineCapacity,
  type OrchestratorMcpProviderCapability,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { landingCheckoutsRoot } from "@t3tools/shared/machineCheckPolicy";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import {
  type ActiveTurnWorkspace,
  type ProjectionOpenCommandTask,
  ProjectionStoreThreadNotFoundError,
} from "../orchestration-v2/ProjectionStore.ts";
import { recordSyncDiskCalls } from "../testUtils/syncDiskCalls.ts";
import * as MachinePlacement from "./MachinePlacement.ts";
import { machineCheckTestHome, withIsolatedMachineChecks } from "./MachinePlacement.testkit.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
import { isCheckOrTestCommand } from "./ThreadIntent.ts";

const lockProbe = vi.hoisted(() => ({
  held: undefined as (() => void) | undefined,
  stopped: 0,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  /** Stands in for a probe whose disk never answers while a test holds it. */
  class HoldableWorker extends actual.Worker {
    constructor(source: string | URL, options?: NodeWorkerThreads.WorkerOptions) {
      super(lockProbe.held ? "setInterval(() => {}, 1e6)" : source, options);
      lockProbe.held?.();
    }
    override terminate() {
      lockProbe.stopped++;
      return super.terminate();
    }
  }
  return { ...actual, Worker: HoldableWorker };
});

const GIB = 1024 ** 3;
const LOCAL_ENV_ID = EnvironmentId.make("env:local");
const PEER_A_ID = EnvironmentId.make("env:peer-a");
const PEER_B_ID = EnvironmentId.make("env:peer-b");
const PEER_C_ID = EnvironmentId.make("env:peer-c");
const PARENT_PROJECT_ID = ProjectId.make("project:codeship");

const REPO_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/pingdotgg/t3code",
  locator: {
    source: "git-remote",
    remoteName: "upstream",
    remoteUrl: "https://github.com/pingdotgg/t3code.git",
  },
  origin: {
    canonicalKey: "github.com/gigazoro/codeship",
    displayName: "GigaZoro/CodeShip",
  },
};

const OTHER_REPO_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/gigazoro/other-repo",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/gigazoro/other-repo.git",
  },
};

function makeCapacity(
  overrides: Partial<OrchestratorMcpMachineCapacity> = {},
): OrchestratorMcpMachineCapacity {
  return {
    loadAverage1m: 1,
    cpuCores: 8,
    loadPerCore: 0.125,
    activeThreads: 1,
    activeLandingCommands: 0,
    checkSlots: 4,
    freeCheckSlots: 4,
    availableMemoryBytes: 24 * GIB,
    totalMemoryBytes: 32 * GIB,
    memoryShort: false,
    activeImplementationThreadsByRepo: {},
    ...overrides,
  };
}

function makeProvider(
  overrides: Partial<OrchestratorMcpProviderCapability> = {},
): OrchestratorMcpProviderCapability {
  return {
    providerInstanceId: ProviderInstanceId.make("codex"),
    driverKind: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    models: [{ id: "gpt-5.4" }],
    canRunChildTask: true,
    canRunCrossProviderChildTask: true,
    constraints: [],
    ...overrides,
  };
}

function makeCapabilities(
  input: {
    readonly capacity?: OrchestratorMcpMachineCapacity;
    readonly providers?: ReadonlyArray<OrchestratorMcpProviderCapability>;
  } = {},
): OrchestratorMcpCapabilitiesResult {
  return {
    parentThreadId: null,
    inheritedProviderInstanceId: null,
    inheritedModel: null,
    inheritedOptions: [],
    runtimeMode: "full-access",
    interactionMode: "default",
    providers: [...(input.providers ?? [makeProvider()])],
    ...(input.capacity === undefined ? {} : { capacity: input.capacity }),
    features: {
      appOwnedSubagents: true,
      asyncPolling: true,
      cancellation: true,
      batchThreadCreation: true,
      threadManagement: true,
      incrementalThreadRead: true,
      scheduledTasks: true,
      maxBatchThreads: 20,
    },
  };
}

function makeLink(
  environmentId: EnvironmentId,
  overrides: Partial<PeerLinkSummary> = {},
): PeerLinkSummary {
  return {
    environmentId,
    label: environmentId,
    urls: ["https://peer.example.test"],
    access: "full-access",
    status: "reachable",
    lastReachedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
    lastError: null,
    linkedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
    expiresAt: DateTime.makeUnsafe("2027-11-28T00:00:00Z"),
    ...overrides,
  };
}

function makeScope(overrides: Partial<McpInvocationScope> = {}): McpInvocationScope {
  return {
    environmentId: LOCAL_ENV_ID,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
    requestNamespace: "test-ns",
    thread: {
      threadId: ThreadId.make("thread:parent"),
      providerSessionId: "session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    ...overrides,
  };
}

function makeDelegateInput(
  overrides: Partial<OrchestratorMcpDelegateTaskInput> = {},
): OrchestratorMcpDelegateTaskInput {
  return {
    task: "Implement feature",
    role: "implementation",
    isolation: "worktree",
    ...overrides,
  };
}

function makeProject(id: ProjectId, repositoryIdentity: RepositoryIdentity | null): Project {
  return {
    id,
    title: id,
    workspaceRoot: `/workspace/${id}`,
    repositoryIdentity,
    faviconPath: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-11-28T00:00:00Z",
    updatedAt: "2026-11-28T00:00:00Z",
    deletedAt: null,
  };
}

describe("MachinePlacement.selectLeastLoadedMachine", () => {
  it("prefers healthy memory over memoryShort regardless of CPU load or slots", () => {
    const picked = MachinePlacement.selectLeastLoadedMachine([
      {
        environmentId: "local",
        capacity: makeCapacity({
          memoryShort: true,
          loadPerCore: 0,
          activeThreads: 0,
          freeCheckSlots: 4,
        }),
      },
      {
        environmentId: PEER_A_ID,
        capacity: makeCapacity({
          memoryShort: false,
          loadPerCore: 2.5,
          activeThreads: 8,
          freeCheckSlots: 0,
        }),
      },
    ]);
    assert.equal(picked?.environmentId, PEER_A_ID);
  });

  it("prefers candidates with freeCheckSlots > 0 before saturated ones", () => {
    const picked = MachinePlacement.selectLeastLoadedMachine([
      {
        environmentId: "local",
        capacity: makeCapacity({
          freeCheckSlots: 0,
          activeLandingCommands: 4,
          checkSlots: 4,
          loadPerCore: 0.1,
        }),
      },
      {
        environmentId: PEER_A_ID,
        capacity: makeCapacity({
          freeCheckSlots: 1,
          activeLandingCommands: 1,
          checkSlots: 2,
          loadPerCore: 1.5,
        }),
      },
    ]);
    assert.equal(picked?.environmentId, PEER_A_ID);
  });

  it("ranks by lower effective load pressure including Windows loadPerCore=0", () => {
    const picked = MachinePlacement.selectLeastLoadedMachine([
      {
        environmentId: "local",
        capacity: makeCapacity({
          loadAverage1m: 0,
          loadPerCore: 0,
          activeThreads: 4,
          activeLandingCommands: 1,
          checkSlots: 2,
          freeCheckSlots: 1,
        }),
      },
      {
        environmentId: PEER_A_ID,
        capacity: makeCapacity({
          loadAverage1m: 0,
          loadPerCore: 0,
          activeThreads: 1,
          activeLandingCommands: 0,
          checkSlots: 2,
          freeCheckSlots: 2,
        }),
      },
    ]);
    assert.equal(picked?.environmentId, PEER_A_ID);

    const byCpuLoad = MachinePlacement.selectLeastLoadedMachine([
      {
        environmentId: "local",
        capacity: makeCapacity({ activeThreads: 1, checkSlots: 4, loadPerCore: 0.9 }),
      },
      {
        environmentId: PEER_B_ID,
        capacity: makeCapacity({ activeThreads: 1, checkSlots: 4, loadPerCore: 0.2 }),
      },
    ]);
    assert.equal(byCpuLoad?.environmentId, PEER_B_ID);
  });

  it("breaks ties deterministically: local wins over remote, then lexicographical environmentId", () => {
    const shared = makeCapacity({ activeThreads: 2, checkSlots: 4, loadPerCore: 0.25 });
    // Even though "env:aaa" sorts before "local", local wins equal-score ties.
    const localTie = MachinePlacement.selectLeastLoadedMachine([
      { environmentId: EnvironmentId.make("env:aaa"), capacity: shared },
      { environmentId: "local", capacity: shared },
    ]);
    assert.equal(localTie?.environmentId, "local");

    const remoteTie = MachinePlacement.selectLeastLoadedMachine([
      { environmentId: PEER_B_ID, capacity: shared },
      { environmentId: PEER_A_ID, capacity: shared },
    ]);
    assert.equal(remoteTie?.environmentId, PEER_A_ID);
  });
});

const DEFAULT_INHERITED_INSTANCE = ProviderInstanceId.make("codex");
const DEFAULT_INHERITED_MODEL = "gpt-5.4";

function makeGit(
  execute: MachinePlacement.ResolveAutomaticPlacementInput["git"]["execute"] = () =>
    Effect.succeed({
      exitCode: 0 as never,
      stdout: "  origin/main\n",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    }),
): MachinePlacement.ResolveAutomaticPlacementInput["git"] {
  return { execute };
}

describe("MachinePlacement.readLocalCapacity", () => {
  it.effect(
    "deduplicates active+landing threads, excludes archived/deleted threads from activeThreads and repo map, excludes plan/review/research/brainstorm from repo map unless still landing, and ranks Windows by its measured CPU use",
    () =>
      Effect.gen(function* () {
        const implBoth = ThreadId.make("thread:impl-both");
        const implLandingOnly = ThreadId.make("thread:impl-landing-only");
        const planThread = ThreadId.make("thread:plan");
        const reviewThread = ThreadId.make("thread:review");
        const researchThread = ThreadId.make("thread:research");
        const brainstormThread = ThreadId.make("thread:brainstorm");
        const switchedMidLanding = ThreadId.make("thread:switched-mid-landing");
        const archivedActiveThread = ThreadId.make("thread:archived-active");
        const deletedActiveThread = ThreadId.make("thread:deleted-active");
        const archivedCommandThread = ThreadId.make("thread:archived-cmd");

        const activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace> = [
          { threadId: implBoth, projectId: PARENT_PROJECT_ID, worktreePath: "/wt/1" },
          { threadId: planThread, projectId: PARENT_PROJECT_ID, worktreePath: "/wt/2" },
          { threadId: reviewThread, projectId: PARENT_PROJECT_ID, worktreePath: "/wt/3" },
          { threadId: researchThread, projectId: PARENT_PROJECT_ID, worktreePath: "/wt/4" },
          { threadId: brainstormThread, projectId: PARENT_PROJECT_ID, worktreePath: "/wt/7" },
          { threadId: archivedActiveThread, projectId: PARENT_PROJECT_ID, worktreePath: "/wt/5" },
          { threadId: deletedActiveThread, projectId: PARENT_PROJECT_ID, worktreePath: "/wt/6" },
        ];
        const openCommands: ReadonlyArray<ProjectionOpenCommandTask> = [
          {
            parentThreadId: implBoth,
            taskId: NodeId.make("cmd:1"),
            threadTitle: "Impl 1",
            threadClosed: null,
            label: "land",
            command: "node .github/scripts/landing-turn.cjs land",
            cwd: `/workspace/${PARENT_PROJECT_ID}`,
          },
          {
            parentThreadId: implLandingOnly,
            taskId: NodeId.make("cmd:2"),
            threadTitle: "Impl 2",
            threadClosed: null,
            label: "check",
            command: "vp run check:changed origin/main",
            cwd: `/workspace/${PARENT_PROJECT_ID}`,
          },
          {
            parentThreadId: implBoth,
            taskId: NodeId.make("cmd:3"),
            threadTitle: "Impl 1",
            threadClosed: null,
            label: "unit",
            command: "vp test run scripts/check-changed.test.ts",
            cwd: `/workspace/${PARENT_PROJECT_ID}`,
          },
          {
            parentThreadId: reviewThread,
            taskId: NodeId.make("cmd:6"),
            threadTitle: "Review",
            threadClosed: null,
            label: "read",
            command: "cat .github/scripts/landing-turn.cjs",
            cwd: `/workspace/${PARENT_PROJECT_ID}`,
          },
          {
            parentThreadId: switchedMidLanding,
            taskId: NodeId.make("cmd:5"),
            threadTitle: "Switched",
            threadClosed: null,
            label: "land",
            command: "node .github/scripts/landing-turn.cjs land",
            cwd: `/workspace/${PARENT_PROJECT_ID}`,
          },
          {
            parentThreadId: archivedCommandThread,
            taskId: NodeId.make("cmd:4"),
            threadTitle: "Archived",
            threadClosed: "archived",
            label: "land",
            command: "node .github/scripts/landing-turn.cjs land",
            cwd: `/workspace/${PARENT_PROJECT_ID}`,
          },
        ];
        const threads = new Map<ThreadId, OrchestrationV2AppThread>([
          [
            implBoth,
            {
              projectId: PARENT_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            implLandingOnly,
            {
              projectId: PARENT_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            planThread,
            {
              projectId: PARENT_PROJECT_ID,
              interactionMode: "plan",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            reviewThread,
            {
              projectId: PARENT_PROJECT_ID,
              interactionMode: "default",
              reviewAssignment: { handle: "review-1" },
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            researchThread,
            {
              projectId: PARENT_PROJECT_ID,
              interactionMode: "default",
              tags: ["Research"],
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          ...[brainstormThread, switchedMidLanding].map(
            (threadId) =>
              [
                threadId,
                {
                  projectId: PARENT_PROJECT_ID,
                  interactionMode: "default",
                  tags: ["Brainstorm"],
                  archivedAt: null,
                } as unknown as OrchestrationV2AppThread,
              ] as const,
          ),
          [
            archivedActiveThread,
            {
              projectId: PARENT_PROJECT_ID,
              interactionMode: "default",
              archivedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
            } as unknown as OrchestrationV2AppThread,
          ],
        ]);
        const hostSnapshot: HostResourcesSnapshot = {
          sampledAt: 1_000,
          cpuUtilization: 0.4,
          cpuCount: 16,
          availableMemoryBytes: 24 * GIB,
          totalMemoryBytes: 64 * GIB,
          loadAverage: null,
        };

        const capacity = yield* MachinePlacement.readLocalCapacity({
          hostResources: Option.some({ read: Effect.succeed(hostSnapshot) }),
          memoryAdmission: { shortage: Effect.succeed(null) },
          projections: Option.some({
            getActiveTurnWorkspaces: () => Effect.succeed(activeWorkspaces),
            getOpenCommandTasks: Effect.succeed(openCommands),
            getRepoCapacityWorktrees: () => Effect.succeed([]),
            getThread: (threadId) => {
              const found = threads.get(threadId);
              return found === undefined
                ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
                : Effect.succeed(found);
            },
          }),
          projects: {
            getWithRepositoryIdentity: (projectId) =>
              Effect.succeed(
                projectId === PARENT_PROJECT_ID
                  ? Option.some(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY))
                  : Option.none(),
              ),
          },
        }).pipe(withIsolatedMachineChecks);

        // Windows has no load average: 40% of 16 cores is 6.4 busy cores, not an idle machine.
        assert.closeTo(capacity.loadAverage1m, 6.4, 1e-9);
        assert.equal(capacity.cpuCores, 16);
        assert.closeTo(capacity.loadPerCore, 0.4, 1e-9);
        // 5 live active turn threads + 2 landing-only threads (archived + deleted excluded)
        assert.equal(capacity.activeThreads, 7);
        assert.equal(capacity.activeLandingCommands, 2);
        // The default warm-checkout limit is two per clone, even on a large host.
        assert.equal(capacity.checkSlots, 2);
        assert.equal(capacity.freeCheckSlots, 0);
        assert.equal(capacity.availableMemoryBytes, 24 * GIB);
        assert.equal(capacity.totalMemoryBytes, 64 * GIB);
        assert.equal(capacity.memoryShort, false);
        // Live implementation threads count, and so does a passive thread still landing (archived,
        // deleted, plan, review, research and brainstorm excluded).
        assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
          "github.com/gigazoro/codeship": 3,
          "github.com/pingdotgg/t3code": 3,
        });
      }),
  );

  it.effect(
    "guards non-finite cpuCount and falls back to OS metrics when HostResources and ProjectionStoreV2 are absent",
    () =>
      Effect.gen(function* () {
        const nonFiniteCapacity = yield* MachinePlacement.readLocalCapacity({
          hostResources: Option.some({
            read: Effect.succeed({
              sampledAt: 1_000,
              cpuUtilization: 0,
              cpuCount: Number.NaN,
              availableMemoryBytes: 16 * GIB,
              totalMemoryBytes: 32 * GIB,
              loadAverage: [Number.NaN, 0, 0] as const,
            }),
          }),
          memoryAdmission: { shortage: Effect.succeed(null) },
          projections: Option.none(),
          projects: {
            getWithRepositoryIdentity: () => Effect.die("unused"),
          },
        }).pipe(withIsolatedMachineChecks);
        assert.equal(nonFiniteCapacity.cpuCores, 0);
        assert.equal(nonFiniteCapacity.loadAverage1m, 0);
        assert.equal(nonFiniteCapacity.checkSlots, 2);

        const capacity = yield* MachinePlacement.readLocalCapacity({
          hostResources: Option.none(),
          memoryAdmission: {
            shortage: Effect.succeed({
              kind: "available",
              totalBytes: 16 * GIB,
              availableBytes: 1 * GIB,
              reserveBytes: 4 * GIB,
            }),
          },
          projections: Option.none(),
          projects: {
            getWithRepositoryIdentity: () =>
              Effect.die("should not be called when no active threads"),
          },
        }).pipe(withIsolatedMachineChecks);
        assert.isTrue(capacity.cpuCores >= 0);
        assert.isTrue(capacity.checkSlots >= 1);
        assert.equal(capacity.activeThreads, 0);
        assert.equal(capacity.activeLandingCommands, 0);
        assert.equal(capacity.memoryShort, true);
        assert.deepEqual(capacity.activeImplementationThreadsByRepo, {});
      }),
  );

  it.effect("publishes the fleet policy and closes its free slots below the memory floor", () =>
    Effect.gen(function* () {
      const { home, write } = yield* machineCheckTestHome;
      yield* write("fleet.json", {
        machines: { Laptop: { os: "macos", category: "personal-dev", aliases: ["workstation"] } },
      });
      yield* write("machine-config.json", {
        machines: {
          Laptop: {
            check_slots: {
              slots: 3,
              nice: 10,
              max_workers: 4,
              min_available_memory_gib: 8,
              workloads: ["node", "ts", "vitest", "agent-config"],
            },
          },
        },
      });

      // The decoded fields are the input to agent-config's tools/check-placement.mjs.
      const decode = Schema.decodeUnknownEffect(OrchestratorMcpMachineCapacity);
      for (const [availableMemoryBytes, memoryShort] of [
        [8 * GIB, false],
        [8 * GIB - 1, true],
      ] as const) {
        const capacity = yield* decode(
          yield* MachinePlacement.readLocalCapacity({
            hostResources: Option.some({
              read: Effect.succeed({
                sampledAt: 1_000,
                cpuUtilization: 0,
                cpuCount: 12,
                availableMemoryBytes,
                totalMemoryBytes: 24 * GIB,
                loadAverage: null,
              }),
            }),
            memoryAdmission: { shortage: Effect.succeed(null) },
            projections: Option.none(),
            projects: { getWithRepositoryIdentity: () => Effect.die("unused") },
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Hostname, "WORKSTATION.local"),
            Effect.provideService(HostProcess.Environment, { T3_LANDING_WARM_CHECKOUTS: "9" }),
          ),
        );
        assert.deepEqual(
          {
            availableMemoryBytes: capacity.availableMemoryBytes,
            memoryShort: capacity.memoryShort,
            activeLandingCommands: capacity.activeLandingCommands,
            checkSlots: capacity.checkSlots,
            freeCheckSlots: capacity.freeCheckSlots,
          },
          {
            availableMemoryBytes,
            memoryShort,
            activeLandingCommands: 0,
            checkSlots: 3,
            freeCheckSlots: memoryShort ? 0 : 3,
          },
        );
      }
    }),
  );

  it.effect("counts the held landing checkouts without waiting for the disk", () =>
    Effect.gen(function* () {
      const { home, write } = yield* machineCheckTestHome;
      yield* write("fleet.json", { machines: { Laptop: { os: "windows" } } });
      const env = { XDG_CACHE_HOME: home, T3_LANDING_WARM_CHECKOUTS: "4" };
      const clone = NodePath.join(
        landingCheckoutsRoot(home, env, yield* HostProcess.Platform),
        "0123456789abcdef",
      );
      NodeFS.mkdirSync(clone, { recursive: true });
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          new NodeSqlite.DatabaseSync(NodePath.join(clone, "1.lock")).close();
          const held = new NodeSqlite.DatabaseSync(NodePath.join(clone, "0.lock"));
          held.exec("BEGIN EXCLUSIVE");
          return held;
        }),
        (held) => Effect.sync(() => held.close()),
      );
      const calls = yield* recordSyncDiskCalls(home);

      const capacity = yield* MachinePlacement.readLocalCapacity({
        hostResources: Option.none(),
        memoryAdmission: { shortage: Effect.succeed(null) },
        projections: Option.none(),
        projects: { getWithRepositoryIdentity: () => Effect.die("unused") },
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Hostname, "laptop"),
        Effect.provideService(HostProcess.Environment, env),
      );

      assert.deepEqual(
        { calls, busy: capacity.activeLandingCommands, slots: capacity.checkSlots },
        { calls: [], busy: 1, slots: 4 },
      );
    }),
  );

  it.effect("counts every check slot as busy when the disk never answers the landing count", () =>
    Effect.gen(function* () {
      const { home, write } = yield* machineCheckTestHome;
      yield* write("fleet.json", { machines: { Laptop: { os: "windows" } } });
      const env = { XDG_CACHE_HOME: home, T3_LANDING_WARM_CHECKOUTS: "4" };
      const clone = NodePath.join(
        landingCheckoutsRoot(home, env, yield* HostProcess.Platform),
        "0123456789abcdef",
      );
      NodeFS.mkdirSync(clone, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(clone, "0.lock"), "");
      const probing = yield* Deferred.make<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          lockProbe.stopped = 0;
          lockProbe.held = () => Deferred.doneUnsafe(probing, Effect.void);
        }),
        () =>
          Effect.sync(() => {
            lockProbe.held = undefined;
          }),
      );

      const reading = yield* MachinePlacement.readLocalCapacity({
        hostResources: Option.none(),
        memoryAdmission: { shortage: Effect.succeed(null) },
        projections: Option.none(),
        projects: { getWithRepositoryIdentity: () => Effect.die("unused") },
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Hostname, "laptop"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(probing);
      yield* TestClock.adjust("10 seconds");

      const capacity = yield* Fiber.join(reading);
      assert.deepEqual(
        {
          busy: capacity.activeLandingCommands,
          free: capacity.freeCheckSlots,
          stopped: lockProbe.stopped,
        },
        { busy: 4, free: 0, stopped: 1 },
      );
    }),
  );

  it.effect("publishes the cap tuner's per-repository caps and landing waits", () =>
    Effect.gen(function* () {
      const published = {
        repoImplementationCapByRepo: { "github.com/example/repo": 6, "example/repo": 6 },
        repoCapDecisionByRepo: {
          "github.com/example/repo": { cap: 6, decidedDate: "2026-11-29" },
        },
        landingWaitForTurnByRepo: {
          "github.com/example/repo": {
            date: "2026-11-29",
            ...countWaitForTurn([90_000, 90_000, 90_000]),
          },
        },
      };
      const capacity = yield* MachinePlacement.readLocalCapacity({
        hostResources: Option.none(),
        memoryAdmission: { shortage: Effect.succeed(null) },
        projections: Option.none(),
        projects: { getWithRepositoryIdentity: () => Effect.die("unused") },
        repoCapTuner: Option.some({ published: Effect.succeed(published) }),
      }).pipe(withIsolatedMachineChecks);
      assert.deepEqual(capacity.repoImplementationCapByRepo, published.repoImplementationCapByRepo);
      assert.deepEqual(capacity.landingWaitForTurnByRepo, published.landingWaitForTurnByRepo);
      assert.deepEqual(capacity.repoCapDecisionByRepo, published.repoCapDecisionByRepo);
    }),
  );
});

describe("MachinePlacement.readLocalCapacity counts each slot under its checkout's repository", () => {
  const POLYBOT_PROJECT_ID = ProjectId.make("project:polybot");
  const POLYBOT_IDENTITY: RepositoryIdentity = {
    canonicalKey: "dev.azure.com/acme/polybot",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://dev.azure.com/acme/polybot",
    },
  };
  const AGENT_CONFIG_IDENTITY: RepositoryIdentity = {
    canonicalKey: "dev.azure.com/acme/agent-config",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://dev.azure.com/acme/agent-config",
    },
  };
  const FORECASTING_IDENTITY: RepositoryIdentity = {
    canonicalKey: "dev.azure.com/acme/forecasting-research",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://dev.azure.com/acme/forecasting-research",
    },
  };
  const AZURE_ON_PORT_IDENTITY: RepositoryIdentity = {
    canonicalKey: "dev.azure.com/acme/proj/_git/served",
    provider: SourceControlProviderKind.make("azure-devops"),
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://dev.azure.com:8443/acme/proj/_git/served",
    },
  };
  const CODESHIP_KEYS = ["github.com/gigazoro/codeship", "github.com/pingdotgg/t3code"];
  const LAND = "node .github/scripts/landing-turn.cjs land";
  // A clone of the fork with no upstream remote answers only to the fork's key.
  const FORK_ONLY_IDENTITY: RepositoryIdentity = {
    canonicalKey: "github.com/gigazoro/codeship",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/gigazoro/codeship.git",
    },
  };
  // A clone of upstream with no fork remote answers only to upstream's key.
  const UPSTREAM_ONLY_IDENTITY: RepositoryIdentity = {
    canonicalKey: "github.com/pingdotgg/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/pingdotgg/t3code.git",
    },
  };
  const PROJECT_IDENTITIES = new Map<ProjectId, RepositoryIdentity>([
    [PARENT_PROJECT_ID, REPO_IDENTITY],
    [POLYBOT_PROJECT_ID, POLYBOT_IDENTITY],
  ]);
  // A path resolves by prefix, so a sibling worktree or a command's subfolder finds its repository.
  const CHECKOUTS: ReadonlyArray<readonly [string, RepositoryIdentity | "fail"]> = [
    ["/wt/codeship", REPO_IDENTITY],
    ["/wt/other", OTHER_REPO_IDENTITY],
    ["/checkouts/agent-config", AGENT_CONFIG_IDENTITY],
    ["/checkouts/forecasting-research", FORECASTING_IDENTITY],
    ["/checkouts/broken", "fail"],
    ["/checkouts/azure-on-port", AZURE_ON_PORT_IDENTITY],
    ["/checkouts/codeship-fork-only", FORK_ONLY_IDENTITY],
    ["/checkouts/t3code-upstream-only", UPSTREAM_ONLY_IDENTITY],
    [`/workspace/${PARENT_PROJECT_ID}`, REPO_IDENTITY],
    [`/workspace/${POLYBOT_PROJECT_ID}`, POLYBOT_IDENTITY],
  ];

  const slotDeps: MachinePlacement.SlotRepositoryDeps = {
    projects: {
      getWithRepositoryIdentity: (projectId) =>
        Effect.succeed(
          Option.fromUndefinedOr(PROJECT_IDENTITIES.get(projectId)).pipe(
            Option.map((identity) => makeProject(projectId, identity)),
          ),
        ),
    },
    readRepositoryIdentity: (path) => {
      const found = CHECKOUTS.find(([root]) => path.startsWith(root))?.[1];
      return found === "fail"
        ? Effect.fail(new Error("git failed") as never)
        : Effect.succeed(found ?? null);
    },
  };

  it.effect("keeps the capacity root when the checkout has no repository identity", () =>
    Effect.gen(function* () {
      const [repo] = yield* MachinePlacement.makeSlotRepositoryResolver(
        slotDeps,
        [],
      ).repositoriesOf({
        id: ThreadId.make("thread:local"),
        projectId: PARENT_PROJECT_ID,
        worktreePath: "/checkout/no-remote",
      });
      assert.equal(repo?.workspaceRoot, `/workspace/${PARENT_PROJECT_ID}`);
    }),
  );

  interface FixtureThread {
    readonly name: string;
    readonly projectId?: ProjectId;
    readonly worktreePath?: string | null;
    readonly parent?: string;
    readonly fork?: "side" | "listed";
    readonly archived?: boolean;
    readonly interactionMode?: "plan";
    readonly tags?: ReadonlyArray<string>;
    readonly turning?: boolean;
    readonly commands?: ReadonlyArray<{ readonly command: string; readonly cwd: string }>;
    /** Checkouts of its active run's commands, ended or not. */
    readonly turnCommands?: ReadonlyArray<string>;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
    /** Its turn only waits on another thread: a `t3_thread_wait` or a `delegate_task` wait. */
    readonly blocked?: boolean;
    /** What starts its worktree again while it is idle. */
    readonly wakeReason?: "active delegate" | "usage limit" | "watched pull request";
    /** What the check of its worktree finds while nothing would start it. */
    readonly idleWork?: string;
  }

  const read = (input: {
    readonly threads: ReadonlyArray<FixtureThread>;
    readonly onWaitRead?: (threadId: ThreadId) => void;
    readonly awaitingLanding?: ReadonlyArray<string>;
    readonly wake?: string;
    readonly wakeCheckout?: string;
    readonly wakeLeavesPassiveIntent?: boolean;
    readonly target?: ReadonlyArray<string>;
  }) => {
    const idOf = (name: string) => ThreadId.make(`thread:${name}`);
    const threads = new Map(
      input.threads.map((fixture) => [
        idOf(fixture.name),
        {
          id: idOf(fixture.name),
          title: fixture.name,
          projectId: fixture.projectId ?? PARENT_PROJECT_ID,
          interactionMode: fixture.interactionMode ?? "default",
          archivedAt: fixture.archived ? DateTime.makeUnsafe(0) : null,
          deletedAt: null,
          worktreePath: fixture.worktreePath ?? null,
          tags: fixture.tags ?? [],
          pullRequests: fixture.pullRequests ?? [],
          lineage: {
            rootThreadId: idOf(fixture.parent ?? fixture.name),
            parentThreadId: fixture.parent === undefined ? null : idOf(fixture.parent),
            relationshipToParent:
              fixture.parent === undefined ? null : fixture.fork ? "fork" : "subagent",
            sideChat: fixture.fork === "side",
          },
        } as unknown as OrchestrationV2AppThread,
      ]),
    );
    const activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace> = input.threads
      .filter((fixture) => fixture.turning !== false)
      .map((fixture) => ({
        threadId: idOf(fixture.name),
        projectId: fixture.projectId ?? PARENT_PROJECT_ID,
        worktreePath: fixture.worktreePath ?? null,
      }));
    const openCommands: ReadonlyArray<ProjectionOpenCommandTask> = input.threads.flatMap(
      (fixture) =>
        (fixture.commands ?? []).map((command, index) => ({
          parentThreadId: idOf(fixture.name),
          taskId: NodeId.make(`cmd:${fixture.name}:${index}`),
          threadTitle: fixture.name,
          threadClosed: null,
          label: null,
          command: command.command,
          cwd: command.cwd,
        })),
    );
    return MachinePlacement.readLocalCapacityWithUnits({
      hostResources: Option.none(),
      memoryAdmission: { shortage: Effect.succeed(null) },
      projections: Option.some({
        getActiveTurnWorkspaces: () => Effect.succeed(activeWorkspaces),
        getOpenCommandTasks: Effect.succeed(openCommands),
        getTurnCommandCheckouts: () =>
          Effect.succeed(
            input.threads.flatMap((fixture) =>
              (fixture.turnCommands ?? []).map((cwd) => ({ threadId: idOf(fixture.name), cwd })),
            ),
          ),
        getRepoCapacityWorktrees: () =>
          Effect.succeed(
            input.threads.flatMap((fixture) =>
              fixture.wakeReason === undefined && fixture.idleWork === undefined
                ? []
                : [
                    {
                      threadId: idOf(fixture.name),
                      projectId: fixture.projectId ?? PARENT_PROJECT_ID,
                      revision: "r1",
                      wakeReason: fixture.wakeReason ?? null,
                    },
                  ],
            ),
          ),
        getThreadsAwaitingLanding: Effect.succeed((input.awaitingLanding ?? []).map(idOf)),
        getThread: (threadId) => {
          const found = threads.get(threadId);
          return found === undefined
            ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
            : Effect.succeed(found);
        },
        isBlockedOnThreadWait: (threadId) =>
          Effect.sync(() => {
            input.onWaitRead?.(threadId);
            return (
              input.threads.find((fixture) => idOf(fixture.name) === threadId)?.blocked === true
            );
          }),
      }),
      ...slotDeps,
      worktreeCapacity: {
        read: ({ threadId }) =>
          Effect.succeed(
            input.threads.find((fixture) => idOf(fixture.name) === threadId)?.idleWork ?? null,
          ),
      },
      ...(input.wake === undefined ? {} : { wakeThreadId: idOf(input.wake) }),
      ...(input.wakeCheckout === undefined ? {} : { wakeCheckoutPath: input.wakeCheckout }),
      wakeLeavesPassiveIntent: input.wakeLeavesPassiveIntent,
      ...(input.target === undefined ? {} : { targetRepoKeys: input.target }),
    }).pipe(withIsolatedMachineChecks);
  };

  const unitSummary = (units: ReadonlyMap<ThreadId, MachinePlacement.CountedUnit>) =>
    Object.fromEntries(
      [...units].map(([head, unit]) => [
        head,
        {
          children: unit.members.filter((member) => member.threadId !== head).length,
          keys: [...unit.keys].toSorted(),
        },
      ]),
    );

  const holderNames = (
    capacity: OrchestratorMcpMachineCapacity,
    key: string,
  ): ReadonlyArray<string> =>
    (capacity.implementationSlotHoldersByRepo?.[key] ?? [])
      .map((holder) => holder.title)
      .toSorted();

  it.effect(
    "counts local turns without a repository and lends only to their running children",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project:scratch");
        const parent = { name: "parent", projectId, blocked: true };
        const child = { name: "child", projectId, parent: "parent" };
        const idle = { ...child, turning: false, wakeReason: "usage limit" } as const;
        const unrelated = { name: "other", projectId };
        for (const [threads, seats, reads] of [
          [[parent], 1, []],
          [[parent, idle], 1, []],
          [[parent, child], 1, ["thread:parent"]],
          [[parent, unrelated], 2, []],
        ] as const) {
          const inspected: ThreadId[] = [];
          const { capacity } = yield* read({ threads, onWaitRead: (id) => inspected.push(id) });
          assert.equal(capacity.occupiedImplementationSeats, seats);
          assert.deepEqual(capacity.activeImplementationThreadsByRepo, {});
          assert.deepEqual(
            inspected,
            reads.map((id) => ThreadId.make(id)),
          );
        }
      }),
  );

  it.effect(
    "counts a project-root chat landing another repository under that repository, not its project",
    () =>
      Effect.gen(function* () {
        const { capacity } = yield* read({
          threads: [
            {
              name: "codeship-root-landing-agent-config",
              commands: [
                {
                  command: "node tools/land-main.mjs --message 'fix'",
                  cwd: "/checkouts/agent-config/tools",
                },
              ],
              turnCommands: ["/checkouts/agent-config/tools"],
            },
            {
              name: "polybot-governance-forecasting-gate",
              projectId: POLYBOT_PROJECT_ID,
              commands: [{ command: "npm run gate", cwd: "/checkouts/forecasting-research" }],
              turnCommands: ["/checkouts/forecasting-research"],
            },
          ],
        });
        assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
          "dev.azure.com/acme/agent-config": 1,
          "dev.azure.com/acme/forecasting-research": 1,
        });
        assert.deepEqual(holderNames(capacity, "dev.azure.com/acme/forecasting-research"), [
          "polybot-governance-forecasting-gate",
        ]);
        assert.deepEqual(holderNames(capacity, "dev.azure.com/acme/polybot"), []);
      }),
  );

  it.effect("keeps a worktree's slot in its own repository while it checks another one", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          {
            name: "codeship-worktree",
            worktreePath: "/wt/codeship-a",
            commands: [{ command: "vp run check:changed", cwd: "/wt/other-b" }],
          },
        ],
      });
      assert.deepEqual(
        capacity.activeImplementationThreadsByRepo,
        Object.fromEntries(CODESHIP_KEYS.map((key) => [key, 1])),
      );
    }),
  );

  it.effect("counts a worktree of another repository under that repository", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [{ name: "codeship-chat-in-other", worktreePath: "/wt/other-c" }],
      });
      assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
        "github.com/gigazoro/other-repo": 1,
      });
    }),
  );

  it.effect("counts a checkout whose lookup fails under its project's repository", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [{ name: "broken-checkout", worktreePath: "/checkouts/broken/wt" }],
      });
      assert.deepEqual(
        capacity.activeImplementationThreadsByRepo,
        Object.fromEntries(CODESHIP_KEYS.map((key) => [key, 1])),
      );
    }),
  );

  const readyIn = (repository: string): ThreadPullRequestLink => ({
    host: "github.com",
    repository,
    number: 7,
    url: `https://github.com/${repository}/pull/7`,
    source: "agent",
    linkedAt: "2026-12-01T00:00:00.000Z",
    snapshot: {
      state: "open",
      title: "fix",
      headBranch: "fix",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-12-01T00:00:00.000Z",
    },
    stack: null,
  });

  it.effect(
    "releases a child whose watched pull request is submitted in its parent's worktree",
    () =>
      Effect.gen(function* () {
        const { capacity, submittedReleased } = yield* read({
          threads: [
            { name: "settled-parent", worktreePath: "/wt/codeship-parent", turning: false },
            {
              name: "child-with-pull-request",
              parent: "settled-parent",
              worktreePath: "/wt/codeship-parent",
              turning: false,
              wakeReason: "watched pull request",
              idleWork: RepoWorktreeCapacity.SUBMITTED,
              pullRequests: [
                {
                  ...readyIn("GigaZoro/CodeShip"),
                  watch: {
                    startedAt: "2026-12-19T00:00:00Z",
                    headSha: "a".repeat(40),
                    failedChecks: [],
                    passedChecks: [],
                    passed: false,
                    remarksThrough: "2026-12-19T00:00:00Z",
                    remarkIds: [],
                    conflicting: false,
                    wakes: 0,
                  },
                },
              ],
            },
          ],
        });
        assert.deepEqual(holderNames(capacity, CODESHIP_KEYS[0]!), []);
        assert.equal(submittedReleased, 1);
      }),
  );

  it.effect("leaves an idle child's work in its parent's worktree to the parent", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          { name: "settled-parent", worktreePath: "/wt/codeship-parent", turning: false },
          {
            name: "limited-child",
            parent: "settled-parent",
            worktreePath: "/wt/codeship-parent",
            turning: false,
            wakeReason: "usage limit",
          },
          {
            name: "child-in-parent-worktree",
            parent: "settled-parent",
            worktreePath: "/wt/codeship-parent",
            turning: false,
            idleWork: RepoWorktreeCapacity.UNMERGED,
          },
          {
            name: "side-chat",
            parent: "settled-parent",
            fork: "side",
            worktreePath: "/wt/codeship-parent",
            turning: false,
            idleWork: RepoWorktreeCapacity.UNMERGED,
          },
          {
            name: "listed-fork",
            parent: "settled-parent",
            fork: "listed",
            worktreePath: "/wt/codeship-parent",
            turning: false,
            idleWork: RepoWorktreeCapacity.UNMERGED,
          },
          {
            name: "child-in-own-worktree",
            parent: "settled-parent",
            worktreePath: "/wt/codeship-child",
            turning: false,
            idleWork: RepoWorktreeCapacity.UNMERGED,
          },
        ],
      });
      assert.deepEqual(holderNames(capacity, CODESHIP_KEYS[0]!), [
        "child-in-own-worktree",
        "limited-child",
        "listed-fork",
      ]);
    }),
  );

  it.effect("keeps a worker's slot in the checkout of an open chat that cannot hold one", () =>
    Effect.gen(function* () {
      const checkout = {
        worktreePath: "/wt/codeship-parent",
        turning: false,
        idleWork: RepoWorktreeCapacity.UNMERGED,
      };
      const worker = { ...checkout, name: "worker", parent: "coordinator" };
      const settled = { worktreePath: checkout.worktreePath, turning: false };
      for (const passive of [{ interactionMode: "plan" }, { tags: ["research"] }] as const) {
        for (const [threads, holders] of [
          [[{ ...checkout, name: "coordinator", ...passive }, worker], ["worker"]],
          // The settled chat between them holds nothing for either.
          [
            [
              { ...checkout, name: "root", ...passive },
              { ...settled, name: "coordinator", parent: "root" },
              worker,
            ],
            ["worker"],
          ],
          // It lands apart from the implementation chat above the passive one.
          [
            [
              { ...checkout, name: "root" },
              { ...checkout, name: "coordinator", parent: "root", ...passive },
              worker,
            ],
            ["root", "worker"],
          ],
        ] as const) {
          const { capacity } = yield* read({ threads });
          assert.deepEqual(holderNames(capacity, CODESHIP_KEYS[0]!), holders);
          const { wakeHoldsSlot } = yield* read({ threads, wake: "worker", target: CODESHIP_KEYS });
          assert.isTrue(wakeHoldsSlot);
        }
      }
    }),
  );

  it.effect("keeps the slot of a side chat left active when its parent was archived", () =>
    Effect.gen(function* () {
      const worktreePath = "/wt/codeship-parent";
      const { capacity } = yield* read({
        threads: [
          { name: "archived", worktreePath, turning: false, archived: true },
          {
            name: "still-open",
            parent: "archived",
            fork: "side",
            worktreePath,
            turning: false,
            idleWork: RepoWorktreeCapacity.UNMERGED,
          },
        ],
      });
      assert.deepEqual(holderNames(capacity, CODESHIP_KEYS[0]!), ["still-open"]);
    }),
  );

  it.effect("makes a child in another repository head its own unit there", () =>
    Effect.gen(function* () {
      const { capacity, unitsByHead } = yield* read({
        threads: [
          { name: "head", worktreePath: "/wt/codeship-head" },
          { name: "same-repo-child", parent: "head", worktreePath: "/wt/codeship-head" },
          { name: "other-repo-child", parent: "head", worktreePath: "/wt/other-child" },
        ],
      });
      assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
        ...Object.fromEntries(CODESHIP_KEYS.map((key) => [key, 1])),
        "github.com/gigazoro/other-repo": 1,
      });
      assert.deepEqual(unitSummary(unitsByHead), {
        "thread:head": { children: 1, keys: CODESHIP_KEYS },
        "thread:other-repo-child": { children: 0, keys: ["github.com/gigazoro/other-repo"] },
      });
      // Each running member takes a seat of its own.
      assert.equal(capacity.occupiedImplementationSeats, 3);
    }),
  );

  it.effect("keeps a child in its landing chat's unit while it works in a narrower checkout", () =>
    Effect.gen(function* () {
      const { capacity, unitsByHead } = yield* read({
        threads: [
          { name: "lander" },
          {
            name: "narrow-child",
            parent: "lander",
            commands: [{ command: "npm test", cwd: "/checkouts/codeship-fork-only" }],
          },
        ],
      });
      assert.deepEqual(unitSummary(unitsByHead), {
        "thread:lander": { children: 1, keys: CODESHIP_KEYS },
      });
      assert.equal(capacity.occupiedImplementationSeats, 2);
    }),
  );

  it.effect("charges a child moving into a new repository that repository's slot and a seat", () =>
    Effect.gen(function* () {
      const { wake, unitsByHead } = yield* read({
        threads: [{ name: "lander" }, { name: "moving-child", parent: "lander", turning: false }],
        wake: "moving-child",
        wakeCheckout: "/checkouts/agent-config",
        target: ["dev.azure.com/acme/agent-config"],
      });
      assert.deepEqual(wake, { seats: 1, slots: 1 });
      assert.deepEqual(unitSummary(unitsByHead), {
        "thread:lander": { children: 0, keys: CODESHIP_KEYS },
      });
    }),
  );

  it.effect(
    "counts holders of one repository under different keys apart for a target with both",
    () =>
      Effect.gen(function* () {
        const { capacity, targetSlots } = yield* read({
          threads: [
            { name: "fork-only-holder", worktreePath: "/checkouts/codeship-fork-only/a" },
            { name: "upstream-only-holder", worktreePath: "/checkouts/t3code-upstream-only/b" },
          ],
          target: CODESHIP_KEYS,
        });
        assert.deepEqual(
          capacity.activeImplementationThreadsByRepo,
          Object.fromEntries(CODESHIP_KEYS.map((key) => [key, 1])),
        );
        assert.equal(targetSlots, 2);
      }),
  );

  describe("machine seats of a landing unit (AB#11277)", () => {
    const member = (
      threadId: string,
      parentId: string | null,
      work: MachinePlacement.SeatWork,
    ): MachinePlacement.SeatMember => ({
      threadId: ThreadId.make(threadId),
      parentId: parentId === null ? null : ThreadId.make(parentId),
      work,
    });

    it("runs each turn in a seat and a blocked member's seat in a child it delegated", () => {
      const cases: ReadonlyArray<[string, ReadonlyArray<MachinePlacement.SeatMember>, number]> = [
        ["no members", [], 0],
        ["an idle unit", [member("a", null, "idle"), member("b", "a", "idle")], 0],
        [
          "chats waiting for a command or a delegate",
          [member("a", null, "waiting"), member("b", "a", "waiting")],
          0,
        ],
        [
          "a blocked parent of an idle child",
          [member("a", null, "blocked"), member("b", "a", "idle")],
          1,
        ],
        [
          "a blocked parent of a child waiting for its command",
          [member("a", null, "blocked"), member("b", "a", "waiting")],
          1,
        ],
        [
          "a blocked parent of a running and an idle child",
          [member("a", null, "blocked"), member("b", "a", "turn"), member("c", "a", "idle")],
          1,
        ],
        [
          "a chain beside a running sibling",
          [
            member("a", null, "blocked"),
            member("b", "a", "blocked"),
            member("c", "b", "turn"),
            member("d", "a", "turn"),
          ],
          2,
        ],
        [
          "a chain through a child whose turn ended while its delegate runs",
          [member("a", null, "blocked"), member("b", "a", "waiting"), member("c", "b", "turn")],
          1,
        ],
        [
          "a chain cut by an idle child, whose own delegate the parent does not wait on",
          [member("a", null, "blocked"), member("b", "a", "idle"), member("c", "b", "turn")],
          2,
        ],
        [
          "a chain blocked outside the unit",
          [member("a", null, "blocked"), member("b", "a", "blocked")],
          1,
        ],
        [
          "a running parent of a child blocked outside the unit",
          [member("a", null, "turn"), member("b", "a", "blocked")],
          2,
        ],
      ];
      for (const [name, members, seats] of cases) {
        assert.equal(MachinePlacement.unitSeats(members), seats, name);
      }
    });

    const seatsOf = (threads: ReadonlyArray<FixtureThread>) =>
      read({ threads }).pipe(Effect.map(({ capacity }) => capacity.occupiedImplementationSeats));

    it.effect("leaves nine seats free while nine chats only wait for their commands", () =>
      Effect.gen(function* () {
        const { capacity } = yield* read({
          threads: Array.from({ length: 9 }, (_, index) => ({
            name: `waiting-${index}`,
            worktreePath: `/wt/codeship-${index}`,
            turning: false,
            commands: [{ command: "npm test", cwd: `/wt/codeship-${index}` }],
          })),
        });
        // Each still has work of its own in the repository.
        assert.equal(capacity.activeImplementationThreadsByRepo?.[CODESHIP_KEYS[0]!], 9);
        assert.equal(capacity.occupiedImplementationSeats, 0);
        assert.deepEqual(capacity.occupiedSeatsByReason, { turn: 0, command: 0, delegate: 0 });
      }),
    );

    it.effect("keeps repository slots, not seats, for idle work and command waits", () =>
      Effect.gen(function* () {
        const { capacity } = yield* read({
          threads: [
            { name: "writing" },
            { name: "limited", turning: false, wakeReason: "usage limit" },
            {
              name: "waiting",
              turning: false,
              commands: [
                {
                  command: "node tools/machine-test-gate.mjs -- node test",
                  cwd: "/wt/codeship-a",
                },
              ],
            },
          ],
        });
        assert.equal(capacity.activeImplementationThreadsByRepo?.[CODESHIP_KEYS[0]!], 3);
        assert.equal(capacity.occupiedImplementationSeats, 1);
      }),
    );

    it.effect("gives each concurrently running child its own seat", () =>
      Effect.gen(function* () {
        const { capacity } = yield* read({
          threads: [
            { name: "lander" },
            ...["c1", "c2", "c3"].map((name) => ({ name, parent: "lander" })),
          ],
        });
        assert.equal(capacity.occupiedImplementationSeats, 4);
        // The unit still lands once, so it keeps one repository slot.
        assert.deepEqual(
          capacity.activeImplementationThreadsByRepo,
          Object.fromEntries(CODESHIP_KEYS.map((key) => [key, 1])),
        );
      }),
    );

    it.effect("lends a parent's seat to its child while it only waits on another thread", () =>
      Effect.gen(function* () {
        assert.equal(
          yield* seatsOf([
            { name: "lander", blocked: true },
            { name: "c1", parent: "lander" },
          ]),
          1,
        );
        assert.equal(
          yield* seatsOf([
            { name: "lander", blocked: true },
            { name: "c1", parent: "lander" },
            { name: "c2", parent: "lander" },
          ]),
          2,
        );
      }),
    );

    it.effect("keeps a waiting parent's seat when no child of its unit runs here", () =>
      Effect.gen(function* () {
        assert.equal(yield* seatsOf([{ name: "lander", blocked: true }]), 1);
      }),
    );

    it.effect("takes no seat for a parent whose turn ended while its delegate runs", () =>
      Effect.gen(function* () {
        assert.equal(
          yield* seatsOf([
            {
              name: "lander",
              worktreePath: "/wt/codeship-lander",
              turning: false,
              wakeReason: "active delegate",
            },
            { name: "c1", parent: "lander", worktreePath: "/wt/codeship-lander" },
          ]),
          1,
        );
        // Its child runs on another machine, or only reads, so nothing here takes a seat.
        assert.equal(
          yield* seatsOf([
            {
              name: "lander",
              worktreePath: "/wt/codeship-lander",
              turning: false,
              wakeReason: "active delegate",
            },
            {
              name: "reader",
              parent: "lander",
              worktreePath: "/wt/codeship-lander",
              tags: ["research"],
            },
          ]),
          0,
        );
      }),
    );

    it.effect("lends seats down a chain of waiting parents", () =>
      Effect.gen(function* () {
        assert.equal(
          yield* seatsOf([
            { name: "lander", blocked: true },
            { name: "c1", parent: "lander", blocked: true },
            { name: "gc1", parent: "c1" },
          ]),
          1,
        );
      }),
    );

    it.effect("keeps the seat of a child waiting on a thread outside its unit", () =>
      Effect.gen(function* () {
        assert.equal(
          yield* seatsOf([{ name: "lander" }, { name: "c1", parent: "lander", blocked: true }]),
          2,
        );
      }),
    );

    it.effect("keeps idle children to the unit's one seat", () =>
      Effect.gen(function* () {
        assert.equal(
          yield* seatsOf([
            { name: "lander", blocked: true },
            { name: "idle", parent: "lander", turning: false, wakeReason: "usage limit" },
            { name: "c2", parent: "lander" },
          ]),
          1,
        );
      }),
    );

    it.effect("names a waiting parent's reason among the slot holders", () =>
      Effect.gen(function* () {
        const { capacity } = yield* read({
          threads: [
            { name: "lander", blocked: true },
            { name: "c1", parent: "lander" },
          ],
        });
        assert.deepEqual(
          (capacity.implementationSlotHoldersByRepo?.[CODESHIP_KEYS[0]!] ?? [])
            .map((holder) => holder.reason)
            .toSorted(),
          ["active turn", "waiting on another thread"],
        );
      }),
    );

    it.effect("wakes a child of a waiting parent into the parent's seat", () =>
      Effect.gen(function* () {
        const { wake } = yield* read({
          threads: [
            { name: "lander", blocked: true },
            { name: "c1", parent: "lander", turning: false },
          ],
          wake: "c1",
        });
        assert.deepEqual(wake, { seats: 0, slots: 0 });
      }),
    );

    it.effect("wakes a child of a running parent into a seat of its own", () =>
      Effect.gen(function* () {
        const { wake } = yield* read({
          threads: [{ name: "lander" }, { name: "c1", parent: "lander", turning: false }],
          wake: "c1",
        });
        assert.deepEqual(wake, { seats: 1, slots: 0 });
      }),
    );

    const commandInRepository = [{ command: "npm test", cwd: "/wt/codeship-waiting" }];

    it.effect("adds a seat, not a slot, for a wake of a chat waiting for its own command", () =>
      Effect.gen(function* () {
        const { capacity, wake, wakeRunning } = yield* read({
          threads: [
            { name: "other" },
            {
              name: "waiting",
              worktreePath: "/wt/codeship-waiting",
              turning: false,
              commands: commandInRepository,
            },
          ],
          wake: "waiting",
          target: CODESHIP_KEYS,
        });
        assert.equal(capacity.occupiedImplementationSeats, 1);
        assert.deepEqual([wake.seats, wakeRunning], [1, { seats: 1, slots: 0 }]);
      }),
    );

    it.effect("adds a seat for an idle thread it wakes, which holds only a repository slot", () =>
      Effect.gen(function* () {
        const { capacity, wakeRunning } = yield* read({
          threads: [
            { name: "other" },
            {
              name: "idle",
              worktreePath: "/wt/codeship-idle",
              turning: false,
              idleWork: "unmerged commits",
            },
          ],
          wake: "idle",
          target: CODESHIP_KEYS,
        });
        assert.equal(capacity.occupiedImplementationSeats, 1);
        assert.deepEqual(wakeRunning, { seats: 1, slots: 1 });
      }),
    );

    it.effect("adds a seat for a woken parent whether or not its delegate runs here", () =>
      Effect.gen(function* () {
        const parent = {
          name: "lander",
          worktreePath: "/wt/codeship-lander",
          turning: false,
          wakeReason: "active delegate",
        } as const;
        const alone = yield* read({ threads: [parent], wake: "lander" });
        assert.deepEqual([alone.capacity.occupiedImplementationSeats, alone.wake.seats], [0, 1]);
        const lent = yield* read({
          threads: [parent, { name: "c1", parent: "lander" }],
          wake: "lander",
        });
        assert.deepEqual([lent.capacity.occupiedImplementationSeats, lent.wake.seats], [1, 1]);
      }),
    );
  });

  it.effect("takes no slot for an explicit general or test delegate", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          { name: "general", worktreePath: "/wt/codeship-g", tags: ["delegate:general"] },
          { name: "test", worktreePath: "/wt/codeship-t", tags: ["delegate:test"] },
        ],
      });
      assert.deepEqual(capacity.activeImplementationThreadsByRepo, {});
    }),
  );

  it.effect("counts a finished change under the repository it lands in", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [{ name: "finished-other", worktreePath: "/wt/other-f", turning: false }],
        awaitingLanding: ["finished-other"],
      });
      assert.deepEqual(capacity.finishedChangesByRepo, { "github.com/gigazoro/other-repo": 1 });
    }),
  );

  it.effect("counts a clone without an upstream remote only under the fork's key", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          { name: "with-upstream", worktreePath: "/wt/codeship-u" },
          { name: "fork-only", worktreePath: "/checkouts/codeship-fork-only/wt" },
          {
            name: "finished-with-upstream",
            worktreePath: "/wt/codeship-f",
            turning: false,
          },
          {
            name: "finished-fork-only",
            worktreePath: "/checkouts/codeship-fork-only/f",
            turning: false,
          },
        ],
        awaitingLanding: ["finished-with-upstream", "finished-fork-only"],
      });
      assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
        "github.com/gigazoro/codeship": 2,
        "github.com/pingdotgg/t3code": 1,
      });
      assert.deepEqual(holderNames(capacity, "github.com/pingdotgg/t3code"), ["with-upstream"]);
      assert.deepEqual(capacity.finishedChangesByRepo, {
        "github.com/gigazoro/codeship": 2,
        "github.com/pingdotgg/t3code": 1,
      });
    }),
  );

  it.effect("keeps a root chat counted where its turn's commands ran after they end", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [{ name: "root-checked-agent-config", turnCommands: ["/checkouts/agent-config"] }],
      });
      assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
        "dev.azure.com/acme/agent-config": 1,
      });
    }),
  );

  it.effect.each([LAND, `bash -c "${LAND}"`])(
    "counts a root chat's finished change under the repository it lands in with %s",
    (command) =>
      Effect.gen(function* () {
        const { capacity } = yield* read({
          threads: [
            {
              name: "root-lands-agent-config",
              commands: [
                { command, cwd: "/checkouts/agent-config" },
                { command: "vp run check:changed", cwd: "/wt/other-check" },
              ],
            },
          ],
        });
        assert.deepEqual(capacity.finishedChangesByRepo, { "dev.azure.com/acme/agent-config": 1 });
      }),
  );

  it.effect.each([
    "timeout 1.5m vp run check:changed",
    "nice vp run check:changed",
    "env FOO=1 vp run check:changed",
    'bash -c "vp run check:changed"',
    "vp run -w check:changed",
  ])("counts a check slot for %s", (command) =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          {
            name: "wrapped-check",
            commands: [{ command, cwd: `/workspace/${PARENT_PROJECT_ID}` }],
          },
        ],
      });
      assert.equal(capacity.activeLandingCommands, 1);
    }),
  );

  it.effect.each(["nice node scripts/upstream-sync.ts", 'bash -c "node scripts/upstream-sync.ts"'])(
    "counts a check slot for wrapped upstream sync %s",
    (command) =>
      Effect.gen(function* () {
        const { capacity } = yield* read({
          threads: [
            {
              name: "wrapped-sync",
              commands: [{ command, cwd: `/workspace/${PARENT_PROJECT_ID}` }],
            },
          ],
        });
        assert.equal(capacity.activeLandingCommands, 1);
      }),
  );

  it.effect("counts a root chat's ready pull request under the repository it lands in", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          { name: "root-pr-other", turning: false, pullRequests: [readyIn("GigaZoro/Other-Repo")] },
        ],
        awaitingLanding: ["root-pr-other"],
      });
      assert.deepEqual(capacity.finishedChangesByRepo, { "github.com/gigazoro/other-repo": 1 });
    }),
  );

  it.effect(
    "keeps a root chat with an active turn counted at its root beside an older open command",
    () =>
      Effect.gen(function* () {
        const { capacity } = yield* read({
          threads: [
            {
              name: "root-turning",
              commands: [{ command: "npm test", cwd: "/checkouts/agent-config" }],
            },
          ],
        });
        assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
          "dev.azure.com/acme/agent-config": 1,
          "github.com/gigazoro/codeship": 1,
          "github.com/pingdotgg/t3code": 1,
        });
      }),
  );

  const readyOnPort = (port: number): ThreadPullRequestLink => ({
    host: `dev.azure.com:${port}`,
    repository: "acme/proj/_git/served",
    number: 7,
    url: `https://dev.azure.com:${port}/acme/proj/_git/served/pullrequest/7`,
    source: "agent",
    linkedAt: "2026-12-01T00:00:00.000Z",
    snapshot: {
      state: "open",
      title: "fix",
      headBranch: "fix",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-12-01T00:00:00.000Z",
    },
    stack: null,
  });

  it.effect("counts a ready pull request on a server's port under the checkout it lands in", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          {
            name: "lands-on-port",
            worktreePath: "/checkouts/azure-on-port/wt",
            turning: false,
            pullRequests: [readyOnPort(8443)],
          },
        ],
        awaitingLanding: ["lands-on-port"],
      });
      assert.deepEqual(capacity.finishedChangesByRepo, {
        "dev.azure.com/acme/proj/_git/served": 1,
      });
    }),
  );

  it.effect("keeps a ready pull request on another port apart from the checkout's server", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          {
            name: "lands-elsewhere",
            worktreePath: "/checkouts/azure-on-port/wt",
            turning: false,
            pullRequests: [readyOnPort(9443)],
          },
        ],
        awaitingLanding: ["lands-elsewhere"],
      });
      assert.deepEqual(capacity.finishedChangesByRepo, {
        "dev.azure.com:9443/acme/proj/_git/served": 1,
      });
    }),
  );

  it.effect(
    "counts a root chat woken without a checkout at its root, whatever its old commands",
    () =>
      Effect.gen(function* () {
        const { wake } = yield* read({
          threads: [
            {
              name: "root-old-command",
              turning: false,
              commands: [{ command: "npm test", cwd: "/checkouts/agent-config" }],
            },
          ],
          wake: "root-old-command",
          target: CODESHIP_KEYS,
        });
        assert.equal(wake.slots, 1);
      }),
  );

  it.effect("counts a passive chat switching to implementation as the seat it will take", () =>
    Effect.gen(function* () {
      const { wake } = yield* read({
        threads: [{ name: "general-switching", tags: ["delegate:general"] }],
        wake: "general-switching",
        wakeLeavesPassiveIntent: true,
      });
      assert.equal(wake.seats, 1);
    }),
  );

  it.effect("counts no seat for a passive chat that wakes without leaving its intent", () =>
    Effect.gen(function* () {
      const { wake } = yield* read({
        threads: [{ name: "general-reading", tags: ["delegate:general"] }],
        wake: "general-reading",
      });
      assert.equal(wake.seats, 0);
    }),
  );

  it.effect("counts a root chat under every repository it works in", () =>
    Effect.gen(function* () {
      const { capacity } = yield* read({
        threads: [
          {
            name: "root-checks-then-lands",
            commands: [
              { command: "vp run check:changed", cwd: "/wt/other-check" },
              { command: LAND, cwd: "/checkouts/agent-config" },
            ],
            turnCommands: ["/wt/other-check", "/checkouts/agent-config"],
          },
        ],
      });
      assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
        "dev.azure.com/acme/agent-config": 1,
        "github.com/gigazoro/other-repo": 1,
      });
      assert.equal(capacity.occupiedImplementationSeats, 1);
    }),
  );

  const slotThread = (
    name: string,
    input: { readonly worktreePath?: string; readonly parent?: string } = {},
  ): MachinePlacement.SlotThread =>
    ({
      id: ThreadId.make(`thread:${name}`),
      projectId: PARENT_PROJECT_ID,
      interactionMode: "default",
      archivedAt: null,
      deletedAt: null,
      worktreePath: input.worktreePath ?? null,
      tags: [],
      lineage: {
        rootThreadId: ThreadId.make(`thread:${input.parent ?? name}`),
        parentThreadId: input.parent === undefined ? null : ThreadId.make(`thread:${input.parent}`),
        relationshipToParent: input.parent === undefined ? null : "subagent",
      },
    }) as unknown as MachinePlacement.SlotThread;
  // Open commands are this turn's unless the test names the turn's apart.
  const moveOf = (
    thread: MachinePlacement.SlotThread,
    cwd: string,
    open: ReadonlyArray<{ readonly command: string; readonly cwd: string }> = [],
    turn: ReadonlyArray<string> = open.map((command) => command.cwd),
  ) =>
    MachinePlacement.commandSlotMove(
      thread,
      cwd,
      MachinePlacement.makeSlotRepositoryResolver(
        slotDeps,
        open.map((command) => ({
          ...command,
          parentThreadId: thread.id,
          threadClosed: null,
          processFinished: false,
        })),
        { turnCommands: turn.map((checkout) => ({ threadId: thread.id, cwd: checkout })) },
      ),
    );

  it.effect("moves only a root chat's slot, and only into another repository it works in", () =>
    Effect.gen(function* () {
      const root = slotThread("root");
      const inWorktree = slotThread("in-worktree", { worktreePath: "/wt/codeship-w" });
      assert.equal(yield* moveOf(root, "/checkouts/agent-config"), "/checkouts/agent-config");
      assert.isUndefined(yield* moveOf(root, `/workspace/${PARENT_PROJECT_ID}`));
      assert.isUndefined(yield* moveOf(inWorktree, "/checkouts/agent-config"));
    }),
  );

  it.effect("needs room in a second repository a root chat works in while it lands another", () =>
    Effect.gen(function* () {
      const root = slotThread("root-lands-two");
      const landingAgentConfig = [{ command: LAND, cwd: "/checkouts/agent-config" }];
      assert.equal(
        yield* moveOf(root, "/checkouts/forecasting-research", landingAgentConfig),
        "/checkouts/forecasting-research",
      );
      assert.isUndefined(yield* moveOf(root, "/checkouts/agent-config/tools", landingAgentConfig));
    }),
  );

  it.effect("needs room under each key a root chat is not yet counted under", () =>
    Effect.gen(function* () {
      const root = slotThread("root-fork-only");
      assert.equal(
        yield* moveOf(root, "/wt/codeship-upstream", [
          { command: "npm test", cwd: "/checkouts/codeship-fork-only" },
        ]),
        "/wt/codeship-upstream",
      );
      assert.isUndefined(
        yield* moveOf(root, "/checkouts/codeship-fork-only", [
          { command: "npm test", cwd: "/wt/codeship-upstream" },
        ]),
      );
    }),
  );

  it.effect("keeps a root chat's turn in a repository after its command there ends", () =>
    Effect.gen(function* () {
      const root = slotThread("root-turn-sticky");
      assert.isUndefined(
        yield* moveOf(root, "/checkouts/agent-config/tools", [], ["/checkouts/agent-config"]),
      );
      assert.equal(
        yield* moveOf(root, `/workspace/${PARENT_PROJECT_ID}`, [], ["/checkouts/agent-config"]),
        `/workspace/${PARENT_PROJECT_ID}`,
      );
    }),
  );

  it.effect("needs room again where only an earlier turn's command still runs", () =>
    Effect.gen(function* () {
      const root = slotThread("root-earlier-turn");
      const earlier = [{ command: "npm test", cwd: "/checkouts/agent-config" }];
      assert.equal(
        yield* moveOf(root, "/checkouts/agent-config", earlier, []),
        "/checkouts/agent-config",
      );
    }),
  );

  it.effect("needs room for a child only when it starts work in a repository it is not under", () =>
    Effect.gen(function* () {
      const child = slotThread("root-child", { parent: "landing-parent" });
      const narrower = [{ command: "npm test", cwd: "/checkouts/codeship-fork-only" }];
      assert.isUndefined(yield* moveOf(child, "/checkouts/codeship-fork-only", narrower));
      assert.equal(
        yield* moveOf(child, "/checkouts/agent-config", narrower),
        "/checkouts/agent-config",
      );
    }),
  );

  it.effect.each([LAND, `bash -c "${LAND}"`])(
    "allows %s from a child only in another repository than its landing chat's",
    (command) =>
      Effect.gen(function* () {
        const parent = slotThread("landing-parent");
        const child = slotThread("child-of-root", { parent: "landing-parent" });
        const getThread = (threadId: ThreadId) =>
          Effect.succeed(threadId === parent.id ? parent : null);
        const refusalIn = (cwd: string) =>
          MachinePlacement.landingTurnRefusal(
            child,
            command,
            cwd,
            getThread,
            MachinePlacement.makeSlotRepositoryResolver(slotDeps, []),
          );
        assert.isUndefined(yield* refusalIn("/checkouts/agent-config"));
        assert.isString(yield* refusalIn(`/workspace/${PARENT_PROJECT_ID}`));
      }),
  );

  it.effect("wakes a thread into its worktree's repository, whatever its open commands", () =>
    Effect.gen(function* () {
      const { capacity, wake } = yield* read({
        threads: [
          { name: "busy-other", worktreePath: "/wt/other-busy" },
          {
            name: "woken",
            worktreePath: "/wt/other-woken",
            turning: false,
            commands: [{ command: "npm test", cwd: "/checkouts/agent-config" }],
          },
        ],
        wake: "woken",
      });
      assert.deepEqual([capacity.occupiedImplementationSeats, wake.seats], [1, 1]);
      assert.deepEqual(capacity.activeImplementationThreadsByRepo, {
        "github.com/gigazoro/other-repo": 1,
      });
    }),
  );
});

describe("heavy check command detection", () => {
  it.each([
    ["CI=1 vp test run something.test.ts", true],
    ["timeout 900 vp test", true],
    ["(cd x && vp run --filter t3 test)", true],
    ["vp check", true],
    ["pnpm test", true],
    ["dotnet test", true],
    ["node scripts/check-changed.ts", true],
    ["node --test check.test.cjs", true],
    ["vp run test:cached", true],
    ["cd x && pnpm exec vp test run a.test.ts", true],
    ["npx vp test", true],
    ["pnpm exec vitest run", true],
    ["pnpm vitest run", true],
    ["pnpm exec tsc --noEmit", false],
    ["vp run docs", false],
    ["node .github/scripts/landing-turn.cjs land", false],
    ["git log --grep='vp test'", false],
    ["pnpm install", false],
  ] as const)("classifies %s", (command, expected) => {
    assert.equal(isCheckOrTestCommand(command), expected);
  });
});

describe("MachinePlacement.resolveAutomaticPlacement", () => {
  it.effect("routes unpinned implementation worktree delegate to least-loaded eligible peer", () =>
    Effect.gen(function* () {
      const gitCwds: Array<string> = [];
      const selected = yield* MachinePlacement.resolveAutomaticPlacement({
        scope: makeScope(),
        parentProjectId: PARENT_PROJECT_ID,
        parentWorktreePath: "/wt/parent-feature",
        inheritedInstanceId: DEFAULT_INHERITED_INSTANCE,
        inheritedParentModel: DEFAULT_INHERITED_MODEL,
        input: makeDelegateInput(),
        localCapacity: makeCapacity({ activeThreads: 4, checkSlots: 2, loadPerCore: 1.0 }),
        peerLinks: {
          list: Effect.succeed([makeLink(PEER_A_ID), makeLink(PEER_B_ID)]),
        },
        peerForwarding: {
          readCapabilities: (_scope, envId) =>
            Effect.succeed(
              envId === PEER_A_ID
                ? makeCapabilities({
                    capacity: makeCapacity({ activeThreads: 2, checkSlots: 4, loadPerCore: 0.4 }),
                  })
                : makeCapabilities({
                    capacity: makeCapacity({ activeThreads: 0, checkSlots: 4, loadPerCore: 0.1 }),
                  }),
            ),
          call: (_scope, _tool, envId) =>
            Effect.succeed({
              projects: [makeProject(ProjectId.make(`proj:${envId}`), REPO_IDENTITY)],
              nextCursor: null,
              total: 1,
            }) as never,
        },
        projects: {
          getWithRepositoryIdentity: () =>
            Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
        },
        git: makeGit((input) => {
          gitCwds.push(input.cwd);
          assert.deepEqual(input.args, ["branch", "-r", "--contains", "HEAD"]);
          return Effect.succeed({
            exitCode: 0 as never,
            stdout: "  origin/main\n",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        }),
      });
      assert.equal(selected, PEER_B_ID);
      assert.deepEqual(gitCwds, ["/wt/parent-feature"]);
    }),
  );

  it.effect(
    "stays local without probing peers when HEAD is unpushed and cannot be published, or cannot be verified",
    () =>
      Effect.gen(function* () {
        const peerForwarding = {
          readCapabilities: () => Effect.die("must not probe peers for unpushed HEAD"),
          call: () => Effect.die("must not call peers for unpushed HEAD"),
        };
        const base = {
          scope: makeScope(),
          parentProjectId: PARENT_PROJECT_ID,
          inheritedInstanceId: DEFAULT_INHERITED_INSTANCE,
          inheritedParentModel: DEFAULT_INHERITED_MODEL,
          input: makeDelegateInput(),
          localCapacity: makeCapacity({ activeThreads: 8, loadPerCore: 3 }),
          peerLinks: { list: Effect.succeed([makeLink(PEER_A_ID)]) },
          peerForwarding,
          projects: {
            getWithRepositoryIdentity: () =>
              Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
          },
        };

        const unpushed = yield* MachinePlacement.resolveAutomaticPlacement({
          ...base,
          git: makeGit(() =>
            Effect.succeed({
              exitCode: 0 as never,
              stdout: "   \n",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
          ),
        });
        assert.isUndefined(unpushed);

        const gitFailed = yield* MachinePlacement.resolveAutomaticPlacement({
          ...base,
          git: makeGit(() => Effect.fail(new Error("not a git repo") as never)),
        });
        assert.isUndefined(gitFailed);
      }),
  );

  it.effect(
    "preserves explicit pinning, local isolation, non-implementation roles, linkOrigin, routing/options, and un-modelled cross-provider targets",
    () =>
      Effect.gen(function* () {
        let peerLinksReadCount = 0;
        const peerLinks = {
          list: Effect.sync(() => {
            peerLinksReadCount += 1;
            return [makeLink(PEER_A_ID)];
          }),
        };
        const peerForwarding = {
          readCapabilities: () => Effect.die("must not probe peers"),
          call: () => Effect.die("must not call peers"),
        };
        const projects = {
          getWithRepositoryIdentity: () => Effect.die("must not read parent project"),
        };
        const git = makeGit(() => Effect.die("must not run git"));

        const cases: ReadonlyArray<{
          readonly label: string;
          readonly scope?: McpInvocationScope;
          readonly parentLinkOrigin?: {
            readonly sessionId: string;
            readonly label: string;
            readonly access: "full-access";
          };
          readonly inheritedAutoAccount?: boolean;
          readonly input: OrchestratorMcpDelegateTaskInput;
        }> = [
          {
            label: "explicit remote environmentId",
            input: makeDelegateInput({ target: { environmentId: PEER_A_ID } }),
          },
          {
            label: "explicit local environmentId",
            input: makeDelegateInput({ target: { environmentId: LOCAL_ENV_ID } }),
          },
          {
            label: "explicit projectId",
            input: makeDelegateInput({ target: { projectId: PARENT_PROJECT_ID } }),
          },
          {
            label: "shared isolation",
            input: makeDelegateInput({ isolation: "shared" }),
          },
          {
            label: "omitted isolation",
            input: makeDelegateInput({ isolation: undefined }),
          },
          {
            label: "review role",
            input: makeDelegateInput({ role: "review" }),
          },
          {
            label: "research role",
            input: makeDelegateInput({ role: "research" }),
          },
          {
            label: "linkedEnvironments disabled on scope",
            scope: makeScope({ linkedEnvironments: false }),
            input: makeDelegateInput(),
          },
          {
            label: "parent thread originated from peer link",
            parentLinkOrigin: { sessionId: "sess-1", label: "Peer", access: "full-access" },
            input: makeDelegateInput(),
          },
          {
            label: "direct linked client scope",
            scope: makeScope({
              client: {
                sessionId: "sess-2",
                label: "Peer",
                access: "full-access",
                linked: true,
              },
            }),
            input: makeDelegateInput(),
          },
          {
            label: "target.options specified",
            input: makeDelegateInput({
              target: {
                driverKind: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
                options: [{ id: "effort", value: "high" }],
              },
            }),
          },
          {
            label: "routing constraints present",
            input: makeDelegateInput({ routing: { capabilityTier: "deep" } }),
          },
          {
            label: "driverKind without model",
            input: makeDelegateInput({
              target: { driverKind: ProviderDriverKind.make("codex") },
            }),
          },
          {
            label: "different providerInstanceId without model",
            input: makeDelegateInput({
              target: { providerInstanceId: ProviderInstanceId.make("codex-other") },
            }),
          },
        ];

        for (const testCase of cases) {
          const result = yield* MachinePlacement.resolveAutomaticPlacement({
            scope: testCase.scope ?? makeScope(),
            parentProjectId: PARENT_PROJECT_ID,
            parentLinkOrigin: testCase.parentLinkOrigin,
            inheritedInstanceId: DEFAULT_INHERITED_INSTANCE,
            inheritedParentModel: DEFAULT_INHERITED_MODEL,
            inheritedAutoAccount: testCase.inheritedAutoAccount,
            input: testCase.input,
            localCapacity: makeCapacity({ activeThreads: 8, loadPerCore: 3 }),
            peerLinks,
            peerForwarding,
            projects,
            git,
          });
          assert.isUndefined(result, testCase.label);
        }
        assert.equal(peerLinksReadCount, 0);
      }),
  );

  it.effect("aligns peerSatisfiesTarget strictly with RemoteDelegation target resolution", () =>
    Effect.gen(function* () {
      const codexDriver = ProviderDriverKind.make("codex");
      const codexAlt = ProviderInstanceId.make("codex-alt");
      const codexSecondary = ProviderInstanceId.make("codex-secondary");

      const probeWithPeerProviders = (
        providers: ReadonlyArray<OrchestratorMcpProviderCapability>,
        input: OrchestratorMcpDelegateTaskInput,
        overrides: {
          readonly inheritedInstanceId?: ProviderInstanceId;
          readonly inheritedParentModel?: string;
          readonly inheritedAutoAccount?: boolean;
        } = {},
      ) =>
        MachinePlacement.resolveAutomaticPlacement({
          scope: makeScope(),
          parentProjectId: PARENT_PROJECT_ID,
          inheritedInstanceId: overrides.inheritedInstanceId ?? DEFAULT_INHERITED_INSTANCE,
          inheritedParentModel: overrides.inheritedParentModel ?? DEFAULT_INHERITED_MODEL,
          inheritedAutoAccount: overrides.inheritedAutoAccount,
          input,
          localCapacity: makeCapacity({ activeThreads: 6, checkSlots: 2, loadPerCore: 2.0 }),
          peerLinks: { list: Effect.succeed([makeLink(PEER_A_ID)]) },
          peerForwarding: {
            readCapabilities: () =>
              Effect.succeed(
                makeCapabilities({
                  capacity: makeCapacity({ activeThreads: 0, checkSlots: 4, loadPerCore: 0.1 }),
                  providers,
                }),
              ),
            call: () =>
              Effect.succeed({
                projects: [makeProject(ProjectId.make("proj:peer-a"), REPO_IDENTITY)],
                nextCursor: null,
                total: 1,
              }) as never,
          },
          projects: {
            getWithRepositoryIdentity: () =>
              Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
          },
          git: makeGit(),
        });

      // Omitted target requires peer to have inheritedInstanceId AND explicit inheritedParentModel.
      assert.isUndefined(
        yield* probeWithPeerProviders(
          [makeProvider({ providerInstanceId: codexAlt, models: [{ id: "gpt-5.4" }] })],
          makeDelegateInput(),
        ),
        "omitted target must not match when peer lacks inheritedInstanceId",
      );
      assert.isUndefined(
        yield* probeWithPeerProviders(
          [makeProvider({ models: [{ id: "gpt-5.3" }], omittedModels: 10 })],
          makeDelegateInput(),
        ),
        "omitted target must not treat omittedModels > 0 as matching an unlisted model",
      );
      assert.isUndefined(
        yield* probeWithPeerProviders(
          [makeProvider({ models: [{ id: "gpt-5.4" }], constraints: ["Disabled for project"] })],
          makeDelegateInput(),
        ),
        "provider with constraints is not runnable",
      );

      // target.model only inherits inheritedInstanceId, so another instance offering the model must NOT match.
      assert.isUndefined(
        yield* probeWithPeerProviders(
          [
            makeProvider({
              providerInstanceId: DEFAULT_INHERITED_INSTANCE,
              models: [{ id: "gpt-5.3" }],
            }),
            makeProvider({ providerInstanceId: codexAlt, models: [{ id: "gpt-5.5" }] }),
          ],
          makeDelegateInput({ target: { model: "gpt-5.5" } }),
        ),
        "target.model only requires inheritedInstanceId to offer the model",
      );
      assert.equal(
        yield* probeWithPeerProviders(
          [
            makeProvider({
              providerInstanceId: DEFAULT_INHERITED_INSTANCE,
              models: [{ id: "gpt-5.5" }],
            }),
          ],
          makeDelegateInput({ target: { model: "gpt-5.5" } }),
        ),
        PEER_A_ID,
      );

      // target.providerInstanceId === inheritedInstanceId without model uses inheritedParentModel.
      assert.equal(
        yield* probeWithPeerProviders(
          [
            makeProvider({
              providerInstanceId: DEFAULT_INHERITED_INSTANCE,
              models: [{ id: "gpt-5.4" }],
            }),
          ],
          makeDelegateInput({ target: { providerInstanceId: DEFAULT_INHERITED_INSTANCE } }),
        ),
        PEER_A_ID,
      );

      // driverKind + model must inspect the exact instance RemoteDelegation.resolveRemoteInstance picks.
      assert.isUndefined(
        yield* probeWithPeerProviders(
          [
            makeProvider({
              providerInstanceId: codexAlt,
              driverKind: codexDriver,
              models: [{ id: "gpt-5.3" }],
            }),
            makeProvider({
              providerInstanceId: codexSecondary,
              driverKind: codexDriver,
              models: [{ id: "gpt-5.4" }],
            }),
          ],
          makeDelegateInput({ target: { driverKind: codexDriver, model: "gpt-5.4" } }),
        ),
        "must stay local when the first runnable instance of driverKind lacks target.model",
      );
      assert.equal(
        yield* probeWithPeerProviders(
          [
            makeProvider({
              providerInstanceId: codexAlt,
              driverKind: codexDriver,
              models: [{ id: "gpt-5.3" }],
              usageLimited: true,
            }),
            makeProvider({
              providerInstanceId: codexSecondary,
              driverKind: codexDriver,
              models: [{ id: "gpt-5.4" }],
            }),
          ],
          makeDelegateInput({ target: { driverKind: codexDriver, model: "gpt-5.4" } }),
        ),
        PEER_A_ID,
      );

      // Inherited Auto parent with explicit auto:false or explicit driverKind+model can still offload.
      assert.equal(
        yield* probeWithPeerProviders(
          [
            makeProvider({
              providerInstanceId: DEFAULT_INHERITED_INSTANCE,
              models: [{ id: "gpt-5.4" }],
            }),
          ],
          makeDelegateInput({ auto: false }),
          { inheritedAutoAccount: true },
        ),
        PEER_A_ID,
      );
      assert.equal(
        yield* probeWithPeerProviders(
          [
            makeProvider({
              providerInstanceId: codexAlt,
              driverKind: codexDriver,
              models: [{ id: "gpt-5.4" }],
            }),
          ],
          makeDelegateInput({ target: { driverKind: codexDriver, model: "gpt-5.4" } }),
          { inheritedAutoAccount: true },
        ),
        PEER_A_ID,
      );
    }),
  );

  it.effect(
    "resolveLaunchPlacement matches legacy thinking_level against a peer advertising thought_level",
    () =>
      Effect.gen(function* () {
        const agInstance = ProviderInstanceId.make("antigravity");
        const agDriver = ProviderDriverKind.make("antigravity");
        const peerProviders = [
          makeProvider({
            providerInstanceId: agInstance,
            driverKind: agDriver,
            models: [
              {
                id: "gemini-4-neon",
                options: [{ id: "thought_level", values: ["low", "medium", "high"] }],
              },
            ],
          }),
        ];
        const probeLaunch = (
          options: ReadonlyArray<{ readonly id: string; readonly value: string }>,
        ) =>
          MachinePlacement.resolveLaunchPlacement({
            scope: makeScope(),
            projectId: PARENT_PROJECT_ID,
            linkOrigin: undefined,
            workspaceStrategy: { type: "worktree", startFromOrigin: true },
            modelSelection: {
              instanceId: agInstance,
              model: "gemini-4-neon",
              options,
            },
            runtimeMode: "full-access",
            hasAttachments: false,
            localCapacity: makeCapacity({ activeThreads: 6, checkSlots: 2, loadPerCore: 2.0 }),
            peerLinks: { list: Effect.succeed([makeLink(PEER_A_ID)]) },
            peerForwarding: {
              readCapabilities: () =>
                Effect.succeed(
                  makeCapabilities({
                    capacity: makeCapacity({ activeThreads: 0, checkSlots: 4, loadPerCore: 0.1 }),
                    providers: peerProviders,
                  }),
                ),
              call: () =>
                Effect.succeed({
                  projects: [makeProject(ProjectId.make("proj:peer-a"), REPO_IDENTITY)],
                  nextCursor: null,
                  total: 1,
                }) as never,
            },
            projects: {
              getWithRepositoryIdentity: () =>
                Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
            },
            git: makeGit(),
          });

        assert.equal(
          (yield* probeLaunch([{ id: "thinking_level", value: "high" }]))?.environmentId,
          PEER_A_ID,
        );
        assert.isUndefined(yield* probeLaunch([{ id: "thinking_level", value: "xhigh" }]));
      }),
  );

  it.effect(
    "skips offline, non-full-access, timed-out, older (no capacity), memoryShort, repo-missing, ambiguous-repo, and provider-mismatched peers",
    () =>
      Effect.gen(function* () {
        const envTimedOut = EnvironmentId.make("env:timed-out");
        const envOldPeer = EnvironmentId.make("env:old");
        const envMemShort = EnvironmentId.make("env:mem-short");
        const envLowMemory = EnvironmentId.make("env:low-memory");
        const envUnknownMemory = EnvironmentId.make("env:unknown-memory");
        const envNoRepo = EnvironmentId.make("env:no-repo");
        const envAmbiguous = EnvironmentId.make("env:ambiguous");
        const envWrongProvider = EnvironmentId.make("env:wrong-provider");
        const envOffline = EnvironmentId.make("env:offline");
        const envNarrowAccess = EnvironmentId.make("env:narrow");
        const envHealthy = PEER_C_ID;
        const stalled = yield* Deferred.make<never>();

        const fiber = yield* MachinePlacement.resolveAutomaticPlacement({
          scope: makeScope(),
          parentProjectId: PARENT_PROJECT_ID,
          inheritedInstanceId: DEFAULT_INHERITED_INSTANCE,
          inheritedParentModel: DEFAULT_INHERITED_MODEL,
          input: makeDelegateInput({
            target: {
              driverKind: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus-5-5",
            },
          }),
          localCapacity: makeCapacity({ activeThreads: 6, checkSlots: 2, loadPerCore: 2.0 }),
          peerLinks: {
            list: Effect.succeed([
              makeLink(envOffline, { status: "unreachable" }),
              makeLink(envNarrowAccess, { access: "auto" }),
              makeLink(envTimedOut),
              makeLink(envOldPeer),
              makeLink(envMemShort),
              makeLink(envLowMemory),
              makeLink(envUnknownMemory),
              makeLink(envNoRepo),
              makeLink(envAmbiguous),
              makeLink(envWrongProvider),
              makeLink(envHealthy),
            ]),
          },
          peerForwarding: {
            readCapabilities: (_scope, envId) => {
              if (envId === envTimedOut) return Deferred.await(stalled);
              if (envId === envOldPeer) return Effect.succeed(makeCapabilities());
              if (envId === envMemShort || envId === envLowMemory || envId === envUnknownMemory) {
                return Effect.succeed(
                  makeCapabilities({
                    capacity: makeCapacity({
                      memoryShort: envId === envMemShort,
                      availableMemoryBytes:
                        envId === envUnknownMemory
                          ? null
                          : envId === envLowMemory
                            ? 6 * GIB - 1
                            : 24 * GIB,
                      activeThreads: 0,
                      loadPerCore: 0,
                    }),
                    providers: [
                      makeProvider({
                        providerInstanceId: ProviderInstanceId.make("claude"),
                        driverKind: ProviderDriverKind.make("claudeAgent"),
                        models: [{ id: "claude-opus-5-5" }],
                      }),
                    ],
                  }),
                );
              }
              if (envId === envWrongProvider) {
                return Effect.succeed(
                  makeCapabilities({
                    capacity: makeCapacity({ activeThreads: 0, loadPerCore: 0 }),
                    providers: [
                      makeProvider({
                        providerInstanceId: ProviderInstanceId.make("claude"),
                        driverKind: ProviderDriverKind.make("claudeAgent"),
                        models: [{ id: "claude-opus-5-5" }],
                        usageLimited: true,
                      }),
                    ],
                  }),
                );
              }
              return Effect.succeed(
                makeCapabilities({
                  capacity: makeCapacity({ activeThreads: 0, loadPerCore: 0.1 }),
                  providers: [
                    makeProvider({
                      providerInstanceId: ProviderInstanceId.make("claude"),
                      driverKind: ProviderDriverKind.make("claudeAgent"),
                      models: [{ id: "claude-opus-5-5" }],
                    }),
                  ],
                }),
              );
            },
            call: (_scope, _tool, envId) => {
              if (envId === envNoRepo) {
                return Effect.succeed({
                  projects: [makeProject(ProjectId.make("proj:other"), OTHER_REPO_IDENTITY)],
                  nextCursor: null,
                  total: 1,
                }) as never;
              }
              if (envId === envAmbiguous) {
                return Effect.succeed({
                  projects: [
                    makeProject(ProjectId.make("proj:dup-1"), REPO_IDENTITY),
                    makeProject(ProjectId.make("proj:dup-2"), REPO_IDENTITY),
                  ],
                  nextCursor: null,
                  total: 2,
                }) as never;
              }
              return Effect.succeed({
                projects: [makeProject(ProjectId.make(`proj:${envId}`), REPO_IDENTITY)],
                nextCursor: null,
                total: 1,
              }) as never;
            },
          },
          projects: {
            getWithRepositoryIdentity: () =>
              Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
          },
          git: makeGit(),
        }).pipe(Effect.forkChild);

        yield* TestClock.adjust(Duration.seconds(6));
        const selected = yield* Fiber.join(fiber);
        assert.equal(selected, envHealthy);
      }),
  );

  it.effect("stays local when parent project has no repositoryIdentity or peer probe fails", () =>
    Effect.gen(function* () {
      const noRepoResult = yield* MachinePlacement.resolveAutomaticPlacement({
        scope: makeScope(),
        parentProjectId: PARENT_PROJECT_ID,
        inheritedInstanceId: DEFAULT_INHERITED_INSTANCE,
        inheritedParentModel: DEFAULT_INHERITED_MODEL,
        input: makeDelegateInput(),
        localCapacity: makeCapacity({ activeThreads: 5, loadPerCore: 2 }),
        peerLinks: { list: Effect.succeed([makeLink(PEER_A_ID)]) },
        peerForwarding: {
          readCapabilities: () => Effect.die("must not probe when parent has no repo identity"),
          call: () => Effect.die("must not call peer"),
        },
        projects: {
          getWithRepositoryIdentity: () => Effect.succeedSome(makeProject(PARENT_PROJECT_ID, null)),
        },
        git: makeGit(() => Effect.die("must not run git when parent has no repo identity")),
      });
      assert.isUndefined(noRepoResult);

      const failedProbeResult = yield* MachinePlacement.resolveAutomaticPlacement({
        scope: makeScope(),
        parentProjectId: PARENT_PROJECT_ID,
        inheritedInstanceId: DEFAULT_INHERITED_INSTANCE,
        inheritedParentModel: DEFAULT_INHERITED_MODEL,
        input: makeDelegateInput(),
        localCapacity: makeCapacity({ activeThreads: 5, loadPerCore: 2 }),
        peerLinks: { list: Effect.succeed([makeLink(PEER_A_ID)]) },
        peerForwarding: {
          readCapabilities: () =>
            Effect.fail(new OrchestratorMcpFailure({ code: "unreachable", message: "offline" })),
          call: () => Effect.die("should not call project list after capabilities failed"),
        },
        projects: {
          getWithRepositoryIdentity: () =>
            Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
        },
        git: makeGit(),
      });
      assert.isUndefined(failedProbeResult);
    }),
  );
});

describe("MachinePlacement places admitted starts on idle laptops (AB#9763)", () => {
  const SERVER_SEATS = {
    totalMemoryBytes: 64 * GIB,
    cores: 18,
    memorySeats: 15,
    cpuSeats: 9,
    override: null,
    limit: 9,
  };
  const LAPTOP_SEATS = {
    totalMemoryBytes: 16 * GIB,
    cores: 2,
    memorySeats: 3,
    cpuSeats: 1,
    override: null,
    limit: 1,
  };
  // The server holds 3 of its 9 seats; its cores are quiet and it has nine landing checkouts.
  const serverCapacity = (occupied = 3) =>
    makeCapacity({
      implementationBudget: SERVER_SEATS,
      occupiedImplementationSeats: occupied,
      activeThreads: occupied,
      checkSlots: 9,
      freeCheckSlots: 9,
      loadPerCore: 0.1,
    });
  // The laptop holds none of its one seat, but a passive chat and its desktop apps keep it busier.
  const laptopCapacity = (occupied = 0) =>
    makeCapacity({
      implementationBudget: LAPTOP_SEATS,
      occupiedImplementationSeats: occupied,
      activeThreads: occupied + 1,
      checkSlots: 1,
      freeCheckSlots: 1,
      loadPerCore: 0.6,
    });

  it("ranks machines by occupied seats against each one's seat limit", () => {
    const picked = MachinePlacement.selectLeastLoadedMachine([
      { environmentId: "local", capacity: serverCapacity() },
      { environmentId: PEER_A_ID, capacity: laptopCapacity() },
    ]);
    assert.equal(picked?.environmentId, PEER_A_ID);
  });

  it("keeps work on the server once the laptop's one seat is taken", () => {
    const picked = MachinePlacement.selectLeastLoadedMachine([
      { environmentId: "local", capacity: serverCapacity() },
      { environmentId: PEER_A_ID, capacity: laptopCapacity(1) },
    ]);
    assert.equal(picked?.environmentId, "local");
  });

  const claude = makeProvider({
    providerInstanceId: ProviderInstanceId.make("claudeAgent_laptop"),
    driverKind: ProviderDriverKind.make("claudeAgent"),
    models: [{ id: "claude-opus-5-5" }],
  });
  const autoLaunch = (input: {
    readonly links?: ReadonlyArray<PeerLinkSummary>;
    readonly providers?: ReadonlyArray<OrchestratorMcpProviderCapability>;
    readonly peerAuto?: boolean;
    readonly laptop?: OrchestratorMcpMachineCapacity;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  }) =>
    MachinePlacement.resolveLaunchPlacement({
      scope: makeScope(),
      projectId: PARENT_PROJECT_ID,
      linkOrigin: undefined,
      workspaceStrategy: { type: "worktree", startFromOrigin: true },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent_server"),
        model: "claude-sonnet-5-5",
        quotaAwareAuto: true,
        ...(input.options === undefined ? {} : { options: input.options }),
      },
      runtimeMode: "full-access",
      hasAttachments: false,
      localCapacity: serverCapacity(),
      peerLinks: {
        list: Effect.succeed(input.links ?? [makeLink(PEER_A_ID)]),
        resolve: () =>
          Effect.succeed({
            capabilities: { repositoryIdentity: true, quotaAwareAuto: input.peerAuto ?? true },
          }) as never,
      },
      peerForwarding: {
        readCapabilities: () =>
          Effect.succeed(
            makeCapabilities({
              capacity: input.laptop ?? laptopCapacity(),
              providers: input.providers ?? [claude],
            }),
          ),
        call: () =>
          Effect.succeed({
            projects: [makeProject(ProjectId.make("proj:laptop"), REPO_IDENTITY)],
            nextCursor: null,
            total: 1,
          }) as never,
      },
      projects: {
        getWithRepositoryIdentity: () =>
          Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
      },
      git: makeGit(),
    });

  it.effect("places an Auto launch on an idle laptop with a usable account", () =>
    Effect.gen(function* () {
      const placed = yield* autoLaunch({});
      assert.equal(placed?.environmentId, PEER_A_ID);
    }),
  );

  it.effect("keeps an Auto launch here when the laptop has no usable account", () =>
    Effect.gen(function* () {
      const placed = yield* autoLaunch({ providers: [{ ...claude, usageLimited: true }] });
      assert.isUndefined(placed);
    }),
  );

  it.effect("keeps an Auto launch here when the laptop runs a version without Auto", () =>
    Effect.gen(function* () {
      const placed = yield* autoLaunch({ peerAuto: false });
      assert.isUndefined(placed);
    }),
  );

  it.effect("keeps an Auto launch here when the laptop is offline", () =>
    Effect.gen(function* () {
      const placed = yield* autoLaunch({ links: [makeLink(PEER_A_ID, { status: "unreachable" })] });
      assert.isUndefined(placed);
    }),
  );

  const autoDelegate = (input: {
    readonly inheritedAutoAccount: boolean;
    readonly delegate?: Partial<OrchestratorMcpDelegateTaskInput>;
    readonly runtimeMode?: RuntimeMode;
    readonly providers?: ReadonlyArray<OrchestratorMcpProviderCapability>;
  }) =>
    MachinePlacement.resolveAutomaticPlacement({
      scope: makeScope(),
      parentProjectId: PARENT_PROJECT_ID,
      inheritedInstanceId: ProviderInstanceId.make("claudeAgent_server"),
      inheritedParentModel: "claude-sonnet-5-5",
      inheritedAutoAccount: input.inheritedAutoAccount,
      input: makeDelegateInput(input.delegate),
      runtimeMode: input.runtimeMode,
      localCapacity: serverCapacity(),
      peerLinks: {
        list: Effect.succeed([makeLink(PEER_A_ID)]),
        resolve: () =>
          Effect.succeed({
            capabilities: { repositoryIdentity: true, quotaAwareAuto: true },
          }) as never,
      },
      peerForwarding: {
        readCapabilities: () =>
          Effect.succeed(
            makeCapabilities({
              capacity: laptopCapacity(),
              providers: input.providers ?? [claude],
            }),
          ),
        call: () =>
          Effect.succeed({
            projects: [makeProject(ProjectId.make("proj:laptop"), REPO_IDENTITY)],
            nextCursor: null,
            total: 1,
          }) as never,
      },
      projects: {
        getWithRepositoryIdentity: () =>
          Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
      },
      git: makeGit(),
    });

  it.effect("places a delegate inheriting Auto on an idle laptop with a usable account", () =>
    Effect.gen(function* () {
      const placed = yield* autoDelegate({ inheritedAutoAccount: true });
      assert.equal(placed, PEER_A_ID);
    }),
  );

  it.effect("places a delegate that asks for Auto on an idle laptop with a usable account", () =>
    Effect.gen(function* () {
      const placed = yield* autoDelegate({
        inheritedAutoAccount: false,
        delegate: { auto: true },
      });
      assert.equal(placed, PEER_A_ID);
    }),
  );

  it.effect("keeps an Auto delegate here when the laptop's providers refuse its runtime mode", () =>
    Effect.gen(function* () {
      const placed = yield* autoDelegate({
        inheritedAutoAccount: true,
        runtimeMode: "full-access",
        providers: [{ ...claude, runtimeModes: ["approval-required"] }],
      });
      assert.isUndefined(placed);
    }),
  );

  it.effect("keeps an Auto launch with options here, where they are checked", () =>
    Effect.gen(function* () {
      const placed = yield* autoLaunch({ options: [{ id: "effort", value: "high" }] });
      assert.isUndefined(placed);
    }),
  );
});

describe("MachinePlacement places delegations by free seats (AB#11281)", () => {
  const SIX_SEATS = {
    totalMemoryBytes: 64 * GIB,
    cores: 12,
    memorySeats: 15,
    cpuSeats: 6,
    override: null,
    limit: 6,
  };
  const seats = (occupied: number, overrides: Partial<OrchestratorMcpMachineCapacity> = {}) =>
    makeCapacity({
      implementationBudget: SIX_SEATS,
      occupiedImplementationSeats: occupied,
      activeThreads: occupied,
      ...overrides,
    });
  // Here: every seat taken, but its landing checkouts and cores are idle.
  const fullHere = seats(6, { freeCheckSlots: 4, loadPerCore: 0.05 });
  // Linux: one seat taken.
  const linuxPeer = seats(1, { loadPerCore: 0.5 });
  // Windows: five seats taken at 95% CPU, which it reports instead of a load average.
  const windowsPeer = seats(5, { loadAverage1m: 0.95 * 8, loadPerCore: 0.95 });

  const runGit = (stdout: string) =>
    Effect.succeed({
      exitCode: 0 as never,
      stdout,
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });

  const place = (input: {
    readonly here: OrchestratorMcpMachineCapacity;
    readonly peers: ReadonlyArray<readonly [EnvironmentId, OrchestratorMcpMachineCapacity]>;
    readonly delegate?: OrchestratorMcpDelegateTaskInput;
    readonly joinsParentUnit?: boolean;
    readonly git?: MachinePlacement.ResolveAutomaticPlacementInput["git"];
  }) =>
    MachinePlacement.resolveAutomaticPlacement({
      scope: makeScope(),
      parentProjectId: PARENT_PROJECT_ID,
      parentWorktreePath: "/wt/parent-feature",
      inheritedInstanceId: DEFAULT_INHERITED_INSTANCE,
      inheritedParentModel: DEFAULT_INHERITED_MODEL,
      input: input.delegate ?? makeDelegateInput(),
      ...(input.joinsParentUnit === undefined ? {} : { joinsParentUnit: input.joinsParentUnit }),
      localCapacity: input.here,
      peerLinks: { list: Effect.succeed(input.peers.map(([id]) => makeLink(id))) },
      peerForwarding: {
        readCapabilities: (_scope, envId) =>
          Effect.succeed(
            makeCapabilities({
              capacity: input.peers.find(([id]) => id === envId)?.[1] ?? seats(6),
            }),
          ),
        call: (_scope, _tool, envId) =>
          Effect.succeed({
            projects: [makeProject(ProjectId.make(`proj:${envId}`), REPO_IDENTITY)],
            nextCursor: null,
            total: 1,
          }) as never,
      },
      projects: {
        getWithRepositoryIdentity: () =>
          Effect.succeedSome(makeProject(PARENT_PROJECT_ID, REPO_IDENTITY)),
      },
      git: input.git ?? makeGit(),
    });

  it("ranks a machine with a free seat above one with only free landing checkouts", () => {
    const picked = MachinePlacement.selectLeastLoadedMachine([
      { environmentId: "local", capacity: fullHere },
      { environmentId: PEER_A_ID, capacity: linuxPeer },
    ]);
    assert.equal(picked?.environmentId, PEER_A_ID);
  });

  it("still ranks healthy memory first, then a free seat", () => {
    const picked = MachinePlacement.selectLeastLoadedMachine([
      { environmentId: "local", capacity: fullHere },
      { environmentId: PEER_A_ID, capacity: seats(0, { memoryShort: true }) },
    ]);
    assert.equal(picked?.environmentId, "local");
  });

  it("ranks Windows by its measured CPU use among machines with a free seat", () => {
    const picked = MachinePlacement.selectLeastLoadedMachine([
      { environmentId: PEER_B_ID, capacity: seats(1, { loadPerCore: 0.95 }) },
      { environmentId: PEER_A_ID, capacity: seats(1, { loadPerCore: 0.2 }) },
    ]);
    assert.equal(picked?.environmentId, PEER_A_ID);
  });

  it.effect(
    "sends work from a full machine to the Linux peer with free seats, not the busy Windows one",
    () =>
      Effect.gen(function* () {
        const placed = yield* place({
          here: fullHere,
          peers: [
            [PEER_A_ID, linuxPeer],
            [PEER_B_ID, windowsPeer],
          ],
        });
        assert.equal(placed, PEER_A_ID);
      }),
  );

  it.effect("never sends work to a peer whose seats are all taken", () =>
    Effect.gen(function* () {
      const placed = yield* place({
        here: fullHere,
        peers: [[PEER_A_ID, seats(6, { freeCheckSlots: 4, loadPerCore: 0 })]],
      });
      assert.isUndefined(placed);
    }),
  );

  it.effect("places a delegate that names no role or the general role", () =>
    Effect.gen(function* () {
      for (const role of [undefined, "general"] as const) {
        const placed = yield* place({
          here: fullHere,
          peers: [[PEER_A_ID, linuxPeer]],
          delegate: makeDelegateInput({ role }),
        });
        assert.equal(placed, PEER_A_ID);
      }
    }),
  );

  it.effect("keeps a landing unit's child on its parent's machine, even when it is full", () =>
    Effect.gen(function* () {
      const placed = yield* place({
        here: fullHere,
        peers: [[PEER_A_ID, seats(0)]],
        joinsParentUnit: true,
      });
      assert.isUndefined(placed);
    }),
  );

  it.effect("moves a landing unit's child only when its parent's machine is short of memory", () =>
    Effect.gen(function* () {
      const placed = yield* place({
        here: seats(1, { memoryShort: true }),
        peers: [[PEER_A_ID, linuxPeer]],
        joinsParentUnit: true,
      });
      assert.equal(placed, PEER_A_ID);
    }),
  );

  const unpushedGit = (input: {
    /** Null for a detached HEAD. */
    readonly branch: string | null;
    readonly defaultBranch?: string;
    /** Where a push of the branch lands; the branch's own name unless given. */
    readonly pushesTo?: string;
    readonly pushes: Array<string>;
    readonly pushFails?: boolean;
    readonly moved?: "head" | "destination";
    readonly saved?: "private" | "on origin" | "on another remote" | "mixed" | "stale origin";
  }): MachinePlacement.ResolveAutomaticPlacementInput["git"] => {
    let pushed = false;
    let targets = 0;
    return {
      execute: ({ args, stdin }) => {
        if (args[0] === "branch") return runGit(pushed ? "  origin/feature\n" : "");
        if (args[0] === "remote") return runGit("https://example.invalid/project\n");
        if (
          args.some((arg) => arg.startsWith("refs/t3/saved-origin/")) &&
          !args.includes("refs/archive/t3-saved/")
        )
          return runGit("");
        if (args[0] === "symbolic-ref")
          return runGit(input.branch === null ? "" : `${input.branch}\n`);
        if (args.includes("refs/archive/t3-saved/")) {
          if (!input.saved) return runGit("");
          const heads =
            input.saved === "mixed" ? ["a".repeat(40), "b".repeat(40)] : ["a".repeat(40)];
          return runGit(heads.join("\n") + "\n");
        }
        if (args[0] === "rev-list") {
          assert.include(args, "--stdin");
          assert.include(stdin, "a".repeat(40));
          if (input.saved === "mixed") assert.include(stdin, "b".repeat(40));
          return runGit(
            input.saved === "on origin" ||
              (input.saved === "stale origin" && args.includes("--remotes=origin"))
              ? ""
              : "b".repeat(40) + "\n",
          );
        }
        if (args[0] === "for-each-ref") return runGit(`${input.defaultBranch ?? "main"}\n`);
        if (args.includes("HEAD^{commit}"))
          return runGit((targets === 1 && input.moved === "head" ? "e" : "d").repeat(40) + "\n");
        if (args[0] === "rev-parse") return runGit("origin/main\n");
        return Effect.die(`unexpected git ${args.join(" ")}`);
      },
      executeRemote: () => runGit(`${"c".repeat(40)}\trefs/heads/main\n`),
      resolvePushTarget: (_cwd, current) => {
        targets += 1;
        return Effect.succeed({
          remoteName: targets > 1 && input.moved === "destination" ? "other" : "origin",
          branchName: input.pushesTo ?? current.branch,
          viaPushRemote: false,
        });
      },
      pushCurrentBranch: (cwd, branch, options) => {
        input.pushes.push(`${cwd}:${branch}`);
        assert.deepInclude(options?.automatic, {
          head: "d".repeat(40),
          branchName: branch ?? "",
          remoteName: "origin",
        });
        if (input.pushFails === true) return Effect.fail(new Error("rejected") as never);
        pushed = true;
        return Effect.succeed({ status: "pushed" } as never);
      },
    };
  };

  it.effect.each(["head", "destination"] as const)(
    "keeps work here if the %s changes during peer placement",
    (moved) =>
      Effect.gen(function* () {
        const pushes: Array<string> = [];
        const placed = yield* place({
          here: fullHere,
          peers: [[PEER_A_ID, linuxPeer]],
          git: unpushedGit({ branch: "cs/feature", pushes, moved }),
        });
        assert.isUndefined(placed);
        assert.deepEqual(pushes, []);
      }),
  );

  it.effect.each(["private", "on another remote", "mixed", "on origin", "stale origin"] as const)(
    "only publishes a descendant if all saved work reached the destination (%s)",
    (saved) =>
      Effect.gen(function* () {
        const pushes: Array<string> = [];
        const placed = yield* place({
          here: fullHere,
          peers: [[PEER_A_ID, linuxPeer]],
          git: unpushedGit({ branch: "cs/feature", pushes, saved }),
        });
        assert.equal(placed, saved === "on origin" ? PEER_A_ID : undefined);
        assert.deepEqual(pushes, saved === "on origin" ? ["/wt/parent-feature:cs/feature"] : []);
      }),
  );

  it.effect("publishes the parent's unpushed branch once a peer wins, then places there", () =>
    Effect.gen(function* () {
      const pushes: Array<string> = [];
      const placed = yield* place({
        here: fullHere,
        peers: [[PEER_A_ID, linuxPeer]],
        git: unpushedGit({ branch: "cs/feature", pushes }),
      });
      assert.equal(placed, PEER_A_ID);
      assert.deepEqual(pushes, ["/wt/parent-feature:cs/feature"]);
    }),
  );

  it.effect("does not publish an unpushed branch when here wins", () =>
    Effect.gen(function* () {
      const pushes: Array<string> = [];
      const placed = yield* place({
        here: seats(0),
        peers: [[PEER_A_ID, linuxPeer]],
        git: unpushedGit({ branch: "cs/feature", pushes }),
      });
      assert.isUndefined(placed);
      assert.deepEqual(pushes, []);
    }),
  );

  it.effect("keeps unpushed work here when its push could land on a default branch, or fails", () =>
    Effect.gen(function* () {
      const pushes: Array<string> = [];
      for (const git of [
        unpushedGit({ branch: "main", pushes }),
        unpushedGit({ branch: "trunk", defaultBranch: "trunk", pushes }),
        unpushedGit({ branch: null, pushes }),
        unpushedGit({ branch: "origin/main", pushesTo: "main", pushes }),
      ]) {
        assert.isUndefined(yield* place({ here: fullHere, peers: [[PEER_A_ID, linuxPeer]], git }));
      }
      assert.deepEqual(pushes, []);
      const failed = yield* place({
        here: fullHere,
        peers: [[PEER_A_ID, linuxPeer]],
        git: unpushedGit({ branch: "cs/feature", pushes, pushFails: true }),
      });
      assert.isUndefined(failed);
      assert.deepEqual(pushes, ["/wt/parent-feature:cs/feature"]);
    }),
  );
});
