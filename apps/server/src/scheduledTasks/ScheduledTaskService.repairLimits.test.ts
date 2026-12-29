import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { MemoryShortage } from "@t3tools/contracts/hostMemory";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import * as AutoQuotaRoutingModule from "../orchestration-v2/AutoQuotaRouting.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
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
import * as PromptFileReader from "./PromptFileReader.ts";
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
const CLAUDE_A = ProviderInstanceId.make("claude-a");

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

const makeClaudeProvider = (
  instanceId: ProviderInstanceId,
  options: {
    readonly checkedAt: string;
    readonly sessionPercent?: number;
    readonly weeklyPercent?: number;
  },
): ServerProvider =>
  ({
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId,
    label: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    checkedAt: options.checkedAt,
    auth: {
      status: "authenticated",
      type: "claude",
      funding: "included",
      fundingScope: "account",
      email: `${instanceId}@example.com`,
    },
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        aliases: [],
        isCustom: false,
        funding: "included",
        capabilities: { optionDescriptors: [] },
      },
    ],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["full-access", "approval-required"],
    usageLimits: {
      checkedAt: options.checkedAt,
      accountReadAt: options.checkedAt,
      usageAllowed: true,
      windows: [
        ...(options.sessionPercent === undefined
          ? []
          : [
              {
                id: "five_hour",
                kind: "session" as const,
                label: "5h",
                usedPercent: options.sessionPercent,
                resetsAt: "2026-11-10T15:00:00.000Z",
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
                resetsAt: "2026-11-16T12:00:00.000Z",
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
  readonly failProjectionReads?: Ref.Ref<boolean>;
  readonly onSelectTarget?: Ref.Ref<Effect.Effect<void> | null>;
  readonly boundThreads?: Ref.Ref<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>;
  readonly checkResult?: Ref.Ref<ScheduledTaskRunCheck>;
  readonly onRunCondition?: (input: {
    readonly command: string;
    readonly cwd: string;
  }) => Effect.Effect<ScheduledTaskRunCheck>;
  readonly getThreadRecordsCalls?: Ref.Ref<Array<ThreadId>>;
  readonly threadRecordsById?: Ref.Ref<ReadonlyMap<ThreadId, Record<string, unknown>>>;
  readonly restartContinuationPending?: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  readonly repoAdmission?: Layer.Layer<RepoConcurrencyAdmission.RepoConcurrencyAdmission>;
  readonly peerCheck?: Layer.Layer<SharedTaskPeerCheck.SharedTaskPeerCheck>;
  readonly promptFiles?: Layer.Layer<PromptFileReader.PromptFileReader>;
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
    const failProjectionReadsRef = options?.failProjectionReads ?? (yield* Ref.make(false));
    const onSelectTargetRef =
      options?.onSelectTarget ?? (yield* Ref.make<Effect.Effect<void> | null>(null));
    const boundThreadsRef =
      options?.boundThreads ??
      (yield* Ref.make<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>(new Map()));
    const checkResultRef = options?.checkResult ?? (yield* Ref.make(FOUND_WORK));
    const launchedRef = yield* Ref.make<
      Array<{
        readonly title: string;
        readonly threadId: ThreadId;
        readonly worktree: boolean;
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
        readonly allowUsageReserve: boolean | undefined;
      }>
    >([]);
    const sentRef = yield* Ref.make<
      Array<{
        readonly threadId: ThreadId;
        readonly allowUsageReserve: boolean | undefined;
        readonly scheduledContinuation: ThreadManagementService.ThreadManagementSendInput["scheduledContinuation"];
      }>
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

    const { claimRepairStart, trackRepairStart, trackActiveRepair, isRepairBusy } =
      yield* MemoryAdmission.makeRepairStartGate;
    const memoryAdmission = MemoryAdmission.MemoryAdmission.of({
      shortage: Ref.get(memoryRef),
      shortageOn: () => Ref.get(memoryRef),
      largestHolder: Effect.succeed({ pid: 42, bytes: 8 * GIB, name: "node" }),
      claimRepairStart,
      trackRepairStart,
      trackActiveRepair,
      isRepairBusy,
    });
    const memoryLayer = Layer.succeed(MemoryAdmission.MemoryAdmission, memoryAdmission);

    const runConditionLayer = Layer.mock(RunConditionCheck.RunConditionCheck)({
      run: (input) =>
        Ref.update(checkCallsRef, (calls) => [
          ...calls,
          { command: input.command, cwd: input.cwd },
        ]).pipe(
          Effect.andThen(
            options?.onRunCondition !== undefined
              ? options.onRunCondition({ command: input.command, cwd: input.cwd })
              : Ref.get(checkResultRef),
          ),
        ),
    });

    const launchSeqRef = yield* Ref.make(0);
    const threadLaunchLayer = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      isNonGitProject: () => Effect.succeed(false),
      launch: (input) =>
        Effect.gen(function* () {
          const seq = yield* Ref.updateAndGet(launchSeqRef, (n) => n + 1);
          const threadId = input.threadId ?? ThreadId.make(`thread:${input.title}#${seq}`);
          yield* Ref.update(launchedRef, (items) => [
            ...items,
            {
              title: input.title,
              threadId,
              worktree: input.workspaceStrategy.type === "worktree",
              instanceId: input.modelSelection.instanceId,
              model: input.modelSelection.model,
              allowUsageReserve: input.initialMessage?.allowUsageReserve,
            },
          ]);
          return { threadId } as never;
        }),
    });

    const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.map(Ref.get(boundThreadsRef), (map) => map.get(threadId) ?? null),
      getThreadRecords: (threadId) =>
        Effect.gen(function* () {
          if (options?.getThreadRecordsCalls !== undefined) {
            yield* Ref.update(options.getThreadRecordsCalls, (ids) => [...ids, threadId]);
          }
          if (yield* Ref.get(failProjectionReadsRef)) {
            return yield* Effect.fail("projection offline" as never);
          }
          if (options?.threadRecordsById !== undefined) {
            const custom = (yield* Ref.get(options.threadRecordsById)).get(threadId);
            if (custom !== undefined) return custom as never;
          }
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const active = (yield* Ref.get(activeThreadsRef)).has(threadId);
          return (
            active ? activeThreadRecords(threadId, nowIso) : idleThreadRecords(threadId, nowIso)
          ) as never;
        }),
      restartContinuationPending: (run) =>
        options?.restartContinuationPending !== undefined
          ? options.restartContinuationPending(run)
          : Effect.succeed(false),
      sendToThread: (input) =>
        Ref.update(sentRef, (items) => [
          ...items,
          {
            threadId: input.threadId,
            allowUsageReserve: input.allowUsageReserve,
            scheduledContinuation: input.scheduledContinuation,
          },
        ]).pipe(Effect.as({} as never)),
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
        [CLAUDE_A]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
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
      layerSharedTaskDependencies(
        projects,
        options?.peerCheck,
        runConditionLayer,
        options?.promptFiles,
      ),
      Layer.mock(SecretRequests.SecretRequests)({}),
      providerRegistryLayer,
      instanceRegistryLayer,
      providerMcpLayer,
    );

    const projectionLayer = ProjectionStore.layer.pipe(Layer.provide(baseDeps));
    const routingDeps = Layer.mergeAll(baseDeps, projectionLayer);
    const rawAccountRoutingLayer = AccountRouting.layer.pipe(Layer.provide(routingDeps));
    const accountRoutingLayer = Layer.effect(
      AccountRouting.AccountRouting,
      Effect.gen(function* () {
        const inner = yield* AccountRouting.AccountRouting;
        return AccountRouting.AccountRouting.of({
          ...inner,
          failoverLaunch: (input) =>
            Effect.gen(function* () {
              const hook = yield* Ref.get(onSelectTargetRef);
              if (hook !== null) yield* hook;
              return yield* inner.failoverLaunch(input);
            }),
        });
      }),
    ).pipe(Layer.provide(rawAccountRoutingLayer));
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
      memoryAdmission,
      memoryRef,
      providersRef,
      activeThreadsRef,
      boundThreadsRef,
      checkResultRef,
      launchedRef,
      sentRef,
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

        const buildRealRepoAdmission = () => {
          const fourActiveThreads: ReadonlyArray<OrchestrationV2AppThread> = Array.from(
            { length: 4 },
            (_, i) =>
              ({
                id: ThreadId.make(`occupied-thread-${i}`),
                projectId: PROJECT_ID,
                title: `Occupied ${i}`,
                modelSelection: { instanceId: CODEX_A, model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
                createdAt: DateTime.makeUnsafe(BASE_TIME),
                updatedAt: DateTime.makeUnsafe(BASE_TIME),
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
          return RepoConcurrencyAdmission.layerLive({ limit: 4 }).pipe(
            Layer.provide(repoDeps),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { T3CODE_MACHINE_IMPLEMENTATION_SLOTS: "4" },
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
          repoAdmission: buildRealRepoAdmission(),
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
          const { task: passiveExempt } = yield* service.upsert(
            yield* makeTaskInput("Passive exempt research", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
              capExemption: "incident",
              intent: "research",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: planExempt } = yield* service.upsert(
            yield* makeTaskInput("Plan exempt diagnosis", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
              capExemption: "incident",
              interactionMode: "plan",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const busyTick = yield* Effect.forkChild(
            Effect.all([
              finishedRuns(service, secondMasquerade.id, 1),
              finishedRuns(service, secondRepair.id, 1),
              finishedRuns(service, passiveExempt.id, 1),
              finishedRuns(service, planExempt.id, 1),
            ]),
          );
          yield* TestClock.adjust("35 seconds");
          const [secondMasqueradeRuns, secondRepairRuns, passiveExemptRuns, planExemptRuns] =
            yield* Fiber.join(busyTick);
          expect(secondMasqueradeRuns[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "machine_full",
          });
          expect(secondRepairRuns[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "machine_full",
          });
          // Passive and plan-mode exempt tasks take zero implementation seats and never hit machine_full.
          expect(passiveExemptRuns[0]).toMatchObject({ outcome: "succeeded" });
          expect(planExemptRuns[0]).toMatchObject({ outcome: "succeeded" });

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
            verify: verifyFixedTimeSkipRecovery("missed"),
          },
          next_run_sooner: {
            repairPath:
              "run_scheduled_task_now (runNow) runs immediately without waiting for the next slot",
            verify: verifyFixedTimeSkipRecovery("next_run_sooner"),
          },
          ran_elsewhere: {
            repairPath: "run_scheduled_task_now (runNow) runs locally on demand",
            verify: verifyOneMachineSkipRecovery("ran_elsewhere"),
          },
          unconfirmed: {
            repairPath: "run_scheduled_task_now (runNow) runs locally without peer confirmation",
            verify: verifyOneMachineSkipRecovery("unconfirmed"),
          },
          other_version: {
            repairPath: "run_scheduled_task_now (runNow) runs locally across protocol skew",
            verify: verifyOneMachineSkipRecovery("other_version"),
          },
        };

        function verifyFixedTimeSkipRecovery(reason: "missed" | "next_run_sooner") {
          return Effect.gen(function* () {
            const atLocal = (day: number, hour: number, minute = 0) =>
              DateTime.toEpochMillis(
                DateTime.toUtc(
                  DateTime.makeZonedUnsafe(
                    { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
                    { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
                  ),
                ),
              );
            yield* TestClock.setTime(atLocal(1, 6, 0));
            const harness = yield* makeHarness();
            const task = yield* Effect.gen(function* () {
              const service = yield* ScheduledTaskService.ScheduledTaskService;
              return (yield* service.upsert(
                yield* makeTaskInput(`FixedTime-${reason}`, {
                  schedule: { type: "fixed_time", timeOfDay: "07:00" },
                  catchUpMissedRun: reason === "next_run_sooner",
                }),
                ScheduledTaskService.CHANGED_IN_APP,
              )).task;
            }).pipe(Effect.provide(harness.layer));

            // Move the clock while the service is stopped (simulating app downtime across 07:00).
            // At 21:00 (14h late, 10h until next 07:00): catchUp=false records `missed`,
            // catchUp=true records `next_run_sooner`.
            yield* TestClock.setTime(atLocal(1, 21, 0));
            yield* Effect.gen(function* () {
              const service = yield* ScheduledTaskService.ScheduledTaskService;
              const skipped = yield* Effect.forkChild(finishedRuns(service, task.id, 1));
              yield* TestClock.adjust("6 seconds");
              const runs = yield* Fiber.join(skipped);
              expect(runs[0]).toMatchObject({ outcome: "skipped", skipReason: reason });

              const manual = yield* service.runNow({ id: task.id });
              expect(manual.task.lastRunStatus).toBe("succeeded");
            }).pipe(Effect.provide(harness.layer));
          }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.orDie);
        }

        function verifyOneMachineSkipRecovery(
          reason: "ran_elsewhere" | "unconfirmed" | "other_version",
        ) {
          return Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(BASE_TIME));
            const otherPeer = EnvironmentId.make("environment-other");
            const thirdPeer = EnvironmentId.make("environment-third");
            const peerOrder =
              reason === "unconfirmed"
                ? [HERE_ENVIRONMENT_ID, otherPeer, thirdPeer]
                : [HERE_ENVIRONMENT_ID, otherPeer];
            const peerCheck = Layer.mock(SharedTaskPeerCheck.SharedTaskPeerCheck)({
              linkedEnvironmentIds: Effect.succeed(
                reason === "unconfirmed" ? [otherPeer, thirdPeer] : [otherPeer],
              ),
              linkStatus: Effect.succeed({ enabled: true, links: [] }),
              check: () =>
                Effect.succeed(
                  reason === "ran_elsewhere"
                    ? {
                        ranOn: otherPeer,
                        working: false,
                        noWork: null,
                        liveRunsElsewhere: [],
                        unchecked: [],
                        otherVersion: [],
                      }
                    : reason === "other_version"
                      ? {
                          ranOn: null,
                          working: false,
                          noWork: null,
                          liveRunsElsewhere: [],
                          unchecked: [],
                          otherVersion: [otherPeer],
                        }
                      : {
                          ranOn: null,
                          working: false,
                          noWork: null,
                          liveRunsElsewhere: [],
                          unchecked: [
                            { environmentId: otherPeer, reason: "offline" as const },
                            { environmentId: thirdPeer, reason: "offline" as const },
                          ],
                          otherVersion: [],
                        },
                ),
              claim: () =>
                Effect.succeed(
                  reason === "unconfirmed"
                    ? {
                        answered: [],
                        unchecked: [
                          { environmentId: otherPeer, reason: "offline" as const },
                          { environmentId: thirdPeer, reason: "offline" as const },
                        ],
                      }
                    : { answered: [], unchecked: [] },
                ),
              unconfirmedWitnessSupport: () => Effect.succeed([]),
            });
            const harness = yield* makeHarness({ peerCheck });
            yield* Effect.gen(function* () {
              const service = yield* ScheduledTaskService.ScheduledTaskService;
              const { task } = yield* service.upsert(
                yield* makeTaskInput(`OneMachine-${reason}`, {
                  schedule: { type: "interval", everyMs: 600_000 },
                  shared: {
                    project: { type: "none" },
                    runOn: "one",
                    machineOrder: peerOrder,
                    excludedEnvironmentIds: [],
                  },
                }),
                ScheduledTaskService.CHANGED_IN_APP,
              );
              const skipped = yield* Effect.forkChild(finishedRuns(service, task.id, 1));
              yield* TestClock.adjust("10 minutes");
              yield* TestClock.adjust("5 seconds");
              const runs = yield* Fiber.join(skipped);
              expect(runs[0]).toMatchObject({ outcome: "skipped", skipReason: reason });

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

  it.effect(
    "threads allowUsageReserve through multi-account pinned, cross-provider fallback, Auto, and started bound-Auto scheduled routing",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        // codex-a is at 90% 5h usage (inside >=88% reserve, with earlier weekly reset) while codex-b is at 20%.
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeCodexProvider(CODEX_A, {
            checkedAt: BASE_TIME,
            sessionPercent: 90,
            weeklyPercent: 20,
            weeklyResetsAt: "2026-11-12T12:00:00.000Z",
            usageAllowed: true,
          }),
          makeCodexProvider(CODEX_B, {
            checkedAt: BASE_TIME,
            sessionPercent: 20,
            weeklyPercent: 20,
            weeklyResetsAt: "2026-11-16T12:00:00.000Z",
            usageAllowed: true,
          }),
          makeClaudeProvider(CLAUDE_A, {
            checkedAt: BASE_TIME,
            sessionPercent: 20,
            weeklyPercent: 20,
          }),
        ]);
        const boundAutoId = ThreadId.make("thread:bound-started-auto");
        const boundPinnedId = ThreadId.make("thread:bound-started-pinned");
        const boundThreadsRef = yield* Ref.make<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>(
          new Map([
            [
              boundAutoId,
              {
                id: boundAutoId,
                projectId: PROJECT_ID,
                modelSelection: { instanceId: CODEX_A, model: "gpt-5.4", quotaAwareAuto: true },
                autoRouteOwnerRunId: RunId.make("run:bound-auto-1"),
                latestRunId: RunId.make("run:bound-auto-1"),
                activeProviderThreadId: "provider-thread-auto",
                providerInstanceId: CODEX_A,
                runtimeMode: "full-access",
                interactionMode: "default",
                worktreePath: null,
                archivedAt: null,
                deletedAt: null,
                tags: [],
              } as unknown as OrchestrationV2ThreadShell,
            ],
            [
              boundPinnedId,
              {
                id: boundPinnedId,
                projectId: PROJECT_ID,
                modelSelection: { instanceId: CODEX_A, model: "gpt-5.4" },
                latestRunId: RunId.make("run:bound-pinned-1"),
                activeProviderThreadId: "provider-thread-pinned",
                providerInstanceId: CODEX_A,
                runtimeMode: "full-access",
                interactionMode: "default",
                worktreePath: null,
                archivedAt: null,
                deletedAt: null,
                tags: [],
              } as unknown as OrchestrationV2ThreadShell,
            ],
          ]),
        );

        const harness = yield* makeHarness({
          providers: providersRef,
          boundThreads: boundThreadsRef,
          withAutoQuota: true,
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const accountRouting = yield* AccountRouting.AccountRouting;
          const quotaRouting = yield* AutoQuotaRoutingModule.AutoQuotaRouting;

          // 1. Pinned multi-account: ordinary task pinned to codex-a (90%) fails over to codex-b (20%).
          const { task: pinnedTask } = yield* service.upsert(
            yield* makeTaskInput("Ordinary pinned multi-account", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          // 2. Auto multi-account: ordinary task launches with allowUsageReserve: false and selects codex-b.
          const { task: autoTask } = yield* service.upsert(
            yield* makeTaskInput("Ordinary Auto multi-account", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              modelSelection: { instanceId: CODEX_A, model: "gpt-5.4", quotaAwareAuto: true },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          // 3. Bound started pinned thread: sends allowUsageReserve: false so continuation routes to codex-b.
          const { task: boundPinnedTask } = yield* service.upsert(
            yield* makeTaskInput("Ordinary bound pinned", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              threadId: boundPinnedId,
              threadMode: "continue",
              workspaceStrategy: { type: "root" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );

          const tick1 = yield* Effect.forkChild(
            Effect.all([
              finishedRuns(service, pinnedTask.id, 1),
              finishedRuns(service, autoTask.id, 1),
              finishedRuns(service, boundPinnedTask.id, 1),
            ]),
          );
          yield* TestClock.adjust("35 seconds");
          const [pinnedRuns, autoRuns, boundPinnedRuns] = yield* Fiber.join(tick1);
          expect(pinnedRuns[0]).toMatchObject({ outcome: "succeeded" });
          expect(autoRuns[0]).toMatchObject({ outcome: "succeeded" });
          expect(boundPinnedRuns[0]).toMatchObject({ outcome: "succeeded" });

          const launches = yield* Ref.get(harness.launchedRef);
          const pinnedLaunch = launches.find((l) => l.title === "Ordinary pinned multi-account");
          expect(pinnedLaunch).toMatchObject({ instanceId: CODEX_B, allowUsageReserve: false });
          const autoLaunch = launches.find((l) => l.title === "Ordinary Auto multi-account");
          expect(autoLaunch?.allowUsageReserve).toBe(false);

          // Real AutoQuotaRouting.select with workClass:"scheduled" and allowUsageReserve:false
          // avoids codex-a (90% reserve, earlier weekly reset) and selects codex-b (20%).
          const autoDecision = yield* quotaRouting.select({
            requestId: CommandId.make("cmd:auto-reserve-select"),
            requestedAtMs: Date.parse(BASE_TIME),
            projectId: PROJECT_ID,
            requesterThreadId: ThreadId.make("thread:auto-select"),
            runtimeMode: "full-access",
            background: true,
            workClass: "scheduled",
            allowUsageReserve: false,
            accepts: () => true,
          });
          expect(autoDecision.selection.instanceId).toBe(CODEX_B);

          // Real AccountRouting.route with the sent allowUsageReserve:false moves bound pinned off codex-a to codex-b.
          const [sentBound] = yield* Ref.get(harness.sentRef);
          expect(sentBound).toMatchObject({ threadId: boundPinnedId, allowUsageReserve: false });
          const routedContinuation = yield* accountRouting.route({
            selection: { instanceId: CODEX_A, model: "gpt-5.4" },
            projectId: PROJECT_ID,
            currentInstanceId: CODEX_A,
            scheduled: true,
            allowUsageReserve: sentBound!.allowUsageReserve,
            scheduledContinuation: {
              ...sentBound!.scheduledContinuation,
              runtimeMode: "full-access",
            },
          });
          expect(routedContinuation.instanceId).toBe(CODEX_B);

          // 4. Cross-provider fallbackModelSelections when all Codex accounts are in reserve: moves to claude-a.
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 90,
              weeklyPercent: 20,
              usageAllowed: true,
            }),
            makeClaudeProvider(CLAUDE_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 20,
              weeklyPercent: 20,
            }),
          ]);
          const { task: crossFallbackTask } = yield* service.upsert(
            yield* makeTaskInput("Ordinary cross-provider fallback", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
              fallbackModelSelections: [{ instanceId: CLAUDE_A, model: "claude-sonnet-4-6" }],
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const tick2 = yield* Effect.forkChild(finishedRuns(service, crossFallbackTask.id, 1));
          yield* TestClock.adjust("35 seconds");
          expect((yield* Fiber.join(tick2))[0]).toMatchObject({ outcome: "succeeded" });
          const crossLaunch = (yield* Ref.get(harness.launchedRef)).find(
            (l) => l.title === "Ordinary cross-provider fallback",
          );
          expect(crossLaunch).toMatchObject({ instanceId: CLAUDE_A, allowUsageReserve: false });

          // 5. Started bound Auto thread on a single account in reserve: ordinary scheduled task is held back.
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 90,
              weeklyPercent: 20,
              usageAllowed: true,
            }),
          ]);
          const { task: boundAutoTask } = yield* service.upsert(
            yield* makeTaskInput("Ordinary bound started Auto", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:40.000Z" },
              threadId: boundAutoId,
              threadMode: "continue",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: CODEX_A, model: "gpt-5.4", quotaAwareAuto: true },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const tick3 = yield* Effect.forkChild(finishedRuns(service, boundAutoTask.id, 1));
          yield* TestClock.adjust("40 seconds");
          expect((yield* Fiber.join(tick3))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "usage_limited",
          });
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "serializes concurrent promptFile repair launches under memory reserve so at most one starts at a time",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
        const gateReadsRef = yield* Ref.make(false);
        const firstReadStarted = yield* Deferred.make<string>();
        const releaseFirstRead = yield* Deferred.make<void>();
        const readCalls = yield* Ref.make<ReadonlyArray<string>>([]);
        const promptFiles = Layer.mock(PromptFileReader.PromptFileReader)({
          read: ({ path }) =>
            Effect.gen(function* () {
              if (yield* Ref.get(gateReadsRef)) {
                const count = yield* Ref.modify(readCalls, (list) => {
                  const next = [...list, path];
                  return [next.length, next] as const;
                });
                if (count === 1) {
                  yield* Deferred.succeed(firstReadStarted, path);
                  yield* Deferred.await(releaseFirstRead);
                }
              }
              return { text: `Prompt from ${path}`, ref: "HEAD", commit: "a".repeat(40) };
            }),
        });
        const harness = yield* makeHarness({ memory: memoryRef, promptFiles });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task: repairA } = yield* service.upsert(
            yield* makeTaskInput("PromptFile Repair A", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              capExemption: "incident",
              promptFile: "automations/repair-a.md",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: repairB } = yield* service.upsert(
            yield* makeTaskInput("PromptFile Repair B", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              capExemption: "broken_main",
              promptFile: "automations/repair-b.md",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          yield* Ref.set(gateReadsRef, true);

          const bDone = yield* Effect.forkChild(finishedRuns(service, repairB.id, 1));
          const aDone = yield* Effect.forkChild(finishedRuns(service, repairA.id, 1));
          yield* TestClock.adjust("35 seconds");
          // Whichever repair won the tie is mid-promptFile-fetch; the other on the same poll must
          // be skipped with memory rather than forked concurrently.
          const startedPath = yield* Deferred.await(firstReadStarted);
          const [firstDone, secondDone] =
            startedPath === "automations/repair-a.md" ? [aDone, bDone] : [bDone, aDone];
          const secondRuns = yield* Fiber.join(secondDone);
          expect(secondRuns[0]).toMatchObject({ outcome: "skipped", skipReason: "memory" });
          expect(yield* Ref.get(readCalls)).toEqual([startedPath]);

          yield* Deferred.succeed(releaseFirstRead, undefined);
          const firstRuns = yield* Fiber.join(firstDone);
          expect(firstRuns[0]).toMatchObject({ outcome: "succeeded" });
          expect(yield* Ref.get(harness.launchedRef)).toHaveLength(1);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "rechecks usage after async promptFile fetch for ordinary, repair, and runCondition+promptFile tasks",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeCodexProvider(CODEX_A, {
            checkedAt: BASE_TIME,
            sessionPercent: 20,
            weeklyPercent: 20,
          }),
        ]);
        const gateRef = yield* Ref.make<{
          readonly started: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        } | null>(null);
        const promptFiles = Layer.mock(PromptFileReader.PromptFileReader)({
          read: ({ path }) =>
            Effect.gen(function* () {
              const gate = yield* Ref.get(gateRef);
              if (gate !== null) {
                yield* Deferred.succeed(gate.started, undefined);
                yield* Deferred.await(gate.release);
              }
              return { text: `Prompt from ${path}`, ref: "HEAD", commit: "a".repeat(40) };
            }),
        });
        const harness = yield* makeHarness({ providers: providersRef, promptFiles });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          // 1. Ordinary promptFile task: usage rises 20% -> 90% (reserve) during fetch -> usage_limited.
          const { task: ordinary } = yield* service.upsert(
            yield* makeTaskInput("Ordinary promptFile drift", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              promptFile: "automations/ordinary.md",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const gate1 = {
            started: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          yield* Ref.set(gateRef, gate1);
          const done1 = yield* Effect.forkChild(finishedRuns(service, ordinary.id, 1));
          yield* TestClock.adjust("35 seconds");
          yield* Deferred.await(gate1.started);
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 90,
              weeklyPercent: 20,
              usageAllowed: true,
            }),
          ]);
          yield* Deferred.succeed(gate1.release, undefined);
          expect((yield* Fiber.join(done1))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "usage_limited",
          });

          // 2. Repair promptFile task: starts in reserve (90%), drops to 100% during fetch -> usage_limited.
          const { task: repair } = yield* service.upsert(
            yield* makeTaskInput("Repair promptFile drift", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:05.000Z" },
              capExemption: "incident",
              promptFile: "automations/repair.md",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const gate2 = {
            started: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          yield* Ref.set(gateRef, gate2);
          const done2 = yield* Effect.forkChild(finishedRuns(service, repair.id, 1));
          yield* TestClock.adjust("35 seconds");
          yield* Deferred.await(gate2.started);
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 100,
              weeklyPercent: 20,
              usageAllowed: false,
            }),
          ]);
          yield* Deferred.succeed(gate2.release, undefined);
          expect((yield* Fiber.join(done2))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "usage_limited",
          });

          // 3. Task with BOTH runCondition and promptFile: usage rises 20% -> 90% during fetch -> usage_limited.
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 20,
              weeklyPercent: 20,
            }),
          ]);
          yield* Ref.set(gateRef, null);
          const { task: checkedPrompt } = yield* service.upsert(
            yield* makeTaskInput("Checked promptFile drift", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:40.000Z" },
              runCondition: { command: "node check.mjs", timeoutSeconds: 30 },
              promptFile: "automations/checked.md",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const gate3 = {
            started: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          yield* Ref.set(gateRef, gate3);
          const done3 = yield* Effect.forkChild(finishedRuns(service, checkedPrompt.id, 1));
          yield* TestClock.adjust("35 seconds");
          yield* Deferred.await(gate3.started);
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 90,
              weeklyPercent: 20,
              usageAllowed: true,
            }),
          ]);
          yield* Deferred.succeed(gate3.release, undefined);
          expect((yield* Fiber.join(done3))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "usage_limited",
          });
          expect(yield* Ref.get(harness.launchedRef)).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "prevents a recurring repair task with maxLiveRuns > 1 from overlapping itself under memory reserve, usage reserve, and machine_full",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeCodexProvider(CODEX_A, {
            checkedAt: BASE_TIME,
            sessionPercent: 20,
            weeklyPercent: 20,
          }),
        ]);
        const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
        const machineFullRef = yield* Ref.make(false);
        const repoAdmission = RepoConcurrencyAdmission.layerTest({
          check: (input) =>
            Ref.get(machineFullRef).pipe(
              Effect.map((full) =>
                full && !input.allowOverMachineSeats
                  ? {
                      allowed: false,
                      activeCount: 1,
                      requestedCount: 1,
                      limit: 1,
                      repoKey: null,
                      breakdown: [],
                      gateFailure: "machine_full" as const,
                    }
                  : {
                      allowed: true,
                      activeCount: 1,
                      requestedCount: 1,
                      limit: 1,
                      repoKey: null,
                      breakdown: [],
                    },
              ),
            ),
        });
        const harness = yield* makeHarness({
          memory: memoryRef,
          providers: providersRef,
          activeThreads: activeThreadsRef,
          repoAdmission,
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task: recurring } = yield* service.upsert(
            yield* makeTaskInput("Recurring Self-Overlap Repair", {
              schedule: { type: "interval", everyMs: 60_000 },
              capExemption: "incident",
              maxLiveRuns: 2,
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );

          // Run 1 starts under memory reserve; mark its thread active.
          const r1 = yield* Effect.forkChild(finishedRuns(service, recurring.id, 1));
          yield* TestClock.adjust("65 seconds");
          expect((yield* Fiber.join(r1))[0]).toMatchObject({ outcome: "succeeded" });
          const thread1 = (yield* Ref.get(harness.launchedRef))[0]!.threadId;
          yield* Ref.set(activeThreadsRef, new Set([thread1]));

          // Run 2 under memory reserve while Run 1 is still active -> skipped with memory.
          const r2 = yield* Effect.forkChild(finishedRuns(service, recurring.id, 2));
          yield* TestClock.adjust("65 seconds");
          expect((yield* Fiber.join(r2))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });

          // Memory recovers, usage enters reserve (90%) while Run 1 is still active -> usage_limited.
          yield* Ref.set(memoryRef, null);
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 90,
              weeklyPercent: 20,
              usageAllowed: true,
            }),
          ]);
          const r3 = yield* Effect.forkChild(finishedRuns(service, recurring.id, 3));
          yield* TestClock.adjust("65 seconds");
          expect((yield* Fiber.join(r3))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "usage_limited",
          });

          // Usage recovers, machine seats fill while Run 1 is still active -> machine_full.
          yield* Ref.set(providersRef, [
            makeCodexProvider(CODEX_A, {
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              sessionPercent: 20,
              weeklyPercent: 20,
            }),
          ]);
          yield* Ref.set(machineFullRef, true);
          const r4 = yield* Effect.forkChild(finishedRuns(service, recurring.id, 4));
          yield* TestClock.adjust("65 seconds");
          expect((yield* Fiber.join(r4))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "machine_full",
          });
          expect(yield* Ref.get(harness.launchedRef)).toHaveLength(1);

          // Once Run 1 finishes, the recurring repair is allowed to launch again under memory reserve.
          yield* Ref.set(machineFullRef, false);
          yield* Ref.set(memoryRef, MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
          yield* Ref.set(activeThreadsRef, new Set());
          const r5 = yield* Effect.forkChild(finishedRuns(service, recurring.id, 5));
          yield* TestClock.adjust("65 seconds");
          expect((yield* Fiber.join(r5))[0]).toMatchObject({ outcome: "succeeded" });
          expect(yield* Ref.get(harness.launchedRef)).toHaveLength(2);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "shares one machine-wide repair memory reservation across ScheduledTaskService and MCP delegation in both directions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
        const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
        const gateRef = yield* Ref.make<{
          readonly started: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        } | null>(null);
        const promptFiles = Layer.mock(PromptFileReader.PromptFileReader)({
          read: ({ path }) =>
            Effect.gen(function* () {
              const gate = yield* Ref.get(gateRef);
              if (gate !== null) {
                yield* Deferred.succeed(gate.started, undefined);
                yield* Deferred.await(gate.release);
              }
              return { text: `Prompt from ${path}`, ref: "HEAD", commit: "a".repeat(40) };
            }),
        });
        const harness = yield* makeHarness({
          memory: memoryRef,
          activeThreads: activeThreadsRef,
          promptFiles,
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          // Direction 1 (MCP -> Scheduled): MCP holds repair slot (starting & bound) -> scheduled repair skips with memory.
          const mcpActive = yield* Ref.make(true);
          const mcpClaim = yield* OrchestratorMcpService.requireMemoryForDelegation(
            harness.memoryAdmission,
            "incident",
            () => Ref.get(mcpActive),
          );
          expect(mcpClaim?.admitted).toBe(true);

          const { task: scheduled1 } = yield* service.upsert(
            yield* makeTaskInput("Scheduled Repair Blocked By MCP", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              capExemption: "broken_main",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const s1SkippedWhileStarting = yield* Effect.forkChild(
            finishedRuns(service, scheduled1.id, 1),
          );
          yield* TestClock.adjust("35 seconds");
          expect((yield* Fiber.join(s1SkippedWhileStarting))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });

          // Bind MCP claim to an active thread; scheduled retry still skips with memory.
          yield* mcpClaim!.bind("thread:mcp-repair-1");
          const s1SkippedWhileBound = yield* Effect.forkChild(
            finishedRuns(service, scheduled1.id, 2),
          );
          yield* TestClock.adjust("5 minutes");
          expect((yield* Fiber.join(s1SkippedWhileBound))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });

          // Once MCP thread completes, scheduled repair succeeds.
          yield* Ref.set(mcpActive, false);
          const s1Succeeded = yield* Effect.forkChild(finishedRuns(service, scheduled1.id, 3));
          yield* TestClock.adjust("5 minutes");
          expect((yield* Fiber.join(s1Succeeded))[0]).toMatchObject({ outcome: "succeeded" });

          // Direction 2 (Scheduled -> MCP): Scheduled promptFile repair is starting -> MCP is refused with memory_short.
          const { task: scheduled2 } = yield* service.upsert(
            yield* makeTaskInput("Scheduled PromptFile Blocks MCP", {
              schedule: { type: "once", runAt: "2026-11-10T12:11:30.000Z" },
              capExemption: "incident",
              promptFile: "automations/scheduled-blocks-mcp.md",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const gate = {
            started: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          yield* Ref.set(gateRef, gate);
          const s2Done = yield* Effect.forkChild(finishedRuns(service, scheduled2.id, 1));
          yield* TestClock.adjust("70 seconds");
          yield* Deferred.await(gate.started);

          const mcpRefusedWhileStarting = yield* OrchestratorMcpService.requireMemoryForDelegation(
            harness.memoryAdmission,
            "incident",
          ).pipe(Effect.flip);
          expect(mcpRefusedWhileStarting.code).toBe("memory_short");

          // Let scheduled repair finish launching and mark its thread active -> MCP is still refused.
          yield* Deferred.succeed(gate.release, undefined);
          expect((yield* Fiber.join(s2Done))[0]).toMatchObject({ outcome: "succeeded" });
          const launched2 = (yield* Ref.get(harness.launchedRef)).find(
            (item) => item.title === "Scheduled PromptFile Blocks MCP",
          )!;
          yield* Ref.set(activeThreadsRef, new Set([launched2.threadId]));
          const mcpRefusedWhileBound = yield* OrchestratorMcpService.requireMemoryForDelegation(
            harness.memoryAdmission,
            "broken_main",
          ).pipe(Effect.flip);
          expect(mcpRefusedWhileBound.code).toBe("memory_short");

          // Once scheduled thread finishes, MCP is admitted again.
          yield* Ref.set(activeThreadsRef, new Set());
          const mcpAdmittedAfterScheduled =
            yield* OrchestratorMcpService.requireMemoryForDelegation(
              harness.memoryAdmission,
              "broken_main",
            );
          expect(mcpAdmittedAfterScheduled?.admitted).toBe(true);
          yield* mcpAdmittedAfterScheduled!.release;

          // Direction 3 (Healthy-to-short transition): Scheduled repair starts under healthy memory,
          // then memory drops into reserve while active -> MCP is refused until it finishes.
          yield* Ref.set(gateRef, null);
          yield* Ref.set(memoryRef, null);
          const { task: scheduledHealthy } = yield* service.upsert(
            yield* makeTaskInput("Healthy Start Then Short Memory", {
              schedule: { type: "once", runAt: "2026-11-10T12:12:30.000Z" },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const s3Done = yield* Effect.forkChild(finishedRuns(service, scheduledHealthy.id, 1));
          yield* TestClock.adjust("70 seconds");
          expect((yield* Fiber.join(s3Done))[0]).toMatchObject({ outcome: "succeeded" });
          const launched3 = (yield* Ref.get(harness.launchedRef)).find(
            (item) => item.title === "Healthy Start Then Short Memory",
          )!;
          yield* Ref.set(activeThreadsRef, new Set([launched3.threadId]));
          yield* Ref.set(memoryRef, MEMORY_BELOW_RESERVE_ABOVE_FLOOR);

          const mcpRefusedAfterTransition =
            yield* OrchestratorMcpService.requireMemoryForDelegation(
              harness.memoryAdmission,
              "incident",
            ).pipe(Effect.flip);
          expect(mcpRefusedAfterTransition.code).toBe("memory_short");

          yield* Ref.set(activeThreadsRef, new Set());
          const mcpAdmittedAfterHealthy = yield* OrchestratorMcpService.requireMemoryForDelegation(
            harness.memoryAdmission,
            "incident",
          );
          expect(mcpAdmittedAfterHealthy?.admitted).toBe(true);
          yield* mcpAdmittedAfterHealthy!.release;
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "fails closed on projection errors during repair occupancy checks, retains bound reservations across task deletion, and tracks healthy-memory in-flight starts",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
        const activeThreadsRef = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
        const failProjectionReadsRef = yield* Ref.make(false);
        const gateRef = yield* Ref.make<{
          readonly started: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        } | null>(null);
        const promptFiles = Layer.mock(PromptFileReader.PromptFileReader)({
          read: ({ path }) =>
            Effect.gen(function* () {
              const gate = yield* Ref.get(gateRef);
              if (gate !== null) {
                yield* Deferred.succeed(gate.started, undefined);
                yield* Deferred.await(gate.release);
              }
              return { text: `Prompt from ${path}`, ref: "HEAD", commit: "a".repeat(40) };
            }),
        });
        const harness = yield* makeHarness({
          memory: memoryRef,
          activeThreads: activeThreadsRef,
          failProjectionReads: failProjectionReadsRef,
          promptFiles,
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task: recurring } = yield* service.upsert(
            yield* makeTaskInput("Fail-Closed Recurring Repair", {
              schedule: { type: "interval", everyMs: 60_000 },
              capExemption: "incident",
              maxLiveRuns: 2,
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );

          // Launch Run 1 and keep its thread active.
          const r1 = yield* Effect.forkChild(finishedRuns(service, recurring.id, 1));
          yield* TestClock.adjust("65 seconds");
          expect((yield* Fiber.join(r1))[0]).toMatchObject({ outcome: "succeeded" });
          const thread1 = (yield* Ref.get(harness.launchedRef))[0]!.threadId;
          yield* Ref.set(activeThreadsRef, new Set([thread1]));

          // 1. Projection failure must NOT drop occupancy: Run 2 skips with memory AND MCP is refused.
          yield* Ref.set(failProjectionReadsRef, true);
          const r2 = yield* Effect.forkChild(finishedRuns(service, recurring.id, 2));
          yield* TestClock.adjust("65 seconds");
          expect((yield* Fiber.join(r2))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });
          const mcpRefusedOnProjError = yield* OrchestratorMcpService.requireMemoryForDelegation(
            harness.memoryAdmission,
            "broken_main",
          ).pipe(Effect.flip);
          expect(mcpRefusedOnProjError.code).toBe("memory_short");
          expect(yield* Ref.get(harness.launchedRef)).toHaveLength(1);

          // 2. Deleting the scheduled task while its launched thread still runs must NOT release the reservation.
          yield* Ref.set(failProjectionReadsRef, false);
          yield* service.delete({ id: recurring.id });
          const mcpRefusedAfterDelete = yield* OrchestratorMcpService.requireMemoryForDelegation(
            harness.memoryAdmission,
            "broken_main",
          ).pipe(Effect.flip);
          expect(mcpRefusedAfterDelete.code).toBe("memory_short");

          // Once the thread actually finishes, MCP is admitted again.
          yield* Ref.set(activeThreadsRef, new Set());
          const mcpAfterIdle = yield* OrchestratorMcpService.requireMemoryForDelegation(
            harness.memoryAdmission,
            "broken_main",
          );
          expect(mcpAfterIdle?.admitted).toBe(true);
          yield* mcpAfterIdle!.release;

          // 3. Healthy-memory launch race: scheduled repair starts while memory is healthy and pauses
          // mid-promptFile BEFORE thread registration; memory drops to reserve -> MCP MUST be refused.
          yield* Ref.set(memoryRef, null);
          const { task: healthyFlight } = yield* service.upsert(
            yield* makeTaskInput("Healthy In-Flight Repair", {
              schedule: { type: "once", runAt: "2026-11-10T12:03:00.000Z" },
              capExemption: "incident",
              promptFile: "automations/healthy-flight.md",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const gate = {
            started: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          yield* Ref.set(gateRef, gate);
          const flightDone = yield* Effect.forkChild(finishedRuns(service, healthyFlight.id, 1));
          yield* TestClock.adjust("65 seconds");
          yield* Deferred.await(gate.started);

          // Drop memory into reserve BEFORE thread registration finishes.
          yield* Ref.set(memoryRef, MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
          const mcpRefusedMidFlight = yield* OrchestratorMcpService.requireMemoryForDelegation(
            harness.memoryAdmission,
            "broken_main",
          ).pipe(Effect.flip);
          expect(mcpRefusedMidFlight.code).toBe("memory_short");

          yield* Deferred.succeed(gate.release, undefined);
          expect((yield* Fiber.join(flightDone))[0]).toMatchObject({ outcome: "succeeded" });
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "rechecks fleet pause and memory hard floor after async account selection before launching",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(null);
        const onSelectTargetRef = yield* Ref.make<Effect.Effect<void> | null>(null);
        const harness = yield* makeHarness({
          memory: memoryRef,
          onSelectTarget: onSelectTargetRef,
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          // 1. Memory drops to 256 MiB hard floor during async selectTarget -> skips with memory, launches nothing.
          yield* Ref.set(onSelectTargetRef, Ref.set(memoryRef, MEMORY_BELOW_HARD_FLOOR_LINUX));
          const { task: hardFloorDrift } = yield* service.upsert(
            yield* makeTaskInput("Hard Floor During SelectTarget", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const d1 = yield* Effect.forkChild(finishedRuns(service, hardFloorDrift.id, 1));
          yield* TestClock.adjust("35 seconds");
          expect((yield* Fiber.join(d1))[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });
          expect(yield* Ref.get(harness.launchedRef)).toEqual([]);

          // 2. Fleet pause lands during async selectTarget -> task is held and launches nothing.
          yield* Ref.set(memoryRef, null);
          const selectEntered = yield* Deferred.make<void>();
          const releaseSelect = yield* Deferred.make<void>();
          yield* Ref.set(
            onSelectTargetRef,
            Deferred.succeed(selectEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSelect)),
            ),
          );
          const { task: pauseDrift } = yield* service.upsert(
            yield* makeTaskInput("Fleet Pause During SelectTarget", {
              schedule: { type: "once", runAt: "2026-11-10T12:01:05.000Z" },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const adjustFiber = yield* Effect.forkChild(TestClock.adjust("35 seconds"));
          yield* Deferred.await(selectEntered);
          yield* service.holdFleetPause({ pauseId: "pause-mid-select", held: true });
          yield* Deferred.succeed(releaseSelect, undefined);
          yield* Fiber.join(adjustFiber);
          expect(yield* Ref.get(harness.launchedRef)).toEqual([]);
          const listed = (yield* service.list()).tasks.find((t) => t.id === pauseDrift.id);
          expect(listed?.runCount).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "settles a completed no-model cleanup during fleet pause without executing it twice after release",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const checkEntered = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          onRunCondition: () =>
            Deferred.succeed(checkEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCheck)),
              Effect.as(FOUND_WORK),
            ),
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task } = yield* service.upsert(
            yield* makeTaskInput("Once Cleanup During Pause", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              runCondition: { command: "node ~/cleanup.mjs", timeoutSeconds: 60 },
              noModel: true,
              workspaceStrategy: { type: "root" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const done = yield* Effect.forkChild(finishedRuns(service, task.id, 1));
          yield* TestClock.adjust("35 seconds");
          yield* Deferred.await(checkEntered);
          // Fleet pause arrives while the no-model command is running.
          yield* service.holdFleetPause({ pauseId: "pause-during-no-model", held: true });
          yield* Deferred.succeed(releaseCheck, undefined);
          const runs = yield* Fiber.join(done);
          expect(runs).toHaveLength(1);
          expect(runs[0]).toMatchObject({ outcome: "succeeded" });

          // Releasing the fleet pause must NOT run the already-settled once cleanup a second time.
          yield* service.holdFleetPause({ pauseId: "pause-during-no-model", held: false });
          yield* TestClock.adjust("2 minutes");
          expect(yield* Ref.get(harness.checkCallsRef)).toHaveLength(1);
          expect((yield* service.listRuns({ id: task.id })).runs).toHaveLength(1);
          expect(yield* Ref.get(harness.launchedRef)).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "reserves manual no-model run request id before executing so interrupted retries never double-run",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const checkEntered = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const sql = yield* SqlClient.SqlClient;
        const harness = yield* makeHarness({
          onRunCondition: () =>
            Deferred.succeed(checkEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCheck)),
              Effect.as(FOUND_WORK),
            ),
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task } = yield* service.upsert(
            yield* makeTaskInput("Manual Idempotent Cleanup", {
              schedule: { type: "interval", everyMs: 60_000 },
              runCondition: { command: "node ~/cleanup.mjs", timeoutSeconds: 60 },
              noModel: true,
              workspaceStrategy: { type: "root" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const firstRun = yield* service
            .runNow({ id: task.id, requestKey: "manual-cleanup-key-1" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(checkEntered);

          // Pending request row must already exist with NULL result_json before the command returns.
          const pending = yield* sql<{
            readonly task_id: string;
            readonly result_json: string | null;
          }>`
            SELECT task_id, result_json FROM scheduled_task_manual_requests
            WHERE run_id = 'manual:manual-cleanup-key-1'
          `;
          expect(pending).toEqual([{ task_id: task.id, result_json: null }]);

          // Simulate a crash/restart leaving an interrupted request row with NULL result_json:
          // retrying that key must fail with unknown-result rather than re-running the command.
          yield* sql`
            INSERT INTO scheduled_task_manual_requests (run_id, task_id, result_json)
            VALUES ('manual:interrupted-cleanup-key', ${task.id}, NULL)
          `;
          const interruptedRetry = yield* service
            .runNow({ id: task.id, requestKey: "interrupted-cleanup-key" })
            .pipe(Effect.flip);
          expect(interruptedRetry.message).toContain("result is unknown");

          // Complete the first run and verify retrying the same key replays without re-running.
          yield* Deferred.succeed(releaseCheck, undefined);
          const completed = yield* Fiber.join(firstRun);
          expect(completed.threadId).toBeNull();
          expect(completed.task.lastRunStatus).toBe("succeeded");
          const replayed = yield* service.runNow({
            id: task.id,
            requestKey: "manual-cleanup-key-1",
          });
          expect(replayed.threadId).toBeNull();
          expect(replayed.task.runCount).toBe(completed.task.runCount);
          expect(yield* Ref.get(harness.checkCallsRef)).toHaveLength(1);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "excludes exempt repair and no-model memory refusals from ordinary memoryStarvation reporting",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_HARD_FLOOR_LINUX);
        const harness = yield* makeHarness({ memory: memoryRef });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task: noModelTask } = yield* service.upsert(
            yield* makeTaskInput("Starved NoModel Cleanup", {
              schedule: { type: "interval", everyMs: 10 * 60_000 },
              runCondition: { command: "node ~/cleanup.mjs", timeoutSeconds: 60 },
              noModel: true,
              workspaceStrategy: { type: "root" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const { task: repairTask } = yield* service.upsert(
            yield* makeTaskInput("Starved Incident Repair", {
              schedule: { type: "interval", everyMs: 10 * 60_000 },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          // Advance 75 minutes across multiple hard-floor memory refusals on non-ordinary tasks.
          for (let step = 0; step < 8; step++) {
            yield* TestClock.adjust("10 minutes");
          }
          expect(
            (yield* service.listRuns({ id: noModelTask.id })).runs.some(
              (run) => run.skipReason === "memory",
            ),
          ).toBe(true);
          expect(
            (yield* service.listRuns({ id: repairTask.id })).runs.some(
              (run) => run.skipReason === "memory",
            ),
          ).toBe(true);
          // Only exempt/no-model tasks were refused: ordinary memoryStarvation must remain null.
          expect(yield* service.memoryStarvation).toBeNull();
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "bounds repair occupancy lookup so inactive historical exempt tasks never trigger projection thread reads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
        const getThreadRecordsCalls = yield* Ref.make<Array<ThreadId>>([]);
        const sql = yield* SqlClient.SqlClient;
        const harness = yield* makeHarness({ memory: memoryRef, getThreadRecordsCalls });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          // Seed 12 inactive historical exempt tasks whose projection threads & runs are completed.
          for (let i = 0; i < 12; i++) {
            const { task: oldRepair } = yield* service.upsert(
              yield* makeTaskInput(`Historical Repair ${i}`, {
                enabled: false,
                schedule: { type: "interval", everyMs: 60 * 60_000 },
                capExemption: "incident",
              }),
              ScheduledTaskService.CHANGED_IN_APP,
            );
            const oldThreadId = ThreadId.make(`thread:historical-repair-${i}`);
            yield* sql`
              INSERT INTO scheduled_task_runs
                (run_id, task_id, trigger, started_at, completed_at, outcome, thread_id)
              VALUES
                (${`run:hist:${i}`}, ${oldRepair.id}, 'scheduled', '2026-11-01T10:00:00.000Z', '2026-11-01T10:05:00.000Z', 'succeeded', ${oldThreadId})
            `;
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads
                (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
              VALUES
                (${oldThreadId}, ${PROJECT_ID}, ${`Hist ${i}`}, 'codex', 'full-access', 'default', '2026-11-01T10:00:00.000Z', '2026-11-01T10:05:00.000Z', '{}')
            `;
            yield* sql`
              INSERT INTO orchestration_v2_projection_runs
                (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
              VALUES
                (${`v2run:hist:${i}`}, ${oldThreadId}, 1, 'codex', 'completed', '2026-11-01T10:00:00.000Z', '2026-11-01T10:05:00.000Z', '{}')
            `;
          }
          yield* Ref.set(getThreadRecordsCalls, []);

          // New repair starts while memory is in the reserve; none of the 12 historical completed
          // threads should ever be loaded through getThreadRecords.
          const { task: freshRepair } = yield* service.upsert(
            yield* makeTaskInput("Fresh Repair", {
              schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const done = yield* Effect.forkChild(finishedRuns(service, freshRepair.id, 1));
          yield* TestClock.adjust("35 seconds");
          expect((yield* Fiber.join(done))[0]).toMatchObject({ outcome: "succeeded" });
          expect(yield* Ref.get(getThreadRecordsCalls)).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "preserves pending subagent delivery, background tasks, and restart continuations in repair occupancy while ignoring post-completion human follow-ups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME));
        const memoryRef = yield* Ref.make<MemoryShortage | null>(MEMORY_BELOW_RESERVE_ABOVE_FLOOR);
        const threadRecordsById = yield* Ref.make<ReadonlyMap<ThreadId, Record<string, unknown>>>(
          new Map(),
        );
        const restartPendingRunIdRef = yield* Ref.make<string | null>(null);
        const sql = yield* SqlClient.SqlClient;
        const harness = yield* makeHarness({
          memory: memoryRef,
          threadRecordsById,
          restartContinuationPending: (run) =>
            Effect.map(Ref.get(restartPendingRunIdRef), (id) => id === run.id),
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task: holderTask } = yield* service.upsert(
            yield* makeTaskInput("Holder Repair", {
              enabled: false,
              schedule: { type: "interval", everyMs: 60 * 60_000 },
              capExemption: "incident",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const seedRepairThread = (
            threadId: ThreadId,
            runId: string,
            runStatus: string,
            startedAt: string,
          ) =>
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO scheduled_task_runs
                  (run_id, task_id, trigger, started_at, completed_at, outcome, thread_id)
                VALUES
                  (${`sched:${runId}`}, ${holderTask.id}, 'scheduled', ${startedAt}, ${startedAt}, 'succeeded', ${threadId})
              `;
              yield* sql`
                INSERT INTO orchestration_v2_projection_threads
                  (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
                VALUES
                  (${threadId}, ${PROJECT_ID}, 'Holder', 'codex', 'full-access', 'default', ${startedAt}, ${startedAt}, '{}')
              `;
              yield* sql`
                INSERT INTO orchestration_v2_projection_runs
                  (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
                VALUES
                  (${runId}, ${threadId}, 1, 'codex', ${runStatus}, ${startedAt}, ${startedAt}, '{}')
              `;
            });

          const tryRepairAt = (name: string, runAt: string) =>
            Effect.gen(function* () {
              const { task } = yield* service.upsert(
                yield* makeTaskInput(name, {
                  schedule: { type: "once", runAt },
                  capExemption: "incident",
                }),
                ScheduledTaskService.CHANGED_IN_APP,
              );
              const done = yield* Effect.forkChild(finishedRuns(service, task.id, 1));
              yield* TestClock.adjust("35 seconds");
              return (yield* Fiber.join(done))[0]!;
            });

          // 1. Completed repair run with a completed subagent whose completionDelivery is pending
          //    MUST NOT be skipped by the SQL prefilter and MUST block a second repair.
          const deliveryThread = ThreadId.make("thread:repair-pending-delivery");
          yield* seedRepairThread(
            deliveryThread,
            "v2run:delivery",
            "completed",
            "2026-11-10T11:50:00.000Z",
          );
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json)
            VALUES
              ('sub:delivery', ${deliveryThread}, 'v2run:delivery', 'node:1', 'codex', 'app_owned', 'completed', '2026-11-10T11:50:00.000Z', '{"completionDelivery":{"state":"pending"}}')
          `;
          yield* Ref.set(
            threadRecordsById,
            new Map([
              [
                deliveryThread,
                {
                  ...idleThreadRecords(deliveryThread, BASE_TIME),
                  runs: [
                    {
                      id: RunId.make("v2run:delivery"),
                      threadId: deliveryThread,
                      ordinal: 1,
                      status: "completed",
                      userMessageId: "msg:task:1",
                    },
                  ],
                  subagents: [
                    {
                      id: "sub:delivery",
                      runId: RunId.make("v2run:delivery"),
                      status: "completed",
                      completionDelivery: { state: "pending" },
                    },
                  ],
                },
              ],
            ]),
          );
          expect(
            yield* tryRepairAt("Blocked By Pending Delivery", "2026-11-10T12:00:30.000Z"),
          ).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });
          // Mark delivery delivered so it no longer blocks the next check.
          yield* sql`
            UPDATE orchestration_v2_projection_subagents
            SET payload_json = '{"completionDelivery":{"state":"delivered"}}'
            WHERE subagent_id = 'sub:delivery'
          `;
          yield* Ref.set(threadRecordsById, new Map());

          // 2. Completed repair run with pendingBackgroundTasks on its provider thread MUST block.
          const bgThread = ThreadId.make("thread:repair-pending-bg");
          yield* seedRepairThread(bgThread, "v2run:bg", "completed", "2026-11-10T11:51:00.000Z");
          yield* sql`
            INSERT INTO orchestration_v2_projection_provider_threads
              (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
            VALUES
              ('pt:bg', ${bgThread}, 'codex', 'idle', '2026-11-10T11:51:00.000Z', '{"pendingBackgroundTasks":[{"id":"bg-1","kind":"background_task","awaited":true}]}')
          `;
          yield* Ref.set(
            threadRecordsById,
            new Map([
              [
                bgThread,
                {
                  ...idleThreadRecords(bgThread, BASE_TIME),
                  runs: [
                    {
                      id: RunId.make("v2run:bg"),
                      threadId: bgThread,
                      ordinal: 1,
                      status: "completed",
                      userMessageId: "msg:bg:1",
                    },
                  ],
                  providerThreads: [
                    {
                      id: "pt:bg",
                      pendingBackgroundTasks: [
                        { id: "bg-1", kind: "background_task", awaited: true },
                      ],
                    },
                  ],
                },
              ],
            ]),
          );
          expect(
            yield* tryRepairAt("Blocked By Background Work", "2026-11-10T12:01:05.000Z"),
          ).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });
          yield* sql`
            UPDATE orchestration_v2_projection_provider_threads
            SET payload_json = '{"pendingBackgroundTasks":[]}'
            WHERE provider_thread_id = 'pt:bg'
          `;
          yield* Ref.set(threadRecordsById, new Map());

          // 3. Uncontinued interrupted repair run awaiting restart continuation MUST block.
          const restartThread = ThreadId.make("thread:repair-restart-pending");
          yield* seedRepairThread(
            restartThread,
            "v2run:restart",
            "interrupted",
            "2026-11-10T11:52:00.000Z",
          );
          yield* Ref.set(restartPendingRunIdRef, "v2run:restart");
          yield* Ref.set(
            threadRecordsById,
            new Map([
              [
                restartThread,
                {
                  ...idleThreadRecords(restartThread, BASE_TIME),
                  runs: [
                    {
                      id: RunId.make("v2run:restart"),
                      threadId: restartThread,
                      ordinal: 1,
                      status: "interrupted",
                      userMessageId: "msg:restart:1",
                    },
                  ],
                },
              ],
            ]),
          );
          expect(
            yield* tryRepairAt("Blocked By Restart Continuation", "2026-11-10T12:01:40.000Z"),
          ).toMatchObject({
            outcome: "skipped",
            skipReason: "memory",
          });
          yield* Ref.set(restartPendingRunIdRef, null);
          yield* Ref.set(threadRecordsById, new Map());

          // 4. Completed repair run followed by a human's own running message in the same thread
          //    is excluded by workForTask and MUST NOT block a new repair.
          const humanFollowupThread = ThreadId.make("thread:repair-human-followup");
          yield* seedRepairThread(
            humanFollowupThread,
            "v2run:task-done",
            "completed",
            "2026-11-10T11:53:00.000Z",
          );
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES
              ('v2run:human-later', ${humanFollowupThread}, 2, 'codex', 'running', '2026-11-10T11:54:00.000Z', NULL, '{}')
          `;
          yield* Ref.set(
            threadRecordsById,
            new Map([
              [
                humanFollowupThread,
                {
                  ...idleThreadRecords(humanFollowupThread, BASE_TIME),
                  runs: [
                    {
                      id: RunId.make("v2run:task-done"),
                      threadId: humanFollowupThread,
                      ordinal: 1,
                      status: "completed",
                      demandId: "demand:repair-task",
                      userMessageId: "msg:task-done",
                    },
                    {
                      id: RunId.make("v2run:human-later"),
                      threadId: humanFollowupThread,
                      ordinal: 2,
                      status: "running",
                      demandId: "demand:human-followup",
                      userMessageId: "msg:human-later",
                    },
                  ],
                  messages: [
                    {
                      id: "msg:task-done",
                      createdBy: "agent",
                      creationSource: "server",
                      text: "Scheduled repair prompt",
                    },
                    {
                      id: "msg:human-later",
                      createdBy: "user",
                      creationSource: "web",
                      text: "Follow up question from user",
                    },
                  ],
                },
              ],
            ]),
          );
          expect(
            yield* tryRepairAt("Allowed After Human Followup", "2026-11-10T12:02:15.000Z"),
          ).toMatchObject({
            outcome: "succeeded",
          });
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
