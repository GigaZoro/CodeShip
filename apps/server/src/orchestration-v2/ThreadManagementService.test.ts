import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderSessionId,
  ProjectId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  AutoRouteDecision,
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { USER_STOP_REASON } from "./runInterruptResult.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  AutoRouteConstraints,
  AutoRouteExclusion,
  AutoRoutingConstraints,
  ModelSelection,
} from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { AgentScope } from "@t3tools/shared/AgentScope";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as WorkspaceGuard from "../workspace/WorkspaceGuard.ts";

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    // A client cannot claim a linked environment's origin, a parent there, a launching chat or a cap bypass.
    repoCapBypass: "user_requested",
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    // A client's message goes through intake; only the server folds one into the creation.
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    // Nor a workflow run it is a step of.
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
    launchedFrom: { threadId: ThreadId.make("thread:forged-launcher") },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
  expect(stamped).not.toHaveProperty("launchedFrom");
  expect(stamped).not.toHaveProperty("repoCapBypass");

  const edit = ThreadManagementService.withCreationProvenance(
    {
      type: "queued-run.edit",
      commandId: CommandId.make("command:thread-management:edit"),
      threadId: ThreadId.make("thread:thread-management:create"),
      runId: RunId.make("run:thread-management:edit"),
      text: "Mine again",
    },
    { createdBy: "user", creationSource: "mobile" },
  );
  expect(edit).toMatchObject({ editedBy: { createdBy: "user", creationSource: "mobile" } });

  // A client's Stop is a person's; a server caller that names no reason is not counted as one.
  const stop = ThreadManagementService.withCreationProvenance(
    {
      type: "thread.stop",
      commandId: CommandId.make("command:thread-management:stop"),
      threadId: ThreadId.make("thread:thread-management:create"),
    },
    { createdBy: "user", creationSource: "web" },
  );
  expect(stop).toMatchObject({ reason: USER_STOP_REASON });
  const interrupt = ThreadManagementService.withCreationProvenance(
    {
      type: "run.interrupt",
      commandId: CommandId.make("command:thread-management:interrupt"),
      threadId: ThreadId.make("thread:thread-management:create"),
      runId: RunId.make("run:thread-management:edit"),
    },
    { createdBy: "user", creationSource: "mobile" },
  );
  expect(interrupt).toMatchObject({ reason: USER_STOP_REASON });
});

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const layerDispatchChokepointTest =
  (
    settingsLayer: ReturnType<typeof ServerSettings.layerTest>,
    options: {
      /** The thread already ran, so Auto keeps it on the account it last ran on. */
      readonly started?: boolean;
      readonly tailRunId?: RunId | null;
      readonly restrictedReview?: boolean;
      readonly planOnly?: true;
      /** The run the started thread is working on; it is idle without one. */
      readonly activeRunId?: RunId;
      readonly worktreePath?: string;
      readonly autoRouteOwnerRunId?: RunId;
      readonly latestRunModelSelection?: OrchestrationV2ThreadShell["modelSelection"];
      readonly quotaRouting?: Layer.Layer<AutoQuotaRouting.AutoQuotaRouting>;
      readonly accountRouting?: Layer.Layer<AccountRouting.AccountRouting>;
      readonly runs?: (threadId: ThreadId) => ReadonlyArray<Partial<OrchestrationV2Run>>;
      /** Messages still waiting in the thread's queue. */
      readonly queuedRuns?: ReadonlyArray<Partial<OrchestrationV2Run>>;
      readonly queuedMessages?: ReadonlyArray<Partial<OrchestrationV2ConversationMessage>>;
      readonly providerThreads?: ReadonlyArray<unknown>;
      /** What the records of the running turn hold. */
      readonly turn?: Partial<
        Record<"providerTurns" | "providerSessions" | "turnItems", ReadonlyArray<unknown>>
      >;
      /** The thread's own pick, when it is not `codex_work`'s "test" model. */
      readonly modelSelection?: ModelSelection;
    } = {},
  ) =>
  (dispatched: Array<OrchestrationV2ServerCommand>) => {
    const modelSelection = options.modelSelection ?? {
      instanceId: ProviderInstanceId.make("codex_work"),
      model: "test",
    };
    const thread = {
      id: ThreadId.make("thread:thread-management:chokepoint"),
      projectId: ProjectId.make("project:thread-management:chokepoint"),
      providerInstanceId: modelSelection.instanceId,
      activeProviderThreadId: options.started
        ? ProviderThreadId.make("provider-thread:started")
        : null,
      latestRunId: options.started
        ? RunId.make("run:thread-management:started")
        : options.latestRunModelSelection
          ? RunId.make("last-auto-run")
          : null,
      ...(options.tailRunId === undefined ? {} : { tailRunId: options.tailRunId }),
      latestRunModelSelection: options.latestRunModelSelection,
      activeRunId: options.activeRunId ?? null,
      worktreePath: options.worktreePath ?? null,
      lineage: {
        relationshipToParent: options.restrictedReview ? "subagent" : "root",
        parentThreadId: null,
      },
      ...(options.autoRouteOwnerRunId ? { autoRouteOwnerRunId: options.autoRouteOwnerRunId } : {}),
      archivedAt: null,
      ...(options.queuedRuns ? { hasQueuedRuns: true } : {}),
      deletedAt: null,
      modelSelection,
      runtimeMode: "full-access",
    };
    return ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: (threadId) =>
            Effect.succeed({
              thread: options.restrictedReview
                ? {
                    ...thread,
                    reviewAssignment: {
                      handle: "restricted",
                      ...(options.planOnly && { planOnly: true }),
                    },
                  }
                : thread,
              runs: options.runs?.(threadId) ?? options.queuedRuns ?? [],
              providerThreads: options.providerThreads ?? [],
              providerTurns: [],
              providerSessions: [],
              messages: options.queuedMessages ?? [],
              turnItems: [],
              ...options.turn,
            } as unknown as OrchestrationV2ThreadProjection),
          getThreadShell: () => Effect.succeed(thread as unknown as OrchestrationV2ThreadShell),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(options.accountRouting ?? Layer.empty),
      Layer.provide(options.quotaRouting ?? Layer.empty),
      Layer.provide(settingsLayer),
      Layer.provideMerge(layerReceiptsTest),
    );
  };

it.effect(
  "the dispatch chokepoint refuses a continuation message.dispatch on a project-disabled instance before reaching the orchestrator",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-disabled");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make("message:thread-management:chokepoint-disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );

      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "the dispatch chokepoint allows interactive user turns on allowBackground: false while refusing background dispatches",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [instanceId]: { driver: "codex", enabled: true, allowBackground: false },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;

      // Interactive web user dispatch is allowed normally on the reserved account.
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:interactive-reserved"),
        threadId,
        messageId: MessageId.make("message:thread-management:interactive-reserved"),
        text: "Run my interactive prompt.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      expect(dispatched).toHaveLength(1);

      // Scheduled, agent/MCP, and delegated background dispatches on the reserved account fail cleanly.
      const scheduledError = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:thread-management:scheduled-reserved"),
          threadId,
          messageId: MessageId.make("message:thread-management:scheduled-reserved"),
          text: "Scheduled background run.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "server",
          scheduledTaskId: ScheduledTaskId.make("task:reserved"),
        }),
      );
      expect(scheduledError).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(scheduledError).toMatchObject({
        projectId,
        instanceId,
        reason: "background_disallowed",
      });

      const delegatedError = yield* Effect.flip(
        threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:thread-management:delegated-reserved"),
          parentThreadId: threadId,
          parentRunId: RunId.make("run:thread-management:chokepoint"),
          parentNodeId: NodeId.make("node:thread-management:chokepoint"),
          task: "Background delegation.",
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          projectId,
        }),
      );
      expect(delegatedError).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(delegatedError).toMatchObject({
        projectId,
        instanceId,
        reason: "background_disallowed",
      });
      expect(dispatched).toHaveLength(1);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each([
  { account: "the destination project enables", offIn: "parent", refused: false },
  { account: "the destination project turns off", offIn: "destination", refused: true },
] as const)(
  "a delegated task in another project's worktree is checked and routed on $account",
  ({ offIn, refused }) => {
    const parentProject = ProjectId.make("project:thread-management:chokepoint");
    const destination = ProjectId.make("project:thread-management:destination");
    const instanceId = ProviderInstanceId.make("codex_work");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const routedIn: Array<ProjectId> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [offIn === "parent" ? parentProject : destination]: {
            providerInstances: { [instanceId]: { enabled: false } },
          },
        },
      }),
      {
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          route: (input) =>
            Effect.sync(() => {
              routedIn.push(input.projectId);
              return input.selection;
            }),
          limits: () =>
            Effect.succeed({
              accounts: new Map(),
              estimated: new Set<never>(),
              models: new Map(),
              credits: new Map(),
              grants: new Map(),
            }),
          retryAccount: () => Effect.succeed({}),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
          creditOverruns: Effect.succeed([]),
          holds: Effect.succeed([]),
          launchLimit: () => Effect.succeed(null),
          failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outcome = yield* Effect.result(
        threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:thread-management:foreign-delegate-${offIn}`),
          parentThreadId: ThreadId.make("thread:thread-management:chokepoint"),
          parentRunId: RunId.make("run:thread-management:chokepoint"),
          parentNodeId: NodeId.make("node:thread-management:chokepoint"),
          task: "Fix the bug there.",
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          projectId: destination,
        }),
      );

      expect(routedIn).toEqual([destination]);
      if (refused) {
        expect(outcome._tag).toBe("Failure");
        expect(outcome._tag === "Failure" ? outcome.failure : undefined).toMatchObject({
          projectId: destination,
          instanceId,
        });
        expect(dispatched).toEqual([]);
      } else {
        expect(outcome._tag).toBe("Success");
        expect(dispatched).toHaveLength(1);
      }
    }).pipe(Effect.provide(layerTest));
  },
);

/** Rules nothing out, as for an account whose models are unknown. */
const autoContinuation: AccountRouting.AccountRouting["Service"]["autoContinuation"] = ({
  selection,
  cachedOnly: _,
  ...ask
}) => Effect.succeed(AccountRouting.judgeAutoContinuation(undefined, selection, ask));

/** Whether a mocked router may answer with `selection`, by the rules the real one follows. */
const allowsRoute = (
  { accepts, continuation }: AutoQuotaRouting.QuotaDestinationRequest,
  provider: ServerProvider,
  selection: ModelSelection,
) =>
  accepts(provider, selection) &&
  (continuation?.(provider).some((way) => way.continues(provider, selection)) ?? true);

function claudeAccounts() {
  const claude = ProviderDriverKind.make("claudeAgent");
  const paid = ProviderInstanceId.make("claude_paid");
  const first = ProviderInstanceId.make("claude_first");
  const named = ProviderInstanceId.make("claude_named");
  const accounts = [paid, first, named].map((instanceId): ServerProvider => ({
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", ...(instanceId === paid ? { type: "apiKey" } : {}) },
    checkedAt: "2026-11-08T00:00:00.000Z",
    models: ["claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select" as const,
            options: ["high", "xhigh"].map((id) => ({ id, label: id })),
          },
        ],
      },
    })),
    slashCommands: [],
    skills: [],
    ...(instanceId === paid
      ? {
          billingKind: "payPerUse" as const,
          payPerUse: {
            balanceState: "available" as const,
            linkedPlanInstanceId: first,
            grantUsd: 50,
            meteringStartedAt: "2026-11-01T00:00:00.000Z",
            unpricedUsage: false,
            cycleStart: "2026-11-01T00:00:00.000Z",
            cycleEnd: "2026-12-01T00:00:00.000Z",
            billingConfirmedUntil: "2026-12-01T00:00:00.000Z",
            estimatedRemainingUsd: 40,
            checkedAt: "2026-11-08T00:00:00.000Z",
            spendUsd: 10,
            spendSource: "metered" as const,
          },
        }
      : {
          usageLimits: {
            checkedAt: "2026-11-08T00:00:00.000Z",
            windows: [
              {
                id: "seven_day",
                label: "Weekly",
                kind: "weekly" as const,
                usedPercent: 20,
                // The account the task does not name resets first, so it ranks higher.
                resetsAt:
                  instanceId === first ? "2026-11-09T00:00:00.000Z" : "2026-11-12T00:00:00.000Z",
              },
            ],
          },
        }),
  }));
  const settingsLayer = ServerSettings.layerTest({
    providerInstances: {
      [ProviderInstanceId.make("codex_work")]: { driver: "codex", enabled: true },
      ...Object.fromEntries(
        accounts.map((account) => [account.instanceId, { driver: claude, enabled: true }]),
      ),
    },
    providerInstanceFailoverOrder: [paid, first, named],
    failoverLimitedThreads: true,
  });
  const modelSelection = {
    instanceId: named,
    model: "claude-sonnet-5-5",
    options: [{ id: "effort", value: "high" }],
  };
  const routing = (
    providers: ReadonlyArray<ServerProvider>,
    fundingForWorkspace?: ProviderRegistry.ProviderRegistry["Service"]["fundingForWorkspace"],
    recordedLimits: AccountRouting.AccountRoutingContext["recordedLimits"] = new Map(),
    constraints?: AutoRoutingConstraints | "unreadable",
    autoWorkspaceModels: NonNullable<
      ProviderRegistry.ProviderRegistry["Service"]["autoWorkspaceModels"]
    > = () => Effect.undefined,
  ) =>
    AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          settingsLayer,
          // Routing keeps the selection when it fails, so every read it makes must answer.
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(recordedLimits),
            getAutoRoutingConstraints: (threadId) =>
              constraints === "unreadable"
                ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
                : Effect.succeed(constraints),
            getRunsUnderwayOn: () => Effect.succeed([]),
            getRun: () => Effect.undefined,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
            refreshUsageIfStale: () => Effect.succeed(providers),
            autoWorkspaceModels,
            ...(fundingForWorkspace === undefined ? {} : { fundingForWorkspace }),
          }),
        ),
      ),
      Layer.orDie,
    );
  return { accounts, first, named, paid, settingsLayer, modelSelection, routing };
}

describe("a started Auto chat whose saved model Auto does not offer now (AB#21592)", () => {
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const ownerRunId = RunId.make("run:thread-management:started");
  const older = "claude-opus-5-4";
  const newer = "claude-opus-5-5";
  const newest = "claude-opus-5-6";
  const sonnet = "claude-sonnet-5-5";
  /** A name only its owner should see, as a custom model's can be. */
  const privateModel = "example@example.test";
  const listed = (
    model:
      | string
      | {
          readonly slug: string;
          /** Null for a model that does not describe its options. */
          readonly efforts: ReadonlyArray<string> | null;
          readonly fast?: boolean;
        },
  ) => {
    const { slug, efforts, fast } =
      typeof model === "string" ? { slug: model, efforts: ["high", "xhigh"], fast: false } : model;
    return {
      slug,
      name: slug,
      isCustom: slug === privateModel,
      capabilities: efforts && {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select" as const,
            options: efforts.map((id) => ({ id, label: id })),
          },
          ...(fast ? [{ id: "fastMode", label: "Fast mode", type: "boolean" as const }] : []),
        ],
      },
    };
  };

  /** The chat runs on `named`; Auto would rather use `first`, which lists the same models. */
  const setup = (input: {
    readonly saved: string;
    readonly options?: ModelSelection["options"];
    readonly models: ReadonlyArray<Parameters<typeof listed>[0]>;
    /** What the account Auto would rather use lists, when that differs. */
    readonly peerModels?: ReadonlyArray<Parameters<typeof listed>[0]>;
    readonly auto?: boolean;
    readonly proven?: boolean;
    readonly usedPercent?: number;
    /** Whether each workspace proves its own funding, which nothing has done yet. */
    readonly unprovenWorkspace?: boolean;
    readonly constraints?: AutoRoutingConstraints | "unreadable";
    /** What the router excluded when it finds no route; without it the real router decides. */
    readonly exclusions?: ReadonlyArray<AutoRouteExclusion>;
    /** Which attempt to read the chat's folder is the first to show what the accounts list there. */
    readonly folderAnswersOnRead?: number;
  }) => {
    const { accounts, first, named, settingsLayer, routing } = claudeAccounts();
    const plan = accounts.find((account) => account.instanceId === named)!;
    const reading = plan.usageLimits!;
    const providers = [first, named].map((instanceId): ServerProvider => ({
      ...plan,
      instanceId,
      auth: input.unprovenWorkspace
        ? { status: "authenticated", funding: "unknown", fundingScope: "workspace" }
        : { status: "authenticated", funding: "included" },
      models: (instanceId === first ? (input.peerModels ?? input.models) : input.models).map(
        listed,
      ),
      usageLimits: {
        ...reading,
        windows: [{ ...reading.windows[0]!, usedPercent: input.usedPercent ?? 20 }],
      },
    }));
    const saved = {
      instanceId: named,
      model: input.saved,
      ...(input.options ? { options: input.options } : {}),
    };
    const asked: Array<AutoQuotaRouting.QuotaDestinationRequest["requestId"]> = [];
    const reads = new Map<ProviderInstanceId, number>();
    const folderModels: NonNullable<
      ProviderRegistry.ProviderRegistry["Service"]["autoWorkspaceModels"]
    > = ({ provider, cachedOnly }) =>
      Effect.sync(() => {
        const read = (reads.get(provider.instanceId) ?? 0) + (cachedOnly ? 0 : 1);
        reads.set(provider.instanceId, read);
        return read >= input.folderAnswersOnRead! ? provider.models : null;
      });
    const accountRouting = routing(
      providers,
      undefined,
      undefined,
      input.constraints,
      input.folderAnswersOnRead === undefined ? undefined : folderModels,
    );
    const quotaRouting = AutoQuotaRouting.layer.pipe(
      Layer.provide([
        accountRouting,
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed(providers as never),
        }),
        SqlitePersistence.layerMemory,
      ]),
      Layer.orDie,
    );
    const dispatched: OrchestrationV2ServerCommand[] = [];
    const logs: Array<unknown> = [];
    const layer = layerDispatchChokepointTest(settingsLayer, {
      started: true,
      modelSelection: { ...saved, ...(input.auto === false ? {} : { quotaAwareAuto: true }) },
      ...(input.proven ? { autoRouteOwnerRunId: ownerRunId } : {}),
      runs: () => [
        {
          id: ownerRunId,
          ordinal: 1,
          status: "completed",
          modelSelection: saved,
          providerInstanceId: named,
          ...(input.proven ? { autoRoute: { selection: saved } as never } : {}),
        },
      ],
      worktreePath: "/repo/chat",
      accountRouting,
      quotaRouting: Layer.effect(
        AutoQuotaRouting.AutoQuotaRouting,
        Effect.map(AutoQuotaRouting.AutoQuotaRouting, (router) => ({
          ...router,
          select: (request) => {
            asked.push(request.requestId);
            return input.exclusions
              ? Effect.fail(
                  new AutoQuotaRouting.QuotaRouteUnavailable({
                    message: "Auto has no eligible route now.",
                    exclusions: input.exclusions,
                  }),
                )
              : router.select(request);
          },
        })),
      ).pipe(Layer.provide(quotaRouting)),
    })(dispatched).pipe(
      Layer.provideMerge(
        Logger.layer([Logger.make(({ message }) => logs.push(message))], {
          mergeWithExisting: false,
        }),
      ),
    );
    const run = <A, E>(use: Effect.Effect<A, E, ThreadManagementService.ThreadManagementService>) =>
      TestClock.setTime(Date.parse("2026-11-08T00:03:00.000Z")).pipe(
        Effect.andThen(use),
        Effect.provide(layer),
      );
    return { named, first, saved, asked, dispatched, logs, run };
  };

  const byPerson = { createdBy: "user", creationSource: "web" } as const;
  const wake = {
    createdBy: "agent",
    creationSource: "server",
    delegatedCompletion: { parentRunId: ownerRunId, generation: 1, taskIds: [] },
  } as const;
  const high = [{ id: "effort", value: "high" }];

  const send = (
    from: Pick<
      Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
      | "createdBy"
      | "creationSource"
      | "delegatedCompletion"
      | "automaticContinuationOfRunId"
      | "modelSelection"
    > = byPerson,
  ) =>
    ThreadManagementService.ThreadManagementService.pipe(
      Effect.flatMap((threads) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:newer-version"),
          threadId,
          messageId: MessageId.make("message:newer-version"),
          text: "Go on.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          ...from,
        }),
      ),
    );
  const pick = (modelSelection: ModelSelection) =>
    ThreadManagementService.ThreadManagementService.pipe(
      Effect.flatMap((threads) =>
        threads.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("command:pick"),
          threadId,
          modelSelection,
        }),
      ),
    );

  it.effect.each([
    { sender: "a person's message", from: byPerson },
    { sender: "a completion wake", from: wake },
  ])("$sender continues on the newer version, on the same account", ({ from }) => {
    const chat = setup({ saved: older, models: [newer, older] });
    return chat.run(
      Effect.gen(function* () {
        yield* send(from);
        expect(chat.dispatched).toMatchObject([
          {
            type: "message.dispatch",
            modelSelection: { instanceId: chat.named, model: newer },
            requestedModelSelection: { quotaAwareAuto: true },
            autoRoute: { selection: { instanceId: chat.named, model: newer } },
          },
        ]);
      }),
    );
  });

  it.effect("a model Auto still offers stays on its account and model", () => {
    const chat = setup({ saved: newer, models: [newer, older] });
    return chat.run(
      Effect.gen(function* () {
        yield* send();
        expect(chat.dispatched).toMatchObject([
          { modelSelection: { instanceId: chat.named, model: newer } },
        ]);
      }),
    );
  });

  it.effect("a proven route keeps an older model its account still lists", () => {
    const chat = setup({ saved: older, models: [newer, older], proven: true });
    return chat.run(
      Effect.gen(function* () {
        yield* send();
        expect(chat.asked).toEqual([]);
        expect(chat.dispatched).toMatchObject([{ modelSelection: chat.saved }]);
      }),
    );
  });

  it.effect("a proven route gets a new one for the version that replaced its dropped model", () => {
    const chat = setup({ saved: older, models: [newer], proven: true });
    return chat.run(
      Effect.gen(function* () {
        yield* send();
        expect(chat.dispatched).toMatchObject([
          {
            modelSelection: { instanceId: chat.named, model: newer },
            autoRoute: { selection: { instanceId: chat.named, model: newer } },
          },
        ]);
      }),
    );
  });

  const excluded = (reason: AutoRouteExclusion["reason"]): ReadonlyArray<AutoRouteExclusion> => [
    {
      instanceId: ProviderInstanceId.make("claude_first"),
      model: newer,
      reason: "not_eligible",
      fundingSource: "snapshot",
    },
    {
      instanceId: ProviderInstanceId.make("claude_named"),
      model: newer,
      reason,
      fundingSource: "snapshot",
    },
  ];
  it.effect.each([
    {
      why: "another family is offered",
      input: { saved: sonnet, models: [newer, sonnet] },
      detail: `Auto offers ${newer} on claude_named, but not ${sonnet} or another version of it. Choose a model Auto offers there, or use this chat without Auto.`,
    },
    {
      why: "the saved name has no known family",
      input: { saved: "opus-next", models: [newer, "opus-next"] },
      detail: `Auto offers ${newer} on claude_named, but not opus-next or another version of it. Choose a model Auto offers there, or use this chat without Auto.`,
    },
    {
      why: "the account dropped a model of no known family",
      input: { saved: "opus-next", models: [newer] },
      detail: `Auto offers ${newer} on claude_named, but not the chosen model or another version of it. Choose a model Auto offers there, or use this chat without Auto.`,
    },
    {
      why: "the account dropped the last version of its model",
      input: { saved: sonnet, models: [newer] },
      detail: `Auto offers ${newer} on claude_named, but not the chosen model or another version of it. Choose a model Auto offers there, or use this chat without Auto.`,
    },
    {
      why: "the account has room only for another family its work's tier allows",
      input: { saved: older, models: [sonnet], constraints: { minTier: "standard" as const } },
      detail: `Auto offers ${sonnet} on claude_named, but not the chosen model or another version of it. Choose a model Auto offers there, or use this chat without Auto.`,
    },
    {
      why: "the saved name is private",
      input: { saved: privateModel, models: [newer, privateModel] },
      detail: `Auto offers ${newer} on claude_named, but not the chosen model or another version of it. Choose a model Auto offers there, or use this chat without Auto.`,
    },
    {
      why: "the chat's work asked for a higher tier",
      input: {
        saved: sonnet,
        models: [newer, sonnet],
        constraints: { minTier: "frontier" as const },
      },
      detail: `Auto cannot continue this chat with ${sonnet} on claude_named, because its work asked for at least the frontier tier. Choose a model of that tier, or use this chat without Auto.`,
    },
    {
      why: "funding is unverified",
      input: { saved: newer, models: [newer], exclusions: excluded("funding_unverified") },
      detail: `Auto cannot continue this chat on claude_named now. Excluded accounts (claude_named ${newer} funding_unverified snapshot).`,
    },
    {
      why: "the account is out of usage",
      input: { saved: newer, models: [newer], exclusions: excluded("usage_limited") },
      detail: "Auto has no eligible route now.",
    },
  ])("the refusal and its log say why when $why", ({ input, detail }) => {
    const chat = setup(input);
    return chat.run(
      Effect.gen(function* () {
        const error = yield* Effect.flip(send());
        expect(error).toMatchObject({ _tag: "OrchestratorAutoRouteUnavailableError", detail });
        expect(chat.dispatched).toEqual([]);
        expect(chat.logs).toContainEqual([
          "Auto could not continue a started conversation",
          expect.objectContaining({
            threadId,
            commandId: "command:newer-version",
            instanceId: chat.named,
            detail,
          }),
        ]);
        expect(JSON.stringify([error, chat.logs])).not.toContain(privateModel);
      }),
    );
  });

  it.effect("a replaced model keeps the effort it ran on when the new version has it too", () => {
    const options = [{ id: "effort", value: "high" }];
    const models = [{ slug: newer, efforts: ["high"] }];
    return Effect.forEach([true, false], (proven) => {
      const chat = setup({
        saved: older,
        // The new version has no such option, as Opus 5.6 dropped fast mode.
        options: [...options, { id: "fastMode", value: false }],
        models,
        proven,
      });
      return chat.run(
        Effect.gen(function* () {
          yield* send();
          expect(chat.dispatched).toMatchObject([
            { modelSelection: { instanceId: chat.named, model: newer, options } },
          ]);
        }),
      );
    });
  });

  it.effect("a proven route goes on with the version that has its effort, not a lesser one", () => {
    const options = [{ id: "effort", value: "high" }];
    const chat = setup({
      saved: older,
      options,
      models: [
        { slug: newest, efforts: ["high"] },
        { slug: newer, efforts: ["xhigh"] },
      ],
      proven: true,
    });
    return chat.run(
      Effect.gen(function* () {
        yield* send();
        expect(chat.dispatched).toMatchObject([
          { modelSelection: { instanceId: chat.named, model: newest, options } },
        ]);
      }),
    );
  });

  it.effect("a proven route keeps its version and effort on the account it moves to", () => {
    const options = [{ id: "effort", value: "high" }];
    const chat = setup({
      saved: newest,
      options,
      models: [sonnet],
      peerModels: [
        { slug: newest, efforts: ["high"] },
        { slug: newer, efforts: ["xhigh"] },
      ],
      proven: true,
    });
    return chat.run(
      Effect.gen(function* () {
        yield* send();
        expect(chat.dispatched).toMatchObject([
          { modelSelection: { instanceId: chat.first, model: newest, options } },
        ]);
        expect(chat.dispatched[0]).not.toHaveProperty("autoRoute.requiredOptions");
      }),
    );
  });

  it.effect(
    "a message asking for an effort only another account's newer version runs moves there",
    () => {
      const chat = setup({
        saved: older,
        models: [{ slug: newer, efforts: ["xhigh"] }],
        peerModels: [{ slug: newest, efforts: ["high"] }],
      });
      return chat.run(
        Effect.gen(function* () {
          yield* send({
            createdBy: "agent",
            creationSource: "mcp",
            modelSelection: {
              instanceId: chat.named,
              model: older,
              options: high,
              quotaAwareAuto: true,
            },
          });
          expect(chat.dispatched).toMatchObject([
            {
              modelSelection: { instanceId: chat.first, model: newest, options: high },
              autoRoute: { requiredOptions: high },
            },
          ]);
        }),
      );
    },
  );

  it.effect.each([
    { sender: "a person's message", from: () => byPerson },
    { sender: "a completion wake", from: () => wake },
    {
      sender: "a recovery on that account",
      from: (instanceId: ProviderInstanceId) =>
        ({
          createdBy: "agent",
          creationSource: "server",
          automaticContinuationOfRunId: ownerRunId,
          modelSelection: { instanceId, model: older, options: high, quotaAwareAuto: true },
        }) as const,
    },
  ])("$sender keeps the effort when only the other account's newer version has it", ({ from }) => {
    const chat = setup({
      saved: older,
      options: high,
      models: [sonnet],
      peerModels: [
        { slug: older, efforts: ["low"] },
        { slug: newest, efforts: ["high"] },
      ],
      proven: true,
    });
    return chat.run(
      Effect.gen(function* () {
        yield* send(from(chat.first));
        expect(chat.dispatched).toMatchObject([
          { modelSelection: { instanceId: chat.first, model: newest, options: high } },
        ]);
      }),
    );
  });

  describe.each(
    [1, 2].flatMap((folderAnswersOnRead) => [
      { sender: "a person's message", recovery: false, from: byPerson, folderAnswersOnRead },
      { sender: "a completion wake", recovery: false, from: wake, folderAnswersOnRead },
      { sender: "a recovery", recovery: true, from: byPerson, folderAnswersOnRead },
    ]),
  )("$sender to a chat whose folder shows on read $folderAnswersOnRead", (row) => {
    const { recovery, from, folderAnswersOnRead } = row;
    const options = [...high, { id: "fastMode", value: false }];
    const sent = Effect.fnUntraced(function* () {
      const chat = setup({
        saved: older,
        options,
        models: [{ slug: newer, efforts: ["high"] }],
        proven: true,
        folderAnswersOnRead,
      });
      yield* chat.run(
        send(
          recovery
            ? {
                createdBy: "agent",
                creationSource: "server",
                automaticContinuationOfRunId: ownerRunId,
                modelSelection: {
                  instanceId: chat.named,
                  model: older,
                  options,
                  quotaAwareAuto: true,
                },
              }
            : from,
        ),
      );
      return chat;
    });

    it.effect("is sent on the first attempt", () =>
      Effect.gen(function* () {
        const chat = yield* sent();
        expect(chat.dispatched).toMatchObject([
          { modelSelection: { instanceId: chat.named, model: newer, options: high } },
        ]);
      }),
    );

    it.effect("asks for one route, whose evidence is the one Auto keeps", () =>
      Effect.gen(function* () {
        const chat = yield* sent();
        expect(chat.asked).toEqual(["command:newer-version"]);
      }),
    );
  });

  describe("every small catalog, against the one rule Auto follows", () => {
    /** The efforts of each model, null when it names none; `fast` is a fast mode it has too. */
    type Catalog = Readonly<Record<string, ReadonlyArray<string> | null>>;
    const catalogs: Readonly<Record<string, Catalog>> = {
      "the saved version without the effort": { [older]: ["low"] },
      "a new version on the effort": { [newest]: ["high"] },
      "the saved version without the effort and a new one on it": {
        [older]: ["low"],
        [newest]: ["high"],
      },
      "the saved version with only its fast mode and a new one on the effort": {
        [older]: ["xhigh", "fast"],
        [newest]: ["high"],
      },
      "a new version on extra-high effort": { [newer]: ["xhigh"] },
      "two new versions, each on one effort": { [newer]: ["xhigh"], [newest]: ["high"] },
      "the saved version without a word on its options and two new ones": {
        [older]: null,
        [newer]: ["high", "fast"],
        [newest]: ["xhigh", "fast"],
      },
      "another family": { [sonnet]: ["high", "xhigh"] },
    };
    interface Chat {
      readonly proven: boolean;
      readonly keeps: boolean;
      readonly asks: boolean;
      readonly sender: "person" | "wake" | "agent" | "recovery";
    }
    const chats: ReadonlyArray<Chat> = [true, false].flatMap((proven) =>
      [true, false].flatMap((keeps) =>
        (["person", "wake", "recovery"] as const)
          .map((sender): Chat => ({ proven, keeps, asks: false, sender }))
          // Repeating the options the chat has asks for nothing new.
          .concat(keeps ? [] : [{ proven, keeps, asks: true, sender: "agent" }]),
      ),
    );

    /** Keep a compatible effort first. Otherwise prefer a version that meets the standard tier. */
    const goesOn = (catalog: Catalog, chat: Chat) => {
      const versions = [newest, newer, older];
      if (chat.keeps || chat.asks) {
        const kept = versions.find((model) => catalog[model]?.includes("high"));
        if (kept) {
          const keepsFast = chat.keeps && catalog[kept]?.includes("fast");
          return `${kept} high${keepsFast ? " false" : ""}`;
        }
        if (chat.asks) return null;
      }
      for (const model of versions) {
        const effort = catalog[model]?.find((value) => value === "high" || value === "xhigh");
        if (effort) return `${model} ${effort}`;
      }
      const fallback = versions.find((model) => catalog[model]?.includes("low"));
      return fallback ? `${fallback} low` : null;
    };
    /** The account and model the message runs on, or that Auto refuses it. */
    const expected = (own: Catalog, peer: Catalog, chat: Chat) => {
      const onPeer = goesOn(peer, chat);
      if (chat.sender === "recovery") return onPeer ? `claude_first ${onPeer}` : "refused";
      if (chat.proven && own[older] !== undefined)
        return `claude_named ${older}${chat.keeps ? " high false" : ""}`;
      const onOwn = goesOn(own, chat);
      if (onOwn) return `claude_named ${onOwn}`;
      if (onPeer) return `claude_first ${onPeer}`;
      // Only the other family is left: its own account refuses it, another one takes it on.
      if (own[sonnet]) return "refused";
      return peer[sonnet] ? `claude_first ${sonnet} high` : "refused";
    };

    const pairs = Object.keys(catalogs).flatMap((own) =>
      Object.keys(catalogs).map((peer) => ({ own, peer })),
    );
    it.effect.each(pairs)("its account lists $own; the other lists $peer", ({ own, peer }) =>
      Effect.gen(function* () {
        const models = (name: string) =>
          Object.entries(catalogs[name]!).map(([slug, efforts]) => ({
            slug,
            efforts: efforts?.filter((effort) => effort !== "fast") ?? null,
            fast: efforts?.includes("fast") ?? false,
          }));
        const kept = [...high, { id: "fastMode", value: false }];
        const outcome = (chat: Chat) => {
          const test = setup({
            saved: older,
            ...(chat.keeps && { options: kept }),
            models: models(own),
            peerModels: models(peer),
            proven: chat.proven,
            constraints: { minTier: "standard" },
          });
          const asks = (instanceId: ProviderInstanceId, options: ModelSelection["options"]) => ({
            createdBy: "agent" as const,
            creationSource: "server" as const,
            modelSelection: {
              instanceId,
              model: older,
              ...(options && { options }),
              quotaAwareAuto: true as const,
            },
          });
          const from = {
            person: byPerson,
            wake,
            agent: asks(test.named, high),
            recovery: {
              ...asks(test.first, chat.keeps ? kept : undefined),
              automaticContinuationOfRunId: ownerRunId,
            },
          }[chat.sender];
          return test.run(
            send(from).pipe(
              Effect.map(() => {
                const [command] = test.dispatched;
                const ran = command?.type === "message.dispatch" ? command.modelSelection : null;
                return ran
                  ? [
                      ran.instanceId,
                      ran.model,
                      ...(ran.options ?? []).map(({ value }) => value),
                    ].join(" ")
                  : "not sent";
              }),
              Effect.catch((error) =>
                Effect.succeed(
                  /funding/.test(JSON.stringify(error)) ? "refused for funding" : "refused",
                ),
              ),
            ),
          );
        };
        const named = (chat: Chat) => JSON.stringify(chat);
        const outcomes = yield* Effect.forEach(chats, (chat) =>
          Effect.map(outcome(chat), (ran) => [named(chat), ran] as const),
        );
        expect(Object.fromEntries(outcomes)).toEqual(
          Object.fromEntries(
            chats.map((chat) => [named(chat), expected(catalogs[own]!, catalogs[peer]!, chat)]),
          ),
        );
      }),
    );
  });

  it.effect("a chat leaves an account that has nothing for Auto any more", () => {
    const chat = setup({ saved: older, models: [sonnet], peerModels: [newer] });
    return chat.run(
      Effect.gen(function* () {
        yield* send();
        expect(chat.dispatched).toMatchObject([
          { modelSelection: { instanceId: chat.first, model: newer } },
        ]);
      }),
    );
  });

  it.effect("a recovery keeps what the replaced model still accepts of its run's options", () => {
    const chat = setup({ saved: newer, models: [newer] });
    return chat.run(
      Effect.gen(function* () {
        yield* send({
          createdBy: "agent",
          creationSource: "server",
          automaticContinuationOfRunId: ownerRunId,
          modelSelection: {
            instanceId: chat.first,
            model: older,
            options: [
              { id: "effort", value: "high" },
              { id: "fastMode", value: false },
            ],
            quotaAwareAuto: true,
          },
        });
        expect(chat.dispatched).toMatchObject([
          {
            modelSelection: {
              instanceId: chat.first,
              model: newer,
              options: [{ id: "effort", value: "high" }],
            },
          },
        ]);
        expect(chat.dispatched[0]).not.toHaveProperty("autoRoute.requiredOptions");
      }),
    );
  });

  const notOffered = `Auto offers ${newer} on claude_named, but not ${sonnet} or another version of it. Choose a model Auto offers there, or use this chat without Auto.`;
  it.effect.each([
    { when: "another family is offered", input: { models: [newer, sonnet] }, detail: notOffered },
    {
      when: "the account has no room now",
      input: { models: [newer, sonnet], usedPercent: 100 },
      detail: notOffered,
    },
    {
      when: "nothing has proven its workspace's funding yet",
      input: { models: [newer, sonnet], unprovenWorkspace: true },
      detail: notOffered,
    },
    {
      when: "nothing else is offered either",
      input: { models: [sonnet] },
      detail:
        "Auto offers no model on claude_named that can continue this chat. Choose another account, or use this chat without Auto.",
    },
    {
      when: "the chat's work asked for a higher tier",
      input: { models: [newer, sonnet], constraints: { minTier: "frontier" } },
      detail: `Auto cannot continue this chat with ${sonnet} on claude_named, because its work asked for at least the frontier tier. Choose a model of that tier, or use this chat without Auto.`,
    },
  ] as const)("refuses to save Auto on a model it cannot continue when $when", (row) => {
    const chat = setup({ saved: newer, ...row.input });
    return chat.run(
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          pick({ instanceId: chat.named, model: sonnet, quotaAwareAuto: true }),
        );
        expect(error).toMatchObject({
          _tag: "OrchestratorAutoRouteUnavailableError",
          detail: row.detail,
        });
        expect(chat.dispatched).toEqual([]);
      }),
    );
  });

  it.effect.each([
    { what: "an older version Auto can continue", model: older, auto: true },
    { what: "an exact pin", model: sonnet, auto: false },
    {
      what: "a model its work's tier allows, whatever another account lists",
      model: sonnet,
      auto: true,
      constraints: { minTier: "standard" } as const,
      peerModels: [newer],
    },
  ])("saves $what as picked", ({ model, auto, ...input }) => {
    const chat = setup({ saved: newer, models: [newer, older, sonnet], ...input });
    const modelSelection = {
      instanceId: chat.named,
      model,
      ...(auto ? { quotaAwareAuto: true } : {}),
    };
    return chat.run(
      Effect.gen(function* () {
        yield* pick(modelSelection);
        expect(chat.dispatched).toMatchObject([{ modelSelection }]);
      }),
    );
  });

  it.effect("refuses a pick while the rules of the chat's work cannot be read", () => {
    const chat = setup({ saved: newer, models: [newer, older], constraints: "unreadable" });
    return chat.run(
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const error = yield* Effect.flip(
          threads.checkAutoPick({
            commandId: CommandId.make("command:pick"),
            threadId,
            modelSelection: { instanceId: chat.named, model: older, quotaAwareAuto: true },
          }),
        );
        expect(error).toMatchObject({
          _tag: "OrchestratorAutoRouteUnavailableError",
          detail: "Auto could not verify this task's routing requirements. Try again.",
        });
      }),
    );
  });

  const kept = [{ id: "effort", value: "max" }];
  it.effect.each([
    { what: "keeps Auto picked again without options", options: undefined, saves: true },
    { what: "keeps the options its route proved", options: kept, saves: true },
    { what: "refuses to clear the only options Auto can run", options: [], saves: false },
  ])("a chat proven on an effort Auto does not pick itself $what", ({ options, saves }) => {
    const chat = setup({
      saved: newer,
      options: kept,
      models: [{ slug: newer, efforts: ["max"] }],
      proven: true,
    });
    return chat.run(
      Effect.gen(function* () {
        const saved = yield* Effect.result(
          pick({
            instanceId: chat.named,
            model: newer,
            quotaAwareAuto: true,
            ...(options && { options }),
          }),
        );
        expect(saved._tag).toBe(saves ? "Success" : "Failure");
        expect(chat.dispatched).toHaveLength(saves ? 1 : 0);
      }),
    );
  });
});

describe("a message to a started chat whose named provider is out of usage", () => {
  const codex = ProviderInstanceId.make("codex_work");
  const previousRunId = RunId.make("run:thread-management:started");
  const send = (
    options: { readonly activeRunId?: RunId; readonly restrictedReview?: boolean },
    message: Partial<Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>>,
  ) => {
    const { accounts, first, named, settingsLayer, modelSelection, routing } = claudeAccounts();
    const plan = accounts.find((account) => account.instanceId === named)!;
    const reading = plan.usageLimits!;
    const providers: ReadonlyArray<ServerProvider> = [
      ...[first, named].map((instanceId) => ({
        ...plan,
        instanceId,
        usageLimits: { ...reading, windows: [{ ...reading.windows[0]!, usedPercent: 100 }] },
      })),
      {
        ...plan,
        instanceId: codex,
        driver: ProviderDriverKind.make("codex"),
        // Codex names no funding of its own: only a check in the chat's folder shows it.
        auth: { status: "authenticated", funding: "unknown", fundingScope: "workspace" },
        models: [
          {
            slug: "gpt-6.2-astra",
            name: "GPT-6.2 Astra",
            isCustom: false,
            // Auto takes this model only where it offers this effort.
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning effort",
                  type: "select",
                  options: [{ id: "xhigh", label: "Extra high" }],
                },
              ],
            },
          },
        ],
      },
    ];
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layer = layerDispatchChokepointTest(settingsLayer, {
      started: true,
      modelSelection,
      accountRouting: routing(providers, ({ cwd }) =>
        Effect.succeed(cwd === "/repo/chat" ? "included" : "unknown"),
      ),
      worktreePath: "/repo/chat",
      ...options,
    })(dispatched);
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-08T00:03:00.000Z"));
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:limited-chat"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:limited-chat"),
        text: "Go on.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        ...message,
      });
      return dispatched[0];
    }).pipe(Effect.provide(layer));
  };

  it.effect("starts on another provider's plan usage", () =>
    Effect.gen(function* () {
      const command = yield* send({}, {});
      expect(command).toMatchObject({
        modelSelection: { instanceId: codex, model: "gpt-6.2-astra" },
      });
    }),
  );

  it.effect("carries no launch move, which a chat with runs would drop as stale", () =>
    Effect.gen(function* () {
      const command = yield* send({}, {});
      expect(command).not.toHaveProperty("crossProviderFailoverFrom");
    }),
  );

  it.effect.each([
    ["the chat was delegated", { restrictedReview: true }, {}],
    ["the chat is working", { activeRunId: previousRunId }, {}],
    [
      "a scheduled task sent it",
      {},
      { scheduledTaskId: ScheduledTaskId.make("scheduled-task:limited-chat") },
    ],
    [
      "recovery already chose its account",
      {},
      {
        automaticContinuationOfRunId: previousRunId,
        manualContinuationOfRunId: previousRunId,
        creationSource: "server",
      },
    ],
    ["another chat sent it", {}, { createdBy: "agent", creationSource: "mcp" }],
    ["it is the provider's own command", {}, { text: "/compact" }],
  ] as const)("keeps its provider when %s", ([, options, message]) =>
    Effect.gen(function* () {
      const command = yield* send(options, message);
      expect(command).not.toHaveProperty("modelSelection.instanceId", codex);
    }),
  );
});

it.effect("a delegated task keeps the Claude plan account, model and options it names", () => {
  const { accounts, first, paid, settingsLayer, modelSelection, routing } = claudeAccounts();
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const layerTest = layerDispatchChokepointTest(settingsLayer, {
    accountRouting: routing(accounts),
  })(dispatched);

  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-08T00:03:00.000Z"));
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const delegate = (id: string, selection: ModelSelection) =>
      threads.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`command:thread-management:account-delegate-${id}`),
        parentThreadId: ThreadId.make("thread:thread-management:chokepoint"),
        parentRunId: RunId.make("run:thread-management:chokepoint"),
        parentNodeId: NodeId.make("node:thread-management:chokepoint"),
        task: "Review the change.",
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
    yield* delegate("named", modelSelection);
    // A named API account still moves to the higher plan account, so routing did run.
    yield* delegate("paid", { ...modelSelection, instanceId: paid });

    expect(dispatched).toMatchObject([
      { modelSelection },
      { modelSelection: { instanceId: first } },
    ]);
    expect(dispatched[0]).toHaveProperty("modelSelection", modelSelection);
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([
  { scenario: "exhausted plan with a grant", used: 100, configured: false, grantFirst: false },
  { scenario: "low headroom", used: 85, configured: false, grantFirst: false },
  { scenario: "account changed after the failure", used: 20, configured: true, grantFirst: false },
  { scenario: "sibling would use credits", used: 100, configured: false, grantFirst: true },
  {
    scenario: "only the sibling's API credits were refused",
    used: 100,
    configured: false,
    grantFirst: true,
    planOnly: true,
  },
] as const)("resumes a failed Auto thread on a sibling plan ($scenario)", (row) => {
  const { used, configured, grantFirst } = row;
  const planOnly = "planOnly" in row && row.planOnly;
  const { accounts, first, named, paid, settingsLayer, routing } = claudeAccounts();
  const [api, plan, sibling] = accounts;
  const owner = { instanceId: paid, model: "claude-opus-5-5" };
  const runId = RunId.make("run:thread-management:started");
  const providers: ServerProvider[] = [
    {
      ...plan!,
      instanceId: paid,
      payPerUse: { ...api!.payPerUse!, linkedPlanInstanceId: paid },
      usageLimits: {
        ...sibling!.usageLimits!,
        windows: [{ ...sibling!.usageLimits!.windows[0]!, usedPercent: used }],
      },
    },
    {
      ...plan!,
      ...(grantFirst
        ? { payPerUse: { ...api!.payPerUse!, billingConfirmedUntil: "2026-11-08T23:00:00.000Z" } }
        : {}),
    },
    sibling!,
  ].map((provider) => ({ ...provider, auth: { status: "authenticated", funding: "included" } }));
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const layer = layerDispatchChokepointTest(settingsLayer, {
    started: true,
    ...(planOnly && { restrictedReview: true, planOnly }),
    modelSelection: { ...owner, instanceId: configured ? named : paid, quotaAwareAuto: true },
    latestRunModelSelection: owner,
    ...(configured ? {} : { autoRouteOwnerRunId: runId }),
    runs: () => [{ id: runId, status: "failed", modelSelection: owner, providerInstanceId: paid }],
    accountRouting: routing(
      providers,
      undefined,
      planOnly
        ? new Map([
            [
              first,
              [
                {
                  apiCredit: true as const,
                  refusedAt: "2026-11-08T00:02:00.000Z",
                  resetAt: "2026-11-08T23:00:00.000Z",
                },
              ],
            ],
          ])
        : undefined,
    ),
    quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
      withAdmission: (effect) => effect,
      select: (request) => {
        const chosen = providers.find((p) =>
          allowsRoute(request, p, { ...owner, instanceId: p.instanceId }),
        );
        if (!chosen)
          return Effect.fail(new AutoQuotaRouting.QuotaRouteUnavailable({ message: "No account" }));
        return Effect.succeed({
          version: 1,
          selection: { ...owner, instanceId: chosen.instanceId },
          driver: chosen.driver,
          entitlement: "claude-plan",
          workClass: "interactive",
          decidedAt: chosen.checkedAt,
          reason: "only_available",
          alternative: null,
          observedAt: null,
          resetsAt: null,
          inventory: "measured",
        });
      },
    }),
  })(dispatched);
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-08T00:03:00.000Z"));
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:resume-auto"),
      threadId: ThreadId.make("thread:thread-management:chokepoint"),
      messageId: MessageId.make("message:resume-auto"),
      text: "Resume",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    const selection = {
      ...owner,
      instanceId: configured || (grantFirst && !planOnly) ? named : first,
    };
    expect(dispatched).toMatchObject([
      {
        modelSelection: selection,
        requestedModelSelection: { quotaAwareAuto: true },
        autoRoute: { selection },
        autoRoutePreviousRunId: runId,
      },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "stamps autoRoutePreviousRunId from shell.tailRunId when queued runs sit behind a usage-limit failure (AB#14880)",
  () => {
    const { accounts, first, paid, settingsLayer, routing } = claudeAccounts();
    const [, plan, sibling] = accounts;
    const owner = { instanceId: paid, model: "claude-opus-5-5" };
    const failedRunId = RunId.make("run:thread-management:started");
    const queuedRunId = RunId.make("run:thread-management:queued-tail");
    const providers: ServerProvider[] = [
      {
        ...plan!,
        instanceId: paid,
        usageLimits: {
          ...sibling!.usageLimits!,
          windows: [{ ...sibling!.usageLimits!.windows[0]!, usedPercent: 100 }],
        },
      },
      plan!,
      sibling!,
    ].map((provider) => ({ ...provider, auth: { status: "authenticated", funding: "included" } }));
    const dispatched: OrchestrationV2ServerCommand[] = [];
    const layer = layerDispatchChokepointTest(settingsLayer, {
      started: true,
      tailRunId: queuedRunId,
      modelSelection: { ...owner, quotaAwareAuto: true },
      latestRunModelSelection: owner,
      autoRouteOwnerRunId: failedRunId,
      runs: () => [
        { id: failedRunId, status: "failed", modelSelection: owner, providerInstanceId: paid },
        { id: queuedRunId, status: "queued", modelSelection: owner, providerInstanceId: paid },
      ],
      accountRouting: routing(providers),
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
        select: (request) => {
          const chosen = providers.find((p) =>
            allowsRoute(request, p, { ...owner, instanceId: p.instanceId }),
          );
          if (!chosen)
            return Effect.fail(
              new AutoQuotaRouting.QuotaRouteUnavailable({ message: "No account" }),
            );
          return Effect.succeed({
            version: 1,
            selection: { ...owner, instanceId: chosen.instanceId },
            driver: chosen.driver,
            entitlement: "claude-plan",
            workClass: "interactive",
            decidedAt: chosen.checkedAt,
            reason: "only_available",
            alternative: null,
            observedAt: null,
            resetsAt: null,
            inventory: "measured",
          });
        },
      }),
    })(dispatched);
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-08T00:03:00.000Z"));
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:resume-auto-tail-cas"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:resume-auto-tail-cas"),
        text: "Resume with queued runs behind failure",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const selection = { ...owner, instanceId: first };
      expect(dispatched).toMatchObject([
        {
          modelSelection: selection,
          requestedModelSelection: { quotaAwareAuto: true },
          autoRoute: { selection },
          autoRoutePreviousRunId: queuedRunId,
        },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "a replay of an already-accepted command id dispatches despite the instance now being disabled",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-replay");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make("message:thread-management:chokepoint-replay"),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

      expect(dispatched.map((command) => command.type)).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each([
  { case: "another thread joins the demand its active run serves", to: "other", owned: true },
  { case: "another thread stays unattributed without an active run", to: "other", owned: false },
  { case: "its own thread keeps its own demand rules", to: "self", owned: true },
] as const)("an agent's message to $case", ({ to, owned }) => {
  const sender = ThreadId.make("thread:thread-management:sender");
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const demandId = `demand:${"b".repeat(64)}`;
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: {
        [ProviderInstanceId.make("codex_work")]: { driver: "codex", enabled: true },
      },
    }),
    {
      runs: (id) =>
        id === (to === "self" ? threadId : sender) && owned
          ? [
              { id: RunId.make("run:sender:old"), ordinal: 1, status: "completed", demandId: null },
              { id: RunId.make("run:sender:live"), ordinal: 2, status: "running", demandId },
            ]
          : [],
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:thread-management:agent-send"),
      threadId,
      senderThreadId: to === "self" ? threadId : sender,
      messageId: MessageId.make("message:thread-management:agent-send"),
      text: "Please check the build.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
    });

    expect(dispatched).toMatchObject([{ type: "message.dispatch" }]);
    expect((dispatched[0] as { readonly demandId?: string | null }).demandId).toBe(
      to === "other" && owned ? demandId : undefined,
    );
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([{ scheduled: false }, { scheduled: true }])(
  "checks a first dispatch against the routed account and routes Auto by quota (scheduled: $scheduled)",
  ({ scheduled }) => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const limited = ProviderInstanceId.make("codex_work");
    const routed = ProviderInstanceId.make("codex_personal");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const routeInputs: Array<unknown> = [];
    const firstLaunchChecks: Array<unknown> = [];
    const destinationRequests: AutoQuotaRouting.QuotaDestinationRequest[] = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [limited]: { driver: "codex", enabled: true },
          [routed]: { driver: "codex", enabled: true },
        },
        // The thread's own account would be refused; the routed one is not.
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [limited]: { enabled: false } } },
        },
      }),
      {
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: (request) =>
            Effect.sync(() => {
              destinationRequests.push(request);
              return {
                version: 1 as const,
                driver: ProviderDriverKind.make("codex"),
                selection: { instanceId: routed, model: "funded-model" },
                decidedAt: "2026-11-26T00:00:00.000Z",
                workClass: request.workClass,
                reason: "only_available" as const,
                entitlement: "verified-workspace",
                alternative: null,
                resetsAt: null,
                observedAt: null,
                inventory: "unknown" as const,
              };
            }),
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          route: (input) =>
            Effect.sync(() => {
              routeInputs.push(input);
              return { ...input.selection, instanceId: routed };
            }),
          limits: () =>
            Effect.succeed({
              accounts: new Map(),
              estimated: new Set<never>(),
              models: new Map(),
              credits: new Map(),
              grants: new Map(),
            }),
          retryAccount: () => Effect.succeed({}),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
          creditOverruns: Effect.succeed([]),
          holds: Effect.succeed([]),
          launchLimit: () => Effect.succeed(null),
          failoverLaunch: (input) =>
            Effect.sync(() => {
              firstLaunchChecks.push(input);
              if (input.selection.quotaAwareAuto === true) {
                return {
                  selection: { instanceId: routed, model: "fallback" },
                  failover: { reason: "usageLimit" as const, crossProviderFrom: limited },
                };
              }
              return { selection: input.selection, failover: null };
            }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:chokepoint-auto"),
        threadId,
        messageId: MessageId.make("message:thread-management:chokepoint-auto"),
        text: "First message",
        attachments: [],
        ...(scheduled
          ? {
              scheduledTaskId: ScheduledTaskId.make("scheduled-task:chokepoint-auto"),
              launchAlreadyRouted: true as const,
            }
          : {}),
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      // A thread that never ran has no account of its own to stay on.
      expect(routeInputs).toEqual([
        {
          selection: { instanceId: limited, model: "test" },
          projectId,
          currentInstanceId: null,
          scheduled,
          requesterThreadId: threadId,
        },
      ]);
      expect(firstLaunchChecks).toHaveLength(scheduled ? 0 : 1);
      expect(dispatched).toMatchObject([
        { type: "message.dispatch", modelSelection: { instanceId: routed, model: "test" } },
      ]);
      const unresolved = { instanceId: routed, model: "placeholder", quotaAwareAuto: true };
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:fresh-quota"),
        threadId,
        messageId: MessageId.make("message:thread-management:fresh-quota"),
        text: "First Auto message",
        attachments: [],
        modelSelection: unresolved,
        ...(scheduled
          ? { scheduledTaskId: ScheduledTaskId.make("scheduled-task:fresh-quota") }
          : {}),
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      expect(dispatched.at(-1)).toMatchObject({
        modelSelection: { instanceId: routed, model: "funded-model" },
        autoRoute: { selection: { instanceId: routed, model: "funded-model" } },
      });
      expect(destinationRequests).toMatchObject([
        { projectId, workClass: scheduled ? "scheduled" : "interactive" },
      ]);
      expect(firstLaunchChecks).toHaveLength(scheduled ? 0 : 1);
      const before = dispatched.length;
      const profile = { instanceId: routed, model: "funded-model", quotaAwareAuto: true };
      const proof = AutoQuotaRouting.linkedQuotaProof(projectId, threadId, {
        entitlement: "verified-workspace",
        onCredits: false,
      });
      const bound = (model: string, stamp: string, key: string) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("linked:" + key),
          threadId,
          messageId: MessageId.make("message:" + key),
          text: "Linked",
          attachments: [],
          modelSelection: {
            ...profile,
            model,
            quotaBinding: { driver: ProviderDriverKind.make("codex"), proof: stamp },
          },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      const previousPayer = AutoQuotaRouting.linkedQuotaProof(projectId, threadId, {
        entitlement: "previous-workspace",
        onCredits: false,
      });
      for (const effect of [
        bound("funded-model", previousPayer, "switched-payer"),
        bound("different-profile", proof, "switched-profile"),
      ]) {
        const refused = yield* effect.pipe(Effect.flip);
        expect(refused._tag).toBe("OrchestratorAutoRouteUnavailableError");
      }
      expect(dispatched.length).toBe(before);
      yield* bound("funded-model", proof, "confirmed");
      expect(dispatched.at(-1)).toMatchObject({
        autoRoute: {
          linkedBinding: { proof },
          selection: { instanceId: routed, model: "funded-model" },
        },
      });
      for (const role of ["review", "research"] as const) {
        yield* threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:thread-management:restricted-" + role),
          parentThreadId: threadId,
          parentRunId: RunId.make("run:thread-management:chokepoint"),
          parentNodeId: NodeId.make("node:thread-management:chokepoint"),
          task: "Review the diff.",
          role,
          reviewAssignment: {
            handle: "assignment-1",
            ...(role === "research" && { planOnly: true }),
          },
          modelSelection: unresolved,
          runtimeMode: "approval-required",
          interactionMode: "default",
          projectId,
        } as OrchestrationV2ServerCommand);
        // A restricted review may only open on a driver whose session enforces its tool limits.
        const review = destinationRequests.at(-1)!;
        expect(review.planOnly).toBe(role === "research" ? true : undefined);
        const offer = (driver: string) =>
          review.accepts({ driver: ProviderDriverKind.make(driver) } as never, {
            instanceId: routed,
            model: "funded-model",
          });
        expect([offer("codex"), offer("claudeAgent")]).toEqual([false, true]);
      }
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("a review looks for another provider than the one its parent run used (AB#20440)", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const reviewed: Array<ProviderInstanceId | undefined> = [];
  const author = ProviderInstanceId.make("codex_work");
  const parentRunId = RunId.make("run:thread-management:author");
  // A person's message queued for another provider already set what the thread picks and shows.
  const queued = { instanceId: ProviderInstanceId.make("claude_max"), model: "claude-opus-5-6" };
  const layer = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: {
        [author]: { driver: "codex", enabled: true },
        [queued.instanceId]: { driver: "claudeAgent", enabled: true },
      },
    }),
    {
      started: true,
      activeRunId: parentRunId,
      runs: () => [{ id: parentRunId, ordinal: 1, providerInstanceId: author }],
      modelSelection: queued,
      latestRunModelSelection: queued,
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({}),
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
        select: ({ reviewOfInstanceId }) => {
          reviewed.push(reviewOfInstanceId);
          return Effect.fail(new AutoQuotaRouting.QuotaRouteUnavailable({ message: "stop here" }));
        },
      }),
    },
  )(dispatched);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* Effect.flip(
      threads.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:review-of-author"),
        parentThreadId: ThreadId.make("thread:thread-management:chokepoint"),
        parentRunId,
        parentNodeId: NodeId.make("node:review-of-author"),
        task: "Review the diff.",
        role: "review",
        modelSelection: { ...queued, quotaAwareAuto: true },
        runtimeMode: "full-access",
        interactionMode: "default",
      }),
    );
    expect(reviewed).toEqual([author]);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { name: "offers a task's saved fallbacks to routing for a chat that already ran", started: true },
  { name: "leaves a task's first run in a new chat to the launch check", started: false },
  {
    name: "keeps a pinned research launch on the subscription",
    started: false,
    planOnly: true as const,
  },
  {
    name: "keeps a pinned research continuation on the subscription",
    started: true,
    planOnly: true as const,
  },
])("$name", ({ started, planOnly }) => {
  const current = ProviderInstanceId.make(planOnly ? "claude_main" : "codex_work");
  const fallbackModelSelections = [
    { instanceId: ProviderInstanceId.make("claude_max"), model: "claude-sonnet-5-5" },
  ];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const offered: Array<unknown> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: {
        [current]: { driver: planOnly ? "claudeAgent" : "codex", enabled: true },
      },
    }),
    {
      started,
      ...(planOnly && {
        restrictedReview: true,
        planOnly,
        modelSelection: { instanceId: current, model: "claude-sonnet-5-5" },
      }),
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        failoverLaunch: (input) =>
          Effect.sync(() => {
            offered.push(input.planOnly);
            return { selection: input.selection, failover: null };
          }),
        route: (input) =>
          Effect.sync(() => {
            offered.push([input.scheduledContinuation, input.planOnly]);
            return input.selection;
          }),
      }),
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    // The fake orchestrator stores no run, so the send fails once it is routed.
    yield* threads
      .sendToThread({
        projectId: ProjectId.make("project:thread-management:chokepoint"),
        commandId: CommandId.make("command:thread-management:task-occurrence"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:task-occurrence"),
        scheduledTaskId: ScheduledTaskId.make("scheduled-task:fallbacks"),
        scheduledContinuation: { fallbackModelSelections },
        text: "Run the task.",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.flip);

    expect(offered).toEqual([
      ...(!started ? [planOnly] : []),
      [started ? { fallbackModelSelections, runtimeMode: "full-access" } : undefined, planOnly],
    ]);
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([
  { history: "thinking this account produced", recorded: true },
  { history: "no saved thinking", recorded: false },
])("tells routing whether a thread holds $history", ({ recorded }) => {
  const current = ProviderInstanceId.make("codex_work");
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const held: Array<boolean | undefined> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: { [current]: { driver: "claudeAgent", enabled: true } },
    }),
    {
      started: true,
      providerThreads: [
        {
          id: ProviderThreadId.make("provider-thread:started"),
          providerInstanceId: current,
          ...(recorded ? { nativeMetadata: { claudeThinkingInstanceId: current } } : {}),
        },
      ],
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
        route: (input) =>
          Effect.sync(() => {
            held.push(input.currentHoldsThinking);
            return input.selection;
          }),
      }),
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:thread-management:saved-thinking"),
      threadId: ThreadId.make("thread:thread-management:chokepoint"),
      messageId: MessageId.make("message:thread-management:saved-thinking"),
      text: "Carry on",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    expect(held).toEqual([recorded ? true : undefined]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("a buffered provider wake-up stays on its account when routing would move it", () => {
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const current = ProviderInstanceId.make("codex_work");
  const routed = ProviderInstanceId.make("codex_personal");
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const routeInputs: Array<unknown> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: {
        [current]: { driver: "codex", enabled: true },
        [routed]: { driver: "codex", enabled: true },
      },
    }),
    {
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        accountsWithRoom: () => Effect.succeed([]),
        scheduledRunBlock: () => Effect.succeed(null),
        releaseAllowedHolds: Effect.succeed(false),
        threadLimitStand: () => Effect.succeed(null),
        route: (input) =>
          Effect.sync(() => {
            routeInputs.push(input);
            return { ...input.selection, instanceId: routed };
          }),
        limits: () =>
          Effect.succeed({
            accounts: new Map(),
            estimated: new Set<never>(),
            models: new Map(),
            credits: new Map(),
            grants: new Map(),
          }),
        retryAccount: () => Effect.succeed({}),
        creditRefusal: () => Effect.succeed(null),
        creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        creditOverruns: Effect.succeed([]),
        holds: Effect.succeed([]),
        launchLimit: () => Effect.succeed(null),
        failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
      }),
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:thread-management:provider-wake"),
      threadId,
      messageId: MessageId.make("message:thread-management:provider-wake"),
      text: 'Background command "verify" completed (exit code 0)',
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "provider",
    });

    expect(routeInputs).toEqual([]);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).not.toHaveProperty("modelSelection");
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([
  { label: "rejects an agent send", running: false, source: "mcp" },
  { label: "still steers a running turn", running: true, source: "mcp" },
  { label: "does not retry for a scheduled send", running: false, source: "scheduled" },
  { label: "does not retry for another demand", running: false, source: "forwarded" },
  { label: "retries for a client send", running: false, source: "client" },
])("sendToThread with a missing worktree $label", ({ running, source }) => {
  const projectId = ProjectId.make("project:thread-management:worktree-gone");
  const threadId = ThreadId.make("thread:thread-management:worktree-gone");
  const dispatched: Array<string> = [];
  const retries: boolean[] = [];
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(
      Layer.mock(WorkspaceGuard.WorkspaceGuard)({
        takeRecreated: () => Effect.undefined,
        restore: (_, options) => {
          retries.push(options.explicitRetry);
          return Effect.fail(
            new WorkspaceGuard.WorktreeRecreateError({
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              cause: new Error("branch_checked_out_in_worktree"),
            }),
          );
        },
      }),
    ),
    Layer.provide(
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        ensureTranscript: () => Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
      }),
    ),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: threadId,
              projectId,
              deletedAt: null,
              archivedAt: null,
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            },
            runs: running
              ? [
                  {
                    id: RunId.make("run:thread-management:worktree-gone"),
                    status: "running",
                    activeAttemptId: "attempt:thread-management:worktree-gone",
                  },
                ]
              : [],
            providerTurns: running
              ? [
                  {
                    runAttemptId: "attempt:thread-management:worktree-gone",
                    status: "running",
                  },
                ]
              : [],
            messages: [],
            turnItems: [],
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.type);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(layerReceiptsTest),
  );

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make("command:thread-management:worktree-gone"),
        messageId: MessageId.make("message:thread-management:worktree-gone"),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: source === "mcp" ? "agent" : "user",
        creationSource: source === "mcp" ? "mcp" : "web",
        ...(source === "scheduled" ? { scheduledTaskId: ScheduledTaskId.make("scheduled") } : {}),
        ...(source === "forwarded" ? { demandId: "other" } : {}),
      }),
    );
    // The mock records no message, so a dispatched send ends in the projection read.
    expect(error._tag).toBe(
      running
        ? "ThreadManagementDurableRunProjectionError"
        : "ThreadManagementWorktreeRestoreError",
    );
    expect(dispatched).toEqual(running ? ["message.dispatch"] : []);
    expect(retries).toEqual(running ? [] : [source === "client"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([
  "queue.resume",
  "queued-run.start",
  "thread.metadata.update",
  "message.dispatch",
] as const)("%s retains the Auto task's routing limits and restricted reviewer", (type) => {
  const queuedId = RunId.make("held-review");
  const queued = type === "queue.resume" || type === "queued-run.start";
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const requested = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "test",
    options: [{ id: "effort", value: "xhigh" }],
  };
  const constraints = { minTier: "deep", excludeVendorFamily: "openai" } as const;
  let queuedSelection: ModelSelection = requested;
  const attempts: AutoQuotaRouting.QuotaDestinationRequest[] = [];
  const dispatched: OrchestrationV2ServerCommand[] = [];
  let readable = true;
  const layerTest = layerDispatchChokepointTest(ServerSettings.layerTest(), {
    started: true,
    restrictedReview: true,
    modelSelection: { ...requested, quotaAwareAuto: true },
    runs: () =>
      queued
        ? [
            {
              id: queuedId,
              status: "queued",
              queueHeld: true,
              queueNeedsAutoRoute: true,
              modelSelection: queuedSelection,
            },
          ]
        : [],
    accountRouting: Layer.mock(AccountRouting.AccountRouting)({
      routeStartedAuto: () =>
        Effect.succeed(
          readable ? { kind: "reroute", routingConstraints: constraints } : { kind: "unavailable" },
        ),
      getAutoRoutingConstraints: (thread, run) => {
        expect([thread, run]).toEqual([
          threadId,
          queued ? queuedId : "run:thread-management:started",
        ]);
        return readable
          ? Effect.succeed(constraints)
          : Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
      },
    }),
    quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
      withAdmission: (effect) => effect,
      select: (input) => {
        attempts.push(input);
        return Effect.fail(
          new AutoQuotaRouting.QuotaRouteUnavailable({ message: "No eligible account" }),
        );
      },
    }),
  })(dispatched);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const command = (key: string): OrchestrationV2ServerCommand => {
      const request = { threadId, commandId: CommandId.make(key) };
      const message = { messageId: MessageId.make(key), text: "Continue" };
      switch (type) {
        case "queue.resume":
          return { type, ...request };
        case "queued-run.start":
          return { type, ...request, runId: queuedId };
        case "thread.metadata.update":
          return { type, ...request, worktreePath: "/next", continuation: message };
        case "message.dispatch":
          return {
            type,
            ...request,
            ...message,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          };
      }
    };
    const dispatch = (key: string) => threads.dispatch(command(key)).pipe(Effect.flip);
    expect((yield* dispatch("readable"))._tag).toBe("OrchestratorAutoRouteUnavailableError");
    const [request] = attempts;
    expect(request?.routingConstraints).toEqual(constraints);
    expect(request?.requiredOptions).toBeUndefined();
    const accepts = (driver: string) =>
      request!.accepts({ driver: ProviderDriverKind.make(driver) } as ServerProvider, requested);
    expect([accepts("codex"), accepts("claudeAgent")]).toEqual([false, true]);
    readable = false;
    expect((yield* dispatch("unreadable"))._tag).toBe("OrchestratorAutoRouteUnavailableError");
    expect(attempts).toHaveLength(1);
    if (queued) {
      readable = true;
      queuedSelection = {
        ...requested,
        quotaAwareAuto: true,
        quotaBinding: { driver: ProviderDriverKind.make("claudeAgent"), proof: "0123456789abcdef" },
      };
      expect((yield* dispatch("bound"))._tag).toBe("OrchestratorAutoRouteUnavailableError");
      expect(attempts.at(1)?.requiredOptions).toEqual(requested.options);
      expect(attempts.at(1)?.linkedSeat).toBeDefined();
    }
    expect(dispatched).toEqual([]);
  }).pipe(Effect.provide(layerTest));
});

it.effect(
  "a started Auto thread keeps its verified owner and rechecks an account switch and worktree handoff",
  () => {
    const codexWork = ProviderInstanceId.make("codex_work");
    const codexSpare = ProviderInstanceId.make("codex_spare");
    const ranOn = { instanceId: codexSpare, model: "test", quotaAwareAuto: true };
    const queuedId = RunId.make("run:thread-management:needs-auto-route");
    const requested = { instanceId: codexSpare, model: "edited" };
    const waiting = {
      id: queuedId,
      ordinal: 4,
      status: "queued",
      queueHeld: true,
      queueNeedsAutoRoute: true,
      modelSelection: requested,
    } as const;
    const owner = {
      id: RunId.make("run:thread-management:started"),
      ordinal: 1,
      autoRoute: { selection: { instanceId: codexSpare, model: "test" } },
    } as Partial<OrchestrationV2Run>;
    let runs: Array<Partial<OrchestrationV2Run>> = [owner, waiting];
    let funded = true;
    const destinations: Array<string | undefined> = [];
    const limits: Array<AutoRoutingConstraints | undefined> = [];
    const asked = { minTier: "deep" } as const;
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [codexWork]: { driver: "codex", enabled: true },
          [codexSpare]: { driver: "codex", enabled: true },
        },
      }),
      {
        started: true,
        modelSelection: ranOn,
        latestRunModelSelection: ranOn,
        runs: () => runs,
        autoRouteOwnerRunId: RunId.make("run:thread-management:started"),
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: (input) => {
            destinations.push(input.cwd);
            limits.push(input.routingConstraints);
            if (!funded)
              return Effect.fail(
                new AutoQuotaRouting.QuotaRouteUnavailable({
                  message: "Auto cannot verify funding for any available account.",
                }),
              );
            return Effect.succeed({
              version: 1,
              selection: { instanceId: codexWork, model: "test" },
              driver: ProviderDriverKind.make("codex"),
              entitlement: "codex-plan",
              decidedAt: "2026-12-08T12:00:00Z",
              workClass: "interactive",
              reason: "only_available",
              alternative: null,
              observedAt: null,
              resetsAt: null,
              inventory: "measured",
            });
          },
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          getAutoRoutingConstraints: () => Effect.succeed(asked),
          routeStartedAuto: () =>
            Effect.succeed({ kind: "stay", selection: { instanceId: codexSpare, model: "test" } }),
          autoContinuation,
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:legacy-auto"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:legacy-auto"),
        text: "Carry on",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:legacy-auto-failover"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:legacy-auto-failover"),
        automaticContinuationOfRunId: RunId.make("run:thread-management:started"),
        modelSelection: { ...ranOn, instanceId: codexWork },
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      });

      expect(
        dispatched.map(
          (command) => (command as { readonly modelSelection?: ModelSelection }).modelSelection,
        ),
      ).toEqual([
        { instanceId: codexSpare, model: "test" },
        { instanceId: codexWork, model: "test" },
      ]);
      expect(
        dispatched.map(
          (command) =>
            (command as { readonly requestedModelSelection?: ModelSelection })
              .requestedModelSelection?.quotaAwareAuto,
        ),
      ).toEqual([true, true]);
      expect(dispatched[1]).toMatchObject({
        autoRoute: { selection: { instanceId: codexWork, model: "test" } },
      });
      expect(destinations).toHaveLength(1);
      expect(limits).toEqual([asked]);
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:thread-management:reroute-handoff"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        worktreePath: "/handoff-workspace",
        continuation: {
          messageId: MessageId.make("message:thread-management:handoff"),
          text: "Continue.",
        },
      });
      expect(destinations.at(-1)).toBe("/handoff-workspace");
      expect(limits.at(-1)).toEqual(asked);
      expect(dispatched[2]).toMatchObject({
        continuationAutoRoute: { selection: { instanceId: codexWork } },
      });
      // Older servers can leave an Auto resume ahead of the message that still needs a route.
      const staleId = RunId.make("run:stale");
      const stale = {
        ...waiting,
        id: staleId,
        ordinal: 2,
        manualContinuationOfRunId: RunId.make("run:superseded"),
      };
      const latest = { id: RunId.make("run:newer"), status: "interrupted", ordinal: 3 } as const;
      runs = [stale, latest, waiting];
      for (const type of ["queue.resume", "queued-run.start"] as const) {
        const request = {
          commandId: CommandId.make(`retry:${type}`),
          threadId: ThreadId.make("thread:thread-management:chokepoint"),
        };
        yield* threads.dispatch(
          type === "queue.resume" ? { type, ...request } : { type, ...request, runId: queuedId },
        );
        expect(dispatched.at(-1)).toMatchObject({
          type,
          queuedAutoRoute: {
            runId: queuedId,
            requested,
            decision: { selection: { instanceId: codexWork, model: "test" } },
          },
        });
      }
      expect(destinations).toHaveLength(4);
      expect(limits).toEqual([asked, asked, asked, asked]);
      funded = false;
      const rejected = yield* threads
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make("retry:unfunded"),
          threadId: ThreadId.make("thread:thread-management:chokepoint"),
        })
        .pipe(Effect.flip);
      expect(rejected._tag).toBe("OrchestratorAutoRouteUnavailableError");
      expect(dispatched).toHaveLength(5);
      runs = [stale, latest];
      for (const type of ["queue.resume", "queued-run.start"] as const) {
        const request = {
          commandId: CommandId.make(`stale:${type}`),
          threadId: ThreadId.make("thread:thread-management:chokepoint"),
        };
        const command =
          type === "queue.resume" ? { type, ...request } : { type, ...request, runId: staleId };
        yield* threads.dispatch(command);
        expect(dispatched.at(-1)).toEqual(command);
      }
      expect(destinations).toHaveLength(5);
      funded = true;
      runs = [latest, { ...waiting, manualContinuationOfRunId: latest.id }];
      yield* threads.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("retry:current-resume"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
      });
      expect(dispatched.at(-1)).toMatchObject({ queuedAutoRoute: { runId: queuedId } });
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "a started Auto thread switches to another provider via Auto when its current provider has no plan room",
  () => {
    const claudeMain = ProviderInstanceId.make("claude_main");
    const codexMain = ProviderInstanceId.make("codex_main");
    const ranOn = { instanceId: claudeMain, model: "claude-opus-5-5", quotaAwareAuto: true };
    const reroutedSelection = { instanceId: codexMain, model: "gpt-6.2-astra" };
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [claudeMain]: { driver: "claudeAgent", enabled: true },
          [codexMain]: { driver: "codex", enabled: true },
        },
      }),
      {
        started: true,
        modelSelection: ranOn,
        latestRunModelSelection: { instanceId: claudeMain, model: "claude-opus-5-5" },
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: () =>
            Effect.succeed({
              version: 1,
              selection: reroutedSelection,
              driver: ProviderDriverKind.make("codex"),
              entitlement: "codex-plan",
              decidedAt: "2026-12-08T12:00:00Z",
              workClass: "interactive",
              reason: "upcoming_reset",
              alternative: null,
              observedAt: "2026-12-08T12:00:00Z",
              resetsAt: "2026-12-09T00:00:00Z",
              inventory: "measured",
            }),
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          routeStartedAuto: () => Effect.succeed({ kind: "reroute" }),
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:started-auto-reroute"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:started-auto-reroute"),
        text: "Continue on another provider",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      expect(dispatched).toMatchObject([
        {
          type: "message.dispatch",
          modelSelection: reroutedSelection,
          requestedModelSelection: { quotaAwareAuto: true },
          autoRoute: { selection: reroutedSelection },
          autoRoutePreviousRunId: RunId.make("run:thread-management:started"),
        },
      ]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each(["reroute", "same_provider", "stay"] as const)(
  "a started Auto thread re-routes at the tier its first task asked for (%s)",
  (kind) => {
    let unreadable = false;
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const selection = { instanceId, model: "claude-sonnet-5-5", quotaAwareAuto: true };
    const asked = { capabilityTier: "standard" } as const;
    const requested: Array<AutoRoutingConstraints | undefined> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "claudeAgent", enabled: true } },
      }),
      {
        started: true,
        modelSelection: selection,
        latestRunModelSelection: selection,
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: (request) => {
            requested.push(request.routingConstraints);
            return Effect.fail(
              new AutoQuotaRouting.QuotaRouteUnavailable({ message: "No eligible route." }),
            );
          },
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          autoContinuation,
          routeStartedAuto: () => {
            if (kind === "reroute")
              return Effect.succeed(
                unreadable
                  ? ({ kind: "unavailable" } as const)
                  : { kind, routingConstraints: asked },
              );
            return Effect.succeed({
              kind,
              selection:
                kind === "stay"
                  ? selection
                  : {
                      ...selection,
                      instanceId: ProviderInstanceId.make("claude_other"),
                    },
            });
          },
          getAutoRoutingConstraints: (threadId) =>
            unreadable
              ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
              : Effect.succeed(asked),
        }),
      },
    )([]);
    const followUp = (key: string, routingConstraints?: AutoRoutingConstraints) =>
      ThreadManagementService.ThreadManagementService.pipe(
        Effect.flatMap((threads) =>
          threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:${key}`),
            threadId: ThreadId.make("thread:thread-management:chokepoint"),
            messageId: MessageId.make(`message:${key}`),
            ...(routingConstraints && { routingConstraints }),
            text: "Continue",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          }),
        ),
        Effect.result,
      );
    return Effect.gen(function* () {
      yield* followUp("later-turn");
      yield* followUp("later-turn-with-own-tier", { capabilityTier: "deep" });
      unreadable = true;
      const blocked = yield* followUp("later-turn-unreadable");
      expect(blocked._tag === "Failure" ? blocked.failure : undefined).toMatchObject({
        _tag: "OrchestratorAutoRouteUnavailableError",
      });
      expect(requested).toEqual([{ capabilityTier: "standard" }, { capabilityTier: "deep" }]);
    }).pipe(Effect.provide(layerTest));
  },
);

describe("a person's message in an Auto chat", () => {
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const claude = ProviderInstanceId.make("claude_main");
  const spare = ProviderInstanceId.make("claude_spare");
  const sonnet = { instanceId: claude, model: "claude-sonnet-5-5" };
  const opus = { instanceId: claude, model: "claude-opus-5-5" };
  const astra = { instanceId: ProviderInstanceId.make("codex_main"), model: "gpt-6.3-astra" };
  const claudeDriver = ProviderDriverKind.make("claudeAgent");
  const settings = ServerSettings.layerTest({
    providerInstances: {
      [claude]: { driver: "claudeAgent", enabled: true },
      [spare]: { driver: "claudeAgent", enabled: true },
      [astra.instanceId]: { driver: "codex", enabled: true },
    },
  });
  const message = (key: string, text: string) =>
    ({
      type: "message.dispatch",
      commandId: CommandId.make(`command:${key}`),
      threadId,
      messageId: MessageId.make(`message:${key}`),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }) as const satisfies OrchestrationV2ServerCommand;
  const plain = "Rename the Save button";
  const hard = "Find the root cause of the deadlock";
  const picked = [{ id: "effort", value: "low" }];
  /** Every client sends this for a model with a Fast toggle nobody touched. */
  const fastOff = { id: "fastMode", value: false };
  const highEffort = { id: "effort", value: "high" };
  /** An Auto router that can run only `runnable`, and what it was asked for. */
  const router = (runnable: ReadonlyArray<ModelSelection>, refusesPicks = false) => {
    const asked: AutoQuotaRouting.QuotaDestinationRequest[] = [];
    const layer = Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
      withAdmission: (effect) => effect,
      select: (request) => {
        asked.push(request);
        const { requiredOptions } = request;
        const driverOf = (entry: ModelSelection) =>
          entry.instanceId === astra.instanceId ? ProviderDriverKind.make("codex") : claudeDriver;
        const selection = runnable.find((entry) =>
          request.accepts(
            { instanceId: entry.instanceId, driver: driverOf(entry) } as ServerProvider,
            entry,
          ),
        );
        return selection === undefined || (refusesPicks && requiredOptions)
          ? Effect.fail(new AutoQuotaRouting.QuotaRouteUnavailable({ message: "No route." }))
          : Effect.succeed({
              version: 1,
              selection,
              driver: driverOf(selection),
              ...(requiredOptions && { requiredOptions }),
              entitlement: "claude-plan",
              decidedAt: "2026-12-22T12:00:00Z",
              workClass: "interactive",
              reason: "upcoming_reset",
              alternative: null,
              observedAt: "2026-12-22T12:00:00Z",
              resetsAt: null,
              inventory: "measured",
            });
      },
    });
    return { asked, layer };
  };

  it.effect.each<{
    readonly name: string;
    readonly text: string;
    readonly expected: AutoRouteConstraints | undefined;
    readonly options?: ModelSelection["options"];
    readonly agent?: boolean;
    readonly stated?: AutoRoutingConstraints;
  }>([
    { name: "hard work", text: hard, expected: { turnTier: "frontier" } },
    { name: "any other message", text: plain, expected: undefined },
    { name: "a picked effort", text: hard, options: picked, expected: undefined },
    {
      name: "hard work with an untouched Fast toggle",
      text: hard,
      options: [fastOff],
      expected: { turnTier: "frontier" },
    },
    { name: "an agent's message", text: hard, agent: true, expected: undefined },
    {
      name: "a stated tier",
      text: hard,
      stated: { capabilityTier: "fast" },
      expected: { capabilityTier: "fast" },
    },
  ])("starts the chat by what it needs: $name", ({ text, expected, options, agent, stated }) => {
    const { asked, layer } = router([opus]);
    const selection = { ...opus, ...(options && { options }), quotaAwareAuto: true };
    const sender = agent
      ? ({ createdBy: "agent", creationSource: "server" } as const)
      : ({ createdBy: "user", creationSource: "web" } as const);
    const constraints = stated && { routingConstraints: stated };
    const layerTest = layerDispatchChokepointTest(settings, {
      modelSelection: selection,
      quotaRouting: layer,
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({}),
    })([]);
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({ ...message("first", text), ...sender, ...constraints });
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:created"),
        threadId: ThreadId.make("thread:created"),
        projectId: ProjectId.make("project:thread-management:chokepoint"),
        title: "New chat",
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        ...sender,
        initialMessage: {
          messageId: MessageId.make("message:created"),
          text,
          attachments: [],
          ...constraints,
        },
      });
      expect(asked.map((request) => request.routingConstraints)).toEqual([expected, expected]);
      expect(asked.map((request) => request.requiredOptions)).toEqual([options, options]);
    }).pipe(Effect.provide(layerTest));
  });

  const ownerRunId = RunId.make("run:thread-management:owner");
  const raisedConstraints = { turnTier: "frontier" } as const;
  /** Sends `command` to a started chat on `current`. */
  const followUp = (input: {
    readonly current: ModelSelection;
    /** What the decision behind `current` was made for; null when no route chose it. */
    readonly decision?: Pick<AutoRouteDecision, "requiredOptions" | "routingConstraints"> | null;
    /** The chat ran on a model picked by hand until this message. */
    readonly manual?: boolean;
    /** The other account of its provider that the chat moves to. */
    readonly moved?: ModelSelection;
    /** The chat's account has no room, so Auto chooses again among every provider. */
    readonly rerouted?: true;
    /** No account offers the options picked for the chat. */
    readonly refusesPicks?: true;
    /** What the chat's latest run used, when that is not `current`. */
    readonly latest?: ModelSelection;
    readonly queuedRun?: Partial<OrchestrationV2Run> & Pick<OrchestrationV2Run, "id">;
    readonly queuedMessage?: Partial<OrchestrationV2ConversationMessage>;
    readonly runnable: ReadonlyArray<ModelSelection>;
    readonly command: OrchestrationV2ServerCommand;
    readonly activeRunId?: RunId;
    /** The turn of the active run, which is still starting without one. */
    readonly turn?: { readonly steers?: true; readonly stopped?: true };
  }) => {
    const { asked, layer } = router(input.runnable, input.refusesPicks);
    const dispatched: OrchestrationV2ServerCommand[] = [];
    const checked: ModelSelection[] = [];
    const constraintsReadFor: Array<RunId | undefined> = [];
    const ownerRun = {
      id: ownerRunId,
      ordinal: 1,
      status: "completed" as const,
      modelSelection: input.current,
      autoRoute: {
        selection: input.current,
        driver: claudeDriver,
        ...input.decision,
      } as OrchestrationV2Run["autoRoute"],
    };
    const attemptId = RunAttemptId.make("attempt:live");
    const providerThread = {
      id: ProviderThreadId.make("provider-thread:live"),
      providerSessionId: ProviderSessionId.make("session:live"),
    };
    const activeRun = input.activeRunId && {
      id: input.activeRunId,
      ordinal: 2,
      status: input.turn ? ("running" as const) : ("starting" as const),
      activeAttemptId: attemptId,
      providerThreadId: providerThread.id,
      userMessageId: MessageId.make("message:live"),
      modelSelection: input.current,
    };
    const layerTest = layerDispatchChokepointTest(settings, {
      started: true,
      ...(input.decision !== null && { autoRouteOwnerRunId: ownerRunId }),
      modelSelection: { ...input.current, ...(!input.manual && { quotaAwareAuto: true }) },
      latestRunModelSelection: input.latest ?? input.current,
      runs: () => [ownerRun, ...[activeRun, input.queuedRun].filter((run) => run !== undefined)],
      providerThreads: [providerThread],
      ...(input.turn && {
        turn: {
          providerTurns: [{ runAttemptId: attemptId, status: "running" }],
          providerSessions: [
            {
              id: providerThread.providerSessionId,
              capabilities: {
                turns: {
                  supportsActiveSteering: input.turn.steers === true,
                  supportsQueuedMessages: true,
                },
              },
            },
          ],
          turnItems: input.turn.stopped ? [{ type: "run_interrupt_request" }] : [],
        },
      }),
      ...(input.queuedRun && { queuedRuns: [input.queuedRun], tailRunId: input.queuedRun.id }),
      ...(input.queuedMessage && { queuedMessages: [input.queuedMessage] }),
      ...(input.activeRunId && { activeRunId: input.activeRunId }),
      quotaRouting: layer,
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        getAutoRoutingConstraints: (_, runId) => {
          constraintsReadFor.push(runId);
          return Effect.undefined;
        },
        autoContinuation,
        routeStartedAuto: ({ selection }) => {
          checked.push(selection);
          if (input.rerouted) return Effect.succeed({ kind: "reroute", driver: claudeDriver });
          return Effect.succeed(
            input.moved
              ? { kind: "same_provider", selection: input.moved }
              : { kind: "stay", selection },
          );
        },
      }),
    })(dispatched);
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch(input.command);
      return {
        asked: asked.map((request) => request.routingConstraints),
        required: asked.map((request) => request.requiredOptions),
        checked,
        constraintsReadFor,
        dispatched,
      };
    }).pipe(Effect.provide(layerTest));
  };

  it.effect("raises a started chat on its own account when a message needs more", () =>
    Effect.gen(function* () {
      const result = yield* followUp({
        current: sonnet,
        runnable: [{ ...opus, instanceId: spare }, opus],
        command: message("harder", hard),
      });
      expect(result.asked).toEqual([raisedConstraints]);
      expect(result.dispatched).toMatchObject([
        {
          modelSelection: opus,
          requestedModelSelection: { quotaAwareAuto: true },
          autoRoute: { selection: opus },
          autoRoutePreviousRunId: "run:thread-management:started",
        },
      ]);
    }),
  );

  it.effect.each<{
    readonly name: string;
    readonly current: ModelSelection;
    readonly sent: ModelSelection;
  }>([
    {
      name: "with an untouched Fast toggle",
      current: { ...opus, options: [highEffort] },
      sent: { ...opus, options: [highEffort, fastOff] },
    },
    {
      name: "with nothing but an untouched Fast toggle",
      current: opus,
      sent: { ...opus, options: [fastOff] },
    },
  ])("raises a chat when the app sends back the selection it shows, $name", (test) =>
    Effect.gen(function* () {
      const result = yield* followUp({
        ...test,
        runnable: [opus],
        command: {
          ...message("shown", hard),
          modelSelection: { ...test.sent, quotaAwareAuto: true },
        },
      });
      expect(result.asked).toEqual([raisedConstraints]);
      expect(result.required).toEqual([undefined]);
      expect(result.dispatched).toMatchObject([{ autoRoute: { selection: opus } }]);
    }),
  );

  it.effect("never raises a chat past an option picked for this message", () =>
    Effect.gen(function* () {
      const result = yield* followUp({
        current: { ...opus, options: [highEffort] },
        runnable: [opus],
        command: {
          ...message("picked", hard),
          modelSelection: { ...opus, options: [...picked, fastOff], quotaAwareAuto: true },
        },
      });
      expect(result.asked).toEqual([]);
    }),
  );

  const queuedRunId = RunId.make("run:thread-management:queued");
  const byPerson = { createdBy: "user", creationSource: "web" } as const;
  const wakeSender = {
    createdBy: "agent",
    creationSource: "provider",
    notification: {
      source: { kind: "background_task" },
      outcome: "completed",
      summary: "Build finished",
    },
  } as const;
  it.effect.each<{
    readonly name: string;
    readonly queued?: Partial<OrchestrationV2Run>;
    readonly sender: Partial<OrchestrationV2ConversationMessage>;
    /** The chat's selection, which the app sends back with the message. */
    readonly shown?: ModelSelection;
    readonly raised: boolean;
  }>([
    {
      name: "against the raise that waits before it",
      queued: { autoRoute: { selection: opus } as OrchestrationV2Run["autoRoute"] },
      sender: byPerson,
      raised: true,
    },
    {
      name: "against that raise when the app sends back what the chat still shows",
      queued: { autoRoute: { selection: opus } as OrchestrationV2Run["autoRoute"] },
      sender: byPerson,
      shown: { ...sonnet, options: [highEffort] },
      raised: true,
    },
    { name: "never past a model picked before it", sender: byPerson, raised: false },
    {
      name: "past a message that follows the chat",
      sender: { createdBy: "agent", creationSource: "server", followsThreadSelection: true },
      raised: true,
    },
    {
      name: "past a background wake, which nobody routed",
      sender: wakeSender,
      raised: true,
    },
  ])("raises a message that waits in a queue: $name", ({ queued, sender, shown, raised }) =>
    Effect.gen(function* () {
      const waiting = MessageId.make("message:waiting");
      const result = yield* followUp({
        current: shown ?? opus,
        queuedRun: {
          id: queuedRunId,
          userMessageId: waiting,
          status: "queued",
          ordinal: 3,
          modelSelection: opus,
          ...queued,
        },
        queuedMessage: { id: waiting, ...sender },
        runnable: [opus],
        command: {
          ...message("behind-queue", hard),
          dispatchMode: { type: "queue_after_active" },
          ...(shown && { modelSelection: { ...shown, quotaAwareAuto: true } }),
        },
        activeRunId: RunId.make("run:thread-management:active"),
      });
      expect(result.asked).toEqual(raised ? [raisedConstraints] : []);
      // The orchestrator drops a decision that names any other run than the chat's last one.
      expect(
        result.dispatched.map((sent) =>
          sent.type === "message.dispatch" ? sent.autoRoutePreviousRunId : null,
        ),
      ).toEqual([raised ? queuedRunId : undefined]);
    }),
  );

  const elsewhere = { ...sonnet, instanceId: spare };
  const raise = { autoRoute: { selection: elsewhere } as OrchestrationV2Run["autoRoute"] };
  it.effect.each<{
    readonly name: string;
    readonly queued?: Partial<OrchestrationV2Run>;
    readonly sender?: Partial<OrchestrationV2ConversationMessage>;
    readonly sent?: Partial<
      Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>
    >;
    readonly idle?: true;
    readonly turn?: Parameters<typeof followUp>[0]["turn"];
    readonly expected: ModelSelection;
  }>([
    { name: "the chat's own after a wake ran on another account", expected: opus },
    {
      name: "the chat's own while a wake waits on another account",
      queued: {},
      sender: wakeSender,
      expected: opus,
    },
    {
      name: "a raise that waits before it",
      queued: raise,
      sender: byPerson,
      expected: elsewhere,
    },
    {
      name: "the chat's own for a steer, which no waiting raise reaches",
      queued: raise,
      sender: byPerson,
      sent: {
        dispatchMode: {
          type: "steer_active",
          targetRunId: RunId.make("run:thread-management:active"),
        },
      },
      expected: opus,
    },
    {
      name: "a raise that waits before it, for a message the server queues",
      queued: raise,
      sender: byPerson,
      sent: { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" },
      expected: elsewhere,
    },
    {
      name: "the chat's own for a message the server adds to the running turn",
      queued: raise,
      sender: byPerson,
      sent: { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" },
      turn: { steers: true },
      expected: opus,
    },
    {
      name: "the chat's own for a child's result, which follows the chat",
      queued: raise,
      sender: byPerson,
      sent: {
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: ownerRunId, generation: 1, taskIds: [] },
      },
      expected: opus,
    },
    {
      name: "the chat's own when no turn runs, as it can start before the raise",
      queued: raise,
      sender: byPerson,
      idle: true,
      expected: opus,
    },
    {
      name: "the chat's own when the raise is held",
      queued: { ...raise, queueHeld: true },
      sender: byPerson,
      expected: opus,
    },
  ])("checks a message against $name", ({ queued, sender, sent, idle, turn, expected }) =>
    Effect.gen(function* () {
      const waiting = MessageId.make("message:waiting");
      const result = yield* followUp({
        current: opus,
        latest: elsewhere,
        ...(queued && {
          queuedRun: {
            id: queuedRunId,
            userMessageId: waiting,
            status: "queued",
            ordinal: 3,
            modelSelection: elsewhere,
            ...queued,
          },
          queuedMessage: { id: waiting, ...sender },
        }),
        runnable: [],
        command: {
          ...message("follow", plain),
          dispatchMode: { type: "queue_after_active" },
          ...sent,
        },
        ...(!idle && { activeRunId: RunId.make("run:thread-management:active") }),
        ...(turn && { turn }),
      });
      expect(result.checked).toEqual([expected]);
      expect(result.dispatched).toMatchObject([{ modelSelection: expected }]);
    }),
  );

  it.effect("keeps a strong model where it is when its account cannot go higher", () =>
    Effect.gen(function* () {
      const result = yield* followUp({
        current: opus,
        runnable: [{ ...opus, instanceId: spare }],
        command: message("harder-no-room", hard),
      });
      expect(result.asked).toEqual([raisedConstraints]);
      expect(result.dispatched).toMatchObject([{ modelSelection: opus }]);
      expect(result.dispatched[0]).not.toHaveProperty("autoRoute");
    }),
  );

  const activeRunId = RunId.make("run:thread-management:active");
  it.effect.each<{ readonly name: string; readonly command: OrchestrationV2ServerCommand }>([
    {
      name: "a steer",
      command: {
        ...message("steer", hard),
        dispatchMode: { type: "steer_active", targetRunId: activeRunId },
      },
    },
    {
      name: "an agent's message",
      command: {
        ...message("agent", hard),
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      },
    },
  ])("never raises a chat for $name", ({ command }) =>
    Effect.gen(function* () {
      const result = yield* followUp({ current: sonnet, runnable: [opus], command, activeRunId });
      expect(result.asked).toEqual([]);
      expect(result.dispatched).toMatchObject([{ modelSelection: sonnet }]);
    }),
  );

  // Clients send this for every message; the server decides whether it joins the running turn.
  it.effect.each<{
    readonly name: string;
    readonly turn?: Parameters<typeof followUp>[0]["turn"];
    readonly freshContext?: true;
    readonly raised: boolean;
  }>([
    { name: "raises it while that turn is still starting", raised: true },
    { name: "raises it on a provider that queues input", turn: {}, raised: true },
    { name: "raises it after Stop", turn: { steers: true, stopped: true }, raised: true },
    {
      name: "raises it when it asks for a fresh context",
      turn: { steers: true },
      freshContext: true,
      raised: true,
    },
    { name: "leaves a turn it joins as it is", turn: { steers: true }, raised: false },
  ])("a harder message sent during a turn: $name", ({ turn, freshContext, raised }) =>
    Effect.gen(function* () {
      const result = yield* followUp({
        current: sonnet,
        runnable: [opus],
        activeRunId,
        ...(turn && { turn }),
        command: {
          ...message("automatic", hard),
          deliveryIntent: "auto",
          ...(freshContext && { freshContext }),
        },
      });
      expect(result.asked).toEqual(raised ? [raisedConstraints] : []);
      expect(result.dispatched).toMatchObject([{ modelSelection: raised ? opus : sonnet }]);
    }),
  );

  const onSpare = { ...opus, instanceId: spare };
  it.effect.each<{
    readonly name: string;
    readonly queued?: Partial<OrchestrationV2Run>;
    readonly idle?: true;
    readonly readFor: ReadonlyArray<RunId | undefined>;
    readonly asked: ReadonlyArray<AutoRouteConstraints | undefined>;
  }>([
    {
      name: "the running turn, not the wake that waits behind it",
      readFor: [activeRunId],
      asked: [undefined],
    },
    {
      name: "the last executed turn when only a queue is left, as nothing in it has started",
      idle: true,
      readFor: [ownerRunId],
      asked: [undefined],
    },
    {
      name: "the raise that waits before it",
      queued: {
        autoRoute: {
          selection: opus,
          routingConstraints: raisedConstraints,
        } as OrchestrationV2Run["autoRoute"],
      },
      readFor: [],
      asked: [raisedConstraints],
    },
  ])("moves a message to another account by what $name asked for", (test) =>
    Effect.gen(function* () {
      const waiting = MessageId.make("message:waiting");
      const result = yield* followUp({
        current: opus,
        moved: onSpare,
        runnable: [opus, onSpare],
        queuedRun: {
          id: queuedRunId,
          userMessageId: waiting,
          status: "queued",
          ordinal: 3,
          modelSelection: opus,
          ...test.queued,
        },
        queuedMessage: { id: waiting, ...(test.queued ? byPerson : wakeSender) },
        command: { ...message("moved", plain), dispatchMode: { type: "queue_after_active" } },
        ...(!test.idle && { activeRunId }),
      });
      expect(result.constraintsReadFor).toEqual(test.readFor);
      expect(result.asked).toEqual(test.asked);
    }),
  );

  it.effect.each<{
    readonly name: string;
    readonly input: Pick<Parameters<typeof followUp>[0], "decision" | "refusesPicks" | "runnable">;
    readonly required: ReadonlyArray<ModelSelection["options"]>;
    readonly kept: boolean;
  }>([
    {
      name: "stays when Auto chooses that provider again",
      input: { decision: { requiredOptions: picked }, runnable: [onSpare] },
      required: [undefined, picked],
      kept: true,
    },
    {
      name: "stays when an agent set it",
      input: { decision: null, runnable: [onSpare] },
      required: [undefined, picked],
      kept: true,
    },
    {
      name: "goes when Auto chooses another provider",
      input: { decision: { requiredOptions: picked }, runnable: [astra] },
      required: [undefined],
      kept: false,
    },
    {
      name: "goes when no account of that provider offers it",
      input: { decision: { requiredOptions: picked }, refusesPicks: true, runnable: [onSpare] },
      required: [undefined, picked],
      kept: false,
    },
  ])("an effort picked for a chat whose account ran out $name", ({ input, required, kept }) =>
    Effect.gen(function* () {
      const result = yield* followUp({
        ...input,
        rerouted: true,
        current: { ...opus, options: picked },
        command: message("ran-out", plain),
      });
      expect(result.required).toEqual(required);
      expect(result.dispatched).toMatchObject([{ modelSelection: input.runnable[0] }]);
      expect(
        result.dispatched.map((sent) =>
          sent.type === "message.dispatch" ? sent.autoRoute?.requiredOptions : null,
        ),
      ).toEqual([kept ? picked : undefined]);
    }),
  );
  it.effect.each<{
    readonly name: string;
    readonly input: Pick<Parameters<typeof followUp>[0], "decision" | "manual" | "moved">;
    readonly kept: boolean;
  }>([
    {
      name: "keeps one picked for its route on another account of its provider",
      input: { decision: { requiredOptions: picked }, moved: onSpare },
      kept: true,
    },
    {
      name: "keeps one an agent set, on its account",
      input: { decision: null },
      kept: true,
    },
    {
      name: "keeps one an agent set, on another account of its provider",
      input: { decision: null, moved: onSpare },
      kept: true,
    },
    {
      name: "chooses again on another account when Auto chose the last one",
      input: { decision: {}, moved: onSpare },
      kept: false,
    },
    {
      name: "chooses for a chat that only now moves to Auto",
      input: { decision: null, manual: true },
      kept: false,
    },
  ])("the effort of an Auto chat: $name", ({ input, kept }) =>
    Effect.gen(function* () {
      const result = yield* followUp({
        ...input,
        current: { ...opus, options: picked },
        runnable: [opus, onSpare],
        command: {
          ...message("effort", plain),
          modelSelection: { ...opus, quotaAwareAuto: true },
        },
      });
      expect(result.required).toEqual([kept ? picked : undefined]);
    }),
  );

  it.effect.each(["same_provider", "reroute"] as const)(
    "preserves a compatible saved effort on same-provider frontier %s with the real catalog resolver",
    (mode) =>
      Effect.gen(function* () {
        const nowMs = Date.parse("2026-11-03T12:00:00Z");
        const nowIso = "2026-11-03T12:00:00.000Z";
        const resetIso = "2026-11-05T00:00:00.000Z";
        yield* TestClock.setTime(nowMs);
        yield* runMigrations();
        const claudeLimited = ProviderInstanceId.make("claude_limited");
        const claudeSpare = ProviderInstanceId.make("claude_spare");
        const claudeModel = (slug: string, efforts: ReadonlyArray<string>) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select" as const,
                options: efforts.map((id) => ({ id, label: id })),
              },
            ],
          },
        });
        const priorModel = mode === "same_provider" ? "claude-opus-5-4" : "claude-opus-5-3";
        const providers: ReadonlyArray<ServerProvider> = [
          {
            driver: claudeDriver,
            instanceId: claudeLimited,
            installed: true,
            enabled: true,
            status: "ready",
            version: null,
            checkedAt: nowIso,
            auth: { status: "authenticated", funding: "included" },
            slashCommands: [],
            skills: [],
            models: [claudeModel(priorModel, ["medium", "high", "xhigh"])],
            usageLimits: {
              checkedAt: nowIso,
              accountKey: "claude-a",
              windows: [
                {
                  id: "weekly",
                  kind: "weekly",
                  label: "Weekly",
                  scope: "account",
                  windowDurationMins: 10_080,
                  usedPercent: 100,
                  resetsAt: resetIso,
                },
              ],
            },
          },
          {
            driver: claudeDriver,
            instanceId: claudeSpare,
            installed: true,
            enabled: true,
            status: "ready",
            version: null,
            checkedAt: nowIso,
            auth: { status: "authenticated", funding: "included" },
            slashCommands: [],
            skills: [],
            models: [
              claudeModel("claude-opus-5-5", ["medium", "high"]),
              claudeModel("claude-opus-5-4", ["medium", "high", "xhigh"]),
            ],
            usageLimits: {
              checkedAt: nowIso,
              accountKey: "claude-b",
              windows: [
                {
                  id: "weekly",
                  kind: "weekly",
                  label: "Weekly",
                  scope: "account",
                  windowDurationMins: 10_080,
                  usedPercent: 10,
                  resetsAt: resetIso,
                },
              ],
            },
          },
        ];
        const sql = yield* SqlClient.SqlClient;
        const sqlLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const testSettings = ServerSettings.layerTest({
          providerInstances: {
            [claudeLimited]: { driver: "claudeAgent", enabled: true },
            [claudeSpare]: { driver: "claudeAgent", enabled: true },
          },
          providerInstanceFailoverOrder: [claudeLimited, claudeSpare],
        });
        const realAccountRouting = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              testSettings,
              Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
                getAutoRoutingConstraints: () =>
                  Effect.succeed({ capabilityTier: "frontier" as const }),
                getRunsUnderwayOn: () => Effect.succeed([]),
              }),
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                getProviders: Effect.succeed(providers),
                streamChanges: Stream.empty,
                refreshUsageIfStale: () => Effect.succeed(providers),
              } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
            ),
          ),
          Layer.orDie,
        );
        const realQuotaRouting = AutoQuotaRouting.layer.pipe(
          Layer.provide(sqlLayer),
          Layer.provide(realAccountRouting),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedNone,
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed(
                providers.map((p) => ({
                  instanceId: p.instanceId,
                  driver: p.driver,
                  enabled: true,
                })) as never,
              ),
            }),
          ),
        );
        const savedPick = [{ id: "effort", value: "medium" }];
        const current = {
          instanceId: claudeLimited,
          model: priorModel,
          options: savedPick,
        };
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const layerTest = layerDispatchChokepointTest(testSettings, {
          started: true,
          worktreePath: "/workspace",
          autoRouteOwnerRunId: ownerRunId,
          modelSelection: { ...current, quotaAwareAuto: true },
          latestRunModelSelection: current,
          runs: () => [
            {
              id: ownerRunId,
              ordinal: 1,
              status: "completed",
              modelSelection: current,
              autoRoute: {
                version: 1,
                selection: current,
                driver: claudeDriver,
                entitlement: "claude-a",
                decidedAt: nowIso,
                workClass: "interactive",
                reason: "upcoming_reset",
                alternative: null,
                observedAt: nowIso,
                resetsAt: resetIso,
                inventory: "measured",
                requiredOptions: savedPick,
                routingConstraints: { capabilityTier: "frontier" },
              },
            },
          ],
          accountRouting: realAccountRouting,
          quotaRouting: realQuotaRouting,
        })(dispatched);
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.dispatch(message(`saved-effort-${mode}`, plain));
        }).pipe(Effect.provide(layerTest));
        expect(dispatched).toMatchObject([
          {
            type: "message.dispatch",
            modelSelection: {
              instanceId: claudeSpare,
              model: "claude-opus-5-4",
              options: savedPick,
            },
            autoRoute: {
              selection: {
                instanceId: claudeSpare,
                model: "claude-opus-5-4",
                options: savedPick,
              },
              requiredOptions: savedPick,
            },
          },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "keeps review high effort when a delegated queue resume needs a fresh Auto decision",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse("2026-11-03T12:00:00Z");
        const nowIso = "2026-11-03T12:00:00.000Z";
        const resetIso = "2026-11-05T00:00:00.000Z";
        yield* TestClock.setTime(nowMs);
        yield* runMigrations();
        const codexAccount = ProviderInstanceId.make("codex_review");
        const providers: ReadonlyArray<ServerProvider> = [
          {
            driver: ProviderDriverKind.make("codex"),
            instanceId: codexAccount,
            installed: true,
            enabled: true,
            status: "ready",
            version: null,
            checkedAt: nowIso,
            auth: { status: "authenticated", funding: "included" },
            slashCommands: [],
            skills: [],
            models: [
              {
                slug: "gpt-6.3-astra",
                name: "GPT-6.3 Astra",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Reasoning effort",
                      type: "select",
                      options: ["low", "medium", "high", "xhigh"].map((id) => ({ id, label: id })),
                    },
                  ],
                },
              },
            ],
            usageLimits: {
              checkedAt: nowIso,
              accountKey: "codex-review",
              windows: [
                {
                  id: "weekly",
                  kind: "weekly",
                  label: "Weekly",
                  scope: "account",
                  windowDurationMins: 10_080,
                  usedPercent: 10,
                  resetsAt: resetIso,
                },
              ],
            },
          },
        ];
        const sql = yield* SqlClient.SqlClient;
        const sqlLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const testSettings = ServerSettings.layerTest({
          providerInstances: { [codexAccount]: { driver: "codex", enabled: true } },
        });
        const realAccountRouting = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              testSettings,
              Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
                getAutoRoutingConstraints: () =>
                  Effect.succeed({ role: "review" as const, capabilityTier: "fast" as const }),
                getRunsUnderwayOn: () => Effect.succeed([]),
              }),
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                getProviders: Effect.succeed(providers),
                streamChanges: Stream.empty,
                refreshUsageIfStale: () => Effect.succeed(providers),
              } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
            ),
          ),
          Layer.orDie,
        );
        const realQuotaRouting = AutoQuotaRouting.layer.pipe(
          Layer.provide(sqlLayer),
          Layer.provide(realAccountRouting),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedNone,
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed([
                {
                  instanceId: codexAccount,
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                },
              ] as never),
            }),
          ),
        );
        const queuedMessageId = MessageId.make("message:delegated-review-resume");
        const delegatedRunId = RunId.make("run:delegated-review-resume");
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const layerTest = layerDispatchChokepointTest(testSettings, {
          started: true,
          worktreePath: "/workspace",
          modelSelection: {
            instanceId: codexAccount,
            model: "gpt-6.3-astra",
            quotaAwareAuto: true,
          },
          runs: () => [
            {
              id: delegatedRunId,
              ordinal: 2,
              status: "queued",
              queueHeld: true,
              queueNeedsAutoRoute: true,
              delegatedTaskId: NodeId.make("task:delegated-review"),
              userMessageId: queuedMessageId,
              modelSelection: {
                instanceId: codexAccount,
                model: "gpt-6.3-astra",
                quotaAwareAuto: true,
              },
            },
          ],
          queuedMessages: [{ id: queuedMessageId, createdBy: "agent", creationSource: "mcp" }],
          accountRouting: realAccountRouting,
          quotaRouting: realQuotaRouting,
        })(dispatched);
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("command:delegated-review-resume"),
            threadId: ThreadId.make("thread:thread-management:chokepoint"),
          });
        }).pipe(Effect.provide(layerTest));
        expect(dispatched).toMatchObject([
          {
            type: "queue.resume",
            queuedAutoRoute: {
              runId: delegatedRunId,
              decision: {
                role: "review",
                selection: {
                  instanceId: codexAccount,
                  model: "gpt-6.3-astra",
                  options: [{ id: "reasoningEffort", value: "high" }],
                },
              },
            },
          },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "ignores a queued raise cancelled after the earlier turn ended when inheriting constraints",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:cancelled-raise-after-end");
        const projectId = ProjectId.make("project:cancelled-raise-after-end");
        const now = DateTime.makeUnsafe("2026-11-03T12:00:00.000Z");
        const later = DateTime.makeUnsafe("2026-11-03T12:05:00.000Z");
        const run1Id = RunId.make("run:cancelled-raise:1");
        const run2Id = RunId.make("run:cancelled-raise:2");
        const msg1Id = MessageId.make("msg:cancelled-raise:1");
        const msg2Id = MessageId.make("msg:cancelled-raise:2");
        const baseSelection = { ...opus, options: [{ id: "effort", value: "high" }] };
        const baseDecision = {
          version: 1 as const,
          selection: baseSelection,
          driver: claudeDriver,
          entitlement: "claude-plan",
          decidedAt: DateTime.formatIso(now),
          workClass: "interactive" as const,
          reason: "upcoming_reset" as const,
          alternative: null,
          observedAt: DateTime.formatIso(now),
          resetsAt: null,
          inventory: "measured" as const,
        };
        yield* store.apply({
          id: EventId.make("ev:cr:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId,
            title: "Cancelled raise",
            providerInstanceId: opus.instanceId,
            modelSelection: { ...baseSelection, quotaAwareAuto: true },
            autoRouteOwnerRunId: run1Id,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: "/workspace",
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            activeProviderThreadId: ProviderThreadId.make("pt:cancelled-raise"),
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        const run1: OrchestrationV2Run = {
          id: run1Id,
          threadId,
          ordinal: 1,
          providerInstanceId: opus.instanceId,
          modelSelection: baseSelection,
          autoRoute: baseDecision,
          userMessageId: msg1Id,
          providerThreadId: ProviderThreadId.make("pt:cancelled-raise"),
          rootNodeId: NodeId.make("node:cr:1"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        };
        const run2: OrchestrationV2Run = {
          ...run1,
          id: run2Id,
          ordinal: 2,
          userMessageId: msg2Id,
          rootNodeId: NodeId.make("node:cr:2"),
          autoRoute: { ...baseDecision, routingConstraints: { turnTier: "frontier" } },
          status: "cancelled",
          requestedAt: later,
          startedAt: null,
          completedAt: later,
        };
        yield* store.apply({
          id: EventId.make("ev:cr:run1"),
          type: "run.created",
          threadId,
          runId: run1Id,
          occurredAt: now,
          payload: run1,
        });
        yield* store.apply({
          id: EventId.make("ev:cr:run2"),
          type: "run.created",
          threadId,
          runId: run2Id,
          occurredAt: later,
          payload: run2,
        });
        const shell = yield* store.getThreadShell(threadId);
        // Confirm the SQL projection exhibits the exact precondition: cancelled run2 is latestRunId.
        expect(shell?.latestRunId).toBe(run2Id);
        expect(shell?.hasQueuedRuns).toBeUndefined();
        expect(shell?.status).toBe("cancelled");

        const seenConstraints: Array<AutoRouteConstraints | undefined> = [];
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const serviceLayer = ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: (id) => store.getThreadShell(id).pipe(Effect.orDie),
              getThreadRecords: (id, fields, filter) =>
                store.getThreadRecords(id, fields, filter).pipe(Effect.orDie),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(AccountRouting.AccountRouting)({
              getAutoRoutingConstraints: (id, runId) => store.getAutoRoutingConstraints(id, runId),
              autoContinuation,
              routeStartedAuto: () => Effect.succeed({ kind: "same_provider", selection: onSpare }),
            }),
          ),
          Layer.provide(
            Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
              withAdmission: (effect) => effect,
              select: (request) => {
                seenConstraints.push(request.routingConstraints);
                return Effect.succeed({
                  ...baseDecision,
                  selection: onSpare,
                  ...(request.routingConstraints
                    ? { routingConstraints: request.routingConstraints }
                    : {}),
                });
              },
            }),
          ),
          Layer.provide(settings),
          Layer.provideMerge(layerReceiptsTest),
        );
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:cr:handoff"),
            threadId,
            worktreePath: "/next",
            continuation: { messageId: MessageId.make("msg:cr:handoff"), text: "Continue" },
          });
          yield* threads.dispatch({
            ...message("cr-followup", plain),
            threadId,
          });
        }).pipe(Effect.provide(serviceLayer));
        expect(seenConstraints).toEqual([undefined, undefined]);
        expect(dispatched).toHaveLength(2);
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );
});

it.effect("never falls back to the excluded owner of a scheduled Auto thread (AB#12057)", () => {
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const selection = { instanceId, model: "claude-opus-5-5", quotaAwareAuto: true };
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: { [instanceId]: { driver: "claudeAgent", enabled: true } },
    }),
    {
      started: true,
      modelSelection: selection,
      latestRunModelSelection: selection,
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
        select: () =>
          Effect.fail(
            new AutoQuotaRouting.QuotaRouteUnavailable({ message: "No eligible route." }),
          ),
      }),
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        routeStartedAuto: () => Effect.succeed({ kind: "stay", selection }),
      }),
    },
  )(dispatched);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const result = yield* Effect.result(
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:scheduled-exclusion"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:scheduled-exclusion"),
        scheduledTaskId: ScheduledTaskId.make("scheduled-task:excluded-owner"),
        routingConstraints: { excludeVendorFamily: "anthropic" },
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      }),
    );
    expect(dispatched).toEqual([]);
    expect(result).toMatchObject({ failure: { _tag: "OrchestratorAutoRouteUnavailableError" } });
  }).pipe(Effect.provide(layerTest));
});

it.effect(
  "a started Auto thread omits its previous provider's options when re-routing across providers",
  () => {
    const claudeMain = ProviderInstanceId.make("claude_main");
    const agMain = ProviderInstanceId.make("antigravity_main");
    const claudeOptions = [{ id: "effort", value: "xhigh" }] as const;
    const ranOn = {
      instanceId: claudeMain,
      model: "claude-opus-5-5",
      options: [...claudeOptions],
      quotaAwareAuto: true,
    };
    const reroutedSelection = {
      instanceId: agMain,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    };
    const seenRequiredOptions: Array<ModelSelection["options"]> = [];
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [claudeMain]: { driver: "claudeAgent", enabled: true },
          [agMain]: { driver: "antigravity", enabled: true },
        },
      }),
      {
        started: true,
        modelSelection: ranOn,
        latestRunModelSelection: {
          instanceId: claudeMain,
          model: "claude-opus-5-5",
          options: [...claudeOptions],
        },
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: (request) => {
            seenRequiredOptions.push(request.requiredOptions);
            return Effect.succeed({
              version: 1,
              selection: reroutedSelection,
              driver: ProviderDriverKind.make("antigravity"),
              entitlement: "ag-plan",
              decidedAt: "2026-12-09T08:40:00Z",
              workClass: "interactive",
              reason: "provider_rotation",
              alternative: null,
              observedAt: "2026-12-09T08:39:00Z",
              resetsAt: null,
              inventory: "measured",
            });
          },
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          routeStartedAuto: () => Effect.succeed({ kind: "reroute" }),
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:started-auto-reroute-no-options"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:started-auto-reroute-no-options"),
        modelSelection: ranOn,
        text: "Continue without carrying Claude options",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      expect(seenRequiredOptions).toEqual([undefined]);
      expect(dispatched).toMatchObject([
        {
          type: "message.dispatch",
          modelSelection: reroutedSelection,
          autoRoute: { selection: reroutedSelection },
        },
      ]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "an Auto command refused earlier replays its refusal without routing or the Auto permit",
  () => {
    const claudeMain = ProviderInstanceId.make("claude_main");
    const agMain = ProviderInstanceId.make("antigravity_main");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const ranOn = { instanceId: claudeMain, model: "claude-opus-5-5", quotaAwareAuto: true };
    const reroutedSelection = { instanceId: agMain, model: "gemini-4-neon" };
    let admissions = 0;
    let selects = 0;
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [claudeMain]: { driver: "claudeAgent", enabled: true },
          [agMain]: { driver: "antigravity", enabled: true },
        },
      }),
      {
        started: true,
        modelSelection: ranOn,
        latestRunModelSelection: { instanceId: claudeMain, model: "claude-opus-5-5" },
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) =>
            Effect.sync(() => {
              admissions += 1;
            }).pipe(Effect.andThen(effect)),
          select: () =>
            Effect.sync(() => {
              selects += 1;
              return {
                version: 1,
                selection: reroutedSelection,
                driver: ProviderDriverKind.make("antigravity"),
                entitlement: "ag-plan",
                decidedAt: "2026-12-09T08:40:00Z",
                workClass: "interactive",
                reason: "provider_rotation",
                alternative: null,
                observedAt: "2026-12-09T08:39:00Z",
                resetsAt: null,
                inventory: "measured",
              } as const;
            }),
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          routeStartedAuto: () => Effect.succeed({ kind: "reroute" }),
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);
    const send = (name: string) => ({
      type: "message.dispatch" as const,
      commandId: CommandId.make(`command:thread-management:${name}`),
      threadId,
      messageId: MessageId.make(`message:thread-management:${name}`),
      modelSelection: ranOn,
      text: "Continue on another account",
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
      createdBy: "agent" as const,
      creationSource: "server" as const,
    });

    return Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId: CommandId.make("command:thread-management:refused-failover"),
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 0,
        status: "rejected",
        error: "Automatic resume limit reached.",
      });
      const threads = yield* ThreadManagementService.ThreadManagementService;

      // A recovery sweep retries the command its first attempt was refused for.
      yield* threads.dispatch(send("refused-failover"));
      expect({ admissions, selects }).toEqual({ admissions: 0, selects: 0 });
      expect(dispatched).toMatchObject([{ modelSelection: ranOn }]);

      // A new command still routes under the permit.
      yield* threads.dispatch(send("new-send"));
      expect({ admissions, selects }).toEqual({ admissions: 1, selects: 1 });
      expect(dispatched.at(-1)).toMatchObject({ modelSelection: reroutedSelection });
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "routes quota-aware Auto thread.create with initialMessage under admission and refuses before commit when unavailable",
  () => {
    const claudeMain = ProviderInstanceId.make("claude_main");
    const agMain = ProviderInstanceId.make("antigravity_main");
    const placeholder = {
      instanceId: claudeMain,
      model: "claude-opus-5-5",
      quotaAwareAuto: true,
    };
    const chosenSelection = {
      instanceId: agMain,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    };
    let available = true;
    let admissions = 0;
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [claudeMain]: { driver: "claudeAgent", enabled: true },
          [agMain]: { driver: "antigravity", enabled: true },
        },
      }),
      {
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) =>
            Effect.sync(() => {
              admissions += 1;
            }).pipe(Effect.andThen(effect)),
          select: () =>
            available
              ? Effect.succeed({
                  version: 1,
                  selection: chosenSelection,
                  driver: ProviderDriverKind.make("antigravity"),
                  entitlement: "ag-plan",
                  decidedAt: "2026-12-09T08:40:00Z",
                  workClass: "scheduled",
                  reason: "provider_rotation",
                  alternative: null,
                  observedAt: "2026-12-09T08:39:00Z",
                  resetsAt: null,
                  inventory: "measured",
                })
              : Effect.fail(
                  new AutoQuotaRouting.QuotaRouteUnavailable({
                    message: "Auto has no eligible route now.",
                  }),
                ),
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:thread-management:auto-create-ok"),
        threadId: ThreadId.make("thread:thread-management:auto-create-ok"),
        projectId: ProjectId.make("project:thread-management:chokepoint"),
        title: "Scheduled Auto launch",
        modelSelection: placeholder,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "server",
        initialMessage: {
          messageId: MessageId.make("message:thread-management:auto-create-ok"),
          text: "Run scheduled check",
          attachments: [],
          scheduledTaskId: ScheduledTaskId.make("task:auto-create"),
          launchAlreadyRouted: true,
        },
      });

      expect(admissions).toBe(1);
      expect(dispatched).toMatchObject([
        {
          type: "thread.create",
          modelSelection: { ...chosenSelection, quotaAwareAuto: true },
          initialMessage: {
            autoRoute: { selection: chosenSelection },
          },
        },
      ]);

      available = false;
      const refused = yield* Effect.flip(
        threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:thread-management:auto-create-unavailable"),
          threadId: ThreadId.make("thread:thread-management:auto-create-unavailable"),
          projectId: ProjectId.make("project:thread-management:chokepoint"),
          title: "Unavailable Auto launch",
          modelSelection: placeholder,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          initialMessage: {
            messageId: MessageId.make("message:thread-management:auto-create-unavailable"),
            text: "Start chat",
            attachments: [],
          },
        }),
      );

      expect(admissions).toBe(2);
      expect(refused._tag).toBe("OrchestratorAutoRouteUnavailableError");
      expect(dispatched).toHaveLength(1);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("waitForThread follows a restart continuation instead of the cut run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-restart");
    const threadId = ThreadId.make("thread:thread-management:wait-restart");
    const runId = RunId.make("run:thread-management:wait-restart");
    const continuationId = RunId.make("run:thread-management:wait-restart:2");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let runs: Array<{
      id: RunId;
      status: OrchestrationV2Run["status"];
      restartContinuationOfRunId?: RunId;
    }> = [{ id: runId, status: "cancelled" }];
    let pending = true;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
          awaitRestartContinuation: () => Effect.never,
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    const continuation = { id: continuationId, restartContinuationOfRunId: runId };
    runs = [...runs, { ...continuation, status: "running" }];
    pending = false;
    yield* Queue.offer(
      events,
      stored(1, { type: "run.updated", payload: { ...continuation, status: "running" } }),
    );
    runs = [runs[0]!, { ...continuation, status: "completed" }];
    yield* Queue.offer(
      events,
      stored(2, { type: "run.updated", payload: { ...continuation, status: "completed" } }),
    );
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: continuationId, status: "completed" },
    });
  }),
);

it.effect("waitForThread can wait past an ended run for the thread's delegated work", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-delegated");
    const threadId = ThreadId.make("thread:thread-management:wait-delegated");
    const runId = RunId.make("run:thread-management:wait-delegated");
    const wakeRunId = RunId.make("run:thread-management:wait-delegated:wake");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
      ({
        id,
        ordinal,
        status,
        startedAt: at(end - 1),
        completedAt: status === "running" ? null : at(end),
      }) as unknown as OrchestrationV2Run;
    // The run ended, but a task it delegated still runs and will wake the thread.
    let runs = [run(runId, 1, "completed", 1)];
    let subagents = [{ status: "running" }];
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "subagent.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                  messages: [],
                  subagents,
                  providerThreads: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    // Without the option, the ended run is the answer, as before.
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).toMatchObject({ timedOut: false, run: { id: runId } });
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).not.toHaveProperty("resultRun");

    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60 * 60 * 1_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // A wait that returns early fails below instead of hanging here.
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    // The task finishes; its delivery wakes the thread, whose next run answers.
    subagents = [{ status: "completed" }];
    runs = [...runs, run(wakeRunId, 2, "completed", 3)];
    yield* Queue.offer(events, stored(1, { type: "subagent.updated", payload: {} }));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "completed" },
      resultRun: { id: wakeRunId, status: "completed" },
    });
  }),
);

it.effect(
  "a turn that ended without its result is waited past, and a later turn answers for it",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:owed");
      const threadId = ThreadId.make("thread:thread-management:owed");
      const runId = RunId.make("run:thread-management:owed");
      const wakeRunId = RunId.make("run:thread-management:owed:wake");
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const outputSchema = { type: "object", required: ["head"] };
      const run = (id: RunId, ordinal: number, fields: object) =>
        ({ id, ordinal, ...fields }) as unknown as OrchestrationV2Run;
      // The agent ended its turn to wait for something, without the result it was asked for.
      let runs = [run(runId, 1, { status: "completed", outputSchema, activeAttemptId: "owing" })];
      const submitted: Array<unknown> = [];
      const stored = (sequence: number, event: object) =>
        ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.output-submitted"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                submitted.push(command);
                return { sequence: 1 } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const wait = { projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 };
      // Without the option the ended turn is the answer, as before.
      expect(yield* service.waitForThread(wait)).toMatchObject({ timedOut: false });
      // A turn asked for nothing owes nothing, so the option does not hold it.
      const plainRunId = RunId.make("run:thread-management:owed:plain");
      runs = [run(plainRunId, 0, { status: "completed" }), ...runs];
      expect(
        yield* Effect.raceFirst(
          service.waitForThread({ ...wait, runId: plainRunId, untilOutput: true }),
          Effect.as(Deferred.await(subscribed), "waited for a result"),
        ),
      ).toMatchObject({ timedOut: false, run: { id: plainRunId } });
      runs = runs.slice(1);

      const fiber = yield* service
        .waitForThread({ ...wait, untilOutput: true })
        .pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
      // Something wakes the thread. The turn it starts was asked for nothing, and submits anyway.
      // A request queued behind it asks for a result of its own, and is not the one owed.
      const queuedRunId = RunId.make("run:thread-management:owed:queued");
      runs = [
        ...runs,
        run(wakeRunId, 2, { status: "running" }),
        run(queuedRunId, 3, { status: "queued", outputSchema }),
      ];
      const accepted = yield* service.submitRunOutput({
        threadId,
        commandId: CommandId.make("command:thread-management:owed"),
        json: '{"head":"abc"}',
      });
      expect(accepted.runId).toBe(runId);
      expect(submitted).toMatchObject([
        { type: "run.output.submit", runId, attemptId: "owing", value: { head: "abc" } },
      ]);
      const output = { value: { head: "abc" }, submittedAt: "2026-01-01T00:00:00.000Z" };
      runs = [run(runId, 1, { status: "completed", outputSchema, output }), runs[1]!, runs[2]!];
      yield* Queue.offer(events, stored(1, { type: "run.output-submitted", payload: {} }));
      expect(yield* Fiber.join(fiber)).toMatchObject({
        timedOut: false,
        run: { id: runId, output },
      });

      // The result is given once: a later plain turn has nothing to submit to.
      const again = yield* service
        .submitRunOutput({
          threadId,
          commandId: CommandId.make("command:thread-management:owed:again"),
          json: '{"head":"def"}',
        })
        .pipe(Effect.flip);
      expect(again.message).toContain("not asked for a result");
    }),
);

it.effect("refuses a shared review verdict after its target HEAD moves", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-review");
    const parentId = ThreadId.make("thread:review-coordinator");
    const taskId = NodeId.make("node:shared-review");
    const runId = RunId.make("run:shared-review");
    const head = "a".repeat(40);
    const subject = { head, path: "/checkout/candidate" };
    let checkoutHead = head;
    let failedWrite = false;
    const submitted: Array<unknown> = [];
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        ThreadManagementService.layerWithLegacyImporter.pipe(
          Layer.provide(
            Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
              ensureTranscript: () =>
                Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
            }),
          ),
          Layer.provide(
            Layer.mock(WorkspaceGuard.WorkspaceGuard)({
              reviewCheckoutProblem: (target) =>
                Effect.sync(() => (target.head === checkoutHead ? null : "target_head_moved")),
            }),
          ),
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: (id) =>
                Effect.succeed(
                  (id === parentId
                    ? { subagents: [{ id: taskId, childThreadId: threadId, review: { subject } }] }
                    : {
                        thread: {
                          lineage: { relationshipToParent: "subagent", parentThreadId: parentId },
                          forkedFrom: { type: "node", nodeId: taskId },
                        },
                        runs: [
                          {
                            id: runId,
                            ordinal: 1,
                            status: "running",
                            outputSchema: { type: "object" },
                          },
                        ],
                      }) as never,
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  submitted.push(command);
                  if (failedWrite) {
                    return yield* new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: "Run restarted while its result was checked.",
                    });
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        ),
      ),
    );
    checkoutHead = "b".repeat(40);
    const submit = () =>
      service
        .submitRunOutput({
          threadId,
          commandId: CommandId.make("command:shared-review-moved"),
          json: JSON.stringify({ verdict: "approved", head }),
        })
        .pipe(Effect.flip);
    const refusal = yield* submit();
    expect(refusal.message).toContain(`The review target HEAD moved from ${head}.`);
    expect(refusal.message).toContain("No verdict can be recorded");
    expect(refusal.message).toContain("Do not retry");
    expect(refusal.message).toContain("Report the reason in your final message");
    expect(submitted).toMatchObject([
      { type: "run.review.refuse", runId, head, reason: "target_head_moved" },
    ]);
    failedWrite = true;
    expect((yield* submit()).message).toBe(refusal.message);
  }),
);

it.effect("waitForThread settles delegated work on a thread rolled back past its only run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-rolled-back");
    const threadId = ThreadId.make("thread:thread-management:wait-rolled-back");
    const runId = RunId.make("run:thread-management:wait-rolled-back");
    const rolledBack = {
      id: runId,
      ordinal: 1,
      status: "rolled_back",
      startedAt: DateTime.makeUnsafe(0),
      completedAt: DateTime.makeUnsafe(1_000),
    } as unknown as OrchestrationV2Run;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [rolledBack],
              messages: [],
              subagents: [],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // Nothing will ever run there again, so a wait still open runs out here.
    yield* TestClock.adjust(Duration.millis(60_000));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "rolled_back" },
      resultRun: { id: runId, status: "rolled_back" },
    });
  }),
);

it.effect("waitForThread waits for output only from a run that was asked for one", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-output");
    const threadId = ThreadId.make("thread:thread-management:wait-output");
    const askedRunId = RunId.make("run:thread-management:wait-output:asked");
    const plainRunId = RunId.make("run:thread-management:wait-output:plain");
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [
                { id: askedRunId, status: "completed", outputSchema: { type: "object" } },
                { id: plainRunId, status: "completed" },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = (runId: RunId) =>
      service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60_000, untilOutput: true })
        .pipe(Effect.forkChild);
    const asked = yield* wait(askedRunId);
    const plain = yield* wait(plainRunId);
    yield* TestClock.adjust(Duration.millis(60_000));

    // A later turn may still submit the result the first run owes.
    expect(yield* Fiber.join(asked)).toMatchObject({ timedOut: true, run: { id: askedRunId } });
    // Nothing can submit one for a run that never asked, so its end is the answer.
    expect(yield* Fiber.join(plain)).toMatchObject({
      timedOut: false,
      run: { id: plainRunId, status: "completed" },
    });
  }),
);

it.effect.each([true, false])(
  "waitForThread hears a declined continuation immediately (already pending: %s)",
  (alreadyPending) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-declined");
      const threadId = ThreadId.make("thread:thread-management:wait-declined");
      const runId = RunId.make("run:thread-management:wait-declined");
      const subscribed = yield* Deferred.make<void>();
      const declined = yield* Deferred.make<void>();
      const awaiting = yield* Deferred.make<void>();
      const updates = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      let pending = alreadyPending;
      let status: OrchestrationV2Run["status"] = alreadyPending ? "cancelled" : "running";
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(pending),
            awaitRestartContinuation: () =>
              Deferred.succeed(awaiting, undefined).pipe(Effect.andThen(Deferred.await(declined))),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(updates)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, status }],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const fiber = yield* service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
        .pipe(Effect.forkChild);
      yield* Deferred.await(subscribed);
      if (!alreadyPending) {
        status = "cancelled";
        pending = true;
        yield* Queue.offer(updates, {
          sequence: 1,
          event: { threadId, type: "run.updated", payload: { id: runId, status } },
        } as OrchestrationV2StoredEvent);
      }
      const listening = yield* TestClock.withLive(
        Deferred.await(awaiting).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(listening._tag).toBe("Some");
      pending = false;
      yield* Deferred.succeed(declined, undefined);

      const result = yield* Fiber.join(fiber);

      expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "cancelled" } });
    }),
);

it("an unmatched background wait says Workflow IDs already keep the thread working", () => {
  const error = new ThreadManagementService.ThreadManagementBackgroundWaitError({
    threadId: ThreadId.make("thread:thread-management:background-wait"),
    reason: "unmatched",
  });
  expect(error.message).toContain("Workflow");
});
it.effect.each([
  { status: "completed" as const, followUp: "none", settles: true },
  { status: "failed" as const, followUp: "none", settles: false },
  { status: "interrupted" as const, followUp: "none", settles: false },
  { status: "completed" as const, followUp: "notification", settles: true },
  { status: "completed" as const, followUp: "replayed-notification", settles: true },
  { status: "completed" as const, followUp: "delegated", settles: true },
  { status: "completed" as const, followUp: "failed-notification", settles: false },
  { status: "completed" as const, followUp: "held-notification", settles: true },
  { status: "completed" as const, followUp: "user", settles: false },
  { status: "completed" as const, followUp: "steered-notification", settles: false },
  // Send now cancels the queued run; its message joins the run that asked to settle.
  { status: "completed" as const, followUp: "promoted-to-steer", settles: true },
  // A delegated-completion wake cancelled unstarted because the turn already took the result.
  { status: "completed" as const, followUp: "cancelled-delegated", settles: true },
  { status: "completed" as const, followUp: "stopped-delegated", settles: false },
  // A queued message someone withdrew before it started did nothing.
  { status: "completed" as const, followUp: "withdrawn", settles: true },
])("settleAfterRun handles $status with $followUp follow-up", ({ status, followUp, settles }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-run");
    const threadId = ThreadId.make("thread:thread-management:settle-after-run");
    const runId = RunId.make("run:thread-management:settle-after-run");
    const followUpId = RunId.make(`${runId}:follow-up`);
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const replayRejected = yield* Deferred.make<void>();
    let sequence = 0;
    let sequenceReads = 0;
    let rejectedCommandId: CommandId | undefined;
    const completedAt = DateTime.makeUnsafe("2026-09-13T07:00:01.000Z");
    const followUpCompletedAt = DateTime.makeUnsafe("2026-09-13T07:00:05.000Z");
    const runs = [
      {
        id: runId,
        ordinal: 1,
        status,
        userMessageId: MessageId.make("original"),
        startedAt: null,
        completedAt,
      },
    ];
    const nextRun = {
      id: followUpId,
      ordinal: 2,
      status: "running" as OrchestrationV2Run["status"],
      userMessageId: MessageId.make("follow-up"),
      completedAt: null as DateTime.Utc | null,
      startedAt: followUp === "stopped-delegated" ? "2026-01-01T00:00:00.000Z" : null,
    };
    const dispatched: Array<{ readonly type: string; readonly settledAt?: DateTime.Utc }> = [];
    // The notification starts after the completed run was observed, before settlement commits.
    let raced = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () =>
            Effect.sync(() => {
              if (followUp === "replayed-notification" && sequenceReads++ === 2) sequence = 1;
              return sequence;
            }),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: {
                    id: threadId,
                    projectId,
                    deletedAt: null,
                    organizeAfterRun: { runId, action: "settle" },
                  },
                  runs: raced ? [...runs, nextRun] : runs,
                  turnItems: [],
                  subagents: [],
                  messages: [
                    { id: MessageId.make("original"), runId, role: "user" as const },
                    {
                      id: nextRun.userMessageId,
                      runId: followUp === "promoted-to-steer" ? runId : followUpId,
                      role: "user" as const,
                      ...(followUp.endsWith("notification") ? { notification: {} } : {}),
                      ...(followUp.endsWith("delegated") ? { delegatedCompletion: {} } : {}),
                    },
                    { id: MessageId.make("reply"), runId: followUpId, role: "assistant" as const },
                    ...(followUp === "steered-notification"
                      ? [
                          {
                            id: MessageId.make("user-steer"),
                            runId: followUpId,
                            role: "user" as const,
                          },
                        ]
                      : []),
                  ].filter(
                    (message) =>
                      (filter?.messageIds === undefined ||
                        filter.messageIds.includes(message.id)) &&
                      (filter?.messageRunIds === undefined ||
                        filter.messageRunIds.includes(message.runId)) &&
                      (filter?.messageRoles === undefined ||
                        filter.messageRoles.includes(message.role)),
                  ),
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (followUp !== "none" && !raced) {
                raced = true;
                rejectedCommandId = command.commandId;
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Thread is still running",
                });
              }
              if (followUp === "replayed-notification" && command.commandId === rejectedCommandId) {
                yield* Deferred.succeed(replayRejected, undefined);
                return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  detail: "Thread is still running",
                });
              }
              dispatched.push(
                command.type === "thread.settle" && command.settledAt !== undefined
                  ? { type: command.type, settledAt: command.settledAt }
                  : { type: command.type },
              );
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .organizeAfterRun({ projectId, threadId, runId, action: "settle" })
      .pipe(Effect.forkChild);
    if (followUp !== "none") {
      yield* Deferred.await(subscribed);
      expect(dispatched).toEqual([]);
      nextRun.status =
        followUp === "failed-notification"
          ? "failed"
          : followUp === "held-notification"
            ? "queued"
            : followUp === "promoted-to-steer" ||
                followUp === "withdrawn" ||
                followUp.endsWith("ed-delegated")
              ? "cancelled"
              : "completed";
      nextRun.completedAt = nextRun.status === "queued" ? null : followUpCompletedAt;
      yield* Queue.offer(events, {
        sequence: 1,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    if (followUp === "replayed-notification") {
      yield* Deferred.await(replayRejected);
      expect(dispatched).toEqual([]);
      sequence = 2;
      yield* Queue.offer(events, {
        sequence,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    yield* Fiber.join(fiber);
    // The settle stamps the last run's own completion, so clients still announce it.
    expect(
      dispatched.filter((command) => command.type !== "thread.organize-after-run.set"),
    ).toEqual(
      settles
        ? [
            {
              type: "thread.settle",
              settledAt: followUp === "none" ? completedAt : (nextRun.completedAt ?? undefined),
            },
          ]
        : [],
    );
  }),
);

// The agent reads a message steered in after it asked to settle and ends on a question.
it.effect.each(["steer", "promoted_queued_to_steer"] as const)(
  "settleAfterRun keeps the thread open after a %s read once the settle was requested",
  (inputIntent) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:settle-after-steer");
      const threadId = ThreadId.make("thread:thread-management:settle-after-steer");
      const runId = RunId.make("run:thread-management:settle-after-steer");
      yield* TestClock.adjust(Duration.millis(60_000));
      const dispatched: Array<string> = [];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.empty,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [
                  {
                    id: runId,
                    ordinal: 1,
                    status: "completed",
                    userMessageId: "original",
                    startedAt: null,
                  },
                ],
                messages: [
                  { id: "original", runId, role: "user" },
                  { id: "steered", runId, role: "user" },
                ],
                turnItems: [
                  {
                    runId,
                    type: "user_message",
                    inputIntent,
                    status: "completed",
                    createdAt: "1970-01-01T00:01:30.000Z",
                    completedAt: "1970-01-01T00:01:30.000Z",
                  },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      yield* service.organizeAfterRun({ projectId, threadId, runId, action: "settle" });
      // The waiter gives up and clears the stored request.
      expect(dispatched).toEqual(["thread.organize-after-run.set"]);
    }),
);

// regression: a settle request saved by an older release without its time counted from the restart.
// It must count from its run's start: later watches and steers keep the thread open, earlier ones do not.
it.effect.each([
  {
    name: "a watch started before the run",
    watchStartedAt: "2026-09-13T05:59:00.000Z",
    steerCompletedAt: null,
    settles: true,
  },
  {
    name: "a watch started during the run",
    watchStartedAt: "2026-09-13T06:30:00.000Z",
    steerCompletedAt: null,
    settles: false,
  },
  {
    name: "a steer read before the run",
    watchStartedAt: null,
    steerCompletedAt: "2026-09-13T05:59:00.000Z",
    settles: true,
  },
  {
    name: "a steer read during the run",
    watchStartedAt: null,
    steerCompletedAt: "2026-09-13T06:30:00.000Z",
    settles: false,
  },
])(
  "settles a resumed request without its time only when no later activity follows ($name)",
  ({ watchStartedAt, steerCompletedAt, settles }) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:resumed-watch");
      const threadId = ThreadId.make("thread:thread-management:resumed-watch");
      const runId = RunId.make("run:thread-management:resumed-watch");
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      // The server restarts the next day, long after the run started its watch and ended.
      yield* TestClock.setTime(Date.parse("2026-09-14T00:00:00.000Z"));
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            listThreadsOrganizingAfterRun: () => Effect.succeed([]),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId,
                  deletedAt: null,
                  organizeAfterRun: { runId, action: "settle" },
                  pullRequests:
                    watchStartedAt === null ? [] : [{ watch: { startedAt: watchStartedAt } }],
                },
                runs: [
                  {
                    id: runId,
                    ordinal: 1,
                    status: "completed",
                    startedAt: DateTime.makeUnsafe("2026-09-13T06:00:00.000Z"),
                    completedAt: DateTime.makeUnsafe("2026-09-13T07:00:00.000Z"),
                  },
                ],
                subagents: [],
                turnItems:
                  steerCompletedAt === null
                    ? []
                    : [
                        {
                          runId,
                          type: "user_message",
                          inputIntent: "steer",
                          status: "completed",
                          createdAt: steerCompletedAt,
                          completedAt: steerCompletedAt,
                        },
                      ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );

      yield* service.organizeAfterRun({ projectId, threadId, runId, action: "settle" });

      expect(dispatched.map((command) => command.type).includes("thread.settle")).toBe(settles);
    }),
);

it.effect.each([
  { action: "settle" as const, status: "completed" as const, stored: true, applies: true },
  { action: "settle" as const, status: "failed" as const, stored: true, applies: false },
  { action: "settle" as const, status: "interrupted" as const, stored: true, applies: false },
  { action: "archive" as const, status: "completed" as const, stored: true, applies: true },
  { action: "archive" as const, status: "failed" as const, stored: true, applies: false },
  // An unsettle, settle or newer request while the run worked replaced the stored request.
  { action: "settle" as const, status: "completed" as const, stored: false, applies: false },
])(
  "organizeAfterRun applies $action only when the run $status (stored: $stored)",
  ({ action, status, stored, applies }) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:settle-after-run");
      const threadId = ThreadId.make("thread:thread-management:settle-after-run");
      const runId = RunId.make("run:thread-management:settle-after-run");
      const completedAt = DateTime.makeUnsafe("2026-09-13T07:00:01.000Z");
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            listThreadsOrganizingAfterRun: () => Effect.succeed([]),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId,
                  deletedAt: null,
                  organizeAfterRun: stored ? { runId, action } : null,
                },
                runs: [{ id: runId, ordinal: 1, status, startedAt: null, completedAt }],
                turnItems: [],
                subagents: [],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );

      yield* service.organizeAfterRun({ projectId, threadId, runId, action });

      // A settle is stamped at the completion, so clients still notify it like an auto-settle.
      // An archive keeps a message someone queued meanwhile, which settle refuses on its own.
      expect(
        dispatched.filter((command) => command.type !== "thread.organize-after-run.set"),
      ).toEqual(
        !applies
          ? []
          : action === "settle"
            ? [expect.objectContaining({ type: "thread.settle", settledAt: completedAt })]
            : [expect.objectContaining({ type: "thread.archive", onlyIfNoQueuedMessage: true })],
      );
    }),
);

it.effect.each([
  // The result lands a moment before the run that hands it to the agent is requested.
  {
    name: "waits for a finished task's result to start its run",
    resultFirst: 0,
    outcome: "settles after the wake, without settling first" as const,
  },
  // A delivery that never arrives stops holding the settle once its grace runs out.
  {
    name: "settles past a result whose delivery never arrived",
    resultFirst: -11 * 60_000,
    outcome: "settles now" as const,
  },
])("organizeAfterRun $name as the turn ends", ({ outcome, resultFirst }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-task-result");
    const threadId = ThreadId.make("thread:thread-management:settle-after-task-result");
    const runId = RunId.make("run:thread-management:settle-after-task-result");
    const wakeRunId = RunId.make("run:thread-management:settle-after-task-result:next");
    const wakeMessageId = MessageId.make("message:thread-management:settle-after-task-result");
    const completedAt = DateTime.makeUnsafe("2026-09-13T07:00:01.000Z");
    const wakeCompletedAt = DateTime.makeUnsafe("2026-09-13T07:00:05.000Z");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let wakeStatus: "running" | "completed" = "running";
    let wakeRequested = false;
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const subscribed = yield* Deferred.make<void>();
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          listThreadsOrganizingAfterRun: () => Effect.succeed([]),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
          getThreadRecords: (_threadId, fields) =>
            Effect.sync(() => {
              const undelivered = !wakeRequested;
              const records = {
                thread: {
                  id: threadId,
                  projectId,
                  deletedAt: null,
                  organizeAfterRun: { runId, action: "settle" },
                },
                runs: [
                  { id: runId, ordinal: 1, status: "completed", startedAt: null, completedAt },
                  ...(wakeRequested
                    ? [
                        {
                          id: wakeRunId,
                          ordinal: 2,
                          status: wakeStatus,
                          userMessageId: wakeMessageId,
                          startedAt: completedAt,
                          completedAt: wakeStatus === "completed" ? wakeCompletedAt : null,
                        },
                      ]
                    : []),
                ],
                turnItems: [],
                messages: [{ id: wakeMessageId, role: "user", delegatedCompletion: {} }],
                subagents: undelivered
                  ? [
                      {
                        status: "completed",
                        completionDelivery: { state: "claimed", observedByRunId: null },
                        updatedAt: DateTime.makeUnsafe(resultFirst),
                      },
                    ]
                  : [],
              } as unknown as OrchestrationV2ThreadProjection;
              // Its wake run is requested once the settle has seen the result waiting.
              if (undelivered && (fields as ReadonlyArray<string>).includes("subagents")) {
                wakeRequested = true;
              }
              return records;
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );

    const organizing = yield* service
      .organizeAfterRun({ projectId, threadId, runId, action: "settle" })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    if (outcome === "settles after the wake, without settling first") {
      yield* Deferred.await(subscribed);
      expect(dispatched).toEqual([]);
      wakeStatus = "completed";
      yield* Queue.offer(events, {
        sequence: 1,
        event: {
          type: "run.updated",
          threadId,
          payload: {
            id: wakeRunId,
            ordinal: 2,
            status: "completed",
            userMessageId: wakeMessageId,
            startedAt: completedAt,
            completedAt: wakeCompletedAt,
          },
        },
      } as unknown as OrchestrationV2StoredEvent);
    }
    yield* Fiber.join(organizing);

    const clears = { type: "thread.organize-after-run.set", organizeAfterRun: null };
    expect(dispatched).toMatchObject(
      outcome === "settles now"
        ? [{ type: "thread.settle", settledAt: completedAt }, clears]
        : [{ type: "thread.settle", settledAt: wakeCompletedAt }, clears],
    );
  }),
);

it.effect.each([
  {
    name: "kills the thread's own agent and ends its turn",
    others: [] as ReadonlyArray<string>,
    killed: true,
    expected: { outcome: "killed", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
  {
    name: "keeps a process another working thread shares and only ends this turn",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "still settles a finished run's background work in a shared process",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    settledRun: true,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "detaches when a sibling starts a turn just before the session is released",
    others: [] as ReadonlyArray<string>,
    killed: false,
    siblingBusy: true,
    expected: { outcome: "shared", sharedWithThreadIds: [] },
    teardown: ["release", "detach"],
  },
  {
    name: "reports a teardown that has not finished in time as still releasing",
    others: [] as ReadonlyArray<string>,
    killed: false,
    releaseHangs: true,
    expected: { outcome: "releasing", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
])("Force stop $name", ({ others, killed, expected, teardown, ...row }) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop");
    const providerSessionId = ProviderSessionId.make("provider-session:force-stop");
    const providerThreadId = ProviderThreadId.make("provider-thread:force-stop");
    const runId = RunId.make("run:thread-management:force-stop");
    const dispatched: Array<OrchestrationV2Command | { readonly type: string }> = [];
    const teardowns: Array<string> = [];
    const tornDown = yield* Deferred.make<void>();
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          isLive: () => Effect.succeed(true),
          otherWorkingThreads: () => Effect.succeed(others.map((id) => ThreadId.make(id))),
          releaseUnlessBusy: () =>
            Effect.sync(() => teardowns.push("release")).pipe(
              Effect.andThen(
                "releaseHangs" in row ? Effect.never : Effect.succeed(!("siblingBusy" in row)),
              ),
            ),
          detach: () =>
            Effect.sync(() => teardowns.push("detach")).pipe(
              Effect.andThen(Deferred.succeed(tornDown, undefined)),
              Effect.asVoid,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                {
                  id: runId,
                  ordinal: 1,
                  status: "settledRun" in row ? "completed" : "running",
                  activeAttemptId: "attempt",
                },
                // A queued follow-up neither supersedes the request nor becomes the target.
                { id: RunId.make("run:queued-follow-up"), ordinal: 2, status: "queued" },
              ],
              providerThreads: [{ id: providerThreadId, appThreadId: threadId, providerSessionId }],
              providerTurns: [
                {
                  id: "provider-turn:force-stop",
                  providerThreadId,
                  runAttemptId: "attempt",
                  status: "settledRun" in row ? "completed" : "running",
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.succeed(killed),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      const stopping = yield* service.forceStopThread({ threadId, runId }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(stopping)).toEqual(expected);
      expect(dispatched).toMatchObject([
        {
          type: "thread.background-work.settle",
          providerThreadId,
          reason: "Force stopped by user",
        },
      ]);
      if (teardown.at(-1) === "detach") yield* Deferred.await(tornDown);
      expect(teardowns).toEqual(teardown);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("Force stop refuses once a newer run has started, before killing anything", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop-superseded");
    let killed = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                { id: RunId.make("run:stopped"), ordinal: 1, status: "running" },
                { id: RunId.make("run:newer"), ordinal: 2, status: "running" },
              ],
              providerThreads: [],
              providerTurns: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.sync(() => (killed = true)),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const error = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* Effect.flip(
        service.forceStopThread({ threadId, runId: RunId.make("run:stopped") }),
      );
    }).pipe(Effect.provide(layerTest));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }),
);

it.effect(
  "admits two transcript exports at a time and frees a slot on failure or interruption",
  () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const gates = new Map(
        ["a", "b", "c", "d", "e", "f"].map((id) => [
          id,
          Deferred.makeUnsafe<void, Orchestrator.OrchestratorV2Error>(),
        ]),
      );
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getTranscriptByteFloor: () => Effect.succeed(0),
            getThreadSnapshot: (threadId) =>
              Queue.offer(started, threadId).pipe(
                Effect.andThen(Deferred.await(gates.get(threadId)!)),
                Effect.as({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  projection: {
                    thread: { id: threadId, title: threadId },
                    updatedAt: DateTime.makeUnsafe(0),
                    visibleTurnItems: [],
                  } as unknown as OrchestrationV2ThreadProjection,
                }),
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const exportThread = (id: string) =>
          threads.getThreadTranscript(ThreadId.make(id)).pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:export")),
            }),
            Effect.forkChild({ startImmediately: true }),
          );
        const a = yield* exportThread("a");
        const b = yield* exportThread("b");
        const c = yield* exportThread("c");
        const d = yield* exportThread("d");
        const e = yield* exportThread("e");
        const f = yield* exportThread("f");
        expect(yield* Queue.takeAll(started)).toEqual(["a", "b"]);

        yield* Fiber.interrupt(c);
        yield* Deferred.fail(
          gates.get("a")!,
          new Orchestrator.OrchestratorProjectionError({ threadId: ThreadId.make("a"), cause: "" }),
        );
        expect(yield* Queue.take(started)).toBe("d");
        yield* Fiber.interrupt(b);
        expect(yield* Queue.take(started)).toBe("e");
        yield* Deferred.succeed(gates.get("d")!, undefined);
        expect(yield* Queue.take(started)).toBe("f");
        yield* Deferred.succeed(gates.get("e")!, undefined);
        yield* Deferred.succeed(gates.get("f")!, undefined);

        expect((yield* Fiber.await(a))._tag).toBe("Failure");
        expect((yield* Fiber.join(d)).threadId).toBe("d");
        expect((yield* Fiber.join(e)).threadId).toBe("e");
        expect((yield* Fiber.join(f)).threadId).toBe("f");
        expect(yield* Queue.size(started)).toBe(0);
      }).pipe(Effect.provide(layerTest));
    }),
);

describe("organizing a parent with running child chats", () => {
  const projectId = ProjectId.make("project:thread-management:organize");
  const parentId = ThreadId.make("thread:organize:parent");
  const instanceId = ProviderInstanceId.make("codex_work");
  const shell = (
    id: string,
    fields: Partial<Record<keyof OrchestrationV2ThreadShell, unknown>> = {},
  ) =>
    ({
      id: ThreadId.make(id),
      projectId,
      title: id,
      status: "idle",
      activityRunStatus: null,
      activeRunId: null,
      archivedAt: null,
      deletedAt: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      forkedFrom: null,
      lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null },
      ...fields,
    }) as unknown as OrchestrationV2ThreadShell;
  const subagentOf = { rootThreadId: parentId, parentThreadId: parentId };
  const request = (fields: Record<string, unknown>) => ({ kind: "approval", ...fields });
  const parentShell = (activeRunId: string | null) =>
    shell("thread:organize:parent", {
      activeRunId,
      pendingBackgroundTasks: [
        { taskId: "task:held", kind: "subagent", childThreadId: "thread:organize:held" },
      ],
    });
  // The index names each chat's local parent; a delegated chat's parent lives elsewhere.
  const children = [
    shell("thread:organize:launched", {
      status: "running",
      launchedFrom: { threadId: parentId },
    }),
    shell("thread:organize:asks", {
      lineage: subagentOf,
      pendingRuntimeRequest: request({}),
    }),
    // Not running: a question that does not block, an auth refresh, and a failed run's request.
    shell("thread:organize:async-question", {
      lineage: subagentOf,
      pendingRuntimeRequest: request({ blocking: false }),
    }),
    shell("thread:organize:auth", {
      lineage: subagentOf,
      pendingRuntimeRequest: request({ kind: "auth_refresh" }),
    }),
    shell("thread:organize:failed", {
      lineage: subagentOf,
      status: "failed",
      pendingRuntimeRequest: request({}),
    }),
    // Running, but not shown: the parent's run waits on it.
    shell("thread:organize:held", { status: "running", lineage: subagentOf }),
  ];
  const others = [
    shell("thread:organize:delegated", {
      status: "running",
      lineage: subagentOf,
      delegatedFrom: { environmentId: "environment:elsewhere", threadId: parentId, title: "x" },
    }),
    shell("thread:organize:unrelated", { status: "running" }),
  ];

  const organizeLayer = (input: {
    readonly parent: OrchestrationV2ThreadShell;
    readonly children: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly snapshots: Array<ReadonlyArray<ThreadId> | undefined>;
  }) => {
    const shells = [input.parent, ...input.children, ...others];
    const childIds = new Set(input.children.map((child) => child.id));
    return ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          listThreadsOrganizingAfterRun: () => Effect.succeed([]),
          listActiveShellIndex: () =>
            Effect.succeed(
              shells.map((entry) => ({
                ...entry,
                mayBeLive: true,
                localParentThreadId: childIds.has(entry.id) ? parentId : null,
              })) as never,
            ),
          getShellSnapshot: (options) =>
            Effect.sync(() => {
              input.snapshots.push(options?.threadIds);
              return {
                schemaVersion: 1,
                snapshotSequence: 1,
                threads: shells.filter((entry) => options?.threadIds?.includes(entry.id) ?? true),
                archivedThreads: [],
              } as never;
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              input.dispatched.push(command);
              return { sequence: 7, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        ServerSettings.layerTest({
          providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        }),
      ),
      Layer.provideMerge(layerReceiptsTest),
    );
  };

  it.effect.each([
    {
      action: "settle",
      byOwnAgent: false,
      result: { sequence: 7 },
      dispatchedTypes: ["thread.settle"],
      message: "Settled, but 2 child chats are",
    },
    {
      action: "archive",
      byOwnAgent: false,
      result: { sequence: 7 },
      dispatchedTypes: ["thread.archive"],
      message: "Archived, but 2 child chats are",
    },
    {
      action: "settle",
      byOwnAgent: true,
      result: { settlesWhenTurnEnds: true },
      dispatchedTypes: ["thread.organize-after-run.set"],
      message: "Will settle when this turn ends, but 2 child chats are",
    },
    {
      action: "archive",
      byOwnAgent: true,
      result: { archivesWhenTurnEnds: true },
      dispatchedTypes: ["thread.organize-after-run.set"],
      message: "Will archive when this turn ends, but 2 child chats are",
    },
  ] as const)(
    "$action by own agent $byOwnAgent goes ahead and lists the children it leaves running",
    ({ action, byOwnAgent, result: expected, dispatchedTypes, message }) => {
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const snapshots: Array<ReadonlyArray<ThreadId> | undefined> = [];
      return Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const result = yield* threads.organizeThread({
          threadId: parentId,
          commandId: CommandId.make(`command:organize:${action}`),
          action,
          byOwnAgent,
        });

        expect(dispatched.map((command) => command.type)).toEqual(dispatchedTypes);
        expect(result).toMatchObject({
          ...expected,
          runningChildren: {
            count: 2,
            children: [
              { threadId: "thread:organize:launched", title: "thread:organize:launched" },
              { threadId: "thread:organize:asks", title: "thread:organize:asks" },
            ],
          },
        });
        expect(result.runningChildren?.message.startsWith(message)).toBe(true);
        // Only the parent and the chats the index names as its children are read.
        expect(snapshots).toEqual([[parentId, ...children.map((child) => child.id)]]);
      }).pipe(
        Effect.provide(
          organizeLayer({
            parent: parentShell(byOwnAgent ? "run:organize:own" : null),
            children,
            dispatched,
            snapshots,
          }),
        ),
      );
    },
  );

  it.effect("a parent with no children on the index settles without reading any shells", () => {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const snapshots: Array<ReadonlyArray<ThreadId> | undefined> = [];
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const result = yield* threads.organizeThread({
        threadId: parentId,
        commandId: CommandId.make("command:organize:no-children"),
        action: "settle",
        byOwnAgent: false,
      });

      expect(result).toEqual({ sequence: 7 });
      expect(dispatched.map((command) => command.type)).toEqual(["thread.settle"]);
      expect(snapshots).toEqual([]);
    }).pipe(
      Effect.provide(
        organizeLayer({ parent: parentShell(null), children: [], dispatched, snapshots }),
      ),
    );
  });
});

it.effect("resolves a later Auto message to a manual pin made after the last run", () => {
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const instanceId = ProviderInstanceId.make("codex_work");
  const layer = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
    }),
    {
      latestRunModelSelection: { instanceId, model: "previous-auto" },
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        getAutoRoutingConstraints: () => Effect.undefined,
        routeStartedAuto: () =>
          Effect.succeed({ kind: "stay", selection: { instanceId, model: "test" } }),
        autoContinuation,
      }),
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
        select: () =>
          Effect.succeed({
            version: 1,
            selection: { instanceId, model: "test" },
            driver: ProviderDriverKind.make("codex"),
            workClass: "interactive",
            reason: "only_available",
            entitlement: "codex-plan",
            decidedAt: "2026-12-08T12:00:00Z",
            alternative: null,
            resetsAt: null,
            observedAt: null,
            inventory: "measured",
          }),
      }),
    },
  )(dispatched);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("after-pin"),
      threadId: ThreadId.make("thread:thread-management:chokepoint"),
      messageId: MessageId.make("after-pin"),
      modelSelection: { instanceId, model: "placeholder", quotaAwareAuto: true },
      text: "Continue",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    expect(dispatched.at(-1)).toMatchObject({
      modelSelection: { instanceId, model: "test" },
      autoRoute: { selection: { instanceId, model: "test" } },
    });
  }).pipe(Effect.provide(layer));
});

const claudeRoute = {
  driver: "claudeAgent",
  model: "claude-opus-5-6",
  shown: [{ id: "effort", value: "max" }],
  held: [{ id: "effort", value: "high" }],
  proven: [{ id: "effort", value: "high" }],
  inventory: "measured",
} as const;
it.effect.each([
  {
    scenario: "stays on the route its owner run proved",
    owner: "proves the pick",
    ...claudeRoute,
  },
  { scenario: "gets a new route when its owner run is gone", owner: "missing", ...claudeRoute },
  {
    // Only an ACP agent reports that it left its mode, and its other options stay as they were.
    scenario: "gets a new route when its agent changed mode since",
    owner: "proves another mode",
    driver: "acpRegistry",
    model: "default",
    shown: [
      { id: "mode", value: "yolo" },
      { id: "thought_level", value: "high" },
    ],
    held: [
      { id: "mode", value: "default" },
      { id: "thought_level", value: "high" },
    ],
    proven: [
      { id: "mode", value: "yolo" },
      { id: "thought_level", value: "high" },
    ],
    // An ACP agent reports no usage windows.
    inventory: "unknown",
  } as const,
])(
  "a started Auto message $scenario (AB#20440)",
  ({ owner, driver, model, shown, held, proven, inventory }) => {
    const dispatched: OrchestrationV2ServerCommand[] = [];
    const checked: ModelSelection[] = [];
    const required: Array<ModelSelection["options"]> = [];
    const presented = { instanceId: ProviderInstanceId.make("shown"), model, options: shown };
    const saved = { instanceId: ProviderInstanceId.make("held"), model, options: held };
    const silentCompaction = RunId.make("run:silent-compaction");
    const decision = {
      version: 1,
      selection: saved,
      driver: ProviderDriverKind.make(driver),
      workClass: "interactive",
      reason: "only_available",
      entitlement: "held-plan",
      decidedAt: "2026-12-26T12:00:00Z",
      alternative: null,
      resetsAt: null,
      observedAt: null,
      inventory,
    } as const;
    const route = { ...decision, selection: { ...saved, options: proven } };
    const account = {
      instanceId: saved.instanceId,
      driver: decision.driver,
      auth: { status: "authenticated", funding: "included" },
      models: [
        {
          slug: model,
          name: model,
          isCustom: false,
          capabilities: {
            optionDescriptors: held.map(({ id, value }) => ({
              id,
              label: id,
              type: "select",
              options: [{ id: value, label: value }],
            })),
          },
        },
      ],
    } as unknown as ServerProvider;
    const layer = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [presented.instanceId]: { driver, enabled: true },
          [saved.instanceId]: { driver, enabled: true },
        },
      }),
      {
        started: true,
        tailRunId: silentCompaction,
        autoRouteOwnerRunId: silentCompaction,
        runs: () =>
          owner === "missing" ? [] : [{ id: silentCompaction, ordinal: 2, autoRoute: route }],
        modelSelection: { ...saved, quotaAwareAuto: true },
        latestRunModelSelection: presented,
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          getAutoRoutingConstraints: () => Effect.undefined,
          autoContinuation,
          routeStartedAuto: ({ selection }) => {
            checked.push(selection);
            return Effect.succeed({ kind: "stay", selection });
          },
        }),
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: ({ continuation }) => {
            required.push(continuation?.(account)[0]?.requiredOptions);
            return Effect.succeed(decision);
          },
        }),
      },
    )(dispatched);
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:after-silent-compaction"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:after-silent-compaction"),
        modelSelection: { ...presented, quotaAwareAuto: true },
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      expect(checked).toEqual([saved]);
      expect(dispatched).toMatchObject([{ modelSelection: saved }]);
      // Admission and the provider start accept a message that stays only on an exact proof.
      expect("autoRoute" in dispatched[0]!).toBe(owner !== "proves the pick");
      // A new route on the same account keeps the options the chat holds.
      expect(required).toEqual(owner === "proves the pick" ? [] : [saved.options]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "an Auto message from a composer that shows an older account asks no options of the next one (AB#20440)",
  () => {
    const dispatched: OrchestrationV2ServerCommand[] = [];
    const required: Array<ModelSelection["options"]> = [];
    const claude = ProviderInstanceId.make("claude_main");
    const codexLimited = ProviderInstanceId.make("codex_limited");
    const codexSpare = ProviderInstanceId.make("codex_spare");
    const silentCompaction = RunId.make("run:silent-compaction");
    const compacted = { instanceId: codexLimited, model: "gpt-6.3-astra" };
    const rerouted = { instanceId: codexSpare, model: "gpt-6.3-astra" };
    const decision = (selection: ModelSelection) => ({
      version: 1 as const,
      selection,
      driver: ProviderDriverKind.make("codex"),
      workClass: "interactive" as const,
      reason: "only_available" as const,
      entitlement: "codex-plan",
      decidedAt: "2026-12-27T12:00:00Z",
      alternative: null,
      resetsAt: null,
      observedAt: null,
      inventory: "measured" as const,
    });
    const layer = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [claude]: { driver: "claudeAgent", enabled: true },
          [codexLimited]: { driver: "codex", enabled: true },
          [codexSpare]: { driver: "codex", enabled: true },
        },
      }),
      {
        started: true,
        tailRunId: silentCompaction,
        autoRouteOwnerRunId: silentCompaction,
        runs: () => [{ id: silentCompaction, ordinal: 2, autoRoute: decision(compacted) }],
        modelSelection: { ...compacted, quotaAwareAuto: true },
        latestRunModelSelection: {
          instanceId: claude,
          model: "claude-opus-5-6",
          options: [{ id: "effort", value: "xhigh" }],
        },
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          getAutoRoutingConstraints: () => Effect.undefined,
          routeStartedAuto: () => Effect.succeed({ kind: "reroute" }),
        }),
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: ({ requiredOptions }) => {
            required.push(requiredOptions);
            return Effect.succeed(decision(rerouted));
          },
        }),
      },
    )(dispatched);
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:stale-composer"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:stale-composer"),
        modelSelection: {
          instanceId: claude,
          model: "claude-opus-5-6",
          // The composer adds the off state of a toggle the run never recorded.
          options: [
            { id: "effort", value: "xhigh" },
            { id: "fastMode", value: false },
          ],
          quotaAwareAuto: true,
        },
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      expect(required).toEqual([undefined]);
      expect(dispatched).toMatchObject([
        { modelSelection: rerouted, autoRoute: { selection: rerouted } },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "sendToThread still rejects a manual continuation whose notification item is missing",
  () => {
    const projectId = ProjectId.make("project:thread-management:missing-continuation-item");
    const threadId = ThreadId.make("thread:thread-management:missing-continuation-item");
    const stoppedRunId = RunId.make("run:thread-management:missing-continuation-item:1");
    const resumedRunId = RunId.make("run:thread-management:missing-continuation-item:2");
    const messageId = MessageId.make("message:thread-management:missing-continuation-item");
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId,
                deletedAt: null,
                archivedAt: null,
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              },
              runs: [
                { id: stoppedRunId, ordinal: 1, status: "failed" },
                { id: resumedRunId, ordinal: 2, status: "starting" },
              ],
              messages: [{ id: messageId, runId: resumedRunId, role: "user" }],
              turnItems: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: () =>
            Effect.succeed({
              sequence: 2,
              storedEvents: [
                {
                  sequence: 1,
                  event: {
                    type: "run.created",
                    threadId,
                    payload: { id: resumedRunId, status: "starting" },
                  },
                },
                {
                  sequence: 2,
                  event: {
                    type: "message.updated",
                    threadId,
                    runId: resumedRunId,
                    payload: { id: messageId, runId: resumedRunId },
                  },
                },
              ],
            } as never),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provideMerge(layerReceiptsTest),
    );

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.sendToThread({
          projectId,
          threadId,
          commandId: CommandId.make("command:thread-management:missing-continuation-item"),
          messageId,
          text: "Resume",
          attachments: [],
          mode: "auto",
          manualContinuationOfRunId: stoppedRunId,
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );
      expect(error._tag).toBe("ThreadManagementDurableRunProjectionError");
    }).pipe(Effect.provide(layerTest));
  },
);

const QUIET_SINCE = DateTime.makeUnsafe("2026-12-22T00:00:00Z");
const chatOf = (
  id: string,
  runs: ReadonlyArray<Record<string, unknown>>,
  rest: {
    readonly tasks?: ReadonlyArray<Record<string, unknown>>;
    readonly background?: ReadonlyArray<Record<string, unknown>>;
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
  } = {},
) =>
  ({
    thread: {
      id,
      archivedAt: rest.archivedAt ?? null,
      deletedAt: rest.deletedAt ?? null,
      updatedAt: QUIET_SINCE,
      activeProviderThreadId: `${id}:provider`,
    },
    runs: runs.map((run, index) => ({
      id: `${id}:run-${index + 1}`,
      ordinal: index + 1,
      providerThreadId: `${id}:provider`,
      ...run,
    })),
    subagents: rest.tasks ?? [],
    providerThreads: [
      {
        id: `${id}:provider`,
        driver: "claudeAgent",
        pendingBackgroundTasks: rest.background ?? [],
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;
const DONE = { status: "completed" };
const HELD_BY_UPDATE = { status: "queued", queueHeldByUpdateDrain: true };
const HELD_BY_REPO_CAP = { status: "queued", queueHeld: true, queueHeldByRepoCap: true };
const HELD_BY_PERSON = { status: "queued", queueHeld: true };
const WAITS_FOR_USAGE = { status: "queued", queueWaitingForQuota: true };
const WAITS_FOR_MEMORY = {
  status: "preparing",
  memoryAdmission: { waitingSince: QUIET_SINCE },
};
const waitsOn = (childThreadId: string | null, rest: Record<string, unknown> = {}) => ({
  id: `task:${childThreadId}`,
  origin: "app_owned",
  driver: "claudeAgent",
  status: "running",
  childThreadId,
  ...rest,
});
const UNDELIVERED = waitsOn("reported", {
  status: "completed",
  runId: "chat:run-1",
  completionDelivery: { state: "pending" },
  completedAt: QUIET_SINCE,
  updatedAt: QUIET_SINCE,
});
const readsChats = (chats: ReadonlyArray<OrchestrationV2ThreadProjection>) => ({
  getThreadRecords: (threadId: ThreadId) =>
    Effect.succeed(chats.find((chat) => chat.thread.id === threadId)!),
});

it.effect.each([
  { name: "a turn that runs", chats: [chatOf("chat", [{ status: "running" }])] },
  { name: "nothing", chats: [chatOf("chat", [DONE])] },
  { name: "the update", chats: [chatOf("chat", [HELD_BY_UPDATE])], held: "in update" },
  { name: "a repository slot", chats: [chatOf("chat", [HELD_BY_REPO_CAP])], held: "always" },
  { name: "account usage", chats: [chatOf("chat", [WAITS_FOR_USAGE])], held: "always" },
  { name: "memory", chats: [chatOf("chat", [WAITS_FOR_MEMORY])], held: "in update" },
  {
    name: "a start that has its memory",
    chats: [
      chatOf("chat", [
        {
          ...WAITS_FOR_MEMORY,
          memoryAdmission: { waitingSince: QUIET_SINCE, admittedAt: QUIET_SINCE },
        },
      ]),
    ],
  },
  { name: "a person", chats: [chatOf("chat", [HELD_BY_PERSON])] },
  {
    name: "account usage in a queue a person holds",
    chats: [chatOf("chat", [{ ...WAITS_FOR_USAGE, queueHeld: true }])],
  },
  {
    name: "the update in a queue a person holds",
    chats: [chatOf("chat", [{ ...HELD_BY_UPDATE, queueHeld: true }])],
  },
  {
    name: "a repository slot and a person",
    chats: [chatOf("chat", [HELD_BY_REPO_CAP, HELD_BY_PERSON])],
  },
  {
    name: "a repository slot, beside a message that starts by itself",
    chats: [chatOf("chat", [HELD_BY_REPO_CAP, { status: "queued" }])],
  },
  {
    name: "a delegated result",
    chats: [chatOf("chat", [DONE], { tasks: [UNDELIVERED] })],
    held: "in update",
  },
  {
    name: "a delegated result, beside a message a person sent",
    chats: [chatOf("chat", [DONE, { status: "queued" }], { tasks: [UNDELIVERED] })],
  },
  {
    name: "a delegated result and a task that waits for a slot",
    chats: [
      chatOf("chat", [DONE], { tasks: [UNDELIVERED, waitsOn("child")] }),
      chatOf("child", [HELD_BY_REPO_CAP]),
    ],
    held: "in update",
  },
  {
    name: "a task that waits for a slot",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [HELD_BY_REPO_CAP]),
    ],
    held: "always",
  },
  {
    name: "a task whose own task waits for usage",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [DONE], { tasks: [waitsOn("grandchild")] }),
      chatOf("grandchild", [WAITS_FOR_USAGE]),
    ],
    held: "always",
  },
  {
    name: "one task that waits for a slot and one that works",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child"), waitsOn("other")] }),
      chatOf("child", [HELD_BY_REPO_CAP]),
      chatOf("other", [{ status: "running" }]),
    ],
  },
  {
    name: "one task that waits for a slot and one whose chat finished",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child"), waitsOn("other")] }),
      chatOf("child", [HELD_BY_REPO_CAP]),
      chatOf("other", [DONE]),
    ],
  },
  {
    name: "a slot, beside background work it waits for",
    chats: [chatOf("chat", [HELD_BY_REPO_CAP], { background: [{ kind: "background_task" }] })],
  },
  {
    name: "a slot, beside a server it left running",
    chats: [chatOf("chat", [HELD_BY_REPO_CAP], { background: [{ kind: "command" }] })],
    held: "always",
  },
  {
    name: "a slot and a task on another machine",
    chats: [
      chatOf("chat", [HELD_BY_REPO_CAP], {
        tasks: [waitsOn("remote", { remoteChild: { environmentId: "other" } })],
      }),
    ],
  },
  {
    name: "a slot and a command",
    chats: [
      chatOf("chat", [HELD_BY_REPO_CAP], {
        tasks: [waitsOn(null, { command: { command: "vp test" } })],
      }),
    ],
  },
  {
    name: "a slot and a task that has no chat yet",
    chats: [chatOf("chat", [HELD_BY_REPO_CAP], { tasks: [waitsOn(null)] })],
  },
  {
    name: "a task in an archived chat, whose queue never starts",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [HELD_BY_REPO_CAP], { archivedAt: QUIET_SINCE }),
    ],
  },
  {
    name: "a task in a deleted chat, whose queue never starts",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [HELD_BY_REPO_CAP], { deletedAt: QUIET_SINCE }),
    ],
  },
  {
    name: "a task that waits for it in turn",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [DONE], { tasks: [waitsOn("chat")] }),
    ],
  },
] satisfies ReadonlyArray<{
  readonly name: string;
  readonly chats: ReadonlyArray<OrchestrationV2ThreadProjection>;
  readonly held?: "always" | "in update";
}>)("a chat that waits for $name waits for its machine: $held", ({ chats, held }) =>
  Effect.gen(function* () {
    const waits = (draining: boolean) =>
      ThreadManagementService.waitsForMachine(readsChats(chats), chats[0]!, {
        update: draining,
        memory: draining,
      });
    expect({ ordinarily: yield* waits(false), inUpdate: yield* waits(true) }).toEqual({
      ordinarily: held === "always",
      inUpdate: held !== undefined,
    });
  }),
);

it.effect.each([
  { name: "whose turn went quiet", chats: [chatOf("chat", [{ status: "running" }])] },
  { name: "that waits for memory", chats: [chatOf("chat", [WAITS_FOR_MEMORY])], held: "always" },
  {
    name: "whose task went quiet",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [{ status: "running" }]),
    ],
  },
  {
    name: "whose task the update held",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [HELD_BY_UPDATE]),
    ],
    held: "around an update",
  },
  {
    name: "whose task's own result the update held",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [DONE], { tasks: [{ ...UNDELIVERED, runId: "child:run-1" }] }),
    ],
    held: "around an update",
  },
  {
    name: "whose task waits for a slot",
    chats: [
      chatOf("chat", [DONE], { tasks: [waitsOn("child")] }),
      chatOf("child", [HELD_BY_REPO_CAP]),
    ],
    held: "always",
  },
] satisfies ReadonlyArray<{
  readonly name: string;
  readonly chats: ReadonlyArray<OrchestrationV2ThreadProjection>;
  readonly held?: "always" | "around an update";
}>)(
  "Stop may end a chat quiet for two hours unless its machine holds it: $name",
  ({ chats, held }) =>
    Effect.gen(function* () {
      const stalledAfter = (minutes: number, updating: boolean) =>
        ThreadManagementService.stalledWork(
          readsChats(chats),
          chats[0]!,
          DateTime.add(QUIET_SINCE, { minutes }),
          updating,
        );
      expect(yield* stalledAfter(119, false)).toBeUndefined();
      const always = held === "always";
      expect(yield* stalledAfter(120, false)).toMatchObject({ held: always, stoppable: !always });
      const aroundUpdate = held !== undefined;
      expect(yield* stalledAfter(120, true)).toMatchObject({
        held: aroundUpdate,
        stoppable: !aroundUpdate,
      });
    }),
);
