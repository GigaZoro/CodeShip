import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { countWaitForTurn } from "@t3tools/shared/landingMetrics";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { MemoryShortage } from "@t3tools/contracts/hostMemory";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError, type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import type { ScheduledTaskCapExemption } from "@t3tools/contracts/scheduledTask";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import { makeGitDiskDirectoryReader } from "../worktreesDirectory.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  type ActiveTurnWorkspace,
  type BlockedResultValidationState,
  type ProjectionOpenCommandTask,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
  type ProjectionTurnCommandCheckout,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as MachinePlacement from "./MachinePlacement.ts";
import { withIsolatedMachineChecks } from "./MachinePlacement.testkit.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as RepoCapTuner from "./RepoCapTuner.ts";
import * as RepoCapTuning from "./RepoCapTuning.ts";
import { withRepoSlotOrUserRequest } from "./RepoCapUserRequest.ts";
import * as RepoConcurrencyAdmission from "./RepoConcurrencyAdmission.ts";
import { isNonImplementationThread } from "./ThreadIntent.ts";
import * as RepoSlotReservations from "./RepoSlotReservations.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
import * as AdmissionJournal from "./AdmissionJournal.ts";
import { layerLiftedProcessDeadlines } from "../testUtils/liftedProcessDeadlines.ts";
import { TEST_MACHINE_SEATS } from "../testUtils/machineSeats.ts";

const GIB = 1024 ** 3;
const LOCAL_ENV_ID = EnvironmentId.make("env:local");
const PEER_A_ID = EnvironmentId.make("env:peer-a");
const PEER_B_ID = EnvironmentId.make("env:peer-b");
const TARGET_PROJECT_ID = ProjectId.make("project:codeship");
const OTHER_PROJECT_ID = ProjectId.make("project:other");
const NONGIT_PROJECT_ID = ProjectId.make("project:scratch");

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

// A clone of the fork with no upstream remote: the same group as REPO_IDENTITY, fewer keys.
const FORK_ONLY_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/gigazoro/codeship",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/gigazoro/codeship.git",
  },
};

// A clone of upstream with no fork remote: the same group again, the other key only.
const UPSTREAM_ONLY_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/pingdotgg/t3code",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/pingdotgg/t3code.git",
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

function makeLink(
  environmentId: EnvironmentId,
  overrides: Partial<PeerLinkSummary> = {},
): PeerLinkSummary {
  return {
    environmentId,
    label: overrides.label ?? environmentId,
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

const HOST_SNAPSHOT: HostResourcesSnapshot = {
  sampledAt: 1_000,
  cpuUtilization: 0.2,
  cpuCount: 8,
  availableMemoryBytes: 24 * GIB,
  totalMemoryBytes: 32 * GIB,
  loadAverage: [1, 1, 1],
};

/** The held run that delivers a result to this chat. */
const runOf = (threadId: ThreadId) => RunId.make(`run:${threadId}`);

function makeAdmissionDependencies(input: {
  readonly statfs?: HostResources.StatFs;
  readonly activeWorkspaces?: ReadonlyArray<ActiveTurnWorkspace>;
  readonly activeWorkspacesError?: ProjectionStoreSetupError;
  readonly afterActiveTurnWorkspaces?: Effect.Effect<void>;
  readonly openCommands?: ReadonlyArray<ProjectionOpenCommandTask>;
  readonly turnCommands?: ReadonlyArray<ProjectionTurnCommandCheckout>;
  /** Where chats between turns go on working. */
  readonly resumeCheckouts?: ReadonlyMap<ThreadId, ReadonlyArray<string>>;
  readonly worktrees?: Effect.Success<
    ReturnType<ProjectionStoreV2["Service"]["getRepoCapacityWorktrees"]>
  >;
  readonly threads?: ReadonlyMap<ThreadId, OrchestrationV2AppThread>;
  readonly getThreadError?: (threadId: ThreadId) => ProjectionStoreSetupError | undefined;
  readonly awaitingLanding?: ReadonlyArray<ThreadId>;
  /** Changes under way that are not ready to land: sent back, or with checks still red. */
  readonly inFlight?: ReadonlyArray<ThreadId>;
  /** Threads whose turn only waits on another thread. */
  readonly blocked?: ReadonlySet<ThreadId>;
  readonly drainSenders?: ReadonlyArray<ThreadId>;
  /** Chats whose command or delegate result waits for a seat, in the order the results arrived. */
  readonly heldResults?: ReadonlyArray<ThreadId>;
  readonly onHeldResultsRead?: () => void;
  readonly onBlockedValidationRead?: () => void;
  readonly onThreadRecordsRead?: () => void;
  readonly memoryShortage?: MemoryShortage;
  /** Chats that work for a schedule the cap exempts. */
  readonly capExemptions?: ReadonlyMap<ThreadId, ScheduledTaskCapExemption>;
  readonly peerLinks?: ReadonlyArray<PeerLinkSummary>;
  readonly onPeerList?: () => PeerLinks.PeerLinks["Service"]["list"];
  readonly onStoredList?: () => PeerLinks.PeerLinks["Service"]["listStored"];
  readonly peerLinksEnabled?: () => boolean;
  readonly onPeerCall?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
  readonly onPeerCallIfAvailable?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<Option.Option<unknown>, OrchestratorMcpFailure>;
  /** Omit the legacy shadow-mode fallback so tests exercise the live default admission mode. */
  readonly useDefaultAdmissionMode?: boolean;
}) {
  const projectsMap = new Map<ProjectId, Project>([
    [TARGET_PROJECT_ID, makeProject(TARGET_PROJECT_ID, REPO_IDENTITY)],
    [OTHER_PROJECT_ID, makeProject(OTHER_PROJECT_ID, OTHER_REPO_IDENTITY)],
    [NONGIT_PROJECT_ID, makeProject(NONGIT_PROJECT_ID, null)],
  ]);
  const threads = input.threads ?? new Map<ThreadId, OrchestrationV2AppThread>();
  return Layer.mergeAll(
    input.useDefaultAdmissionMode === true
      ? Layer.empty
      : ConfigProvider.layerAdd(
          ConfigProvider.fromEnv({ env: { T3CODE_IMPLEMENTATION_ADMISSION: "shadow" } }),
        ),
    Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
    MemoryAdmission.layerTest(input.memoryShortage ?? null),
    Layer.succeed(
      HostResources.WorkspaceStatFs,
      input.statfs ?? (async () => ({ blocks: 2 * GIB, bsize: 1, bavail: GIB })),
    ),
    Layer.succeed(HostResources.HostResources, {
      read: Effect.succeed(HOST_SNAPSHOT),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(LOCAL_ENV_ID),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getWithRepositoryIdentity: (projectId) =>
        Effect.succeed(Option.fromUndefinedOr(projectsMap.get(projectId))),
    }),
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      readRepositoryIdentity: (path) =>
        Effect.succeed(
          path.startsWith("/wt/other")
            ? OTHER_REPO_IDENTITY
            : path.startsWith("/wt/fork-only")
              ? FORK_ONLY_IDENTITY
              : path.startsWith("/wt/upstream-only")
                ? UPSTREAM_ONLY_IDENTITY
                : path.startsWith("/wt/codeship") || path === `/workspace/${TARGET_PROJECT_ID}`
                  ? REPO_IDENTITY
                  : path === `/workspace/${OTHER_PROJECT_ID}`
                    ? OTHER_REPO_IDENTITY
                    : null,
        ),
    }),
    Layer.mock(ProjectionStoreV2)({
      getActiveTurnWorkspaces: () =>
        Effect.suspend(() => {
          if (input.activeWorkspacesError !== undefined) {
            return Effect.fail(input.activeWorkspacesError);
          }
          const snapshot = [...(input.activeWorkspaces ?? [])];
          return (input.afterActiveTurnWorkspaces ?? Effect.void).pipe(Effect.as(snapshot));
        }),
      getOpenCommandTasks: Effect.succeed(input.openCommands ?? []),
      getThreadOpenCommandTasks: (threadId) =>
        Effect.succeed(
          (input.openCommands ?? []).filter((task) => task.parentThreadId === threadId),
        ),
      getTurnCommandCheckouts: (threadId) =>
        Effect.succeed(
          (input.turnCommands ?? []).filter(
            (checkout) => threadId === undefined || checkout.threadId === threadId,
          ),
        ),
      getThreadResumeCheckouts: (threadId) =>
        Effect.succeed(input.resumeCheckouts?.get(threadId) ?? []),
      getRepoCapacityWorktrees: () => Effect.succeed(input.worktrees ?? []),
      getThreadsAwaitingLanding: Effect.succeed(input.awaitingLanding ?? []),
      countThreadsWithHeldResults: ({ excluding, before, limit }) =>
        Effect.sync(() => {
          input.onHeldResultsRead?.();
          const held = input.heldResults ?? [];
          const inFront =
            before === undefined ? held : held.slice(0, held.map(runOf).indexOf(before));
          const waiting = inFront.filter((id) => {
            const thread = threads.get(id);
            return (
              !excluding.includes(id) &&
              (thread === undefined || !isNonImplementationThread(thread))
            );
          });
          return Math.min(limit, new Set(waiting).size);
        }),
      getBlockedResultValidationStates: (threadIds) =>
        Effect.sync(() => {
          input.onBlockedValidationRead?.();
          const states = new Map<ThreadId, BlockedResultValidationState>();
          for (const id of threadIds) {
            const found = threads.get(id);
            if (found === undefined) continue;
            states.set(id, {
              updatedAt: found.updatedAt,
              runtimeMode: found.runtimeMode,
              worktreePath: found.worktreePath,
              limitRecoveryRunId: found.limitRecovery?.runId ?? null,
              hasActiveRun: false,
              queuedSignature: "",
            });
          }
          return states;
        }),
      hasChangeInFlight: (threadId) =>
        Effect.succeed(
          [...(input.awaitingLanding ?? []), ...(input.inFlight ?? [])].includes(threadId),
        ),
      hasDrainSender: (threadIds) =>
        Effect.succeed(threadIds.some((id) => input.drainSenders?.includes(id) === true)),
      getScheduledCapExemption: (threadId) =>
        Effect.succeed(input.capExemptions?.get(threadId) ?? null),
      getThread: (threadId) => {
        const injectedError = input.getThreadError?.(threadId);
        if (injectedError !== undefined) return Effect.fail(injectedError);
        const found = threads.get(threadId);
        return found === undefined
          ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
          : Effect.succeed(found);
      },
      getThreadRecords: ((threadId: ThreadId) => {
        input.onThreadRecordsRead?.();
        const found = threads.get(threadId);
        return found === undefined
          ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
          : Effect.succeed({ thread: found, runs: [] });
      }) as ProjectionStoreV2["Service"]["getThreadRecords"],
      isBlockedOnThreadWait: (threadId) => Effect.succeed(input.blocked?.has(threadId) === true),
    }),
    Layer.mock(PeerLinks.PeerLinks)({
      enabled: Effect.sync(() => input.peerLinksEnabled?.() ?? true),
      list: Effect.suspend(() => input.onPeerList?.() ?? Effect.succeed(input.peerLinks ?? [])),
      listStored: Effect.suspend(
        () => input.onStoredList?.() ?? Effect.succeed(input.peerLinks ?? []),
      ),
    }),
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      callIfAvailable: (callInput) =>
        (input.onPeerCallIfAvailable?.(callInput.environmentId) ??
          (input.onPeerCall !== undefined
            ? input.onPeerCall(callInput.environmentId).pipe(Effect.asSome)
            : Effect.succeedSome({
                capacity: { activeImplementationThreadsByRepo: {} },
              }))) as never,
    }),
  );
}

function makeAdmissionLayer(
  input: Parameters<typeof makeAdmissionDependencies>[0] & {
    readonly options?: RepoConcurrencyAdmission.RepoConcurrencyAdmissionOptions;
  },
) {
  return RepoConcurrencyAdmission.layerLive(input.options).pipe(
    Layer.provide(makeAdmissionDependencies(input)),
  );
}

const layerLiveGit = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, layerLiftedProcessDeadlines)),
);

describe("RepoConcurrencyAdmission helpers", () => {
  it("takes per-machine max across alias keys without double-counting", () => {
    assert.equal(
      RepoConcurrencyAdmission.maxRepoCountForKeys(
        {
          "github.com/pingdotgg/t3code": 2,
          "github.com/gigazoro/codeship": 2,
          "github.com/gigazoro/other-repo": 9,
        },
        ["github.com/pingdotgg/t3code", "github.com/gigazoro/codeship"],
      ),
      2,
    );
    assert.equal(RepoConcurrencyAdmission.maxRepoCountForKeys(undefined, ["a"]), 0);
    assert.equal(RepoConcurrencyAdmission.maxRepoCountForKeys({ a: Number.NaN }, ["a"]), 0);
  });

  it("formats repo_capacity_full failures with counts, machine breakdown, batch size, and exemption guidance", () => {
    const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure({
      allowed: false,
      activeCount: 3,
      requestedCount: 2,
      limit: 4,
      repoKey: "github.com/pingdotgg/t3code",
      breakdown: [
        { environmentId: "local", label: "local", count: 2 },
        { environmentId: PEER_A_ID, label: "Mac", count: 1 },
        { environmentId: PEER_B_ID, label: "Idle", count: 0 },
      ],
    });
    assert.equal(failure.code, "repo_capacity_full");
    assert.include(failure.message, "github.com/pingdotgg/t3code");
    assert.include(failure.message, "3/4");
    assert.include(failure.message, "local: 2, Mac: 1");
    assert.notInclude(failure.message, "Idle");
    assert.include(failure.message, "while requesting 2 more");
    assert.include(failure.message, 'capExemption: "broken_main" or "incident"');
  });

  it.each(["machine_full", "main_red"] as const)(
    "names the %s gate on the refusal so callers can tell the gates apart",
    (gateFailure) => {
      const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure({
        allowed: false,
        activeCount: 2,
        requestedCount: 1,
        limit: 2,
        repoKey: "github.com/pingdotgg/t3code",
        breakdown: [{ environmentId: "local", label: "local", count: 2 }],
        gateFailure,
      });
      assert.deepEqual([failure.code, failure.gateFailure], ["repo_capacity_full", gateFailure]);
    },
  );

  const place = {
    scopeKey: "AB#1",
    since: "2026-12-22T08:00:00.000Z",
    expiresAt: "2026-12-22T10:00:00.000Z",
  };
  it.each<
    Pick<RepoConcurrencyAdmission.RepoConcurrencyDecision, "gateFailure" | "reservation"> & {
      readonly refusal: string;
      readonly frees: RegExp;
      readonly hint?: RegExp;
    }
  >([
    {
      refusal: "a full repository",
      frees: /land idle work, or settle or archive an abandoned thread/,
      hint: /hold the next free slot\./,
    },
    {
      refusal: "a full repository, for a launch that holds a place",
      reservation: place,
      frees: /land idle work or settle an abandoned thread to free a slot sooner/,
    },
    {
      refusal: "a full machine",
      gateFailure: "machine_full",
      frees: /A seat frees when a running turn ends; idle work holds none/,
      hint: /hold the next free seat\./,
    },
    {
      refusal: "a full machine, for a launch that holds a place",
      gateFailure: "machine_full",
      reservation: { ...place, seatOnly: true },
      frees: /A seat frees when a running turn ends; idle work holds none/,
    },
    {
      refusal: "red main",
      gateFailure: "main_red",
      frees: /Repairing main lets it start sooner; freeing a slot or a seat does not/,
    },
    {
      refusal: "red main, for a launch that holds a place",
      gateFailure: "main_red",
      reservation: { ...place, seatOnly: true },
      frees: /Repairing main lets it start sooner; freeing a slot or a seat does not/,
    },
  ])("says only what ends the refusal for $refusal", ({ refusal: _, frees, hint, ...refused }) => {
    const { message } = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(
      {
        allowed: false,
        activeCount: 2,
        requestedCount: 1,
        limit: 2,
        repoKey: "github.com/gigazoro/codeship",
        breakdown: [],
        ...refused,
      },
      { canHoldPlace: true },
    );
    assert.match(message, frees);
    if (refused.gateFailure) assert.notMatch(message, /[Ff]ree a slot|abandoned thread/);
    if (hint) assert.match(message, hint);
  });

  it("refuses a start short of memory as memory_short, not as a full repository", () => {
    const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure({
      allowed: false,
      activeCount: 0,
      requestedCount: 1,
      limit: 2,
      repoKey: null,
      breakdown: [],
      memoryShortage: {
        kind: "available",
        totalBytes: 32 * GIB,
        availableBytes: 1024,
        reserveBytes: 2 * GIB,
      },
    });
    assert.equal(failure.code, "memory_short");
    assert.notInclude(failure.message, "Repository concurrency limit");
  });

  it("describes the cap in a queued reason without refusing or telling the sender to resend", () => {
    const reason = RepoConcurrencyAdmission.formatRepoCapQueuedReason({
      allowed: false,
      activeCount: 4,
      requestedCount: 1,
      limit: 4,
      repoKey: "github.com/pingdotgg/t3code",
      breakdown: [{ environmentId: LOCAL_ENV_ID, label: "local", count: 4 }],
    });
    assert.include(reason, "github.com/pingdotgg/t3code");
    assert.include(reason, "4/4");
    assert.include(reason, "do not resend");
    assert.notInclude(reason, "Wait for an active");
  });
});

describe("repoCapQueuedReason", () => {
  const held = { queueHeldByRepoCap: true as const };
  const decision = {
    allowed: false,
    activeCount: 4,
    requestedCount: 1,
    limit: 4,
    repoKey: "github.com/gigazoro/codeship",
    breakdown: [],
  };

  it("gives a send held at the cap the cap's reason", () => {
    const reason = RepoConcurrencyAdmission.formatRepoCapQueuedReason(decision);
    assert.equal(
      RepoConcurrencyAdmission.repoCapQueuedReason(held, { queued: true, value: 1, reason }),
      reason,
    );
  });

  it("explains automatic disk retries only for a queued request", () => {
    const full = {
      ...decision,
      diskShortage: { volume: "worktree" as const, freeBytes: 1234, floorBytes: 2 * 1024 ** 3 },
    };
    const reason = RepoConcurrencyAdmission.formatRepoCapQueuedReason(full);
    assert.include(reason, "retry automatically");
    assert.include(reason, "worktree volume");
    assert.include(reason, "2 GiB");
    assert.notInclude(reason, "1234 bytes");
    const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(full);
    assert.equal(failure.freeBytes, 1234);
    assert.notInclude(failure.message, "automatically");
  });

  it("explains a send that joined the line, or was retried, from its run alone", () => {
    const reason = RepoConcurrencyAdmission.repoCapQueuedReason(held, { queued: false, value: 1 });
    assert.include(reason, "do not resend or resume it");
  });

  it("says nothing for a send that is not waiting for a slot", () => {
    assert.isUndefined(
      RepoConcurrencyAdmission.repoCapQueuedReason({}, { queued: false, value: 1 }),
    );
  });

  it("says nothing when a race steered or started the run despite a full probe", () => {
    const reason = RepoConcurrencyAdmission.formatRepoCapQueuedReason(decision);
    assert.isUndefined(
      RepoConcurrencyAdmission.repoCapQueuedReason({}, { queued: true, value: 1, reason }),
    );
  });
});

describe("withRepoSlotOrHold", () => {
  const full: RepoConcurrencyAdmission.RepoConcurrencyDecision = {
    allowed: false,
    activeCount: 4,
    requestedCount: 1,
    limit: 4,
    repoKey: "github.com/pingdotgg/t3code",
    breakdown: [{ environmentId: LOCAL_ENV_ID, label: "local", count: 4 }],
  };
  const projectId = ProjectId.make("project:cap");
  const threadId = ThreadId.make("thread:idle");
  const run = (
    admission: Option.Option<RepoConcurrencyAdmission.RepoConcurrencyAdmission["Service"]>,
    wakesIdleThread = true,
  ) => {
    const uses: Array<boolean> = [];
    return {
      uses,
      outcome: RepoConcurrencyAdmission.withRepoSlotOrHold({
        admission,
        wakesIdleThread,
        projectId,
        wakeThreadId: threadId,
        use: (hold) => Effect.sync(() => (uses.push(hold), hold ? "held" : "started")),
      }),
    };
  };

  it.effect("holds the send at a full cap instead of failing, and says why", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const { uses, outcome } = run(Option.some(admission));
      const result = yield* outcome;
      assert.deepEqual(uses, [true]);
      assert.equal(result.value, "held");
      assert.isTrue(result.queued);
      if (!result.queued) return;
      assert.include(result.reason, "4/4 active or landing implementation threads");
      assert.include(result.reason, "starts by itself");
      assert.notInclude(result.reason, "repo_capacity_full");
    }).pipe(Effect.provide(RepoConcurrencyAdmission.layerTest(() => Effect.succeed(full)))),
  );

  it.effect("starts the send in a free slot, checking for the woken thread", () => {
    const checks: Array<RepoConcurrencyAdmission.RepoConcurrencyCheckInput> = [];
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const { uses, outcome } = run(Option.some(admission));
      const result = yield* outcome;
      assert.deepEqual(uses, [false]);
      assert.deepEqual(result, { queued: false, value: "started" });
      assert.deepEqual(checks, [{ projectId, wakeThreadId: threadId }]);
    }).pipe(
      Effect.provide(
        RepoConcurrencyAdmission.layerTest((input) =>
          Effect.sync(() => {
            checks.push(input);
            return { ...full, allowed: true, activeCount: 1 };
          }),
        ),
      ),
    );
  });

  it.effect("runs a send that wakes no idle thread without asking the cap", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const { uses, outcome } = run(Option.some(admission), false);
      assert.deepEqual(yield* outcome, { queued: false, value: "started" });
      assert.deepEqual(uses, [false]);
    }).pipe(
      Effect.provide(
        RepoConcurrencyAdmission.layerTest(() =>
          Effect.die("a send that wakes nothing must not be checked against the cap"),
        ),
      ),
    ),
  );

  it.effect("starts the send when no admission service is present", () =>
    Effect.gen(function* () {
      const { uses, outcome } = run(Option.none());
      assert.deepEqual(yield* outcome, { queued: false, value: "started" });
      assert.deepEqual(uses, [false]);
    }),
  );

  it.effect(
    "re-enters admission once when an unreserved active-thread send refuses because the thread became idle",
    () => {
      const calls: Array<{ readonly hold: boolean; readonly requireActive: boolean | undefined }> =
        [];
      const checks: Array<RepoConcurrencyAdmission.RepoConcurrencyCheckInput> = [];
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const result = yield* RepoConcurrencyAdmission.withRepoSlotOrHold({
          admission: Option.some(admission),
          wakesIdleThread: false,
          retryAdmissionIfBecameIdle: true,
          projectId,
          wakeThreadId: threadId,
          use: (hold, options) => {
            calls.push({ hold, requireActive: options?.requireActive });
            if (options?.requireActive === true) return Effect.fail("admission_required" as const);
            return Effect.succeed(hold ? "held" : "started");
          },
          isAdmissionRequiredError: (error) => error === "admission_required",
        });
        assert.deepEqual(calls, [
          { hold: false, requireActive: true },
          { hold: true, requireActive: undefined },
        ]);
        assert.deepEqual(checks, [{ projectId, wakeThreadId: threadId }]);
        assert.isTrue(result.queued);
        assert.equal(result.value, "held");
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerTest((input) =>
            Effect.sync(() => {
              checks.push(input);
              return full;
            }),
          ),
        ),
      );
    },
  );
});

describe("wakesIdleImplementationThread", () => {
  type WakeInput = Parameters<typeof RepoConcurrencyAdmission.wakesIdleImplementationThread>[0];
  const idle = {
    thread: {
      id: ThreadId.make("thread:idle"),
      archivedAt: null,
      interactionMode: "default",
    },
  } as unknown as WakeInput["target"];
  const wakes = (overrides: Partial<WakeInput>) =>
    RepoConcurrencyAdmission.wakesIdleImplementationThread({
      target: idle,
      senderThreadId: ThreadId.make("thread:sender"),
      linkedCaller: false,
      mode: "auto",
      ...overrides,
    });
  const target = (
    thread: Partial<WakeInput["target"]["thread"]>,
    runs?: ReadonlyArray<{ readonly status: string }>,
  ) =>
    ({
      thread: { ...idle.thread, ...thread },
      ...(runs === undefined ? {} : { runs }),
    }) as unknown as WakeInput["target"];

  it("gates an agent's or a linked environment's send to an idle implementation thread", () => {
    assert.deepEqual(
      [
        wakes({}),
        wakes({ mode: "queue" }),
        wakes({ senderThreadId: undefined, linkedCaller: true }),
        wakes({ target: target({}, [{ status: "completed" }, { status: "queued" }]) }),
      ],
      [true, true, true, true],
    );
  });

  it("leaves people, self-sends, steering, archived, busy, and read-only threads ungated", () => {
    assert.deepEqual(
      [
        wakes({ senderThreadId: undefined }),
        wakes({ senderThreadId: idle.thread.id }),
        wakes({ mode: "steer" }),
        wakes({ mode: "restart" }),
        wakes({ target: target({ archivedAt: "2026-11-29T00:00:00.000Z" as never }) }),
        wakes({ target: target({}, [{ status: "waiting" }]) }),
        wakes({ target: target({ interactionMode: "plan" }) }),
        wakes({ target: target({ tags: ["review"] }) }),
      ],
      [false, false, false, false, false, false, false, false],
    );
  });
});

const gateSettings = (mode: "enforce" | "shadow", seats: number) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        T3CODE_IMPLEMENTATION_ADMISSION: mode,
        T3CODE_MACHINE_IMPLEMENTATION_SLOTS: String(seats),
      },
    }),
  );

const SHORT_MEMORY = {
  kind: "available",
  totalBytes: 32 * GIB,
  availableBytes: GIB,
  reserveBytes: 2 * GIB,
} as const satisfies MemoryShortage;

const recordingJournal = (records: Array<Record<string, unknown>>) =>
  Layer.succeed(AdmissionJournal.AdmissionJournal, {
    recent: Effect.succeed([]),
    record: (decision) => Effect.sync(() => void records.push(decision as Record<string, unknown>)),
  });
const recordingMainChecks = (
  responses: string | Readonly<Record<string, string>>,
  queried: Array<string>,
) =>
  Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
    string: (command) =>
      Effect.sync(() => {
        const args = (command._tag === "StandardCommand" ? command.args : []).filter(
          (arg): arg is string => typeof arg === "string",
        );
        const owner = args.find((arg) => arg.startsWith("owner="))?.slice("owner=".length);
        const name = args.find((arg) => arg.startsWith("name="))?.slice("name=".length);
        const repoKey =
          owner !== undefined && name !== undefined ? `github.com/${owner}/${name}` : "unknown";
        queried.push(repoKey);
        return typeof responses === "string" ? responses : (responses[repoKey] ?? "PENDING");
      }),
  });

describe("RepoConcurrencyAdmission.check", () => {
  it.effect("admits the same local batch with zero or three reachable peers", () =>
    Effect.gen(function* () {
      for (const reachable of [0, 3]) {
        const links = Array.from({ length: reachable }, (_, i) =>
          makeLink(EnvironmentId.make(`env:busy-${i}`)),
        );
        const layer = makeAdmissionLayer({
          peerLinks: links,
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: { "github.com/gigazoro/codeship": 100 },
                finishedChangesByRepo: {},
              },
            }),
        }).pipe(Layer.provide(gateSettings("enforce", 2)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          assert.isTrue(
            (yield* admission.check({ projectId: TARGET_PROJECT_ID, requestedCount: 2 })).allowed,
          );
          assert.isFalse(
            (yield* admission.check({ projectId: TARGET_PROJECT_ID, requestedCount: 3 })).allowed,
          );
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("admits new work while changes wait to land, in shadow and enforced admission", () =>
    Effect.gen(function* () {
      for (const mode of ["shadow", "enforce"] as const) {
        const layer = makeAdmissionLayer({
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: {},
                finishedChangesByRepo: { "github.com/gigazoro/codeship": 2 },
              },
            }),
        }).pipe(Layer.provide(gateSettings(mode, 8)));
        const result = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((service) =>
          service.check({ projectId: TARGET_PROJECT_ID }),
        ).pipe(Effect.provide(layer));
        assert.isTrue(result.allowed, mode);
      }
    }),
  );

  const gateThread = {
    projectId: TARGET_PROJECT_ID,
    interactionMode: "default",
    runtimeMode: "full-access",
    worktreePath: null,
    updatedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
    archivedAt: null,
  } as unknown as OrchestrationV2AppThread;
  const turnIn = (threadId: ThreadId) => ({
    threadId,
    projectId: TARGET_PROJECT_ID,
    worktreePath: `/worktrees/${threadId}`,
  });

  it.effect("a parent waiting for its reviewer leaves a one-seat host free, then asks for it", () =>
    Effect.gen(function* () {
      const parent = ThreadId.make("thread:parent");
      const reviewer = ThreadId.make("thread:reviewer");
      const activeWorkspaces = [turnIn(parent)];
      const worktrees = [
        {
          threadId: parent,
          projectId: TARGET_PROJECT_ID,
          revision: "initial",
          wakeReason: "active delegate" as const,
        },
      ];
      const layer = makeAdmissionLayer({
        activeWorkspaces,
        worktrees,
        threads: new Map([
          [parent, gateThread],
          [reviewer, { ...gateThread, tags: ["review"] }],
        ]),
      }).pipe(Layer.provide(gateSettings("enforce", 1)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const newWork = { projectId: TARGET_PROJECT_ID };
        const result = { ...newWork, wakeThreadId: parent, resumesResult: runOf(parent) };
        // The parent's turn still runs beside its reviewer, which needs no seat.
        activeWorkspaces.push(turnIn(reviewer));
        const during = yield* admission.check(newWork);
        assert.deepEqual([during.gateFailure, during.activeCount], ["machine_full", 1]);
        activeWorkspaces.shift();
        assert.equal((yield* admission.check(newWork)).activeCount, 0);

        const taken = yield* admission.withReservation(newWork, () => admission.check(result));
        assert.isTrue(taken.admitted);
        if (taken.admitted) {
          assert.deepEqual([taken.value.allowed, taken.value.gateFailure], [false, "machine_full"]);
        }
        assert.isTrue((yield* admission.check(result)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("starts exempt work on a full host and holds its seats while it starts", () =>
    Effect.gen(function* () {
      for (const [seats, requestedCount] of [
        [0, 1],
        [2, 2],
      ] as const) {
        const layer = makeAdmissionLayer({}).pipe(Layer.provide(gateSettings("enforce", seats)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const ordinary = admission.check({ projectId: TARGET_PROJECT_ID });
          const exempt = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, requestedCount, exempt: true },
            () => ordinary,
          );
          assert.isTrue(exempt.admitted);
          if (exempt.admitted) assert.equal(exempt.value.gateFailure, "machine_full");
          assert.equal((yield* ordinary).allowed, seats > 0);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("lets exempt work skip every probe in shadow mode", () =>
    Effect.gen(function* () {
      let peerLists = 0;
      const layer = makeAdmissionLayer({
        onPeerList: () => Effect.sync(() => (peerLists++, [])),
      }).pipe(Layer.provide(gateSettings("shadow", 0)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: TARGET_PROJECT_ID, exempt: true } as const;
        assert.isTrue((yield* admission.check(input)).allowed);
        assert.isTrue((yield* admission.withReservation(input, () => Effect.void)).admitted);
        assert.equal(peerLists, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  // No T3CODE_IMPLEMENTATION_ADMISSION: the default, enforce mode.
  const defaultModeSettings = (seats: number) =>
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { T3CODE_MACHINE_IMPLEMENTATION_SLOTS: String(seats) } }),
    );
  const overAdmittedPeer = {
    capacity: {
      activeImplementationThreadsByRepo: { "github.com/gigazoro/codeship": 18 },
      finishedChangesByRepo: {},
    },
  };

  it.effect(
    "defaults to enforce mode without T3CODE_IMPLEMENTATION_ADMISSION and admits past legacy repo caps while honoring shadow rollback",
    () =>
      Effect.gen(function* () {
        const records: Array<Record<string, unknown>> = [];
        const enforcedLayer = makeAdmissionLayer({
          useDefaultAdmissionMode: true,
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () => Effect.succeed(overAdmittedPeer),
          options: { limit: 3 },
        }).pipe(Layer.provide(defaultModeSettings(8)), Layer.provide(recordingJournal(records)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const decision = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.isTrue(decision.allowed);
          assert.equal(records.at(-1)?.mode, "enforce");
        }).pipe(Effect.provide(enforcedLayer));

        const shadowLayer = makeAdmissionLayer({
          useDefaultAdmissionMode: true,
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () => Effect.succeed(overAdmittedPeer),
          options: { limit: 3 },
        }).pipe(Layer.provide(gateSettings("shadow", 8)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const decision = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.isFalse(decision.allowed);
        }).pipe(Effect.provide(shadowLayer));

        const emptyEnvLayer = makeAdmissionLayer({
          useDefaultAdmissionMode: true,
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () => Effect.succeed(overAdmittedPeer),
          options: { limit: 3 },
        }).pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_IMPLEMENTATION_ADMISSION: "",
                  T3CODE_MACHINE_IMPLEMENTATION_SLOTS: "8",
                },
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const decision = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.isTrue(decision.allowed);
        }).pipe(Effect.provide(emptyEnvLayer));
      }),
  );

  it.effect("admits a drain in shadow mode without probing peers at 18/3", () =>
    Effect.gen(function* () {
      let probes = 0;
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({
        peerLinks: [makeLink(PEER_A_ID)],
        onPeerCall: () => Effect.sync(() => (probes++, overAdmittedPeer)),
        options: { limit: 3 },
      }).pipe(Layer.provide(gateSettings("shadow", 8)), Layer.provide(recordingJournal(records)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const drain = { projectId: TARGET_PROJECT_ID, scheduledPurpose: "drain" } as const;
        const precheck = yield* admission.check(drain);
        const reserved = yield* admission.withReservation(drain, () => Effect.void);
        assert.deepEqual([precheck.allowed, reserved.admitted, probes], [true, true, 0]);
        assert.deepEqual(
          records.map((record) => [record.mode, record.purpose, record.wouldAdmit]),
          [
            ["shadow", "drain", true],
            ["shadow", "drain", true],
          ],
        );
        const ordinary = yield* admission.check({ projectId: TARGET_PROJECT_ID });
        assert.isFalse(ordinary.allowed);
        assert.equal(probes, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    { exemption: undefined, fullRepository: false, fullMachine: false },
    { exemption: "broken_main", fullRepository: true, fullMachine: true },
    { exemption: "incident", fullRepository: true, fullMachine: true },
    { exemption: "drain", fullRepository: true, fullMachine: false },
  ] as const)(
    "wakes a chat as its schedule's own start: %o",
    ({ exemption, fullRepository, fullMachine }) =>
      Effect.gen(function* () {
        const chat = ThreadId.make("thread:scheduled");
        const busy = ThreadId.make("thread:busy");
        const wake = { projectId: TARGET_PROJECT_ID, wakeThreadId: chat };
        const admits = (input: Parameters<typeof makeAdmissionLayer>[0], seats: number) =>
          Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            const { allowed } = yield* admission.check(wake);
            const { admitted } = yield* admission.withReservation(wake, () => Effect.void);
            assert.equal(admitted, allowed);
            return admitted;
          }).pipe(
            Effect.provide(
              makeAdmissionLayer({
                threads: new Map([
                  [chat, gateThread],
                  [busy, gateThread],
                ]),
                ...(exemption === undefined ? {} : { capExemptions: new Map([[chat, exemption]]) }),
                ...input,
              }).pipe(Layer.provide(gateSettings("shadow", seats))),
            ),
          );
        const repositoryAtCap = {
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () => Effect.succeed(overAdmittedPeer),
          options: { limit: 3 },
        };
        assert.equal(yield* admits(repositoryAtCap, 8), fullRepository);
        const machineAtCap = { ...repositoryAtCap, activeWorkspaces: [turnIn(busy)] };
        assert.equal(yield* admits(machineAtCap, 1), fullMachine);
      }),
  );

  it.effect.each(["shadow", "enforce"] as const)(
    "gives a waiting drain the first safe retry ahead of repeated writers in another repository (%s)",
    (mode) =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const writer = { projectId: OTHER_PROJECT_ID };
        const drain = { projectId: TARGET_PROJECT_ID, scheduledPurpose: "drain" } as const;
        const occupied = yield* admission.withReservation(writer, () => admission.check(drain));
        assert.isTrue(occupied.admitted);
        if (occupied.admitted) assert.equal(occupied.value.gateFailure, "machine_full");

        const winners: string[] = [];
        for (let attempt = 0; attempt < 3; attempt++) {
          yield* TestClock.adjust("2 minutes");
          const first = yield* admission.withReservation(writer, () =>
            Effect.gen(function* () {
              winners.push("writer");
              assert.isFalse((yield* admission.withReservation(drain, () => Effect.void)).admitted);
            }),
          );
          if (!first.admitted) {
            const review = yield* admission.withReservation(drain, () =>
              Effect.gen(function* () {
                winners.push("drain");
                assert.isFalse((yield* admission.check(writer)).allowed);
              }),
            );
            assert.isTrue(review.admitted);
            break;
          }
        }
        assert.deepEqual(winners, ["drain"]);
        assert.isTrue((yield* admission.withReservation(writer, () => Effect.void)).admitted);
      }).pipe(Effect.provide(makeAdmissionLayer({}).pipe(Layer.provide(gateSettings(mode, 1))))),
  );

  it.effect.each(["shadow", "enforce"] as const)(
    "a chat waiting for its command takes a seat only once its result's turn runs (%s)",
    (mode) =>
      Effect.gen(function* () {
        const parent = ThreadId.make("thread:command-parent");
        const turns: ActiveTurnWorkspace[] = [];
        const commands: ProjectionOpenCommandTask[] = [
          {
            parentThreadId: parent,
            taskId: NodeId.make("node:command"),
            threadTitle: "Command parent",
            threadClosed: null,
            label: null,
            command: "node tools/machine-test-gate.mjs -- node test",
            cwd: `/workspace/${TARGET_PROJECT_ID}`,
          },
        ];
        const layer = makeAdmissionLayer({
          activeWorkspaces: turns,
          openCommands: commands,
          threads: new Map([[parent, gateThread]]),
        }).pipe(Layer.provide(gateSettings(mode, 1)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const writer = { projectId: OTHER_PROJECT_ID };
          const result = {
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: parent,
            resumesResult: runOf(parent),
          };
          assert.isTrue((yield* admission.check(writer)).allowed);
          commands[0] = { ...commands[0]!, processFinished: true };
          assert.isTrue((yield* admission.check(writer)).allowed);

          const other = yield* admission.withReservation(writer, () => admission.check(result));
          assert.isTrue(other.admitted);
          if (other.admitted) assert.equal(other.value.gateFailure, "machine_full");

          const woken = yield* admission.withReservation(result, () =>
            Effect.gen(function* () {
              assert.equal((yield* admission.check(writer)).gateFailure, "machine_full");
              commands.pop();
              turns.push(turnIn(parent));
            }),
          );
          assert.isTrue(woken.admitted);
          const running = yield* admission.check(writer);
          assert.deepEqual([running.gateFailure, running.activeCount], ["machine_full", 1]);
        }).pipe(Effect.provide(layer));
      }),
  );

  describe("command and delegate results", () => {
    const named = (name: string) => ThreadId.make(`thread:${name}`);
    const resultOf = (name: string) => ({
      projectId: TARGET_PROJECT_ID,
      wakeThreadId: named(name),
      resumesResult: runOf(named(name)),
    });
    const chats = (...names: ReadonlyArray<string>) =>
      new Map(names.map((name) => [named(name), gateThread] as const));

    it.effect("held results get the free seats before any new work", () => {
      // One chat can have several results waiting; they start in one turn after another.
      const heldResults = ["first", "first", "second"].map(named);
      const layer = makeAdmissionLayer({
        activeWorkspaces: [turnIn(named("running"))],
        threads: chats("running", "first", "second", "idle"),
        heldResults,
      }).pipe(Layer.provide(gateSettings("enforce", 3)));
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const newWork = yield* admission.check({ projectId: OTHER_PROJECT_ID });
        assert.deepEqual(
          [newWork.allowed, newWork.gateFailure, newWork.activeCount, newWork.resultsAhead],
          [false, "machine_full", 1, 2],
        );
        assert.include(
          RepoConcurrencyAdmission.formatRepoCapQueuedReason(newWork),
          "1 of 3 implementation seats, 2 more held for command and delegate results that came first",
        );
        const send = { projectId: TARGET_PROJECT_ID, wakeThreadId: named("idle") };
        assert.equal((yield* admission.check(send)).resultsAhead, 2);

        const first = yield* admission.withReservation(resultOf("first"), () => {
          heldResults.splice(0, 2);
          return admission.withReservation(resultOf("second"), () => admission.check(send));
        });
        assert.isTrue(first.admitted && first.value.admitted);
      }).pipe(Effect.provide(layer));
    });

    it.effect.each([
      { chat: "writer", line: ["writer", "other"], outcome: [true, undefined, undefined] },
      { chat: "writer", line: ["other", "writer"], outcome: [false, "machine_full", 1] },
      { chat: "writer", line: ["reviewer", "writer"], outcome: [true, undefined, undefined] },
      { chat: "reviewer", line: ["other", "reviewer"], outcome: [true, undefined, undefined] },
    ])(
      "with free seats, the $chat's result in the line $line gets $outcome",
      ({ chat, line, outcome }) => {
        const layer = makeAdmissionLayer({
          threads: new Map([
            [named("writer"), gateThread],
            [named("reviewer"), { ...gateThread, tags: ["review"] }],
          ]),
          heldResults: line.map(named),
        }).pipe(Layer.provide(gateSettings("enforce", 3)));
        return Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const decision = yield* admission.check(resultOf(chat));
          assert.deepEqual<unknown>(
            [decision.allowed, decision.gateFailure, decision.resultsAhead],
            outcome,
          );
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("no seat is left for a result that something else keeps from starting", () => {
      const layer = makeAdmissionLayer({
        threads: chats("stuck", "next"),
        heldResults: ["stuck", "next"].map(named),
      }).pipe(Layer.provide(gateSettings("enforce", 2)));
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const newWork = { projectId: OTHER_PROJECT_ID };
        const seen = [];
        for (const blocked of [["stuck"], ["stuck", "next"], []]) {
          yield* admission.setBlockedResults!(
            new Map(
              blocked.map((name) => [
                named(name),
                RepoConcurrencyAdmission.blockedResultSnapshotOf(
                  gateThread,
                  [],
                  runOf(named(name)),
                ),
              ]),
            ),
          );
          const { allowed, resultsAhead } = yield* admission.check(newWork);
          seen.push([allowed, resultsAhead ?? 0]);
        }
        assert.deepEqual(seen, [
          [true, 1],
          [true, 0],
          [false, 2],
        ]);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "validates 100 blocked chats in one batched query without calling getThreadRecords",
      () => {
        const names = Array.from({ length: 100 }, (_, index) => `stuck-${index}`);
        let batchedCalls = 0;
        let fullRecordCalls = 0;
        const layer = makeAdmissionLayer({
          threads: chats(...names),
          heldResults: names.map(named),
          onBlockedValidationRead: () => {
            batchedCalls += 1;
          },
          onThreadRecordsRead: () => {
            fullRecordCalls += 1;
          },
        }).pipe(Layer.provide(gateSettings("enforce", 1)));
        return Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          yield* admission.setBlockedResults!(
            new Map(
              names.map((name) => [
                named(name),
                RepoConcurrencyAdmission.blockedResultSnapshotOf(
                  gateThread,
                  [],
                  runOf(named(name)),
                ),
              ]),
            ),
          );
          const decision = yield* admission.check({ projectId: OTHER_PROJECT_ID });
          assert.isTrue(decision.allowed);
          assert.equal(decision.resultsAhead ?? 0, 0);
          assert.equal(batchedCalls, 1);
          assert.equal(fullRecordCalls, 0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "a drain schedule chat's result waits behind older results and does not reserve a drain seat",
      () => {
        const heldResults = [named("older"), named("drain"), named("exempt")];
        const layer = makeAdmissionLayer({
          threads: chats("older", "drain", "exempt"),
          heldResults,
          capExemptions: new Map([
            [named("drain"), "drain"],
            [named("exempt"), "broken_main"],
          ]),
        }).pipe(Layer.provide(gateSettings("enforce", 1)));
        return Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const drainDecision = yield* admission.check(resultOf("drain"));
          assert.deepEqual<unknown>(
            [drainDecision.allowed, drainDecision.gateFailure, drainDecision.resultsAhead],
            [false, "machine_full", 1],
          );
          const reserved = yield* admission.withReservation(resultOf("drain"), () => Effect.void);
          assert.isFalse(reserved.admitted);

          // Exempt schedules (broken_main / incident) still bypass the result line.
          const exemptDecision = yield* admission.check(resultOf("exempt"));
          assert.isTrue(exemptDecision.allowed);

          // The refused drain result must not have registered a 4-minute waitingDrains reservation.
          heldResults.length = 0;
          const writer = yield* admission.check({ projectId: OTHER_PROJECT_ID });
          assert.isTrue(writer.allowed);
          assert.isUndefined(writer.reservedForDrain);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("only a start that finds a free seat counts the results in line", () => {
      let reads = 0;
      const layer = makeAdmissionLayer({
        threads: chats("waiting"),
        heldResults: [named("waiting")],
        onHeldResultsRead: () => {
          reads += 1;
        },
      }).pipe(Layer.provide(gateSettings("enforce", 2)));
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const newWork = { projectId: OTHER_PROJECT_ID };
        const seen: Array<number> = [];
        const readsOf = Effect.fnUntraced(function* (
          input: RepoConcurrencyAdmission.RepoConcurrencyCheckInput,
        ) {
          reads = 0;
          yield* admission.check(input);
          seen.push(reads);
        });
        yield* readsOf(resultOf("waiting"));
        yield* readsOf(newWork);
        yield* admission.withReservation(resultOf("waiting"), () =>
          admission.withReservation({ ...newWork, exempt: true }, () => readsOf(newWork)),
        );
        assert.deepEqual(seen, [1, 1, 0]);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "a result needs only a seat: red main, a full repository and memory let it pass",
      () =>
        Effect.gen(function* () {
          for (const mode of ["enforce", "shadow"] as const) {
            const records: Array<Record<string, unknown>> = [];
            const layer = makeAdmissionLayer({
              activeWorkspaces: [turnIn(named("running"))],
              threads: chats("running", "waiting"),
              memoryShortage: SHORT_MEMORY,
              options: { limit: 1 },
            }).pipe(
              Layer.provide(gateSettings(mode, 2)),
              Layer.provide(recordingJournal(records)),
              Layer.provide(recordingMainChecks("FAILURE", [])),
            );
            yield* Effect.gen(function* () {
              const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
              const send = { projectId: TARGET_PROJECT_ID, wakeThreadId: named("waiting") };
              assert.isFalse((yield* admission.check(send)).allowed, mode);
              const result = yield* admission.check(resultOf("waiting"));
              assert.deepEqual([result.allowed, result.requestedCount], [true, 1], mode);
            }).pipe(Effect.provide(layer));
            assert.include(records.at(-1), {
              resumesResult: true,
              wouldAdmit: true,
              requested: 1,
              occupied: 1,
            });
            assert.deepEqual(records.at(-1)?.occupiedByReason, {
              turn: 1,
              command: 0,
              delegate: 0,
            });
          }
        }),
    );

    it.effect(
      "a start whose seats cannot be read is refused, and journaled without a count",
      () => {
        const records: Array<Record<string, unknown>> = [];
        const layer = makeAdmissionLayer({
          // A row the count cannot use fails the whole read, not only the query behind it.
          activeWorkspaces: [null as unknown as ActiveTurnWorkspace],
        }).pipe(
          Layer.provide(gateSettings("enforce", 2)),
          Layer.provide(recordingJournal(records)),
        );
        return Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.deepEqual(
            records.map(
              ({ gateFailure, capacityUnread, occupied, occupiedByReason, pendingSeats }) => ({
                gateFailure,
                capacityUnread,
                occupied,
                occupiedByReason,
                pendingSeats,
              }),
            ),
            [
              {
                gateFailure: "machine_full",
                capacityUnread: true,
                occupied: undefined,
                occupiedByReason: undefined,
                pendingSeats: undefined,
              },
            ],
          );
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "refuses result wakes with capacityUnread when active-workspace or thread projection queries fail",
      () =>
        Effect.gen(function* () {
          const activeThreadId = ThreadId.make("thread:unread-active-x");
          const wakeThreadId = ThreadId.make("thread:unread-wake-y");
          const activeThread: OrchestrationV2AppThread = {
            ...gateThread,
            id: activeThreadId,
            worktreePath: null,
          };
          const wakeThread: OrchestrationV2AppThread = {
            ...gateThread,
            id: wakeThreadId,
            worktreePath: "/wt/codeship-wake",
          };
          const dbError = new ProjectionStoreSetupError({ cause: "sqlite busy" });

          // Case 1: getActiveTurnWorkspaces fails with typed Effect error while X runs a turn.
          const activeFailRecords: Array<Record<string, unknown>> = [];
          const activeFailLayer = makeAdmissionLayer({
            activeWorkspacesError: dbError,
            threads: new Map([
              [activeThreadId, activeThread],
              [wakeThreadId, wakeThread],
            ]),
          }).pipe(
            Layer.provide(gateSettings("enforce", 1)),
            Layer.provide(recordingJournal(activeFailRecords)),
          );
          const { decision: activeFailDecision, shares: activeFailShares } = yield* Effect.gen(
            function* () {
              const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
              const decision = yield* admission.check({
                projectId: TARGET_PROJECT_ID,
                wakeThreadId,
                resumesResult: runOf(wakeThreadId),
              });
              const shares = yield* admission.seatShares!;
              return { decision, shares };
            },
          ).pipe(Effect.provide(activeFailLayer));
          assert.isFalse(activeFailDecision.allowed);
          assert.equal(activeFailDecision.gateFailure, "machine_full");
          assert.equal(activeFailRecords.at(-1)?.capacityUnread, true);
          assert.isUndefined(activeFailRecords.at(-1)?.occupied);
          assert.equal(activeFailShares.here, Number.POSITIVE_INFINITY);

          // Case 2: getThread fails on the woken chat itself (even under short memory, must NOT
          // misclassify Y as passive and skip seat/memory checks).
          const wakeThreadFailRecords: Array<Record<string, unknown>> = [];
          const wakeThreadFailLayer = makeAdmissionLayer({
            memoryShortage: SHORT_MEMORY,
            threads: new Map([[wakeThreadId, wakeThread]]),
            getThreadError: (id) => (id === wakeThreadId ? dbError : undefined),
          }).pipe(
            Layer.provide(gateSettings("enforce", 2)),
            Layer.provide(recordingJournal(wakeThreadFailRecords)),
          );
          const wakeThreadFailDecision = yield* Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            return yield* admission.check({
              projectId: TARGET_PROJECT_ID,
              wakeThreadId,
            });
          }).pipe(Effect.provide(wakeThreadFailLayer));
          assert.isFalse(wakeThreadFailDecision.allowed);
          assert.equal(wakeThreadFailDecision.gateFailure, "machine_full");
          assert.equal(wakeThreadFailRecords.at(-1)?.capacityUnread, true);
          assert.isUndefined(wakeThreadFailRecords.at(-1)?.occupied);

          // Case 3: getThread fails on an active-turn thread X (hiding X's implementation seat).
          const activeThreadLookupFailRecords: Array<Record<string, unknown>> = [];
          const activeThreadLookupFailLayer = makeAdmissionLayer({
            activeWorkspaces: [
              {
                threadId: activeThreadId,
                projectId: TARGET_PROJECT_ID,
                worktreePath: null,
              },
            ],
            threads: new Map([
              [activeThreadId, activeThread],
              [wakeThreadId, wakeThread],
            ]),
            getThreadError: (id) => (id === activeThreadId ? dbError : undefined),
          }).pipe(
            Layer.provide(gateSettings("enforce", 1)),
            Layer.provide(recordingJournal(activeThreadLookupFailRecords)),
          );
          const activeLookupDecision = yield* Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            return yield* admission.check({
              projectId: TARGET_PROJECT_ID,
              wakeThreadId,
              resumesResult: runOf(wakeThreadId),
            });
          }).pipe(Effect.provide(activeThreadLookupFailLayer));
          assert.isFalse(activeLookupDecision.allowed);
          assert.equal(activeLookupDecision.gateFailure, "machine_full");
          assert.equal(activeThreadLookupFailRecords.at(-1)?.capacityUnread, true);
          assert.isUndefined(activeThreadLookupFailRecords.at(-1)?.occupied);
        }),
    );
  });

  describe("short memory", () => {
    const idle = ThreadId.make("thread:memory-idle");
    const layerShort = (seats: number, checks = "SUCCESS") =>
      makeAdmissionLayer({
        memoryShortage: SHORT_MEMORY,
        threads: new Map([[idle, gateThread]]),
      }).pipe(
        Layer.provide(gateSettings("enforce", seats)),
        Layer.provide(recordingMainChecks(checks, [])),
      );
    const newWork = { projectId: TARGET_PROJECT_ID };

    it.effect("holds new work and a send to an idle chat, and names the memory", () =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        for (const input of [newWork, { ...newWork, wakeThreadId: idle }]) {
          const refused = yield* admission.check(input);
          assert.isFalse(refused.allowed);
          assert.isUndefined(refused.gateFailure);
          assert.deepEqual(refused.memoryShortage, SHORT_MEMORY);
          assert.isTrue(RepoConcurrencyAdmission.holdsAgentStartAtCap(refused));
          for (const reason of [
            RepoConcurrencyAdmission.formatRepoCapQueuedReason(refused),
            RepoConcurrencyAdmission.formatRepoCapHeldStartReason(refused),
          ]) {
            assert.match(reason, /^This machine is short of memory: .*when memory frees up/);
          }
        }
        const reserved = yield* admission.withReservation(newWork, () => Effect.void);
        assert.isFalse(reserved.admitted);
      }).pipe(Effect.provide(layerShort(2))),
    );

    it.effect("passes a start with its own memory queue and a chat that only leaves a review", () =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        for (const input of [
          { ...newWork, waitsForMemory: true },
          { ...newWork, wakeThreadId: idle, wakeLeavesPassiveIntent: true },
        ]) {
          assert.isTrue((yield* admission.check(input)).allowed);
        }
      }).pipe(Effect.provide(layerShort(2))),
    );

    it.effect.each([
      ["a person's launch", "user", { priority: undefined }, "started as user_requested"],
      ["an agent's launch", "agent", { priority: undefined }, "held"],
      [
        "an agent's blocker launch without a place",
        "agent",
        { priority: "blocker", scopeKey: "AB#1" },
        "held",
      ],
    ] as const)("starts or holds %s", ([, createdBy, priority, expected]) =>
      Effect.gen(function* () {
        const launch = {
          admission: yield* Effect.serviceOption(RepoConcurrencyAdmission.RepoConcurrencyAdmission),
          projections: yield* Effect.serviceOption(ProjectionStoreV2),
          projectId: TARGET_PROJECT_ID,
          ...priority,
          caller: {
            id: idle,
            createdBy,
            lineage: { rootThreadId: idle, parentThreadId: null, relationshipToParent: null },
          },
          runId: RunId.make("run:launching"),
          use: (bypass: string | undefined) => Effect.succeed(`started as ${bypass}`),
        } as const;
        assert.equal(
          yield* withRepoSlotOrUserRequest({ ...launch, hold: () => Effect.succeed("held") }),
          expected,
        );
        if (createdBy === "agent") {
          const refused = yield* Effect.flip(withRepoSlotOrUserRequest(launch));
          assert.equal(refused.code, "memory_short");
        }
        assert.equal(
          yield* withRepoSlotOrUserRequest({ ...launch, waitsForMemory: true }),
          "started as undefined",
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerShort(2),
            Layer.mock(ProjectionStoreV2)({
              getRunUserMessages: () =>
                Effect.succeed([
                  {
                    id: "message:launching",
                    role: "user",
                    createdBy,
                    creationSource: createdBy === "user" ? "web" : "mcp",
                  } as OrchestrationV2ConversationMessage,
                ]),
              runHasAgentAnswer: () => Effect.succeed(false),
              getThreadOrigin: () =>
                Effect.succeed({ startedByScheduledTask: false, launchedByThreadId: null }),
            }),
          ),
        ),
      ),
    );

    it.effect.each([
      ["machine_full", 0, "SUCCESS"],
      ["main_red", 2, "FAILURE"],
    ] as const)("reports %s before it", ([gateFailure, seats, checks]) =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const refused = yield* admission.check(newWork);
        assert.deepEqual([refused.gateFailure, refused.memoryShortage], [gateFailure, undefined]);
      }).pipe(Effect.provide(layerShort(seats, checks))),
    );
  });

  it.effect("reserves only the last seat and expires an abandoned drain retry", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const writer = { projectId: OTHER_PROJECT_ID };
      const batch = { ...writer, requestedCount: 2 };
      const drain = {
        projectId: TARGET_PROJECT_ID,
        scheduledPurpose: "drain",
        drainTaskId: ScheduledTaskId.make("reviewer"),
      } as const;
      const occupied = yield* admission.withReservation(batch, () =>
        Effect.gen(function* () {
          assert.equal((yield* admission.check(writer)).gateFailure, "machine_full");
          assert.isFalse((yield* admission.withReservation(drain, () => Effect.void)).admitted);
        }),
      );
      assert.isTrue(occupied.admitted);
      assert.isTrue((yield* admission.check(writer)).allowed);
      const refused = yield* admission.check(batch);
      assert.isFalse(refused.allowed);
      assert.equal(refused.activeCount, 0);
      assert.include(
        RepoConcurrencyAdmission.formatRepoConcurrencyFailure(refused).message,
        "reserved for a scheduled drain",
      );
      yield* TestClock.adjust("4 minutes");
      // No other admission has pruned the expired entry when a late retry starts.
      yield* admission.beginDrainRetry!(drain.drainTaskId);
      assert.isTrue((yield* admission.check(batch)).allowed);
      yield* admission.finishDrainCheck!(drain.drainTaskId);

      // A retry that stops at an earlier gate releases its seat immediately.
      yield* admission.withReservation(batch, () => admission.check(drain));
      yield* admission.beginDrainRetry!(drain.drainTaskId);
      assert.isFalse((yield* admission.check(batch)).allowed);
      yield* admission.finishDrainCheck!(drain.drainTaskId);
      assert.isTrue((yield* admission.check(batch)).allowed);
    }).pipe(
      Effect.provide(
        makeAdmissionLayer({ useDefaultAdmissionMode: true }).pipe(
          Layer.provide(defaultModeSettings(2)),
        ),
      ),
    ),
  );

  it.effect("bounds concurrent shadow-mode drains by this machine's seats", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const drain = { projectId: TARGET_PROJECT_ID, scheduledPurpose: "drain" } as const;
      const outer = yield* admission.withReservation(drain, () =>
        admission.withReservation(drain, () => Effect.void),
      );
      assert.isTrue(outer.admitted);
      if (outer.admitted) {
        assert.isFalse(outer.value.admitted);
        assert.equal(outer.value.decision.gateFailure, "machine_full");
      }
    }).pipe(
      Effect.provide(
        makeAdmissionLayer({ options: { limit: 3 } }).pipe(
          Layer.provide(gateSettings("shadow", 1)),
        ),
      ),
    ),
  );

  it.effect("starts exempt work while an ordinary admission waits on a peer probe", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const stalled = yield* Deferred.make<never>();
      const layer = makeAdmissionLayer({
        peerLinks: [makeLink(PEER_A_ID)],
        onPeerCall: () =>
          Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Deferred.await(stalled))),
        options: { probeTimeout: Duration.hours(1) },
      }).pipe(Layer.provide(gateSettings("enforce", 8)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const ordinary = yield* admission
          .withReservation({ projectId: TARGET_PROJECT_ID }, () => Effect.void)
          .pipe(Effect.forkChild);
        yield* Deferred.await(probeStarted);
        const exempt = yield* admission
          .withReservation({ projectId: TARGET_PROJECT_ID, exempt: true }, () =>
            Effect.succeed("started" as const),
          )
          .pipe(
            Effect.map((result) => (result.admitted ? result.value : "refused")),
            Effect.raceFirst(Effect.sleep(Duration.seconds(1)).pipe(Effect.as("blocked" as const))),
            Effect.forkChild,
          );
        yield* TestClock.adjust(Duration.seconds(1));
        assert.equal(yield* Fiber.join(exempt), "started");
        yield* Fiber.interrupt(ordinary);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("holds exempt seats in shadow mode so a drain behind them sees a full machine", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const exempt = yield* admission.withReservation(
        { projectId: TARGET_PROJECT_ID, exempt: true },
        () => admission.check({ projectId: TARGET_PROJECT_ID, scheduledPurpose: "drain" }),
      );
      assert.isTrue(exempt.admitted);
      if (exempt.admitted) assert.equal(exempt.value.gateFailure, "machine_full");
    }).pipe(
      Effect.provide(
        makeAdmissionLayer({ options: { limit: 3 } }).pipe(
          Layer.provide(gateSettings("shadow", 1)),
        ),
      ),
    ),
  );

  it.effect(
    "refuses an over-seated start with a machine_full failure, not a repository count",
    () =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const failure = yield* Effect.flip(
          RepoConcurrencyAdmission.withRepoConcurrencySlot({
            admission: Option.some(admission),
            projectId: TARGET_PROJECT_ID,
            use: () => Effect.void,
          }),
        );
        assert.deepEqual(
          [failure.code, failure.gateFailure],
          ["repo_capacity_full", "machine_full"],
        );
      }).pipe(
        Effect.provide(makeAdmissionLayer({}).pipe(Layer.provide(gateSettings("enforce", 0)))),
      ),
  );

  it.effect("journals exempt starts without evaluating the gates", () =>
    Effect.gen(function* () {
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({}).pipe(
        Layer.provide(gateSettings("shadow", 0)),
        Layer.provide(recordingJournal(records)),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: TARGET_PROJECT_ID, exempt: true } as const;
        yield* admission.check(input);
        yield* admission.withReservation(input, () => Effect.void);
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        records.map((record) => record.admittedWithout),
        ["exempt", "exempt"],
      );
    }),
  );

  it.effect("refuses no wake for changes waiting to land; only the machine's seats do", () =>
    Effect.gen(function* () {
      const first = ThreadId.make("thread:finished-1");
      const second = ThreadId.make("thread:finished-2");
      const peer = ThreadId.make("thread:unrelated");
      const reviewer = ThreadId.make("thread:reviewer");
      for (const seats of [1, 0]) {
        const layer = makeAdmissionLayer({
          threads: new Map([
            [first, gateThread],
            [second, gateThread],
          ]),
          awaitingLanding: [first, second],
          drainSenders: [reviewer],
        }).pipe(Layer.provide(gateSettings("enforce", seats)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const wake = (senderThreadIds: ReadonlyArray<ThreadId>) =>
            admission.check({
              projectId: TARGET_PROJECT_ID,
              wakeThreadId: first,
              senderThreadIds,
            });
          assert.equal((yield* wake([peer])).gateFailure, seats === 0 ? "machine_full" : undefined);
          assert.equal((yield* wake([])).allowed, seats > 0);
          // Rework still occupies a machine seat.
          assert.equal((yield* wake([peer, reviewer])).allowed, seats > 0);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect(
    "lets a reviewer send a change back past red checks on main, though it is not ready to land",
    () =>
      Effect.gen(function* () {
        const sentBack = ThreadId.make("thread:sent-back");
        const idle = ThreadId.make("thread:no-change");
        const reviewer = ThreadId.make("thread:reviewer");
        const person = ThreadId.make("thread:person");
        const queried: Array<string> = [];
        const layer = makeAdmissionLayer({
          threads: new Map([
            [sentBack, gateThread],
            [idle, gateThread],
          ]),
          inFlight: [sentBack],
          drainSenders: [reviewer],
        }).pipe(
          Layer.provide(
            Layer.merge(gateSettings("enforce", 4), recordingMainChecks("FAILURE", queried)),
          ),
        );
        const failures = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const wake = (wakeThreadId: ThreadId, senderThreadIds: ReadonlyArray<ThreadId>) =>
            admission
              .check({ projectId: TARGET_PROJECT_ID, wakeThreadId, senderThreadIds })
              .pipe(Effect.map((decision) => decision.gateFailure ?? "admitted"));
          return [
            yield* wake(sentBack, [reviewer]),
            yield* wake(sentBack, [person]),
            yield* wake(idle, [reviewer]),
          ];
        }).pipe(Effect.provide(layer));
        assert.deepEqual(failures, ["admitted", "main_red", "main_red"]);
        assert.deepEqual(queried, ["github.com/gigazoro/codeship"]);
      }),
  );

  it.effect.each([
    {
      mode: "enforce",
      checks: "FAILURE",
      health: "red",
      queriedWhileFull: ["github.com/gigazoro/codeship"],
      whileFull: {
        allowed: false,
        gateFailure: "main_red",
        journalGate: "main_red",
        journalHealth: "red",
        wouldAdmit: false,
      },
      afterFree: {
        allowed: false,
        gateFailure: "main_red",
        journalGate: "main_red",
        journalHealth: "red",
        wouldAdmit: false,
      },
    },
    {
      mode: "enforce",
      checks: "SUCCESS",
      health: "green",
      queriedWhileFull: ["github.com/gigazoro/codeship"],
      whileFull: {
        allowed: false,
        gateFailure: "machine_full",
        journalGate: "machine_full",
        journalHealth: "green",
        wouldAdmit: false,
      },
      afterFree: {
        allowed: true,
        gateFailure: undefined,
        journalGate: null,
        journalHealth: "green",
        wouldAdmit: true,
      },
    },
    {
      mode: "enforce",
      checks: "PENDING",
      health: "unknown",
      queriedWhileFull: ["github.com/gigazoro/codeship"],
      whileFull: {
        allowed: false,
        gateFailure: "machine_full",
        journalGate: "machine_full",
        journalHealth: "unknown",
        wouldAdmit: false,
      },
      afterFree: {
        allowed: true,
        gateFailure: undefined,
        journalGate: null,
        journalHealth: "unknown",
        wouldAdmit: true,
      },
    },
    {
      mode: "shadow",
      checks: "FAILURE",
      health: "red",
      queriedWhileFull: [],
      whileFull: {
        allowed: false,
        gateFailure: "machine_full",
        journalGate: "machine_full",
        journalHealth: undefined,
        wouldAdmit: false,
      },
      afterFree: {
        allowed: true,
        gateFailure: undefined,
        journalGate: "main_red",
        journalHealth: "red",
        wouldAdmit: false,
      },
    },
    {
      mode: "shadow",
      checks: "SUCCESS",
      health: "green",
      queriedWhileFull: [],
      whileFull: {
        allowed: false,
        gateFailure: "machine_full",
        journalGate: "machine_full",
        journalHealth: undefined,
        wouldAdmit: false,
      },
      afterFree: {
        allowed: true,
        gateFailure: undefined,
        journalGate: null,
        journalHealth: "green",
        wouldAdmit: true,
      },
    },
    {
      mode: "shadow",
      checks: "PENDING",
      health: "unknown",
      queriedWhileFull: [],
      whileFull: {
        allowed: false,
        gateFailure: "machine_full",
        journalGate: "machine_full",
        journalHealth: undefined,
        wouldAdmit: false,
      },
      afterFree: {
        allowed: true,
        gateFailure: undefined,
        journalGate: null,
        journalHealth: "unknown",
        wouldAdmit: true,
      },
    },
  ] as const)(
    "in $mode admission with $health main, full-host and released-seat decisions and journal entries match the mode",
    ({ mode, checks, queriedWhileFull: expectedQueriedWhileFull, whileFull, afterFree }) =>
      Effect.gen(function* () {
        const queried: Array<string> = [];
        const records: Array<Record<string, unknown>> = [];
        const layer = makeAdmissionLayer({}).pipe(
          Layer.provide(Layer.merge(gateSettings(mode, 1), recordingMainChecks(checks, queried))),
          Layer.provide(recordingJournal(records)),
        );
        const outcome = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const scratch = { projectId: NONGIT_PROJECT_ID };
          const fullResult = yield* admission.withReservation(scratch, () =>
            Effect.gen(function* () {
              const journaled = records.length;
              const decision = yield* admission.check({ projectId: TARGET_PROJECT_ID });
              return {
                queriedWhileFull: [...queried],
                decision,
                record: records[journaled],
              };
            }),
          );
          const freeJournaled = records.length;
          const freeDecision = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          const freeRecord = records[freeJournaled];
          return {
            queriedWhileFull: fullResult.admitted ? fullResult.value.queriedWhileFull : ["error"],
            whileFull: fullResult.admitted
              ? {
                  allowed: fullResult.value.decision.allowed,
                  gateFailure: fullResult.value.decision.gateFailure,
                  journalGate: fullResult.value.record?.gateFailure,
                  journalHealth: fullResult.value.record?.mainHealth,
                  wouldAdmit: fullResult.value.record?.wouldAdmit,
                }
              : "not admitted",
            afterFree: {
              allowed: freeDecision.allowed,
              gateFailure: freeDecision.gateFailure,
              journalGate: freeRecord?.gateFailure,
              journalHealth: freeRecord?.mainHealth,
              wouldAdmit: freeRecord?.wouldAdmit,
            },
          };
        }).pipe(Effect.provide(layer));
        assert.deepEqual(outcome, {
          queriedWhileFull: [...expectedQueriedWhileFull],
          whileFull,
          afterFree,
        });
      }),
  );

  it.effect.each([
    {
      mode: "enforce",
      checks: "FAILURE",
      start: { gateFailure: "main_red", reservedForDrain: undefined, held: false },
      journalHealth: "red",
      queriedForStart: ["github.com/gigazoro/codeship"],
      reason: "red checks on main",
    },
    {
      mode: "enforce",
      checks: "SUCCESS",
      start: { gateFailure: "machine_full", reservedForDrain: 1, held: true },
      journalHealth: "green",
      queriedForStart: ["github.com/gigazoro/codeship"],
      reason: "a seat reserved for a scheduled drain",
    },
    {
      mode: "enforce",
      checks: "PENDING",
      start: { gateFailure: "machine_full", reservedForDrain: 1, held: true },
      journalHealth: "unknown",
      queriedForStart: ["github.com/gigazoro/codeship"],
      reason: "a seat reserved for a scheduled drain",
    },
    {
      mode: "shadow",
      checks: "FAILURE",
      start: { gateFailure: "machine_full", reservedForDrain: 1, held: true },
      journalHealth: undefined,
      queriedForStart: [],
      reason: "a seat reserved for a scheduled drain",
    },
  ] as const)(
    "in $mode admission, with the last seat reserved for a waiting drain and checks on main at $checks, a start reports $reason and the drain is admitted",
    ({ mode, checks, start: expectedStart, journalHealth, queriedForStart, reason }) =>
      Effect.gen(function* () {
        const queried: Array<string> = [];
        const records: Array<Record<string, unknown>> = [];
        const layer = makeAdmissionLayer({}).pipe(
          Layer.provide(Layer.merge(gateSettings(mode, 1), recordingMainChecks(checks, queried))),
          Layer.provide(recordingJournal(records)),
        );
        const reasonOf = (message: string) =>
          message.startsWith("Checks on main are red")
            ? "red checks on main"
            : message.includes("One more is reserved for a scheduled drain")
              ? "a seat reserved for a scheduled drain"
              : message;
        const outcome = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const scratch = { projectId: NONGIT_PROJECT_ID };
          const drain = {
            projectId: TARGET_PROJECT_ID,
            scheduledPurpose: "drain",
            drainTaskId: ScheduledTaskId.make("reviewer"),
          } as const;
          // A start without a repository takes the only seat; the drain refused beside it waits.
          const whileScratchRuns = yield* admission.withReservation(scratch, () =>
            Effect.all([admission.check(scratch), admission.check(drain)]),
          );
          // Neither a repository-less start nor a drain probes main on a full machine.
          const queriedForFastPath = [...queried];
          const journaled = records.length;
          const start = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          const queriedAfterStart = [...queried];
          const startRecord = records[journaled];
          const drainAfter = yield* admission.check(drain);
          return {
            whileScratchRuns: whileScratchRuns.admitted
              ? whileScratchRuns.value.map((decision) => decision.gateFailure)
              : "not admitted",
            queriedForFastPath,
            queriedAfterStart,
            start: {
              gateFailure: start.gateFailure,
              reservedForDrain: start.reservedForDrain,
              held: RepoConcurrencyAdmission.holdsAgentStartAtCap(start),
            },
            journal: {
              gateFailure: startRecord?.gateFailure,
              mainHealth: startRecord?.mainHealth,
              reservedForDrain: startRecord?.reservedForDrain,
            },
            reason: reasonOf(RepoConcurrencyAdmission.formatRepoConcurrencyFailure(start).message),
            drainAdmitted: drainAfter.allowed,
          };
        }).pipe(Effect.provide(layer));
        assert.deepEqual(outcome, {
          whileScratchRuns: ["machine_full", "machine_full"],
          queriedForFastPath: [],
          queriedAfterStart: [...queriedForStart],
          start: expectedStart,
          journal: {
            gateFailure: expectedStart.gateFailure,
            mainHealth: journalHealth,
            reservedForDrain: expectedStart.reservedForDrain,
          },
          reason,
          drainAdmitted: true,
        });
      }),
  );

  it.effect.each([
    {
      label: "local reviewer waking an in-flight change",
      target: "inFlight",
      sender: "localReviewer",
      queriedWhileFull: [],
      whileFull: { allowed: false, gateFailure: "machine_full", journalHealth: undefined },
      afterFree: { allowed: true, gateFailure: undefined },
    },
    {
      label: "linked reviewer waking an in-flight change",
      target: "inFlight",
      sender: "linkedReviewer",
      queriedWhileFull: [],
      whileFull: { allowed: false, gateFailure: "machine_full", journalHealth: undefined },
      afterFree: { allowed: true, gateFailure: undefined },
    },
    {
      label: "local reviewer waking an idle change",
      target: "idle",
      sender: "localReviewer",
      queriedWhileFull: ["github.com/gigazoro/codeship"],
      whileFull: { allowed: false, gateFailure: "main_red", journalHealth: "red" },
      afterFree: { allowed: false, gateFailure: "main_red" },
    },
    {
      label: "linked reviewer waking an idle change",
      target: "idle",
      sender: "linkedReviewer",
      queriedWhileFull: ["github.com/gigazoro/codeship"],
      whileFull: { allowed: false, gateFailure: "main_red", journalHealth: "red" },
      afterFree: { allowed: false, gateFailure: "main_red" },
    },
    {
      label: "ordinary sender waking an in-flight change",
      target: "inFlight",
      sender: "ordinary",
      queriedWhileFull: ["github.com/gigazoro/codeship"],
      whileFull: { allowed: false, gateFailure: "main_red", journalHealth: "red" },
      afterFree: { allowed: false, gateFailure: "main_red" },
    },
  ] as const)(
    "on a full host with red main in enforce mode, $label skips probing main only when draining",
    ({ target, sender, queriedWhileFull: expectedQueriedWhileFull, whileFull, afterFree }) =>
      Effect.gen(function* () {
        const sentBack = ThreadId.make("thread:sent-back-full");
        const idle = ThreadId.make("thread:idle-full");
        const reviewer = ThreadId.make("thread:reviewer-full");
        const person = ThreadId.make("thread:person-full");
        const queried: Array<string> = [];
        const records: Array<Record<string, unknown>> = [];
        const layer = makeAdmissionLayer({
          threads: new Map([
            [sentBack, gateThread],
            [idle, gateThread],
          ]),
          inFlight: [sentBack],
          drainSenders: [reviewer],
        }).pipe(
          Layer.provide(
            Layer.merge(gateSettings("enforce", 1), recordingMainChecks("FAILURE", queried)),
          ),
          Layer.provide(recordingJournal(records)),
        );
        const wakeInput = {
          projectId: TARGET_PROJECT_ID,
          wakeThreadId: target === "inFlight" ? sentBack : idle,
          ...(sender === "linkedReviewer"
            ? { linkedSenderDrains: true as const }
            : { senderThreadIds: [sender === "localReviewer" ? reviewer : person] }),
        };
        const outcome = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const fullResult = yield* admission.withReservation(
            { projectId: NONGIT_PROJECT_ID },
            () =>
              Effect.gen(function* () {
                const journaled = records.length;
                const decision = yield* admission.check(wakeInput);
                return {
                  queriedWhileFull: [...queried],
                  decision,
                  record: records[journaled],
                };
              }),
          );
          const freeDecision = yield* admission.check(wakeInput);
          return {
            queriedWhileFull: fullResult.admitted ? fullResult.value.queriedWhileFull : ["error"],
            whileFull: fullResult.admitted
              ? {
                  allowed: fullResult.value.decision.allowed,
                  gateFailure: fullResult.value.decision.gateFailure,
                  journalHealth: fullResult.value.record?.mainHealth,
                }
              : "not admitted",
            afterFree: {
              allowed: freeDecision.allowed,
              gateFailure: freeDecision.gateFailure,
            },
          };
        }).pipe(Effect.provide(layer));
        assert.deepEqual(outcome, {
          queriedWhileFull: [...expectedQueriedWhileFull],
          whileFull,
          afterFree,
        });
      }),
  );

  it.effect.each([
    {
      label: "enforce mode on a full host with green command repo and red project root",
      mode: "enforce",
      state: "full",
      rootHealth: "FAILURE",
      drainingWake: false,
      expectedQueried: ["github.com/gigazoro/other-repo", "github.com/gigazoro/codeship"],
      expectedDecision: {
        allowed: false,
        gateFailure: "main_red",
        repoKey: "github.com/gigazoro/codeship",
        reservedForDrain: undefined,
      },
      expectedLastJournal: {
        repoKey: "github.com/gigazoro/codeship",
        gateFailure: "main_red",
        mainHealth: "red",
        reservedForDrain: undefined,
        wouldAdmit: false,
      },
      expectedJournalEntries: 2,
    },
    {
      label: "enforce mode with last seat reserved for a waiting drain and red project root",
      mode: "enforce",
      state: "reserved",
      rootHealth: "FAILURE",
      drainingWake: false,
      expectedQueried: ["github.com/gigazoro/other-repo", "github.com/gigazoro/codeship"],
      expectedDecision: {
        allowed: false,
        gateFailure: "main_red",
        repoKey: "github.com/gigazoro/codeship",
        reservedForDrain: undefined,
      },
      expectedLastJournal: {
        repoKey: "github.com/gigazoro/codeship",
        gateFailure: "main_red",
        mainHealth: "red",
        reservedForDrain: undefined,
        wouldAdmit: false,
      },
      expectedJournalEntries: 2,
    },
    {
      label: "enforce mode with a free seat and red project root",
      mode: "enforce",
      state: "free",
      rootHealth: "FAILURE",
      drainingWake: false,
      expectedQueried: ["github.com/gigazoro/other-repo", "github.com/gigazoro/codeship"],
      expectedDecision: {
        allowed: false,
        gateFailure: "main_red",
        repoKey: "github.com/gigazoro/codeship",
        reservedForDrain: undefined,
      },
      expectedLastJournal: {
        repoKey: "github.com/gigazoro/codeship",
        gateFailure: "main_red",
        mainHealth: "red",
        reservedForDrain: undefined,
        wouldAdmit: false,
      },
      expectedJournalEntries: 2,
    },
    {
      label: "enforce mode with last seat reserved and both repositories green",
      mode: "enforce",
      state: "reserved",
      rootHealth: "SUCCESS",
      drainingWake: false,
      expectedQueried: ["github.com/gigazoro/other-repo", "github.com/gigazoro/codeship"],
      expectedDecision: {
        allowed: false,
        gateFailure: "machine_full",
        repoKey: "github.com/gigazoro/other-repo",
        reservedForDrain: 1,
      },
      expectedLastJournal: {
        repoKey: "github.com/gigazoro/other-repo",
        gateFailure: "machine_full",
        mainHealth: "green",
        reservedForDrain: 1,
        wouldAdmit: false,
      },
      expectedJournalEntries: 1,
    },
    {
      label: "shadow mode with last seat reserved and red project root skips probing both repos",
      mode: "shadow",
      state: "reserved",
      rootHealth: "FAILURE",
      drainingWake: false,
      expectedQueried: [],
      expectedDecision: {
        allowed: false,
        gateFailure: "machine_full",
        repoKey: "github.com/gigazoro/other-repo",
        reservedForDrain: 1,
      },
      expectedLastJournal: {
        repoKey: "github.com/gigazoro/other-repo",
        gateFailure: "machine_full",
        mainHealth: undefined,
        reservedForDrain: 1,
        wouldAdmit: false,
      },
      expectedJournalEntries: 1,
    },
    {
      label:
        "enforce mode on a full host with a reviewer draining an in-flight multi-repo thread skips probing both repos",
      mode: "enforce",
      state: "full",
      rootHealth: "FAILURE",
      drainingWake: true,
      expectedQueried: [],
      expectedDecision: {
        allowed: false,
        gateFailure: "machine_full",
        repoKey: "github.com/gigazoro/other-repo",
        reservedForDrain: undefined,
      },
      expectedLastJournal: {
        repoKey: "github.com/gigazoro/other-repo",
        gateFailure: "machine_full",
        mainHealth: undefined,
        reservedForDrain: undefined,
        wouldAdmit: false,
      },
      expectedJournalEntries: 1,
    },
  ] as const)(
    "multi-repository admission: $label",
    ({
      mode,
      state,
      rootHealth,
      drainingWake,
      expectedQueried,
      expectedDecision,
      expectedLastJournal,
      expectedJournalEntries,
    }) =>
      Effect.gen(function* () {
        const passiveRootId = ThreadId.make("thread:passive-multi-repo");
        const reviewerId = ThreadId.make("thread:reviewer-multi-repo");
        const passiveRoot = {
          id: passiveRootId,
          projectId: TARGET_PROJECT_ID,
          worktreePath: null,
          interactionMode: "plan",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread;
        const queried: Array<string> = [];
        const records: Array<Record<string, unknown>> = [];
        const healthByRepo = {
          "github.com/gigazoro/other-repo": "SUCCESS",
          "github.com/gigazoro/codeship": rootHealth,
        } as const;
        const layer = makeAdmissionLayer({
          threads: new Map([[passiveRootId, passiveRoot]]),
          openCommands: [
            {
              parentThreadId: passiveRootId,
              taskId: NodeId.make("node:open-other-repo"),
              threadTitle: "Passive root",
              threadClosed: null,
              label: null,
              command: "sleep 1",
              cwd: `/workspace/${OTHER_PROJECT_ID}`,
            },
          ],
          ...(drainingWake ? { inFlight: [passiveRootId], drainSenders: [reviewerId] } : {}),
        }).pipe(
          Layer.provide(
            Layer.merge(gateSettings(mode, 1), recordingMainChecks(healthByRepo, queried)),
          ),
          Layer.provide(recordingJournal(records)),
        );
        const checkInput = {
          projectId: TARGET_PROJECT_ID,
          wakeThreadId: passiveRootId,
          wakeLeavesPassiveIntent: true as const,
          ...(drainingWake ? { senderThreadIds: [reviewerId] } : {}),
        };
        const outcome = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const scratch = { projectId: NONGIT_PROJECT_ID };
          const drain = {
            projectId: TARGET_PROJECT_ID,
            scheduledPurpose: "drain",
            drainTaskId: ScheduledTaskId.make("reviewer-multi-repo"),
          } as const;
          let decision: RepoConcurrencyAdmission.RepoConcurrencyDecision;
          let newRecords: ReadonlyArray<Record<string, unknown>>;
          let drainAdmittedAfter: boolean | undefined;
          if (state === "full") {
            let journalBefore = 0;
            const inside = yield* admission.withReservation(scratch, () =>
              Effect.gen(function* () {
                journalBefore = records.length;
                return yield* admission.check(checkInput);
              }),
            );
            assert.isTrue(inside.admitted);
            decision = inside.value;
            newRecords = records.slice(journalBefore);
          } else if (state === "reserved") {
            yield* admission.withReservation(scratch, () => admission.check(drain));
            const journalBefore = records.length;
            decision = yield* admission.check(checkInput);
            newRecords = records.slice(journalBefore);
            drainAdmittedAfter = (yield* admission.check(drain)).allowed;
          } else {
            const journalBefore = records.length;
            decision = yield* admission.check(checkInput);
            newRecords = records.slice(journalBefore);
          }
          const lastRecord = newRecords.at(-1);
          return {
            queried: [...queried],
            decision: {
              allowed: decision.allowed,
              gateFailure: decision.gateFailure,
              repoKey: decision.repoKey,
              reservedForDrain: decision.reservedForDrain,
            },
            lastJournal: {
              repoKey: lastRecord?.repoKey,
              gateFailure: lastRecord?.gateFailure,
              mainHealth: lastRecord?.mainHealth,
              reservedForDrain: lastRecord?.reservedForDrain,
              wouldAdmit: lastRecord?.wouldAdmit,
            },
            journalEntries: newRecords.length,
            ...(state === "reserved" ? { drainAdmittedAfter } : {}),
          };
        }).pipe(Effect.provide(layer));
        assert.deepEqual(outcome, {
          queried: [...expectedQueried],
          decision: expectedDecision,
          lastJournal: expectedLastJournal,
          journalEntries: expectedJournalEntries,
          ...(state === "reserved" ? { drainAdmittedAfter: true } : {}),
        });
      }),
  );

  it.effect("admits a linked environment's wake whether or not its sender drains", () =>
    Effect.gen(function* () {
      const finished = ThreadId.make("thread:finished-1");
      const other = ThreadId.make("thread:finished-2");
      const layer = makeAdmissionLayer({
        threads: new Map([
          [finished, gateThread],
          [other, gateThread],
        ]),
        awaitingLanding: [finished, other],
      }).pipe(Layer.provide(gateSettings("enforce", 1)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const wake = (linkedSenderDrains: boolean) =>
          admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: finished,
            linkedSenderDrains,
          });
        assert.isTrue((yield* wake(false)).allowed);
        assert.isTrue((yield* wake(true)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("journals each decision with the evidence the shadow comparison reads", () =>
    Effect.gen(function* () {
      for (const mode of ["shadow", "enforce"] as const) {
        const records: Array<Record<string, unknown>> = [];
        const layer = makeAdmissionLayer({}).pipe(
          Layer.provide(gateSettings(mode, 0)),
          Layer.provide(
            Layer.succeed(AdmissionJournal.AdmissionJournal, {
              recent: Effect.succeed([]),
              record: (decision) =>
                Effect.sync(() => void records.push(decision as Record<string, unknown>)),
            }),
          ),
        );
        yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((service) =>
          service.check({ projectId: TARGET_PROJECT_ID }),
        ).pipe(Effect.provide(layer));
        assert.equal(records.length, 1);
        const record = records[0]!;
        assert.equal(record.mode, mode);
        assert.equal(record.repoKey, "github.com/gigazoro/codeship");
        assert.equal(record.gateFailure, "machine_full");
        assert.equal(record.availableMemoryBytes, 24 * GIB);
        assert.equal(record.memoryShort, false);
        assert.isNumber(record.freeCheckSlots);
        assert.isNumber(record.evaluationMs);
      }
    }),
  );

  it.effect("reserves machine seats across repositories and releases them on completion", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const first = yield* admission.withReservation({ projectId: TARGET_PROJECT_ID }, () =>
        admission.withReservation({ projectId: OTHER_PROJECT_ID }, () => Effect.die("overbooked")),
      );
      assert.isTrue(first.admitted);
      if (first.admitted) assert.isFalse(first.value.admitted);
      assert.isTrue((yield* admission.check({ projectId: OTHER_PROJECT_ID })).allowed);
    }).pipe(Effect.provide(makeAdmissionLayer({}).pipe(Layer.provide(gateSettings("enforce", 1))))),
  );

  it.effect.each(["shadow", "enforce"] as const)(
    "holds a machine seat for ordinary starts without a repository (%s)",
    (mode) =>
      Effect.gen(function* () {
        const input = { projectId: NONGIT_PROJECT_ID };
        const threadId = ThreadId.make("thread:scratch");
        const activeWorkspaces: ActiveTurnWorkspace[] = [];
        const records: Array<Record<string, unknown>> = [];
        const layer = makeAdmissionLayer({
          activeWorkspaces,
          threads: new Map([[threadId, { ...gateThread, ...input }]]),
        }).pipe(Layer.provide(gateSettings(mode, 1)), Layer.provide(recordingJournal(records)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const first = yield* admission.withReservation(input, () =>
            admission.withReservation(input, () => Effect.void),
          );
          assert.isTrue(first.admitted);
          const full = { allowed: false, gateFailure: "machine_full", activeCount: 1 } as const;
          if (first.admitted) {
            assert.isFalse(first.value.admitted);
            assert.deepInclude(first.value.decision, full);
          }
          assert.isTrue((yield* admission.check(input)).allowed);
          activeWorkspaces.push({ ...input, threadId, worktreePath: null });
          assert.deepInclude(yield* admission.check(input), full);
          assert.deepEqual(
            records.map((record) => record.admittedWithout ?? record.gateFailure),
            [null, "machine_full", null, "machine_full"],
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("reserves a machine seat for a drain without a repository identity", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const drain = { projectId: NONGIT_PROJECT_ID, scheduledPurpose: "drain" } as const;
      const first = yield* admission.withReservation(drain, () =>
        Effect.all([
          admission.check(drain),
          admission.withReservation(drain, () => Effect.void),
          admission.withReservation({ projectId: TARGET_PROJECT_ID }, () => Effect.void),
        ]),
      );
      assert.isTrue(first.admitted);
      if (first.admitted) {
        const [precheck, drainReservation, implementation] = first.value;
        assert.deepEqual(
          [precheck.allowed, drainReservation.admitted, implementation.admitted],
          [false, false, false],
        );
      }
      assert.isTrue((yield* admission.check(drain)).allowed);
    }).pipe(Effect.provide(makeAdmissionLayer({}).pipe(Layer.provide(gateSettings("enforce", 1))))),
  );

  const shortage = {
    kind: "available",
    totalBytes: 32 * GIB,
    availableBytes: 1024,
    reserveBytes: 2 * GIB,
  } as const;

  it.effect.each(["shadow", "enforce"] as const)(
    "refuses a full repository volume before reserving work and admits it after recovery (%s)",
    (mode) =>
      Effect.gen(function* () {
        let freeBytes = 0;
        const layer = makeAdmissionLayer({
          statfs: async (target) => ({
            blocks: 2 * GIB,
            bsize: 1,
            bavail: target === "/wt/codeship" ? freeBytes : GIB,
          }),
        }).pipe(Layer.provide(gateSettings(mode, 1)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const input = { projectId: TARGET_PROJECT_ID, checkoutPath: "/wt/codeship" };
          const check = yield* admission.check(input);
          assert.isFalse(check.allowed);
          freeBytes = GIB - 1;
          const reservation = yield* admission.withReservation(input, () => Effect.die("started"));
          assert.isFalse(reservation.admitted);
          for (const [decision, bytes] of [
            [check, 0],
            [reservation.decision, GIB - 1],
          ] as const) {
            const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(decision);
            assert.deepInclude(failure, { code: "disk_full", freeBytes: bytes });
            assert.include(failure.message, `${bytes} bytes`);
            assert.notInclude(failure.message, "concurrency limit");
          }
          freeBytes = GIB;
          assert.isTrue((yield* admission.withReservation(input, () => Effect.void)).admitted);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "reserves the machine disk floor for checkouts and lets a new chat reuse the project",
    () =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: NONGIT_PROJECT_ID };
        const failure = yield* admission.check({ ...input, createsWorktree: true });
        assert.isFalse(failure.allowed);
        assert.include(
          RepoConcurrencyAdmission.formatRepoConcurrencyFailure(failure).message,
          "93 GiB",
        );
        assert.isTrue((yield* admission.check(input)).allowed);
        assert.isTrue((yield* admission.withReservation(input, () => Effect.void)).admitted);
        assert.isTrue((yield* admission.check({ ...input, checkoutPath: "/existing" })).allowed);
        assert.isTrue((yield* admission.check({ ...input, scheduledPurpose: "drain" })).allowed);
        assert.isTrue(
          (yield* admission.check({ ...input, wakeThreadId: ThreadId.make("existing") })).allowed,
        );
      }).pipe(
        Effect.provide(
          makeAdmissionLayer({
            options: { worktreesDirectory: Effect.succeed("/checkout") },
            statfs: async () => ({
              blocks: 930 * GIB,
              bsize: 1,
              bavail: 20 * GIB,
              volumeId: "disk",
              floorBytes: 93 * GIB,
              reservationBytes: 4 * GIB,
            }),
          }),
        ),
      ),
  );

  it.effect("records only a disk refusal for an exempt worktree without space", () => {
    const records: Array<Record<string, unknown>> = [];
    const layer = makeAdmissionLayer({
      options: { worktreesDirectory: Effect.succeed("/checkout") },
      statfs: async () => ({
        blocks: 100,
        bsize: GIB,
        bavail: 10,
        volumeId: "disk",
        floorBytes: 10 * GIB,
        reservationBytes: GIB,
      }),
    }).pipe(Layer.provide(recordingJournal(records)));
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const request = { projectId: NONGIT_PROJECT_ID, createsWorktree: true, exempt: true };
      const decision = yield* admission.check(request);
      const reserved = yield* admission.withReservation(request, () => Effect.void);
      assert.deepEqual(
        records.map((record) => record.admittedWithout ?? record.gateFailure),
        ["disk_full", "disk_full"],
      );
      assert.isFalse(decision.allowed);
      assert.isFalse(reserved.admitted);
      assert.isTrue((yield* admission.check({ ...request, createsWorktree: false })).allowed);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "reserves one install on a shared disk until the start finishes or is interrupted",
    () =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: NONGIT_PROJECT_ID, createsWorktree: true };
        const started = yield* Deferred.make<void>();
        const first = yield* admission
          .withReservation(input, () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const second = yield* admission.withReservation(input, () => Effect.void);
        assert.isFalse(second.admitted);
        assert.equal(second.decision.diskShortage?.freeBytes, 15 * GIB);
        yield* Fiber.interrupt(first);
        assert.isTrue((yield* admission.withReservation(input, () => Effect.void)).admitted);
        assert.isTrue((yield* admission.check(input)).allowed);
      }).pipe(
        Effect.provide(
          makeAdmissionLayer({
            options: { worktreesDirectory: Effect.succeed("/checkout") },
            statfs: async () => ({
              blocks: 100 * GIB,
              bsize: 1,
              bavail: 15 * GIB,
              volumeId: "disk",
              floorBytes: 10 * GIB,
              reservationBytes: 4 * GIB,
            }),
          }),
        ),
      ),
  );

  it.live("finds the common volume from a subfolder of a local linked worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const processes = yield* VcsProcess.VcsProcess;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "disk-worktree-" }),
      );
      const linked = path.join(root, "linked");
      const git = (...args: string[]) =>
        processes.run({ operation: "test", command: "git", args, cwd: root });
      yield* git("init", "-b", "main");
      yield* git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=t@t",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      );
      yield* git("worktree", "add", "-b", "feature", linked);
      const checkoutPath = path.join(linked, "src");
      yield* fs.makeDirectory(checkoutPath);
      const input = { projectId: NONGIT_PROJECT_ID, checkoutPath };
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        assert.deepEqual((yield* admission.check(input)).diskShortage, {
          volume: "repository",
          freeBytes: 7,
        });
        assert.isFalse(
          (yield* admission.withReservation(input, () => Effect.die("started"))).admitted,
        );
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerConfig.layerTest(root, root),
                ServerSettings.layerTest(),
                makeAdmissionDependencies({
                  statfs: async (target) => ({
                    blocks: 2 * GIB,
                    bsize: 1,
                    bavail: path.normalize(target) === path.join(root, ".git") ? 7 : GIB,
                  }),
                }),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(layerLiveGit)),
  );

  it.live(
    "warns without paths on failed Git metadata discovery and stays quiet outside repositories",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const processes = yield* VcsProcess.VcsProcess;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "private-name-" });
        const locate = yield* makeGitDiskDirectoryReader;
        const messages: unknown[] = [];
        const logger = Logger.make(({ message }) => messages.push(message));
        const read = locate(cwd).pipe(Effect.provide(Logger.layer([logger])));
        assert.equal(yield* read, cwd);
        assert.notInclude(JSON.stringify(messages), "Git metadata");
        yield* processes.run({
          operation: "test",
          command: "git",
          args: ["init", "-b", "main"],
          cwd,
        });
        yield* fs.writeFileString(path.join(cwd, ".git", "config"), "[invalid private-name\n");
        assert.equal(yield* read, cwd);
        const logged = JSON.stringify(messages);
        assert.include(logged, "Git metadata");
        assert.notInclude(logged, "private-name");
        assert.notInclude(logged, ".git/config");
      }).pipe(Effect.scoped, Effect.provide(layerLiveGit)),
  );

  it.effect("continues checking the destination when metadata discovery stalls", () =>
    Effect.gen(function* () {
      const warnings: unknown[] = [];
      const slot = yield* Semaphore.make(1);
      const cleanup = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const result = yield* Deferred.make<void>();
      const logger = Logger.make(({ message }) => warnings.push(message));
      const layer = makeAdmissionLayer({
        options: {
          commonGitDir: () =>
            slot.withPermit(
              Effect.never.pipe(
                Effect.ensuring(
                  Deferred.succeed(cleanup, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  ),
                ),
              ),
            ),
          worktreesDirectory: Effect.succeed("/checkout"),
        },
        statfs: async (target) => ({
          blocks: 2 * GIB,
          bsize: 1,
          bavail: target === "/checkout" ? 0 : GIB,
        }),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const fiber = yield* admission
          .check({ projectId: TARGET_PROJECT_ID, createsWorktree: true })
          .pipe(
            Effect.tap(() => Deferred.succeed(result, undefined)),
            Effect.forkChild({ startImmediately: true }),
          );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("1500 millis");
          assert.isTrue(yield* Deferred.isDone(cleanup));
          assert.isTrue(Option.isNone(yield* slot.withPermitsIfAvailable(1)(Effect.void)));
          assert.isTrue(yield* Deferred.isDone(result));
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        yield* slot.withPermit(Effect.void);
        assert.deepEqual((yield* Fiber.join(fiber)).diskShortage, {
          volume: "worktree",
          freeBytes: 0,
        });
        assert.include(JSON.stringify(warnings), "Git metadata");
      }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
    }),
  );

  it.effect("measures the metadata volume after a slow lookup when a test lifts the deadline", () =>
    Effect.gen(function* () {
      const looking = yield* Deferred.make<void>();
      const found = yield* Deferred.make<string>();
      const layer = makeAdmissionLayer({
        options: {
          commonGitDir: () =>
            Deferred.succeed(looking, undefined).pipe(Effect.andThen(Deferred.await(found))),
        },
        statfs: async (target) => ({
          blocks: 2 * GIB,
          bsize: 1,
          bavail: target === "/other/main/.git" ? GIB : 0,
        }),
      }).pipe(Layer.provide(layerLiftedProcessDeadlines));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const fiber = yield* admission
          .check({ projectId: NONGIT_PROJECT_ID, createsWorktree: true })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(looking);
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(found, "/other/main/.git");
        assert.isUndefined((yield* Fiber.join(fiber)).diskShortage);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("stops the metadata command after a second unless a test lifts the deadline", () =>
    Effect.gen(function* () {
      const timeouts: Array<number | undefined> = [];
      const locate = makeGitDiskDirectoryReader.pipe(
        Effect.flatMap((read) => read("/checkout")),
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            Layer.mock(VcsProcess.VcsProcess)({
              run: ({ timeoutMs }) =>
                Effect.sync(() => {
                  timeouts.push(timeoutMs);
                  return {
                    exitCode: ChildProcessSpawner.ExitCode(0),
                    stdout: "/main/.git\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }),
            }),
          ),
        ),
      );
      yield* locate;
      yield* locate.pipe(Effect.provide(layerLiftedProcessDeadlines));
      assert.deepEqual(timeouts, [1000, Infinity]);
    }),
  );

  it.effect.each(["local-only", "linked worktree"])(
    "checks the Git metadata volume independently of remote identity for a %s repository",
    (kind) =>
      Effect.gen(function* () {
        const input = {
          projectId: kind === "local-only" ? NONGIT_PROJECT_ID : TARGET_PROJECT_ID,
          createsWorktree: true,
        };
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const refusal = yield* admission.check(input);
        assert.deepEqual(refusal.diskShortage, { volume: "repository", freeBytes: 42 });
        const held = yield* admission.withReservation(input, () => Effect.die("started"));
        assert.isFalse(held.admitted);
        assert.deepEqual(held.decision.diskShortage, refusal.diskShortage);
      }).pipe(
        Effect.provide(
          makeAdmissionLayer({
            options: {
              commonGitDir: (root: string) =>
                Effect.succeed(kind === "local-only" ? root + "/.git" : "/other/main/.git"),
              worktreesDirectory: Effect.succeed("/checkout"),
            },
            statfs: async (target) => ({
              blocks: 2 * GIB,
              bsize: 1,
              bavail: target.endsWith("/.git") ? 42 : GIB,
            }),
          }),
        ),
      ),
  );

  it.effect("admits a fresh worktree when only the source checkout is full", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const input = { projectId: TARGET_PROJECT_ID, createsWorktree: true };
      assert.isTrue((yield* admission.check(input)).allowed);
      assert.isTrue((yield* admission.withReservation(input, () => Effect.void)).admitted);
      const shared = { projectId: TARGET_PROJECT_ID };
      assert.deepEqual((yield* admission.check(shared)).diskShortage, {
        volume: "repository",
        freeBytes: 0,
      });
      assert.isFalse(
        (yield* admission.withReservation(shared, () => Effect.die("started"))).admitted,
      );
    }).pipe(
      Effect.provide(
        makeAdmissionLayer({
          options: {
            commonGitDir: () => Effect.succeed("/other/main/.git"),
            worktreesDirectory: Effect.succeed("/destination"),
          },
          statfs: async (target) => ({
            blocks: 2 * GIB,
            bsize: 1,
            bavail: target === "/other/main/.git" || target === "/destination" ? 2 * GIB : 0,
          }),
        }),
      ),
    ),
  );

  it.effect.each(["healthy", "unreadable"])(
    "checks a separate volume only for a new worktree when the repository drive is %s",
    (repository) =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: TARGET_PROJECT_ID };
        assert.isTrue((yield* admission.check(input)).allowed);
        const refusal = yield* admission.check({ ...input, createsWorktree: true });
        assert.isFalse(refusal.allowed);
        assert.deepEqual(refusal.diskShortage, { volume: "worktree", freeBytes: 100 });
      }).pipe(
        Effect.provide(
          makeAdmissionLayer({
            options: { worktreesDirectory: Effect.succeed("/separate/worktrees") },
            statfs: async (target) => {
              const destination = target === "/separate/worktrees";
              if (!destination && repository === "unreadable") throw new Error("unavailable");
              return { blocks: 2 * GIB, bsize: 1, bavail: destination ? 100 : GIB };
            },
          }),
        ),
      ),
  );

  it.effect.each(["shadow", "enforce"] as const)(
    "checks live memory for a drain without repository keys (%s)",
    (mode) =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const drain = { projectId: NONGIT_PROJECT_ID, scheduledPurpose: "drain" } as const;
        const precheck = yield* admission.check(drain);
        const reservation = yield* admission.withReservation(drain, () => Effect.void);
        assert.deepEqual(
          [precheck.memoryShortage, reservation.decision.memoryShortage],
          [shortage, shortage],
        );
        assert.isFalse(precheck.allowed);
        assert.isFalse(reservation.admitted);
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerLive().pipe(
            Layer.provide(
              Layer.mergeAll(
                makeAdmissionDependencies({}),
                MemoryAdmission.layerTest(shortage),
                gateSettings(mode, 1),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "counts local + peer implementation/landing threads across alias keys without double-counting and ignores read-only, archived, or other-repo threads",
    () =>
      Effect.gen(function* () {
        const implActive1 = ThreadId.make("thread:impl-1");
        const implActive2 = ThreadId.make("thread:impl-2");
        const implLandingOnly = ThreadId.make("thread:impl-landing");
        const planThread = ThreadId.make("thread:plan");
        const reviewAssignedThread = ThreadId.make("thread:review-assigned");
        const reviewTaggedThread = ThreadId.make("thread:review-tag");
        const researchTaggedThread = ThreadId.make("thread:research-tag");
        const designTaggedThread = ThreadId.make("thread:design-tag");
        const archivedThread = ThreadId.make("thread:archived");
        const otherRepoThread = ThreadId.make("thread:other-repo");

        const baseThreads = new Map<ThreadId, OrchestrationV2AppThread>([
          [
            implActive1,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            implActive2,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            implLandingOnly,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            planThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "plan",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            reviewAssignedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              reviewAssignment: { handle: "rev:1" },
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            reviewTaggedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              tags: ["review"],
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            researchTaggedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              tags: ["Research"],
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            designTaggedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              tags: ["design"],
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            archivedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            otherRepoThread,
            {
              projectId: OTHER_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
        ]);

        const activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace> = [
          { threadId: implActive1, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: implActive2, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: planThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: reviewAssignedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: reviewTaggedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: researchTaggedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: designTaggedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: archivedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: otherRepoThread, projectId: OTHER_PROJECT_ID, worktreePath: null },
        ];

        // Duplicate command on implActive1 must not double-count implActive1.
        const openCommandsWithDuplicate: ReadonlyArray<ProjectionOpenCommandTask> = [
          {
            parentThreadId: implActive1,
            taskId: NodeId.make("node:check-1"),
            threadTitle: "Impl 1",
            threadClosed: null,
            label: "check",
            command: "vp run check:changed",
            cwd: `/workspace/${TARGET_PROJECT_ID}`,
          },
        ];

        // 2 local + 1 peer (reporting both alias keys at 1) = 3 active -> allows 4th.
        const underCapLayer = makeAdmissionLayer({
          activeWorkspaces,
          openCommands: openCommandsWithDuplicate,
          threads: baseThreads,
          peerLinks: [makeLink(PEER_A_ID, { label: "Zoro-VPS" })],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: {
                  "github.com/pingdotgg/t3code": 1,
                  "github.com/gigazoro/codeship": 1,
                  "github.com/gigazoro/other-repo": 3,
                },
              },
            }),
        });

        const underDecision = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(Effect.provide(underCapLayer));

        assert.equal(underDecision.allowed, true);
        assert.equal(underDecision.activeCount, 3);
        assert.equal(underDecision.limit, 4);
        assert.deepEqual(
          underDecision.breakdown.map(({ environmentId, label, count }) => ({
            environmentId,
            label,
            count,
          })),
          [
            { environmentId: "local", label: "local", count: 2 },
            { environmentId: PEER_A_ID, label: "Zoro-VPS", count: 1 },
          ],
        );

        // Adding a landing-only command thread locally brings local to 3 + peer 1 = 4 -> blocks 5th.
        const atCapLayer = makeAdmissionLayer({
          activeWorkspaces,
          openCommands: [
            ...openCommandsWithDuplicate,
            {
              parentThreadId: implLandingOnly,
              taskId: NodeId.make("node:land-1"),
              threadTitle: "Landing",
              threadClosed: null,
              label: "land",
              command: "node .github/scripts/landing-turn.cjs land",
              cwd: `/workspace/${TARGET_PROJECT_ID}`,
            },
          ],
          threads: baseThreads,
          peerLinks: [makeLink(PEER_A_ID, { label: "Zoro-VPS" })],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: {
                  "github.com/pingdotgg/t3code": 1,
                  "github.com/gigazoro/codeship": 1,
                },
              },
            }),
        });

        const atCapDecision = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(Effect.provide(atCapLayer));

        assert.equal(atCapDecision.allowed, false);
        assert.equal(atCapDecision.activeCount, 4);
        assert.equal(atCapDecision.limit, 4);

        // Batch check at 2 active: requesting 2 fits (2 + 2 <= 4); requesting 3 is blocked (2 + 3 > 4).
        const batchLayer = makeAdmissionLayer({
          activeWorkspaces: [
            { threadId: implActive1, projectId: TARGET_PROJECT_ID, worktreePath: null },
            { threadId: implActive2, projectId: TARGET_PROJECT_ID, worktreePath: null },
          ],
          threads: baseThreads,
        });
        const [batchFits, batchOver] = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return [
            yield* admission.check({ projectId: TARGET_PROJECT_ID, requestedCount: 2 }),
            yield* admission.check({ projectId: TARGET_PROJECT_ID, requestedCount: 3 }),
          ] as const;
        }).pipe(Effect.provide(batchLayer));

        assert.equal(batchFits.allowed, true);
        assert.equal(batchFits.activeCount, 2);
        assert.equal(batchOver.allowed, false);
        assert.equal(batchOver.requestedCount, 3);
      }),
  );

  it.effect(
    "counts 0 for unreachable, self, and never-answered older, missing-tool, failing, and timed-out peers while still counting healthy peers",
    () =>
      Effect.gen(function* () {
        const envOffline = EnvironmentId.make("env:offline");
        const envOld = EnvironmentId.make("env:old");
        const envMissingTool = EnvironmentId.make("env:missing-tool");
        const envFailing = EnvironmentId.make("env:failing");
        const envTimedOut = EnvironmentId.make("env:timed-out");
        const started = yield* Deferred.make<void>();
        const stalled = yield* Deferred.make<never>();
        const probed: Array<EnvironmentId> = [];

        const layer = makeAdmissionLayer({
          peerLinks: [
            makeLink(LOCAL_ENV_ID, { label: "Self" }),
            makeLink(envOffline, { label: "Offline", status: "unreachable" }),
            makeLink(envOld, { label: "Older" }),
            makeLink(envMissingTool, { label: "MissingTool" }),
            makeLink(envFailing, { label: "Failing" }),
            makeLink(envTimedOut, { label: "TimedOut" }),
            makeLink(PEER_B_ID, { label: "HealthyPeer" }),
          ],
          onPeerCallIfAvailable: (environmentId) => {
            probed.push(environmentId);
            if (environmentId === envTimedOut) {
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(stalled)),
              );
            }
            if (environmentId === envMissingTool) return Effect.succeedNone;
            if (environmentId === envOld) return Effect.succeedSome({ providers: [] });
            if (environmentId === envFailing) {
              return Effect.fail(
                new OrchestratorMcpFailure({ code: "unreachable", message: "peer error" }),
              );
            }
            return Effect.succeedSome({
              capacity: {
                activeImplementationThreadsByRepo: {
                  "github.com/gigazoro/codeship": 2,
                },
              },
            });
          },
        });

        const fiber = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(Effect.provide(layer), Effect.forkChild);

        yield* Deferred.await(started);
        yield* TestClock.adjust(Duration.millis(1500));
        const decision = yield* Fiber.join(fiber);

        assert.isFalse(probed.includes(LOCAL_ENV_ID));
        assert.isFalse(probed.includes(envOffline));
        assert.isTrue(probed.includes(envMissingTool));
        assert.equal(decision.allowed, true);
        assert.equal(decision.activeCount, 2);
        assert.equal(
          decision.breakdown.find((entry) => entry.environmentId === PEER_B_ID)?.count,
          2,
        );
        assert.equal(
          decision.breakdown.find((entry) => entry.environmentId === envMissingTool)?.count,
          0,
        );
        assert.equal(
          decision.breakdown.find((entry) => entry.environmentId === envTimedOut)?.count,
          0,
        );
      }),
  );

  it.effect.each(["unlink", "expire", "reject", "disable", "replace"] as const)(
    "removes parked details on %s directly from status without probing",
    (change) =>
      Effect.gen(function* () {
        const link = makeLink(PEER_A_ID);
        const offline = { ...link, status: "unreachable" as const };
        let enabled = true;
        let stored: PeerLinkSummary[] = [offline];
        let lists = 0;
        const layer = makeAdmissionLayer({
          peerLinksEnabled: () => enabled,
          onPeerList: () => Effect.succeed([++lists === 1 ? link : offline]),
          onStoredList: () => Effect.succeed(stored),
          onPeerCall: () =>
            Effect.succeed({
              capacity: { activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 1 } },
            }),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const status = admission.parkedImplementationSlots!;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal((yield* check).activeCount, 1);
          // The first miss after an idle interval can park immediately.
          yield* TestClock.adjust(Duration.minutes(10));
          assert.equal((yield* check).activeCount, 0);
          assert.equal((yield* status)[0]?.lastAnswerAgeMs, 600_000);
          switch (change) {
            case "unlink":
              stored = [];
              break;
            case "expire":
              stored = [{ ...offline, expiresAt: yield* DateTime.now }];
              break;
            case "reject":
              stored = [{ ...offline, rejectedAt: yield* DateTime.now }];
              break;
            case "disable":
              enabled = false;
              break;
            case "replace":
              stored = [{ ...offline, linkedAt: DateTime.add(link.linkedAt, { seconds: 1 }) }];
              break;
          }
          assert.deepEqual(yield* status, []);
          enabled = true;
          stored = [offline];
          assert.deepEqual(yield* status, []);
          assert.equal(lists, 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["list", "probe"] as const)(
    "a delayed %s cannot restore a peer cleared by a newer disabled status read",
    (delay) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const hold = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const link = makeLink(PEER_A_ID);
        let enabled = true;
        let delayed = false;
        let offline = false;
        const layer = makeAdmissionLayer({
          peerLinksEnabled: () => enabled,
          onStoredList: () => Effect.succeed([link]),
          onPeerList: () =>
            (delayed && delay === "list" ? hold : Effect.void).pipe(
              Effect.as([offline ? makeLink(PEER_A_ID, { status: "unreachable" }) : link]),
            ),
          onPeerCall: () =>
            (delayed && delay === "probe" ? hold : Effect.void).pipe(
              Effect.as({
                capacity: {
                  activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 1 },
                },
              }),
            ),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          yield* check;
          delayed = true;
          const older = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          enabled = false;
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(older)).activeCount, 0);
          enabled = true;
          offline = true;
          assert.equal((yield* check).activeCount, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("failed link reads hide details without clearing or extending a cached answer", () =>
    Effect.gen(function* () {
      const link = makeLink(PEER_A_ID);
      const offline = makeLink(PEER_A_ID, { status: "unreachable" });
      const failed = Effect.fail(new PeerLinkError({ reason: "storage", message: "read failed" }));
      let links = [link];
      let listFails = false;
      const layer = makeAdmissionLayer({
        onPeerList: () => (listFails ? failed : Effect.succeed(links)),
        onStoredList: () => (listFails ? failed : Effect.succeed([offline])),
        onPeerCall: () =>
          Effect.succeed({
            capacity: { activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 1 } },
          }),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        const status = admission.parkedImplementationSlots!;
        yield* check;
        yield* TestClock.adjust(Duration.minutes(9));
        listFails = true;
        const unverified = yield* check;
        assert.equal(unverified.activeCount, 1);
        assert.deepEqual(
          unverified.breakdown.map((entry) => entry.environmentId),
          ["local"],
        );
        listFails = false;
        links = [offline];
        assert.equal((yield* check).activeCount, 1);
        yield* TestClock.adjust(Duration.minutes(1));
        assert.equal((yield* check).activeCount, 0);
        listFails = true;
        assert.deepEqual(yield* status, []);
        listFails = false;
        assert.equal((yield* status)[0]?.lastAnswerAgeMs, 600_000);
        links = [];
        yield* check;
        assert.deepEqual(yield* status, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  const peerCapacity = {
    bootId: "b1",
    activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 4 },
    finishedChangesByRepo: { [FORK_ONLY_IDENTITY.canonicalKey]: 2 },
    implementationBudget: { limit: 5 },
    freeCheckSlots: 4,
  };

  it.effect.each(["b1", undefined])(
    "a late first capacity answer from boot %s cannot revive work after a restart",
    (bootId) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const links = [makeLink(PEER_B_ID)];
        const layer = makeAdmissionLayer({
          peerLinks: links,
          onPeerCall: () =>
            links[0]?.bootId
              ? Effect.fail(
                  new OrchestratorMcpFailure({ code: "no_answer", message: "no capacity" }),
                )
              : Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ capacity: { ...peerCapacity, bootId } }),
                ),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const before = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          links[0] = makeLink(PEER_B_ID, { bootId: "b2" });
          assert.equal((yield* check).activeCount, 0);
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(before)).activeCount, 0);
          assert.equal((yield* check).activeCount, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { descriptor: undefined, bootId: "b1" },
    { descriptor: undefined, bootId: undefined },
    { descriptor: "b1", bootId: "b1" },
    { descriptor: "b1", bootId: undefined },
    { descriptor: "b1", bootId: "b2" },
  ])(
    "checks a response from boot $bootId with descriptor $descriptor when an earlier probe learned of the restart",
    ({ descriptor, bootId }) =>
      Effect.gen(function* () {
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let calls = 0;
        const layer = makeAdmissionLayer({
          onPeerList: () => {
            const id = calls >= 2 ? "b2" : descriptor;
            return Effect.succeed([makeLink(PEER_B_ID, id ? { bootId: id } : {})]);
          },
          onPeerCall: () => {
            calls++;
            if (calls === 1)
              return Deferred.succeed(first, undefined).pipe(
                Effect.andThen(Deferred.await(second)),
                Effect.as({ capacity: { bootId: "b2", activeImplementationThreadsByRepo: {} } }),
              );
            if (calls === 2)
              return Deferred.succeed(second, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({ capacity: { ...peerCapacity, bootId } }),
              );
            return Effect.succeed({});
          },
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const discovery = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(first);
          const later = yield* check.pipe(Effect.forkChild);
          assert.equal((yield* Fiber.join(discovery)).activeCount, 0);
          yield* Deferred.succeed(release, undefined);
          const expected = bootId === "b2" ? 4 : 0;
          assert.equal((yield* Fiber.join(later)).activeCount, expected);
          assert.equal((yield* check).activeCount, expected);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["descriptor", "stored read", "unreachable", "failed"])(
    "a slow pre-restart listing cannot erase or park new work (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const probing = yield* Deferred.make<void>();
        const listing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const old = makeLink(PEER_B_ID, { bootId: "b1" });
        let lists = 0;
        let calls = 0;
        const missed = scenario === "unreachable" || scenario === "failed";
        const delayedList: PeerLinks.PeerLinks["Service"]["list"] =
          scenario === "failed"
            ? Effect.fail(new PeerLinkError({ reason: "storage", message: "read failed" }))
            : Effect.succeed([missed ? makeLink(PEER_B_ID, { status: "unreachable" }) : old]);
        const warnings: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "repo-capacity.peer-return-overshoot")
            warnings.push(message[1]);
        });
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          onPeerList: () => {
            lists++;
            if (lists === 1) return Effect.succeed([old]);
            if (lists === 2)
              return Deferred.succeed(listing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(delayedList),
              );
            return Effect.succeed([makeLink(PEER_B_ID, { bootId: "b2" })]);
          },
          onStoredList: () => Effect.succeed([makeLink(PEER_B_ID)]),
          onPeerCall: () =>
            ++calls === 1
              ? Deferred.succeed(probing, undefined).pipe(
                  Effect.andThen(Deferred.await(listing)),
                  Effect.as({ capacity: { ...peerCapacity, bootId: "b2" } }),
                )
              : Effect.succeed(missed ? { capacity: { ...peerCapacity, bootId: "b2" } } : {}),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const discovery = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(probing);
          const delayed = yield* (
            missed
              ? Effect.map(check, (decision) => assert.equal(decision.activeCount, 4))
              : Effect.asVoid(admission.seatShares!)
          ).pipe(Effect.forkChild);
          assert.equal((yield* Fiber.join(discovery)).activeCount, 4);
          if (scenario === "stored read") yield* admission.parkedImplementationSlots!;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(delayed);
          if (missed) yield* TestClock.adjust(Duration.minutes(10));
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
          assert.equal((yield* check).activeCount, 4);
          assert.deepEqual(warnings, []);
        }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
      }),
  );

  it.effect.each(["miss", "restart", "restart after a full check"])(
    "a concurrent same-boot read preserves a %s",
    (result) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let calls = 0;
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          peerLinks: [makeLink(PEER_B_ID, { bootId: "b1" })],
          onPeerCall: () =>
            ++calls === 2
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(
                    result === "miss"
                      ? {}
                      : { capacity: { bootId: "b2", activeImplementationThreadsByRepo: {} } },
                  ),
                )
              : Effect.succeed({ capacity: peerCapacity }),
        });
        const warnings: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "repo-capacity.peer-return-overshoot")
            warnings.push(message[1]);
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal((yield* check).activeCount, 4);
          if (result === "miss") yield* TestClock.adjust(Duration.minutes(10));
          const missed = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          if (result === "restart after a full check") assert.equal((yield* check).activeCount, 4);
          else yield* admission.seatShares!;
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(missed)).activeCount, 0);
          if (result === "miss") {
            assert.equal((yield* admission.parkedImplementationSlots!)[0]?.count, 4);
            assert.equal((yield* check).activeCount, 4);
            assert.deepEqual(warnings, [{ activeCount: 4, limit: 3, overshoot: 1 }]);
          } else {
            assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
            assert.deepEqual(warnings, []);
          }
        }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
      }),
  );

  it.effect(
    "keeps all peer totals through incomplete probes without sampling a partial fleet",
    () =>
      Effect.gen(function* () {
        const records: Array<Record<string, unknown>> = [];
        const samples: number[] = [];
        const link = makeLink(PEER_B_ID);
        let listing: PeerLinks.PeerLinks["Service"]["list"] = Effect.succeed([link]);
        let reply: Effect.Effect<
          Option.Option<unknown>,
          OrchestratorMcpFailure
        > = Effect.succeedSome({ capacity: peerCapacity });
        const layer = makeAdmissionLayer({
          onPeerList: () => listing,
          onPeerCallIfAvailable: () => reply,
        }).pipe(
          Layer.provide(gateSettings("shadow", 3)),
          Layer.provide(recordingJournal(records)),
          Layer.provide(
            Layer.succeed(RepoCapTuner.RepoCapTuner, {
              capFor: () => Effect.succeed(4),
              stepIfDue: ({ fleetFreeCheckSlots }) =>
                Effect.sync(() => {
                  samples.push(fleetFreeCheckSlots);
                  return 4;
                }),
              published: Effect.die("not read by admission"),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const verify = Effect.gen(function* () {
            const decision = yield* check;
            assert.equal(decision.activeCount, 4);
            assert.isFalse(decision.allowed);
            assert.equal(records.at(-1)?.finishedChanges, 2);
            assert.equal(yield* admission.lastObservedFleetSeats!, 8);
            assert.deepEqual(samples, [6]);
          });
          yield* verify;
          for (const partial of [
            { unavailableLandingWaitRepos: [FORK_ONLY_IDENTITY.canonicalKey] },
            { repoCapDecisionByRepo: { repo: { cap: "automatic" } } },
            { freeCheckSlots: "unknown" },
          ]) {
            reply = Effect.succeedSome({ capacity: { ...peerCapacity, ...partial } });
            yield* verify;
          }
          for (const code of [
            "no_answer",
            "peer_framing_error",
            "version_mismatch",
            "orchestration_error",
            "invalid_request",
          ] as const) {
            reply = Effect.fail(new OrchestratorMcpFailure({ code, message: "no capacity" }));
            yield* verify;
          }
          reply = Effect.die("probe defect");
          yield* verify;
          reply = Effect.succeedNone;
          yield* verify;
          reply = Effect.succeedSome({
            capacity: { ...peerCapacity, finishedChangesByRepo: "bad" },
          });
          yield* verify;
          listing = Effect.succeed([{ ...link, status: "unreachable" }]);
          yield* verify;
          listing = Effect.fail(new PeerLinkError({ reason: "storage", message: "read failed" }));
          yield* verify;
          yield* TestClock.adjust(Duration.minutes(10));
          assert.equal((yield* check).activeCount, 0);
          assert.equal(records.at(-1)?.finishedChanges, 0);
          assert.equal(yield* admission.lastObservedFleetSeats!, 3);
          assert.deepEqual(samples, [6]);
          listing = Effect.succeed([link]);
          reply = Effect.succeedSome({
            capacity: { bootId: "b2", activeImplementationThreadsByRepo: {}, freeCheckSlots: 1 },
          });
          assert.equal((yield* check).activeCount, 0);
          assert.deepEqual(samples, [6, 3]);
        }).pipe(Effect.provide(layer));
      }).pipe(withIsolatedMachineChecks),
  );

  it.effect.each(["descriptor", "capacity", "upgrade"] as const)(
    "discards pre-restart counts when the %s reports a new boot before a clean answer",
    (source) =>
      Effect.gen(function* () {
        const links = [makeLink(PEER_B_ID)];
        const records: Array<Record<string, unknown>> = [];
        let reply: unknown = {
          capacity: source === "upgrade" ? { ...peerCapacity, bootId: undefined } : peerCapacity,
        };
        const layer = makeAdmissionLayer({
          peerLinks: links,
          onPeerCall: () => Effect.succeed(reply),
        }).pipe(Layer.provide(recordingJournal(records)), Layer.provide(gateSettings("shadow", 3)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal((yield* check).activeCount, 4);
          reply = source === "upgrade" ? {} : { capacity: { bootId: "b1" } };
          assert.equal((yield* check).activeCount, 4);
          assert.equal(records.at(-1)?.finishedChanges, 2);
          assert.equal(yield* admission.lastObservedFleetSeats!, 8);
          if (source !== "capacity") {
            links[0] = makeLink(PEER_B_ID, { bootId: "b2" });
            reply = {};
          } else {
            reply = { capacity: { bootId: "b2" } };
          }
          assert.equal((yield* check).activeCount, 0);
          assert.equal(records.at(-1)?.finishedChanges, 0);
          assert.equal(yield* admission.lastObservedFleetSeats!, 3);
          links[0] = makeLink(PEER_B_ID, { status: "unreachable" });
          yield* TestClock.adjust(Duration.minutes(10));
          yield* check;
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("decodes peer counts independently of malformed optional telemetry", () =>
    Effect.gen(function* () {
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({
        peerLinks: [makeLink(PEER_B_ID)],
        onPeerCall: () =>
          Effect.succeed({
            capacity: {
              ...peerCapacity,
              occupiedImplementationSeats: "unknown",
              implementationSlotHoldersByRepo: { repo: [{ reason: "future" }] },
              landingWaitForTurnByRepo: { repo: { count: "many" } },
              repoCapDecisionByRepo: { repo: { cap: "automatic" } },
            },
          }),
      }).pipe(Layer.provide(recordingJournal(records)), Layer.provide(defaultModeSettings(3)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        assert.equal((yield* admission.check({ projectId: TARGET_PROJECT_ID })).activeCount, 4);
        assert.equal(records.at(-1)?.finishedChanges, 2);
        assert.equal(yield* admission.lastObservedFleetSeats!, 8);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "warns once for a returned repository across aliases and separately for another repository",
    () =>
      Effect.gen(function* () {
        const links = [makeLink(PEER_A_ID)];
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let delay = false;
        const counts = {
          [FORK_ONLY_IDENTITY.canonicalKey]: 2,
          [UPSTREAM_ONLY_IDENTITY.canonicalKey]: 2,
          [OTHER_REPO_IDENTITY.canonicalKey]: 3,
        };
        const layer = makeAdmissionLayer({
          options: { limit: 1 },
          peerLinks: links,
          onPeerCall: () =>
            (delay
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void
            ).pipe(Effect.as({ capacity: { activeImplementationThreadsByRepo: counts } })),
        });
        const warnings: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "repo-capacity.peer-return-overshoot")
            warnings.push(message[1]);
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          yield* check;
          links[0] = makeLink(PEER_A_ID, { status: "unreachable" });
          yield* TestClock.adjust(Duration.minutes(10));
          yield* check;
          links[0] = makeLink(PEER_A_ID);
          delay = true;
          const older = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          delay = false;
          yield* admission.check({ projectId: OTHER_PROJECT_ID });
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(older)).activeCount, 2);
          assert.deepEqual(warnings, [{ activeCount: 3, limit: 1, overshoot: 2 }]);
          for (const checkoutPath of ["/wt/fork-only", "/wt/upstream-only"]) {
            const result = yield* admission.check({ projectId: TARGET_PROJECT_ID, checkoutPath });
            assert.equal(result.activeCount, 2);
          }
          yield* admission.check({ projectId: OTHER_PROJECT_ID });
          assert.deepEqual(warnings, [
            { activeCount: 3, limit: 1, overshoot: 2 },
            { activeCount: 2, limit: 1, overshoot: 1 },
          ]);
        }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
      }),
  );

  it.effect("admits a replacement when an unreachable peer's grace period expires", () =>
    Effect.gen(function* () {
      const repoKey = REPO_IDENTITY.canonicalKey;
      const holder = {
        threadId: ThreadId.make("thread:away"),
        title: "Private work",
        reason: "active",
        createdAt: "1969-12-30T09:16:00Z",
        worktreePath: null,
      };
      const links = [makeLink(PEER_A_ID, { label: "Laptop" })];
      let online = true;
      const layer = makeAdmissionLayer({
        options: { limit: 1 },
        peerLinks: links,
        onPeerCall: () =>
          online
            ? Effect.succeed({
                capacity: {
                  activeImplementationThreadsByRepo: { [repoKey]: 1 },
                  implementationSlotHoldersByRepo: { [repoKey]: [holder] },
                },
              })
            : Effect.fail(new OrchestratorMcpFailure({ code: "unreachable", message: "offline" })),
      });
      const warnings: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "repo-capacity.peer-return-overshoot") {
          warnings.push(message[1]);
        }
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: TARGET_PROJECT_ID };
        const check = admission.check(input);
        assert.isFalse((yield* check).allowed);
        online = false;
        yield* TestClock.adjust(Duration.minutes(9));
        assert.isFalse((yield* check).allowed);
        yield* TestClock.adjust(Duration.minutes(1));
        const replacement = yield* admission.withReservation(input, () => Effect.void);
        assert.isTrue(replacement.admitted);

        links[0] = makeLink(PEER_A_ID, { label: "Laptop", status: "unreachable" });
        yield* TestClock.adjust(Duration.hours(38));
        const start = yield* admission.withReservation(input, () =>
          Effect.gen(function* () {
            const full = yield* check;
            assert.isFalse(full.allowed);
            assert.equal(full.activeCount, 1);
            const { message } = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(full);
            assert.include(message, "Laptop (parked, last answer 2290m ago)");
            assert.include(message, holder.threadId);
            assert.deepEqual(yield* admission.parkedImplementationSlots!, [
              {
                environmentId: PEER_A_ID,
                label: "Laptop",
                repoKey,
                count: 1,
                threadIds: [holder.threadId],
                lastAnswerAgeMs: 2290 * 60_000,
              },
            ]);
            online = true;
            links[0] = makeLink(PEER_A_ID, { label: "Laptop" });
            // A probe for a different repository can learn of the return first.
            yield* admission.check({ projectId: OTHER_PROJECT_ID });
            const returned = yield* check;
            assert.equal(returned.activeCount, 2);
            assert.isFalse(returned.allowed);
            assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
            yield* check;
            assert.deepEqual(warnings, [{ activeCount: 2, limit: 1, overshoot: 1 }]);
          }),
        );
        assert.isTrue(start.admitted);
        assert.equal((yield* check).activeCount, 1);
      }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
    }),
  );

  it.effect(
    "keeps a peer's last answered count when its probe later times out, until the reuse window passes or the peer refuses",
    () =>
      Effect.gen(function* () {
        const started = yield* Queue.unbounded<void>();
        const stalled = yield* Deferred.make<never>();
        let peer: "answering" | "stalled" | "refusing" = "answering";
        const links = [makeLink(PEER_A_ID, { label: "Zoro-PC" })];
        const layer = makeAdmissionLayer({
          peerLinks: links,
          options: { limit: 4 },
          onPeerCallIfAvailable: () =>
            peer === "answering"
              ? Effect.succeedSome({
                  capacity: {
                    activeImplementationThreadsByRepo: { "github.com/gigazoro/codeship": 3 },
                  },
                })
              : peer === "stalled"
                ? Queue.offer(started, undefined).pipe(Effect.andThen(Deferred.await(stalled)))
                : Effect.fail(
                    new OrchestratorMcpFailure({ code: "capability_denied", message: "revoked" }),
                  ),
        });

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const checkWithProbeTimeout = Effect.gen(function* () {
            const fiber = yield* admission
              .check({ projectId: TARGET_PROJECT_ID, requestedCount: 2 })
              .pipe(Effect.forkChild);
            yield* Queue.take(started);
            yield* TestClock.adjust(Duration.millis(1500));
            return yield* Fiber.join(fiber);
          });

          const answered = yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            requestedCount: 2,
          });
          assert.equal(answered.activeCount, 3);
          assert.isFalse(answered.allowed);

          peer = "stalled";
          const missed = yield* checkWithProbeTimeout;
          assert.equal(missed.activeCount, 3);
          assert.isFalse(missed.allowed);
          assert.equal(missed.breakdown[1]?.label, "Zoro-PC (last answer)");

          yield* TestClock.adjust(Duration.minutes(11));
          const expired = yield* checkWithProbeTimeout;
          assert.equal(expired.activeCount, 0);
          assert.isTrue(expired.allowed);

          peer = "answering";
          yield* admission.check({ projectId: TARGET_PROJECT_ID });
          peer = "refusing";
          const refused = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(refused.activeCount, 0);
          peer = "stalled";
          const afterRefusal = yield* checkWithProbeTimeout;
          assert.equal(afterRefusal.activeCount, 0);

          peer = "answering";
          yield* admission.check({ projectId: TARGET_PROJECT_ID });
          links[0] = makeLink(PEER_A_ID, { label: "Zoro-PC", status: "unreachable" });
          const offline = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(offline.activeCount, 3);
          links[0] = makeLink(PEER_A_ID, { label: "Zoro-PC" });
          peer = "stalled";
          const afterRestart = yield* checkWithProbeTimeout;
          assert.equal(afterRestart.activeCount, 3);
          yield* TestClock.adjust(Duration.minutes(10));
          assert.isTrue((yield* checkWithProbeTimeout).allowed);
          assert.equal((yield* admission.parkedImplementationSlots!)[0]?.count, 3);
          links[0] = makeLink(PEER_A_ID, { status: "rejected" });
          yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
        }).pipe(Effect.provide(layer));
      }),
  );

  const firstContactAnswer = (holder: string, count = 3) => ({
    capacity: {
      activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: count },
      implementationSlotHoldersByRepo: {
        [REPO_IDENTITY.canonicalKey]: [
          {
            threadId: ThreadId.make(holder),
            title: holder,
            reason: "active",
            createdAt: "",
            worktreePath: null,
          },
        ],
      },
      implementationBudget: { limit: 9 },
      occupiedImplementationSeats: count,
    },
  });

  it.effect.each([
    "status read",
    "seat share",
    "pending probe",
    "overlapping probe",
    "overlapping miss",
  ] as const)(
    "counts a reachable first contact when a newer %s has no repository answer",
    (newer) =>
      Effect.gen(function* () {
        const overlapping = newer === "overlapping probe" || newer === "overlapping miss";
        const delayed = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holdFirst = Deferred.succeed(delayed, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const probing = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const peer = makeLink(PEER_B_ID);
        let lists = 0;
        let calls = 0;
        let offline = false;
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          onPeerList: () => {
            // Seed a different peer so the local status read checks stored links.
            lists += 1;
            if (lists === 1) return Effect.succeed([makeLink(PEER_A_ID)]);
            if (lists === 2 && !overlapping) return holdFirst.pipe(Effect.as([peer]));
            return Effect.succeed(
              offline ? [makeLink(PEER_B_ID, { status: "unreachable" })] : [peer],
            );
          },
          onStoredList: () => Effect.succeed([peer]),
          onPeerCall: (id) => {
            if (id === PEER_A_ID)
              return Effect.succeed({ capacity: { activeImplementationThreadsByRepo: {} } });
            calls += 1;
            if (calls === 1 && overlapping) {
              return holdFirst.pipe(Effect.as(firstContactAnswer("thread:direct")));
            }
            if (overlapping || (newer === "pending probe" && calls === 1)) {
              return Deferred.succeed(probing, undefined).pipe(
                Effect.andThen(Deferred.await(releaseProbe)),
                Effect.andThen(
                  newer === "overlapping miss"
                    ? Effect.fail(
                        new OrchestratorMcpFailure({ code: "unreachable", message: "offline" }),
                      )
                    : Effect.succeed(firstContactAnswer("thread:newer")),
                ),
              );
            }
            return Effect.succeed(firstContactAnswer("thread:direct"));
          },
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          yield* check;
          const localSeats = yield* admission.lastObservedFleetSeats!;
          const first = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(delayed);
          const second =
            newer === "pending probe" || overlapping
              ? yield* check.pipe(Effect.forkChild)
              : undefined;
          if (second) yield* Deferred.await(probing);
          if (newer === "status read")
            assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
          if (newer === "seat share")
            assert.equal((yield* admission.seatShares!).peers.get(PEER_B_ID), 3 / 9);
          yield* Deferred.succeed(release, undefined);
          const direct = yield* Fiber.join(first);
          const directSeats = yield* admission.lastObservedFleetSeats!;
          yield* Deferred.succeed(releaseProbe, undefined);
          const winner = second ? yield* Fiber.join(second) : direct;
          offline = true;
          const cached = yield* check;
          const latestHolder =
            second && newer !== "overlapping miss" ? "thread:newer" : "thread:direct";
          for (const [decision, holder] of [
            [direct, "thread:direct"],
            [winner, latestHolder],
            [cached, latestHolder],
          ] as const) {
            assert.deepEqual([decision.activeCount, decision.allowed], [3, false]);
            assert.equal(decision.breakdown[1]?.holders?.[0]?.threadId, ThreadId.make(holder));
          }
          // A pending probe withholds tuning, but the last known machine limit still counts.
          assert.equal(directSeats, localSeats! + 9);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { miss: "offline listing", ageMs: 1 },
    { miss: "offline listing", ageMs: 600_000 },
    { miss: "transient probe failure", ageMs: 1 },
    { miss: "transient probe failure", ageMs: 600_000 },
  ] as const)(
    "counts a fresh answer after a newer $miss with a $ageMs ms old answer",
    ({ miss, ageMs }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const peer = makeLink(PEER_A_ID);
        const links = [peer];
        const parked = ageMs === 600_000;
        let calls = 0;
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          peerLinks: links,
          onPeerCall: () => {
            calls += 1;
            if (calls === 1)
              return Effect.succeed(firstContactAnswer("thread:seed", parked ? 3 : 1));
            if (calls === 2) {
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(firstContactAnswer("thread:fresh")),
              );
            }
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "unreachable", message: "offline" }),
            );
          },
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          yield* check;
          yield* TestClock.adjust(Duration.millis(ageMs));
          const first = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const offline = { ...peer, status: "unreachable" as const };
          if (miss === "offline listing") links[0] = offline;
          const newer = yield* check;
          assert.deepEqual([newer.activeCount, newer.allowed], [parked ? 0 : 1, true]);
          yield* TestClock.adjust(Duration.millis(1));
          yield* Deferred.succeed(release, undefined);
          const late = yield* Fiber.join(first);
          links[0] = offline;
          yield* TestClock.adjust(Duration.millis(599_998));
          const cached = yield* check;
          for (const decision of [late, cached]) {
            assert.deepEqual([decision.activeCount, decision.allowed], [3, false]);
            assert.equal(
              decision.breakdown[1]?.holders?.[0]?.threadId,
              ThreadId.make("thread:fresh"),
            );
          }
          yield* TestClock.adjust(Duration.millis(1));
          assert.equal((yield* check).activeCount, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["removal", "replacement"] as const)(
    "discards a first answer after %s while another peer is still responding",
    (change) =>
      Effect.gen(function* () {
        const busy = makeLink(PEER_A_ID);
        const slow = makeLink(PEER_B_ID);
        const current =
          change === "removal"
            ? []
            : [makeLink(PEER_A_ID, { linkedAt: DateTime.add(busy.linkedAt, { seconds: 1 }) })];
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let links = [busy, slow];
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          onPeerList: () => Effect.succeed(links),
          onStoredList: () => Effect.succeed([...current, slow]),
          onPeerCall: (id) =>
            id === PEER_B_ID
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ capacity: { activeImplementationThreadsByRepo: {} } }),
                )
              : Effect.succeed(firstContactAnswer("thread:busy")),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const first = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* TestClock.adjust(Duration.millis(1));
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
          yield* Deferred.succeed(release, undefined);
          const delayed = yield* Fiber.join(first);
          const seats = yield* admission.lastObservedFleetSeats!;
          links = current.map((peer) => ({ ...peer, status: "unreachable" as const }));
          const offline = yield* check;
          for (const decision of [delayed, offline]) {
            assert.equal(decision.activeCount, 0);
            assert.deepEqual(
              decision.breakdown.flatMap((entry) => entry.holders ?? []),
              [],
            );
          }
          assert.equal(seats, yield* admission.lastObservedFleetSeats!);
          links = current;
          assert.equal((yield* check).activeCount, change === "replacement" ? 3 : 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { older: "full", newer: "full", gap: 1 },
    { older: "lower", newer: "full", gap: 1 },
    { older: "full", newer: "lower", gap: 1 },
    { older: "definitive", newer: "full", gap: 1 },
    { older: "transient", newer: "full", gap: 1 },
    { older: "offline list", newer: "full", gap: 1 },
    { older: "reachable list", newer: "full", gap: 1 },
    { older: "empty list", newer: "full", gap: 1 },
    { older: "lower", newer: "full", gap: 0 },
    { older: "definitive", newer: "full", gap: 0 },
    { older: "full", newer: "revoked", gap: 0 },
    { older: "full", newer: "removed", gap: 0 },
    { older: "full", newer: "replaced", gap: 0 },
    { older: "reachable list", newer: "removed", gap: 0 },
  ] as const)(
    "a late $older decision respects the newer $newer observation ($gap ms apart)",
    ({ older, newer, gap }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const hold = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const original = makeLink(PEER_A_ID);
        const current =
          newer === "replaced"
            ? makeLink(PEER_A_ID, { linkedAt: DateTime.add(original.linkedAt, { seconds: 1 }) })
            : original;
        const answer = (count: number, id: string) =>
          Effect.succeed({
            capacity: {
              activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: count },
              implementationSlotHoldersByRepo: {
                [REPO_IDENTITY.canonicalKey]: [
                  {
                    threadId: ThreadId.make(id),
                    title: id,
                    reason: "active",
                    createdAt: "",
                    worktreePath: null,
                  },
                ],
              },
            },
          });
        const revoked = Effect.fail(
          new OrchestratorMcpFailure({ code: "capability_denied", message: "revoked" }),
        );
        const offline = Effect.fail(
          new OrchestratorMcpFailure({ code: "unreachable", message: "offline" }),
        );
        const stale =
          older === "definitive"
            ? revoked
            : older === "transient"
              ? offline
              : answer(older === "full" ? 3 : 1, "thread:stale");
        const count = newer === "removed" || newer === "revoked" ? 0 : newer === "lower" ? 2 : 3;
        let phase: "older" | "newer" | "final" = "older";
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          onPeerList: () => {
            if (phase === "final")
              return Effect.succeed([{ ...current, status: "unreachable" as const }]);
            if (phase === "newer") return Effect.succeed(newer === "removed" ? [] : [current]);
            if (older === "empty list") return hold.pipe(Effect.as([]));
            if (older === "offline list" || older === "reachable list") {
              return hold.pipe(
                Effect.as([
                  makeLink(PEER_A_ID, {
                    status: older === "offline list" ? "unreachable" : "reachable",
                  }),
                ]),
              );
            }
            return Effect.succeed([original]);
          },
          onPeerCall: () =>
            phase === "older"
              ? hold.pipe(Effect.andThen(stale))
              : phase === "newer"
                ? newer === "revoked"
                  ? revoked
                  : answer(count, "thread:winner")
                : stale,
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const first = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          if (gap) yield* TestClock.adjust(Duration.millis(gap));
          phase = "newer";
          const winner = yield* check;
          phase = "final";
          yield* Deferred.succeed(release, undefined);
          const late = yield* Fiber.join(first);
          const final = yield* check;
          for (const [name, decision, expected] of [
            ["newer", winner, count],
            ["late", late, newer === "replaced" ? 0 : count],
            ["final", final, count],
          ] as const) {
            assert.deepEqual(
              [decision.activeCount, decision.allowed],
              [expected, expected < 3],
              name,
            );
            assert.deepEqual(
              decision.breakdown[1]?.holders?.map((holder) => holder.threadId) ?? [],
              expected ? ["thread:winner"] : [],
              name,
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("a late success cannot refresh or count a parked winning answer", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const links = [makeLink(PEER_A_ID)];
      let delay = true;
      const layer = makeAdmissionLayer({
        options: { limit: 3, probeTimeout: Duration.minutes(11) },
        peerLinks: links,
        onPeerCall: () =>
          (delay
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void
          ).pipe(
            Effect.as({
              capacity: {
                activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: delay ? 1 : 3 },
              },
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        const first = yield* check.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        delay = false;
        assert.isFalse((yield* check).allowed);
        links[0] = makeLink(PEER_A_ID, { status: "unreachable" });
        yield* TestClock.adjust(Duration.millis(599_999));
        assert.isFalse((yield* check).allowed);
        yield* TestClock.adjust(Duration.millis(1));
        yield* Deferred.succeed(release, undefined);
        const late = yield* Fiber.join(first);
        assert.deepEqual(
          [late.activeCount, late.allowed, late.breakdown[1]?.parkedCount],
          [0, true, 3],
        );
        const [parked] = yield* admission.parkedImplementationSlots!;
        assert.deepEqual([parked?.count, parked?.lastAnswerAgeMs], [3, 600_000]);
        assert.isTrue((yield* check).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a late stored listing cannot clear a newer capacity answer", () =>
    Effect.gen(function* () {
      const releaseStored = yield* Deferred.make<void>();
      const links = [makeLink(PEER_A_ID)];
      let count = 1;
      const layer = makeAdmissionLayer({
        peerLinks: links,
        onStoredList: () => Deferred.await(releaseStored).pipe(Effect.as([])),
        onPeerCall: () =>
          Effect.succeed({
            capacity: {
              activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: count },
            },
          }),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        yield* check;
        const staleStatus = yield* admission.parkedImplementationSlots!.pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.millis(1));
        count = 2;
        yield* check;
        yield* Deferred.succeed(releaseStored, undefined);
        assert.deepEqual(yield* Fiber.join(staleStatus), []);
        links[0] = makeLink(PEER_A_ID, { status: "unreachable" });
        assert.equal((yield* check).activeCount, 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("releases landed worktrees and names the remaining local and peer slot holders", () =>
    Effect.gen(function* () {
      const landed = ThreadId.make("thread:landed");
      const merged = ThreadId.make("thread:merged-pr");
      const dirty = ThreadId.make("thread:dirty");
      const busy = ThreadId.make("thread:busy");
      const unlanded = ThreadId.make("thread:unlanded");
      const peerHolder = ThreadId.make("thread:peer-holder");
      const thread = (id: ThreadId, title: string) =>
        ({
          id,
          title,
          projectId: TARGET_PROJECT_ID,
          worktreePath: `/worktrees/${id}`,
          interactionMode: "default",
          archivedAt: null,
          createdAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
        }) as OrchestrationV2AppThread;
      const started = yield* Queue.unbounded<void>();
      const deps = makeAdmissionDependencies({
        worktrees: [landed, merged, dirty, busy, unlanded].map((threadId) => ({
          threadId,
          projectId: TARGET_PROJECT_ID,
          revision: "initial",
          wakeReason: null,
        })),
        openCommands: [
          {
            parentThreadId: landed,
            taskId: NodeId.make("node:finished-command"),
            threadTitle: "Already landed",
            threadClosed: null,
            label: null,
            command: "node .github/scripts/landing-turn.cjs land",
            cwd: `/workspace/${TARGET_PROJECT_ID}`,
            processFinished: true,
          },
          {
            parentThreadId: busy,
            taskId: NodeId.make("node:running-command"),
            threadTitle: "Running tests",
            threadClosed: null,
            label: null,
            command: "node script.cjs",
            cwd: `/workspace/${TARGET_PROJECT_ID}`,
          },
        ],
        threads: new Map([
          [landed, thread(landed, "Already landed")],
          [
            merged,
            {
              ...thread(merged, "Squash merged"),
              pullRequests: [
                {
                  host: "github.com",
                  repository: "GigaZoro/CodeShip",
                  number: 1,
                  url: "https://github.com/GigaZoro/CodeShip/pull/1",
                  source: "agent",
                  linkedAt: "2026-11-28T00:00:00Z",
                  snapshot: {
                    state: "merged",
                    title: "Squash merged",
                    headBranch: "topic",
                    baseBranch: "main",
                    isDraft: false,
                    updatedAt: null,
                    syncedAt: "2026-11-28T00:00:00Z",
                  },
                  stack: null,
                  endedWatch: {
                    startedAt: "2026-11-28T00:00:00Z",
                    headSha: "b".repeat(40),
                    failedChecks: [],
                    passedChecks: [],
                    passed: false,
                    remarksThrough: "2026-11-28T00:00:00Z",
                    remarkIds: [],
                    conflicting: false,
                    wakes: 0,
                  },
                },
              ],
            },
          ],
          [dirty, thread(dirty, "Local edits")],
          [busy, thread(busy, "Running tests")],
          [unlanded, thread(unlanded, "Still shipping")],
        ]),
        peerLinks: [makeLink(PEER_A_ID)],
        onPeerCall: () =>
          Effect.succeed({
            capacity: {
              activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 1 },
              implementationSlotHoldersByRepo: {
                [REPO_IDENTITY.canonicalKey]: [
                  {
                    threadId: peerHolder,
                    title: "Peer implementation",
                    worktreePath: null,
                    reason: "active turn",
                    createdAt: "2026-11-28T00:00:00Z",
                  },
                ],
              },
            },
          }),
      });
      const worktreeCapacity = RepoWorktreeCapacity.layer.pipe(
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            unmergedWork: ({ cwd, remoteDefault }) =>
              Queue.offer(started, undefined).pipe(
                Effect.andThen(Effect.sleep("100 millis")),
                Effect.as({
                  refName: "topic",
                  changedFileCount: cwd === `/worktrees/${dirty}` ? 1 : 0,
                  unmergedCommitCount:
                    cwd === `/worktrees/${unlanded}` ||
                    (cwd === `/worktrees/${merged}` &&
                      remoteDefault?.mergedPullRequestRepositoryKey !==
                        "github.com/gigazoro/codeship")
                      ? 1
                      : 0,
                }),
              ),
          }),
        ),
      );
      const decision = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = yield* admission
          .check({ projectId: TARGET_PROJECT_ID })
          .pipe(Effect.forkChild);
        yield* Queue.takeN(started, 4);
        yield* TestClock.adjust("100 millis");
        return yield* Fiber.join(check);
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerLive({ limit: 4 }).pipe(
            Layer.provide(Layer.merge(deps, worktreeCapacity)),
          ),
        ),
      );
      assert.equal(decision.activeCount, 4);
      assert.isFalse(decision.allowed);
      const message = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(decision).message;
      assert.include(message, unlanded);
      assert.include(message, "Still shipping");
      assert.include(message, "Local edits");
      assert.include(message, "uncommitted work");
      assert.include(message, "Running tests");
      assert.include(message, "running command");
      assert.include(message, peerHolder);
      assert.include(message, "Peer implementation");
      assert.notInclude(message, landed);
      assert.notInclude(message, merged);
    }),
  );

  it.effect("answers admission while an idle worktree check is still running", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:slow-worktree");
      const initial = {
        threadId,
        projectId: TARGET_PROJECT_ID,
        revision: "first",
        wakeReason: null,
      };
      const worktrees = [initial];
      const started = yield* Queue.unbounded<void>();
      const firstCheck = yield* Deferred.make<void>();
      const secondCheck = yield* Deferred.make<void>();
      const deps = makeAdmissionDependencies({
        worktrees,
        threads: new Map([
          [
            threadId,
            {
              id: threadId,
              title: "Slow worktree",
              projectId: TARGET_PROJECT_ID,
              worktreePath: "/worktrees/slow",
              interactionMode: "default",
              archivedAt: null,
            } as OrchestrationV2AppThread,
          ],
        ]),
      });
      const worktreeCapacity = RepoWorktreeCapacity.layer.pipe(
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            unmergedWork: () =>
              Queue.offer(started, undefined).pipe(
                Effect.andThen(() => {
                  const clean = { refName: "topic", changedFileCount: 0, unmergedCommitCount: 0 };
                  switch (worktrees[0]?.revision) {
                    case "first":
                      return Deferred.await(firstCheck).pipe(Effect.as(clean));
                    case "after another turn":
                      return Deferred.await(secondCheck).pipe(
                        Effect.as({ ...clean, changedFileCount: 1 }),
                      );
                    default:
                      return Effect.succeed(clean).pipe(Effect.delay("100 millis"));
                  }
                }),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const fiber = yield* admission
          .check({ projectId: TARGET_PROJECT_ID })
          .pipe(Effect.forkChild);
        yield* Queue.take(started);
        yield* TestClock.adjust("250 millis");
        const decision = yield* Fiber.join(fiber);
        assert.equal(decision.activeCount, 1);
        assert.equal(decision.breakdown[0]?.holders?.[0]?.reason, "worktree check pending");

        yield* Deferred.succeed(firstCheck, undefined);
        yield* TestClock.adjust("1 millis");
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        assert.equal((yield* check).activeCount, 0);

        worktrees[0] = { ...initial, revision: "after another turn" };
        const pending = yield* check.pipe(Effect.forkChild);
        yield* Queue.take(started);
        yield* TestClock.adjust("250 millis");
        const revised = yield* Fiber.join(pending);
        assert.equal(revised.activeCount, 1);
        assert.equal(revised.breakdown[0]?.holders?.[0]?.reason, "worktree check pending");
        yield* Deferred.succeed(secondCheck, undefined);
        yield* TestClock.adjust("1 millis");
        assert.equal((yield* check).breakdown[0]?.holders?.[0]?.reason, "uncommitted work");

        worktrees[0] = { ...initial, revision: "landed in a later turn" };
        const promptCheck = yield* check.pipe(Effect.forkChild);
        yield* Queue.take(started);
        yield* TestClock.adjust("100 millis");
        assert.equal((yield* Fiber.join(promptCheck)).activeCount, 0);
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerLive({ limit: 1 }).pipe(
            Layer.provide(Layer.merge(deps, worktreeCapacity)),
          ),
        ),
      );
    }),
  );

  it.effect(
    "counts an idle implementation thread waiting on its own work, except the one being woken",
    () =>
      Effect.gen(function* () {
        const running = ThreadId.make("thread:running");
        const idleAwaiting = ThreadId.make("thread:idle-awaiting");
        const idleReview = ThreadId.make("thread:idle-review");
        const implementation = {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread;
        const layer = makeAdmissionLayer({
          activeWorkspaces: [
            { threadId: running, projectId: TARGET_PROJECT_ID, worktreePath: "/worktrees/run" },
          ],
          worktrees: [
            {
              threadId: idleAwaiting,
              projectId: TARGET_PROJECT_ID,
              revision: "initial",
              wakeReason: "active delegate",
            },
            {
              threadId: idleReview,
              projectId: TARGET_PROJECT_ID,
              revision: "initial",
              wakeReason: "active delegate",
            },
          ],
          threads: new Map([
            [running, implementation],
            [idleAwaiting, implementation],
            [idleReview, { ...implementation, tags: ["review"] }],
          ]),
          options: { limit: 2 },
        });

        const [launch, wake] = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return [
            yield* admission.check({ projectId: TARGET_PROJECT_ID }),
            yield* admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: idleAwaiting }),
          ] as const;
        }).pipe(Effect.provide(layer));

        assert.equal(launch.activeCount, 2);
        assert.isFalse(launch.allowed);
        assert.equal(wake.activeCount, 1);
        assert.isTrue(wake.allowed);
      }),
  );

  it.effect(
    "allows scratch/non-git/missing projects and respects option and env cap overrides",
    () =>
      Effect.gen(function* () {
        const impl1 = ThreadId.make("thread:override-1");
        const impl2 = ThreadId.make("thread:override-2");
        const threads = new Map<ThreadId, OrchestrationV2AppThread>([
          [
            impl1,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            impl2,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
        ]);
        const activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace> = [
          { threadId: impl1, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: impl2, projectId: TARGET_PROJECT_ID, worktreePath: null },
        ];

        const nonGitDecision = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return [
            yield* admission.check({ projectId: NONGIT_PROJECT_ID }),
            yield* admission.check({ projectId: ProjectId.make("project:missing") }),
          ] as const;
        }).pipe(Effect.provide(makeAdmissionLayer({ activeWorkspaces, threads })));

        assert.equal(nonGitDecision[0].allowed, true);
        assert.equal(nonGitDecision[0].repoKey, null);
        assert.equal(nonGitDecision[1].allowed, true);
        assert.equal(nonGitDecision[1].repoKey, null);

        // Option override limit=2 blocks at 2 active threads.
        const optionBlocked = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(
          Effect.provide(makeAdmissionLayer({ activeWorkspaces, threads, options: { limit: 2 } })),
        );
        assert.equal(optionBlocked.limit, 2);
        assert.equal(optionBlocked.allowed, false);

        // Env override T3CODE_REPO_IMPLEMENTATION_CAP=2 blocks at 2 active threads.
        const envBlocked = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(
          Effect.provide(
            makeAdmissionLayer({ activeWorkspaces, threads }).pipe(
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: {
                      [RepoCapTuning.REPO_IMPLEMENTATION_CAP_ENV]: "2",
                      T3CODE_MACHINE_IMPLEMENTATION_SLOTS: TEST_MACHINE_SEATS,
                    },
                  }),
                ),
              ),
            ),
          ),
        );
        assert.equal(envBlocked.limit, 2);
        assert.equal(envBlocked.allowed, false);
      }),
  );

  it.effect(
    "takes the tuned cap but samples free check slots only when every linked peer answers with a valid reading",
    () =>
      Effect.gen(function* () {
        const implementation = {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread;
        const threadIds = [1, 2, 3, 4].map((index) => ThreadId.make(`thread:tuned-${index}`));
        const yesterday = { date: "2026-11-29", ...countWaitForTurn([120_000, 120_000]) };
        const decision = { cap: 5, decidedDate: "2026-11-29" };
        const stepInputs: Array<RepoCapTuner.RepoCapStepInput> = [];
        const tuner = (cap: number) =>
          Layer.succeed(RepoCapTuner.RepoCapTuner, {
            capFor: () => Effect.succeed(cap),
            stepIfDue: (input) => Effect.sync(() => (stepInputs.push(input), cap)),
            published: Effect.die("not read by admission"),
          });
        const admissionWith = (cap: number, secondPeerOnline: boolean) =>
          RepoConcurrencyAdmission.layerLive().pipe(
            Layer.provide(tuner(cap)),
            Layer.provide(
              makeAdmissionDependencies({
                activeWorkspaces: threadIds.map((threadId) => ({
                  threadId,
                  projectId: TARGET_PROJECT_ID,
                  worktreePath: null,
                })),
                threads: new Map(threadIds.map((threadId) => [threadId, implementation])),
                peerLinks: [makeLink(PEER_A_ID), makeLink(PEER_B_ID)],
                onPeerCallIfAvailable: (environmentId) =>
                  environmentId === PEER_A_ID
                    ? Effect.succeedSome({
                        capacity: {
                          activeImplementationThreadsByRepo: {},
                          freeCheckSlots: 3,
                          landingWaitForTurnByRepo: { [REPO_IDENTITY.canonicalKey]: yesterday },
                          repoCapDecisionByRepo: { [REPO_IDENTITY.canonicalKey]: decision },
                        },
                      })
                    : secondPeerOnline
                      ? Effect.succeedSome({
                          capacity: { activeImplementationThreadsByRepo: {}, freeCheckSlots: 0 },
                        })
                      : Effect.fail(
                          new OrchestratorMcpFailure({ code: "unreachable", message: "offline" }),
                        ),
              }),
            ),
          );
        const checkTarget = Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(withIsolatedMachineChecks);

        const atDefault = yield* checkTarget.pipe(Effect.provide(admissionWith(4, true)));
        const tuned = yield* checkTarget.pipe(Effect.provide(admissionWith(5, false)));

        assert.isFalse(atDefault.allowed);
        assert.isTrue(tuned.allowed);
        assert.equal(tuned.limit, 5);
        // Two local landing slots and three slots on the answering peer.
        assert.deepStrictEqual(
          stepInputs.map((input) => input.fleetFreeCheckSlots),
          [5],
        );
        assert.deepStrictEqual(stepInputs[0]?.peerDays, [yesterday]);
        assert.deepStrictEqual(stepInputs[0]?.peerDecisions, [decision]);
        assert.equal(stepInputs[0]?.workspaceRoot, `/workspace/${TARGET_PROJECT_ID}`);
      }),
  );
});

describe("RepoConcurrencyAdmission.withReservation", () => {
  const makeThreeActiveFixture = () => {
    const t1 = ThreadId.make("thread:res-1");
    const t2 = ThreadId.make("thread:res-2");
    const t3 = ThreadId.make("thread:res-3");
    const threads = new Map<ThreadId, OrchestrationV2AppThread>([
      [
        t1,
        {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread,
      ],
      [
        t2,
        {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread,
      ],
      [
        t3,
        {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread,
      ],
    ]);
    const activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace> = [
      { threadId: t1, projectId: TARGET_PROJECT_ID, worktreePath: null },
      { threadId: t2, projectId: TARGET_PROJECT_ID, worktreePath: null },
      { threadId: t3, projectId: TARGET_PROJECT_ID, worktreePath: null },
    ];
    return { threads, activeWorkspaces };
  };

  it.effect("leaves the last slot available while deciding whether to yield a reservation", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const input = { projectId: TARGET_PROJECT_ID, scheduledPurpose: "implementation" } as const;
      const result = yield* admission.withReservation(
        input,
        () => Effect.die("a yielding task must not launch"),
        () =>
          Effect.gen(function* () {
            const concurrent = yield* admission.check(input);
            assert.isTrue(concurrent.allowed);
            assert.strictEqual(concurrent.activeCount, 3);
            return true;
          }),
      );
      assert.isFalse(result.admitted);
      assert.isTrue(result.decision.allowed);
      assert.isTrue((yield* admission.withReservation(input, () => Effect.void)).admitted);
    }).pipe(
      Effect.provide(
        RepoConcurrencyAdmission.layerLive().pipe(
          Layer.provide(makeAdmissionDependencies(makeThreeActiveFixture())),
        ),
      ),
    ),
  );

  it.effect(
    "serializes concurrent reservations on the same repo at 3/4, keeps local capacity unpolluted for peers, and releases slots after completion, failure, or interruption",
    () =>
      Effect.gen(function* () {
        const { threads, activeWorkspaces } = makeThreeActiveFixture();
        const deps = makeAdmissionDependencies({ activeWorkspaces, threads });
        const fullLayer = Layer.merge(
          deps,
          RepoConcurrencyAdmission.layerLive().pipe(Layer.provide(deps)),
        );

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const hostResources = yield* HostResources.HostResources;
          const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
          const projections = yield* ProjectionStoreV2;
          const projects = yield* ProjectService.ProjectService;

          // 1. Two concurrent reservations at 3/4: first enters `use`, second sees 4/4 and is rejected.
          const firstEntered = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();

          const firstFiber = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID }, () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(firstEntered, undefined);
                yield* Deferred.await(releaseFirst);
                return "first-done";
              }),
            )
            .pipe(Effect.forkChild);

          yield* Deferred.await(firstEntered);

          // While first holds its local in-flight slot, readLocalCapacity still reports 3 (never 4),
          // so a remote peer probing this host will not self-block the parent's remote delegation.
          const localCapacity = yield* MachinePlacement.readLocalCapacity({
            hostResources: Option.some(hostResources),
            memoryAdmission,
            projections: Option.some(projections),
            projects,
          }).pipe(withIsolatedMachineChecks);
          assert.equal(
            RepoConcurrencyAdmission.maxRepoCountForKeys(
              localCapacity.activeImplementationThreadsByRepo,
              ["github.com/pingdotgg/t3code", "github.com/gigazoro/codeship"],
            ),
            3,
          );

          // Meanwhile, a concurrent local admission for the same repo sees 4/4 and is rejected.
          const secondOutcome = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID },
            () => Effect.succeed("should-not-run"),
          );
          assert.equal(secondOutcome.admitted, false);
          assert.equal(secondOutcome.decision.activeCount, 4);
          assert.equal(secondOutcome.decision.limit, 4);

          // Concurrent reservation on a DIFFERENT repo succeeds while first is still paused.
          const otherRepoOutcome = yield* admission.withReservation(
            { projectId: OTHER_PROJECT_ID },
            () => Effect.succeed("other-repo-ok"),
          );
          assert.equal(otherRepoOutcome.admitted, true);
          if (otherRepoOutcome.admitted) {
            assert.equal(otherRepoOutcome.value, "other-repo-ok");
          }

          yield* Deferred.succeed(releaseFirst, undefined);
          const firstOutcome = yield* Fiber.join(firstFiber);
          assert.equal(firstOutcome.admitted, true);
          if (firstOutcome.admitted) {
            assert.equal(firstOutcome.value, "first-done");
          }

          // After first releases, slot count returns to 3.
          const afterRelease = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(afterRelease.allowed, true);
          assert.equal(afterRelease.activeCount, 3);

          // 2. Failure inside `use` releases the reserved slot.
          const failedExit = yield* Effect.exit(
            admission.withReservation({ projectId: TARGET_PROJECT_ID }, () =>
              Effect.fail("boom" as const),
            ),
          );
          assert.isTrue(Exit.isFailure(failedExit));
          const afterFailure = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(afterFailure.allowed, true);
          assert.equal(afterFailure.activeCount, 3);

          // 3. Interruption inside `use` releases the reserved slot.
          const interruptEntered = yield* Deferred.make<void>();
          const neverFinishes = yield* Deferred.make<never>();
          const interruptedFiber = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID }, () =>
              Deferred.succeed(interruptEntered, undefined).pipe(
                Effect.andThen(Deferred.await(neverFinishes)),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(interruptEntered);
          yield* Fiber.interrupt(interruptedFiber);

          const afterInterrupt = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(afterInterrupt.allowed, true);
          assert.equal(afterInterrupt.activeCount, 3);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "serializes overlapping check phases on the same repo so two simultaneous calls at 3/4 admit at most one",
    () =>
      Effect.gen(function* () {
        const { threads, activeWorkspaces } = makeThreeActiveFixture();
        const firstProbeStarted = yield* Deferred.make<void>();
        const releaseFirstProbe = yield* Deferred.make<void>();
        let probeCalls = 0;

        const layer = makeAdmissionLayer({
          activeWorkspaces,
          threads,
          peerLinks: [makeLink(PEER_A_ID, { label: "Peer" })],
          onPeerCall: () =>
            Effect.gen(function* () {
              probeCalls += 1;
              if (probeCalls === 1) {
                yield* Deferred.succeed(firstProbeStarted, undefined);
                yield* Deferred.await(releaseFirstProbe);
              }
              return { capacity: { activeImplementationThreadsByRepo: {} } };
            }),
        });

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const releaseFirstUse = yield* Deferred.make<void>();
          const firstUseEntered = yield* Deferred.make<void>();

          const f1 = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID }, () =>
              Deferred.succeed(firstUseEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirstUse)),
                Effect.as("winner"),
              ),
            )
            .pipe(Effect.forkChild);

          // Wait until f1 is inside its peer probe (holding the machine lock).
          yield* Deferred.await(firstProbeStarted);

          // Start f2 for the same repo while f1 is still probing.
          const f2 = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID }, () => Effect.succeed("loser"))
            .pipe(Effect.forkChild);

          // Release f1's probe; f1 reserves slot 4/4 before f2 can run its check.
          yield* Deferred.succeed(releaseFirstProbe, undefined);
          yield* Deferred.await(firstUseEntered);

          // f2 now acquires the check lock, sees f1's in-flight reservation (4/4), and is rejected.
          const r2 = yield* Fiber.join(f2);
          assert.equal(r2.admitted, false);
          assert.equal(r2.decision.activeCount, 4);

          yield* Deferred.succeed(releaseFirstUse, undefined);
          const r1 = yield* Fiber.join(f1);
          assert.equal(r1.admitted, true);
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("RepoConcurrencyAdmission blocker reservations (AB#13471)", () => {
  const BLOCKER = ThreadId.make("thread:blocker-requester");
  const ORDINARY = ThreadId.make("thread:ordinary-requester");
  const implementationThread = {
    projectId: TARGET_PROJECT_ID,
    interactionMode: "default",
    archivedAt: null,
  } as unknown as OrchestrationV2AppThread;
  /** `active` running implementation threads in the target repository, at a cap of 4. */
  const makeFullRepository = (active: number) => {
    const ids = Array.from({ length: active }, (_, index) => ThreadId.make(`thread:busy-${index}`));
    const threads = new Map<ThreadId, OrchestrationV2AppThread>(
      ids.map((id) => [id, implementationThread]),
    );
    const activeWorkspaces: Array<ActiveTurnWorkspace> = ids.map((threadId) => ({
      threadId,
      projectId: TARGET_PROJECT_ID,
      worktreePath: null,
    }));
    return { threads, activeWorkspaces, freeOne: () => void activeWorkspaces.pop() };
  };
  const layerFor = (
    dependencies: Parameters<typeof makeAdmissionDependencies>[0],
    seats: string = TEST_MACHINE_SEATS,
  ) =>
    RepoConcurrencyAdmission.layerLive().pipe(
      Layer.provideMerge(RepoSlotReservations.layerMemory),
      Layer.provide(makeAdmissionDependencies(dependencies)),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_MACHINE_IMPLEMENTATION_SLOTS: seats } }),
        ),
      ),
    );
  const blockerLaunch = {
    projectId: TARGET_PROJECT_ID,
    requesterThreadId: BLOCKER,
    priority: "blocker",
    scopeKey: "AB#12524",
  } as const;
  const ordinaryLaunch = { projectId: TARGET_PROJECT_ID, requesterThreadId: ORDINARY } as const;

  it.effect("gives the next freed slot to a refused blocker launch before ordinary work", () => {
    const repository = makeFullRepository(4);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      const refused = yield* admission.withReservation(blockerLaunch, () => Effect.void);
      assert.isFalse(refused.admitted);
      const [held] = yield* reservations.list;
      assert.deepInclude(held, {
        requesterThreadId: BLOCKER,
        projectId: TARGET_PROJECT_ID,
        slots: 1,
        scopeKey: "AB#12524",
      });

      repository.freeOne();
      const ordinary = yield* admission.withReservation(ordinaryLaunch, () => Effect.void);
      const blocker = yield* admission.withReservation(blockerLaunch, () => Effect.void);

      assert.isFalse(ordinary.admitted);
      assert.strictEqual(ordinary.decision.reservedAhead, 1);
      assert.isTrue(blocker.admitted);
      assert.deepEqual(yield* reservations.list, []);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect("tells a refused blocker launch that it holds a place and will be woken", () => {
    const repository = makeFullRepository(4);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const refused = yield* admission.withReservation(blockerLaunch, () => Effect.void);

      const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(refused.decision);

      assert.match(failure.message, /holds the next free slot/);
      assert.match(failure.message, /wakes this chat/);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect("gives a full machine's next freed seat to a refused blocker launch", () => {
    const repository = makeFullRepository(2);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const refused = yield* admission.withReservation(blockerLaunch, () => Effect.void);
      assert.strictEqual(refused.decision.gateFailure, "machine_full");
      assert.isDefined(refused.decision.reservation);

      repository.freeOne();
      const elsewhere = yield* admission.withReservation(
        { projectId: OTHER_PROJECT_ID, requesterThreadId: ORDINARY },
        () => Effect.void,
      );
      const blocker = yield* admission.withReservation(blockerLaunch, () => Effect.void);

      assert.isFalse(elsewhere.admitted);
      assert.match(
        RepoConcurrencyAdmission.formatRepoConcurrencyFailure(elsewhere.decision).message,
        /uses 1 of 2 implementation seats, 1 more held for older blocker launches\./,
      );
      assert.isTrue(blocker.admitted);
    }).pipe(Effect.provide(layerFor(repository, "2")));
  });

  it.effect("leaves the last seat to other repositories until a slot is offered", () => {
    const repository = makeFullRepository(4);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      const elsewhere = { projectId: OTHER_PROJECT_ID, requesterThreadId: ORDINARY };
      yield* admission.withReservation(blockerLaunch, () => Effect.void);

      const beforeOffer = yield* admission.check(elsewhere);
      const [held] = yield* reservations.list;
      yield* reservations.offer(held!, 0, Effect.succeed(true));
      const afterOffer = yield* admission.check(elsewhere);

      assert.isTrue(beforeOffer.allowed);
      assert.strictEqual(afterOffer.gateFailure, "machine_full");
    }).pipe(Effect.provide(layerFor(repository, "5")));
  });

  it("offers no place when the refusal is not about slots or seats", () => {
    const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(
      {
        allowed: false,
        activeCount: 3,
        requestedCount: 1,
        limit: 3,
        repoKey: "github.com/gigazoro/codeship",
        breakdown: [],
        gateFailure: "main_red",
      },
      { canHoldPlace: true },
    );

    assert.notMatch(failure.message, /capPriority/);
  });

  it.effect("offers a place only to a start from a chat on this machine", () => {
    const repository = makeFullRepository(4);
    return Effect.gen(function* () {
      const admission = yield* Effect.serviceOption(
        RepoConcurrencyAdmission.RepoConcurrencyAdmission,
      );
      const refusalOf = (requester: { readonly requesterThreadId?: ThreadId }) =>
        RepoConcurrencyAdmission.withRepoConcurrencySlot({
          admission,
          projectId: TARGET_PROJECT_ID,
          ...requester,
          use: () => Effect.void,
        }).pipe(
          Effect.flip,
          Effect.map((failure) => failure.message),
        );

      assert.match(yield* refusalOf({ requesterThreadId: ORDINARY }), /capPriority: "blocker"/);
      assert.notMatch(yield* refusalOf({}), /capPriority/);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect(
    "admits ordinary work beside a waiting reservation while the cap has room for both",
    () => {
      const repository = makeFullRepository(4);
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        yield* admission.withReservation(blockerLaunch, () => Effect.void);
        repository.freeOne();
        repository.freeOne();

        const ordinary = yield* admission.withReservation(ordinaryLaunch, () => Effect.void);

        assert.isTrue(ordinary.admitted);
      }).pipe(Effect.provide(layerFor(repository)));
    },
  );

  it.effect("keeps an older blocker ahead of a newer one", () => {
    const repository = makeFullRepository(4);
    const newer = { ...blockerLaunch, requesterThreadId: ORDINARY } as const;
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      yield* admission.withReservation(blockerLaunch, () => Effect.void);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* admission.withReservation(newer, () => Effect.void);
      repository.freeOne();

      const newerRetry = yield* admission.withReservation(newer, () => Effect.void);
      const olderRetry = yield* admission.withReservation(blockerLaunch, () => Effect.void);

      assert.isFalse(newerRetry.admitted);
      assert.isTrue(olderRetry.admitted);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect("puts the reservation back in its place when the admitted start fails", () => {
    const repository = makeFullRepository(4);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* admission.withReservation(blockerLaunch, () => Effect.void);
      const waiting = yield* reservations.list;
      repository.freeOne();

      const exit = yield* Effect.exit(
        admission.withReservation(blockerLaunch, () => Effect.fail("dispatch failed")),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.deepEqual(yield* reservations.list, waiting);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect("uses up the requester's reservation when its blocker launch starts exempt", () => {
    const repository = makeFullRepository(4);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* admission.withReservation(blockerLaunch, () => Effect.void);

      yield* admission.withReservation({ ...blockerLaunch, exempt: true }, () => Effect.void);

      assert.deepEqual(yield* reservations.list, []);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect("keeps the waiting chat's place when it starts other work", () => {
    const repository = makeFullRepository(4);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* admission.withReservation(blockerLaunch, () => Effect.void);
      const waiting = yield* reservations.list;
      repository.freeOne();
      const unrelated = { projectId: TARGET_PROJECT_ID, requesterThreadId: BLOCKER };
      const lastSlot = yield* admission.withReservation(unrelated, () => Effect.void);
      repository.freeOne();

      const other = yield* admission.withReservation(unrelated, () => Effect.void);

      assert.isFalse(lastSlot.admitted);
      assert.isTrue(other.admitted);
      assert.deepEqual(yield* reservations.list, waiting);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect("puts an expired blocker behind a still waiting one before the next sweep", () => {
    const repository = makeFullRepository(4);
    const second = { ...blockerLaunch, requesterThreadId: ORDINARY };
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      yield* admission.withReservation(blockerLaunch, () => Effect.void);
      yield* TestClock.adjust(Duration.hours(1));
      yield* admission.withReservation(second, () => Effect.void);
      yield* TestClock.adjust(Duration.hours(23));
      yield* admission.withReservation(blockerLaunch, () => Effect.void);

      repository.freeOne();
      const retry = yield* admission.withReservation(second, () => Effect.void);

      assert.isTrue(retry.admitted);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect.each(["2", "5", "8"])(
    "leaves room for feasible work when a batch exceeds the whole capacity (%s seats)",
    (seats) => {
      const repository = makeFullRepository(1);
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const oversized = yield* admission.withReservation(
          { ...blockerLaunch, requestedCount: 5 },
          () => Effect.void,
        );
        const ordinary = yield* admission.withReservation(ordinaryLaunch, () => Effect.void);

        assert.isFalse(oversized.admitted);
        assert.strictEqual(oversized.decision.batchLimit, Math.min(Number(seats), 4));
        assert.isTrue(ordinary.admitted);
      }).pipe(Effect.provide(layerFor(repository, seats)));
    },
  );

  it.effect("reserves nothing for an ordinary launch refused at the cap", () => {
    const repository = makeFullRepository(4);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;

      const refused = yield* admission.withReservation(ordinaryLaunch, () => Effect.void);

      assert.isFalse(refused.admitted);
      assert.deepEqual(yield* reservations.list, []);
    }).pipe(Effect.provide(layerFor(repository)));
  });

  it.effect("leaves a linked machine's waiting blocker the slot that frees here", () => {
    const repository = makeFullRepository(3);
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;

      const ordinary = yield* admission.check(ordinaryLaunch);

      assert.isFalse(ordinary.allowed);
      assert.strictEqual(ordinary.reservedAhead, 1);
    }).pipe(
      Effect.provide(
        layerFor({
          ...repository,
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: {},
                slotReservations: [
                  {
                    threadId: ThreadId.make("thread:peer-blocker"),
                    repositoryKeys: ["github.com/gigazoro/codeship"],
                    slots: 1,
                    since: "2026-11-28T00:00:00.000Z",
                    expiresAt: "2099-01-01T00:00:00.000Z",
                  },
                ],
              },
            }),
        }),
      ),
    );
  });

  it.effect(
    "never persists an impossible reservation when seats are 0 or a live implementation requester takes the only seat/slot",
    () =>
      Effect.gen(function* () {
        // 1. T3CODE_MACHINE_IMPLEMENTATION_SLOTS=0 -> batchLimit: 0, no reservation persisted.
        const zeroRepo = makeFullRepository(0);
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;
          const refused = yield* admission.withReservation(blockerLaunch, () => Effect.void);
          assert.isFalse(refused.admitted);
          assert.strictEqual(refused.decision.batchLimit, 0);
          assert.match(
            RepoConcurrencyAdmission.formatRepoConcurrencyFailure(refused.decision).message,
            /no implementation seats configured/,
          );
          assert.deepEqual(yield* reservations.list, []);
        }).pipe(Effect.provide(layerFor(zeroRepo, "0")));

        // 2. T3CODE_MACHINE_IMPLEMENTATION_SLOTS=1 with a live implementation requester ->
        // requester + launch needs 2 seats > 1, so no reservation is persisted and ordinary refuses without blocker hint.
        const oneSeatRepo = makeFullRepository(0);
        oneSeatRepo.threads.set(BLOCKER, {
          ...implementationThread,
          id: BLOCKER,
          lineage: { rootThreadId: BLOCKER, parentThreadId: null, relationshipToParent: null },
        } as unknown as OrchestrationV2AppThread);
        oneSeatRepo.activeWorkspaces.push({
          threadId: BLOCKER,
          projectId: TARGET_PROJECT_ID,
          worktreePath: null,
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;
          const refusedBlocker = yield* admission.withReservation(blockerLaunch, () => Effect.void);
          assert.isFalse(refusedBlocker.admitted);
          assert.strictEqual(refusedBlocker.decision.batchLimit, 0);
          assert.match(
            RepoConcurrencyAdmission.formatRepoConcurrencyFailure(refusedBlocker.decision).message,
            /own turn uses the only available implementation seat/,
          );
          assert.deepEqual(yield* reservations.list, []);

          const refusedOrdinary = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, requesterThreadId: BLOCKER },
            () => Effect.void,
          );
          assert.isFalse(refusedOrdinary.admitted);
          assert.isTrue(refusedOrdinary.decision.cannotHoldPlace);
          assert.notMatch(
            RepoConcurrencyAdmission.formatRepoConcurrencyFailure(refusedOrdinary.decision, {
              canHoldPlace: true,
            }).message,
            /capPriority/,
          );
        }).pipe(Effect.provide(layerFor(oneSeatRepo, "1")));

        // 3. Live implementation requester in Repo A requesting a batch of 4 at cap 4 ->
        // requester itself takes 1 slot while running, so batchLimit is 3 and nothing is reserved.
        const fourCapRepo = makeFullRepository(0);
        fourCapRepo.threads.set(BLOCKER, {
          ...implementationThread,
          id: BLOCKER,
          lineage: { rootThreadId: BLOCKER, parentThreadId: null, relationshipToParent: null },
        } as unknown as OrchestrationV2AppThread);
        fourCapRepo.activeWorkspaces.push({
          threadId: BLOCKER,
          projectId: TARGET_PROJECT_ID,
          worktreePath: null,
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;
          const refused = yield* admission.withReservation(
            { ...blockerLaunch, requestedCount: 4 },
            () => Effect.void,
          );
          assert.isFalse(refused.admitted);
          assert.strictEqual(refused.decision.batchLimit, 3);
          assert.deepEqual(yield* reservations.list, []);
        }).pipe(Effect.provide(layerFor(fourCapRepo, "8")));
      }),
  );

  it.effect("suppresses the capPriority hint for a non-Git project hitting machine_full", () => {
    const repository = makeFullRepository(2);
    return Effect.gen(function* () {
      const admission = yield* Effect.serviceOption(
        RepoConcurrencyAdmission.RepoConcurrencyAdmission,
      );
      const failure = yield* RepoConcurrencyAdmission.withRepoConcurrencySlot({
        admission,
        projectId: NONGIT_PROJECT_ID,
        requesterThreadId: ORDINARY,
        use: () => Effect.void,
      }).pipe(Effect.flip);

      assert.notMatch(failure.message, /capPriority/);
    }).pipe(Effect.provide(layerFor(repository, "2")));
  });

  it.effect(
    "breaks same-millisecond ties deterministically against linked peer reservations",
    () => {
      const repository = makeFullRepository(4);
      const localAfterPeer = {
        ...blockerLaunch,
        requesterThreadId: ThreadId.make("thread:z-local"),
      } as const;
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        yield* admission.withReservation(localAfterPeer, () => Effect.void);
        repository.freeOne();

        const retry = yield* admission.check(localAfterPeer);

        assert.isFalse(retry.allowed);
        assert.strictEqual(retry.reservedAhead, 1);
      }).pipe(
        Effect.provide(
          layerFor({
            ...repository,
            peerLinks: [makeLink(PEER_A_ID)],
            onPeerCall: () =>
              Effect.succeed({
                capacity: {
                  activeImplementationThreadsByRepo: {},
                  slotReservations: [
                    {
                      threadId: ThreadId.make("thread:a-peer"),
                      repositoryKeys: ["github.com/gigazoro/codeship"],
                      slots: 1,
                      since: "1970-01-01T00:00:00.000Z",
                      expiresAt: "2099-01-01T00:00:00.000Z",
                    },
                  ],
                },
              }),
          }),
        ),
      );
    },
  );

  it.effect(
    "withRepoSlotOrUserRequest leaks no phantom reservation when a user-requested blocker fails inside use",
    () => {
      const repository = makeFullRepository(4);
      const caller = {
        id: BLOCKER,
        createdBy: "user" as const,
        lineage: {
          rootThreadId: BLOCKER,
          parentThreadId: null,
          relationshipToParent: null,
        },
      };
      const runId = RunId.make("run:human-turn");
      const userProjections = Layer.mock(ProjectionStoreV2)({
        getRunUserMessages: () =>
          Effect.succeed([
            {
              id: "message:human",
              role: "user",
              createdBy: "user",
              creationSource: "web",
            } as OrchestrationV2ConversationMessage,
          ]),
        runHasAgentAnswer: () => Effect.succeed(false),
        getThreadOrigin: () =>
          Effect.succeed({ startedByScheduledTask: false, launchedByThreadId: null }),
        getThreadShell: () => Effect.succeed(null),
      });
      return Effect.gen(function* () {
        const admission = yield* Effect.serviceOption(
          RepoConcurrencyAdmission.RepoConcurrencyAdmission,
        );
        const projections = yield* Effect.serviceOption(ProjectionStoreV2);
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;

        // No pre-existing reservation: user-requested blocker fails inside use -> list stays empty!
        const failed = yield* Effect.exit(
          withRepoSlotOrUserRequest({
            admission,
            projections,
            projectId: TARGET_PROJECT_ID,
            priority: "blocker",
            scopeKey: "AB#12524",
            caller,
            runId,
            use: () => Effect.fail("invalid-model" as const),
          }),
        );
        assert.isTrue(Exit.isFailure(failed));
        assert.deepEqual(yield* reservations.list, []);

        // Pre-existing scoped reservation IS preserved on user-requested failure and consumed on
        // success (while leaving a different launch's reservation intact and freeing ordinary work).
        const existing = yield* reservations.register(
          {
            requesterThreadId: BLOCKER,
            projectId: TARGET_PROJECT_ID,
            repositoryKeys: ["github.com/gigazoro/codeship"],
            slots: 1,
            seats: 1,
            scopeKey: "AB#1",
            createsWorktree: false,
            waitsForSeat: false,
          },
          0,
        );
        const other = yield* reservations.register(
          {
            requesterThreadId: BLOCKER,
            projectId: TARGET_PROJECT_ID,
            repositoryKeys: ["github.com/gigazoro/codeship"],
            slots: 1,
            seats: 1,
            scopeKey: "AB#2",
            createsWorktree: false,
            waitsForSeat: false,
          },
          1_000,
        );
        const failedWithExisting = yield* Effect.exit(
          withRepoSlotOrUserRequest({
            admission,
            projections,
            projectId: TARGET_PROJECT_ID,
            priority: "blocker",
            scopeKey: "AB#1",
            caller,
            runId,
            use: () => Effect.fail("invalid-model" as const),
          }),
        );
        assert.isTrue(Exit.isFailure(failedWithExisting));
        assert.deepEqual(yield* reservations.list, [existing, other]);

        const bypasses: Array<string | undefined> = [];
        yield* withRepoSlotOrUserRequest({
          admission,
          projections,
          projectId: TARGET_PROJECT_ID,
          priority: "blocker",
          scopeKey: "AB#1",
          caller,
          runId,
          use: (bypass) => Effect.sync(() => void bypasses.push(bypass)),
        });
        assert.deepEqual(bypasses, ["user_requested"]);
        assert.deepEqual(yield* reservations.list, [other]);

        // Removing the remaining scoped place via user_requested lets ordinary work take the next freed slot.
        yield* withRepoSlotOrUserRequest({
          admission,
          projections,
          projectId: TARGET_PROJECT_ID,
          priority: "blocker",
          scopeKey: "AB#2",
          caller,
          runId,
          use: () => Effect.void,
        });
        assert.deepEqual(yield* reservations.list, []);
        repository.freeOne();
        const admissionService = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const ordinary = yield* admissionService.withReservation(ordinaryLaunch, () => Effect.void);
        assert.isTrue(ordinary.admitted);
      }).pipe(Effect.provide(Layer.merge(layerFor(repository), userProjections)));
    },
  );

  it.effect(
    "counts an idle requester's own wake seat only once when the same chat holds reservations in two projects",
    () => {
      const repository = makeFullRepository(0);
      repository.threads.set(BLOCKER, {
        ...implementationThread,
        id: BLOCKER,
        lineage: { rootThreadId: BLOCKER, parentThreadId: null, relationshipToParent: null },
      } as unknown as OrchestrationV2AppThread);
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;

        // One idle implementation chat holds two seat-waiting reservations (1 seat each):
        // together they need 1 + 1 + 1 (single wake) = 3 seats, leaving seat 4 of 4 free.
        yield* reservations.register(
          {
            requesterThreadId: BLOCKER,
            projectId: TARGET_PROJECT_ID,
            repositoryKeys: ["github.com/gigazoro/codeship"],
            slots: 1,
            seats: 1,
            scopeKey: "AB#13471-a",
            createsWorktree: true,
            waitsForSeat: true,
          },
          1_000,
        );
        yield* reservations.register(
          {
            requesterThreadId: BLOCKER,
            projectId: OTHER_PROJECT_ID,
            repositoryKeys: ["github.com/gigazoro/other-repo"],
            slots: 1,
            seats: 1,
            scopeKey: "AB#13471-b",
            createsWorktree: true,
            waitsForSeat: true,
          },
          2_000,
        );

        const fitsFourthSeat = yield* admission.check({
          projectId: NONGIT_PROJECT_ID,
          requesterThreadId: ORDINARY,
        });
        assert.isTrue(fitsFourthSeat.allowed);

        // At 2 requested seats: 0 + 3 held + 2 > 4 -> refused with reservedAhead: 3 (not 4).
        const refusedTwo = yield* admission.check({
          projectId: NONGIT_PROJECT_ID,
          requesterThreadId: ORDINARY,
          requestedCount: 2,
        });
        assert.isFalse(refusedTwo.allowed);
        assert.strictEqual(refusedTwo.reservedAhead, 3);
      }).pipe(Effect.provide(layerFor(repository, "4")));
    },
  );

  it.effect(
    "counts an idle requester's own wake slot only once when the same chat holds two places in one repository",
    () => {
      const repository = makeFullRepository(0);
      repository.threads.set(BLOCKER, {
        ...implementationThread,
        id: BLOCKER,
        lineage: { rootThreadId: BLOCKER, parentThreadId: null, relationshipToParent: null },
      } as unknown as OrchestrationV2AppThread);
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;

        // One idle implementation chat holds two 1-slot places in the same repository:
        // together they reserve 1 + 1 + 1 (single wake) = 3 slots of cap 4, leaving slot 4 free.
        yield* reservations.register(
          {
            requesterThreadId: BLOCKER,
            projectId: TARGET_PROJECT_ID,
            repositoryKeys: ["github.com/gigazoro/codeship"],
            slots: 1,
            seats: 1,
            scopeKey: "AB#13471-a",
            createsWorktree: true,
            waitsForSeat: false,
          },
          1_000,
        );
        yield* reservations.register(
          {
            requesterThreadId: BLOCKER,
            projectId: ProjectId.make("project:codeship-second"),
            repositoryKeys: ["github.com/gigazoro/codeship"],
            slots: 1,
            seats: 1,
            scopeKey: "AB#13471-b",
            createsWorktree: true,
            waitsForSeat: false,
          },
          2_000,
        );

        const fitsFourthSlot = yield* admission.check({
          projectId: TARGET_PROJECT_ID,
          requesterThreadId: ORDINARY,
        });
        assert.isTrue(fitsFourthSlot.allowed);

        // At 2 requested slots: 0 + 3 held + 2 > 4 -> refused with reservedAhead: 3 (not 4).
        const refusedTwo = yield* admission.check({
          projectId: TARGET_PROJECT_ID,
          requesterThreadId: ORDINARY,
          requestedCount: 2,
        });
        assert.isFalse(refusedTwo.allowed);
        assert.strictEqual(refusedTwo.reservedAhead, 3);
      }).pipe(Effect.provide(layerFor(repository, "8")));
    },
  );

  it.effect(
    "tells a running implementation requester its usable effective batchLimit for over-cap batches and admits the retried batch",
    () => {
      const repository = makeFullRepository(0);
      repository.threads.set(BLOCKER, {
        ...implementationThread,
        id: BLOCKER,
        lineage: { rootThreadId: BLOCKER, parentThreadId: null, relationshipToParent: null },
      } as unknown as OrchestrationV2AppThread);
      repository.activeWorkspaces.push({
        threadId: BLOCKER,
        projectId: TARGET_PROJECT_ID,
        worktreePath: null,
      });
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;

        // Running implementation requester asks for 5 (> raw cap 4): own turn uses 1 of 4 slots,
        // so effective batchLimit is 3 (not 4) for both blocker and ordinary launches.
        const refusedBlocker = yield* admission.withReservation(
          { ...blockerLaunch, requestedCount: 5 },
          () => Effect.void,
        );
        assert.isFalse(refusedBlocker.admitted);
        assert.strictEqual(refusedBlocker.decision.batchLimit, 3);
        assert.deepEqual(yield* reservations.list, []);

        const refusedOrdinary = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, requesterThreadId: BLOCKER, requestedCount: 5 },
          () => Effect.void,
        );
        assert.isFalse(refusedOrdinary.admitted);
        assert.strictEqual(refusedOrdinary.decision.batchLimit, 3);

        // Retrying with the reported batchLimit (3) fits alongside the running requester (1 + 3 = 4).
        const retried = yield* admission.withReservation(
          { ...blockerLaunch, requestedCount: 3 },
          () => Effect.void,
        );
        assert.isTrue(retried.admitted);
      }).pipe(Effect.provide(layerFor(repository, "8")));
    },
  );

  it.effect(
    "keeps the first refused blocker batch's place when the same chat has a second blocker batch refused in the same project",
    () => {
      const repository = makeFullRepository(4);
      const first = { ...blockerLaunch, scopeKey: "AB#1", requestedCount: 2 };
      const second = { ...blockerLaunch, scopeKey: "AB#2", requestedCount: 1 };
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;
        const a = yield* admission.withReservation(first, () => Effect.void);
        const b = yield* admission.withReservation(second, () => Effect.void);
        assert.isDefined(a.decision.reservation);
        assert.isDefined(b.decision.reservation);
        assert.match(
          RepoConcurrencyAdmission.formatRepoConcurrencyFailure(a.decision).message,
          /capPriority: "blocker" and scopeKey: "AB#1"/,
        );
        const held = (yield* reservations.list).map((entry) => ({
          scopeKey: entry.scopeKey,
          slots: entry.slots,
        }));
        repository.freeOne();
        repository.freeOne();
        const ordinary = yield* admission.withReservation(ordinaryLaunch, () => Effect.void);
        assert.deepEqual(
          { held, ordinary: ordinary.admitted },
          {
            held: [
              { scopeKey: "AB#1", slots: 2 },
              { scopeKey: "AB#2", slots: 1 },
            ],
            ordinary: false,
          },
        );
      }).pipe(Effect.provide(layerFor(repository)));
    },
  );

  it.effect(
    "counts a chat's older waiting blocker ahead of a second blocker in the same project, and keeps the first place when the second starts",
    () => {
      const repository = makeFullRepository(3);
      const batch = { ...blockerLaunch, scopeKey: "AB#1", requestedCount: 2 };
      const other = { ...blockerLaunch, scopeKey: "AB#2" };
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;

        // With 3 of 4 slots occupied, AB#1 (needs 2) waits and counts ahead of newer AB#2 (needs 1).
        const refusedBatch = yield* admission.withReservation(batch, () => Effect.void);
        assert.isFalse(refusedBatch.admitted);
        const refusedOther = yield* admission.withReservation(other, () => Effect.void);
        assert.isFalse(refusedOther.admitted);
        assert.deepEqual(
          (yield* reservations.list).map((entry) => entry.scopeKey),
          ["AB#1", "AB#2"],
        );

        // Once 3 slots are free (active = 1), AB#2 fits beside AB#1 (1 + 2 + 1 = 4) and taking AB#2 leaves AB#1 held.
        repository.freeOne();
        repository.freeOne();
        const startedOther = yield* admission.withReservation(other, () => Effect.void);
        assert.isTrue(startedOther.admitted);
        assert.deepEqual(
          (yield* reservations.list).map((entry) => entry.scopeKey),
          ["AB#1"],
        );
      }).pipe(Effect.provide(layerFor(repository)));
    },
  );

  it.effect.each([false, true] as const)(
    "restores a taken reservation when an admitted start (exempt=%s) is interrupted while taking it",
    (exempt) => {
      const repository = makeFullRepository(4);
      return Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        const slowTake = Layer.effect(
          RepoSlotReservations.RepoSlotReservations,
          Effect.map(RepoSlotReservations.RepoSlotReservations, (inner) => ({
            ...inner,
            take: (thread: ThreadId, project: ProjectId, scopeKey: string | undefined) =>
              inner.take(thread, project, scopeKey).pipe(
                Effect.tap(() => Deferred.succeed(entered, undefined)),
                Effect.tap(() => Deferred.await(go)),
              ),
          })),
        ).pipe(Layer.provide(RepoSlotReservations.layerMemory));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;
          yield* admission.withReservation(blockerLaunch, () => Effect.void);
          const waiting = yield* reservations.list;
          if (!exempt) repository.freeOne();
          let used = false;
          const start = yield* admission
            .withReservation(exempt ? { ...blockerLaunch, exempt: true } : blockerLaunch, () =>
              Effect.sync(() => void (used = true)),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          const stop = yield* Fiber.interrupt(start).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(go, undefined);
          yield* Fiber.join(stop);
          assert.deepEqual(
            { used, held: yield* reservations.list },
            { used: false, held: waiting },
          );
        }).pipe(
          Effect.provide(
            RepoConcurrencyAdmission.layerLive().pipe(
              Layer.provideMerge(slowTake),
              Layer.provide(makeAdmissionDependencies(repository)),
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: { T3CODE_MACHINE_IMPLEMENTATION_SLOTS: TEST_MACHINE_SEATS },
                  }),
                ),
              ),
            ),
          ),
        );
      });
    },
  );

  describe("in enforce mode", () => {
    const TARGET_REPO = "github.com/gigazoro/codeship";
    const elsewhere = { projectId: OTHER_PROJECT_ID, requesterThreadId: ORDINARY } as const;
    /** `checks` answers the state of main's checks by repository; the server rereads it each minute. */
    const enforcedLayer = (
      dependencies: Parameters<typeof makeAdmissionDependencies>[0],
      seats: string,
      checks: Readonly<Record<string, string>> = {},
    ) =>
      layerFor({ ...dependencies, useDefaultAdmissionMode: true }, seats).pipe(
        Layer.provide(recordingMainChecks(checks, [])),
      );
    const start = (launch: RepoConcurrencyAdmission.RepoConcurrencyCheckInput) =>
      Effect.flatMap(RepoConcurrencyAdmission.RepoConcurrencyAdmission, (admission) =>
        admission.withReservation(launch, () => Effect.void),
      );
    const places = Effect.flatMap(
      RepoSlotReservations.RepoSlotReservations,
      (reservations) => reservations.list,
    );
    const mainTurns = (checks: Record<string, string>, state: "SUCCESS" | "FAILURE") =>
      Effect.suspend(() => {
        checks[TARGET_REPO] = state;
        return TestClock.adjust("1 minute");
      });
    /** A place for one launch in the target repository, last judged while a seat was free. */
    const registerPlace = (place: Partial<RepoSlotReservations.SlotReservationRequest> = {}) =>
      Effect.flatMap(RepoSlotReservations.RepoSlotReservations, (reservations) =>
        reservations.register(
          {
            requesterThreadId: BLOCKER,
            projectId: TARGET_PROJECT_ID,
            repositoryKeys: [TARGET_REPO, "github.com/pingdotgg/t3code"],
            slots: 1,
            seats: 1,
            scopeKey: "AB#12524",
            createsWorktree: true,
            waitsForSeat: false,
            ...place,
          },
          0,
        ),
      );

    it.effect("gives the next freed seat to the oldest waiting blocker launch", () => {
      const repository = makeFullRepository(2);
      const newer = { ...blockerLaunch, requesterThreadId: ORDINARY };
      return Effect.gen(function* () {
        const refused = yield* start(blockerLaunch);
        assert.strictEqual(refused.decision.gateFailure, "machine_full");
        assert.isTrue(refused.decision.reservation?.seatOnly);
        assert.match(
          RepoConcurrencyAdmission.formatRepoConcurrencyFailure(refused.decision).message,
          /holds the next free seat on this machine since .* A seat frees when a running turn ends/,
        );

        yield* TestClock.adjust("1 minute");
        repository.freeOne();
        for (const launch of [ordinaryLaunch, elsewhere, newer]) {
          const other = yield* start(launch);
          assert.isFalse(other.admitted);
          assert.strictEqual(other.decision.reservedAhead, 1);
        }

        assert.isTrue((yield* start(blockerLaunch)).admitted);
        assert.deepEqual(
          (yield* places).map((place) => place.requesterThreadId),
          [ORDINARY],
        );
      }).pipe(Effect.provide(enforcedLayer(repository, "2")));
    });

    it.effect("keeps the seat for a waiting blocker launch once red main turns green", () => {
      const repository = makeFullRepository(2);
      const checks: Record<string, string> = { [TARGET_REPO]: "SUCCESS" };
      return Effect.gen(function* () {
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;
        yield* start(blockerLaunch);
        yield* mainTurns(checks, "FAILURE");
        // What a sweep records while main is red: the launch no longer waits for a seat.
        const [place] = yield* places;
        yield* reservations.markWaitsForSeat(place!, false);

        // No sweep has run since main turned green.
        yield* mainTurns(checks, "SUCCESS");
        repository.freeOne();

        assert.isFalse((yield* start(ordinaryLaunch)).admitted);
        assert.isFalse((yield* start(elsewhere)).admitted);
        assert.isTrue((yield* start(blockerLaunch)).admitted);
      }).pipe(Effect.provide(enforcedLayer(repository, "2", checks)));
    });

    it.effect("lets other repositories use the seat while main of the launch is red", () => {
      const repository = makeFullRepository(2);
      const checks: Record<string, string> = { [TARGET_REPO]: "SUCCESS" };
      return Effect.gen(function* () {
        yield* start(blockerLaunch);
        yield* mainTurns(checks, "FAILURE");
        repository.freeOne();

        assert.strictEqual((yield* start(ordinaryLaunch)).decision.gateFailure, "main_red");
        assert.isTrue((yield* start(elsewhere)).admitted);
        assert.strictEqual((yield* places).length, 1);
      }).pipe(Effect.provide(enforcedLayer(repository, "2", checks)));
    });

    it.effect("holds a seat for a child joining its unit even while main is red", () => {
      const repository = makeFullRepository(1);
      return Effect.gen(function* () {
        yield* registerPlace({ slots: 0, delegatingThreadId: BLOCKER });

        const other = yield* start(elsewhere);

        assert.strictEqual(other.decision.gateFailure, "machine_full");
        assert.strictEqual(other.decision.reservedAhead, 1);
      }).pipe(Effect.provide(enforcedLayer(repository, "2", { [TARGET_REPO]: "FAILURE" })));
    });

    it.effect("judges a start and the places ahead of it by one reading of main", () =>
      Effect.gen(function* () {
        const checks: Record<string, string> = { [TARGET_REPO]: "FAILURE" };
        const asked = yield* Queue.unbounded<void>();
        const repository = {
          ...makeFullRepository(1),
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () =>
            Queue.offer(asked, undefined).pipe(
              Effect.andThen(Effect.sleep("1200 millis")),
              Effect.as({ capacity: {} }),
            ),
        };
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const checkAcrossPeerRead = Effect.gen(function* () {
            const checking = yield* Effect.forkChild(admission.check(ordinaryLaunch));
            yield* Queue.take(asked);
            yield* TestClock.adjust("1200 millis");
            return yield* Fiber.join(checking);
          });
          yield* registerPlace();
          assert.strictEqual((yield* checkAcrossPeerRead).gateFailure, "main_red");

          // The reading of red main expires while the next check asks the linked machine.
          checks[TARGET_REPO] = "SUCCESS";
          yield* TestClock.adjust("58 seconds");
          const across = yield* checkAcrossPeerRead;
          // The full machine refuses this one before the linked machine is asked.
          const after = yield* admission.check(ordinaryLaunch);

          assert.strictEqual(across.gateFailure, "main_red");
          assert.strictEqual(after.gateFailure, "machine_full");
          assert.strictEqual(after.reservedAhead, 1);
        }).pipe(Effect.provide(enforcedLayer(repository, "2", checks)));
      }),
    );

    it.effect.each([
      { cause: "main", code: "repo_capacity_full", advice: /Repairing main lets it start sooner/ },
      { cause: "disk", code: "disk_full", advice: /Free up space/ },
    ] as const)(
      "keeps an offered place and tells the chat when $cause refuses its retry",
      ({ cause, code, advice }) => {
        const repository = makeFullRepository(2);
        const checks: Record<string, string> = { [TARGET_REPO]: "SUCCESS" };
        let troubled = false;
        const turn = (trouble: boolean) => {
          troubled = trouble;
          return mainTurns(checks, trouble && cause === "main" ? "FAILURE" : "SUCCESS");
        };
        const statfs = async () => ({
          blocks: 2 * GIB,
          bsize: 1,
          bavail: troubled && cause === "disk" ? GIB / 2 : GIB,
        });
        return Effect.gen(function* () {
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;
          const first = yield* start(blockerLaunch);
          repository.freeOne();
          const [offered] = yield* places;
          yield* reservations.offer(offered!, 0, Effect.succeed(true));

          yield* turn(true);
          const retry = yield* start(blockerLaunch);
          const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(retry.decision);

          assert.strictEqual(failure.code, code);
          assert.match(failure.message, advice);
          assert.match(
            failure.message,
            /keeps its place in line since .*wakes this chat when the launch can start; retry the same call then, with capPriority: "blocker" and scopeKey: "AB#12524"/,
          );
          assert.strictEqual(retry.decision.reservation?.since, first.decision.reservation?.since);
          assert.isUndefined((yield* places)[0]?.offeredAtMs);

          // Longer than an offer is held: the place waits for the next one.
          yield* TestClock.adjust("40 minutes");
          yield* turn(false);
          assert.isFalse((yield* start(elsewhere)).admitted);
          assert.isTrue((yield* start(blockerLaunch)).admitted);
        }).pipe(Effect.provide(enforcedLayer({ ...repository, statfs }, "2", checks)));
      },
    );

    it.effect("takes no place for a launch that red main refuses first", () =>
      Effect.gen(function* () {
        const refused = yield* start(blockerLaunch);

        assert.strictEqual(refused.decision.gateFailure, "main_red");
        assert.isUndefined(refused.decision.reservation);
        assert.deepEqual(yield* places, []);
      }).pipe(
        Effect.provide(enforcedLayer(makeFullRepository(1), "2", { [TARGET_REPO]: "FAILURE" })),
      ),
    );

    it.effect("tells an admitted start how many seats it leaves to waiting blockers", () => {
      const records: Array<Record<string, unknown>> = [];
      return Effect.gen(function* () {
        yield* registerPlace();

        const admitted = yield* start(ordinaryLaunch);

        assert.isTrue(admitted.admitted);
        assert.strictEqual(admitted.decision.reservedAhead, 1);
        assert.deepInclude(records.at(-1), { mode: "enforce", reservedAhead: 1 });
      }).pipe(
        Effect.provide(
          enforcedLayer(makeFullRepository(1), "3").pipe(Layer.provide(recordingJournal(records))),
        ),
      );
    });

    it.effect("limits a blocker batch by the machine's seats, not by the repository cap", () =>
      Effect.gen(function* () {
        const batch = (requestedCount: number) => start({ ...blockerLaunch, requestedCount });

        const oversized = yield* batch(9);
        assert.strictEqual(oversized.decision.batchLimit, 8);
        assert.deepEqual(yield* places, []);

        assert.isTrue((yield* batch(8)).admitted);
      }).pipe(Effect.provide(enforcedLayer(makeFullRepository(0), "8"))),
    );
  });
});

/** Every thread works in its project's repository, as without checkout identities. */
const TARGET_ROOT = "/workspace/target";
const projectSlotRepositories = MachinePlacement.makeSlotRepositoryResolver(
  {
    projects: {
      getWithRepositoryIdentity: (projectId) =>
        Effect.succeedSome(
          makeProject(
            projectId,
            projectId === OTHER_PROJECT_ID ? OTHER_REPO_IDENTITY : REPO_IDENTITY,
          ),
        ),
    },
  },
  [],
);

describe("RepoConcurrencyAdmission landing units", () => {
  const LAND = "node .github/scripts/landing-turn.cjs land";

  const makeUnitFixture = () => {
    const threads = new Map<ThreadId, OrchestrationV2AppThread>();
    const activeWorkspaces: Array<ActiveTurnWorkspace> = [];
    const addThread = (
      name: string,
      parent?: { readonly id: ThreadId; readonly relationship: "subagent" | "fork" },
    ): ThreadId => {
      const id = ThreadId.make(`thread:${name}`);
      threads.set(id, {
        id,
        projectId: TARGET_PROJECT_ID,
        interactionMode: "default",
        archivedAt: null,
        lineage: {
          rootThreadId: id,
          parentThreadId: parent?.id ?? null,
          relationshipToParent: parent?.relationship ?? null,
        },
      } as unknown as OrchestrationV2AppThread);
      return id;
    };
    const startTurn = (threadId: ThreadId) =>
      activeWorkspaces.push({ threadId, projectId: TARGET_PROJECT_ID, worktreePath: null });
    const getThread = (threadId: ThreadId) => Effect.succeed(threads.get(threadId) ?? null);
    return { threads, activeWorkspaces, addThread, startTurn, getThread };
  };

  it.effect(
    "admits 4 landing units of 12 chats, refuses a 5th unit, lets children join their unit's slot, and refuses a child's land",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const deps = makeAdmissionDependencies({ ...fixture, useDefaultAdmissionMode: true });
        const fullLayer = Layer.merge(
          deps,
          RepoConcurrencyAdmission.layerLive().pipe(
            Layer.provide(deps),
            Layer.provide(gateSettings("shadow", 16)),
          ),
        );

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const launch = (name: string, delegatingThreadId?: ThreadId) =>
            Effect.gen(function* () {
              const outcome = yield* admission.withReservation(
                {
                  projectId: TARGET_PROJECT_ID,
                  ...(delegatingThreadId === undefined ? {} : { delegatingThreadId }),
                },
                (decision) =>
                  Effect.sync(() => {
                    const id = fixture.addThread(
                      name,
                      delegatingThreadId === undefined
                        ? undefined
                        : { id: delegatingThreadId, relationship: "subagent" },
                    );
                    fixture.startTurn(id);
                    return {
                      id,
                      sharesSlotOf: decision.sharesSlotOf,
                      joinsUnitOf: decision.joinsUnitOf,
                    };
                  }),
              );
              return outcome;
            });
          const admitted = (
            outcome: RepoConcurrencyAdmission.RepoConcurrencyReservationResult<{
              readonly id: ThreadId;
              readonly sharesSlotOf: ThreadId | undefined;
              readonly joinsUnitOf: ThreadId | undefined;
            }>,
          ) => {
            assert.isTrue(outcome.admitted);
            if (!outcome.admitted) throw new Error("unreachable");
            return outcome.value;
          };

          const heads = [];
          for (const name of ["a", "b", "c", "d"]) {
            heads.push(admitted(yield* launch(name)).id);
          }
          const [a, b, c, d] = heads as [ThreadId, ThreadId, ThreadId, ThreadId];
          const children: Array<ThreadId> = [];
          for (const [head, count] of [
            [a, 3],
            [b, 3],
            [c, 1],
            [d, 1],
          ] as const) {
            for (let index = 0; index < count; index++) {
              const child = admitted(yield* launch(`${head}-child-${index}`, head));
              // A running landing chat lends no seat: each child takes its own.
              assert.deepEqual([child.sharesSlotOf, child.joinsUnitOf], [undefined, head]);
              children.push(child.id);
            }
          }
          assert.equal(fixture.activeWorkspaces.length, 12);

          const occupancy = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(occupancy.activeCount, 4);

          const fifthUnit = yield* launch("e");
          assert.isFalse(fifthUnit.admitted);
          assert.equal(fifthUnit.decision.activeCount, 4);

          // More children take machine seats but no new repository slots.
          assert.equal(admitted(yield* launch("a-child-3", a)).joinsUnitOf, a);
          // A grandchild joins its landing chat's unit.
          assert.equal(admitted(yield* launch("b-grandchild", children[3])).joinsUnitOf, b);
          assert.equal((yield* admission.check({ projectId: TARGET_PROJECT_ID })).activeCount, 4);

          const childOfAChild = children[0] as ThreadId;
          assert.isString(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              LAND,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          assert.isString(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              `node .github/scripts/landing-turn.cjs push ${"f".repeat(40)}`,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          assert.isString(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              `node ".github/scripts/landing-turn.cjs" "land-rebased" --base ${"a".repeat(40)} --head ${"b".repeat(40)}`,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          assert.isString(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              `${LAND}&&echo landed`,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          for (const split of [
            "node .github/scripts/landing-turn.cjs 'la''nd'",
            "node .github/scripts/landing-turn.cjs \\land",
            "node .github/scripts/landing-turn.cjs \\\n  land",
          ]) {
            assert.isString(
              yield* MachinePlacement.landingTurnRefusal(
                fixture.threads.get(childOfAChild)!,
                split,
                TARGET_ROOT,
                fixture.getThread,
                projectSlotRepositories,
              ),
            );
          }
          assert.isUndefined(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(a)!,
              LAND,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          assert.isUndefined(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              "git commit -m done",
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          const fork = fixture.addThread("a-fork", { id: a, relationship: "fork" });
          assert.isUndefined(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(fork)!,
              LAND,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "wakes a landing chat or its child within the unit's slot, and an unrelated idle chat only with room",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        const running = fixture.addThread("head-child-running", {
          id: head,
          relationship: "subagent",
        });
        const idleChild = fixture.addThread("head-child-idle", {
          id: head,
          relationship: "subagent",
        });
        const other = fixture.addThread("other");
        const idleOther = fixture.addThread("idle-other");
        fixture.startTurn(running);
        fixture.startTurn(other);
        const layer = RepoConcurrencyAdmission.layerLive({ limit: 2 }).pipe(
          Layer.provide(
            makeAdmissionDependencies({
              ...fixture,
              // `idleOther` waits on nothing, so it holds no slot until it is woken.
              worktrees: [head, idleChild].map((threadId) => ({
                threadId,
                projectId: TARGET_PROJECT_ID,
                revision: "initial",
                wakeReason: "active delegate",
              })),
            }),
          ),
        );

        const [wakeHead, wakeChild, wakeOther] = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const wake = (wakeThreadId: ThreadId) =>
            admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId });
          return [yield* wake(head), yield* wake(idleChild), yield* wake(idleOther)] as const;
        }).pipe(Effect.provide(layer));

        assert.deepEqual(
          [wakeHead.allowed, wakeChild.allowed, wakeOther.allowed],
          [true, true, false],
        );
      }),
  );

  // Idle chats that each keep unlanded work, so each holds a slot.
  const idleHolders = (
    fixture: ReturnType<typeof makeUnitFixture>,
    names: ReadonlyArray<string>,
    wakeReason: "watched pull request" | "usage limit" | null = null,
  ) =>
    names.map((name) => {
      const threadId = fixture.addThread(name);
      const thread = fixture.threads.get(threadId)!;
      fixture.threads.set(threadId, { ...thread, worktreePath: `/worktrees/${name}` });
      return { threadId, projectId: TARGET_PROJECT_ID, revision: "initial", wakeReason };
    });
  const layerUnlandedWork = (landed: ReadonlySet<ThreadId> = new Set()) =>
    Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
      read: ({ threadId }) => Effect.succeed(landed.has(threadId) ? null : "unmerged commits"),
    });

  it.effect.each(["shadow", "enforce"] as const)(
    "every set of idle slot holders drains within the limit (%s)",
    (mode) =>
      Effect.gen(function* () {
        const limit = 2;
        for (const held of [1, 2, 3, 7]) {
          const fixture = makeUnitFixture();
          const landed = new Set<ThreadId>();
          const waiting = idleHolders(
            fixture,
            Array.from({ length: held }, (_, index) => `waiting-${index}`),
          );
          const worktrees = [
            ...waiting,
            ...idleHolders(fixture, ["no-message-1", "no-message-2", "no-message-3"]),
            ...idleHolders(fixture, ["pr-1", "pr-2"], "watched pull request"),
            ...idleHolders(fixture, ["limited-1", "limited-2"], "usage limit"),
          ];
          // A turn its provider holds until a usage reset works on nothing.
          fixture.startTurn(worktrees.at(-1)!.threadId);
          const blocked = fixture.activeWorkspaces.length;
          const layer = makeAdmissionLayer({
            ...fixture,
            worktrees,
            options: { limit },
          }).pipe(
            Layer.provide(gateSettings(mode, limit)),
            Layer.provide(layerUnlandedWork(landed)),
          );

          yield* Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            const started: Array<ThreadId> = [];
            let queue = waiting.map(({ threadId }) => threadId);
            while (queue.length > 0) {
              const before = queue.length;
              for (const wakeThreadId of queue) {
                const result = yield* admission.withReservation(
                  { projectId: TARGET_PROJECT_ID, wakeThreadId },
                  () => Effect.sync(() => void fixture.startTurn(wakeThreadId)),
                );
                if (!result.admitted) break;
                started.push(wakeThreadId);
              }
              queue = queue.filter((threadId) => !started.includes(threadId));
              assert.isBelow(queue.length, before);
              assert.isAtMost(fixture.activeWorkspaces.length - blocked, limit);
              // Idle units hold the legacy repository slots. Only active work fills the machine.
              const fresh = yield* admission.check({ projectId: TARGET_PROJECT_ID });
              assert.equal(
                fresh.allowed,
                mode === "enforce" && fixture.activeWorkspaces.length - blocked < limit,
              );
              const [finished] = fixture.activeWorkspaces.splice(blocked, 1);
              landed.add(finished!.threadId);
            }
            assert.deepEqual(
              started,
              waiting.map(({ threadId }) => threadId),
            );
          }).pipe(Effect.provide(layer));
        }
      }),
  );

  it.effect.each(["shadow", "enforce"] as const)(
    "children waking together share their landing chat's slot and each take a seat (%s)",
    (mode) =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        const child = (name: string) =>
          fixture.addThread(name, { id: head, relationship: "subagent" });
        fixture.startTurn(child("running"));
        const worktrees = ["idle-1", "idle-2", "idle-3"].map((name) => {
          const threadId = child(name);
          const thread = fixture.threads.get(threadId)!;
          fixture.threads.set(threadId, { ...thread, worktreePath: `/worktrees/${name}` });
          return {
            threadId,
            projectId: TARGET_PROJECT_ID,
            revision: "initial",
            wakeReason: null,
          };
        });
        // The running landing chat and its running child take 2 of 4 seats.
        const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit: 1 } }).pipe(
          Layer.provide(gateSettings(mode, 4)),
          Layer.provide(layerUnlandedWork()),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const wake = (index: number) => ({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: worktrees[index]!.threadId,
          });
          // Each wake is judged while the ones before it are still starting.
          const outcomes: Array<boolean> = [];
          yield* admission.withReservation(wake(0), () =>
            admission.withReservation(wake(1), () =>
              Effect.gen(function* () {
                outcomes.push(true);
                const third = yield* admission.withReservation(wake(2), () => Effect.void);
                outcomes.push(third.admitted);
                const delegated = yield* admission.check({
                  projectId: TARGET_PROJECT_ID,
                  delegatingThreadId: head,
                });
                outcomes.push(delegated.allowed);
              }),
            ),
          );
          assert.deepEqual(outcomes, [true, false, false]);
          // Nothing stays reserved once they are done.
          assert.isTrue((yield* admission.check(wake(2))).allowed);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(
    (["shadow", "enforce"] as const).flatMap((mode) => [
      // Another child takes the last seat while it starts: a woken one, or a delegated one.
      // `seats` is the machine's: one more than the running members take, or, for a delegated
      // child, than the unit takes. Idle members keep their repository slot.
      { mode, limit: 2, running: 2, idle: 0, seats: 4, first: "wake" as const },
      { mode, limit: 1, running: 1, idle: 1, seats: 3, first: "delegate" as const },
      { mode, limit: 2, running: 0, idle: 2, seats: 1, first: "wake" as const },
    ]),
  )("a waking child takes a seat behind its siblings still starting: %o", (scenario) =>
    Effect.gen(function* () {
      const { mode, limit, running, idle, seats, first } = scenario;
      const fixture = makeUnitFixture();
      const landed = new Set<ThreadId>();
      const worktrees: Array<ReturnType<typeof idleHolders>[number]> = [];
      const idleThread = (name: string) => {
        const [worktree] = idleHolders(fixture, [name]);
        worktrees.push(worktree!);
        return worktree!.threadId;
      };
      const head = running === 0 ? idleThread("head") : fixture.addThread("head");
      if (running > 0) fixture.startTurn(head);
      const child = (name: string) =>
        fixture.addThread(name, { id: head, relationship: "subagent" });
      const idleChild = (name: string) => {
        const threadId = child(name);
        const thread = fixture.threads.get(threadId)!;
        fixture.threads.set(threadId, { ...thread, worktreePath: `/worktrees/${name}` });
        worktrees.push({
          threadId,
          projectId: TARGET_PROJECT_ID,
          revision: "initial",
          wakeReason: null,
        });
        return threadId;
      };
      for (let index = 0; index < running; index++) fixture.startTurn(child(`running-${index}`));
      for (let index = 0; index < idle; index++) idleChild(`idle-${index}`);
      if (limit === 2) idleThread("other");
      const clean = ["clean-1", "clean-2"].map(idleChild);
      for (const threadId of clean) landed.add(threadId);
      const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit } }).pipe(
        Layer.provide(gateSettings(mode, seats)),
        Layer.provide(layerUnlandedWork(landed)),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const wake = { projectId: TARGET_PROJECT_ID, wakeThreadId: clean[1]! };
        const starting = yield* admission.withReservation(
          first === "wake"
            ? { projectId: TARGET_PROJECT_ID, wakeThreadId: clean[0]! }
            : { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          () => admission.withReservation(wake, () => Effect.void),
        );
        assert.isTrue(starting.admitted);
        if (starting.admitted) assert.isFalse(starting.value.admitted);
        assert.isTrue((yield* admission.check(wake)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  // Repository slots: enforce mode gates on seats, which the child that stops gives back.
  it.effect.each([
    { mode: "shadow" as const, next: "wake" as const },
    { mode: "shadow" as const, next: "start" as const },
  ])("a waking landing chat keeps the slot of a child that stops meanwhile: %o", ({ mode, next }) =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const worktrees = idleHolders(fixture, next === "wake" ? ["head", "other"] : ["head"]);
      const head = worktrees[0]!.threadId;
      fixture.startTurn(fixture.addThread("child", { id: head, relationship: "subagent" }));
      const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit: 1 } }).pipe(
        Layer.provide(gateSettings(mode, 2)),
        // A new start is judged by the full count, so there the landing chat holds nothing idle.
        Layer.provide(layerUnlandedWork(new Set(next === "wake" ? [] : [head]))),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const other = {
          projectId: TARGET_PROJECT_ID,
          ...(next === "wake" ? { wakeThreadId: worktrees[1]!.threadId } : {}),
        };
        const starting = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: head },
          () =>
            Effect.suspend(() => {
              fixture.activeWorkspaces.length = 0;
              return admission.withReservation(other, () => Effect.void);
            }),
        );
        assert.isTrue(starting.admitted);
        if (starting.admitted) {
          assert.isFalse(starting.value.admitted);
          // The idle landing chat is not what refuses another slot holder.
          if (next === "wake") {
            assert.deepEqual(starting.value.decision.breakdown[0]?.holders, []);
          }
        }
        assert.isTrue((yield* admission.check(other)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a read-only chat that wakes holds no slot while it starts", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const reader = fixture.addThread("reader");
      fixture.threads.set(reader, { ...fixture.threads.get(reader)!, interactionMode: "plan" });
      const layer = makeAdmissionLayer({ ...fixture, options: { limit: 1 } });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const starting = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: reader },
          () => admission.check({ projectId: TARGET_PROJECT_ID }),
        );
        assert.isTrue(starting.admitted && starting.value.allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a starting child takes a machine seat from other repositories", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const head = fixture.addThread("head");
      const child = (name: string) =>
        fixture.addThread(name, { id: head, relationship: "subagent" });
      fixture.startTurn(head);
      for (const name of ["running-1", "running-2", "running-3"]) fixture.startTurn(child(name));
      const fourth = child("fourth");
      // The landing chat and its three running children take 4 of 5 seats.
      const layer = makeAdmissionLayer({ ...fixture, options: { limit: 2 } }).pipe(
        Layer.provide(gateSettings("enforce", 5)),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const elsewhere = { projectId: OTHER_PROJECT_ID };
        const starting = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: fourth },
          () => admission.check(elsewhere),
        );
        assert.isTrue(starting.admitted);
        if (starting.admitted) assert.equal(starting.value.gateFailure, "machine_full");
        assert.isTrue((yield* admission.check(elsewhere)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("wakes a chat without a slot only when the full count has room", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const worktrees = idleHolders(fixture, ["holder-1", "holder-2", "clean"]);
      const clean = worktrees[2]!.threadId;
      let peerLists = 0;
      const layer = makeAdmissionLayer({
        ...fixture,
        worktrees,
        options: { limit: 2 },
        onPeerList: () => Effect.sync(() => (peerLists++, [])),
      }).pipe(Layer.provide(layerUnlandedWork(new Set([clean]))));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const wake = { projectId: TARGET_PROJECT_ID, wakeThreadId: clean };
        const refused = yield* admission.check(wake);
        assert.isFalse(refused.allowed);
        assert.equal(refused.activeCount, 2);
        assert.isTrue(refused.takesNewSlot);
        assert.equal(peerLists, 1);
        // A caller that wants slot holders only learns so without asking the fleet.
        assert.isFalse((yield* admission.check({ ...wake, requiresSlot: "held" })).allowed);
        assert.equal(peerLists, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  /** Its own background command is still open, which keeps its repository slot until it reports. */
  const commandOf = (threadId: ThreadId, cwd: string): ProjectionOpenCommandTask => ({
    parentThreadId: threadId,
    taskId: NodeId.make(`cmd:${threadId}`),
    threadTitle: threadId,
    threadClosed: null,
    label: null,
    command: "npm test",
    cwd,
  });

  it.effect.each([
    // Seats: the waiting chat keeps none, so it needs one beside the running chat.
    { mode: "enforce", seats: 2, limit: 9, waits: [true, 1, undefined], idles: true },
    { mode: "enforce", seats: 1, limit: 9, waits: [false, 1, "machine_full"], idles: false },
    { mode: "shadow", seats: 1, limit: 9, waits: [false, 1, "machine_full"], idles: false },
    // Repository slots: it keeps the one its command works in, also over the limit.
    { mode: "shadow", seats: 9, limit: 2, waits: [true, 0, undefined], idles: false },
    { mode: "shadow", seats: 9, limit: 1, waits: [true, 0, undefined], idles: false },
  ] as const)("a chat waiting for its own command keeps its slot but no seat: %o", (scenario) =>
    Effect.gen(function* () {
      const { mode, seats, limit, waits, idles } = scenario;
      const fixture = makeUnitFixture();
      const worktrees = idleHolders(fixture, ["waiting", "idle"]);
      const [waiting, idle] = worktrees.map(({ threadId }) => threadId);
      fixture.startTurn(fixture.addThread("running"));
      const layer = makeAdmissionLayer({
        ...fixture,
        worktrees,
        openCommands: [commandOf(waiting!, "/worktrees/waiting")],
        options: { limit },
      }).pipe(Layer.provide(gateSettings(mode, seats)), Layer.provide(layerUnlandedWork()));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const wake = (wakeThreadId: ThreadId) =>
          admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId });
        const woken = yield* wake(waiting!);
        assert.deepEqual([woken.allowed, woken.requestedCount, woken.gateFailure], [...waits]);
        // An idle chat keeps only its worktree, so it also waits for a running slot.
        assert.equal((yield* wake(idle!)).allowed, idles);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a waiting chat's own seat is not counted twice while its child starts in it", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const [parent] = idleHolders(fixture, ["parent"]);
      const child = fixture.addThread("child", {
        id: parent!.threadId,
        relationship: "subagent",
      });
      const layer = makeAdmissionLayer({
        ...fixture,
        worktrees: [{ ...parent!, wakeReason: "active delegate" }],
      }).pipe(Layer.provide(gateSettings("enforce", 2)), Layer.provide(layerUnlandedWork()));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const starting = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: child },
          () => admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: parent!.threadId }),
        );
        // The child runs in the seat its parent lent, so the parent takes the second one.
        assert.isTrue(starting.admitted);
        if (!starting.admitted) return;
        assert.deepEqual(
          [starting.value.allowed, starting.value.activeCount, starting.value.requestedCount],
          [true, 1, 1],
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("lets past a refused slot holder only a chat that needs no further running slot", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const worktrees = idleHolders(fixture, ["waiting", "idle"]);
      const [waiting, idle] = worktrees.map(({ threadId }) => threadId);
      let peerLists = 0;
      const layer = makeAdmissionLayer({
        ...fixture,
        worktrees,
        openCommands: [commandOf(waiting!, "/worktrees/waiting")],
        options: { limit: 9 },
        onPeerList: () => Effect.sync(() => (peerLists++, [])),
      }).pipe(Layer.provide(gateSettings("shadow", 9)), Layer.provide(layerUnlandedWork()));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = (
          wakeThreadId: ThreadId,
          requiresSlot: RepoConcurrencyAdmission.RepoConcurrencyCheckInput["requiresSlot"],
        ) => admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId, requiresSlot });
        // Room in the repository does not matter: the older send it would pass takes it first.
        const refused = yield* check(idle!, "running");
        assert.deepEqual([refused.allowed, refused.takesNewSlot], [false, undefined]);
        assert.equal(peerLists, 0);
        assert.isTrue((yield* check(idle!, "held")).allowed);
        assert.isTrue((yield* check(waiting!, "running")).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a slot holder's wake counts only the chats a linked machine has running", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const [holder] = idleHolders(fixture, ["holder"]);
      const peerHolder = (name: string, reason: string) => ({
        threadId: ThreadId.make(name),
        title: name,
        reason,
        worktreePath: null,
        createdAt: "",
      });
      for (const [reasons, allowed] of [
        [["uncommitted work", "unmerged commits", "active turn"], true],
        [["running command", "unmerged commits", "active turn"], false],
        // A reason this version does not know may be running work.
        [["something newer", "unmerged commits", "active turn"], false],
        // An older server names no holders, so all of them count.
        [undefined, false],
      ] as const) {
        const key = "github.com/gigazoro/codeship";
        const layer = makeAdmissionLayer({
          ...fixture,
          worktrees: [holder!],
          options: { limit: 2 },
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: { [key]: 3 },
                ...(reasons === undefined
                  ? {}
                  : {
                      implementationSlotHoldersByRepo: {
                        [key]: reasons.map((reason, index) => peerHolder(`peer-${index}`, reason)),
                      },
                    }),
              },
            }),
        }).pipe(Layer.provide(layerUnlandedWork()));
        const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
          admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: holder!.threadId }),
        ).pipe(Effect.provide(layer));
        assert.equal(decision.allowed, allowed, String(reasons));
      }
    }),
  );

  describe("machine seats of concurrent children (AB#11277)", () => {
    // Each admitted child commits as a running member of its unit, as a delegation does.
    const delegate = (fixture: ReturnType<typeof makeUnitFixture>, head: ThreadId, name: string) =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        return yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          (decision) =>
            Effect.sync(() => {
              fixture.startTurn(fixture.addThread(name, { id: head, relationship: "subagent" }));
              return decision;
            }),
        );
      });

    it.effect("starts one of a running parent's three children on a two-seat machine", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        const layer = makeAdmissionLayer(fixture).pipe(Layer.provide(gateSettings("enforce", 2)));
        yield* Effect.gen(function* () {
          const outcomes = [];
          for (const name of ["c1", "c2", "c3"])
            outcomes.push(yield* delegate(fixture, head, name));
          assert.deepEqual(
            outcomes.map((outcome) => outcome.admitted),
            [true, false, false],
          );
          assert.equal(outcomes[1]?.decision.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("starts a child in the seat of a parent that waits on it", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        fixture.startTurn(fixture.addThread("other"));
        const layer = makeAdmissionLayer({ ...fixture, blocked: new Set([head]) }).pipe(
          Layer.provide(gateSettings("enforce", 2)),
        );
        yield* Effect.gen(function* () {
          const child = yield* delegate(fixture, head, "c1");
          assert.isTrue(child.admitted);
          assert.equal(child.decision.sharesSlotOf, head);
          // The lent seat runs one child: the next one needs a seat of its own.
          const second = yield* delegate(fixture, head, "c2");
          assert.isFalse(second.admitted);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("refuses a running parent's child a seat on a full machine", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        fixture.startTurn(fixture.addThread("other"));
        const layer = makeAdmissionLayer(fixture).pipe(Layer.provide(gateSettings("enforce", 2)));
        yield* Effect.gen(function* () {
          const child = yield* delegate(fixture, head, "c1");
          assert.isFalse(child.admitted);
          assert.equal(child.decision.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("keeps the seat of a child waiting on a thread outside its unit", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        const waiting = fixture.addThread("waiting", { id: head, relationship: "subagent" });
        fixture.startTurn(waiting);
        fixture.startTurn(fixture.addThread("other"));
        // The running head, its waiting child and the other chat take all three seats.
        const layer = makeAdmissionLayer({ ...fixture, blocked: new Set([waiting]) }).pipe(
          Layer.provide(gateSettings("enforce", 3)),
        );
        yield* Effect.gen(function* () {
          const child = yield* delegate(fixture, head, "c2");
          assert.isFalse(child.admitted);
          assert.equal(child.decision.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect(
      "wakes a clean landing chat to land its idle child's work with full repository slots",
      () =>
        Effect.gen(function* () {
          const fixture = makeUnitFixture();
          const [lander, other] = idleHolders(fixture, ["lander", "other"]);
          const head = lander!.threadId;
          const child = fixture.addThread("child", { id: head, relationship: "subagent" });
          const thread = fixture.threads.get(child)!;
          fixture.threads.set(child, { ...thread, worktreePath: "/worktrees/child" });
          const worktrees = [
            lander!,
            other!,
            {
              threadId: child,
              projectId: TARGET_PROJECT_ID,
              revision: "initial",
              wakeReason: null,
            },
          ];
          // Both repository slots are held but no turns run.
          const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit: 2 } }).pipe(
            Layer.provide(gateSettings("enforce", 2)),
            Layer.provide(layerUnlandedWork(new Set([head]))),
          );
          yield* Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            const decision = yield* admission.check({
              projectId: TARGET_PROJECT_ID,
              wakeThreadId: head,
            });
            assert.isTrue(decision.allowed);
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect("wakes a clean child of a running landing chat as a slot holder", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        const child = fixture.addThread("child", { id: head, relationship: "subagent" });
        const thread = fixture.threads.get(child)!;
        fixture.threads.set(child, { ...thread, worktreePath: "/worktrees/child" });
        const worktrees = [
          { threadId: child, projectId: TARGET_PROJECT_ID, revision: "initial", wakeReason: null },
        ];
        // The child holds no slot of its own: it wakes into its landing chat's.
        const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit: 1 } }).pipe(
          Layer.provide(gateSettings("enforce", 3)),
          Layer.provide(layerUnlandedWork(new Set([child]))),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const decision = yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: child,
            requiresSlot: "held",
          });
          assert.isTrue(decision.allowed);
          assert.equal(decision.wakesChildOf, head);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("admits a child joining its unit's slot in shadow mode over the repository cap", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        fixture.startTurn(fixture.addThread("other"));
        // Two units hold this repository's one slot already.
        const layer = makeAdmissionLayer({ ...fixture, options: { limit: 1 } }).pipe(
          Layer.provide(gateSettings("shadow", 10)),
        );
        yield* Effect.gen(function* () {
          const child = yield* delegate(fixture, head, "c1");
          assert.isTrue(child.admitted);
          assert.equal(child.decision.joinsUnitOf, head);
        }).pipe(Effect.provide(layer));
      }),
    );

    // A landing chat `lander` with no worktree of its own, and children with worktrees: `idle`
    // keeps unmerged commits, `clean` has landed its work.
    const idleUnit = () => {
      const fixture = makeUnitFixture();
      const lander = fixture.addThread("lander");
      const childWorktree = (name: string) => {
        const threadId = fixture.addThread(name, { id: lander, relationship: "subagent" });
        const thread = fixture.threads.get(threadId)!;
        fixture.threads.set(threadId, { ...thread, worktreePath: `/worktrees/${name}` });
        return { threadId, projectId: TARGET_PROJECT_ID, revision: "initial", wakeReason: null };
      };
      const worktrees = [childWorktree("idle"), childWorktree("clean")];
      return { fixture, lander, worktrees, clean: worktrees[1]!.threadId };
    };

    it.effect("counts a landing chat waking into its idle unit's seat once while it starts", () =>
      Effect.gen(function* () {
        const { fixture, lander, worktrees, clean } = idleUnit();
        // The landing chat takes the first seat when it wakes.
        const layer = makeAdmissionLayer({ ...fixture, worktrees }).pipe(
          Layer.provide(gateSettings("enforce", 2)),
          Layer.provide(layerUnlandedWork(new Set([clean]))),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const woken = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, wakeThreadId: lander },
            () => admission.check({ projectId: OTHER_PROJECT_ID }),
          );
          assert.isTrue(woken.admitted);
          if (woken.admitted) assert.isTrue(woken.value.allowed);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("wakes a landing chat elsewhere behind a child of its unit still starting", () =>
      Effect.gen(function* () {
        const { fixture, lander, worktrees, clean } = idleUnit();
        const layer = makeAdmissionLayer({ ...fixture, worktrees }).pipe(
          Layer.provide(gateSettings("enforce", 1)),
          Layer.provide(layerUnlandedWork(new Set([clean]))),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          // The woken child takes the only seat, so its landing chat needs another.
          const child = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, wakeThreadId: clean },
            () =>
              admission.check({
                projectId: TARGET_PROJECT_ID,
                wakeThreadId: lander,
                checkoutPath: "/wt/other-land",
              }),
          );
          assert.isTrue(child.admitted);
          if (child.admitted) assert.equal(child.value.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("starts the children of six waiting parents on a full six-seat machine", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const heads = Array.from({ length: 6 }, (_, index) => fixture.addThread(`head-${index}`));
        for (const head of heads) fixture.startTurn(head);
        const layer = makeAdmissionLayer({ ...fixture, blocked: new Set(heads) }).pipe(
          Layer.provide(gateSettings("enforce", 6)),
        );
        yield* Effect.gen(function* () {
          const admitted = [];
          for (const [index, head] of heads.entries()) {
            admitted.push((yield* delegate(fixture, head, `child-${index}`)).admitted);
          }
          assert.deepEqual(
            admitted,
            Array.from({ length: 6 }, () => true),
          );
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          // The machine is still full for anything that is not lent a seat.
          const unrelated = yield* admission.check({ projectId: OTHER_PROJECT_ID });
          assert.equal(unrelated.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );
  });

  it.effect("admits concurrent children of a running unit only while the machine has seats", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const head = fixture.addThread("head");
      fixture.startTurn(head);
      for (const name of ["other-1", "other-2", "other-3"]) {
        fixture.startTurn(fixture.addThread(name));
      }
      const records: Array<Record<string, unknown>> = [];
      // Four running chats take 4 of 7 seats, so three children still starting take the rest.
      const layer = makeAdmissionLayer(fixture).pipe(
        Layer.provide(gateSettings("enforce", 7)),
        Layer.provide(
          Layer.succeed(AdmissionJournal.AdmissionJournal, {
            recent: Effect.succeed([]),
            record: (decision) =>
              Effect.sync(() => void records.push(decision as Record<string, unknown>)),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const release = yield* Deferred.make<void>();
        const held = [];
        for (let index = 0; index < 3; index++) {
          const entered = yield* Deferred.make<void>();
          const fiber = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID, delegatingThreadId: head }, () =>
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
            )
            .pipe(Effect.forkChild);
          held.push(fiber);
          // A refused child finishes without entering, so this fails instead of hanging.
          const first = yield* Effect.raceFirst(
            Deferred.await(entered).pipe(Effect.as("entered" as const)),
            Fiber.join(fiber).pipe(Effect.as("finished" as const)),
          );
          assert.equal(first, "entered");
        }

        const overflow = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          () => Effect.void,
        );
        assert.isFalse(overflow.admitted);
        assert.equal(overflow.decision.gateFailure, "machine_full");

        yield* Deferred.succeed(release, undefined);
        for (const fiber of held) {
          assert.isTrue((yield* Fiber.join(fiber)).admitted);
        }
        const afterRelease = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          (decision) => Effect.succeed(decision.joinsUnitOf),
        );
        assert.isTrue(afterRelease.admitted);
        if (afterRelease.admitted) assert.equal(afterRelease.value, head);
        // The three starting children, the refused fourth and the one after release.
        assert.deepEqual(
          records.map((record) => record.wouldAdmit),
          [true, true, true, false, true],
        );
        // A reader of the journal can account for every taken seat: running or still starting.
        assert.deepEqual(
          records.map(({ occupied, occupiedByReason, pendingSeats }) => ({
            occupied,
            running: (occupiedByReason as { readonly turn: number }).turn,
            pendingSeats,
          })),
          [4, 5, 6, 7, 4].map((occupied) => ({
            occupied,
            running: 4,
            pendingSeats: occupied - 4,
          })),
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "counts an in-flight child's seat once a sibling commits first, so a new start cannot exceed the seats",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("u1");
        fixture.startTurn(head);
        for (const name of ["u1-c1", "u1-c2"]) {
          fixture.startTurn(fixture.addThread(name, { id: head, relationship: "subagent" }));
        }
        fixture.startTurn(fixture.addThread("u2"));
        fixture.startTurn(fixture.addThread("u3"));
        // Five running chats take 5 of 7 seats.
        const layer = makeAdmissionLayer(fixture).pipe(Layer.provide(gateSettings("enforce", 7)));

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const sharedChild = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID, delegatingThreadId: head }, () =>
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
            )
            .pipe(Effect.forkChild);
          const first = yield* Effect.raceFirst(
            Deferred.await(entered).pipe(Effect.as("entered" as const)),
            Fiber.join(sharedChild).pipe(Effect.as("finished" as const)),
          );
          assert.equal(first, "entered");

          const fourthChild = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
            (decision) =>
              Effect.sync(() => {
                fixture.startTurn(
                  fixture.addThread("u1-c4", { id: head, relationship: "subagent" }),
                );
                return decision.joinsUnitOf;
              }),
          );
          assert.isTrue(fourthChild.admitted);
          if (fourthChild.admitted) assert.equal(fourthChild.value, head);

          const newUnit = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID },
            () => Effect.void,
          );
          assert.isFalse(newUnit.admitted);
          assert.equal(newUnit.decision.activeCount, 7);

          yield* Deferred.succeed(release, undefined);
          assert.isTrue((yield* Fiber.join(sharedChild)).admitted);
          fixture.startTurn(fixture.addThread("u1-c3", { id: head, relationship: "subagent" }));
          // Each child of the running landing chat takes a seat of its own.
          const settled = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(settled.activeCount, 7);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "sees a child that commits while the projections are read, so the machine is not overfilled",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("u1");
        fixture.startTurn(head);
        for (const name of ["u1-c1", "u1-c2"]) {
          fixture.startTurn(fixture.addThread(name, { id: head, relationship: "subagent" }));
        }
        for (const name of ["u2", "u3", "u4"]) fixture.startTurn(fixture.addThread(name));
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let gateArmed = false;
        // Six running chats take 6 of 7 seats, so only the third child fits.
        const layer = makeAdmissionLayer({
          ...fixture,
          afterActiveTurnWorkspaces: Effect.suspend(() => {
            if (!gateArmed) return Effect.void;
            gateArmed = false;
            return Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)));
          }),
        }).pipe(Layer.provide(gateSettings("enforce", 7)));

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const thirdChild = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID, delegatingThreadId: head }, () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(
                  Effect.sync(() =>
                    fixture.startTurn(
                      fixture.addThread("u1-c3", { id: head, relationship: "subagent" }),
                    ),
                  ),
                ),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);

          gateArmed = true;
          const fourthChild = yield* admission
            .withReservation(
              { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
              () => Effect.void,
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(paused);
          // The third child commits and releases after the fourth read the projections.
          yield* Deferred.succeed(release, undefined);
          assert.isTrue((yield* Fiber.join(thirdChild)).admitted);
          yield* Deferred.succeed(resume, undefined);

          const fourth = yield* Fiber.join(fourthChild);
          assert.isFalse(fourth.admitted);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("counts an archived landing chat's in-flight children as units of their own", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const head = fixture.addThread("u1");
      for (const name of ["u2", "u3", "u4"]) fixture.startTurn(fixture.addThread(name));
      fixture.startTurn(head);
      const layer = makeAdmissionLayer(fixture);

      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const child = yield* admission
          .withReservation({ projectId: TARGET_PROJECT_ID, delegatingThreadId: head }, () =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        fixture.threads.set(head, {
          ...fixture.threads.get(head)!,
          archivedAt: DateTime.makeUnsafe("2026-11-29T00:00:00Z"),
        });

        const newUnit = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID },
          () => Effect.void,
        );
        assert.isFalse(newUnit.admitted);
        assert.equal(newUnit.decision.activeCount, 4);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(child);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "shares no slot with a landing chat that holds none, and a deleted landing chat lands no child's work",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const idleHead = fixture.addThread("idle");
        for (const name of ["u1", "u2", "u3", "u4"]) {
          fixture.startTurn(fixture.addThread(name));
        }
        const layer = makeAdmissionLayer(fixture);

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const childOfIdle = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, delegatingThreadId: idleHead },
            () => Effect.void,
          );
          assert.isFalse(childOfIdle.admitted);
          assert.equal(childOfIdle.decision.activeCount, 4);
        }).pipe(Effect.provide(layer));

        const deletedHead = fixture.addThread("deleted");
        fixture.threads.set(deletedHead, {
          ...fixture.threads.get(deletedHead)!,
          deletedAt: DateTime.makeUnsafe("2026-11-29T00:00:00Z"),
        });
        const orphan = fixture.addThread("orphan", { id: deletedHead, relationship: "subagent" });
        assert.isUndefined(
          yield* MachinePlacement.landingTurnRefusal(
            fixture.threads.get(orphan)!,
            LAND,
            TARGET_ROOT,
            fixture.getThread,
            projectSlotRepositories,
          ),
        );
      }),
  );
});

describe("RepoConcurrencyAdmission checks the repository the work runs in", () => {
  const thread = (
    name: string,
    input: {
      readonly projectId?: ProjectId;
      readonly worktreePath?: string | null;
      readonly parent?: ThreadId;
      readonly tags?: ReadonlyArray<string>;
    } = {},
  ): readonly [ThreadId, OrchestrationV2AppThread] => {
    const id = ThreadId.make(`thread:${name}`);
    return [
      id,
      {
        id,
        projectId: input.projectId ?? TARGET_PROJECT_ID,
        interactionMode: "default",
        tags: input.tags ?? [],
        archivedAt: null,
        worktreePath: input.worktreePath ?? null,
        lineage: {
          rootThreadId: input.parent ?? id,
          parentThreadId: input.parent ?? null,
          relationshipToParent: input.parent === undefined ? null : "subagent",
        },
      } as unknown as OrchestrationV2AppThread,
    ];
  };
  const turning = (
    entries: ReadonlyArray<readonly [ThreadId, OrchestrationV2AppThread]>,
  ): ReadonlyArray<ActiveTurnWorkspace> =>
    entries.map(([threadId, entry]) => ({
      threadId,
      projectId: entry.projectId,
      worktreePath: entry.worktreePath ?? null,
    }));

  it.effect("refuses a delegate into its parent's worktree when that repository is full", () =>
    Effect.gen(function* () {
      const busy = thread("other-busy", { projectId: OTHER_PROJECT_ID });
      const parent = thread("codeship-parent-in-other", { worktreePath: "/wt/other-parent" });
      const layer = makeAdmissionLayer({
        threads: new Map([busy, parent]),
        activeWorkspaces: turning([busy, parent]),
        options: { limit: 2 },
      });
      const decision = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        return yield* admission.check({
          projectId: TARGET_PROJECT_ID,
          checkoutPath: "/wt/other-parent",
        });
      }).pipe(Effect.provide(layer));
      assert.isFalse(decision.allowed);
      assert.equal(decision.activeCount, 2);
    }),
  );

  it.effect("checks a woken thread against its worktree's repository", () =>
    Effect.gen(function* () {
      const busy = thread("other-busy", { projectId: OTHER_PROJECT_ID });
      const [wokenId, woken] = thread("woken-in-other", { worktreePath: "/wt/other-woken" });
      const layer = makeAdmissionLayer({
        threads: new Map([busy, [wokenId, woken]]),
        activeWorkspaces: turning([busy]),
        options: { limit: 1 },
      });
      const decision = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        return yield* admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: wokenId });
      }).pipe(Effect.provide(layer));
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect("checks a chat at its project's root against the repository it is woken into", () =>
    Effect.gen(function* () {
      const busy = thread("other-busy", { projectId: OTHER_PROJECT_ID });
      const [rootId, root] = thread("codeship-root-lands-other");
      const wakeInto = (activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace>) =>
        Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: rootId,
            checkoutPath: "/wt/other-land",
            scheduledPurpose: "slot_move",
          });
        }).pipe(
          Effect.provide(
            makeAdmissionLayer({
              threads: new Map([busy, [rootId, root]]),
              activeWorkspaces,
              options: { limit: 1 },
            }),
          ),
        );
      const full = yield* wakeInto(turning([busy]));
      const free = yield* wakeInto([]);
      assert.isFalse(full.allowed);
      assert.equal(full.repoKey, "github.com/gigazoro/other-repo");
      assert.isTrue(free.allowed);
    }),
  );

  it.effect("counts idle holders against a running chat taking a slot in another repository", () =>
    Effect.gen(function* () {
      const holder = thread("other-idle-holder", { worktreePath: "/wt/other-held" });
      const [holderId] = holder;
      const runner = thread("codeship-runner-lands-other");
      const [runnerId] = runner;
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({
          projectId: TARGET_PROJECT_ID,
          wakeThreadId: runnerId,
          checkoutPath: "/wt/other-land",
          scheduledPurpose: "slot_move",
        }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, runner]),
            activeWorkspaces: turning([runner]),
            worktrees: [
              {
                threadId: holderId,
                projectId: TARGET_PROJECT_ID,
                revision: "initial",
                wakeReason: null,
              },
            ],
            options: { limit: 1 },
          }).pipe(
            Layer.provide(
              Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
                read: () => Effect.succeed("unmerged commits"),
              }),
            ),
          ),
        ),
      );
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect(
    "checks a chat at its project's root woken without a checkout where its turn works",
    () =>
      Effect.gen(function* () {
        const busy = thread("other-busy", { projectId: OTHER_PROJECT_ID });
        const [rootId, root] = thread("codeship-root-checks-other");
        const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
          admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: rootId }),
        ).pipe(
          Effect.provide(
            makeAdmissionLayer({
              threads: new Map([busy, [rootId, root]]),
              activeWorkspaces: turning([busy]),
              turnCommands: [{ threadId: rootId, cwd: "/wt/other-check" }],
              options: { limit: 1 },
            }),
          ),
        );
        assert.isFalse(decision.allowed);
        assert.equal(decision.repoKey, "github.com/gigazoro/other-repo");
      }),
  );

  const openCommand = (threadId: ThreadId, cwd: string): ProjectionOpenCommandTask => ({
    parentThreadId: threadId,
    taskId: NodeId.make(`cmd:${threadId}:${cwd}`),
    threadTitle: threadId,
    threadClosed: null,
    label: null,
    command: "npm test",
    cwd,
  });

  describe("a chat at its project's root whose work goes on in another repository", () => {
    const ROOT_REPO = "github.com/gigazoro/codeship";
    const OTHER_REPO = "github.com/gigazoro/other-repo";
    const OTHER_CHECKOUT = "/wt/other-work";
    const chat = thread("root-chat-between-turns");
    const [chatId] = chat;
    const busyHere = thread("root-chat-busy-here");
    const busyOther = thread("root-chat-busy-other", { projectId: OTHER_PROJECT_ID });
    const wake = { projectId: TARGET_PROJECT_ID, wakeThreadId: chatId } as const;
    const firstCommand = {
      ...wake,
      checkoutPath: OTHER_CHECKOUT,
      scheduledPurpose: "slot_move",
    } as const;
    const machine = ({
      mode = "shadow",
      checkouts = [OTHER_CHECKOUT],
      busy = [],
      seats = 4,
      main = {},
      asked = [],
      ...input
    }: {
      readonly mode?: "enforce" | "shadow";
      readonly checkouts?: ReadonlyArray<string>;
      readonly busy?: ReadonlyArray<readonly [ThreadId, OrchestrationV2AppThread]>;
      readonly seats?: number;
      /** The state of each repository's main; one that is not named is unknown. */
      readonly main?: Readonly<Record<string, string>>;
      /** Collects the repositories whose main is read. */
      readonly asked?: Array<string>;
      readonly statfs?: HostResources.StatFs;
      readonly turnCommands?: ReadonlyArray<ProjectionTurnCommandCheckout>;
    }) =>
      makeAdmissionLayer({
        threads: new Map([chat, busyHere, busyOther]),
        activeWorkspaces: turning(busy),
        resumeCheckouts: new Map([[chatId, checkouts]]),
        options: { limit: 1 },
        useDefaultAdmissionMode: true,
        ...input,
      }).pipe(
        Layer.provide(gateSettings(mode, seats)),
        Layer.provide(recordingMainChecks(main, asked)),
      );
    const admission = RepoConcurrencyAdmission.RepoConcurrencyAdmission;
    const check = (request: RepoConcurrencyAdmission.RepoConcurrencyCheckInput) =>
      admission.use((service) => service.check(request));

    it.effect("waits for a slot where its commands run", () =>
      Effect.gen(function* () {
        const full = machine({ busy: [busyOther] });
        const refused = yield* check(wake).pipe(Effect.provide(full));
        assert.deepInclude(refused, { allowed: false, repoKey: OTHER_REPO });
        const reserved = yield* admission
          .use((service) => service.withReservation(wake, () => Effect.void))
          .pipe(Effect.provide(full));
        assert.isFalse(reserved.admitted);
        assert.isTrue((yield* check(wake).pipe(Effect.provide(machine({})))).allowed);
      }),
    );

    it.effect("still waits for a slot at its root, where its turn starts", () =>
      Effect.gen(function* () {
        const refused = yield* check(wake).pipe(Effect.provide(machine({ busy: [busyHere] })));
        assert.deepInclude(refused, { allowed: false, repoKey: ROOT_REPO });
      }),
    );

    it.effect("starts beside a full repository it does not work in", () =>
      Effect.gen(function* () {
        for (const checkouts of [[], [`/workspace/${TARGET_PROJECT_ID}`], ["/wt/codeship-work"]]) {
          const decision = yield* check(wake).pipe(
            Effect.provide(machine({ checkouts, busy: [busyOther] })),
          );
          assert.isTrue(decision.allowed);
        }
      }),
    );

    it.effect("keeps a slot in both repositories from other starts until its turn runs", () =>
      Effect.gen(function* () {
        const started = yield* admission
          .use((service) =>
            service.withReservation(wake, () =>
              Effect.all([
                service.check({ projectId: TARGET_PROJECT_ID }),
                service.check({ projectId: OTHER_PROJECT_ID }),
              ]),
            ),
          )
          .pipe(Effect.provide(machine({})));
        assert.isTrue(started.admitted);
        if (started.admitted)
          assert.deepEqual(
            started.value.map((decision) => decision.allowed),
            [false, false],
          );
      }),
    );

    it.effect("reads the main it works on, not the one of the root it starts from", () =>
      Effect.gen(function* () {
        const decide = (
          main: Readonly<Record<string, string>>,
          options: Omit<Parameters<typeof machine>[0], "main" | "mode"> = {},
        ) => check(wake).pipe(Effect.provide(machine({ mode: "enforce", main, ...options })));
        const asked: Array<string> = [];
        const rootRed = { [ROOT_REPO]: "FAILURE", [OTHER_REPO]: "SUCCESS" };
        const otherRed = { [ROOT_REPO]: "SUCCESS", [OTHER_REPO]: "FAILURE" };

        assert.isTrue((yield* decide(rootRed, { asked })).allowed);
        assert.deepEqual(asked, [OTHER_REPO]);
        assert.deepInclude(yield* decide(otherRed), {
          gateFailure: "main_red",
          repoKey: OTHER_REPO,
        });
        // Freed seats do not turn that main green, so a full machine still names it; the root's
        // red main is not what a full machine keeps it from.
        assert.deepInclude(yield* decide(otherRed, { seats: 1, busy: [busyHere] }), {
          gateFailure: "main_red",
          repoKey: OTHER_REPO,
        });
        assert.equal(
          (yield* decide(rootRed, { seats: 1, busy: [busyHere] })).gateFailure,
          "machine_full",
        );
        // Working at the root as well, it needs both mains.
        for (const checkouts of [
          [OTHER_CHECKOUT, `/workspace/${TARGET_PROJECT_ID}`],
          [OTHER_CHECKOUT, "/wt/fork-only-work"],
          [],
        ]) {
          assert.deepInclude(yield* decide(rootRed, { checkouts }), {
            gateFailure: "main_red",
            repoKey: ROOT_REPO,
          });
        }
      }),
    );

    it.effect("waits for no checkout whose folder is gone", () =>
      Effect.gen(function* () {
        const statfs =
          (code: string): HostResources.StatFs =>
          async (path) => {
            if (path === OTHER_CHECKOUT) throw Object.assign(new Error(code), { code });
            return { blocks: 2 * GIB, bsize: 1, bavail: GIB };
          };
        const wakeWith = (code: string, options: Parameters<typeof machine>[0]) =>
          check(wake).pipe(Effect.provide(machine({ ...options, statfs: statfs(code) })));
        assert.isTrue((yield* wakeWith("ENOENT", { busy: [busyOther] })).allowed);
        assert.deepInclude(
          yield* wakeWith("ENOENT", { mode: "enforce", main: { [ROOT_REPO]: "FAILURE" } }),
          { gateFailure: "main_red", repoKey: ROOT_REPO },
        );
        // A drive that fails to answer does not say the folder is gone.
        assert.isFalse((yield* wakeWith("EIO", { busy: [busyOther] })).allowed);
      }),
    );

    it.effect("asks for no other slot when it moves into a checkout or only changes intent", () =>
      Effect.gen(function* () {
        const full = machine({ busy: [busyOther] });
        for (const request of [
          { ...firstCommand, checkoutPath: "/wt/codeship-work" },
          { ...wake, wakeLeavesPassiveIntent: true },
        ]) {
          assert.isTrue((yield* check(request).pipe(Effect.provide(full))).allowed);
        }
      }),
    );

    it.effect("lets an older start waiting for either repository go first", () =>
      Effect.gen(function* () {
        const yieldingTo = (repoKey: string | null, options: Parameters<typeof machine>[0]) =>
          admission
            .use((service) =>
              service.withReservation(
                wake,
                () => Effect.void,
                (decision) => Effect.succeed(decision.repoKey === repoKey),
              ),
            )
            .pipe(Effect.provide(machine(options)));
        for (const repoKey of [ROOT_REPO, OTHER_REPO]) {
          const result = yield* yieldingTo(repoKey, {});
          assert.isFalse(result.admitted);
          assert.deepInclude(result.decision, { allowed: true, repoKey });
        }
        assert.isTrue((yield* yieldingTo(null, {})).admitted);
        // With no repository slots, an older start at the root can only wait for its red main.
        const rootRed = { [ROOT_REPO]: "FAILURE", [OTHER_REPO]: "SUCCESS" };
        const enforced = { mode: "enforce", main: rootRed } as const;
        assert.isTrue((yield* yieldingTo(ROOT_REPO, enforced)).admitted);
        assert.isFalse((yield* yieldingTo(OTHER_REPO, enforced)).admitted);
      }),
    );

    it.effect("is never woken on a snapshot that refuses its first command", () =>
      Effect.gen(function* () {
        const woken: Array<string> = [];
        for (const mode of ["shadow", "enforce"] as const)
          for (const busy of [[], [busyHere], [busyOther], [busyHere, busyOther]])
            for (const seats of [0, 1, 2, 3])
              for (const red of [[], [ROOT_REPO], [OTHER_REPO], [ROOT_REPO, OTHER_REPO]]) {
                const [wakes, runs] = yield* Effect.all([check(wake), check(firstCommand)]).pipe(
                  Effect.provide(
                    machine({
                      mode,
                      busy,
                      seats,
                      main: Object.fromEntries(red.map((repo) => [repo, "FAILURE"])),
                    }),
                  ),
                );
                const names = busy.map(([id]) => id).join("+");
                const snapshot = `${mode} busy:${names} seats:${seats} red:${red.join("+")}`;
                if (wakes.allowed) woken.push(snapshot);
                assert.isTrue(!wakes.allowed || runs.allowed, snapshot);
              }
        // Otherwise a wake that is always held would pass.
        assert.isAbove(woken.filter((snapshot) => snapshot.startsWith("shadow")).length, 0);
        assert.isAbove(woken.filter((snapshot) => snapshot.startsWith("enforce")).length, 0);
      }),
    );
  });

  it.effect("checks a woken chat at its project's root where it falls back to, its root", () =>
    Effect.gen(function* () {
      const busy = thread("codeship-busy");
      const [rootId, root] = thread("codeship-root-old-command-in-other");
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: rootId }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([busy, [rootId, root]]),
            activeWorkspaces: turning([busy]),
            openCommands: [openCommand(rootId, "/wt/other-old")],
            options: { limit: 1 },
          }),
        ),
      );
      assert.isFalse(decision.allowed);
      assert.equal(decision.repoKey, "github.com/gigazoro/codeship");
    }),
  );

  it.effect("checks a woken chat working in two repositories against each one's own count", () =>
    Effect.gen(function* () {
      const busyHere = thread("codeship-busy");
      const busyOther = thread("other-busy", { projectId: OTHER_PROJECT_ID });
      const [rootId, root] = thread("codeship-root-in-both");
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: rootId }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([busyHere, busyOther, [rootId, root]]),
            activeWorkspaces: turning([busyHere, busyOther]),
            openCommands: [openCommand(rootId, "/wt/codeship-x")],
            turnCommands: [{ threadId: rootId, cwd: "/wt/other-check" }],
            options: { limit: 2 },
          }),
        ),
      );
      assert.isTrue(decision.allowed);
    }),
  );

  it.effect("holds no slot while a wake that adds none starts", () =>
    Effect.gen(function* () {
      const lander = thread("zero-slot-lander");
      const [landerId] = lander;
      const [childId, child] = thread("zero-slot-child", { parent: landerId });
      const layer = makeAdmissionLayer({
        threads: new Map([lander, [childId, child]]),
        activeWorkspaces: turning([lander]),
        options: { limit: 2 },
      });
      const woken = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation({ projectId: TARGET_PROJECT_ID, wakeThreadId: childId }, () =>
          admission.check({ projectId: TARGET_PROJECT_ID }),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(woken.admitted);
      if (woken.admitted) assert.isTrue(woken.value.allowed);
    }),
  );

  it.effect("counts each start in flight once under every key of its repository", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const at = (checkoutPath: string) => ({ projectId: TARGET_PROJECT_ID, checkoutPath });
      const forkOnly = yield* admission.withReservation(at("/wt/fork-only-a"), () =>
        admission.withReservation(at("/wt/upstream-only-b"), () =>
          admission.check(at("/wt/codeship-c")),
        ),
      );
      assert.isTrue(forkOnly.admitted && forkOnly.value.admitted);
      if (forkOnly.admitted && forkOnly.value.admitted)
        assert.equal(forkOnly.value.value.activeCount, 2);
    }).pipe(Effect.provide(makeAdmissionLayer({ options: { limit: 3 } }))),
  );

  it.effect("counts a start working in several aliases of one repository once", () =>
    Effect.gen(function* () {
      // A passive root switching to implementation, its commands in a fork-only and an
      // upstream-only checkout: one start, under three overlapping key sets.
      const [rootId, root] = thread("switching-root-in-aliases", { tags: ["delegate:general"] });
      const layer = makeAdmissionLayer({
        threads: new Map([[rootId, root]]),
        openCommands: [
          openCommand(rootId, "/wt/fork-only-a"),
          openCommand(rootId, "/wt/upstream-only-b"),
        ],
        options: { limit: 3 },
      });
      const starting = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: rootId, wakeLeavesPassiveIntent: true },
          () => admission.check({ projectId: TARGET_PROJECT_ID, checkoutPath: "/wt/codeship-c" }),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(starting.admitted);
      if (starting.admitted) assert.equal(starting.value.activeCount, 1);
    }),
  );

  it.effect(
    "admits a child sharing its landing chat's seat while changes wait in the repository it joins",
    () =>
      Effect.gen(function* () {
        const lander = thread("seat-sharing-lander");
        const [landerId] = lander;
        const moving = thread("seat-sharing-child", { parent: landerId });
        const [movingId] = moving;
        const finished = ["other-done-1", "other-done-2"].map((name) =>
          thread(name, { worktreePath: `/wt/${name}` }),
        );
        const layer = makeAdmissionLayer({
          threads: new Map([lander, moving, ...finished]),
          activeWorkspaces: turning([lander]),
          awaitingLanding: finished.map(([id]) => id),
        }).pipe(Layer.provide(gateSettings("enforce", 4)));
        const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
          admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: movingId,
            checkoutPath: "/wt/other-move",
          }),
        ).pipe(Effect.provide(layer));
        assert.deepEqual([decision.allowed, decision.gateFailure], [true, undefined]);
      }),
  );

  it.effect("counts idle holders against a passive chat switching to implementation", () =>
    Effect.gen(function* () {
      const holder = thread("passive-switch-idle-holder", { worktreePath: "/wt/codeship-held" });
      const [holderId] = holder;
      const switching = thread("passive-switch-running", {
        worktreePath: "/wt/codeship-switch",
        tags: ["delegate:general"],
      });
      const [switchingId] = switching;
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({
          projectId: TARGET_PROJECT_ID,
          wakeThreadId: switchingId,
          wakeLeavesPassiveIntent: true,
        }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, switching]),
            activeWorkspaces: turning([switching]),
            worktrees: [
              {
                threadId: holderId,
                projectId: TARGET_PROJECT_ID,
                revision: "initial",
                wakeReason: null,
              },
            ],
            options: { limit: 1 },
          }).pipe(
            Layer.provide(
              Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
                read: () => Effect.succeed("unmerged commits"),
              }),
            ),
          ),
        ),
      );
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect("adds no slot for children joining a unit from clones its repository answers to", () =>
    Effect.gen(function* () {
      // Children of one landing chat join it from a fork-only and an upstream-only clone: only the
      // landing chat lands, so the unit keeps its one slot in each.
      const lander = thread("alias-lander", { worktreePath: "/wt/codeship-lander" });
      const [landerId] = lander;
      const running = [1, 2, 3].map((index) =>
        thread(`alias-running-${index}`, {
          worktreePath: `/wt/codeship-r${index}`,
          parent: landerId,
        }),
      );
      const forkChild = thread("alias-fork-child", {
        worktreePath: "/wt/fork-only-c",
        parent: landerId,
      });
      const upstreamChild = thread("alias-upstream-child", {
        worktreePath: "/wt/upstream-only-c",
        parent: landerId,
      });
      const layer = makeAdmissionLayer({
        threads: new Map([lander, ...running, forkChild, upstreamChild]),
        activeWorkspaces: turning([lander, ...running]),
        options: { limit: 2 },
      });
      const result = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: forkChild[0] },
          () =>
            admission.withReservation(
              { projectId: TARGET_PROJECT_ID, wakeThreadId: upstreamChild[0] },
              () =>
                admission.check({
                  projectId: TARGET_PROJECT_ID,
                  checkoutPath: "/wt/upstream-only-x",
                }),
            ),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(result.admitted && result.value.admitted);
      if (result.admitted && result.value.admitted) assert.isTrue(result.value.value.allowed);
    }),
  );

  it.effect("counts a child starting in another repository as a seat of its unit", () =>
    Effect.gen(function* () {
      const lander = thread("unit-seat-lander");
      const [landerId] = lander;
      const running = [1, 2].map((index) =>
        thread(`unit-seat-running-${index}`, { parent: landerId }),
      );
      const moving = thread("unit-seat-moving", { parent: landerId });
      const joining = thread("unit-seat-joining", { parent: landerId });
      const layer = makeAdmissionLayer({
        threads: new Map([lander, ...running, moving, joining]),
        activeWorkspaces: turning([lander, ...running]),
        options: { limit: 3 },
        // The landing chat and its two running children take 3 of 4 seats.
      }).pipe(Layer.provide(gateSettings("enforce", 4)));
      const result = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation(
          {
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: moving[0],
            checkoutPath: "/wt/other-move",
          },
          () =>
            admission.withReservation(
              { projectId: TARGET_PROJECT_ID, wakeThreadId: joining[0] },
              () => Effect.void,
            ),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(result.admitted);
      if (result.admitted) assert.isFalse(result.value.admitted);
    }),
  );

  const unmergedWorktrees = (threadIds: ReadonlyArray<ThreadId>) =>
    threadIds.map((threadId) => ({
      threadId,
      projectId: TARGET_PROJECT_ID,
      revision: "initial",
      wakeReason: null,
    }));
  const everyWorktreeUnmerged = Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
    read: () => Effect.succeed("unmerged commits"),
  });

  it.effect("counts idle holders against a running chat taking a slot under another alias", () =>
    Effect.gen(function* () {
      // The runner holds a slot under the fork key only; the landing checkout answers to the
      // upstream key too, where an idle holder already has the only slot.
      const holder = thread("alias-idle-holder", { worktreePath: "/wt/upstream-only-held" });
      const runner = thread("alias-runner-lands-both");
      const [runnerId] = runner;
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({
          projectId: TARGET_PROJECT_ID,
          wakeThreadId: runnerId,
          checkoutPath: "/wt/codeship-land",
          scheduledPurpose: "slot_move",
        }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, runner]),
            activeWorkspaces: turning([runner]),
            turnCommands: [{ threadId: runnerId, cwd: "/wt/fork-only-run" }],
            worktrees: unmergedWorktrees([holder[0]]),
            options: { limit: 1 },
          }).pipe(Layer.provide(everyWorktreeUnmerged)),
        ),
      );
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect("counts a child still joining a unit counted only in another repository", () =>
    Effect.gen(function* () {
      // The landing chat is idle here; its only running child works in another repository, so
      // the unit shares no running slot here with the child still joining it.
      const lander = thread("elsewhere-lander", { worktreePath: "/wt/codeship-lander" });
      const [landerId] = lander;
      const away = thread("elsewhere-running-child", { parent: landerId });
      const joining = thread("elsewhere-joining-child", {
        worktreePath: "/wt/codeship-joining",
        parent: landerId,
      });
      const idle = thread("elsewhere-idle", { worktreePath: "/wt/codeship-idle" });
      const layer = makeAdmissionLayer({
        threads: new Map([lander, away, joining, idle]),
        activeWorkspaces: turning([away]),
        turnCommands: [{ threadId: away[0], cwd: "/wt/other-away" }],
        worktrees: unmergedWorktrees([landerId, joining[0], idle[0]]),
        options: { limit: 1 },
      }).pipe(Layer.provide(everyWorktreeUnmerged));
      const result = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation({ projectId: TARGET_PROJECT_ID, wakeThreadId: joining[0] }, () =>
          admission.withReservation(
            { projectId: TARGET_PROJECT_ID, wakeThreadId: idle[0] },
            () => Effect.void,
          ),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(result.admitted);
      if (result.admitted) assert.isFalse(result.value.admitted);
    }),
  );

  it.effect("counts idle holders against a child joining a unit counted under one alias", () =>
    Effect.gen(function* () {
      // The landing chat works in a fork-only clone; its child works in a checkout that answers
      // to the upstream key too, where an idle holder already has the only slot.
      const holder = thread("alias-unit-idle-holder", { worktreePath: "/wt/upstream-only-held" });
      const lander = thread("alias-unit-lander");
      const [landerId] = lander;
      const child = thread("alias-unit-child", {
        worktreePath: "/wt/codeship-child",
        parent: landerId,
      });
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: child[0] }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, lander, child]),
            activeWorkspaces: turning([lander]),
            turnCommands: [{ threadId: landerId, cwd: "/wt/fork-only-land" }],
            worktrees: unmergedWorktrees([holder[0]]),
            options: { limit: 1 },
          }).pipe(
            Layer.provide(
              Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
                read: ({ threadId }) =>
                  Effect.succeed(threadId === holder[0] ? "unmerged commits" : null),
              }),
            ),
          ),
        ),
      );
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect("leaves an idle holder's seat free for a drain without a repository", () =>
    Effect.gen(function* () {
      // With no repository there is no key it could hold a slot under, so it holds none.
      const holder = thread("no-repo-idle-holder", { worktreePath: "/wt/codeship-held" });
      const woken = thread("no-repo-woken", { projectId: NONGIT_PROJECT_ID });
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({
          projectId: NONGIT_PROJECT_ID,
          wakeThreadId: woken[0],
          scheduledPurpose: "drain",
        }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, woken]),
            worktrees: unmergedWorktrees([holder[0]]),
          }).pipe(Layer.provide(everyWorktreeUnmerged), Layer.provide(gateSettings("enforce", 1))),
        ),
      );
      assert.isTrue(decision.allowed);
      assert.equal(decision.activeCount, 0);
    }),
  );

  it.effect("holds only the seats a wake adds while it starts in shadow mode", () =>
    Effect.gen(function* () {
      const lander = thread("shadow-lander");
      const [landerId] = lander;
      const moving = thread("shadow-moving-child", { parent: landerId });
      const [movingId] = moving;
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({
        threads: new Map([lander, moving]),
        activeWorkspaces: turning([lander]),
        blocked: new Set([landerId]),
      }).pipe(
        Layer.provide(gateSettings("shadow", 4)),
        Layer.provide(
          Layer.succeed(AdmissionJournal.AdmissionJournal, {
            recent: Effect.succeed([]),
            record: (decision) =>
              Effect.sync(() => void records.push(decision as Record<string, unknown>)),
          }),
        ),
      );
      const woken = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation(
          {
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: movingId,
            checkoutPath: "/wt/other-move",
            scheduledPurpose: "slot_move",
          },
          () => admission.check({ projectId: OTHER_PROJECT_ID }),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(woken.admitted);
      // The waiting landing chat's seat, which its starting child runs in.
      assert.equal(records.at(-1)?.occupied, 1);
    }),
  );

  it.effect("keys requests apart for checkouts of one repository with different keys", () =>
    Effect.gen(function* () {
      const [both, forkOnly] = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        return yield* Effect.all([
          admission.repositoryOf({ projectId: TARGET_PROJECT_ID, checkoutPath: "/wt/codeship-x" }),
          admission.repositoryOf({ projectId: TARGET_PROJECT_ID, checkoutPath: "/wt/fork-only" }),
        ]);
      }).pipe(Effect.provide(makeAdmissionLayer({})));
      assert.notEqual(both, forkOnly);
    }),
  );

  it.effect(
    "joins a parent's unit only when the child lives in the parent's repository and the parent works there",
    () =>
      Effect.gen(function* () {
        const parent = thread("project-root-parent");
        const [parentId] = parent;
        const landsOther = {
          parentThreadId: parentId,
          taskId: NodeId.make("cmd:other-land"),
          threadTitle: "lands other",
          threadClosed: null,
          label: null,
          command: "node tools/land-main.mjs",
          cwd: "/wt/other-checkout",
        };
        const sharedSlots = (
          openCommands: ReadonlyArray<ProjectionOpenCommandTask>,
          turnCommands: ReadonlyArray<ProjectionTurnCommandCheckout> = [],
        ) =>
          Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            const shared = (checkoutPath?: string) =>
              admission
                .check({
                  projectId: TARGET_PROJECT_ID,
                  delegatingThreadId: parentId,
                  ...(checkoutPath === undefined ? {} : { checkoutPath }),
                })
                .pipe(Effect.map((decision) => decision.joinsUnitOf));
            return {
              projectRoot: yield* shared(),
              otherCheckout: yield* shared("/wt/other-checkout"),
            };
          }).pipe(
            Effect.provide(
              makeAdmissionLayer({
                threads: new Map([parent]),
                activeWorkspaces: turning([parent]),
                openCommands,
                turnCommands,
              }),
            ),
          );
        assert.deepEqual(yield* sharedSlots([]), {
          projectRoot: parentId,
          otherCheckout: undefined,
        });
        // Its turn working only in another repository, the parent holds no slot of its own to share.
        const landsOtherInTurn = [{ threadId: parentId, cwd: landsOther.cwd }];
        assert.deepEqual(yield* sharedSlots([landsOther], landsOtherInTurn), {
          projectRoot: undefined,
          otherCheckout: undefined,
        });
      }),
  );
});

describe("RepoConcurrencyAdmission agrees with the counting read", () => {
  // Deterministic, so a failing seed reproduces.
  const prng = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const CHECKOUTS = [
    null,
    "/wt/codeship-a",
    "/wt/codeship-b",
    "/wt/fork-only-a",
    "/wt/upstream-only-a",
    "/wt/other-a",
  ] as const;
  const COMMAND_CHECKOUTS = CHECKOUTS.filter((checkout) => checkout !== null);

  it.effect.each(Array.from({ length: 150 }, (_, seed) => seed))(
    "never admits a start that takes a repository past its cap (seed %i)",
    (seed) =>
      Effect.gen(function* () {
        const random = prng(seed);
        const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)]!;
        const limit = 1 + Math.floor(random() * 2);
        const threads = new Map<ThreadId, OrchestrationV2AppThread>();
        const activeWorkspaces: Array<ActiveTurnWorkspace> = [];
        const openCommands: Array<ProjectionOpenCommandTask> = [];
        const turnCommands: Array<ProjectionTurnCommandCheckout> = [];
        const worktrees: Array<{
          threadId: ThreadId;
          projectId: ProjectId;
          revision: string;
          wakeReason: null;
        }> = [];
        const landed = new Set<ThreadId>();
        const deps = Layer.mergeAll(
          makeAdmissionDependencies({
            threads,
            activeWorkspaces,
            openCommands,
            turnCommands,
            worktrees,
          }),
          Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
            read: ({ threadId }) =>
              Effect.succeed(landed.has(threadId) ? null : "unmerged commits"),
          }),
        );
        const layer = Layer.merge(
          deps,
          RepoConcurrencyAdmission.layerLive({ limit }).pipe(Layer.provide(deps)),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const projections = yield* ProjectionStoreV2;
          const projects = yield* ProjectService.ProjectService;
          const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
          const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
          const hostResources = yield* HostResources.HostResources;
          const worktreeCapacity = yield* RepoWorktreeCapacity.RepoWorktreeCapacity;
          const turning = () => new Set(activeWorkspaces.map(({ threadId }) => threadId));
          const startTurn = (threadId: ThreadId) =>
            Effect.sync(() => {
              const thread = threads.get(threadId)!;
              landed.delete(threadId);
              activeWorkspaces.push({
                threadId,
                projectId: thread.projectId,
                worktreePath: thread.worktreePath ?? null,
              });
            });
          const endTurn = (threadId: ThreadId) => {
            activeWorkspaces.splice(
              activeWorkspaces.findIndex((entry) => entry.threadId === threadId),
              1,
            );
            for (let index = turnCommands.length - 1; index >= 0; index--) {
              if (turnCommands[index]!.threadId === threadId) turnCommands.splice(index, 1);
            }
            const thread = threads.get(threadId)!;
            if (thread.worktreePath != null && !worktrees.some((w) => w.threadId === threadId)) {
              worktrees.push({
                threadId,
                projectId: thread.projectId,
                revision: "initial",
                wakeReason: null,
              });
            }
          };
          const addThread = (name: string, checkoutPath: string | null, parent?: ThreadId) => {
            const id = ThreadId.make(`thread:${seed}-${name}`);
            threads.set(id, {
              id,
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
              worktreePath: checkoutPath,
              lineage: {
                rootThreadId: parent === undefined ? id : threads.get(parent)!.lineage.rootThreadId,
                parentThreadId: parent ?? null,
                relationshipToParent: parent === undefined ? null : "subagent",
              },
            } as unknown as OrchestrationV2AppThread);
            return id;
          };
          const countsOverCap = Effect.gen(function* () {
            const { capacity } = yield* MachinePlacement.readLocalCapacityWithUnits({
              hostResources: Option.some(hostResources),
              memoryAdmission,
              projections: Option.some(projections),
              projects,
              readRepositoryIdentity: enrichment.readRepositoryIdentity,
              worktreeCapacity,
            }).pipe(withIsolatedMachineChecks);
            return Object.entries(capacity.activeImplementationThreadsByRepo ?? {}).filter(
              ([, count]) => count > limit,
            );
          });

          interface Attempt {
            readonly what: string;
            readonly input: RepoConcurrencyAdmission.RepoConcurrencyCheckInput;
            readonly commit: Effect.Effect<void>;
            readonly woken?: ThreadId;
          }
          // Either changes the fixture at once, or returns a start to admit.
          const nextAttempt = (name: string, busy?: ThreadId): Attempt | undefined => {
            const live = turning();
            const idle = [...threads.keys()].filter((id) => !live.has(id) && id !== busy);
            const roots = [...live].filter((id) => threads.get(id)!.worktreePath == null);
            const parentOf = (id: ThreadId) => threads.get(id)!.lineage.parentThreadId;
            // Children of one landing unit starting together are where its shared slot overflows.
            const siblings =
              busy === undefined || parentOf(busy) === null
                ? []
                : idle.filter((id) => parentOf(id) === parentOf(busy));
            if (siblings.length > 0 && random() < 0.6) {
              const woken = pick(siblings);
              return {
                what: `wake sibling ${woken}`,
                input: { projectId: TARGET_PROJECT_ID, wakeThreadId: woken },
                commit: startTurn(woken),
                woken,
              };
            }
            const roll = random();
            if (roll < 0.2 && live.size > 0) {
              endTurn(pick([...live]));
              return undefined;
            }
            if (roll < 0.3 && worktrees.length > 0) {
              landed.add(pick(worktrees).threadId);
              return undefined;
            }
            if (roll < 0.33 && openCommands.length > 0) {
              openCommands.splice(Math.floor(random() * openCommands.length), 1);
              return undefined;
            }
            if (roll < 0.43 && roots.length > 0) {
              // A root chat's command in a repository it may not be counted under yet, admitted
              // as CommandRunner admits it.
              const root = pick(roots);
              const cwd = pick(COMMAND_CHECKOUTS);
              return {
                what: `${root} runs a command in ${cwd}`,
                input: {
                  projectId: TARGET_PROJECT_ID,
                  wakeThreadId: root,
                  checkoutPath: cwd,
                  scheduledPurpose: "slot_move",
                },
                commit: Effect.sync(() => {
                  openCommands.push({
                    parentThreadId: root,
                    taskId: NodeId.make(`cmd:${seed}-${name}`),
                    threadTitle: root,
                    threadClosed: null,
                    label: null,
                    command: "npm test",
                    cwd,
                  });
                  turnCommands.push({ threadId: root, cwd });
                }),
              };
            }
            if (roll < 0.75 && idle.length > 0) {
              const woken = pick(idle);
              return {
                what: `wake ${woken}`,
                input: { projectId: TARGET_PROJECT_ID, wakeThreadId: woken },
                commit: startTurn(woken),
                woken,
              };
            }
            // Mostly under a landing chat, so units fill up past the children they share a slot with.
            const heads = [...threads.keys()].filter((id) => parentOf(id) === null);
            const parent =
              heads.length > 0 && random() < 0.75
                ? pick(random() < 0.8 ? heads : [...threads.keys()])
                : undefined;
            const placement = random();
            const checkoutPath =
              parent !== undefined && placement < 0.4
                ? (threads.get(parent)!.worktreePath ?? null)
                : placement < 0.7
                  ? `/wt/codeship-${seed}-${name}`
                  : pick(CHECKOUTS);
            return {
              what: `start at ${checkoutPath ?? "root"} under ${parent ?? "nobody"}`,
              input: {
                projectId: TARGET_PROJECT_ID,
                ...(parent === undefined ? {} : { delegatingThreadId: parent }),
                ...(checkoutPath === null ? {} : { checkoutPath }),
              },
              commit: Effect.suspend(() => startTurn(addThread(name, checkoutPath, parent))),
            };
          };

          for (let step = 0; step < 30; step++) {
            const first = nextAttempt(`${step}`);
            if (first === undefined) continue;
            // Mostly a second start is admitted while the first still holds its reservation.
            const second = random() < 0.7 ? nextAttempt(`${step}b`, first.woken) : undefined;
            const what = second === undefined ? first.what : `${first.what}, then ${second.what}`;
            yield* admission.withReservation(first.input, () =>
              (second === undefined
                ? Effect.void
                : admission.withReservation(second.input, () => second.commit)
              ).pipe(Effect.andThen(first.commit)),
            );
            assert.deepEqual(yield* countsOverCap, [], `seed ${seed} step ${step}: ${what}`);
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("RepoConcurrencyAdmission.peerSlotsForKeys", () => {
  const KEYS = ["github.com/gigazoro/codeship", "github.com/pingdotgg/t3code"];
  const holder = (name: string) => ({
    threadId: ThreadId.make(`thread:${name}`),
    title: name,
    worktreePath: null,
    createdAt: "",
    reason: "active turn",
  });

  it("counts a peer's holders under different keys of one repository apart", () => {
    const slots = RepoConcurrencyAdmission.peerSlotsForKeys(
      { [KEYS[0]!]: 1, [KEYS[1]!]: 1 },
      { [KEYS[0]!]: [holder("fork-only")], [KEYS[1]!]: [holder("upstream-only")] },
      KEYS,
    );
    assert.equal(slots, 2);
  });

  it("counts a peer's holder under both keys of one repository once", () => {
    const both = holder("both-keys");
    const slots = RepoConcurrencyAdmission.peerSlotsForKeys(
      { [KEYS[0]!]: 1, [KEYS[1]!]: 1 },
      { [KEYS[0]!]: [both], [KEYS[1]!]: [both] },
      KEYS,
    );
    assert.equal(slots, 1);
  });
});

describe("RepoConcurrencyAdmission.seatShares", () => {
  it.effect("skips a stale seat-share probe after the link has been removed", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let linked = true;
      let calls = 0;
      const layer = makeAdmissionLayer({
        onPeerList: () =>
          linked
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as([makeLink(PEER_B_ID)]),
              )
            : Effect.succeed([]),
        onPeerCall: () =>
          Effect.sync(() => {
            calls++;
            return {};
          }),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const first = yield* admission.seatShares!.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        linked = false;
        yield* admission.seatShares!;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        assert.equal(calls, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reads each machine's taken seats over its own seat limit and journals nothing", () =>
    Effect.gen(function* () {
      const layer = makeAdmissionLayer({
        peerLinks: [makeLink(PEER_A_ID), makeLink(PEER_B_ID)],
        onPeerCall: (environmentId) =>
          Effect.succeed({
            capacity:
              environmentId === PEER_A_ID
                ? {
                    activeImplementationThreadsByRepo: {},
                    implementationBudget: { limit: 9 },
                    occupiedImplementationSeats: 3,
                  }
                : // A version that publishes no seats is left out.
                  { activeImplementationThreadsByRepo: {} },
          }),
      }).pipe(Layer.provide(gateSettings("enforce", 1)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const shares = yield* admission.seatShares!;
        assert.equal(shares.here, 0);
        assert.deepEqual([...shares.peers], [[PEER_A_ID, 3 / 9]]);
        assert.deepEqual(yield* admission.recentDecisions!, []);
      }).pipe(Effect.provide(layer));
    }),
  );
});

describe("RepoConcurrencyAdmission releases submitted work (AB#13616)", () => {
  const HEAD = "a".repeat(40);
  const REPO_KEY = REPO_IDENTITY.canonicalKey;

  const pullRequest = (
    snapshot: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> = {},
  ): ThreadPullRequestLink =>
    ({
      host: "github.com",
      repository: "GigaZoro/CodeShip",
      number: 7,
      url: "https://github.com/GigaZoro/CodeShip/pull/7",
      source: "created",
      linkedAt: "2026-12-19T00:00:00Z",
      snapshot: {
        state: "open",
        title: "Submitted change",
        headBranch: "topic",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: "2026-12-19T00:00:00Z",
        ...snapshot,
      },
      stack: null,
      watch: {
        startedAt: "2026-12-19T00:00:00Z",
        headSha: HEAD,
        failedChecks: [],
        passedChecks: [],
        passed: false,
        remarksThrough: "2026-12-19T00:00:00Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      },
    }) as ThreadPullRequestLink;

  const makeFixture = (
    names: ReadonlyArray<string>,
    link: ThreadPullRequestLink = pullRequest(),
    wakeReason: "watched pull request" | null = "watched pull request",
  ) => {
    const threads = new Map<ThreadId, OrchestrationV2AppThread>();
    const ids = names.map((name, index) => {
      const id = ThreadId.make(`thread:${name}`);
      threads.set(id, {
        id,
        title: name,
        projectId: TARGET_PROJECT_ID,
        worktreePath: `/wt/codeship-${name}`,
        interactionMode: "default",
        archivedAt: null,
        createdAt: DateTime.makeUnsafe(`2026-12-19T0${index}:00:00Z`),
        pullRequests: [link],
      } as unknown as OrchestrationV2AppThread);
      return id;
    });
    const worktrees = ids.map((threadId) => ({
      threadId,
      projectId: TARGET_PROJECT_ID,
      revision: "submitted",
      wakeReason,
    }));
    const activeWorkspaces: Array<ActiveTurnWorkspace> = [];
    const openCommands: Array<ProjectionOpenCommandTask> = [];
    const startTurn = (threadId: ThreadId) =>
      activeWorkspaces.push({
        threadId,
        projectId: TARGET_PROJECT_ID,
        worktreePath: threads.get(threadId)!.worktreePath,
      });
    // Every checkout has unmerged commits; a clean one at HEAD is the pull request's head.
    const git = { head: HEAD, dirty: false, defaultBranch: "main" as string | null, broken: false };
    const worktreeCapacity = RepoWorktreeCapacity.layer.pipe(
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          unmergedWork: () =>
            Effect.sync(() => ({
              refName: "topic",
              changedFileCount: git.dirty ? 1 : 0,
              unmergedCommitCount: 1,
            })),
          resolveCommit: () =>
            git.broken ? Effect.die("git failed") : Effect.sync(() => ({ commitSha: git.head })),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.sync(() => git.defaultBranch),
        }),
      ),
    );
    const deps = Layer.merge(
      makeAdmissionDependencies({ threads, worktrees, activeWorkspaces, openCommands }),
      worktreeCapacity,
    );
    return { ids, threads, worktrees, activeWorkspaces, openCommands, startTurn, git, deps };
  };

  const provideFixture = (
    deps: ReturnType<typeof makeFixture>["deps"],
    env: Record<string, string> = {},
  ) =>
    Effect.provide(
      deps.pipe(Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
    );

  const readCapacity = (extra: Partial<MachinePlacement.ReadLocalCapacityDeps> = {}) =>
    Effect.gen(function* () {
      return yield* MachinePlacement.readLocalCapacityWithUnits({
        hostResources: Option.some(yield* HostResources.HostResources),
        memoryAdmission: yield* MemoryAdmission.MemoryAdmission,
        projections: Option.some(yield* ProjectionStoreV2),
        projects: yield* ProjectService.ProjectService,
        readRepositoryIdentity: (yield* ProjectEnrichmentService.ProjectEnrichmentService)
          .readRepositoryIdentity,
        worktreeCapacity: yield* RepoWorktreeCapacity.RepoWorktreeCapacity,
        ...extra,
      }).pipe(withIsolatedMachineChecks);
    });

  const holders = (extra?: Partial<MachinePlacement.ReadLocalCapacityDeps>) =>
    readCapacity(extra).pipe(
      Effect.map(({ capacity }) =>
        (capacity.implementationSlotHoldersByRepo?.[REPO_KEY] ?? []).map(({ title, reason }) => [
          title,
          reason,
        ]),
      ),
    );

  const counted = (extra?: Partial<MachinePlacement.ReadLocalCapacityDeps>) =>
    readCapacity(extra).pipe(
      Effect.map(({ capacity }) => [
        capacity.activeImplementationThreadsByRepo?.[REPO_KEY] ?? 0,
        capacity.occupiedImplementationSeats,
      ]),
    );

  it.effect("a submitted chat waiting for its command's delivery holds no slot and no seat", () =>
    Effect.gen(function* () {
      const fixture = makeFixture(["submitted"]);
      fixture.openCommands.push({
        parentThreadId: fixture.ids[0]!,
        taskId: NodeId.make("node:finished"),
        threadTitle: "Submitted change",
        threadClosed: null,
        label: null,
        command: "vp test run",
        cwd: "/wt/codeship-submitted",
        processFinished: true,
      });
      yield* Effect.gen(function* () {
        assert.deepEqual(yield* counted(), [0, 0]);
        fixture.startTurn(fixture.ids[0]!);
        assert.deepEqual(yield* counted(), [1, 1]);
      }).pipe(provideFixture(fixture.deps));
    }),
  );

  // Rework keeps the repository slot. It occupies the machine only while it runs.
  const checkRework = Effect.fnUntraced(function* (fixture: ReturnType<typeof makeFixture>) {
    assert.deepEqual(yield* counted(), [1, 0]);
    fixture.startTurn(fixture.ids[0]!);
    assert.deepEqual(yield* counted(), [1, 1]);
    fixture.activeWorkspaces.pop();
  });

  it.effect(
    "a submitted thread regains its slot on a turn, an uncommitted change or a HEAD move",
    () =>
      Effect.gen(function* () {
        const fixture = makeFixture(["submitted"]);
        const [threadId] = fixture.ids;
        const worktree = fixture.worktrees[0]!;
        yield* Effect.gen(function* () {
          assert.deepEqual(yield* counted(), [0, 0]);

          fixture.startTurn(threadId!);
          assert.deepEqual(yield* counted(), [1, 1]);
          fixture.activeWorkspaces.length = 0;

          fixture.worktrees[0] = { ...worktree, revision: "uncommitted" };
          fixture.git.dirty = true;
          yield* checkRework(fixture);

          fixture.worktrees[0] = { ...worktree, revision: "moved" };
          fixture.git.dirty = false;
          fixture.git.head = "c".repeat(40);
          yield* checkRework(fixture);

          fixture.worktrees[0] = { ...worktree, revision: "back at the head" };
          fixture.git.head = HEAD;
          assert.deepEqual(yield* counted(), [0, 0]);
        }).pipe(provideFixture(fixture.deps));
      }),
  );

  it.effect.each([
    ["into another branch", { baseBranch: "stack-base" }],
    ["in draft", { isDraft: true }],
    ["sent back", { reviewDecision: "changes-requested" }],
    ["with failing checks", { checksState: "failing" }],
    ["with conflicts", { mergeability: "conflicting" }],
    ["needing a rebase", { rebaseRequired: true }],
    ["merged", { state: "merged" }],
  ] as const)("a pull request %s keeps its slot", ([, snapshot]) =>
    Effect.gen(function* () {
      const fixture = makeFixture(["kept"], pullRequest(snapshot));
      yield* checkRework(fixture).pipe(provideFixture(fixture.deps));
    }),
  );

  it.effect.each([
    ["whose remote names no default branch", { defaultBranch: null }],
    ["whose git check fails", { broken: true }],
  ] as const)("a submitted checkout %s keeps its slot", ([, git]) =>
    Effect.gen(function* () {
      const fixture = makeFixture(["unchecked"]);
      Object.assign(fixture.git, git);
      yield* checkRework(fixture).pipe(provideFixture(fixture.deps));
    }),
  );

  it.effect(
    "releases at most T3CODE_SUBMITTED_RELEASE_LIMIT submitted threads per repository, oldest first, and the repository cap by default",
    () =>
      Effect.gen(function* () {
        const fixture = makeFixture(["oldest", "middle", "newest"]);
        yield* Effect.gen(function* () {
          assert.deepEqual(yield* holders(), [["newest", "watched pull request"]]);
        }).pipe(provideFixture(fixture.deps, { T3CODE_SUBMITTED_RELEASE_LIMIT: "2" }));
        yield* Effect.gen(function* () {
          assert.deepEqual(yield* holders({ repoCap: () => Effect.succeed(1) }), [
            ["middle", "watched pull request"],
            ["newest", "watched pull request"],
          ]);
          assert.deepEqual(yield* holders(), []);
        }).pipe(provideFixture(fixture.deps));
        yield* Effect.gen(function* () {
          assert.deepEqual(yield* counted(), [3, 0]);
          for (const threadId of fixture.ids) fixture.startTurn(threadId);
          assert.deepEqual(yield* counted(), [3, 3]);
        }).pipe(provideFixture(fixture.deps, { T3CODE_SUBMITTED_RELEASE_LIMIT: "0" }));
      }),
  );

  it.effect(
    "a submitted thread with no reason of its own is released, and one over the limit holds as unmerged commits",
    () =>
      Effect.gen(function* () {
        const fixture = makeFixture(["released", "kept"], pullRequest(), null);
        yield* Effect.gen(function* () {
          assert.deepEqual(yield* holders({ repoCap: () => Effect.succeed(1) }), [
            ["kept", RepoWorktreeCapacity.UNMERGED],
          ]);
        }).pipe(provideFixture(fixture.deps));
      }),
  );

  const admissionWith = (
    fixture: ReturnType<typeof makeFixture>,
    mode: "enforce" | "shadow",
    limit: number,
    records: Array<Record<string, unknown>> = [],
  ) =>
    RepoConcurrencyAdmission.layerLive({ limit }).pipe(
      Layer.provide(fixture.deps),
      Layer.provide(
        Layer.succeed(AdmissionJournal.AdmissionJournal, {
          recent: Effect.succeed([]),
          record: (decision) =>
            Effect.sync(() => void records.push(decision as Record<string, unknown>)),
        }),
      ),
      Layer.provide(gateSettings(mode, limit)),
    );

  // The repository is full of idle holders. A woken holder needs just a machine seat.
  it.effect.each(["shadow", "enforce"] as const)(
    "a submitted thread woken for rework in %s mode continues in its slot, not behind the work its release let in",
    (mode) =>
      Effect.gen(function* () {
        const fixture = makeFixture(["rework", "parked-1", "parked-2"]);
        const [rework, ...parked] = fixture.ids;
        // Pull requests into another branch keep their repository slots.
        for (const id of parked) {
          fixture.threads.set(id!, {
            ...fixture.threads.get(id!)!,
            pullRequests: [pullRequest({ baseBranch: "stack-base" })],
          });
        }
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const decision = yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: rework!,
          });
          assert.isTrue(decision.allowed);
        }).pipe(Effect.provide(admissionWith(fixture, mode, 2)));
      }),
  );

  it.effect("the woken thread leaves its release to the next submitted thread", () =>
    Effect.gen(function* () {
      const fixture = makeFixture(["woken", "next"]);
      yield* Effect.gen(function* () {
        const { capacity } = yield* readCapacity({
          wakeThreadId: fixture.ids[0],
          repoCap: () => Effect.succeed(1),
        });
        assert.deepEqual(capacity.implementationSlotHoldersByRepo?.[REPO_KEY] ?? [], []);
      }).pipe(provideFixture(fixture.deps));
    }),
  );

  it.effect("journals how many submitted threads a decision released", () =>
    Effect.gen(function* () {
      const fixture = makeFixture(["journaled-1", "journaled-2"]);
      const records: Array<Record<string, unknown>> = [];
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const decision = yield* admission.check({ projectId: TARGET_PROJECT_ID });
        assert.deepEqual(
          [decision.activeCount, records.map((record) => record.submittedReleased)],
          [0, [2]],
        );
      }).pipe(Effect.provide(admissionWith(fixture, "enforce", 4, records)));
    }),
  );
});
