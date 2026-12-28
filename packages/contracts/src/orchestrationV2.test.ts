import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  AutoRoutingConstraints,
  CommandId,
  DelegatedTaskRole,
  EnvironmentId,
  IsoDateTime,
  ModelSelection,
  NodeId,
  PositiveInt,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderOptionSelection,
  QuotaProfileBinding,
  RunAttemptId,
  RunId,
  RuntimeMode,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./index.ts";
import {
  appendAutoRouteRefusal,
  AutoRouteDecision,
  launchWork,
  latestProviderTurnForAttempt,
  MAX_AUTO_ROUTE_REFUSALS,
  OrchestrationV2CheckpointFileSummary,
  OrchestrationV2Command,
  OrchestrationV2DispatchCommandError,
  repositoryRewindCheckpoint,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadJson,
  OrchestrationV2RpcSchemas,
  OrchestrationV2Run,
  OrchestrationV2RunJson,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShellJson,
  OrchestrationV2SubagentJson,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  withMessageSenderNote,
} from "./orchestrationV2.ts";

const now = DateTime.makeUnsafe("2026-04-20T00:00:00.000Z");
const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);

it("keeps demand attribution off client pull request watch commands", () => {
  const command = decodeCommand({
    type: "thread.pull-request.watch",
    commandId: "watch",
    threadId: "target",
    watching: true,
    host: "github.com",
    repository: "owner/repo",
    number: 1,
    demandId: `demand:${"f".repeat(64)}`,
  });
  expect(command).not.toHaveProperty("demandId");
});

it("uses a unique work reference only when a launch has neither an explicit nor an inherited identity", () => {
  const launch = { title: "Verify ab#17 (AB#17)", kind: "review", round: 2 } as const;
  expect(launchWork(launch)).toEqual({ workKey: "AB#17", kind: "review", round: 2 });
  const parent = { workKey: "process:weekly" };
  expect(launchWork(launch, parent).workKey).toBe(parent.workKey);
  expect(launchWork({ title: "Verify AB#12." }).workKey).toBe("AB#12");
  const issues = ["1", "2"].map((key) => ({ tracker: "azure-devops", key }));
  expect(launchWork({ ...launch, issues }, parent).workKey).toBe(parent.workKey);
  expect(launchWork({ ...launch, issues, workKey: "AB#5" }, parent).workKey).toBe("AB#5");
  expect(launchWork({ ...launch, workKey: "adhoc:analysis" }, parent).workKey).toBe(
    "adhoc:analysis",
  );
  for (const title of [
    undefined,
    "AB#1 + AB#2",
    "AB#0",
    "TAB#3",
    "#123",
    "AB#5x",
    "AB#1413...",
    "AB#1413… fork",
    "AB#12345678901234567",
  ]) {
    expect(launchWork({ title })).toEqual({});
  }
});

it("preserves catalog evidence across a failure round trip and leaves older refusals unknown", () => {
  const wire = Schema.fromJsonString(OrchestrationV2ProviderFailure);
  const encode = Schema.encodeSync(wire);
  const decode = Schema.decodeUnknownSync(wire);
  const failure = {
    class: "provider_error",
    message: "Unsupported option",
    code: "option_not_supported",
    retryable: false,
  } as const;
  for (const proof of [{}, { catalogAdvertised: true }, { catalogAdvertised: false }]) {
    const record = { ...failure, ...proof };
    expect(decode(encode(record))).toEqual(record);
  }
});

it("keeps disk waits and admission times through stored run JSON", () => {
  const storage = Schema.fromJsonString(
    Schema.Struct({ memoryAdmission: OrchestrationV2RunJson.fields.memoryAdmission }),
  );
  const waitingSince = DateTime.makeUnsafe(0);
  const admittedAt = DateTime.makeUnsafe(1000);
  for (const memoryAdmission of [
    { waitingSince },
    { waitingSince, diskFull: true },
    { waitingSince, admittedAt },
    { waitingSince, admittedAt, diskFull: true },
  ] as const) {
    const json = Schema.encodeSync(storage)({ memoryAdmission });
    expect(Schema.decodeSync(storage)(json)).toEqual({ memoryAdmission });
  }
});

describe("Auto receipts on mixed-version connections", () => {
  // Pin the last client before the extra routing diagnostics, including its closed literals.
  const AutoDecisionAt57cf2e767f = Schema.Struct({
    version: Schema.Literal(1),
    linkedBinding: Schema.optional(QuotaProfileBinding),
    driver: ProviderDriverKind,
    selection: ModelSelection,
    entitlement: Schema.NullOr(Schema.String),
    accountBinding: Schema.optionalKey(Schema.NullOr(Schema.String)),
    decidedAt: IsoDateTime,
    workClass: Schema.Literals(["interactive", "scheduled", "delegated", "text"]),
    requiredOptions: Schema.optional(Schema.Array(ProviderOptionSelection)),
    reviewOfInstanceId: Schema.optional(ProviderInstanceId),
    runtimeMode: Schema.optional(RuntimeMode),
    routingConstraints: Schema.optional(AutoRoutingConstraints),
    role: Schema.optional(DelegatedTaskRole),
    pool: Schema.optional(Schema.String),
    poolScope: Schema.optional(Schema.Literals(["account", "model", "shared"])),
    comparisonUnavailable: Schema.optional(Schema.Literal(true)),
    poolMinutes: Schema.optional(PositiveInt),
    effort: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
    onCredits: Schema.optional(Schema.Boolean),
    protectedTurns: Schema.optional(Schema.Finite),
    reason: Schema.Literals([
      "only_available",
      "ordinary_allowance",
      "tools_available",
      "workflow_required",
      "independent_review",
      "workflow_headroom",
      "available_capacity",
      "upcoming_reset",
      "depletion_balance",
      "provider_rotation",
    ]),
    alternative: Schema.NullOr(ProviderDriverKind),
    alternativeResetsAt: Schema.optional(IsoDateTime),
    resetsAt: Schema.NullOr(IsoDateTime),
    observedAt: Schema.NullOr(IsoDateTime),
    inventory: Schema.Literals(["measured", "partial", "unknown"]),
  });

  const receipt = {
    version: 1,
    driver: "codex",
    selection: { instanceId: "first", model: "gpt-6" },
    entitlement: null,
    accountBinding: "binding",
    decidedAt: DateTime.formatIso(now),
    workClass: "interactive",
    reason: "provider_rotation",
    alternative: null,
    resetsAt: null,
    observedAt: null,
    inventory: "partial",
  };
  const run = {
    id: "run",
    threadId: "thread",
    ordinal: 1,
    providerInstanceId: "first",
    modelSelection: receipt.selection,
    autoRoute: receipt,
    autoRouteRefusals: [receipt],
    providerThreadId: null,
    userMessageId: "message",
    rootNodeId: null,
    activeAttemptId: null,
    status: "starting",
    requestedAt: DateTime.formatIso(now),
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const wire = Schema.toCodecJson(OrchestrationV2Run);
  const read = Schema.decodeUnknownSync(wire);
  const readStored = Schema.decodeUnknownSync(OrchestrationV2RunJson);
  it("keeps emitted Auto reasons and inventories readable by the older client", () => {
    const legacy = Schema.decodeUnknownSync(
      Schema.Struct({
        autoRoute: Schema.optional(AutoDecisionAt57cf2e767f),
        autoRouteRefusals: Schema.optional(Schema.Array(AutoDecisionAt57cf2e767f)),
      }),
    );
    for (const reason of AutoRouteDecision.fields.reason.literals) {
      for (const inventory of AutoRouteDecision.fields.inventory.literals) {
        const autoRoute = { ...receipt, reason, inventory };
        const encoded = Schema.encodeSync(wire)(readStored({ ...run, autoRoute }));
        expect(legacy(encoded)).toEqual({ autoRoute, autoRouteRefusals: [receipt] });
      }
    }
    const refused = appendAutoRouteRefusal({}, readStored(run).autoRoute!, now);
    const encoded = Schema.encodeSync(wire)(readStored({ ...run, autoRouteRefusals: refused }));
    expect(legacy(encoded).autoRouteRefusals).toEqual([receipt]);
  });

  // regression: AB#14894 one date with no stored form made every read of the waiting runs fail
  it("stores every date of a run as text", () => {
    type Stored = typeof OrchestrationV2RunJson.Encoded;
    expectTypeOf<Extract<Stored[keyof Stored], DateTime.DateTime>>().toBeNever();
    const stored = readStored({ ...run, queueAutoBlockedAt: DateTime.formatIso(now) });
    expect(stored.queueAutoBlockedAt).toEqual(now);
  });

  it("keeps when an account refused, and reads refusals from before that was recorded", () => {
    const decision = readStored(run).autoRoute!;
    const later = DateTime.add(now, { minutes: 4 });
    const refused = appendAutoRouteRefusal(readStored(run), decision, later);
    expect(refused).toEqual([receipt, { ...receipt, refusedAt: "2026-04-20T00:04:00.000Z" }]);
    const stored = readStored({ ...run, autoRouteRefusals: refused });
    expect(stored.autoRouteRefusals).toEqual(refused);
    expect(read(Schema.encodeSync(wire)(stored)).autoRouteRefusals).toEqual(refused);
  });

  it("drops only unreadable Auto evidence on the wire and rejects it in execution storage", () => {
    const next = { ...run, autoRoute: { ...receipt, version: 2 } };
    expect(read(next)).not.toHaveProperty("autoRoute");
    expect(read(next).autoRouteRefusals).toEqual([receipt]);
    expect(() => readStored(next)).toThrow();
    const refusal = { ...run, autoRouteRefusals: [{ ...receipt, reason: "future" }] };
    expect(read(refusal)).not.toHaveProperty("autoRouteRefusals");
    expect(read(refusal).autoRoute).toEqual(receipt);
    expect(() => readStored(refusal)).toThrow();
  });

  it("bounds prior Auto refusals without losing the latest refusal or the active payer", () => {
    const autoRouteRefusals = Array.from({ length: MAX_AUTO_ROUTE_REFUSALS + 1 }, (_, index) => ({
      ...receipt,
      entitlement: String(index),
    }));
    const stored = readStored({ ...run, autoRouteRefusals });
    expect(stored.autoRouteRefusals).toEqual(autoRouteRefusals.slice(1));
    expect(read(Schema.encodeSync(wire)(stored)).autoRouteRefusals).toEqual(
      autoRouteRefusals.slice(1),
    );
    const fromPeer = read({ ...run, autoRouteRefusals });
    expect(fromPeer.autoRoute).toEqual(receipt);
    expect(fromPeer.autoRouteRefusals).toEqual(autoRouteRefusals.slice(1));
    expect(appendAutoRouteRefusal(stored, stored.autoRoute!, now)).toEqual([
      ...autoRouteRefusals.slice(2),
      { ...receipt, refusedAt: DateTime.formatIso(now) },
    ]);
  });
});

const decodeOrchestrationV2TurnItemJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const encodeOrchestrationV2TurnItemJson = Schema.encodeSync(OrchestrationV2TurnItemJson);
const decodeOrchestrationV2Subagent = Schema.decodeUnknownSync(OrchestrationV2Subagent);
const decodeCheckpointFileSummary = Schema.decodeSync(OrchestrationV2CheckpointFileSummary);
const encodeOrchestrationV2SubagentJson = Schema.encodeSync(OrchestrationV2SubagentJson);
const decodeOrchestrationV2ProviderThreadJson = Schema.decodeUnknownSync(
  OrchestrationV2ProviderThreadJson,
);
const encodeOrchestrationV2ProviderThreadJson = Schema.encodeSync(
  OrchestrationV2ProviderThreadJson,
);
const decodeOrchestrationV2ProviderThread = Schema.decodeUnknownSync(OrchestrationV2ProviderThread);
const decodeOrchestrationV2ProviderCapabilities = Schema.decodeUnknownSync(
  OrchestrationV2ProviderCapabilities,
);

describe("orchestration V2 contracts", () => {
  it.each(["message-not-found", "limit-reached"] as const)(
    "preserves the %s message star rejection across RPC encoding",
    (messageStarReason) => {
      const codec = Schema.toCodecJson(OrchestrationV2DispatchCommandError);
      const error = new OrchestrationV2DispatchCommandError({
        commandId: CommandId.make("star"),
        commandType: "thread.message.star",
        message: "Command rejected",
        messageStarReason,
      });
      const encoded = Schema.encodeSync(codec)(error);
      expect(Schema.decodeSync(codec)(encoded).messageStarReason).toBe(messageStarReason);
    },
  );
  it("decodes thread event types from a newer server as skippable items", () => {
    const decodeWireItems = Schema.decodeUnknownSync(
      Schema.toCodecJson(Schema.Array(OrchestrationV2RpcSchemas.subscribeThread.output)),
    );
    const detached = (id: string, sequence: number) => ({
      kind: "event",
      sequence,
      event: {
        id,
        type: "provider-session.detached",
        threadId: "thread-1",
        occurredAt: DateTime.formatIso(now),
        payload: { providerSessionId: "provider-session-1", detachedAt: DateTime.formatIso(now) },
      },
    });

    const items = decodeWireItems([
      detached("event-1", 1),
      {
        kind: "event",
        sequence: 2,
        event: {
          id: "event-2",
          type: "run.from-a-future-server",
          threadId: "thread-1",
          occurredAt: DateTime.formatIso(now),
          payload: { runId: "run-1" },
        },
      },
      detached("event-3", 3),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["event", "unknown-event", "event"]);
    expect(items[1]).toEqual({
      kind: "unknown-event",
      sequence: 2,
      eventType: "run.from-a-future-server",
    });
    expect(() =>
      decodeWireItems([
        { ...detached("event-4", 4), event: { ...detached("event-4", 4).event, payload: {} } },
      ]),
    ).toThrow();
  });

  it("skips turn item types from a newer server in snapshots and turn-item events", () => {
    const decodeWireItems = Schema.decodeUnknownSync(
      Schema.toCodecJson(Schema.Array(OrchestrationV2RpcSchemas.subscribeThread.output)),
    );
    const decodeHistoryPage = Schema.decodeUnknownSync(
      Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
    );
    const item = (id: string, type: string, extra: Record<string, unknown>) => ({
      id,
      type,
      threadId: "thread-1",
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.formatIso(now),
      ...extra,
    });
    const known = item("item-known", "system_notice", { message: "Hello" });
    const future = item("item-future", "hologram", { beam: "ref-1" });
    const projected = (position: number, turnItem: { readonly id: string }) => ({
      position,
      visibility: "local",
      sourceThreadId: "thread-1",
      sourceItemId: turnItem.id,
      item: turnItem,
    });
    const projection = {
      thread: {
        createdBy: "user",
        creationSource: "web",
        id: "thread-1",
        projectId: "project-1",
        title: "Thread",
        providerInstanceId: "codex",
        modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
        forkedFrom: null,
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
        archivedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [future, known],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [projected(0, future), projected(1, known)],
      updatedAt: DateTime.formatIso(now),
    };
    const turnItemEvent = (sequence: number, payload: unknown) => ({
      kind: "event",
      sequence,
      event: {
        id: `event-${sequence}`,
        type: "turn-item.updated",
        threadId: "thread-1",
        occurredAt: DateTime.formatIso(now),
        payload,
      },
    });

    const [snapshot, futureEvent, knownEvent] = decodeWireItems([
      { kind: "snapshot", snapshotSequence: 1, projection },
      turnItemEvent(2, future),
      turnItemEvent(3, known),
    ]);

    expect(snapshot).toMatchObject({ kind: "snapshot" });
    if (snapshot?.kind !== "snapshot") throw new Error("expected a snapshot");
    expect(snapshot.projection.turnItems.map((turnItem) => turnItem.id)).toEqual(["item-known"]);
    expect(snapshot.projection.visibleTurnItems.map((row) => row.item.id)).toEqual(["item-known"]);
    // The same snapshot with an ID table: refs resolve before unknown items are skipped.
    const tabled = (turnItem: { readonly id: string }, ref: number) => ({ ...turnItem, id: ref });
    const [tabledSnapshot] = decodeWireItems([
      {
        kind: "snapshot",
        snapshotSequence: 1,
        projection: {
          ...projection,
          turnItems: [tabled(future, 0), tabled(known, 1)],
          visibleTurnItems: [
            { ...projected(0, future), sourceItemId: 0, item: tabled(future, 0) },
            { ...projected(1, known), sourceItemId: 1, item: tabled(known, 1) },
          ],
        },
        ids: ["item-future", "item-known"],
      },
    ]);
    expect(tabledSnapshot).toEqual(snapshot);
    expect(futureEvent).toEqual({
      kind: "unknown-event",
      sequence: 2,
      eventType: "turn-item.updated",
    });
    expect(knownEvent).toMatchObject({
      kind: "event",
      event: { type: "turn-item.updated", payload: { id: "item-known", type: "system_notice" } },
    });
    expect(
      decodeHistoryPage({
        snapshotSequence: 1,
        items: [projected(0, future), projected(1, known)],
        nextCursor: null,
        hasMoreHistory: false,
      }).items.map((row) => row.item.id),
    ).toEqual(["item-known"]);

    const broken = item("item-broken", "system_notice", {});
    expect(() => decodeWireItems([turnItemEvent(4, broken)])).toThrow();
    expect(() =>
      decodeWireItems([
        {
          kind: "snapshot",
          snapshotSequence: 1,
          projection: { ...projection, turnItems: [broken] },
        },
      ]),
    ).toThrow();
  });

  it("decodes persisted capability snapshots that predate runtimePolicy", () => {
    const legacyCapabilities = {
      sessions: {
        supportsMultipleProviderThreadsPerSession: false,
        supportsModelSwitchInSession: false,
        supportsProviderSwitchingViaHandoff: true,
        supportsRuntimeModeSwitchInSession: false,
        pendingRequestsSurviveRestart: false,
      },
      threads: {
        canCreateEmptyThread: true,
        canReadThreadSnapshot: false,
        canRollbackThread: true,
        canForkThread: false,
        canForkFromTurn: false,
        canForkFromSubagentThread: false,
        exposesNativeThreadId: true,
      },
      turns: {
        exposesNativeTurnId: false,
        emitsTurnStarted: true,
        emitsTurnCompleted: true,
        supportsInterrupt: true,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: true,
        supportsQueuedMessages: true,
        terminalStatusQuality: "strong",
      },
      streaming: {
        streamsAssistantText: true,
        streamsReasoning: true,
        streamsToolOutput: true,
        streamsPlanText: false,
        emitsMessageCompleted: true,
      },
      tools: {
        exposesToolItemIds: true,
        emitsToolStarted: true,
        emitsToolCompleted: true,
        emitsToolOutput: true,
        supportsMcpTools: false,
        supportsDynamicToolCallbacks: false,
      },
      approvals: {
        supportsCommandApproval: true,
        supportsFileReadApproval: true,
        supportsFileChangeApproval: true,
        supportsApplyPatchApproval: false,
        approvalsHaveNativeRequestIds: false,
        approvalCallbacksAreLiveOnly: true,
        approvalsCanOriginateFromSubagents: false,
      },
      planning: {
        emitsPlanUpdated: true,
        emitsTodoList: true,
        emitsProposedPlan: false,
        supportsStructuredQuestions: true,
        planDeltasHaveItemIds: false,
      },
      subagents: {
        supportsSubagents: false,
        exposesSubagentThreadIds: false,
        emitsSubagentLifecycle: false,
        canWaitForSubagents: false,
        canCloseSubagents: false,
        canForkSubagentThread: false,
      },
      context: {
        acceptsSystemContext: false,
        acceptsDeveloperContext: false,
        acceptsSyntheticUserContext: true,
        canGenerateSummaries: true,
        canConsumeHandoffSummaries: true,
        supportsDeltaHandoff: true,
        supportsFullThreadHandoff: true,
        maxRecommendedHandoffChars: null,
      },
      checkpointing: {
        appCanCheckpointFilesystem: true,
        supportsNestedCheckpointScopes: true,
        providerCanRollbackConversation: true,
        providerRollbackReturnsSnapshot: true,
        providerCanReadConversationSnapshot: false,
      },
      identity: {
        nativeThreadIds: "strong",
        nativeTurnIds: "weak",
        nativeItemIds: "weak",
        nativeRequestIds: "weak",
      },
    };

    const decoded = decodeOrchestrationV2ProviderCapabilities(legacyCapabilities);
    expect(decoded.runtimePolicy).toEqual({
      enforcement: "client-boundary",
      readOnlySandbox: false,
    });

    const explicit = decodeOrchestrationV2ProviderCapabilities({
      ...legacyCapabilities,
      runtimePolicy: { enforcement: "native" },
    });
    expect(explicit.runtimePolicy).toEqual({ enforcement: "native", readOnlySandbox: false });
  });

  it.each(["  indented prompt\n", "\n \t\n"])(
    "preserves workflow prompt and result %j in stored and wire JSON",
    (preview) => {
      const subagent = {
        ...decodeOrchestrationV2Subagent({
          id: "workflow-coordinator",
          threadId: "thread-1",
          runId: "run-1",
          parentNodeId: "node-root-1",
          origin: "provider_native",
          createdBy: "agent",
          driver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Run workflow",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }),
        workflow: {
          phases: [],
          agents: [
            {
              index: 1,
              label: "Member",
              state: "completed" as const,
              model: "claude-opus-5[1m]",
              effort: "xhigh",
              speed: "standard",
              prompt: preview,
              result: preview,
            },
          ],
        },
      };
      const { workflow, ...coordinator } = subagent;
      const incoming = { ...encodeOrchestrationV2SubagentJson(coordinator), workflow };
      for (const codec of [
        OrchestrationV2SubagentJson,
        Schema.toCodecJson(OrchestrationV2Subagent),
      ]) {
        const encode = Schema.encodeSync(codec);
        const decode = Schema.decodeUnknownSync(codec);
        const json: unknown = JSON.parse(JSON.stringify(encode(subagent)));
        expect(json).toMatchObject({
          workflow: { agents: [{ prompt: preview, result: preview }] },
        });
        expect(decode(json).workflow?.agents[0]).toMatchObject({
          prompt: preview,
          result: preview,
          model: "claude-opus-5[1m]",
          effort: "xhigh",
          speed: "standard",
        });
        expect(decode(incoming).workflow?.agents[0]).toMatchObject({
          prompt: preview,
          result: preview,
          model: "claude-opus-5[1m]",
          effort: "xhigh",
          speed: "standard",
        });
      }
    },
  );

  it.each([" leading.ts", "src/trailing.ts "])(
    "decodes the checkpoint file path %j exactly",
    (path) => {
      expect(
        decodeCheckpointFileSummary({ path, kind: "added", additions: 1, deletions: 0 }).path,
      ).toBe(path);
    },
  );

  it("decodes historical provider-thread JSON without pendingBackgroundTasks as empty roster", () => {
    const providerThread = decodeOrchestrationV2ProviderThreadJson({
      id: "provider-thread-1",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: "provider-session-1",
      appThreadId: "thread-1",
      ownerNodeId: null,
      nativeThreadRef: {
        driver: "claude",
        nativeId: "native-session-1",
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
    });

    expect(providerThread.pendingBackgroundTasks).toEqual([]);
    expect(providerThread.contextUsage).toBeNull();
    expect(providerThread.nativeMetadata).toBeNull();

    const runtimeThread = decodeOrchestrationV2ProviderThread({
      id: "provider-thread-2",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: null,
      appThreadId: "thread-2",
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(runtimeThread.pendingBackgroundTasks).toEqual([]);
    expect(runtimeThread.contextUsage).toBeNull();
    expect(runtimeThread.nativeMetadata).toBeNull();
  });
});

describe("thread open stats", () => {
  it("reads a thread whose open stats this build cannot read, without them", () => {
    const shell = {
      id: "thread-test",
      projectId: "project-test",
      title: "Thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: "thread-test", parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    };
    const decode = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson);
    const opens = { openedAt: 1, score: 1, picks: [{ query: "upl", at: 1 }] };
    expect(decode({ ...shell, opens }).opens).toEqual(opens);
    expect(decode({ ...shell, opens: { openedAt: "2026-10-01", score: 1 } }).opens).toBeNull();
  });
});

describe("background work kinds from older or newer servers", () => {
  const storedNotification = (source: unknown) => ({
    id: "notification",
    threadId: "parent",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-09-09T00:00:00.000Z",
    type: "notification",
    outcome: "completed",
    summary: "Background activity updated",
    source,
  });

  it("decodes notification sources stored before specific kinds existed", () => {
    const sourceOf = (source: unknown) => {
      const item = decodeOrchestrationV2TurnItemJson(storedNotification(source));
      return item.type === "notification" ? item.source : undefined;
    };
    expect(
      sourceOf({ kind: "background_task", nativeRef: { driver: "claude", nativeId: "task-1" } }),
    ).toEqual({ kind: "background_task" });
    expect(sourceOf({ kind: "background_command" })).toEqual({ kind: "command" });
    expect(sourceOf({ kind: "monitor" })).toEqual({ kind: "monitor" });
  });

  it("sends and stores sources that clients from before specific kinds still decode", () => {
    const PreSpecificKindsNotification = Schema.Struct({
      type: Schema.Literal("notification"),
      source: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("delegated_task"), taskIds: Schema.Array(NodeId) }),
        Schema.Struct({
          kind: Schema.Literals(["background_task", "background_command", "monitor"]),
          nativeRef: Schema.optional(Schema.Unknown),
        }),
      ]),
      outcome: Schema.Literals(["completed", "failed", "cancelled", "updated", "unknown"]),
      summary: Schema.String,
      detail: Schema.optional(Schema.String),
    });
    const decodePreSpecificKinds = Schema.decodeUnknownSync(PreSpecificKindsNotification);
    const sendOverWire = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2TurnItem));
    const cases = [
      [{ kind: "subagent", childThreadId: "child" }, { kind: "background_task" }],
      [{ kind: "subagent" }, { kind: "background_task" }],
      [{ kind: "command" }, { kind: "background_command" }],
      [{ kind: "monitor" }, { kind: "monitor" }],
      [{ kind: "background_task" }, { kind: "background_task" }],
      [
        { kind: "delegated_task", taskIds: ["task-1"], childThreadId: "child" },
        { kind: "delegated_task", taskIds: ["task-1"] },
      ],
    ] as const;
    for (const [source, preSpecificKindsSource] of cases) {
      const item = decodeOrchestrationV2TurnItemJson(storedNotification(source));
      for (const encoded of [encodeOrchestrationV2TurnItemJson(item), sendOverWire(item)]) {
        expect(decodePreSpecificKinds(encoded).source).toEqual(preSpecificKindsSource);
        expect(decodeOrchestrationV2TurnItemJson(encoded)).toEqual(item);
      }
      expect(item).toMatchObject({ source });
    }
  });

  it("decodes a notification source kind from a newer server as generic background work", () => {
    const item = decodeOrchestrationV2TurnItemJson(
      storedNotification({ kind: "workflow", workflowId: "wf-1" }),
    );
    expect(item).toMatchObject({ type: "notification", source: { kind: "background_task" } });
  });

  it("decodes rosters stored before kinds existed, and kinds from a newer server, as generic tasks", () => {
    const providerThread = decodeOrchestrationV2ProviderThreadJson({
      id: "provider-thread-1",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: null,
      appThreadId: "thread-1",
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
      pendingBackgroundTasks: [
        { taskId: "bg-1", description: "Background sleep", taskType: "local_bash" },
        { taskId: "bg-2" },
        { taskId: "bg-3", description: "Nightly", kind: "workflow", schedule: "0 3 * * *" },
        { taskId: "bg-4", description: "npm test", kind: "command" },
        { taskId: "bg-5", kind: "subagent", childThreadId: "thread-child" },
        { taskId: "bg-6", kind: "subagent", providerInstanceId: "claudeAgent" },
      ],
    });
    expect(providerThread.pendingBackgroundTasks).toEqual([
      { taskId: "bg-1", description: "Background sleep", kind: "background_task" },
      { taskId: "bg-2", kind: "background_task" },
      { taskId: "bg-3", description: "Nightly", kind: "background_task" },
      { taskId: "bg-4", description: "npm test", kind: "command" },
      { taskId: "bg-5", kind: "subagent", childThreadId: "thread-child" },
      { taskId: "bg-6", kind: "subagent", providerInstanceId: "claudeAgent" },
    ]);
    const encoded = encodeOrchestrationV2ProviderThreadJson(providerThread).pendingBackgroundTasks;
    expect(encoded).toEqual(providerThread.pendingBackgroundTasks);
    const decodePreKindsRoster = Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          taskId: TrimmedNonEmptyString,
          description: Schema.optional(TrimmedNonEmptyString),
          taskType: Schema.optional(TrimmedNonEmptyString),
        }),
      ),
    );
    expect(decodePreKindsRoster(encoded).map((task) => task.taskId)).toEqual([
      "bg-1",
      "bg-2",
      "bg-3",
      "bg-4",
      "bg-5",
      "bg-6",
    ]);
    expect(() =>
      decodeOrchestrationV2ProviderThreadJson({
        ...encodeOrchestrationV2ProviderThreadJson(providerThread),
        pendingBackgroundTasks: [{ taskId: "", kind: "command" }],
      }),
    ).toThrow();
  });

  it("defaults missing pinnedSystemInstructions to null and preserves pinned strings", () => {
    const legacy = decodeOrchestrationV2ProviderThreadJson({
      id: "provider-thread-legacy",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: null,
      appThreadId: "thread-1",
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
    });
    expect(legacy.pinnedSystemInstructions).toBeNull();

    const pin = { key: "pin-key-v1", text: "<runtime_info>Pinned v1 instructions</runtime_info>" };
    const pinned = decodeOrchestrationV2ProviderThread({
      ...legacy,
      pinnedSystemInstructions: pin,
    });
    expect(pinned.pinnedSystemInstructions).toEqual(pin);
    const roundTripped = decodeOrchestrationV2ProviderThreadJson(
      encodeOrchestrationV2ProviderThreadJson(pinned),
    );
    expect(roundTripped.pinnedSystemInstructions).toEqual(pin);
  });
});

describe("latestProviderTurnForAttempt", () => {
  it("returns the attempt's highest-ordinal turn, as a Codex goal run spans several", () => {
    const turns = [
      { id: "first", runAttemptId: RunAttemptId.make("goal-attempt"), ordinal: 3 },
      { id: "other", runAttemptId: RunAttemptId.make("other-attempt"), ordinal: 9 },
      { id: "last", runAttemptId: RunAttemptId.make("goal-attempt"), ordinal: 5 },
      { id: "subagent", runAttemptId: null, ordinal: 7 },
    ];
    expect(latestProviderTurnForAttempt(turns, RunAttemptId.make("goal-attempt"))?.id).toBe("last");
    expect(latestProviderTurnForAttempt(turns, null)).toBeUndefined();
  });
});

describe("repositoryRewindCheckpoint", () => {
  const run = RunId.make("run");
  // Runs 2 and 6 changed the repository; a rewind to run 3 already discarded what run 5 recorded.
  // Run 11's snapshot failed, run 12 left the repository alone, run 13 changed it.
  const checkpoints = [
    { ordinalWithinScope: 1, runId: null, status: "ready" },
    { ordinalWithinScope: 2, runId: run, status: "ready" },
    { ordinalWithinScope: 4, runId: null, status: "stale" },
    { ordinalWithinScope: 5, runId: run, status: "stale" },
    { ordinalWithinScope: 5, runId: null, status: "ready" },
    { ordinalWithinScope: 6, runId: run, status: "ready" },
    { ordinalWithinScope: 8, runId: null, status: "missing" },
    { ordinalWithinScope: 9, runId: run, status: "ready" },
    { ordinalWithinScope: 10, runId: null, status: "missing" },
    { ordinalWithinScope: 11, runId: run, status: "error" },
    { ordinalWithinScope: 12, runId: null, status: "ready" },
    { ordinalWithinScope: 13, runId: run, status: "ready" },
  ] as const;

  it.each([
    { target: 0, restores: 1, why: "the baseline before the first change" },
    { target: 2, restores: 2, why: "the target run's own checkpoint" },
    { target: 3, restores: 5, why: "the baseline before the next change, past stale records" },
    { target: 6, restores: 6, why: "the target run's own checkpoint" },
    { target: 7, restores: null, why: "nothing: the state before run 9 was never snapshotted" },
    { target: 10, restores: null, why: "nothing: run 11's failed snapshot hides what it changed" },
    {
      target: 11,
      restores: 12,
      why: "the baseline before the next change, its own snapshot failed",
    },
    { target: 14, restores: null, why: "nothing: no later run changed the repository" },
  ])("a rewind to run $target restores $why", ({ target, restores }) => {
    expect(repositoryRewindCheckpoint(checkpoints, target)?.ordinalWithinScope ?? null).toBe(
      restores,
    );
  });
});

describe("withMessageSenderNote", () => {
  const thread = {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("t"),
  } as const;
  it.each([
    [thread, "Hi", '[T3 Code: the agent in T3 thread "t" sent this message, not the user.]\n\nHi'],
    [thread, "", '[T3 Code: the agent in T3 thread "t" sent this message, not the user.]'],
    [thread, " /git/review staged", " /git/review staged"],
    [thread, "$deploy ship it", "$deploy ship it"],
    [
      thread,
      "$25 left",
      '[T3 Code: the agent in T3 thread "t" sent this message, not the user.]\n\n$25 left',
    ],
    [
      {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: EnvironmentId.make("e"),
          threadId: ThreadId.make("r"),
          title: "x",
        },
      },
      "Hi",
      '[T3 Code: the agent in T3 thread "r" on linked environment "e" sent this message, not the user.]\n\nHi',
    ],
    [
      { createdBy: "user", creationSource: "web", scheduledTaskId: ScheduledTaskId.make("s") },
      "Hi",
      '[T3 Code: scheduled task "s" sent this prompt, not the user typing in this chat.]\n\nHi',
    ],
    [
      { createdBy: "agent", creationSource: "mcp" },
      "Hi",
      "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nHi",
    ],
    [{ createdBy: "user", creationSource: "web" }, "Hi", "Hi"],
    [{ createdBy: "agent", creationSource: "server" }, "Hi", "Hi"],
  ] as const)("labels %j's message %j for the provider", (message, text, expected) => {
    expect(withMessageSenderNote(message, text)).toBe(expected);
  });
});
