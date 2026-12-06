import { assert, describe, it } from "@effect/vitest";
import { countWaitForTurn } from "@t3tools/shared/landingMetrics";
import { EnvironmentId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  type ActiveTurnWorkspace,
  type ProjectionOpenCommandTask,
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
import * as RepoConcurrencyAdmission from "./RepoConcurrencyAdmission.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
import * as AdmissionJournal from "./AdmissionJournal.ts";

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

function makeAdmissionDependencies(input: {
  readonly activeWorkspaces?: ReadonlyArray<ActiveTurnWorkspace>;
  readonly afterActiveTurnWorkspaces?: Effect.Effect<void>;
  readonly openCommands?: ReadonlyArray<ProjectionOpenCommandTask>;
  readonly turnCommands?: ReadonlyArray<ProjectionTurnCommandCheckout>;
  readonly worktrees?: Effect.Success<
    ReturnType<ProjectionStoreV2["Service"]["getRepoCapacityWorktrees"]>
  >;
  readonly threads?: ReadonlyMap<ThreadId, OrchestrationV2AppThread>;
  readonly awaitingLanding?: ReadonlyArray<ThreadId>;
  readonly drainSenders?: ReadonlyArray<ThreadId>;
  readonly peerLinks?: ReadonlyArray<PeerLinkSummary>;
  readonly onPeerList?: () => Effect.Effect<ReadonlyArray<PeerLinkSummary>>;
  readonly peerLinksEnabled?: boolean;
  readonly onPeerCall?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
  readonly onPeerCallIfAvailable?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<Option.Option<unknown>, OrchestratorMcpFailure>;
}) {
  const projectsMap = new Map<ProjectId, Project>([
    [TARGET_PROJECT_ID, makeProject(TARGET_PROJECT_ID, REPO_IDENTITY)],
    [OTHER_PROJECT_ID, makeProject(OTHER_PROJECT_ID, OTHER_REPO_IDENTITY)],
    [NONGIT_PROJECT_ID, makeProject(NONGIT_PROJECT_ID, null)],
  ]);
  const threads = input.threads ?? new Map<ThreadId, OrchestrationV2AppThread>();
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
    MemoryAdmission.layerTest(),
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
      getRepoCapacityWorktrees: () => Effect.succeed(input.worktrees ?? []),
      getThreadsAwaitingLanding: Effect.succeed(input.awaitingLanding ?? []),
      hasDrainSender: (threadIds) =>
        Effect.succeed(threadIds.some((id) => input.drainSenders?.includes(id) === true)),
      getThread: (threadId) => {
        const found = threads.get(threadId);
        return found === undefined
          ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
          : Effect.succeed(found);
      },
    }),
    Layer.mock(PeerLinks.PeerLinks)({
      enabled: Effect.succeed(input.peerLinksEnabled ?? true),
      list: Effect.suspend(() => input.onPeerList?.() ?? Effect.succeed(input.peerLinks ?? [])),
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

function makeAdmissionLayer(input: {
  readonly activeWorkspaces?: ReadonlyArray<ActiveTurnWorkspace>;
  readonly afterActiveTurnWorkspaces?: Effect.Effect<void>;
  readonly openCommands?: ReadonlyArray<ProjectionOpenCommandTask>;
  readonly turnCommands?: ReadonlyArray<ProjectionTurnCommandCheckout>;
  readonly worktrees?: Effect.Success<
    ReturnType<ProjectionStoreV2["Service"]["getRepoCapacityWorktrees"]>
  >;
  readonly threads?: ReadonlyMap<ThreadId, OrchestrationV2AppThread>;
  readonly awaitingLanding?: ReadonlyArray<ThreadId>;
  readonly drainSenders?: ReadonlyArray<ThreadId>;
  readonly peerLinks?: ReadonlyArray<PeerLinkSummary>;
  readonly onPeerList?: () => Effect.Effect<ReadonlyArray<PeerLinkSummary>>;
  readonly peerLinksEnabled?: boolean;
  readonly onPeerCall?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
  readonly onPeerCallIfAvailable?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<Option.Option<unknown>, OrchestratorMcpFailure>;
  readonly options?: RepoConcurrencyAdmission.RepoConcurrencyAdmissionOptions;
}) {
  return RepoConcurrencyAdmission.layerLive(input.options).pipe(
    Layer.provide(makeAdmissionDependencies(input)),
  );
}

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

  it.effect("shadows a full landing buffer and refuses new work when enforcement is enabled", () =>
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
        assert.equal(result.allowed, mode === "shadow");
      }
    }),
  );

  const gateThread = {
    projectId: TARGET_PROJECT_ID,
    interactionMode: "default",
    archivedAt: null,
  } as unknown as OrchestrationV2AppThread;
  const turnIn = (threadId: ThreadId) => ({
    threadId,
    projectId: TARGET_PROJECT_ID,
    worktreePath: `/worktrees/${threadId}`,
  });

  it.effect(
    "hands a one-seat host from a parent to its reviewer and back without overbooking",
    () =>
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
          const competing = admission.check({ projectId: TARGET_PROJECT_ID });
          // The parent waits on its reviewer, which runs beside it on no seat.
          activeWorkspaces.push(turnIn(reviewer));
          const during = yield* competing;
          assert.equal(during.gateFailure, "machine_full");
          assert.equal(during.activeCount, 1);
          // The parent's turn ends; it keeps the seat it will be woken in.
          activeWorkspaces.splice(0, 1);
          assert.equal((yield* competing).activeCount, 1);
          activeWorkspaces.splice(0, 1);
          assert.isFalse((yield* competing).allowed);
          const resumed = yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: parent,
          });
          assert.isTrue(resumed.allowed);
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

  it.effect("journals exempt and repository-less starts too, so every start has a record", () =>
    Effect.gen(function* () {
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({}).pipe(
        Layer.provide(gateSettings("shadow", 0)),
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

  it.effect("passes a full landing buffer only for a reviewer's message to a finished chat", () =>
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
          assert.equal(
            (yield* wake([peer])).gateFailure,
            seats === 0 ? "machine_full" : "landing_buffer_full",
          );
          assert.equal((yield* wake([])).allowed, false);
          // Rework still occupies a machine seat.
          assert.equal((yield* wake([peer, reviewer])).allowed, seats > 0);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("passes a full landing buffer for a linked environment's drain sender only", () =>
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
        assert.equal((yield* wake(false)).gateFailure, "landing_buffer_full");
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

  it.effect("checks live memory for an enforced drain without repository keys", () =>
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
              gateSettings("enforce", 1),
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
            if (environmentId === envTimedOut) return Deferred.await(stalled);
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

  it.effect(
    "keeps a peer's last answered count when its probe later times out, until the reuse window passes or the peer refuses",
    () =>
      Effect.gen(function* () {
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
                ? Deferred.await(stalled)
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
          yield* admission.check({ projectId: TARGET_PROJECT_ID });
          links[0] = makeLink(PEER_A_ID, { label: "Zoro-PC" });
          peer = "stalled";
          const afterRestart = yield* checkWithProbeTimeout;
          assert.equal(afterRestart.activeCount, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "an older concurrent check's late probe outcome or peer listing does not replace a newer one",
    () =>
      Effect.gen(function* () {
        const stalled = yield* Deferred.make<never>();
        const answer = (count: number) =>
          Effect.succeedSome({
            capacity: {
              activeImplementationThreadsByRepo: { "github.com/gigazoro/codeship": count },
            },
          });
        type Probe = Effect.Effect<Option.Option<unknown>, OrchestratorMcpFailure>;
        const probes: Array<() => Probe> = [];
        const lists: Array<() => Effect.Effect<ReadonlyArray<PeerLinkSummary>>> = [];
        const layer = makeAdmissionLayer({
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerList: () => lists.shift()?.() ?? Effect.succeed([makeLink(PEER_A_ID)]),
          onPeerCallIfAvailable: () => probes.shift()?.() ?? Deferred.await(stalled),
        });

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const revoked = Effect.fail(
            new OrchestratorMcpFailure({ code: "capability_denied", message: "revoked" }),
          );
          const countAfterRace = (
            holdOlder: (release: Deferred.Deferred<void>) => void,
            newer: Probe,
          ) =>
            Effect.gen(function* () {
              const releaseOlder = yield* Deferred.make<void>();
              holdOlder(releaseOlder);
              const olderCheck = yield* check.pipe(Effect.forkChild);
              yield* TestClock.adjust(Duration.millis(1));
              probes.push(() => newer);
              yield* check;
              yield* Deferred.succeed(releaseOlder, undefined);
              yield* Fiber.join(olderCheck);
              const fiber = yield* check.pipe(Effect.forkChild);
              yield* TestClock.adjust(Duration.millis(1500));
              return (yield* Fiber.join(fiber)).activeCount;
            });
          const olderProbe = (older: Probe) => (release: Deferred.Deferred<void>) =>
            probes.push(() => Deferred.await(release).pipe(Effect.andThen(older)));
          const olderUnreachableListing = (release: Deferred.Deferred<void>) =>
            lists.push(() =>
              Deferred.await(release).pipe(
                Effect.as([makeLink(PEER_A_ID, { status: "unreachable" })]),
              ),
            );

          assert.equal(yield* countAfterRace(olderProbe(answer(3)), answer(2)), 2);
          assert.equal(yield* countAfterRace(olderProbe(revoked), answer(1)), 1);
          assert.equal(yield* countAfterRace(olderProbe(answer(3)), revoked), 0);
          assert.equal(yield* countAfterRace(olderUnreachableListing, answer(3)), 3);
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
              Effect.succeed({
                refName: "topic",
                changedFileCount: cwd === `/worktrees/${dirty}` ? 1 : 0,
                unmergedCommitCount:
                  cwd === `/worktrees/${unlanded}` ||
                  (cwd === `/worktrees/${merged}` &&
                    remoteDefault?.mergedPullRequestRepositoryKey !==
                      "github.com/gigazoro/codeship")
                    ? 1
                    : 0,
              }).pipe(Effect.delay("100 millis")),
          }),
        ),
      );
      const decision = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = yield* admission
          .check({ projectId: TARGET_PROJECT_ID })
          .pipe(Effect.forkChild);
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
            unmergedWork: () => {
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
            },
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const fiber = yield* admission
          .check({ projectId: TARGET_PROJECT_ID })
          .pipe(Effect.timeoutOption("500 millis"), Effect.forkChild);
        yield* TestClock.adjust("500 millis");
        const decision = yield* Fiber.join(fiber);
        assert.isTrue(Option.isSome(decision));
        if (Option.isSome(decision)) {
          assert.equal(decision.value.activeCount, 1);
          assert.equal(decision.value.breakdown[0]?.holders?.[0]?.reason, "worktree check pending");
        }

        yield* Deferred.succeed(firstCheck, undefined);
        yield* TestClock.adjust("1 millis");
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        assert.equal((yield* check).activeCount, 0);

        worktrees[0] = { ...initial, revision: "after another turn" };
        const pending = yield* check.pipe(Effect.forkChild);
        yield* TestClock.adjust("250 millis");
        const revised = yield* Fiber.join(pending);
        assert.equal(revised.activeCount, 1);
        assert.equal(revised.breakdown[0]?.holders?.[0]?.reason, "worktree check pending");
        yield* Deferred.succeed(secondCheck, undefined);
        yield* TestClock.adjust("1 millis");
        assert.equal((yield* check).breakdown[0]?.holders?.[0]?.reason, "uncommitted work");

        worktrees[0] = { ...initial, revision: "landed in a later turn" };
        const promptCheck = yield* check.pipe(Effect.forkChild);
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
                    env: { [RepoCapTuning.REPO_IMPLEMENTATION_CAP_ENV]: "2" },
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
    "takes the tuned cap and gives the tuner the free check slots of here and answering peers",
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
        const admissionWith = (cap: number) =>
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

        const atDefault = yield* checkTarget.pipe(Effect.provide(admissionWith(4)));
        const tuned = yield* checkTarget.pipe(Effect.provide(admissionWith(5)));

        assert.isFalse(atDefault.allowed);
        assert.isTrue(tuned.allowed);
        assert.equal(tuned.limit, 5);
        // Two local landing slots and three slots on the answering peer.
        assert.deepStrictEqual(
          stepInputs.map((input) => input.fleetFreeCheckSlots),
          [5, 5],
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

          // Wait until f1 is inside its peer probe (holding the per-repo check lock).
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
    "admits 4 landing units of 12 chats, refuses a 5th unit and a 4th child, and refuses a child's land",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const deps = makeAdmissionDependencies(fixture);
        const fullLayer = Layer.merge(
          deps,
          RepoConcurrencyAdmission.layerLive().pipe(Layer.provide(deps)),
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
                    return { id, sharesSlotOf: decision.sharesSlotOf };
                  }),
              );
              return outcome;
            });
          const admitted = (
            outcome: RepoConcurrencyAdmission.RepoConcurrencyReservationResult<{
              readonly id: ThreadId;
              readonly sharesSlotOf: ThreadId | undefined;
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
              assert.equal(child.sharesSlotOf, head);
              children.push(child.id);
            }
          }
          assert.equal(fixture.activeWorkspaces.length, 12);

          const occupancy = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(occupancy.activeCount, 4);

          const fifthUnit = yield* launch("e");
          assert.isFalse(fifthUnit.admitted);
          assert.equal(fifthUnit.decision.activeCount, 4);

          const fourthChildOfA = yield* launch("a-child-3", a);
          assert.isFalse(fourthChildOfA.admitted);

          // A grandchild joins its landing chat's unit, so it is refused once that unit is full.
          const grandchildOfB = yield* launch("b-grandchild", children[3]);
          assert.isFalse(grandchildOfB.admitted);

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

  it.effect("admits concurrent children of one unit only while it has room for them", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const head = fixture.addThread("head");
      fixture.startTurn(head);
      for (const name of ["other-1", "other-2", "other-3"]) {
        fixture.startTurn(fixture.addThread(name));
      }
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer(fixture).pipe(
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
        assert.equal(overflow.decision.activeCount, 4);

        yield* Deferred.succeed(release, undefined);
        for (const fiber of held) {
          assert.isTrue((yield* Fiber.join(fiber)).admitted);
        }
        const afterRelease = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          (decision) => Effect.succeed(decision.sharesSlotOf),
        );
        assert.isTrue(afterRelease.admitted);
        if (afterRelease.admitted) assert.equal(afterRelease.value, head);
        // Three shared children, the refused fourth and the one after release.
        assert.deepEqual(
          records.map((record) => record.sharesSlotOf),
          [head, head, head, undefined, head],
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "counts an in-flight shared child once a 4th child of its unit commits first, so a new unit cannot exceed the cap",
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
        const layer = makeAdmissionLayer(fixture);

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
                return decision.sharesSlotOf;
              }),
          );
          assert.isTrue(fourthChild.admitted);
          if (fourthChild.admitted) assert.isUndefined(fourthChild.value);

          const newUnit = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID },
            () => Effect.void,
          );
          assert.isFalse(newUnit.admitted);
          assert.equal(newUnit.decision.activeCount, 4);

          yield* Deferred.succeed(release, undefined);
          assert.isTrue((yield* Fiber.join(sharedChild)).admitted);
          fixture.startTurn(fixture.addThread("u1-c3", { id: head, relationship: "subagent" }));
          // Four children of one landing chat take two slots.
          const settled = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(settled.activeCount, 4);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "sees a shared child that commits while the projections are read, so its unit is not overfilled",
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
        const layer = makeAdmissionLayer({
          ...fixture,
          afterActiveTurnWorkspaces: Effect.suspend(() => {
            if (!gateArmed) return Effect.void;
            gateArmed = false;
            return Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)));
          }),
        });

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
    } = {},
  ): readonly [ThreadId, OrchestrationV2AppThread] => {
    const id = ThreadId.make(`thread:${name}`);
    return [
      id,
      {
        id,
        projectId: input.projectId ?? TARGET_PROJECT_ID,
        interactionMode: "default",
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
            scheduledPurpose: "drain",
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
            scheduledPurpose: "drain",
          },
          () => admission.check({ projectId: OTHER_PROJECT_ID }),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(woken.admitted);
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
    "shares a parent's slot only when the child lives in the parent's repository and the parent works there",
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
        const sharedSlots = (openCommands: ReadonlyArray<ProjectionOpenCommandTask>) =>
          Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            const shared = (checkoutPath?: string) =>
              admission
                .check({
                  projectId: TARGET_PROJECT_ID,
                  delegatingThreadId: parentId,
                  ...(checkoutPath === undefined ? {} : { checkoutPath }),
                })
                .pipe(Effect.map((decision) => decision.sharesSlotOf));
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
              }),
            ),
          );
        assert.deepEqual(yield* sharedSlots([]), {
          projectRoot: parentId,
          otherCheckout: undefined,
        });
        // Working only in another repository, the parent holds no slot of its own repository to share.
        assert.deepEqual(yield* sharedSlots([landsOther]), {
          projectRoot: undefined,
          otherCheckout: undefined,
        });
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
