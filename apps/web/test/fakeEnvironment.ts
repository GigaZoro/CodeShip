// An in-process environment for app render scenarios: a fetch stub for its HTTP API and a
// session that answers the shell, thread and config subscriptions from fixtures. Other RPCs
// stay pending so nothing retries on timers. Everything above the wire is the app's own.
import {
  type AssetCreateUrlResult,
  AuthStandardClientScopes,
  EnvironmentId,
  EventId,
  ExecutionEnvironmentDescriptor,
  MessageId,
  NodeId,
  OrchestrationV2DispatchCommandError,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadBoundedSnapshot,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ServerConfig,
  type ServerConfigStreamEvent,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  WsRpcGroup,
  type VcsBranchStatus,
  type VcsStatusStreamEvent,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationV2Command,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type TerminalMetadataStreamEvent,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import type {
  ConnectionAttemptError,
  ConnectionCatalogEntry,
  EnvironmentConnectionLease,
  RouteCheck,
} from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { APP_VERSION } from "~/branding";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { RpcSchema } from "effect/rpc";

export const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
export const PROJECT_ID = ProjectId.make("project-render");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

const descriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "Render scenarios",
  platform: { os: "linux", arch: "x64" },
  // A matching version, since a mismatch adds an update banner a typical user never sees.
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: true,
    sideChats: true,
    freshContext: true,
    vcsBranchStatus: true,
    fileAttachments: { maxUploadBytes: 10_000_000 },
  },
};
const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const readyProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
) => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-03-17T19:12:28.000Z",
  models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
});
export const CODEX_PROVIDER = readyProvider(CODEX, "codex", [
  { slug: "gpt-5.4", name: "GPT-5.4" },
  { slug: "gpt-5.5", name: "GPT-5.5" },
]);
export const CLAUDE_PROVIDER = {
  ...readyProvider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
  ]),
  slashCommands: [{ name: "compact" }],
};

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const encodeBoundedSnapshot = Schema.encodeSync(OrchestrationV2ThreadBoundedSnapshot);
const makeServerConfig = (
  providers: ReadonlyArray<unknown>,
  capabilities: {
    readonly issues?: boolean;
    readonly issueSummaries?: boolean;
    readonly monitoringPages?: boolean;
    readonly monitoringFixChats?: boolean;
    readonly monitoringFixChatHistory?: boolean;
  } = {},
): ServerConfig => ({
  ...decodeServerConfig({
    environment: {
      ...descriptor,
      capabilities: { ...descriptor.capabilities, issues: false, ...capabilities },
    },
    auth,
    cwd: "/workspace/render",
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  }),
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
});
let baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
// A server only leaves threads out of the shell when it serves their families.
const serverConfig = (): ServerConfig =>
  threads.some((thread) => thread.olderSettled)
    ? { ...baseServerConfig, shellThreadFamilies: true }
    : baseServerConfig;

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};

const base = (threadId: ThreadId, runId: RunId, id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
});

function userItem(threadId: ThreadId, runId: RunId, id: string, ordinal: number, text: string) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  } satisfies OrchestrationV2TurnItem;
}

export function assistantItem(
  threadId: ThreadId,
  runId: RunId,
  id: string,
  ordinal: number,
  text: string,
  streaming = false,
) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
    ...(streaming ? { status: "running" as const, completedAt: null } : {}),
  } satisfies OrchestrationV2TurnItem;
}

function run(
  threadId: ThreadId,
  id: RunId,
  ordinal: number,
  userMessageId: string,
  modelSelection: ModelSelection = MODEL,
) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: AT,
    startedAt: AT,
    completedAt: AT,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
}

export interface FakeThread {
  /** Makes this a side chat of that thread. */
  readonly sideChatOf?: ThreadId;
  /** Makes this a subagent the provider started under that thread, which takes no messages. */
  readonly providerSubagentOf?: ThreadId;
  /** Makes this an older settled thread the shell leaves out; only its family read returns it. */
  readonly olderSettled?: true;
  readonly id: ThreadId;
  readonly title: string;
  /** Defaults to `PROJECT_ID`; another one comes from `extraProjects`. */
  readonly projectId?: ProjectId;
  readonly worktreePath?: string;
  /** Defaults to `"main"`. */
  readonly branch?: string | null;
  /** Defaults to GPT-5.4 on Codex. */
  readonly modelSelection?: ModelSelection;
  /** The first is the thread's active provider thread. */
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerSessions?: ReadonlyArray<OrchestrationV2ProviderSession>;
  readonly issues?: OrchestrationV2ThreadShell["issues"];
  readonly pullRequests?: OrchestrationV2ThreadShell["pullRequests"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runtimeRequests?: OrchestrationV2ThreadProjection["runtimeRequests"];
  readonly updatedAt?: DateTime.Utc;
}

const DEFAULT_FAKE_PROVIDER_CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: true,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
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
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "none",
    nativeTurnIds: "none",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
  runtimePolicy: {
    enforcement: "client-boundary",
    readOnlySandbox: false,
  },
};

export function providerSessionWithExtensions(
  id: string,
  extensionStatuses: ReadonlyArray<{ readonly key: string; readonly text: string }>,
): OrchestrationV2ProviderSession {
  return {
    id: ProviderSessionId.make(id),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: MODEL.instanceId,
    status: "ready",
    cwd: project.workspaceRoot,
    model: MODEL.model,
    capabilities: DEFAULT_FAKE_PROVIDER_CAPABILITIES,
    extensionStatuses: [...extensionStatuses],
    createdAt: AT,
    updatedAt: AT,
    lastError: null,
  };
}

/** A thread of `turns` user prompts, each answered in markdown with a list and inline code. */
export function threadWithHistory(
  name: string,
  turns: number,
  modelSelection: ModelSelection = MODEL,
): FakeThread {
  const id = ThreadId.make(name);
  const runs: OrchestrationV2Run[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const runId = RunId.make(`${name}-run-${turn}`);
    runs.push(run(id, runId, turn + 1, `${name}-user-${turn}`, modelSelection));
    items.push(
      userItem(id, runId, `${name}-user-${turn}`, turn * 2, `${name}: question ${turn}`),
      assistantItem(
        id,
        runId,
        `${name}-assistant-${turn}`,
        turn * 2 + 1,
        `Answer ${turn} for ${name}.\n\n- checked \`Sidebar.tsx\`\n- ran the tests\n\n` +
          "The width is now `clamp(next, MIN_WIDTH, MAX_WIDTH)`, so the layout no longer jumps.",
      ),
    );
  }
  return { id, title: `Thread ${name}`, modelSelection, runs, items };
}

/** A request the agent waits on. Without a timeline item of its own, an approval has no row. */
export function pendingRequest(
  name: string,
  kind: OrchestrationV2RuntimeRequest["kind"],
  responseCapability: OrchestrationV2RuntimeRequest["responseCapability"],
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(`${name}-request`),
    nodeId: NodeId.make(`${name}-node`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind,
    status: "pending",
    responseCapability,
    createdAt: AT,
    resolvedAt: null,
  };
}

/** A one-turn thread whose agent waits on an answer to one question. */
export function threadWithQuestion(name: string, question: string): FakeThread {
  const thread = threadWithHistory(name, 1);
  const request = pendingRequest(name, "user_input", { type: "message" });
  return {
    ...thread,
    items: [
      ...thread.items,
      {
        ...base(thread.id, RunId.make(`${name}-run-0`), `${name}-question`, 2),
        type: "user_input_request",
        requestId: request.id,
        responseMode: "message",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question,
            required: true,
            allowCustomAnswer: false,
            options: [{ label: "Continue", value: "continue", description: "Resume work" }],
          },
        ],
      },
    ],
    runtimeRequests: [request],
  };
}

/** A thread with an actively running turn in progress. */
export function threadWorking(
  name: string,
  turns = 1,
  options?: { readonly updatedAt?: DateTime.Utc },
): FakeThread {
  const updatedAt = options?.updatedAt ?? AT;
  const history = threadWithHistory(name, turns);
  const runId = RunId.make(`${name}-run-live`);
  const activeRun: OrchestrationV2Run = {
    ...run(history.id, runId, turns + 1, `${name}-user-live`),
    status: "running",
    startedAt: updatedAt,
    completedAt: null,
  };
  return {
    ...history,
    updatedAt,
    runs: [...history.runs, activeRun],
    items: [
      ...history.items,
      userItem(history.id, runId, `${name}-user-live`, turns * 2, `Continue work on ${name}`),
      assistantItem(
        history.id,
        runId,
        `${name}-assistant-live`,
        turns * 2 + 1,
        `Working on ${name}…`,
        true,
      ),
    ],
  };
}

/** A thread whose latest run failed with a visible error. */
export function threadFailed(name: string, errorMessage: string, turns = 1): FakeThread {
  const history = threadWithHistory(name, turns);
  const runId = RunId.make(`${name}-run-failed`);
  const failedRun: OrchestrationV2Run = {
    ...run(history.id, runId, turns + 1, `${name}-user-failed`),
    status: "failed",
  };
  return {
    ...history,
    runs: [...history.runs, failedRun],
    items: [
      ...history.items,
      userItem(history.id, runId, `${name}-user-failed`, turns * 2, `Run checks for ${name}`),
      {
        ...base(history.id, runId, `${name}-error`, turns * 2 + 1),
        status: "failed",
        type: "error",
        failure: {
          class: "provider_error",
          message: errorMessage,
          code: null,
          retryable: true,
        },
      },
    ],
  };
}

const parentOf = (thread: FakeThread) => thread.sideChatOf ?? thread.providerSubagentOf;

function shellOf(thread: FakeThread): OrchestrationV2ThreadShell {
  const latest = thread.runs.at(-1);
  const modelSelection = thread.modelSelection ?? MODEL;
  const updatedAt = thread.updatedAt ?? AT;
  const isLiveStatus =
    latest !== undefined &&
    (latest.status === "preparing" ||
      latest.status === "starting" ||
      latest.status === "running" ||
      latest.status === "waiting");
  const isFailed = latest?.status === "failed";
  const failureItem = isFailed
    ? thread.items.findLast(
        (item): item is Extract<OrchestrationV2TurnItem, { type: "error" }> =>
          item.type === "error" && item.status === "failed" && item.runId === latest.id,
      )
    : undefined;
  const pendingRequest =
    thread.runtimeRequests?.find((request) => request.status === "pending") ?? null;
  const lastAssistant = thread.items.findLast(
    (item): item is Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> =>
      item.type === "assistant_message",
  );
  return {
    id: thread.id,
    projectId: thread.projectId ?? PROJECT_ID,
    title: thread.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: thread.branch === undefined ? "main" : thread.branch,
    worktreePath: thread.worktreePath ?? null,
    activeProviderThreadId: thread.providerThreads?.[0]?.id ?? null,
    ...(thread.issues === undefined ? {} : { issues: thread.issues }),
    ...(thread.pullRequests === undefined ? {} : { pullRequests: thread.pullRequests }),
    lineage: {
      rootThreadId: parentOf(thread) ?? thread.id,
      parentThreadId: parentOf(thread) ?? null,
      relationshipToParent: thread.providerSubagentOf ? "subagent" : null,
      ...(thread.sideChatOf ? { sideChat: true } : {}),
    },
    forkedFrom: null,
    createdBy: thread.providerSubagentOf ? "agent" : "user",
    creationSource: thread.providerSubagentOf ? "provider" : "web",
    latestRunId: latest?.id ?? null,
    activeRunId: isLiveStatus ? latest.id : null,
    ...(isLiveStatus
      ? {
          activityRunStatus: latest.status,
          activityRunStartedAt: latest.startedAt,
        }
      : {}),
    // Idle reads as waiting on the user, which shows a per-second duration in the sidebar.
    status: latest ? latest.status : "idle",
    ...(isFailed
      ? {
          lastError: failureItem?.failure.message ?? "Run failed",
          lastErrorClass: failureItem?.failure.class ?? "provider_error",
        }
      : {}),
    pendingRuntimeRequest: pendingRequest
      ? {
          id: pendingRequest.id,
          kind: pendingRequest.kind,
          createdAt: pendingRequest.createdAt,
        }
      : null,
    latestVisibleMessage: lastAssistant
      ? {
          id: lastAssistant.messageId,
          role: "assistant",
          text: lastAssistant.text,
          updatedAt,
        }
      : null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: thread.items.length,
    visibleItemCount: thread.items.length,
    createdAt: AT,
    updatedAt,
    archivedAt: null,
    settledOverride: thread.olderSettled ? "settled" : null,
    settledAt: thread.olderSettled ? AT : null,
    lastVisitedAt: AT,
    deletedAt: null,
  };
}

function projectionOf(thread: FakeThread): OrchestrationV2ThreadProjection {
  const shell = shellOf(thread);
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = thread.items.map(
    (item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: thread.id,
      sourceItemId: item.id,
      item,
    }),
  );
  return {
    thread: {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: AT,
      updatedAt: shell.updatedAt,
      archivedAt: null,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: AT,
      deletedAt: null,
    },
    runs: [...thread.runs],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [...(thread.providerSessions ?? [])],
    providerThreads: [...(thread.providerThreads ?? [])],
    providerTurns: [],
    runtimeRequests: [...(thread.runtimeRequests ?? [])],
    messages: [],
    plans: [],
    turnItems: [...thread.items],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: shell.updatedAt,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Keyed by thread id: a live thread subscription's queue, for pushing events to it.
const threadSubscribers = new Map<string, Queue.Queue<OrchestrationV2ThreadStreamItem>>();
let terminalMetadataSubscriber: Queue.Queue<TerminalMetadataStreamEvent> | null = null;
let shellSubscriber: Queue.Queue<OrchestrationV2ShellStreamItem> | null = null;
let threads: ReadonlyArray<FakeThread> = [];
let dispatched: OrchestrationV2Command[] = [];
let acceptCommands = false;
let projects: ReadonlyArray<OrchestrationProjectShell> = [project];
let holdCommand: (command: OrchestrationV2Command) => boolean = () => false;
let holdThreadSync = false;
let pendingDispatches: Array<{
  readonly command: OrchestrationV2Command;
  readonly reply: Deferred.Deferred<never, OrchestrationV2DispatchCommandError>;
}> = [];
let pendingAssetUrls: Array<Deferred.Deferred<AssetCreateUrlResult>> = [];
let sequence = 1;
const vcsStatusSubscribers = new Set<Queue.Queue<VcsStatusStreamEvent>>();
const vcsBranchSubscribers = new Set<Queue.Queue<VcsBranchStatus>>();
let initialVcsSnapshot: VcsStatusStreamEvent | null = null;
let vcsStatusPushed = false;
let lastVcsBranch: VcsBranchStatus | null = null;
const EMPTY_VCS_SNAPSHOT: VcsStatusStreamEvent = {
  _tag: "snapshot",
  local: {
    isRepo: false,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  },
  remote: null,
};
const branchFromVcsEvent = (event: VcsStatusStreamEvent): VcsBranchStatus | null =>
  event._tag === "remoteUpdated"
    ? null
    : { refName: event.local.refName, isRepo: event.local.isRepo };
const pushVcsBranch = (event: VcsStatusStreamEvent) => {
  const next = branchFromVcsEvent(event);
  if (next === null) return;
  if (lastVcsBranch?.refName === next.refName && lastVcsBranch.isRepo === next.isRepo) return;
  lastVcsBranch = next;
  for (const queue of vcsBranchSubscribers) Queue.offerUnsafe(queue, next);
};
const serverConfigSubscribers = new Set<Queue.Queue<ServerConfigStreamEvent>>();

const subscribeServerConfigStream = () =>
  subscribe<ServerConfigStreamEvent>(
    [{ version: 1 as const, type: "snapshot" as const, config: serverConfig() }],
    (queue) => {
      serverConfigSubscribers.add(queue);
      return () => {
        serverConfigSubscribers.delete(queue);
      };
    },
  );

const pushServerConfigSnapshot = () => {
  const snapshot: ServerConfigStreamEvent = {
    version: 1,
    type: "snapshot",
    config: serverConfig(),
  };
  for (const queue of serverConfigSubscribers) {
    Queue.offerUnsafe(queue, snapshot);
  }
};

const subscribe = <A>(first: ReadonlyArray<A>, register?: (queue: Queue.Queue<A>) => () => void) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<A>();
      yield* Queue.offerAll(queue, first);
      if (register) {
        const unregister = register(queue);
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
      }
      return Stream.fromQueue(queue);
    }),
  );

const handlers: Record<string, (input: never) => unknown> = {
  // Recorded, and accepted only when the scenario asks, since a pending command holds every
  // later command on its thread. Accepted commands' events never arrive.
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
    Effect.suspend(() => {
      dispatched.push(command);
      if (acceptCommands && !holdCommand(command)) {
        if (command.type !== "thread.fork" || !command.sideChat || shellSubscriber === null)
          return Effect.succeed({ sequence: sequence + 1 });
        const fork: FakeThread = {
          id: command.targetThreadId,
          title: command.title ?? "Side chat",
          sideChatOf: command.sourceThreadId,
          runs: [],
          items: [],
        };
        threads = [...threads, fork];
        sequence += 1;
        return Queue.offer(shellSubscriber, {
          kind: "thread.updated",
          sequence,
          location: "active",
          thread: shellOf(fork),
        }).pipe(Effect.as({ sequence }));
      }
      const reply = Deferred.makeUnsafe<never, OrchestrationV2DispatchCommandError>();
      pendingDispatches.push({ command, reply });
      return Deferred.await(reply);
    }),
  // Held like any other unanswered call, until `answerAssetUrls`.
  [WS_METHODS.assetsCreateUrl]: () =>
    Effect.suspend(() => {
      const reply = Deferred.makeUnsafe<AssetCreateUrlResult>();
      pendingAssetUrls.push(reply);
      return Deferred.await(reply);
    }),
  [WS_METHODS.subscribeTerminalMetadata]: () =>
    subscribe<TerminalMetadataStreamEvent>([{ type: "snapshot", terminals: [] }], (queue) => {
      terminalMetadataSubscriber = queue;
      return () => {
        if (terminalMetadataSubscriber === queue) terminalMetadataSubscriber = null;
      };
    }),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
    subscribe<OrchestrationV2ShellStreamItem>(
      [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 1,
            snapshotSequence: sequence,
            projects,
            threads: threads.filter((thread) => !thread.olderSettled).map(shellOf),
            archivedThreads: [],
          },
        },
        { kind: "synchronized" },
      ],
      (queue) => {
        shellSubscriber = queue;
        return () => {
          if (shellSubscriber === queue) shellSubscriber = null;
        };
      },
    ),
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly threadId: ThreadId }) => {
    const thread = threads.find((candidate) => candidate.id === input.threadId);
    if (!thread) return Stream.never;
    return subscribe<OrchestrationV2ThreadStreamItem>(
      holdThreadSync
        ? []
        : [
            { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
            { kind: "synchronized" },
          ],
      (queue) => {
        threadSubscribers.set(thread.id, queue);

        // A replaced subscription closes after its successor registers.
        return () => {
          if (threadSubscribers.get(thread.id) === queue) threadSubscribers.delete(thread.id);
        };
      },
    );
  },
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { readonly threadId: ThreadId }) => {
    const rootOf = (thread: FakeThread) => parentOf(thread) ?? thread.id;
    const requested = threads.find((candidate) => candidate.id === input.threadId);
    return Effect.succeed({
      snapshotSequence: sequence,
      threads: requested
        ? threads.filter((thread) => rootOf(thread) === rootOf(requested)).map(shellOf)
        : [],
    });
  },
  [WS_METHODS.subscribeVcsStatus]: () => {
    if (initialVcsSnapshot !== null) vcsStatusPushed = true;
    return subscribe<VcsStatusStreamEvent>(
      initialVcsSnapshot ? [initialVcsSnapshot] : [],
      (queue) => {
        vcsStatusSubscribers.add(queue);
        return () => {
          vcsStatusSubscribers.delete(queue);
        };
      },
    );
  },
  [WS_METHODS.subscribeVcsBranch]: () => {
    const initialBranch = initialVcsSnapshot ? branchFromVcsEvent(initialVcsSnapshot) : null;
    if (initialBranch !== null) {
      vcsStatusPushed = true;
      lastVcsBranch = initialBranch;
    }
    return subscribe<VcsBranchStatus>(initialBranch ? [initialBranch] : [], (queue) => {
      vcsBranchSubscribers.add(queue);
      return () => {
        vcsBranchSubscribers.delete(queue);
      };
    });
  },
  [WS_METHODS.subscribeServerConfig]: subscribeServerConfigStream,
};

// Unanswered calls stay pending, like a server that has not replied yet.
const client = new Proxy(handlers, {
  get: (target, method: string) =>
    target[method] ??
    (() => {
      const rpc = WsRpcGroup.requests.get(method);
      return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
    }),
});

let connectionLost = Deferred.makeUnsafe<never, ConnectionAttemptError>();
/** Set while the machine is away; a reconnect waits for it. */
let machineBack: Deferred.Deferred<void> | null = null;

const session: EnvironmentConnectionLease["session"] = {
  client: client as unknown as WsRpcProtocolClient,
  initialConfig: Effect.sync(serverConfig),
  subscribeServerConfig: subscribeServerConfigStream,
  ready: Effect.void,
  probe: Effect.void,
  inboundFrames: Effect.succeed(0),
  closed: Effect.suspend(() => Deferred.await(connectionLost)),
};

/** Stands in for client-runtime's ConnectionDriver: every connection opens the session above. */
export const fakeDriver = {
  connect: (
    entry: ConnectionCatalogEntry,
  ): Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope> =>
    Effect.suspend(() => (machineBack ? Deferred.await(machineBack) : Effect.void)).pipe(
      Effect.as({
        prepared: {
          environmentId: ENVIRONMENT_ID,
          label: descriptor.label,
          httpBaseUrl: window.location.origin,
          socketUrl: window.location.origin.replace(/^http/, "ws"),
          httpAuthorization: null,
          target: entry.target,
        },
        session,
        refusedRouteIds: [],
      }),
    ),
  preflight: () => Effect.succeed(true),
  checkHost: () => Effect.succeed<RouteCheck>("unchecked"),
};
export type FakeDriver = typeof fakeDriver;

const realFetch = globalThis.fetch;
const encodedDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor)(
  Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor)(descriptor),
);

/** Serves the environment's HTTP API and these threads until disposed. */
export function installFakeEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options?: {
    readonly acceptCommands?: boolean;
    readonly keybindings?: ResolvedKeybindingsConfig;
    readonly extraProjects?: ReadonlyArray<
      Pick<OrchestrationProjectShell, "id" | "title" | "orderKey">
    >;
    /** Commands left unanswered even when accepting, until `rejectPendingCommand`. */
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
    readonly providers?: ReadonlyArray<unknown>;
    /** Advertises Monitoring; a test answers its RPCs with `answerRpc`. */
    readonly monitoring?: boolean;
    /** Threads show their messages but stay syncing until `emitThreadSynchronized`. */
    readonly holdThreadSync?: boolean;
    /** Delivered immediately when the app subscribes to VCS status. */
    readonly vcsSnapshot?: VcsStatusStreamEvent;
  },
): Disposable {
  threads = fixtures;
  initialVcsSnapshot = options?.vcsSnapshot ?? null;
  holdThreadSync = options?.holdThreadSync === true;
  baseServerConfig = {
    ...makeServerConfig(options?.providers ?? [CODEX_PROVIDER], {
      issues: fixtures.some((thread) => (thread.issues?.length ?? 0) > 0),
      issueSummaries: true,
      monitoringPages: options?.monitoring === true,
      monitoringFixChats: options?.monitoring === true,
      monitoringFixChatHistory: options?.monitoring === true,
    }),
    keybindings: options?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
    // The client holds a socket snapshot back until the sync ends, but shows an HTTP one at once.
    threadSnapshotPagination: !holdThreadSync,
  };
  pushServerConfigSnapshot();
  dispatched = [];
  acceptCommands = options?.acceptCommands === true;
  projects = [
    project,
    ...(options?.extraProjects ?? []).map((extra) => ({
      ...project,
      ...extra,
      workspaceRoot: `/workspace/${extra.title}`,
    })),
  ];
  holdCommand = options?.holdCommand ?? (() => false);
  if (shellSubscriber !== null) {
    sequence += 1;
    Queue.offerUnsafe(shellSubscriber, {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: sequence,
        projects,
        threads: threads.filter((thread) => !thread.olderSettled).map(shellOf),
        archivedThreads: [],
      },
    });
    Queue.offerUnsafe(shellSubscriber, { kind: "synchronized" });
  }
  if (vcsStatusSubscribers.size > 0 || vcsBranchSubscribers.size > 0) {
    if (initialVcsSnapshot !== null) {
      vcsStatusPushed = true;
      for (const queue of vcsStatusSubscribers) Queue.offerUnsafe(queue, initialVcsSnapshot);
      pushVcsBranch(initialVcsSnapshot);
    } else if (vcsStatusPushed) {
      vcsStatusPushed = false;
      for (const queue of vcsStatusSubscribers) Queue.offerUnsafe(queue, EMPTY_VCS_SNAPSHOT);
      pushVcsBranch(EMPTY_VCS_SNAPSHOT);
      lastVcsBranch = null;
    }
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin) return realFetch(input, init);
    if (url.pathname === "/.well-known/t3/environment") return json(encodedDescriptor);
    if (url.pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth,
        scopes: AuthStandardClientScopes,
        sessionMethod: "browser-session-cookie",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    const heldThread = holdThreadSync
      ? threads.find(({ id }) => url.pathname === `/api/orchestration/threads/${id}/bounded`)
      : undefined;
    if (heldThread) {
      return json(
        encodeBoundedSnapshot({
          snapshotSequence: sequence,
          projection: projectionOf(heldThread),
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        }),
      );
    }
    // Snapshot endpoints fall back to the socket, which serves the same fixtures.
    if (/^\/(api|oauth|\.well-known)\//.test(url.pathname)) return json({}, 404);
    return realFetch(input, init);
  };
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = realFetch;
      threads = [];
      initialVcsSnapshot = null;
      if (vcsStatusPushed && (vcsStatusSubscribers.size > 0 || vcsBranchSubscribers.size > 0)) {
        vcsStatusPushed = false;
        for (const queue of vcsStatusSubscribers) Queue.offerUnsafe(queue, EMPTY_VCS_SNAPSHOT);
        pushVcsBranch(EMPTY_VCS_SNAPSHOT);
      }
      lastVcsBranch = null;
      baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
      pushServerConfigSnapshot();
      dispatched = [];
      acceptCommands = false;
      projects = [project];
      holdCommand = () => false;
      holdThreadSync = false;
      pendingDispatches = [];
      pendingAssetUrls = [];
    },
  };
}

/** Answers the oldest unanswered command with the server's rejection. */
export async function rejectPendingCommand(message: string): Promise<void> {
  const pending = pendingDispatches.shift();
  if (!pending) throw new Error("No pending command");
  await Effect.runPromise(
    Deferred.fail(
      pending.reply,
      new OrchestrationV2DispatchCommandError({
        commandId: pending.command.commandId,
        commandType: pending.command.type,
        message,
      }),
    ),
  );
}

export function hasPendingAssetUrl(): boolean {
  return pendingAssetUrls.length > 0;
}

/** Answers every held asset URL request, as a server that still has the file. */
export async function answerAssetUrls(): Promise<void> {
  const replies = pendingAssetUrls;
  pendingAssetUrls = [];
  for (const reply of replies) {
    await Effect.runPromise(
      Deferred.succeed(reply, { relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
    );
  }
}

/** Drops the connection to the machine, which is back once this is disposed. */
export async function loseConnection(): Promise<Disposable> {
  // Imported late: this module stands in for a part of that one while it loads.
  const { ConnectionTransientError } = await import("@t3tools/client-runtime/connection");
  const back = Deferred.makeUnsafe<void>();
  machineBack = back;
  Effect.runSync(
    Deferred.fail(
      connectionLost,
      new ConnectionTransientError({ reason: "transport", detail: "The machine went to sleep." }),
    ),
  );
  return {
    [Symbol.dispose]: () => {
      connectionLost = Deferred.makeUnsafe();
      machineBack = null;
      Effect.runSync(Deferred.succeed(back, undefined));
      // Returning to the page reconnects at once. Without it every outage in a test file waits
      // twice as long as the one before, and the next test starts without a connection.
      document.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

/** Commands the app dispatched to the environment, oldest first. */
export function dispatchedCommands(): ReadonlyArray<OrchestrationV2Command> {
  return dispatched;
}

type ThreadEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>["event"];

/** Answers one RPC method with `handler` until disposed. */
export function answerRpc(method: string, handler: (input: never) => unknown): Disposable {
  const previous = handlers[method];
  handlers[method] = handler;
  return {
    [Symbol.dispose]: () => {
      if (previous) handlers[method] = previous;
      else delete handlers[method];
    },
  };
}

/** Delivers one domain event, such as a run or turn-item update, to the thread's subscription. */
export async function emitThreadEvent(
  threadId: ThreadId,
  event: Pick<ThreadEvent, "type" | "payload">,
): Promise<void> {
  const queue = threadSubscribers.get(threadId);
  if (!queue) throw new Error(`No live subscription for ${threadId}`);
  sequence += 1;
  await Effect.runPromise(
    Queue.offer(queue, {
      kind: "event",
      sequence,
      event: { ...event, id: EventId.make(`event-${sequence}`), threadId, occurredAt: AT },
    } as OrchestrationV2ThreadStreamItem),
  );
}

/** Ends the sync `holdThreadSync` held open. */
export async function emitThreadSynchronized(threadId: ThreadId): Promise<void> {
  const queue = threadSubscribers.get(threadId);
  if (!queue) throw new Error(`No live subscription for ${threadId}`);
  await Effect.runPromise(Queue.offer(queue, { kind: "synchronized" }));
}

export async function emitTerminalMetadata(event: TerminalMetadataStreamEvent): Promise<void> {
  if (terminalMetadataSubscriber === null) throw new Error("No terminal metadata subscription");
  await Effect.runPromise(Queue.offer(terminalMetadataSubscriber, event));
}

/** Whether the app holds a live subscription to the thread, so events reach it. */
export function isThreadSubscribed(threadId: ThreadId): boolean {
  return threadSubscribers.has(threadId);
}

export function runningRun(threadId: ThreadId, id: string, ordinal: number, userMessageId: string) {
  return {
    ...run(threadId, RunId.make(id), ordinal, userMessageId),
    status: "running" as const,
    completedAt: null,
  };
}

export { userItem };

export async function emitVcsStatus(event: VcsStatusStreamEvent): Promise<void> {
  if (vcsStatusSubscribers.size === 0) throw new Error("No VCS status subscription");
  vcsStatusPushed = true;
  pushVcsBranch(event);
  await Effect.runPromise(
    Effect.forEach(vcsStatusSubscribers, (queue) => Queue.offer(queue, event), { discard: true }),
  );
}

/** Updates one active thread in the fake shell and delivers a `thread.updated` delta. */
export async function emitShellThreadUpdated(thread: FakeThread): Promise<void> {
  if (shellSubscriber === null) throw new Error("No shell subscription");
  const index = threads.findIndex((existing) => existing.id === thread.id);
  threads =
    index === -1
      ? [...threads, thread]
      : threads.map((existing, existingIndex) => (existingIndex === index ? thread : existing));
  sequence += 1;
  await Effect.runPromise(
    Queue.offer(shellSubscriber, {
      kind: "thread.updated",
      sequence,
      location: "active",
      thread: shellOf(thread),
    }),
  );
}
