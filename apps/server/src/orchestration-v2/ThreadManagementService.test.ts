import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderSessionId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { AgentScope } from "@t3tools/shared/AgentScope";

import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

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
});

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const layerDispatchChokepointTest =
  (
    settingsLayer: ReturnType<typeof ServerSettings.layerTest>,
    options: {
      readonly autoAccount?: boolean;
      /** The thread already ran, so Auto routing keeps it on its provider unless every account is out. */
      readonly started?: boolean;
      readonly latestRunModelSelection?: OrchestrationV2ThreadShell["modelSelection"];
      readonly quotaRouting?: Layer.Layer<AutoQuotaRouting.AutoQuotaRouting>;
      readonly accountRouting?: Layer.Layer<AccountRouting.AccountRouting>;
      readonly runs?: (threadId: ThreadId) => ReadonlyArray<Partial<OrchestrationV2Run>>;
      readonly providerThreads?: ReadonlyArray<unknown>;
      /** The thread's own pick, when it is not `codex_work`'s "test" model. */
      readonly modelSelection?: ModelSelection;
    } = {},
  ) =>
  (dispatched: Array<OrchestrationV2ServerCommand>) => {
    const modelSelection = options.modelSelection ?? {
      instanceId: ProviderInstanceId.make("codex_work"),
      model: "test",
      ...(options.autoAccount ? { autoAccount: true } : {}),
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
      latestRunModelSelection: options.latestRunModelSelection,
      deletedAt: null,
      modelSelection,
    };
    return ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: (threadId) =>
            Effect.succeed({
              thread,
              runs: options.runs?.(threadId) ?? [],
              providerThreads: options.providerThreads ?? [],
              providerTurns: [],
              messages: [],
              turnItems: [],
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
              return { selection: input.selection, move: null };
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
          modelSelection: { instanceId, model: "test", autoAccount: true },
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

it.effect.each([true, false])(
  "a delegated task keeps the Claude account, model and options it names (API account enabled: %s)",
  (apiEnabled) => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const paid = ProviderInstanceId.make("claude_paid");
    const first = ProviderInstanceId.make("claude_first");
    const named = ProviderInstanceId.make("claude_named");
    const accounts = [paid, first, named].map((instanceId): ServerProvider => ({
      instanceId,
      driver: claude,
      enabled: instanceId !== paid || apiEnabled,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", ...(instanceId === paid ? { type: "apiKey" } : {}) },
      checkedAt: "2026-11-08T00:00:00.000Z",
      models: ["claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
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
      autoModeProvider: claude,
    });
    const modelSelection = {
      instanceId: named,
      model: "claude-sonnet-5-5",
      options: [{ id: "effort", value: "high" }],
    };
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(settingsLayer, {
      accountRouting: AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            settingsLayer,
            // Routing keeps the selection when it fails, so every read it makes must answer.
            Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(accounts),
            }),
          ),
        ),
        Layer.orDie,
      ),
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
      // Auto still picks the higher account, so routing did run for the named one.
      yield* delegate("auto", { ...modelSelection, autoAccount: true });

      expect(dispatched).toMatchObject([
        { modelSelection },
        { modelSelection: { instanceId: first } },
      ]);
      expect(dispatched[0]).toHaveProperty("modelSelection", modelSelection);
    }).pipe(Effect.provide(layerTest));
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
  "checks an Auto dispatch against the selected account (scheduled: $scheduled)",
  ({ scheduled }) => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const limited = ProviderInstanceId.make("codex_work");
    const routed = ProviderInstanceId.make("codex_personal");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const routeInputs: Array<unknown> = [];
    const firstLaunchChecks: Array<unknown> = [];
    const destinationRequests: AutoQuotaRouting.QuotaDestinationRequest[] = [];
    const shadowRoutes: Array<{ workClass: string; model: string }> = [];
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
        autoAccount: true,
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          shadow: (request, actual) =>
            Effect.sync(() => {
              shadowRoutes.push({ workClass: request.workClass, model: actual.model });
            }),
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
              return { selection: { ...input.selection, instanceId: routed }, move: null };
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
          selection: { instanceId: limited, model: "test", autoAccount: true },
          projectId,
          currentInstanceId: null,
          started: false,
          scheduled,
          requesterThreadId: threadId,
          requestPrompt: { text: "First message", attachmentCount: 0 },
        },
      ]);
      expect(firstLaunchChecks).toHaveLength(scheduled ? 0 : 1);
      expect(dispatched).toMatchObject([
        { type: "message.dispatch", modelSelection: { instanceId: routed, autoAccount: true } },
      ]);
      const workClass = scheduled ? "scheduled" : "interactive";
      expect(shadowRoutes).toEqual([{ workClass, model: "test" }]);
      for (const autoAccount of [true, false]) {
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("legacy-failover:" + autoAccount),
          threadId,
          messageId: MessageId.make("legacy-failover:" + autoAccount),
          text: "First message after failover",
          attachments: [],
          ...(scheduled
            ? { scheduledTaskId: ScheduledTaskId.make("scheduled-task:failover") }
            : {}),
          modelSelection: { instanceId: routed, model: "fallback" },
          requestedModelSelection: { instanceId: limited, model: "test", autoAccount },
          crossProviderFailoverFrom: limited,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      expect(shadowRoutes).toEqual([
        { workClass, model: "test" },
        { workClass, model: "fallback" },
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
      yield* threads.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:thread-management:restricted-review"),
        parentThreadId: threadId,
        parentRunId: RunId.make("run:thread-management:chokepoint"),
        parentNodeId: NodeId.make("node:thread-management:chokepoint"),
        task: "Review the diff.",
        role: "review",
        reviewAssignment: { handle: "assignment-1" },
        modelSelection: unresolved,
        runtimeMode: "approval-required",
        interactionMode: "default",
        projectId,
      } as OrchestrationV2ServerCommand);
      // A restricted review may only open on a driver whose session enforces its tool limits.
      const review = destinationRequests.at(-1)!;
      const offer = (driver: string) =>
        review.accepts({ driver: ProviderDriverKind.make(driver) } as never, {
          instanceId: routed,
          model: "funded-model",
        });
      expect([offer("codex"), offer("claudeAgent")]).toEqual([false, true]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("a started Auto thread that routing moves to another provider carries the reason", () => {
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const from = ProviderInstanceId.make("codex_work");
  const to = ProviderInstanceId.make("claude_spare");
  const moved = { instanceId: to, model: "claude-opus-5-5", autoAccount: true } as const;
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: {
        [from]: { driver: "codex", enabled: true },
        [to]: { driver: "claudeAgent", enabled: true },
      },
    }),
    {
      autoAccount: true,
      started: true,
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        route: () =>
          Effect.succeed({
            selection: moved,
            move: { from, until: "2026-11-28T08:59:00.000Z", notice: "Codex is out." },
          }),
      }),
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:thread-management:usage-move"),
      threadId,
      messageId: MessageId.make("message:thread-management:usage-move"),
      text: "Carry on",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    expect(dispatched).toMatchObject([
      {
        type: "message.dispatch",
        modelSelection: moved,
        usageLimitMove: { from, notice: "Codex is out." },
      },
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
      autoAccount: true,
      started: true,
      providerThreads: [
        {
          id: ProviderThreadId.make("provider-thread:started"),
          providerInstanceId: current,
          ...(recorded ? { nativeMetadata: { claudeThinkingInstanceId: current } } : {}),
        },
      ],
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        route: (input) =>
          Effect.sync(() => {
            held.push(input.currentHoldsThinking);
            return { selection: input.selection, move: null };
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

it.effect("a composer's older Auto pick does not pull a moved Auto thread back", () => {
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const left = ProviderInstanceId.make("codex_work");
  const movedTo = ProviderInstanceId.make("claude_spare");
  const threadPick = { instanceId: movedTo, model: "claude-opus-5-5", autoAccount: true } as const;
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const routed: Array<ModelSelection> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: {
        [left]: { driver: "codex", enabled: true },
        [movedTo]: { driver: "claudeAgent", enabled: true },
      },
    }),
    {
      started: true,
      modelSelection: threadPick,
      // The left provider has room again, so routing keeps whatever pick it is given.
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        route: (input) =>
          Effect.sync(() => {
            routed.push(input.selection);
            return { selection: input.selection, move: null };
          }),
      }),
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:thread-management:stale-auto"),
      threadId,
      messageId: MessageId.make("message:thread-management:stale-auto"),
      text: "Carry on",
      attachments: [],
      modelSelection: { instanceId: left, model: "test", autoAccount: true },
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    expect(routed).toEqual([threadPick]);
    expect(dispatched).toMatchObject([{ type: "message.dispatch", modelSelection: threadPick }]);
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
      autoAccount: true,
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        accountsWithRoom: () => Effect.succeed([]),
        scheduledRunBlock: () => Effect.succeed(null),
        releaseAllowedHolds: Effect.succeed(false),
        threadLimitStand: () => Effect.succeed(null),
        route: (input) =>
          Effect.sync(() => {
            routeInputs.push(input);
            return { selection: { ...input.selection, instanceId: routed }, move: null };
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

it.effect("waitForThread returns the cut run once its continuation is declined", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-declined");
    const threadId = ThreadId.make("thread:thread-management:wait-declined");
    const runId = RunId.make("run:thread-management:wait-declined");
    const subscribed = yield* Deferred.make<void>();
    const declined = yield* Deferred.make<void>();
    let pending = true;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(pending),
          awaitRestartContinuation: () => Deferred.await(declined),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.never),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [{ id: runId, status: "cancelled" }],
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
    pending = false;
    yield* Deferred.succeed(declined, undefined);
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "cancelled" } });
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
                runs: [{ id: runId, status, completedAt }],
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
  {
    name: "waits for the run a delegated result starts",
    wake: { delegatedCompletion: {} },
    initialWakeStatus: "queued" as const,
    outcome: "settles after the wake" as const,
  },
  {
    name: "waits for the run a background notification starts",
    wake: { notification: {} },
    initialWakeStatus: "queued" as const,
    outcome: "settles after the wake" as const,
  },
  {
    name: "gives up for the run a message someone sent starts",
    wake: {},
    initialWakeStatus: "queued" as const,
    outcome: "gives up" as const,
  },
  {
    name: "ignores a queued message someone withdrew",
    wake: {},
    initialWakeStatus: "cancelled" as const,
    outcome: "settles now" as const,
  },
  {
    name: "gives up when a wake that already ran failed",
    wake: { notification: {} },
    initialWakeStatus: "failed" as const,
    outcome: "gives up after the wake" as const,
  },
  // The result lands a moment before the run that hands it to the agent is requested.
  {
    name: "waits for a finished task's result to start its run",
    wake: { delegatedCompletion: {} },
    initialWakeStatus: "running" as const,
    resultFirst: 0,
    outcome: "settles after the wake, without settling first" as const,
  },
  // A delivery that never arrives stops holding the settle once its grace runs out.
  {
    name: "settles past a result whose delivery never arrived",
    wake: { delegatedCompletion: {} },
    initialWakeStatus: "running" as const,
    resultFirst: -11 * 60_000,
    outcome: "settles now" as const,
  },
])("organizeAfterRun $name as the turn ends", ({ wake, initialWakeStatus, outcome, resultFirst }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-wake");
    const threadId = ThreadId.make("thread:thread-management:settle-after-wake");
    const runId = RunId.make("run:thread-management:settle-after-wake");
    const wakeRunId = RunId.make("run:thread-management:settle-after-wake:next");
    const wakeMessageId = MessageId.make("message:thread-management:settle-after-wake");
    const completedAt = DateTime.makeUnsafe("2026-09-13T07:00:01.000Z");
    const wakeCompletedAt = DateTime.makeUnsafe("2026-09-13T07:00:05.000Z");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let wakeStatus: "queued" | "running" | "completed" | "cancelled" | "failed" = initialWakeStatus;
    let wakeRequested = resultFirst === undefined;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          getThreadShell: () => Effect.succeed({ pendingBackgroundTasks: [] } as never),
          listThreadsOrganizingAfterRun: () => Effect.succeed([]),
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
                  { id: runId, ordinal: 1, status: "completed", completedAt },
                  ...(wakeRequested
                    ? [
                        {
                          id: wakeRunId,
                          ordinal: 2,
                          status: wakeStatus,
                          userMessageId: wakeMessageId,
                          startedAt: wakeStatus === "cancelled" ? null : completedAt,
                          completedAt: wakeStatus === "completed" ? wakeCompletedAt : null,
                        },
                      ]
                    : []),
                ],
                messages: [{ id: wakeMessageId, role: "user", ...wake }],
                subagents: undelivered
                  ? [
                      {
                        status: "completed",
                        completionDelivery: { state: "claimed", observedByRunId: null },
                        updatedAt: DateTime.makeUnsafe(resultFirst ?? 0),
                      },
                    ]
                  : [],
              } as unknown as OrchestrationV2ThreadProjection;
              // Its wake run is requested once the settle has seen the result waiting.
              if (undelivered && (fields as ReadonlyArray<string>).includes("subagents"))
                wakeRequested = true;
              // The wake finishes while the settle waits on it.
              if (
                wakeStatus === "running" &&
                (fields as ReadonlyArray<string>).includes("messages")
              )
                wakeStatus = "completed";
              return records;
            }),
          dispatch: (command) =>
            Effect.suspend(() => {
              dispatched.push(command);
              if (wakeStatus !== "queued") return Effect.succeed({ sequence: 1 } as never);
              // The queue started the wake before the settle reached the thread.
              wakeStatus = "running";
              return Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: `Thread ${threadId} is still running. Stop it before settling.`,
                }),
              );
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
      .pipe(Effect.ignore, Effect.forkChild);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(organizing);

    // Following the wake records it, so a restart meanwhile resumes the wait on it.
    const followsWake = {
      type: "thread.organize-after-run.set",
      organizeAfterRun: { runId, action: "settle", waitingOnRunId: wakeRunId },
      onlyIfCurrent: { runId, action: "settle" },
    };
    const clears = { type: "thread.organize-after-run.set", organizeAfterRun: null };
    expect(dispatched).toMatchObject(
      {
        "settles after the wake": [
          { settledAt: completedAt },
          followsWake,
          { type: "thread.settle", settledAt: wakeCompletedAt },
          clears,
        ],
        "settles now": [{ type: "thread.settle", settledAt: completedAt }, clears],
        "gives up": [clears],
        "gives up after the wake": [followsWake, clears],
        "settles after the wake, without settling first": [
          followsWake,
          { type: "thread.settle", settledAt: wakeCompletedAt },
          clears,
        ],
      }[outcome],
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

it.effect.each([
  { firstRun: "running", activeProviderThreadId: "provider-thread:sonnet" },
  { firstRun: "still starting", activeProviderThreadId: null },
])(
  "routes web follow-ups, continuations, and server wakes through real routeAutoAccount without losing Sonnet or effort, the first run $firstRun",
  ({ activeProviderThreadId }) => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const claudeMain = ProviderInstanceId.make("claude_main");
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const effortCaps = {
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ],
    };
    const providers = [
      {
        instanceId: claudeMain,
        driver: claude,
        enabled: true,
        installed: true,
        version: null,
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-11-26T00:00:00.000Z",
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            aliases: ["opus", "primary"],
            isCustom: false,
            capabilities: effortCaps,
          },
          {
            slug: "claude-sonnet-5-5",
            name: "Claude Sonnet 5.5",
            aliases: ["sonnet"],
            isCustom: false,
            capabilities: effortCaps,
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ];
    const routingSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [claudeMain]: { driver: claude, enabled: true } },
      providerInstanceFailoverOrder: [claudeMain],
      failoverLimitedThreads: true,
      autoModeProvider: claude,
      autoModeModels: {
        [claude]: { model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] },
      },
    };
    const sonnetRunning = {
      instanceId: claudeMain,
      model: "claude-sonnet-5-5",
      autoAccount: true as const,
      options: [{ id: "effort", value: "low" }],
    };
    const webOpusSelection = {
      instanceId: claudeMain,
      model: "claude-opus-5-5",
      autoAccount: true as const,
      options: [{ id: "effort", value: "high" }],
    };
    const thread: {
      id: ThreadId;
      projectId: ProjectId;
      providerInstanceId: ProviderInstanceId;
      activeProviderThreadId: string | null;
      latestRunId: RunId;
      activeRunId: RunId | null;
      queueHeld?: boolean;
      deletedAt: null;
      modelSelection: typeof sonnetRunning;
    } = {
      id: threadId,
      projectId,
      providerInstanceId: claudeMain,
      activeProviderThreadId,
      latestRunId: RunId.make("run:initial-sonnet"),
      activeRunId: RunId.make("run:initial-sonnet"),
      deletedAt: null,
      modelSelection: sonnetRunning,
    };
    const queuedRuns: Array<{
      readonly id: RunId;
      readonly ordinal: number;
      readonly queuePosition?: number | null;
      readonly status: "queued";
      readonly modelSelection: typeof webOpusSelection;
    }> = [];
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: (_threadId, fields) =>
            Effect.sync(() => {
              const requested = new Set<string>(fields.map((field) => field));
              return {
                thread,
                ...(requested.has("runs") ? { runs: queuedRuns } : {}),
              } as unknown as OrchestrationV2ThreadProjection;
            }),
          getThreadShell: () => Effect.succeed(thread as unknown as OrchestrationV2ThreadShell),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          route: (input) =>
            Effect.succeed(
              AccountRouting.autoRoute({
                ...input,
                settings: routingSettings,
                providers,
                recordedLimits: new Map(),
                mcpSignInsNeeded: new Map(),
                nowMs: Date.parse("2026-11-26T00:01:00.000Z"),
              }),
            ),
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
          threadLimitStand: () => Effect.succeed(null),
        }),
      ),
      Layer.provide(ServerSettings.layerTest(routingSettings)),
      Layer.provide(layerReceiptsTest),
    );

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      // 1. Web composer sends primary Opus with closing "thanks" -> stays on Sonnet + low
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-web-thanks"),
        threadId,
        messageId: MessageId.make("message:e2e-web-thanks"),
        text: "thanks!",
        attachments: [],
        modelSelection: webOpusSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      // 2. Restart continuation -> stays on Sonnet + low
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-restart-cont"),
        threadId,
        messageId: MessageId.make("message:e2e-restart-cont"),
        text: "Continue where you left off.",
        attachments: [],
        modelSelection: sonnetRunning,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "server",
        restartContinuationOfRunId: RunId.make("run:initial-sonnet"),
      });
      // 3. Usage-limit continuation -> stays on Sonnet + low
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-limit-cont"),
        threadId,
        messageId: MessageId.make("message:e2e-limit-cont"),
        text: "Continue where you left off.",
        attachments: [],
        modelSelection: sonnetRunning,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "server",
        usageLimitContinuationOfRunId: RunId.make("run:initial-sonnet"),
      });
      // 4. Delegated-task completion wake (creationSource: "server", no continuation flags) -> stays on Sonnet + low
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-delegate-wake"),
        threadId,
        messageId: MessageId.make("message:e2e-delegate-wake"),
        text: "Delegated task finished with summary of changes across two files.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      // 5. Web approval ("go ahead") -> upgrades to Opus + medium (never low effort)
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-web-go-ahead"),
        threadId,
        messageId: MessageId.make("message:e2e-web-go-ahead"),
        text: "go ahead",
        attachments: [],
        modelSelection: webOpusSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      // Simulate run 5 entering the queue at queuePosition 2 (Opus), plus a higher-ordinal
      // redispatched Sonnet run moved ahead of it at queuePosition 1:
      queuedRuns.push(
        {
          id: RunId.make("run:queued-opus"),
          ordinal: 2,
          queuePosition: 2,
          status: "queued",
          modelSelection: {
            instanceId: claudeMain,
            model: "claude-opus-5-5",
            autoAccount: true,
            options: [{ id: "effort", value: "medium" }],
          },
        },
        {
          id: RunId.make("run:reordered-earlier-sonnet"),
          ordinal: 3,
          queuePosition: 1,
          status: "queued",
          modelSelection: sonnetRunning,
        },
      );
      // 6. Queued closing "thanks!" behind the reordered queue follows delivery order (queuePosition 2 = Opus)
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-queued-thanks-after-opus"),
        threadId,
        messageId: MessageId.make("message:e2e-queued-thanks-after-opus"),
        text: "thanks!",
        attachments: [],
        modelSelection: webOpusSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      // 7. Steered closing "thanks!" joins the active Sonnet run instead of inheriting queued Opus
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-steered-thanks"),
        threadId,
        messageId: MessageId.make("message:e2e-steered-thanks"),
        text: "thanks!",
        attachments: [],
        modelSelection: webOpusSelection,
        dispatchMode: { type: "steer_active", targetRunId: RunId.make("run:initial-sonnet") },
        createdBy: "user",
        creationSource: "web",
      });
      // 7b. Client steer via start_immediately + deliveryIntent: "steer" also stays on active Sonnet
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-client-steered-thanks"),
        threadId,
        messageId: MessageId.make("message:e2e-client-steered-thanks"),
        text: "thanks!",
        attachments: [],
        modelSelection: webOpusSelection,
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "steer",
        createdBy: "user",
        creationSource: "web",
      });
      // 8. Held queue with no active run still uses the last queued Opus run as previousSelection
      thread.activeRunId = null;
      thread.queueHeld = true;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:tms:e2e-held-queue-thanks"),
        threadId,
        messageId: MessageId.make("message:e2e-held-queue-thanks"),
        text: "thanks!",
        attachments: [],
        modelSelection: webOpusSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      // Case 4 omitted modelSelection on the wake, and routing left it untouched (preserving thread.modelSelection).
      expect(
        dispatched[3]?.type === "message.dispatch" ? dispatched[3].modelSelection : "unexpected",
      ).toBeUndefined();
      const selections = dispatched.map((cmd) =>
        cmd.type === "message.dispatch" ? (cmd.modelSelection ?? thread.modelSelection) : undefined,
      );
      expect(selections).toEqual([
        sonnetRunning,
        sonnetRunning,
        sonnetRunning,
        sonnetRunning,
        {
          instanceId: claudeMain,
          model: "claude-opus-5-5",
          autoAccount: true,
          options: [{ id: "effort", value: "medium" }],
        },
        {
          instanceId: claudeMain,
          model: "claude-opus-5-5",
          autoAccount: true,
          options: [{ id: "effort", value: "low" }],
        },
        sonnetRunning,
        sonnetRunning,
        {
          instanceId: claudeMain,
          model: "claude-opus-5-5",
          autoAccount: true,
          options: [{ id: "effort", value: "low" }],
        },
      ]);
    }).pipe(Effect.provide(layerTest));
  },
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
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({}),
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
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
    expect(dispatched.at(-1)).toMatchObject({ modelSelection: { instanceId, model: "test" } });
  }).pipe(Effect.provide(layer));
});
