import { assert, describe, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AdmissionJournal from "../peer/AdmissionJournal.ts";
import { withIsolatedMachineChecks } from "../peer/MachinePlacement.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoSlotReservations from "../peer/RepoSlotReservations.ts";
import * as RepoWorktreeCapacity from "../peer/RepoWorktreeCapacity.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import { TEST_MACHINE_SEATS } from "../testUtils/machineSeats.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RepoSlotReservationWaker from "./RepoSlotReservationWaker.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const PROJECT = ProjectId.make("project:waker");
const OTHER_PROJECT = ProjectId.make("project:waker-other");
const REQUESTER = ThreadId.make("thread:waker-requester");
const REQUEST: RepoSlotReservations.SlotReservationRequest = {
  requesterThreadId: REQUESTER,
  projectId: PROJECT,
  repositoryKeys: ["github.com/gigazoro/codeship"],
  slots: 1,
  seats: 1,
  scopeKey: "AB#12524",
  createsWorktree: true,
  waitsForSeat: false,
};

const makeHarness = (input: {
  readonly allowed: boolean;
  readonly gateFailure?: "machine_full";
  readonly requester?: "live" | "archived" | "deleted";
}) => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const checked: Array<RepoConcurrencyAdmission.RepoConcurrencyCheckInput> = [];
  const layer = Layer.mergeAll(
    SecureRandom.layerWebCrypto,
    RepoConcurrencyAdmission.layerTest((check) => {
      checked.push(check);
      return Effect.succeed({
        allowed: input.allowed,
        activeCount: 4,
        requestedCount: 1,
        limit: 4,
        repoKey: REQUEST.repositoryKeys[0]!,
        breakdown: [],
        ...(input.gateFailure && { gateFailure: input.gateFailure }),
      });
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: () =>
        Effect.succeed(
          input.requester === "deleted"
            ? null
            : ({
                archivedAt:
                  input.requester === "archived"
                    ? DateTime.makeUnsafe("2026-12-17T00:00:00Z")
                    : null,
              } as OrchestrationV2ThreadShell),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: dispatched.length, storedEvents: [] };
        }),
    }),
  ).pipe(Layer.provideMerge(RepoSlotReservations.layerMemory));
  return { dispatched, checked, layer };
};

const sweepOnce = Effect.gen(function* () {
  const waker = yield* RepoSlotReservationWaker.make;
  yield* waker.sweep();
});

describe("RepoSlotReservationWaker", () => {
  it.effect("wakes the waiting chat once when its repository has a free slot", () => {
    const harness = makeHarness({ allowed: true });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);

      yield* sweepOnce;
      yield* sweepOnce;

      assert.strictEqual(harness.dispatched.length, 1);
      const [wake] = harness.dispatched;
      assert.strictEqual(wake?.type === "message.dispatch" && wake.threadId, REQUESTER);
      assert.match(
        wake?.type === "message.dispatch" ? wake.text : "",
        /AB#12524.*capPriority: "blocker" and scopeKey: "AB#12524"/,
      );
      assert.deepInclude(harness.checked[0], {
        projectId: PROJECT,
        requesterThreadId: REQUESTER,
        assumeActiveThreadId: REQUESTER,
        priority: "blocker",
        scopeKey: "AB#12524",
        createsWorktree: true,
      });
      assert.strictEqual((yield* reservations.list)[0]?.offeredAtMs, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not offer a place taken while checking capacity", () => {
    const harness = makeHarness({ allowed: true });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      yield* reservations.register(REQUEST, 0);

      yield* sweepOnce.pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerTest((check) =>
            reservations
              .take(REQUESTER, PROJECT, REQUEST.scopeKey)
              .pipe(Effect.andThen(admission.check(check))),
          ),
        ),
      );

      assert.deepEqual(harness.dispatched, []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not drop a new registration while expiring the previous one", () => {
    const harness = makeHarness({ allowed: false });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* reservations.register(REQUEST, 0);
      yield* TestClock.adjust(RepoSlotReservations.RESERVATION_LAPSE);
      const nowMs = Duration.toMillis(RepoSlotReservations.RESERVATION_LAPSE);

      yield* sweepOnce.pipe(
        Effect.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (id) =>
              reservations
                .register(REQUEST, nowMs)
                .pipe(Effect.andThen(projections.getThreadShell(id))),
          }),
        ),
      );

      assert.strictEqual((yield* reservations.list)[0]?.sinceMs, nowMs);
      assert.deepEqual(harness.dispatched, []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("leaves the chat asleep while its repository stays full", () => {
    const harness = makeHarness({ allowed: false });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);

      yield* sweepOnce;

      assert.deepEqual(harness.dispatched, []);
      assert.strictEqual((yield* reservations.list).length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("holds a machine seat for a waiting launch only while the machine is full", () => {
    const harness = makeHarness({ allowed: false, gateFailure: "machine_full" });
    const freed = makeHarness({ allowed: false });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);

      yield* sweepOnce;
      const whileFull = (yield* reservations.list)[0]?.waitsForSeat;
      yield* sweepOnce.pipe(
        Effect.provide(freed.layer),
        Effect.provideService(RepoSlotReservations.RepoSlotReservations, reservations),
      );

      assert.isTrue(whileFull);
      assert.isFalse((yield* reservations.list)[0]?.waitsForSeat);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("gives the slot to the next in line once an offer goes untaken", () => {
    const harness = makeHarness({ allowed: true });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);
      yield* sweepOnce;

      yield* TestClock.adjust(RepoSlotReservations.OFFER_HOLD);
      yield* sweepOnce;

      assert.deepEqual(yield* reservations.list, []);
      assert.strictEqual(harness.dispatched.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("tells the chat when its wait lapses without room for the launch", () => {
    const harness = makeHarness({ allowed: false });
    return Effect.gen(function* () {
      const reservations = yield* RepoSlotReservations.RepoSlotReservations;
      yield* reservations.register(REQUEST, 0);

      yield* TestClock.adjust(
        Duration.sum(RepoSlotReservations.RESERVATION_LAPSE, Duration.millis(1)),
      );
      yield* sweepOnce;

      assert.deepEqual(yield* reservations.list, []);
      const [wake] = harness.dispatched;
      assert.match(
        wake?.type === "message.dispatch" ? wake.text : "",
        /lapsed after 24 hours.*capPriority: "blocker" and scopeKey: "AB#12524"/,
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["archived", "deleted"] as const)(
    "drops the reservation of a %s chat without waking it",
    (requester) => {
      const harness = makeHarness({ allowed: true, requester });
      return Effect.gen(function* () {
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;
        yield* reservations.register(REQUEST, 0);

        yield* sweepOnce;

        assert.deepEqual(yield* reservations.list, []);
        assert.deepEqual(harness.dispatched, []);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "drops a stored reservation and wakes its chat when current capacity can no longer fit it",
    () => {
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const layer = Layer.mergeAll(
        SecureRandom.layerWebCrypto,
        RepoConcurrencyAdmission.layerTest(() =>
          Effect.succeed({
            allowed: false,
            activeCount: 1,
            requestedCount: 3,
            limit: 3,
            batchLimit: 2,
            repoKey: REQUEST.repositoryKeys[0]!,
            breakdown: [],
          }),
        ),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({ archivedAt: null } as unknown as OrchestrationV2ThreadShell),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: dispatched.length, storedEvents: [] };
            }),
        }),
      ).pipe(Layer.provideMerge(RepoSlotReservations.layerMemory));
      return Effect.gen(function* () {
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;
        yield* reservations.register(REQUEST, 0);

        yield* sweepOnce;

        assert.deepEqual(yield* reservations.list, []);
        assert.strictEqual(dispatched.length, 1);
        const [wake] = dispatched;
        assert.strictEqual(wake?.type === "message.dispatch" && wake.threadId, REQUESTER);
        assert.match(
          wake?.type === "message.dispatch" ? wake.text : "",
          /no longer fits the current capacity.*Split it into batches of at most 2/,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "assigns distinct wake commandIds and messageIds to two waiting launches of the same chat in one project",
    () => {
      const harness = makeHarness({ allowed: true });
      return Effect.gen(function* () {
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;
        yield* reservations.register({ ...REQUEST, scopeKey: "AB#1" }, 0);
        yield* reservations.register({ ...REQUEST, scopeKey: "AB#2" }, 0);

        yield* sweepOnce;

        assert.strictEqual(harness.dispatched.length, 2);
        const [first, second] = harness.dispatched;
        assert.notStrictEqual(first?.commandId, second?.commandId);
        assert.strictEqual(first?.type, "message.dispatch");
        assert.strictEqual(second?.type, "message.dispatch");
        if (first?.type === "message.dispatch" && second?.type === "message.dispatch") {
          assert.notStrictEqual(first.messageId, second.messageId);
        }
        assert.deepEqual(
          harness.checked.map((check) => check.scopeKey),
          ["AB#1", "AB#2"],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );
});

describe("RepoSlotReservationWaker with real OrchestratorV2", () => {
  const INSTANCE_ID = ProviderInstanceId.make("codex");
  const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "gpt-5.1-codex" };
  const ADAPTER = {
    instanceId: INSTANCE_ID,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed for waker retry tests"),
  } as ProviderAdapter.ProviderAdapterV2["Service"];

  const makeRealOrchestratorHarness = (input: {
    readonly name: string;
    readonly threadId: ThreadId;
    readonly failures: Ref.Ref<number>;
    readonly decision: RepoConcurrencyAdmission.RepoConcurrencyDecision;
  }) =>
    Layer.mergeAll(
      SecureRandom.layerWebCrypto,
      RepoSlotReservations.layerMemory,
      RepoConcurrencyAdmission.layerTest(() => Effect.succeed(input.decision)),
    ).pipe(
      Layer.provideMerge(
        ProviderReplayHarness.layerWithRegistry(
          { name: input.name },
          ProviderAdapterRegistry.layerFromAdapters([ADAPTER]),
          {
            runEffectWorker: false,
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (id, fields, filter) =>
                Ref.modify(input.failures, (left) =>
                  id === input.threadId && left > 0 ? [left === 1, left - 1] : [false, left],
                ).pipe(
                  Effect.flatMap((failing) =>
                    failing
                      ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: id }))
                      : store.getThreadRecords(id, fields, filter),
                  ),
                ),
            }),
          },
        ),
      ),
    );

  const createOpenThread = (threadId: ThreadId) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: PROJECT,
        title: "Blocker requester",
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      }),
    );

  it.effect.each([0, 1, 2, 3, 4])(
    "delivers an offer wake after read #%s fails inside the real orchestrator (including a stored rejected receipt)",
    (failAt) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:waker-real-offer-${failAt}`);
        const failures = yield* Ref.make(0);
        const layer = makeRealOrchestratorHarness({
          name: `waker-real-offer-${failAt}`,
          threadId,
          failures,
          decision: {
            allowed: true,
            activeCount: 1,
            requestedCount: 1,
            limit: 4,
            repoKey: REQUEST.repositoryKeys[0]!,
            breakdown: [],
          },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;
          yield* createOpenThread(threadId);
          yield* reservations.register({ ...REQUEST, requesterThreadId: threadId }, 0);
          const waker = yield* RepoSlotReservationWaker.make;
          yield* Ref.set(failures, failAt);
          for (let sweep = 0; sweep < 5; sweep += 1) {
            yield* waker.sweep();
            yield* TestClock.adjust(Duration.seconds(30));
          }
          const [place] = yield* reservations.list;
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.isDefined(place?.offeredAtMs);
          assert.strictEqual(projection.runs.length, 1);
          assert.strictEqual(projection.messages.length, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["lapsed", "infeasible"] as const)(
    "keeps a %s place when the real orchestrator records a rejected receipt and delivers the wake on the next sweep",
    (ending) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:waker-real-${ending}`);
        const failures = yield* Ref.make(0);
        const layer = makeRealOrchestratorHarness({
          name: `waker-real-${ending}`,
          threadId,
          failures,
          decision: {
            allowed: false,
            activeCount: 1,
            requestedCount: 3,
            limit: 3,
            ...(ending === "infeasible" ? { batchLimit: 2 } : {}),
            repoKey: REQUEST.repositoryKeys[0]!,
            breakdown: [],
          },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;
          yield* createOpenThread(threadId);
          yield* reservations.register({ ...REQUEST, requesterThreadId: threadId }, 0);
          if (ending === "lapsed") {
            yield* TestClock.adjust(
              Duration.sum(RepoSlotReservations.RESERVATION_LAPSE, Duration.millis(1)),
            );
          }
          const waker = yield* RepoSlotReservationWaker.make;

          // Read #2 inside message.dispatch fails and causes OrchestratorV2 to persist a rejected
          // receipt for the base commandId; sweep 1 must keep the place, and sweep 2 must retry
          // with a fresh commandId, deliver the wake, and remove the place.
          yield* Ref.set(failures, 2);
          yield* waker.sweep();
          assert.strictEqual((yield* reservations.list).length, 1);
          assert.strictEqual((yield* orchestrator.getThreadProjection(threadId)).runs.length, 0);

          yield* TestClock.adjust(Duration.seconds(30));
          yield* waker.sweep();
          assert.deepEqual(yield* reservations.list, []);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(projection.runs.length, 1);
          assert.match(
            projection.messages[0]?.text ?? "",
            ending === "lapsed" ? /lapsed after 24 hours/ : /Split it into batches of at most 2/,
          );
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("RepoSlotReservationWaker with live RepoConcurrencyAdmission", () => {
  const GIB = 1024 ** 3;
  const REPO_IDENTITY: RepositoryIdentity = {
    canonicalKey: "github.com/gigazoro/codeship",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/gigazoro/codeship.git",
    },
  };
  const OTHER_REPO_IDENTITY: RepositoryIdentity = {
    canonicalKey: "github.com/gigazoro/other",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/gigazoro/other.git",
    },
  };
  const makeProject = (id: ProjectId, repositoryIdentity: RepositoryIdentity): Project => ({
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
  });

  const makeLiveHarness = (input: {
    readonly seats?: string;
    readonly limit?: number;
    readonly peerRepoCount?: number;
    /** Runs in enforce mode, with this state of main's checks. */
    readonly main?: { readonly state: string };
  }) => {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const threads = new Map<ThreadId, OrchestrationV2AppThread>();
    const activeWorkspaces: Array<ProjectionStore.ActiveTurnWorkspace> = [];
    const worktrees: Array<{
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly worktreePath: string;
      readonly revision: string;
      readonly wakeReason: null;
    }> = [];
    const projectsMap = new Map<ProjectId, Project>([
      [PROJECT, makeProject(PROJECT, REPO_IDENTITY)],
      [OTHER_PROJECT, makeProject(OTHER_PROJECT, OTHER_REPO_IDENTITY)],
    ]);
    const addThread = (
      id: ThreadId,
      options: { readonly projectId?: ProjectId; readonly worktreePath?: string | null } = {},
    ) => {
      const projectId = options.projectId ?? PROJECT;
      const worktreePath = options.worktreePath ?? null;
      threads.set(id, {
        id,
        projectId,
        worktreePath,
        interactionMode: "default",
        archivedAt: null,
        deletedAt: null,
        lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
      } as unknown as OrchestrationV2AppThread);
      if (worktreePath !== null) {
        worktrees.push({
          threadId: id,
          projectId,
          worktreePath,
          revision: "rev:1",
          wakeReason: null,
        });
      }
    };
    const startTurn = (id: ThreadId) => {
      const thread = threads.get(id)!;
      activeWorkspaces.push({
        threadId: id,
        projectId: thread.projectId,
        worktreePath: thread.worktreePath,
      });
    };
    const stopTurn = (id: ThreadId) => {
      const index = activeWorkspaces.findIndex((entry) => entry.threadId === id);
      if (index !== -1) activeWorkspaces.splice(index, 1);
    };
    const peerId = EnvironmentId.make("env:peer-live");
    const peerLink: PeerLinkSummary = {
      environmentId: peerId,
      label: "Peer",
      urls: ["https://peer.example.test"],
      access: "full-access",
      status: "reachable",
      lastReachedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
      lastError: null,
      linkedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
      expiresAt: DateTime.makeUnsafe("2027-11-28T00:00:00Z"),
    };
    const baseDeps = Layer.mergeAll(
      Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
      MemoryAdmission.layerTest(),
      Layer.succeed(AdmissionJournal.AdmissionJournal, {
        recent: Effect.succeed([]),
        record: () => Effect.void,
      }),
      Layer.succeed(HostResources.WorkspaceStatFs, async () => ({
        blocks: 2 * GIB,
        bsize: 1,
        bavail: GIB,
      })),
      Layer.succeed(HostResources.HostResources, {
        read: Effect.succeed({
          sampledAt: 1_000,
          cpuUtilization: 0.2,
          cpuCount: 8,
          availableMemoryBytes: 24 * GIB,
          totalMemoryBytes: 32 * GIB,
          loadAverage: [1, 1, 1] as const,
        }),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env:local")),
      }),
      Layer.mock(ProjectService.ProjectService)({
        getWithRepositoryIdentity: (projectId) =>
          Effect.succeed(Option.fromUndefinedOr(projectsMap.get(projectId))),
      }),
      Layer.mock(RepoWorktreeCapacity.RepoWorktreeCapacity)({
        read: () => Effect.succeed(RepoWorktreeCapacity.UNMERGED),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getActiveTurnWorkspaces: () => Effect.sync(() => [...activeWorkspaces]),
        getOpenCommandTasks: Effect.succeed([]),
        getThreadOpenCommandTasks: () => Effect.succeed([]),
        getTurnCommandCheckouts: () => Effect.succeed([]),
        getRepoCapacityWorktrees: () => Effect.sync(() => [...worktrees]),
        getThreadsAwaitingLanding: Effect.succeed([]),
        countThreadsWithHeldResults: () => Effect.succeed(0),
        getBlockedResultValidationStates: () => Effect.succeed(new Map()),
        getThread: (threadId) => {
          const found = threads.get(threadId);
          return found === undefined
            ? Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }))
            : Effect.succeed(found);
        },
        getThreadShell: (threadId) =>
          Effect.succeed((threads.get(threadId) ?? null) as OrchestrationV2ThreadShell | null),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: dispatched.length, storedEvents: [] };
          }),
      }),
      input.peerRepoCount === undefined
        ? Layer.empty
        : Layer.mergeAll(
            Layer.mock(PeerLinks.PeerLinks)({
              enabled: Effect.succeed(true),
              list: Effect.succeed([peerLink]),
              listStored: Effect.succeed([peerLink]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              callIfAvailable: () =>
                Effect.succeedSome({
                  capacity: {
                    activeImplementationThreadsByRepo: {
                      "github.com/gigazoro/codeship": input.peerRepoCount,
                    },
                  },
                }),
            }),
          ),
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            T3CODE_IMPLEMENTATION_ADMISSION: input.main === undefined ? "shadow" : "enforce",
            T3CODE_MACHINE_IMPLEMENTATION_SLOTS: input.seats ?? TEST_MACHINE_SEATS,
          },
        }),
      ),
      Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
        string: () => Effect.sync(() => input.main?.state ?? "PENDING"),
      }),
    );
    const layer = Layer.mergeAll(
      SecureRandom.layerWebCrypto,
      baseDeps,
      RepoConcurrencyAdmission.layerLive(
        input.limit === undefined ? undefined : { limit: input.limit },
      ).pipe(Layer.provideMerge(RepoSlotReservations.layerMemory), Layer.provide(baseDeps)),
    );
    return { dispatched, addThread, startTurn, stopTurn, layer };
  };

  it.effect(
    "does not wake an idle implementation requester into a machine_full loop, and admits on the first wake",
    () => {
      const harness = makeLiveHarness({ seats: "2" });
      const busy = ThreadId.make("thread:busy-1");
      const blocker = ThreadId.make("thread:blocker-worktree");
      const ordinary = ThreadId.make("thread:ordinary");
      harness.addThread(busy, { projectId: OTHER_PROJECT });
      harness.addThread(blocker, { projectId: PROJECT, worktreePath: "/wt/blocker" });
      harness.startTurn(busy);
      harness.startTurn(blocker);

      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;

        // 2/2 seats occupied -> blocker launch refused and holds a place.
        const refused = yield* admission.withReservation(
          {
            projectId: PROJECT,
            requesterThreadId: blocker,
            priority: "blocker",
            scopeKey: "AB#13471",
            createsWorktree: true,
          },
          () => Effect.void,
        );
        assert.isFalse(refused.admitted);
        assert.strictEqual(refused.decision.gateFailure, "machine_full");

        // Requester goes idle -> 1/2 seats used by busy. Waking blocker + launching needs 2 seats,
        // so sweeping must NOT wake blocker into a loop.
        harness.stopTurn(blocker);
        yield* sweepOnce;
        yield* sweepOnce;
        assert.deepEqual(harness.dispatched, []);

        // Busy thread finishes -> 0/2 seats used. Ordinary launch must leave room for BOTH
        // blocker waking and its launch (2 seats total).
        harness.stopTurn(busy);
        const ordinaryWhileIdle = yield* admission.withReservation(
          { projectId: OTHER_PROJECT, requesterThreadId: ordinary },
          () => Effect.void,
        );
        assert.isFalse(ordinaryWhileIdle.admitted);
        assert.strictEqual(ordinaryWhileIdle.decision.reservedAhead, 2);

        // Now waker wakes blocker once, blocker starts its turn (1/2), and retry succeeds first try.
        yield* sweepOnce;
        assert.strictEqual(harness.dispatched.length, 1);
        harness.startTurn(blocker);
        const retry = yield* admission.withReservation(
          {
            projectId: PROJECT,
            requesterThreadId: blocker,
            priority: "blocker",
            scopeKey: "AB#13471",
            createsWorktree: true,
          },
          () => Effect.void,
        );
        assert.isTrue(retry.admitted);
        assert.deepEqual(yield* reservations.list, []);
      }).pipe(Effect.provide(harness.layer), withIsolatedMachineChecks);
    },
  );

  it.effect(
    "waits until both an idle root requester and its launch fit under the repo cap, blocking ordinary starts meanwhile",
    () => {
      const harness = makeLiveHarness({});
      const busyIds = [1, 2, 3].map((n) => ThreadId.make(`thread:busy-${n}`));
      const blocker = ThreadId.make("thread:blocker-root");
      const ordinary = ThreadId.make("thread:ordinary");
      for (const id of busyIds) {
        harness.addThread(id, { projectId: PROJECT });
        harness.startTurn(id);
      }
      harness.addThread(blocker, { projectId: PROJECT });
      harness.startTurn(blocker);

      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;

        // 4/4 repo slots occupied -> root blocker refused and reserves its place.
        const refused = yield* admission.withReservation(
          {
            projectId: PROJECT,
            requesterThreadId: blocker,
            priority: "blocker",
            scopeKey: "AB#13471",
            createsWorktree: true,
          },
          () => Effect.void,
        );
        assert.isFalse(refused.admitted);

        // Root requester goes idle -> drops out of repo count (3/4), but waking it + launching
        // needs 2 slots (3 + 2 > 4), so waker must NOT wake it yet.
        harness.stopTurn(blocker);
        yield* sweepOnce;
        yield* sweepOnce;
        assert.deepEqual(harness.dispatched, []);

        // One busy thread finishes -> 2/4 active. Ordinary launch must see reservedAhead = 2
        // (waking root blocker + its launch) and stay refused so it cannot steal the wake slot.
        harness.stopTurn(busyIds[2]!);
        const ordinaryBeforeWake = yield* admission.withReservation(
          { projectId: PROJECT, requesterThreadId: ordinary },
          () => Effect.void,
        );
        assert.isFalse(ordinaryBeforeWake.admitted);
        assert.strictEqual(ordinaryBeforeWake.decision.reservedAhead, 2);

        // Waker now wakes blocker once; blocker starts its turn (3/4) and retry succeeds first try.
        yield* sweepOnce;
        assert.strictEqual(harness.dispatched.length, 1);
        harness.startTurn(blocker);
        const retry = yield* admission.withReservation(
          {
            projectId: PROJECT,
            requesterThreadId: blocker,
            priority: "blocker",
            scopeKey: "AB#13471",
            createsWorktree: true,
          },
          () => Effect.void,
        );
        assert.isTrue(retry.admitted);
        assert.deepEqual(yield* reservations.list, []);
      }).pipe(Effect.provide(harness.layer), withIsolatedMachineChecks);
    },
  );

  it.effect(
    "keeps waitsForSeat and wakes a unit-joining delegate_task refused by machine_full even while the fleet repo cap is full",
    () => {
      const harness = makeLiveHarness({ seats: "2", peerRepoCount: 3 });
      const busy = ThreadId.make("thread:busy-other");
      const blocker = ThreadId.make("thread:blocker-unit-parent");
      harness.addThread(busy, { projectId: OTHER_PROJECT });
      harness.addThread(blocker, { projectId: PROJECT, worktreePath: "/wt/unit-parent" });
      harness.startTurn(busy);
      harness.startTurn(blocker);

      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;

        // Fleet Repo A is 4/4 (blocker local + 3 on peer) and machine is 2/2.
        // Unit-joining delegate needs 0 repo slots and 1 machine seat -> refused by machine_full.
        const refused = yield* admission.withReservation(
          {
            projectId: PROJECT,
            requesterThreadId: blocker,
            delegatingThreadId: blocker,
            priority: "blocker",
            scopeKey: "AB#13471",
            createsWorktree: true,
          },
          () => Effect.void,
        );
        assert.isFalse(refused.admitted);
        assert.strictEqual(refused.decision.gateFailure, "machine_full");
        assert.isTrue(refused.decision.reservation?.seatOnly);
        const [held] = yield* reservations.list;
        assert.deepInclude(held, {
          slots: 0,
          seats: 1,
          delegatingThreadId: blocker,
          waitsForSeat: true,
        });

        // Blocker goes idle while busy still holds 1/2 seats and peer still holds 3/4 repo slots.
        // Sweep must NOT wake blocker AND must keep waitsForSeat = true.
        harness.stopTurn(blocker);
        yield* sweepOnce;
        assert.deepEqual(harness.dispatched, []);
        assert.isTrue((yield* reservations.list)[0]?.waitsForSeat);

        // Busy thread finishes -> 0/2 seats, fleet Repo A still 4/4!
        // Unit-joining delegate needs 0 extra repo slots, so waker wakes blocker and retry succeeds.
        harness.stopTurn(busy);
        yield* sweepOnce;
        assert.strictEqual(harness.dispatched.length, 1);
        const [wake] = harness.dispatched;
        assert.match(
          wake?.type === "message.dispatch" ? wake.text : "",
          /There is room for the launch for AB#13471/,
        );
        harness.startTurn(blocker);
        const retry = yield* admission.withReservation(
          {
            projectId: PROJECT,
            requesterThreadId: blocker,
            delegatingThreadId: blocker,
            priority: "blocker",
            scopeKey: "AB#13471",
            createsWorktree: true,
          },
          () => Effect.void,
        );
        assert.isTrue(retry.admitted);
        assert.strictEqual(retry.decision.joinsUnitOf, blocker);
        assert.deepEqual(yield* reservations.list, []);
      }).pipe(Effect.provide(harness.layer), withIsolatedMachineChecks);
    },
  );

  it.effect(
    "keeps a blocker's seat and offers it again when main turns red and green between sweeps (enforce mode)",
    () => {
      const main = { state: "SUCCESS" };
      const harness = makeLiveHarness({ seats: "2", main });
      const busy = ThreadId.make("thread:busy-other");
      const blocker = ThreadId.make("thread:blocker-worktree");
      harness.addThread(busy, { projectId: OTHER_PROJECT });
      harness.addThread(blocker, { projectId: PROJECT, worktreePath: "/wt/blocker" });
      harness.startTurn(busy);
      harness.startTurn(blocker);
      const mainTurns = (state: "SUCCESS" | "FAILURE") =>
        Effect.suspend(() => {
          main.state = state;
          return TestClock.adjust("1 minute");
        });

      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const reservations = yield* RepoSlotReservations.RepoSlotReservations;
        const launch = admission.withReservation(
          {
            projectId: PROJECT,
            requesterThreadId: blocker,
            priority: "blocker",
            scopeKey: "AB#13471",
            createsWorktree: true,
          },
          () => Effect.void,
        );
        assert.strictEqual((yield* launch).decision.gateFailure, "machine_full");
        harness.stopTurn(blocker);

        // A sweep judges the launch while main is red, then main turns green and both seats free.
        yield* mainTurns("FAILURE");
        yield* sweepOnce;
        assert.deepEqual(harness.dispatched, []);
        yield* mainTurns("SUCCESS");
        harness.stopTurn(busy);
        const ordinary = yield* admission.withReservation(
          { projectId: PROJECT, requesterThreadId: ThreadId.make("thread:ordinary") },
          () => Effect.void,
        );
        assert.isFalse(ordinary.admitted);
        assert.strictEqual(ordinary.decision.reservedAhead, 2);
        yield* sweepOnce;
        assert.strictEqual(harness.dispatched.length, 1);

        // The woken chat meets red main: it is told of its place and offered it once more.
        harness.startTurn(blocker);
        yield* mainTurns("FAILURE");
        const refused = yield* launch;
        assert.strictEqual(refused.decision.gateFailure, "main_red");
        assert.isDefined(refused.decision.reservation);
        yield* sweepOnce;
        assert.strictEqual(harness.dispatched.length, 1);
        yield* mainTurns("SUCCESS");
        yield* sweepOnce;
        assert.strictEqual(harness.dispatched.length, 2);

        assert.isTrue((yield* launch).admitted);
        assert.deepEqual(yield* reservations.list, []);
      }).pipe(Effect.provide(harness.layer), withIsolatedMachineChecks);
    },
  );

  it.effect(
    "wakes the chat with the new batch limit when the repository cap drops or seats become 0 while a reservation waits",
    () =>
      Effect.gen(function* () {
        // 1. Cap drops from 4 to 3 while an implementation chat waits for a 3-slot batch ->
        // requester + 3 slots = 4 > 3, so waker drops the place and wakes the chat with batchLimit 2.
        const capFour = makeLiveHarness({ limit: 4 });
        const capThree = makeLiveHarness({ limit: 3 });
        const busy = ThreadId.make("thread:busy-cap-drop");
        const blocker = ThreadId.make("thread:blocker-batch");
        for (const h of [capFour, capThree]) {
          h.addThread(busy, { projectId: PROJECT });
          h.addThread(blocker, { projectId: PROJECT });
          h.startTurn(busy);
          h.startTurn(blocker);
        }
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;

          const refused = yield* admission.withReservation(
            {
              projectId: PROJECT,
              requesterThreadId: blocker,
              priority: "blocker",
              requestedCount: 3,
              scopeKey: "AB#13471",
            },
            () => Effect.void,
          );
          assert.isFalse(refused.admitted);
          assert.strictEqual((yield* reservations.list).length, 1);

          capThree.stopTurn(blocker);
          yield* sweepOnce.pipe(
            Effect.provide(capThree.layer),
            Effect.provideService(RepoSlotReservations.RepoSlotReservations, reservations),
          );

          assert.deepEqual(yield* reservations.list, []);
          assert.strictEqual(capThree.dispatched.length, 1);
          const [wake] = capThree.dispatched;
          assert.match(
            wake?.type === "message.dispatch" ? wake.text : "",
            /no longer fits the current capacity.*Split it into batches of at most 2/,
          );
        }).pipe(Effect.provide(capFour.layer), withIsolatedMachineChecks);

        // 2. Machine seats become 0 -> waker drops the waiting place and tells the chat.
        const seatsTwo = makeLiveHarness({ seats: "2" });
        const seatsZero = makeLiveHarness({ seats: "0" });
        const busy2 = ThreadId.make("thread:busy-seats-zero");
        const blocker2 = ThreadId.make("thread:blocker-seats-zero");
        for (const h of [seatsTwo, seatsZero]) {
          h.addThread(busy2, { projectId: OTHER_PROJECT });
          h.addThread(blocker2, { projectId: PROJECT, worktreePath: "/wt/seats-zero" });
          h.startTurn(busy2);
          h.startTurn(blocker2);
        }
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const reservations = yield* RepoSlotReservations.RepoSlotReservations;

          const refused = yield* admission.withReservation(
            {
              projectId: PROJECT,
              requesterThreadId: blocker2,
              priority: "blocker",
              scopeKey: "AB#13471",
            },
            () => Effect.void,
          );
          assert.isFalse(refused.admitted);
          assert.strictEqual((yield* reservations.list).length, 1);

          seatsZero.stopTurn(blocker2);
          yield* sweepOnce.pipe(
            Effect.provide(seatsZero.layer),
            Effect.provideService(RepoSlotReservations.RepoSlotReservations, reservations),
          );

          assert.deepEqual(yield* reservations.list, []);
          assert.strictEqual(seatsZero.dispatched.length, 1);
          const [wake] = seatsZero.dispatched;
          assert.match(
            wake?.type === "message.dispatch" ? wake.text : "",
            /no implementation seats configured/,
          );
        }).pipe(Effect.provide(seatsTwo.layer), withIsolatedMachineChecks);
      }),
  );
});
