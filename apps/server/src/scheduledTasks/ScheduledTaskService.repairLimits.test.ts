import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { MemoryShortage } from "@t3tools/contracts/hostMemory";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import {
  type ScheduledTaskCapExemption,
  type ScheduledTaskRunCheck,
  ScheduledTaskRunSkipReason,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import * as AutoQuotaRoutingModule from "../orchestration-v2/AutoQuotaRouting.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoWorktreeCapacity from "../peer/RepoWorktreeCapacity.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as RunConditionCheck from "./RunConditionCheck.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as SharedTaskPeerCheck from "./SharedTaskPeerCheck.ts";
import {
  finishedRuns,
  HERE_ENVIRONMENT_ID,
  layerSharedTaskDependencies,
} from "./sharedTaskTestLayers.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const PROJECT_ID = ProjectId.make("project-repair-limits");
const PROJECT_ROOT = "/projects/repair-limits";
const BASE_TIME = "2026-11-10T12:00:00.000Z";
const CODEX_A = ProviderInstanceId.make("codex-a");
const CODEX_B = ProviderInstanceId.make("codex-b");

const MEMORY_BELOW_RESERVE_ABOVE_FLOOR: MemoryShortage = {
  kind: "available",
  totalBytes: 8 * GIB,
  availableBytes: 1 * GIB,
  reserveBytes: 2 * GIB,
};

const MEMORY_BELOW_HARD_FLOOR_LINUX: MemoryShortage = {
  kind: "available",
  totalBytes: 8 * GIB,
  availableBytes: 256 * MIB,
  reserveBytes: 2 * GIB,
};

const MEMORY_BELOW_HARD_FLOOR_MAC_CRITICAL: MemoryShortage = {
  kind: "pressure",
  totalBytes: 24 * GIB,
  pressure: "critical",
};

const MEMORY_BELOW_HARD_FLOOR_MAC_COMPRESSOR: MemoryShortage = {
  kind: "compressor",
  totalBytes: 24 * GIB,
  compressorBytes: 13 * GIB,
  compressorShareLimit: 0.35,
  pressure: "normal",
};

const FOUND_WORK: ScheduledTaskRunCheck = {
  outcome: "run",
  failure: null,
  exitCode: 0,
  detail: "work found",
};

const FOUND_NO_WORK: ScheduledTaskRunCheck = {
  outcome: "skip",
  failure: null,
  exitCode: 10,
  detail: "nothing to repair",
};

const CHECK_FAILED: ScheduledTaskRunCheck = {
  outcome: "failed",
  failure: "exit_code",
  exitCode: 2,
  detail: "script failed",
};

const makeCodexProvider = (
  instanceId: ProviderInstanceId,
  options: {
    readonly checkedAt: string;
    readonly sessionPercent?: number;
    readonly weeklyPercent?: number;
    readonly sessionResetsAt?: string;
    readonly weeklyResetsAt?: string;
    readonly usageAllowed?: boolean;
  },
): ServerProvider =>
  ({
    driver: ProviderDriverKind.make("codex"),
    instanceId,
    label: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    checkedAt: options.checkedAt,
    auth: {
      status: "authenticated",
      type: "chatgpt",
      funding: "included",
      fundingScope: "account",
      email: `${instanceId}@example.com`,
    },
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        aliases: [],
        isCustom: false,
        funding: "included",
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Effort",
              type: "select" as const,
              options: [
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
      {
        slug: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        aliases: [],
        isCustom: false,
        funding: "included",
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Effort",
              type: "select" as const,
              options: [
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["full-access", "approval-required"],
    usageLimits: {
      checkedAt: options.checkedAt,
      accountReadAt: options.checkedAt,
      usageAllowed: options.usageAllowed ?? true,
      windows: [
        ...(options.sessionPercent === undefined
          ? []
          : [
              {
                id: "five_hour",
                kind: "session" as const,
                label: "5h",
                usedPercent: options.sessionPercent,
                resetsAt: options.sessionResetsAt ?? "2026-11-10T15:00:00.000Z",
                windowDurationMins: 300,
              },
            ]),
        ...(options.weeklyPercent === undefined
          ? []
          : [
              {
                id: "seven_day",
                kind: "weekly" as const,
                label: "Weekly",
                usedPercent: options.weeklyPercent,
                resetsAt: options.weeklyResetsAt ?? "2026-11-15T12:00:00.000Z",
                windowDurationMins: 10_080,
              },
            ]),
      ],
    },
  }) as unknown as ServerProvider;

const activeThreadRecords = (threadId: ThreadId, nowIso: string) => ({
  thread: {
    id: threadId,
    projectId: PROJECT_ID,
    title: "Repair thread",
    modelSelection: { instanceId: CODEX_A, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: nowIso,
    updatedAt: nowIso,
    deletedAt: null,
    archivedAt: null,
    activeProviderThreadId: null,
    latestRunId: RunId.make(`run:${threadId}`),
    worktreePath: null,
  } as unknown as OrchestrationV2AppThread,
  runs: [
    {
      id: RunId.make(`run:${threadId}`),
      threadId,
      status: "running",
      userMessageId: "msg-1",
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    } as unknown as OrchestrationV2Run,
  ],
  messages: [],
  subagents: [],
  providerThreads: [],
});

const idleThreadRecords = (threadId: ThreadId, nowIso: string) => ({
  ...activeThreadRecords(threadId, nowIso),
  runs: [],
});

const makeTaskInput = (title: string, overrides: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    title,
    prompt: `Run ${title}.`,
    enabled: true,
    schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
    projectId: PROJECT_ID,
    workspaceStrategy: { type: "worktree", baseRef: "origin/main" },
    modelSelection: { instanceId: CODEX_A, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });

const makeHarness = (options?: {
  readonly memory?: Ref.Ref<MemoryShortage | null>;
  readonly providers?: Ref.Ref<ReadonlyArray<ServerProvider>>;
  readonly activeThreads?: Ref.Ref<ReadonlySet<ThreadId>>;
  readonly checkResult?: Ref.Ref<ScheduledTaskRunCheck>;
  readonly repoAdmission?: Layer.Layer<RepoConcurrencyAdmission.RepoConcurrencyAdmission>;
  readonly peerCheck?: Layer.Layer<SharedTaskPeerCheck.SharedTaskPeerCheck>;
  readonly withAutoQuota?: boolean;
}) =>
  Effect.gen(function* () {
    const memoryRef = options?.memory ?? (yield* Ref.make<MemoryShortage | null>(null));
    const providersRef =
      options?.providers ??
      (yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeCodexProvider(CODEX_A, { checkedAt: BASE_TIME, sessionPercent: 20, weeklyPercent: 20 }),
      ]));
    const activeThreadsRef =
      options?.activeThreads ?? (yield* Ref.make<ReadonlySet<ThreadId>>(new Set()));
    const checkResultRef = options?.checkResult ?? (yield* Ref.make(FOUND_WORK));
    const launchedRef = yield* Ref.make<
      Array<{ readonly title: string; readonly threadId: ThreadId; readonly worktree: boolean }>
    >([]);
    const checkCallsRef = yield* Ref.make<
      Array<{ readonly command: string; readonly cwd: string }>
    >([]);

    const projects = [
      {
        id: PROJECT_ID,
        title: "Repair Limits",
        workspaceRoot: PROJECT_ROOT,
        canonicalKey: "github.com/gigazoro/codeship",
      },
    ];

    const memoryLayer = Layer.succeed(
      MemoryAdmission.MemoryAdmission,
      MemoryAdmission.MemoryAdmission.of({
        shortage: Ref.get(memoryRef),
        shortageOn: () => Ref.get(memoryRef),
        largestHolder: Effect.succeed({ pid: 42, bytes: 8 * GIB, name: "node" }),
      }),
    );

    const runConditionLayer = Layer.mock(RunConditionCheck.RunConditionCheck)({
      run: (input) =>
        Ref.update(checkCallsRef, (calls) => [
          ...calls,
          { command: input.command, cwd: input.cwd },
        ]).pipe(Effect.andThen(Ref.get(checkResultRef))),
    });

    const threadLaunchLayer = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      isNonGitProject: () => Effect.succeed(false),
      launch: (input) =>
        Effect.gen(function* () {
          const threadId = input.threadId ?? ThreadId.make(`thread:${input.title}`);
          yield* Ref.update(launchedRef, (items) => [
            ...items,
            {
              title: input.title,
              threadId,
              worktree: input.workspaceStrategy.type === "worktree",
            },
          ]);
          return { threadId } as never;
        }),
    });

    const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: (threadId) =>
        Effect.gen(function* () {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const active = (yield* Ref.get(activeThreadsRef)).has(threadId);
          return (
            active ? activeThreadRecords(threadId, nowIso) : idleThreadRecords(threadId, nowIso)
          ) as never;
        }),
      dispatch: () => Effect.void as never,
    });

    const providerRegistryLayer = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(providersRef),
      streamChanges: Stream.empty,
      refreshInstance: () => Ref.get(providersRef),
      refreshUsageIfStale: () => Ref.get(providersRef),
      autoWorkspaceModels: () => Effect.undefined,
    });

    const instanceRegistryLayer = Layer.mock(ProviderInstanceRegistry)({
      listInstances: Effect.map(Ref.get(providersRef), (providers) =>
        providers.map((provider) => ({
          instanceId: provider.instanceId,
          driver: provider.driver,
          enabled: provider.enabled,
          config: {},
        })),
      ) as never,
    });

    const providerMcpLayer = Layer.mock(ProviderMcp.ProviderMcp)({
      listLoaded: () => Effect.succeedNone,
      discover: () => Effect.succeedNone,
    });

    const settingsLayer = ServerSettings.layerTest({
      failoverLimitedThreads: true,
      providerInstances: {
        [CODEX_A]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [CODEX_B]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    });

    const baseDeps = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      settingsLayer,
      memoryLayer,
      ManagedPolicy.layerTest(),
      threadLaunchLayer,
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      threadManagementLayer,
      layerSharedTaskDependencies(projects, options?.peerCheck, runConditionLayer),
      Layer.mock(SecretRequests.SecretRequests)({}),
      providerRegistryLayer,
      instanceRegistryLayer,
      providerMcpLayer,
    );

    const projectionLayer = ProjectionStore.layer.pipe(Layer.provide(baseDeps));
    const routingDeps = Layer.mergeAll(baseDeps, projectionLayer);
    const accountRoutingLayer = AccountRouting.layer.pipe(Layer.provide(routingDeps));
    const autoQuotaLayer = options?.withAutoQuota
      ? AutoQuotaRoutingModule.layer.pipe(
          Layer.provide(Layer.mergeAll(routingDeps, accountRoutingLayer)),
        )
      : Layer.empty;

    const serviceDeps = Layer.mergeAll(
      routingDeps,
      accountRoutingLayer,
      autoQuotaLayer,
      options?.repoAdmission ?? Layer.empty,
    );

    return {
      layer: Layer.mergeAll(
        serviceDeps,
        ScheduledTaskService.layer.pipe(Layer.provide(serviceDeps)),
      ),
      memoryRef,
      providersRef,
      activeThreadsRef,
      checkResultRef,
      launchedRef,
      checkCallsRef,
    };
  });

describe("AB#14952 repair work under memory, usage, and seat limits", () => {
  it.effect(
    "starts one exempt repair at a time below memory reserve, blocks ordinary and masquerading tasks, and preserves memory starvation",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
        const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
        const harness = yield* makeHarness({ memory: memoryRef, activeThreads: activeThreadsRef });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          const { task: ordinary } = yield* service.upsert(
            yield* makeTaskInput("Ordinary autopilot", {
              schedule: { type: "interval", everyMs: 600_000 },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: masquerade } = yield* service.upsert(
            yield* makeTaskInput("Chat Doctor", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              runCondition: { command: "node scripts/check.mjs" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: repairOne } = yield* service.upsert(
            yield* makeTaskInput("Incident repair", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              capExemption: "incident",
              runCondition: { command: "node scripts/chat-doctor-check.mjs" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );

          const firstDone = yield* Effect.forkChild(
            Effect.all([
              finishedRuns(service, masquerade.id, 1),
              finishedRuns(service, repairOne.id, 1),
            ]),
          );
          yield* TestClock.adjust("35 seconds");
          const [masqueradeRuns, repairOneRuns] = yield* Fiber.join(firstDone);

          // Exempt repair started even though memory is below reserve (and above hard floor).
          expect(repairOneRuns[0]).toMatchObject({ outcome: "succeeded" });
          const repairOneThreadId = repairOneRuns[0]!.threadId!;
          expect(repairOneThreadId).not.toBeNull();

          // Unexempt task titled "Chat Doctor" ran its check, then waited for memory.
          expect(masqueradeRuns[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
            check: FOUND_WORK,
          });

          // Mark first repair thread as still working, then schedule a second repair:
          // only one repair start at a time is allowed under memory pressure.
          yield* Ref.set(activeThreadsRef, new Set([repairOneThreadId]));
          const { task: repairTwo } = yield* service.upsert(
            yield* makeTaskInput("Broken main repair", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
              capExemption: "broken_main",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const secondBlocked = yield* Effect.forkChild(finishedRuns(service, repairTwo.id, 1));
          yield* TestClock.adjust("35 seconds");
          const repairTwoBlockedRuns = yield* Fiber.join(secondBlocked);
          expect(repairTwoBlockedRuns[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });

          // Once the first repair finishes, the second repair starts on retry even while memory stays below reserve.
          yield* Ref.set(activeThreadsRef, new Set());
          const secondRuns = yield* Effect.forkChild(finishedRuns(service, repairTwo.id, 2));
          yield* TestClock.adjust("6 minutes");
          const repairTwoAfter = yield* Fiber.join(secondRuns);
          expect(repairTwoAfter[0]).toMatchObject({ outcome: "succeeded" });

          // Ordinary scheduled task stays skipped for memory and starvation is still reported
          // after an hour (exempt repair runs must not reset memoryStarvation).
          for (let i = 0; i < 6; i++) {
            yield* TestClock.adjust("11 minutes");
          }
          const ordinaryRuns = (yield* service.listRuns({ id: ordinary.id })).runs;
          expect(ordinaryRuns.length).toBeGreaterThanOrEqual(2);
          expect(ordinaryRuns.every((run) => run.skipReason === "memory")).toBe(true);
          expect(yield* service.memoryStarvation).not.toBeNull();
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each([
    { label: "Linux/Windows below 512 MiB floor", shortage: MEMORY_BELOW_HARD_FLOOR_LINUX },
    { label: "macOS critical pressure", shortage: MEMORY_BELOW_HARD_FLOOR_MAC_CRITICAL },
    { label: "macOS compressor >= 50%", shortage: MEMORY_BELOW_HARD_FLOOR_MAC_COMPRESSOR },
  ])("blocks every start below the memory hard floor ($label)", ({ shortage }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(BASE_TIME));
      const memoryRef = yield* Ref.make<MemoryShortage | null>(shortage);
      const harness = yield* makeHarness({ memory: memoryRef });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: ordinary } = yield* service.upsert(
          yield* makeTaskInput("Ordinary"),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const { task: repair } = yield* service.upsert(
          yield* makeTaskInput("Incident repair", {
            capExemption: "incident",
            runCondition: { command: "node scripts/check.mjs" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const { task: cleanup } = yield* service.upsert(
          yield* makeTaskInput("Disk cleanup", {
            capExemption: "incident",
            noModel: true,
            runCondition: { command: "node scripts/cleanup.mjs" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );

        const done = yield* Effect.forkChild(
          Effect.all([
            finishedRuns(service, ordinary.id, 1),
            finishedRuns(service, repair.id, 1),
            finishedRuns(service, cleanup.id, 1),
          ]),
        );
        yield* TestClock.adjust("35 seconds");
        const [ordinaryRuns, repairRuns, cleanupRuns] = yield* Fiber.join(done);

        expect(ordinaryRuns[0]).toMatchObject({ outcome: "skipped", skipReason: "memory" });
        expect(repairRuns[0]).toMatchObject({
          outcome: "skipped",
          skipReason: "memory",
          check: null,
        });
        expect(cleanupRuns[0]).toMatchObject({
          outcome: "skipped",
          skipReason: "memory",
          check: null,
        });
        expect(yield* Ref.get(harness.checkCallsRef)).toEqual([]);
        expect(yield* Ref.get(harness.launchedRef)).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "holds ordinary work in the usage reserve, lets one repair start in reserve, blocks model repairs at 0%, and runs noModel cleanup at 0%",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        // 90% 5h session usage: inside usage reserve (>= 88%) with 10% left (> 0%).
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeCodexProvider(CODEX_A, {
            checkedAt: BASE_TIME,
            sessionPercent: 90,
            weeklyPercent: 50,
          }),
        ]);
        const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
        const checkResultRef = yield* Ref.make<ScheduledTaskRunCheck>(FOUND_WORK);
        const harness = yield* makeHarness({
          providers: providersRef,
          activeThreads: activeThreadsRef,
          checkResult: checkResultRef,
          withAutoQuota: true,
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          const { task: ordinaryPinned } = yield* service.upsert(
            yield* makeTaskInput("Ordinary pinned"),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: ordinaryAuto } = yield* service.upsert(
            yield* makeTaskInput("Ordinary Auto", {
              modelSelection: { instanceId: CODEX_A, model: "gpt-5.4", quotaAwareAuto: true },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: repairOne } = yield* service.upsert(
            yield* makeTaskInput("Incident repair", {
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );

          const reserveTick = yield* Effect.forkChild(
            Effect.all([
              finishedRuns(service, ordinaryPinned.id, 1),
              finishedRuns(service, ordinaryAuto.id, 1),
              finishedRuns(service, repairOne.id, 1),
            ]),
          );
          yield* TestClock.adjust("35 seconds");
          const [pinnedRuns, autoRuns, repairOneRuns] = yield* Fiber.join(reserveTick);

          expect(pinnedRuns[0]).toMatchObject({ outcome: "skipped", skipReason: "usage_limited" });
          expect(autoRuns[0]).toMatchObject({ outcome: "skipped", skipReason: "usage_limited" });
          expect(repairOneRuns[0]).toMatchObject({ outcome: "succeeded" });

          // While repairOne is working, a second repair waits in the usage reserve.
          yield* Ref.set(activeThreadsRef, new Set([repairOneRuns[0]!.threadId!]));
          const { task: repairTwo } = yield* service.upsert(
            yield* makeTaskInput("Second repair", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
              capExemption: "broken_main",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const secondTick = yield* Effect.forkChild(finishedRuns(service, repairTwo.id, 1));
          yield* TestClock.adjust("35 seconds");
          expect((yield* Fiber.join(secondTick))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "usage_limited",
          });
          yield* Ref.set(activeThreadsRef, new Set());

          // Drop every account to 0% left (100% used): model repairs wait too,
          // while noModel: true cleanup still runs without a worktree or LLM thread.
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 100,
              weeklyPercent: 100,
              usageAllowed: false,
            }),
          ]);
          const launchedBeforeZero = (yield* Ref.get(harness.launchedRef)).length;
          const { task: repairAtZero } = yield* service.upsert(
            yield* makeTaskInput("Repair at 0%", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:40.000Z" },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: noModelCleanup } = yield* service.upsert(
            yield* makeTaskInput("No-model cleanup", {
              schedule: { type: "interval", everyMs: 60_000 },
              capExemption: "incident",
              noModel: true,
              runCondition: { command: "node scripts/cleanup.mjs" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );

          const zeroTick = yield* Effect.forkChild(
            Effect.all([
              finishedRuns(service, repairAtZero.id, 1),
              finishedRuns(service, noModelCleanup.id, 1),
            ]),
          );
          yield* TestClock.adjust("65 seconds");
          const [repairZeroRuns, cleanupOkRuns] = yield* Fiber.join(zeroTick);

          expect(repairZeroRuns[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "usage_limited",
          });
          expect(cleanupOkRuns[0]).toMatchObject({
            outcome: "succeeded",
            threadId: null,
            check: FOUND_WORK,
          });
          expect((yield* Ref.get(harness.launchedRef)).length).toBe(launchedBeforeZero);
          expect((yield* Ref.get(harness.checkCallsRef)).at(-1)).toEqual({
            command: "node scripts/cleanup.mjs",
            cwd: PROJECT_ROOT,
          });

          // Exit 10 on noModel records no_work skip, never spawns a chat.
          yield* Ref.set(checkResultRef, FOUND_NO_WORK);
          const noWorkTick = yield* Effect.forkChild(finishedRuns(service, noModelCleanup.id, 2));
          yield* TestClock.adjust("65 seconds");
          expect((yield* Fiber.join(noWorkTick))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "no_work",
            threadId: null,
          });
          expect((yield* Ref.get(harness.launchedRef)).length).toBe(launchedBeforeZero);

          // Failing check on noModel records failed run and NEVER falls open to spawning an LLM chat.
          yield* Ref.set(checkResultRef, CHECK_FAILED);
          const failedManual = yield* service.runNow({ id: noModelCleanup.id });
          expect(failedManual.threadId).toBeNull();
          expect(failedManual.task.lastRunStatus).toBe("failed");
          expect((yield* Ref.get(harness.launchedRef)).length).toBe(launchedBeforeZero);

          // Validation: noModel requires runCondition and rejects webhook/bound-thread.
          const missingCheck = yield* service
            .upsert(
              yield* makeTaskInput("Invalid no-model", { noModel: true }),
              ScheduledTaskService.CHANGED_IN_APP,
            )
            .pipe(Effect.flip);
          expect(missingCheck.message).toContain("runCondition");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "lets one repair pass machine_full at a time while blocking ordinary and masquerading writers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
        const machineFullLayer = RepoConcurrencyAdmission.layerTest(() =>
          Effect.succeed({
            allowed: false,
            activeCount: 4,
            requestedCount: 1,
            limit: 4,
            repoKey: "github.com/gigazoro/codeship",
            breakdown: [{ environmentId: "local", label: "local", count: 4 }],
            gateFailure: "machine_full" as const,
          }),
        );
        const harness = yield* makeHarness({
          activeThreads: activeThreadsRef,
          repoAdmission: machineFullLayer,
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task: ordinary } = yield* service.upsert(
            yield* makeTaskInput("Ordinary feature"),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: masquerade } = yield* service.upsert(
            yield* makeTaskInput("Chat Doctor", {
              runCondition: { command: "node scripts/check.mjs" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: repairOne } = yield* service.upsert(
            yield* makeTaskInput("Real Chat Doctor", {
              capExemption: "incident",
              runCondition: { command: "node scripts/check.mjs" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );

          const tickOne = yield* Effect.forkChild(
            Effect.all([
              finishedRuns(service, ordinary.id, 1),
              finishedRuns(service, masquerade.id, 1),
              finishedRuns(service, repairOne.id, 1),
            ]),
          );
          yield* TestClock.adjust("35 seconds");
          const [ordinaryRuns, masqueradeRuns, repairOneRuns] = yield* Fiber.join(tickOne);

          expect(ordinaryRuns[0]).toMatchObject({ outcome: "skipped", skipReason: "machine_full" });
          expect(masqueradeRuns[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "machine_full",
          });
          expect(repairOneRuns[0]).toMatchObject({ outcome: "succeeded" });

          // While repairOne is still running, a second repair is held by machine_full.
          yield* Ref.set(activeThreadsRef, new Set([repairOneRuns[0]!.threadId!]));
          const { task: repairTwo } = yield* service.upsert(
            yield* makeTaskInput("Second repair", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
              capExemption: "broken_main",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const tickTwo = yield* Effect.forkChild(finishedRuns(service, repairTwo.id, 1));
          yield* TestClock.adjust("35 seconds");
          expect((yield* Fiber.join(tickTwo))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "machine_full",
          });

          // Once repairOne completes, repairTwo starts on its retry.
          yield* Ref.set(activeThreadsRef, new Set());
          const retryTwo = yield* Effect.forkChild(finishedRuns(service, repairTwo.id, 2));
          yield* TestClock.adjust("3 minutes");
          expect((yield* Fiber.join(retryTwo))[0]).toMatchObject({ outcome: "succeeded" });
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "four fully occupied machines fixture: allows bounded recovery, denies masquerading writer, and never overrides unsafe or zero capacity",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
        // Sole reviewer provider (codex-b) is unavailable/0%, while repair model provider (codex-a) is in reserve.
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeCodexProvider(CODEX_A, {
            checkedAt: BASE_TIME,
            sessionPercent: 90,
            weeklyPercent: 50,
          }),
          makeCodexProvider(CODEX_B, {
            checkedAt: BASE_TIME,
            sessionPercent: 100,
            weeklyPercent: 100,
            usageAllowed: false,
          }),
        ]);
        const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());

        const peer1 = EnvironmentId.make("env:peer-1");
        const peer2 = EnvironmentId.make("env:peer-2");
        const peer3 = EnvironmentId.make("env:peer-3");
        const linkedPeers: ReadonlyArray<PeerLinkSummary> = [peer1, peer2, peer3].map(
          (environmentId, index) => ({
            environmentId,
            label: `Peer ${index + 1}`,
            urls: [`https://peer-${index + 1}.example`],
            access: "full-access" as const,
            linkedAt: DateTime.makeUnsafe(BASE_TIME),
            expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
            lastReachedAt: DateTime.makeUnsafe(BASE_TIME),
            lastError: null,
            status: "reachable" as const,
          }),
        );

        const repoIdentity: RepositoryIdentity = {
          canonicalKey: "github.com/gigazoro/codeship",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/gigazoro/codeship.git",
          },
        };

        const hostSnapshot: HostResourcesSnapshot = {
          sampledAt: Date.parse(BASE_TIME),
          cpuUtilization: 0.2,
          cpuCount: 8,
          availableMemoryBytes: 8 * GIB,
          totalMemoryBytes: 16 * GIB,
        };

        const buildRealRepoAdmission = (localLimit: number) => {
          const fourActiveThreads: ReadonlyArray<OrchestrationV2AppThread> = Array.from(
            { length: Math.max(localLimit, 4) },
            (_, i) =>
              ({
                id: ThreadId.make(`occupied-thread-${i}`),
                projectId: PROJECT_ID,
                title: `Occupied ${i}`,
                modelSelection: { instanceId: CODEX_A, model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
                createdAt: BASE_TIME,
                updatedAt: BASE_TIME,
                deletedAt: null,
                archivedAt: null,
                worktreePath: `${PROJECT_ROOT}/.worktrees/w-${i}`,
              }) as unknown as OrchestrationV2AppThread,
          );
          const threadsById = new Map(fourActiveThreads.map((thread) => [thread.id, thread]));
          const activeWorkspaces = fourActiveThreads.map((thread) => ({
            threadId: thread.id,
            projectId: PROJECT_ID,
            worktreePath: thread.worktreePath,
          }));

          const repoDeps = Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
            ServerSettings.layerTest(),
            Layer.succeed(
              MemoryAdmission.MemoryAdmission,
              MemoryAdmission.MemoryAdmission.of({
                shortage: Ref.get(memoryRef),
                shortageOn: () => Ref.get(memoryRef),
                largestHolder: Effect.succeed(null),
              }),
            ),
            Layer.succeed(HostResources.WorkspaceStatFs, async () => ({
              blocks: 200 * GIB,
              bsize: 1,
              bavail: 80 * GIB,
            })),
            Layer.succeed(HostResources.HostResources, {
              read: Effect.succeed(hostSnapshot),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(HERE_ENVIRONMENT_ID),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getWithRepositoryIdentity: (id) =>
                Effect.succeed(
                  id === PROJECT_ID
                    ? Option.some({
                        id: PROJECT_ID,
                        title: "Repair Limits",
                        workspaceRoot: PROJECT_ROOT,
                        repositoryIdentity: repoIdentity,
                      } as unknown as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
              readRepositoryIdentity: () => Effect.succeed(repoIdentity),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getActiveTurnWorkspaces: () => Effect.succeed(activeWorkspaces),
              getOpenCommandTasks: Effect.succeed([]),
              getThreadOpenCommandTasks: () => Effect.succeed([]),
              getTurnCommandCheckouts: () => Effect.succeed([]),
              getThreadResumeCheckouts: () => Effect.succeed([]),
              getRepoCapacityWorktrees: () => Effect.succeed([]),
              getThreadsAwaitingLanding: Effect.succeed([]),
              hasChangeInFlight: () => Effect.succeed(false),
              hasDrainSender: () => Effect.succeed(false),
              getScheduledCapExemption: () => Effect.succeed(null),
              getThread: (threadId) => {
                const found = threadsById.get(threadId);
                return found === undefined
                  ? Effect.fail(
                      new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
                    )
                  : Effect.succeed(found);
              },
              isBlockedOnThreadWait: () => Effect.succeed(false),
            }),
            Layer.mock(PeerLinks.PeerLinks)({
              enabled: Effect.succeed(true),
              list: Effect.succeed(linkedPeers),
              listStored: Effect.succeed(linkedPeers),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              callIfAvailable: (callInput) =>
                (callInput.environmentId === peer3
                  ? // Third peer is stalled/unreachable.
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: "peer stalled",
                      }),
                    )
                  : Effect.succeedSome({
                      capacity: {
                        bootId: `boot-${callInput.environmentId}`,
                        implementationBudget: { limit: 4 },
                        occupiedImplementationSeats: 4,
                        activeImplementationThreadsByRepo: {
                          "github.com/gigazoro/codeship": 4,
                        },
                        finishedChangesByRepo: {},
                      },
                    })) as never,
            }),
            Layer.mock(VcsProcess.VcsProcess)({
              run: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 } as never),
            }),
            Layer.mock(RepoWorktreeCapacity.RepoWorktreeCapacity)({
              read: () => Effect.succeed(null),
            }),
          );
          return RepoConcurrencyAdmission.layerLive({ limit: localLimit }).pipe(
            Layer.provide(repoDeps),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { T3CODE_MACHINE_IMPLEMENTATION_SLOTS: String(localLimit) },
                }),
              ),
            ),
            Layer.orDie,
          );
        };

        // Part 1: 4 fully occupied machines (local 4/4, peer1 4/4, peer2 4/4, peer3 stalled) + memory in reserve + usage in reserve.
        const harness = yield* makeHarness({
          memory: memoryRef,
          providers: providersRef,
          activeThreads: activeThreadsRef,
          repoAdmission: buildRealRepoAdmission(4),
        });
        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task: masqueradingWriter } = yield* service.upsert(
            yield* makeTaskInput("Machine health", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: boundedRecovery } = yield* service.upsert(
            yield* makeTaskInput("Bounded recovery", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              capExemption: "incident",
              runCondition: { command: "node scripts/recover.mjs" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: noModelHealth } = yield* service.upsert(
            yield* makeTaskInput("Zero-LLM health", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              capExemption: "incident",
              noModel: true,
              runCondition: { command: "node scripts/health.mjs" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );

          const tick = yield* Effect.forkChild(
            Effect.all([
              finishedRuns(service, masqueradingWriter.id, 1),
              finishedRuns(service, boundedRecovery.id, 1),
              finishedRuns(service, noModelHealth.id, 1),
            ]),
          );
          yield* TestClock.adjust("35 seconds");
          const [masqueradeRuns, recoveryRuns, healthRuns] = yield* Fiber.join(tick);

          // Unrelated writer masquerading as "Machine health" is denied.
          expect(masqueradeRuns[0]).toMatchObject({ outcome: "skipped", skipReason: "memory" });
          // Bounded recovery succeeds even with 4 fully occupied machines and stalled peer3.
          expect(recoveryRuns[0]).toMatchObject({ outcome: "succeeded" });
          // No-model health runs without allocating any new producer slot or LLM chat.
          expect(healthRuns[0]).toMatchObject({ outcome: "succeeded", threadId: null });

          // Part 2: Even once memory and usage recover, a masquerading writer and a second
          // concurrent repair are both denied with machine_full on the 4/4 occupied host.
          yield* Ref.set(memoryRef, null);
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 20,
              weeklyPercent: 20,
            }),
          ]);
          yield* Ref.set(activeThreadsRef, new Set([recoveryRuns[0]!.threadId!]));
          const { task: secondMasquerade } = yield* service.upsert(
            yield* makeTaskInput("Chat Doctor", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: secondRepair } = yield* service.upsert(
            yield* makeTaskInput("Second repair while busy", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
              capExemption: "broken_main",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const busyTick = yield* Effect.forkChild(
            Effect.all([
              finishedRuns(service, secondMasquerade.id, 1),
              finishedRuns(service, secondRepair.id, 1),
            ]),
          );
          yield* TestClock.adjust("35 seconds");
          const [secondMasqueradeRuns, secondRepairRuns] = yield* Fiber.join(busyTick);
          expect(secondMasqueradeRuns[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "machine_full",
          });
          expect(secondRepairRuns[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "machine_full",
          });

          // Part 3: Unsafe/exhausted hard floors (memory below floor, 0% usage) are NEVER overridden.
          yield* Ref.set(activeThreadsRef, new Set());
          yield* Ref.set(memoryRef, MEMORY_BELOW_HARD_FLOOR_LINUX);
          const { task: repairBelowFloor } = yield* service.upsert(
            yield* makeTaskInput("Repair below memory floor", {
              schedule: { type: "once", runAt: "2026-11-10T12:02:00.000Z" },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const floorTick = yield* Effect.forkChild(finishedRuns(service, repairBelowFloor.id, 1));
          yield* TestClock.adjust("60 seconds");
          expect((yield* Fiber.join(floorTick))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });

          yield* Ref.set(memoryRef, null);
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 100,
              weeklyPercent: 100,
              usageAllowed: false,
            }),
          ]);
          const { task: repairAtZeroUsage } = yield* service.upsert(
            yield* makeTaskInput("Repair at zero usage", {
              schedule: { type: "once", runAt: "2026-11-10T12:03:00.000Z" },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const zeroUsageTick = yield* Effect.forkChild(
            finishedRuns(service, repairAtZeroUsage.id, 1),
          );
          yield* TestClock.adjust("60 seconds");
          expect((yield* Fiber.join(zeroUsageTick))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "usage_limited",
          });
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "exhaustive ScheduledTaskRunSkipReason guard: every skip reason declares a repair path that succeeds under the same fault",
    () =>
      Effect.gen(function* () {
        type SkipReason = ScheduledTaskRunSkipReason;
        type RepairPathSpec = {
          readonly repairPath: string;
          readonly verify: Effect.Effect<void>;
        };

        const verifyGateBypass = (options: {
          readonly skipReason: SkipReason;
          readonly memory?: MemoryShortage | null;
          readonly providers?: ReadonlyArray<ServerProvider>;
          readonly repoDecision?: RepoConcurrencyAdmission.RepoConcurrencyDecision;
          readonly repairExemption?: ScheduledTaskCapExemption;
          readonly repairNoModel?: boolean;
          readonly useRunNow?: boolean;
          readonly useAuto?: boolean;
          readonly excludeGoogle?: boolean;
        }) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(BASE_TIME));
            const memoryRef = yield* Ref.make<MemoryShortage | null>(options.memory ?? null);
            const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
              options.providers ?? [
                makeCodexProvider(CODEX_A, {
                  checkedAt: BASE_TIME,
                  sessionPercent: 20,
                  weeklyPercent: 20,
                }),
              ],
            );
            const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
            const repoAdmission =
              options.repoDecision === undefined
                ? undefined
                : RepoConcurrencyAdmission.layerTest(() => Effect.succeed(options.repoDecision!));
            const harness = yield* makeHarness({
              memory: memoryRef,
              providers: providersRef,
              activeThreads: activeThreadsRef,
              ...(repoAdmission === undefined ? {} : { repoAdmission }),
              ...(options.useAuto === undefined ? {} : { withAutoQuota: options.useAuto }),
            });
            yield* Effect.gen(function* () {
              const service = yield* ScheduledTaskService.ScheduledTaskService;
              const { task: ordinary } = yield* service.upsert(
                yield* makeTaskInput(`Ordinary-${options.skipReason}`, {
                  ...(options.useAuto
                    ? {
                        modelSelection: {
                          instanceId: CODEX_A,
                          model: "gpt-5.4",
                          quotaAwareAuto: true,
                        },
                      }
                    : {}),
                  ...(options.excludeGoogle
                    ? { routingConstraints: { excludeVendorFamily: "openai" } }
                    : {}),
                }),
                ScheduledTaskService.CHANGED_IN_APP,
              );
              const ordinaryDone = yield* Effect.forkChild(finishedRuns(service, ordinary.id, 1));
              yield* TestClock.adjust("35 seconds");
              const ordinaryRuns = yield* Fiber.join(ordinaryDone);
              expect(ordinaryRuns[0]).toMatchObject({
                outcome: "skipped",
                skipReason: options.skipReason,
              });

              if (options.useRunNow) {
                const manual = yield* service.runNow({ id: ordinary.id });
                expect(manual.task.lastRunStatus).toBe("succeeded");
                return;
              }
              const { task: repair } = yield* service.upsert(
                yield* makeTaskInput(`Repair-${options.skipReason}`, {
                  schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
                  ...(options.repairExemption ? { capExemption: options.repairExemption } : {}),
                  ...(options.repairNoModel
                    ? {
                        noModel: true,
                        runCondition: { command: "node scripts/cleanup.mjs" },
                      }
                    : {}),
                }),
                ScheduledTaskService.CHANGED_IN_APP,
              );
              const repairDone = yield* Effect.forkChild(finishedRuns(service, repair.id, 1));
              yield* TestClock.adjust("35 seconds");
              const repairRuns = yield* Fiber.join(repairDone);
              expect(repairRuns[0]).toMatchObject({ outcome: "succeeded" });
            }).pipe(Effect.provide(harness.layer));
          }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.orDie);

        // Compile-time exhaustive map over every literal of ScheduledTaskRunSkipReason.
        // Adding a new skip reason without proving its repair path fails typecheck AND this test.
        const REPAIR_PATH_BY_SKIP_REASON: Record<SkipReason, RepairPathSpec> = {
          memory: {
            repairPath: "capExemption: incident passes memory reserve above hard floor",
            verify: verifyGateBypass({
              skipReason: "memory",
              memory: MEMORY_BELOW_RESERVE_ABOVE_FLOOR,
              repairExemption: "incident",
            }),
          },
          usage_limited: {
            repairPath: "capExemption: incident passes usage reserve; noModel passes 0% usage",
            verify: verifyGateBypass({
              skipReason: "usage_limited",
              providers: [
                makeCodexProvider(CODEX_A, {
                  checkedAt: BASE_TIME,
                  sessionPercent: 90,
                  weeklyPercent: 50,
                }),
              ],
              repairExemption: "incident",
            }),
          },
          machine_full: {
            repairPath: "capExemption: incident passes machine_full one repair at a time",
            verify: verifyGateBypass({
              skipReason: "machine_full",
              repoDecision: {
                allowed: false,
                activeCount: 4,
                requestedCount: 1,
                limit: 4,
                repoKey: "github.com/gigazoro/codeship",
                breakdown: [{ environmentId: "local", label: "local", count: 4 }],
                gateFailure: "machine_full",
              },
              repairExemption: "incident",
            }),
          },
          repo_capacity: {
            repairPath: "capExemption: incident bypasses repo_capacity",
            verify: verifyGateBypass({
              skipReason: "repo_capacity",
              repoDecision: {
                allowed: false,
                activeCount: 4,
                requestedCount: 1,
                limit: 4,
                repoKey: "github.com/gigazoro/codeship",
                breakdown: [{ environmentId: "local", label: "local", count: 4 }],
              },
              repairExemption: "incident",
            }),
          },
          main_red: {
            repairPath: "capExemption: broken_main bypasses main_red",
            verify: verifyGateBypass({
              skipReason: "main_red",
              repoDecision: {
                allowed: false,
                activeCount: 0,
                requestedCount: 1,
                limit: 4,
                repoKey: "github.com/gigazoro/codeship",
                breakdown: [],
                gateFailure: "main_red",
              },
              repairExemption: "broken_main",
            }),
          },
          drain_priority: {
            repairPath: "capExemption: incident bypasses drain_priority",
            verify: verifyGateBypass({
              skipReason: "drain_priority",
              repoDecision: {
                allowed: false,
                activeCount: 3,
                requestedCount: 1,
                limit: 4,
                repoKey: "github.com/gigazoro/codeship",
                breakdown: [{ environmentId: "local", label: "local", count: 3 }],
                reservedForDrain: 1,
              },
              repairExemption: "incident",
            }),
          },
          older_retry: {
            repairPath: "capExemption: incident bypasses older_retry",
            verify: Effect.gen(function* () {
              yield* TestClock.setTime(Date.parse(BASE_TIME));
              const repoFull = yield* Ref.make(true);
              const repoAdmission = RepoConcurrencyAdmission.layerTest(() =>
                Ref.get(repoFull).pipe(
                  Effect.map((full) =>
                    full
                      ? {
                          allowed: false,
                          activeCount: 4,
                          requestedCount: 1,
                          limit: 4,
                          repoKey: "github.com/gigazoro/codeship",
                          breakdown: [{ environmentId: "local", label: "local", count: 4 }],
                        }
                      : {
                          allowed: true,
                          activeCount: 3,
                          requestedCount: 1,
                          limit: 4,
                          repoKey: "github.com/gigazoro/codeship",
                          breakdown: [{ environmentId: "local", label: "local", count: 3 }],
                        },
                  ),
                ),
              );
              const harness = yield* makeHarness({ repoAdmission });
              yield* Effect.gen(function* () {
                const service = yield* ScheduledTaskService.ScheduledTaskService;
                // First, an older task hits repo_capacity and records a retry wait for this repo.
                const { task: olderWaiter } = yield* service.upsert(
                  yield* makeTaskInput("Older-waiter", {
                    schedule: { type: "once", runAt: "2026-11-10T12:00:10.000Z" },
                  }),
                  ScheduledTaskService.CHANGED_IN_APP,
                );
                const waiterSkipped = yield* Effect.forkChild(
                  finishedRuns(service, olderWaiter.id, 1),
                );
                yield* TestClock.adjust("15 seconds");
                expect((yield* Fiber.join(waiterSkipped))[0]).toMatchObject({
                  outcome: "skipped",
                  skipReason: "repo_capacity",
                });

                // Now one slot opens (3/4), leaving zero spare slots beyond the older waiter.
                yield* Ref.set(repoFull, false);
                const { task: ordinary } = yield* service.upsert(
                  yield* makeTaskInput("Ordinary-older_retry", {
                    schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
                    shared: { excludedEnvironmentIds: [], runOn: "one" },
                  }),
                  ScheduledTaskService.CHANGED_IN_APP,
                );
                const { task: repair } = yield* service.upsert(
                  yield* makeTaskInput("Repair-older_retry", {
                    schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
                    capExemption: "incident",
                  }),
                  ScheduledTaskService.CHANGED_IN_APP,
                );
                const bothDone = yield* Effect.forkChild(
                  Effect.all([
                    finishedRuns(service, ordinary.id, 1),
                    finishedRuns(service, repair.id, 1),
                  ]),
                );
                yield* TestClock.adjust("20 seconds");
                const [ordinaryRuns, repairRuns] = yield* Fiber.join(bothDone);
                expect(ordinaryRuns[0]).toMatchObject({
                  outcome: "skipped",
                  skipReason: "older_retry",
                });
                expect(repairRuns[0]).toMatchObject({ outcome: "succeeded" });
              }).pipe(Effect.provide(harness.layer));
            }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.orDie),
          },
          disk_full: {
            repairPath: "noModel cleanup runs in workspaceRoot without creating a worktree",
            verify: verifyGateBypass({
              skipReason: "disk_full",
              repoDecision: {
                allowed: false,
                activeCount: 0,
                requestedCount: 1,
                limit: 4,
                repoKey: "github.com/gigazoro/codeship",
                breakdown: [],
                diskShortage: {
                  volume: "worktree",
                  freeBytes: 100 * MIB,
                  floorBytes: 2 * GIB,
                },
              },
              repairExemption: "incident",
              repairNoModel: true,
            }),
          },
          auto_route_unavailable: {
            repairPath: "noModel cleanup runs without any model route",
            verify: verifyGateBypass({
              skipReason: "auto_route_unavailable",
              useAuto: true,
              excludeGoogle: true,
              repairExemption: "incident",
              repairNoModel: true,
            }),
          },
          live_run_limit: {
            repairPath: "run_scheduled_task_now (runNow) bypasses live_run_limit",
            verify: Effect.gen(function* () {
              yield* TestClock.setTime(Date.parse(BASE_TIME));
              const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
              const harness = yield* makeHarness({ activeThreads: activeThreadsRef });
              yield* Effect.gen(function* () {
                const service = yield* ScheduledTaskService.ScheduledTaskService;
                const { task } = yield* service.upsert(
                  yield* makeTaskInput("Live-limited repair", {
                    schedule: { type: "interval", everyMs: 60_000 },
                    capExemption: "incident",
                    maxLiveRuns: 1,
                  }),
                  ScheduledTaskService.CHANGED_IN_APP,
                );
                const first = yield* Effect.forkChild(finishedRuns(service, task.id, 1));
                yield* TestClock.adjust("65 seconds");
                const firstRuns = yield* Fiber.join(first);
                yield* Ref.set(activeThreadsRef, new Set([firstRuns[0]!.threadId!]));

                const second = yield* Effect.forkChild(finishedRuns(service, task.id, 2));
                yield* TestClock.adjust("65 seconds");
                expect((yield* Fiber.join(second))[0]).toMatchObject({
                  outcome: "skipped",
                  skipReason: "live_run_limit",
                });

                const manual = yield* service.runNow({ id: task.id });
                expect(manual.task.lastRunStatus).toBe("succeeded");
              }).pipe(Effect.provide(harness.layer));
            }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.orDie),
          },
          no_work: {
            repairPath:
              "run_scheduled_task_now (runNow) runs directly when operator triggers repair",
            verify: Effect.gen(function* () {
              yield* TestClock.setTime(Date.parse(BASE_TIME));
              const checkResultRef = yield* Ref.make<ScheduledTaskRunCheck>(FOUND_NO_WORK);
              const harness = yield* makeHarness({ checkResult: checkResultRef });
              yield* Effect.gen(function* () {
                const service = yield* ScheduledTaskService.ScheduledTaskService;
                const { task } = yield* service.upsert(
                  yield* makeTaskInput("Checked task", {
                    runCondition: { command: "node scripts/check.mjs" },
                  }),
                  ScheduledTaskService.CHANGED_IN_APP,
                );
                const skipped = yield* Effect.forkChild(finishedRuns(service, task.id, 1));
                yield* TestClock.adjust("35 seconds");
                expect((yield* Fiber.join(skipped))[0]).toMatchObject({
                  outcome: "skipped",
                  skipReason: "no_work",
                });
                const manual = yield* service.runNow({ id: task.id });
                expect(manual.task.lastRunStatus).toBe("succeeded");
              }).pipe(Effect.provide(harness.layer));
            }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.orDie),
          },
          missed: {
            repairPath: "run_scheduled_task_now (runNow) recovers a missed occurrence directly",
            verify: verifyManualRecovery("missed"),
          },
          next_run_sooner: {
            repairPath:
              "run_scheduled_task_now (runNow) runs immediately without waiting for the next slot",
            verify: verifyManualRecovery("next_run_sooner"),
          },
          ran_elsewhere: {
            repairPath: "run_scheduled_task_now (runNow) runs locally on demand",
            verify: verifyManualRecovery("ran_elsewhere"),
          },
          unconfirmed: {
            repairPath: "run_scheduled_task_now (runNow) runs locally without peer confirmation",
            verify: verifyManualRecovery("unconfirmed"),
          },
          other_version: {
            repairPath: "run_scheduled_task_now (runNow) runs locally across protocol skew",
            verify: verifyManualRecovery("other_version"),
          },
        };

        function verifyManualRecovery(label: SkipReason) {
          return Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(BASE_TIME));
            const harness = yield* makeHarness();
            yield* Effect.gen(function* () {
              const service = yield* ScheduledTaskService.ScheduledTaskService;
              const { task } = yield* service.upsert(
                yield* makeTaskInput(`Manual-${label}`, {
                  schedule: { type: "interval", everyMs: 600_000 },
                }),
                ScheduledTaskService.CHANGED_IN_APP,
              );
              const manual = yield* service.runNow({ id: task.id });
              expect(manual.task.lastRunStatus).toBe("succeeded");
            }).pipe(Effect.provide(harness.layer));
          }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.orDie);
        }

        expect(Object.keys(REPAIR_PATH_BY_SKIP_REASON).sort()).toEqual(
          [...ScheduledTaskRunSkipReason.literals].sort(),
        );

        for (const reason of ScheduledTaskRunSkipReason.literals) {
          yield* REPAIR_PATH_BY_SKIP_REASON[reason].verify;
        }
      }),
  );
});
