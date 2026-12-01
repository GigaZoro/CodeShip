import { withWorkspaceProcessStart } from "../workspace/workspaceLease.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  ProviderSessionId,
  ThreadId,
  type ProviderThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderSession,
  type OrchestrationV2ReviewAssignment,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ReviewAssignmentRegistry from "../mcp/ReviewAssignmentRegistry.ts";
import { RESTRICTED_REVIEW_DRIVERS } from "../mcp/ReviewAssignmentRegistry.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as SessionHostService from "../sessionHost/SessionHostService.ts";
import { UpdateShutdownState } from "../cloud/updateHandoff.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  type BackgroundWorkStop,
  cancelledRosterTaskWork,
  isAwaitedWork,
  isSettledRun,
  lostBackgroundWorkRecord,
  lostWorkRecordRun,
} from "./RestartBackgroundNote.ts";
import { endDeadNativeSubagent } from "@t3tools/provider-core/server/subagentProjection";

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
export const PROVIDER_INTERRUPT_TIMEOUT_MS = 15 * 1000;

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
const WORKING_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export const ProviderSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type ProviderSessionReleaseReason = typeof ProviderSessionReleaseReason.Type;

export class ProviderSessionOpenError extends Schema.TaggedError<ProviderSessionOpenError>()(
  "ProviderSessionOpenError",
  {
    instanceId: ProviderInstanceId,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open provider instance ${this.instanceId} session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionLookupError extends Schema.TaggedError<ProviderSessionLookupError>()(
  "ProviderSessionLookupError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to look up provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionCloseError extends Schema.TaggedError<ProviderSessionCloseError>()(
  "ProviderSessionCloseError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionReleaseError extends Schema.TaggedError<ProviderSessionReleaseError>()(
  "ProviderSessionReleaseError",
  {
    providerSessionId: ProviderSessionId,
    reason: ProviderSessionReleaseReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to release provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionDetachDrainError extends Schema.TaggedError<ProviderSessionDetachDrainError>()(
  "ProviderSessionDetachDrainError",
  { providerSessionId: ProviderSessionId },
) {
  override get message(): string {
    return `Output held for provider session ${this.providerSessionId} could not be stored before it detached.`;
  }
}

export class ProviderSessionActivityError extends Schema.TaggedError<ProviderSessionActivityError>()(
  "ProviderSessionActivityError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.providerSessionId}.`;
  }
}

export const ProviderSessionManagerV2Error = Schema.Union([
  ProviderSessionOpenError,
  ProviderWorkspaceMissingError,
  ProviderSessionLookupError,
  ProviderSessionCloseError,
  ProviderSessionReleaseError,
  ProviderSessionActivityError,
]);
export type ProviderSessionManagerV2Error = typeof ProviderSessionManagerV2Error.Type;

export interface ProviderSessionManagerV2Shape {
  readonly shutdown: Effect.Effect<void>;
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly resumeFromSession?: OrchestrationV2ProviderSession;
    readonly initialNativeThreadId?: string;
    readonly initialProviderItemIdentityVersion?: 2;
    readonly initialPinnedSystemInstructions?: ProviderAdapter.ProviderAdapterV2OpenSessionInput["initialPinnedSystemInstructions"];
    /** Take over the process a session host kept running through a planned update. */
    readonly adoptRunningProcess?: true;
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ProviderSessionManagerV2Error
  >;
  readonly get: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<
    Option.Option<ProviderAdapter.ProviderAdapterV2SessionRuntime>,
    ProviderSessionManagerV2Error
  >;
  readonly reserveIdleCredentialBinding: (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    options?: { readonly requireDisconnected?: boolean },
  ) => Effect.Effect<boolean, never, Scope.Scope>;
  readonly occupiedWorkspaces: Effect.Effect<ReadonlyArray<string>>;
  readonly isLive: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  readonly close: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly closeInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly release: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly detach: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    readonly revokeMcpCredential?: boolean;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Releases the session unless, at the moment of removal, a turn of a provider thread outside
   * `ownProviderThreadIds` is busy on it. Checked atomically with turn starts. Succeeds with
   * whether it was released.
   */
  readonly releaseUnlessBusy: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Releases the session as failed when its runtime sent no event for `silentForMs`, checked
   * atomically with its removal. Succeeds with whether it was released.
   */
  readonly releaseIfSilent: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly silentForMs: number;
    readonly detail: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Other threads with a run or background work on this session's shared process; empty when
   * it serves one thread.
   */
  readonly otherWorkingThreads: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ThreadId>>;
  /**
   * Lets a session host keep this session's process through a planned update. Undefined when no
   * session uses the process or its runtime cannot drain, so the process is stopped instead.
   */
  readonly prepareDetachForUpdate: (
    providerSessionId: string,
  ) => Effect.Effect<SessionDetachPreparation | undefined>;
}

export interface SessionDetachPreparation {
  /** Every thread the process serves. */
  readonly threadIds: ReadonlyArray<ThreadId>;
  /** Completes once every event from output the session already got is persisted. */
  readonly drain: Effect.Effect<void, ProviderSessionDetachDrainError>;
}

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("t3/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

interface LiveSessionEntry {
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly loadedProviderThreadKeyByThread: ReadonlyMap<ThreadId, string>;
  /** Scope revocation to recorded credential ids so superseded sessions cannot revoke replacements opened before detach. */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  readonly supportsMultipleProviderThreads: boolean;
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly exposedRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly eventSubscribers: Ref.Ref<
    ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
  >;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  readonly idleGeneration: number;
  readonly busyTurns: ReadonlySet<string>;
  readonly idleFiber: Fiber.Fiber<void, never> | null;
  readonly pinnedSinceMs: number | null;
  readonly idleThreadUnloads: ReadonlyMap<ThreadId, IdleThreadUnload>;
  /** When the runtime opened or last sent an event, command output included. */
  readonly lastProviderEventAtMs: Ref.Ref<number>;
  /** A process taken over after a planned update, which lacks this server's MCP token and instructions. */
  readonly adoptedProcess: boolean;
  /** How many runtime events the event pump has finished with, dropped ones included. */
  readonly handledEvents: SubscriptionRef.SubscriptionRef<number>;
}

interface IdleThreadUnload {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly generation: number;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

type ProviderSessionEventSignal =
  | { readonly type: "event"; readonly event: ProviderAdapter.ProviderAdapterV2Event }
  | {
      readonly type: "failure";
      readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
    }
  /** True once the subscriber has handled and stored every earlier event or stopped reading. */
  | { readonly type: "barrier"; readonly passed: Deferred.Deferred<boolean> };

export interface ProviderSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly configureMcp?: boolean;
}

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

/**
 * How a release that ends the process explains the background work it stops, and whether the chat
 * that waits on that work is woken: only when nobody asked for the release. An idle close does not
 * wake a run that was itself woken for lost work: quiet work its agent restarts would be closed
 * and woken again, unattended.
 */
const RELEASED_BACKGROUND_WORK: Record<
  Exclude<ProviderSessionReleaseReason, "server_shutdown">,
  { readonly cause: BackgroundWorkStop; readonly wakes: "always" | "once" | "never" }
> = {
  idle_timeout: { cause: "session-idle", wakes: "once" },
  runtime_error: { cause: "session-failed", wakes: "always" },
  manual_shutdown: { cause: "session-closed", wakes: "never" },
};

function sessionKey(providerSessionId: ProviderSessionId): string {
  return String(providerSessionId);
}

function sessionScopedRuntimeRequestThreadId(
  event: ProviderAdapter.ProviderAdapterV2Event,
): ThreadId | undefined {
  switch (event.type) {
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null && event.node.runtimeRequestId !== null
        ? event.node.threadId
        : undefined;
    case "turn_item.updated":
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

function providerThreadRuntimeKey(
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"],
): string {
  const nativeThreadRef = providerThread.nativeThreadRef;
  return nativeThreadRef === null
    ? String(providerThread.id)
    : `${nativeThreadRef.driver}:${nativeThreadRef.nativeId}`;
}

function providerThreadLoadKey(input: {
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}): string {
  return JSON.stringify({
    providerThread: providerThreadRuntimeKey(input.providerThread),
    modelSelection: input.modelSelection ?? null,
    runtimePolicy: input.runtimePolicy ?? null,
  });
}

export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      // Optional so servers without the read broker refuse every restricted review.
      const reviewAssignments = yield* Effect.serviceOption(
        ReviewAssignmentRegistry.ReviewAssignmentRegistry,
      );
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const agentScope = yield* AgentScope;
      const agentAccessSettings = Effect.fn("ProviderSessionManagerV2.agentAccessSettings")(
        function* (threadId: ThreadId) {
          if (Option.isNone(serverSettings)) return { browser: true, device: false };
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            const thread = yield* projectionStore.getThread(threadId);
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            if (browserOverridden || deviceOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device: deviceOverridden ? false : settings.enableAgentDeviceAccess,
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              browser: effective.enableAgentBrowserAccess,
              device: effective.enableAgentDeviceAccess,
            };
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not resolve agent access; withholding browser and device tools.",
                { threadId, cause },
              ).pipe(Effect.as({ browser: false, device: false })),
            ),
          );
        },
      );
      const layerScope = yield* Effect.scope;
      // Group signals stop providers before restart capture; drop post-signal events so recovery owns that state.
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      const sessionHostOption = yield* Effect.serviceOption(SessionHostService.SessionHostService);
      const isPlannedUpdateShutdown = Option.match(
        yield* Effect.serviceOption(UpdateShutdownState),
        { onNone: () => Effect.succeed(false), onSome: (state) => state.isPlannedUpdateShutdown },
      );
      const isEntryDetachedForUpdate = (entry: LiveSessionEntry): Effect.Effect<boolean> => {
        if (Option.isNone(sessionHostOption)) return Effect.succeed(false);
        const sessionHost = sessionHostOption.value;
        return Effect.gen(function* () {
          if (
            yield* sessionHost.isProviderSessionDetachedForUpdate(entry.runtime.providerSessionId)
          ) {
            return true;
          }
          for (const threadId of entry.attachedThreadIds) {
            if (yield* sessionHost.isThreadDetachedForUpdate(threadId)) {
              return true;
            }
          }
          return false;
        });
      };
      const changingCredentials = new Set<ProviderInstanceId>();
      const scopeWorkspaces = new Map<Scope.Closeable, string>();
      const openingSessions = new Set<{ readonly instanceId: ProviderInstanceId }>();
      const reserveIdleCredentialBinding = Effect.fn(
        "ProviderSessionManager.reserveIdleCredentialBinding",
      )(function* (
        ids: ReadonlyArray<ProviderInstanceId>,
        options?: { readonly requireDisconnected?: boolean },
      ) {
        const affected = new Set(ids);
        const entries = [...Ref.getUnsafe(sessions).values()].filter((entry) =>
          affected.has(entry.runtime.instanceId),
        );
        if (
          (options?.requireDisconnected === true && entries.length > 0) ||
          entries.some((entry) => entry.busyTurns.size > 0) ||
          ids.some((id) => changingCredentials.has(id)) ||
          [...openingSessions].some((session) => affected.has(session.instanceId))
        )
          return false;
        for (const id of ids) changingCredentials.add(id);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const id of ids) changingCredentials.delete(id);
          }),
        );
        for (const { runtime } of entries) {
          if (runtime.hasPendingBackgroundWork && (yield* runtime.hasPendingBackgroundWork))
            return false;
        }
        return true;
      }, Effect.uninterruptible);

      const trackOpeningSession =
        (input: Parameters<ProviderSessionManagerV2Shape["open"]>[0]) =>
        <A, E, R>(open: Effect.Effect<A, E, R>) =>
          Effect.acquireUseRelease(
            Effect.suspend(() => {
              const instanceId = input.modelSelection.instanceId;
              if (changingCredentials.has(instanceId))
                return Effect.fail(
                  new ProviderSessionOpenError({
                    instanceId,
                    providerSessionId: input.providerSessionId,
                    cause: "Provider sign-in is changing. Try again after it finishes.",
                  }),
                );
              const opening = { instanceId };
              openingSessions.add(opening);
              return Effect.succeed(opening);
            }),
            () => open,
            (opening) =>
              Effect.sync(() => {
                openingSessions.delete(opening);
              }),
          );

      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => `${input.providerSessionId}\u0000${input.threadId}`;
      const idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      interface PreparedMcpCredential {
        readonly mcpCredentialId: string | undefined;
        readonly issued: boolean;
      }
      /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
      const mcpCredentialReservations = new Map<string, number>();
      const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
        `${threadId}\0${mcpCredentialId}`;
      const reserveMcpCredential = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
      };
      const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        const count = mcpCredentialReservations.get(key) ?? 0;
        if (count <= 1) {
          mcpCredentialReservations.delete(key);
        } else {
          mcpCredentialReservations.set(key, count - 1);
        }
      };
      const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
        (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
      const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
      /**
       * A restricted review never reuses or shares a credential: each prepare opens the assignment's
       * session and issues a credential that reaches only its read tool.
       */
      const prepareReviewMcpSession = Effect.fn("ProviderSessionManagerV2.prepareReviewMcpSession")(
        function* (input: {
          readonly threadId: ThreadId;
          readonly providerInstanceId: ProviderInstanceId;
          readonly assignment: OrchestrationV2ReviewAssignment;
          /** The thread that delegated the review, which must hold the assignment. */
          readonly owner: ThreadId | undefined;
        }) {
          const refuse = (reason: string) =>
            Effect.fail(new McpProviderSession.ReviewAssignmentRefusedError({ reason }));
          if (options.configureMcp === false || Option.isNone(reviewAssignments)) {
            return yield* refuse("assignment isolation is unavailable on this server");
          }
          const driver = yield* registry.get(input.providerInstanceId).pipe(
            Effect.map((adapter) => adapter.driver),
            Effect.orElseSucceed(() => undefined),
          );
          if (driver === undefined || !RESTRICTED_REVIEW_DRIVERS.has(driver)) {
            return yield* refuse("this provider cannot verify its session before inference");
          }
          const owner = input.owner;
          if (owner === undefined) return yield* refuse("the review has no delegating thread");
          const assignments = reviewAssignments.value;
          return yield* mcpPrepareLock.withLock(
            input.threadId,
            // A prepare that fails or is interrupted leaves no workspace, credential or reservation.
            Effect.uninterruptibleMask((restore) => {
              let opened = false;
              let revoked = false;
              const rollback = Effect.gen(function* () {
                if (revoked) {
                  // Everything issued since the revoke is this prepare's, so a thread revoke removes it.
                  yield* mcpSessionRegistry.revokeThread(input.threadId);
                  yield* mcpSessions.clear(input.threadId);
                }
                if (opened) yield* closeReviewSession(input.threadId);
              });
              return Effect.gen(function* () {
                // Bounded file work, uninterruptible so the rollback always knows the session opened.
                const session = yield* assignments.openSession({
                  threadId: input.threadId,
                  handle: input.assignment.handle,
                  owner,
                  providerInstanceId: input.providerInstanceId,
                });
                opened = true;
                const credential = yield* restore(
                  Effect.gen(function* () {
                    revoked = true;
                    yield* mcpSessionRegistry.revokeThread(input.threadId);
                    const issued = yield* mcpSessionRegistry.issue({
                      threadId: input.threadId,
                      providerInstanceId: input.providerInstanceId,
                      browserToolsAvailable: false,
                      capabilities: new Set(),
                      subagent: true,
                      reviewAssignment: session,
                    });
                    yield* mcpSessions.set(issued.config);
                    return issued;
                  }),
                );
                reserveMcpCredential(input.threadId, credential.config.providerSessionId);
                return {
                  mcpCredentialId: credential.config.providerSessionId,
                  issued: true,
                } satisfies PreparedMcpCredential;
              }).pipe(Effect.onError(() => rollback));
            }),
          );
        },
      );
      /**
       * Every driver's turn passes here, so a review whose isolated session is not in place never
       * reaches a model, whatever the attach step swallowed.
       */
      const requireReviewSession = Effect.fn("ProviderSessionManagerV2.requireReviewSession")(
        function* (driver: ProviderDriverKind, input: ProviderAdapter.ProviderAdapterV2TurnInput) {
          const issued = (yield* mcpSessions.read(input.threadId))?.reviewAssignment?.handle;
          const handles = new Set([
            input.runtimePolicy.reviewAssignment?.handle,
            input.appThread.reviewAssignment?.handle,
            issued,
          ]);
          if (handles.size === 1 && handles.has(undefined)) return;
          const reason = !RESTRICTED_REVIEW_DRIVERS.has(driver)
            ? "this provider cannot verify its session before inference"
            : handles.size !== 1
              ? "the assignment's isolated session is not in place"
              : undefined;
          if (reason === undefined) return;
          return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
            driver,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
            cause: new McpProviderSession.ReviewAssignmentRefusedError({ reason }),
          });
        },
      );
      /** A caller that knows the thread's policy passes its assignment; the projection backs it up. */
      const prepareMcpSession = Effect.fn("ProviderSessionManagerV2.prepareMcpSession")(function* (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        declaredAssignment?: OrchestrationV2ReviewAssignment,
      ) {
        const thread = Option.getOrUndefined(
          yield* projectionStore.getThread(threadId).pipe(Effect.option),
        );
        const assignment = declaredAssignment ?? thread?.reviewAssignment;
        if (assignment !== undefined) {
          return yield* prepareReviewMcpSession({
            threadId,
            providerInstanceId,
            assignment,
            owner: thread?.lineage.parentThreadId ?? undefined,
          });
        }
        return yield* prepareOrdinaryMcpSession(threadId, providerInstanceId);
      });
      /** Serialize prepares per thread so concurrent rotations cannot revoke each other's credentials. */
      const prepareOrdinaryMcpSession = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
      ): Effect.Effect<PreparedMcpCredential> =>
        options.configureMcp === false
          ? mcpSessions
              .clear(threadId)
              .pipe(Effect.as<PreparedMcpCredential>({ mcpCredentialId: undefined, issued: false }))
          : mcpPrepareLock.withLock(
              threadId,
              Effect.gen(function* () {
                // Live providers build MCP clients once; reuse credentials across workspace handoffs.
                const { browser: browserToolsAvailable, device: deviceToolsAvailable } =
                  yield* agentAccessSettings(threadId);
                const capabilities = new Set<
                  import("../mcp/McpInvocationContext.ts").McpCapability
                >(["orchestration", "worktree", "pull-requests"]);
                if (browserToolsAvailable) capabilities.add("preview");
                if (deviceToolsAvailable) capabilities.add("device");
                const subagent = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) => thread.lineage.relationshipToParent === "subagent"),
                  Effect.orElseSucceed(() => false),
                );
                const existing = yield* mcpSessions.read(threadId);
                if (existing !== undefined) {
                  // Reserve before async validation so release cannot revoke between validation and reservation.
                  reserveMcpCredential(threadId, existing.providerSessionId);
                  const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
                  // Interrupted resolution must release the reservation before the caller learns of it.
                  const resolved = yield* mcpSessionRegistry
                    .resolve(rawToken)
                    .pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() =>
                          dropMcpCredentialReservation(threadId, existing.providerSessionId),
                        ),
                      ),
                    );
                  if (
                    resolved !== undefined &&
                    // A review credential reaches only its assignment, never ordinary tools.
                    !resolved.capabilities.has("review-assignment") &&
                    resolved.assignment === undefined &&
                    resolved.thread.threadId === threadId &&
                    resolved.thread.providerInstanceId === providerInstanceId &&
                    resolved.capabilities.has("preview") === browserToolsAvailable &&
                    resolved.capabilities.has("device") === deviceToolsAvailable &&
                    // A credential issued while the lineage read failed is replaced once it works.
                    (resolved.thread.subagent === true) === subagent
                  ) {
                    return { mcpCredentialId: existing.providerSessionId, issued: false };
                  }
                  dropMcpCredentialReservation(threadId, existing.providerSessionId);
                }
                yield* mcpSessionRegistry.revokeThread(threadId);
                const credential = yield* mcpSessionRegistry.issue({
                  threadId,
                  providerInstanceId,
                  browserToolsAvailable,
                  capabilities,
                  subagent,
                });
                yield* mcpSessions.set(credential.config);
                reserveMcpCredential(threadId, credential.config.providerSessionId);
                return { mcpCredentialId: credential.config.providerSessionId, issued: true };
              }),
            );
      const closeReviewSession = (threadId: ThreadId) =>
        Option.isNone(reviewAssignments)
          ? Effect.void
          : reviewAssignments.value.closeSession(threadId);
      /** A taken-over process still holds the raw token of the credential restored for its thread. */
      const prepareAdoptedMcpSession = Effect.fn("ProviderSessionManager.prepareAdoptedMcpSession")(
        function* (input: {
          readonly threadId: ThreadId;
          readonly providerSessionId: ProviderSessionId;
          readonly instanceId: ProviderInstanceId;
        }) {
          if (options.configureMcp === false) {
            return { mcpCredentialId: undefined, issued: false } satisfies PreparedMcpCredential;
          }
          const restored = yield* mcpSessionRegistry.restoredCredentialForThread(input.threadId);
          if (restored._tag === "Unusable") {
            return yield* new ProviderSessionOpenError({
              instanceId: input.instanceId,
              providerSessionId: input.providerSessionId,
              cause: restored.reason,
            });
          }
          if (restored._tag === "None") {
            return { mcpCredentialId: undefined, issued: false } satisfies PreparedMcpCredential;
          }
          reserveMcpCredential(input.threadId, restored.mcpCredentialId);
          return {
            mcpCredentialId: restored.mcpCredentialId,
            issued: false,
          } satisfies PreparedMcpCredential;
        },
      );
      const clearMcpSession = (threadId: ThreadId, mcpCredentialId?: string) =>
        mcpCredentialId === undefined
          ? mcpSessionRegistry.revokeThread(threadId).pipe(
              Effect.tap(() => mcpSessions.clear(threadId)),
              Effect.tap(() => closeReviewSession(threadId)),
            )
          : mcpSessionRegistry.revokeProviderSession(mcpCredentialId).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if ((yield* mcpSessions.read(threadId))?.providerSessionId === mcpCredentialId) {
                    yield* mcpSessions.clear(threadId);
                    yield* closeReviewSession(threadId);
                  }
                }),
              ),
            );

      const passBarriers = (signals: ReadonlyArray<ProviderSessionEventSignal>) =>
        Effect.forEach(
          signals,
          (signal) =>
            signal.type === "barrier" ? Deferred.succeed(signal.passed, true) : Effect.void,
          { discard: true },
        );

      const publishToSubscribers = (
        subscribers: Ref.Ref<
          ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
        >,
        signal: ProviderSessionEventSignal,
      ) =>
        Ref.get(subscribers).pipe(
          Effect.flatMap((current) =>
            Effect.forEach(current.values(), (queue) => Queue.offer(queue, signal), {
              discard: true,
            }),
          ),
        );

      const failSubscribers = Effect.fn("ProviderSessionManager.failSubscribers")(function* (
        entry: LiveSessionEntry,
        detail: string,
      ) {
        const error = new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: entry.runtime.driver,
          providerSessionId: entry.runtime.providerSessionId,
          cause: detail,
        });
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(
          subscribers.values(),
          (queue) =>
            Queue.offer(queue, {
              type: "failure",
              cause: Cause.fail(error),
            }),
          { discard: true },
        );
      });

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery.
      const interruptSubscribers = Effect.fn("ProviderSessionManager.interruptSubscribers")(
        function* (entry: LiveSessionEntry) {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          yield* Effect.forEach(
            subscribers.values(),
            (queue) =>
              Queue.clear(queue).pipe(
                Effect.flatMap(passBarriers),
                Effect.andThen(Queue.interrupt(queue)),
              ),
            { discard: true },
          );
        },
      );

      // Server shutdown intentionally clears them; a provider-announced Stop
      // must let consumers drain them before the stream completes.
      const endSubscribers = Effect.fn("ProviderSessionManager.endSubscribers")(function* (
        entry: LiveSessionEntry,
      ) {
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(subscribers.values(), (queue) => Queue.end(queue), {
          discard: true,
        });
      });

      const cancelIdleFiber = (fiber: Fiber.Fiber<void, never> | null) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeProviderSessionEvents = Effect.fn(
        "ProviderSessionManager.writeProviderSessionEvents",
      )(function* (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "provider-session.attached" | "provider-session.updated";
        readonly payload: OrchestrationV2ProviderSession;
      }) {
        const now = yield* DateTime.now;
        const events = yield* Effect.forEach(input.threadIds, (threadId) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event(),
              type: input.type,
              threadId,
              driver: input.runtime.driver,
              providerInstanceId: input.runtime.instanceId,
              occurredAt: now,
              payload: input.payload,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      const writeReleasedSessionEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSessionEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
      }) {
        const now = yield* DateTime.now;
        const payload: OrchestrationV2ProviderSession = {
          ...input.entry.runtime.providerSession,
          status: releaseStatusFor(input.reason),
          updatedAt: now,
          lastError:
            input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
        };
        yield* writeProviderSessionEvents({
          runtime: input.entry.runtime,
          threadIds: input.entry.attachedThreadIds,
          type: "provider-session.updated",
          payload,
        });
      });

      const writeReleasedRuntimeRequestEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRuntimeRequestEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly releasedAt: DateTime.Utc;
      }) {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const now = yield* DateTime.now;
        const status = releasedRuntimeRequestStatusFor(input.reason);
        const reason =
          input.reason === "runtime_error"
            ? "Provider session failed before this runtime request was resolved."
            : "Provider session was closed before this runtime request was resolved.";

        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const threadId of input.entry.attachedThreadIds) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["runtimeRequests", "nodes", "turnItems"],
            { turnItemTypes: ["approval_request", "user_input_request"] },
          );
          const releasedRequests = projection.runtimeRequests.filter(
            (request) =>
              request.status === "pending" &&
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId &&
              DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
              // Shutdown reconciliation decides which questions can survive the lost callback.
              !(input.reason === "server_shutdown" && request.kind === "user_input"),
          );

          for (const request of releasedRequests) {
            events.push({
              id: yield* idAllocator.allocate.event(),
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              driver: input.entry.runtime.driver,
              occurredAt: now,
              payload: {
                ...request,
                status,
                responseCapability: {
                  type: "not_resumable",
                  reason,
                },
                resolvedAt: now,
              },
            });

            const requestNode = projection.nodes.find((node) => node.id === request.nodeId);
            if (requestNode !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event(),
                type: "node.updated",
                threadId,
                ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                nodeId: requestNode.id,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...requestNode,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                },
              });
            }

            const turnItem = projection.turnItems.find(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === request.id,
            );
            if (turnItem !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event(),
                type: "turn-item.updated",
                threadId,
                ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...turnItem,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }
        }

        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      // Read tasks as soon as the session leaves the live map, before a replacement reports its own.
      // Keep OpenCode's roster: its background subagents share a server and can outlive the session.
      // A turn that replaces this session has already moved its provider thread to the next one,
      // so the runtime being closed also says whose background work it still runs.
      const readReleasedBackgroundTasks = Effect.fn(
        "ProviderSessionManager.readReleasedBackgroundTasks",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: ProviderSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
        }) {
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const { runtime } = input.entry;
          const providerSessionId = runtime.providerSessionId;
          const threadIds = new Set(input.entry.attachedThreadIds);
          if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
          const released = [];
          for (const threadId of threadIds) {
            const projection = yield* projectionStore.getThreadRecords(threadId, [
              "providerThreads",
            ]);
            for (const providerThread of projection.providerThreads) {
              const roster = providerThread.pendingBackgroundTasks ?? [];
              // No roster lists them, so only the process can tell; they end with it as well.
              const subagents =
                runtime.runningBackgroundSubagents === undefined ||
                providerThread.driver !== runtime.driver
                  ? []
                  : yield* runtime
                      .runningBackgroundSubagents(providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed([])));
              if (roster.length === 0 && subagents.length === 0) continue;
              const runsItsWork =
                subagents.length > 0 ||
                providerThread.providerSessionId === providerSessionId ||
                (runtime.hasPendingBackgroundWorkForThread !== undefined &&
                  providerThread.driver === runtime.driver &&
                  (yield* runtime
                    .hasPendingBackgroundWorkForThread(providerThread)
                    .pipe(Effect.catchCause(() => Effect.succeed(false)))));
              if (!runsItsWork) continue;
              released.push({
                threadId,
                providerSessionId,
                providerThreadId: providerThread.id,
                tasks: [...roster, ...subagents],
                recordedByRelease: new Set<string>(),
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
                providerSessionId: input.entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedBackgroundTasks = Effect.Success<
        ReturnType<typeof readReleasedBackgroundTasks>
      >[number];

      // The run that last ran on a released thread records what the release stopped. Work this
      // release recorded itself still decides the wake.
      const releasedWorkRecord = Effect.fnUntraced(function* (input: {
        readonly reason: keyof typeof RELEASED_BACKGROUND_WORK;
        readonly threadId: ThreadId;
        readonly providerSessionId: ProviderSessionId;
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly runs: ReadonlyArray<OrchestrationV2Run>;
        readonly stopped: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
        readonly recordedByRelease: ReadonlySet<string>;
        readonly now: DateTime.Utc;
      }) {
        const isOwn = (entry: { readonly id?: string | undefined }) =>
          entry.id !== undefined && input.recordedByRelease.has(entry.id);
        // The process that ended on its own may have reported this work a moment earlier.
        const recorded = new Set(
          input.runs.flatMap((candidate) =>
            (candidate.restartCancelledBackgroundWork ?? []).map((entry) => entry.id),
          ),
        );
        const work = input.stopped
          .map(cancelledRosterTaskWork)
          .filter((entry) => isOwn(entry) || !recorded.has(entry.id));
        const unrecorded = work.filter((entry) => !recorded.has(entry.id));
        const run =
          input.runs.find((candidate) =>
            (candidate.restartCancelledBackgroundWork ?? []).some(isOwn),
          ) ??
          (input.providerThread.ownerNodeId !== null
            ? undefined
            : lostWorkRecordRun(input.runs, input.providerThread.id));
        if (run === undefined || work.length === 0) {
          return { events: [], effects: [], recorded: [] };
        }
        const { cause, wakes } = RELEASED_BACKGROUND_WORK[input.reason];
        const base = {
          threadId: input.threadId,
          runId: run.id,
          driver: input.providerThread.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: input.now,
        };
        const allocateEventId = idAllocator.allocate.event();
        const record =
          unrecorded.length === 0
            ? undefined
            : lostBackgroundWorkRecord({ run, cause, work: unrecorded, now: input.now });
        const events: ReadonlyArray<OrchestrationV2DomainEvent> =
          record === undefined
            ? []
            : [
                {
                  ...base,
                  id: yield* allocateEventId,
                  type: "run.background-work-cancelled",
                  payload: {
                    runId: run.id,
                    restartCancelledBackgroundWork: record.restartCancelledBackgroundWork,
                  },
                },
                ...(record.notice === undefined
                  ? []
                  : [
                      {
                        ...base,
                        id: yield* allocateEventId,
                        type: "turn-item.updated" as const,
                        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                        payload: record.notice,
                      },
                    ]),
              ];
        // The wake rides the roster's write: the session is already stopped, so a restart
        // would not find this chat by itself.
        const wokenFor = input.runs.find(
          (candidate) => candidate.id === run.restartContinuationOfRunId,
        );
        const wake =
          wakes !== "never" &&
          work.some(isAwaitedWork) &&
          isSettledRun(run) &&
          !(
            wakes === "once" &&
            wokenFor !== undefined &&
            isSettledRun(wokenFor) &&
            (wokenFor.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
          );
        return {
          events,
          effects: wake
            ? [
                EffectOutbox.restartContinuationEffect({
                  commandId: CommandId.make(`command:background-work-lost:${run.id}`),
                  threadId: input.threadId,
                  sourceRunId: run.id,
                }),
              ]
            : [],
          recorded: unrecorded.flatMap((entry) => (entry.id === undefined ? [] : [entry.id])),
        };
      });

      // Recorded before the session's scope closes, which can take 30 seconds, so a turn that
      // opens a session meanwhile builds its prompt with it. The roster and the wake wait for the
      // close: events the closing process already queued could put a cleared roster back.
      const recordReleasedBackgroundWork = (
        released: ReadonlyArray<ReleasedBackgroundTasks>,
        reason: ProviderSessionReleaseReason,
      ) =>
        Effect.forEach(released, (entry) =>
          reason === "server_shutdown"
            ? Effect.succeed(entry)
            : Effect.gen(function* () {
                for (let attempt = 0; attempt < 3; attempt++) {
                  const projection = yield* projectionStore.getThreadRecords(entry.threadId, [
                    "providerThreads",
                    "runs",
                  ]);
                  const providerThread = projection.providerThreads.find(
                    (candidate) => candidate.id === entry.providerThreadId,
                  );
                  if (providerThread === undefined) return entry;
                  const record = yield* releasedWorkRecord({
                    reason,
                    threadId: entry.threadId,
                    providerSessionId: entry.providerSessionId,
                    providerThread,
                    runs: projection.runs,
                    stopped: entry.tasks,
                    recordedByRelease: entry.recordedByRelease,
                    now: yield* DateTime.now,
                  });
                  if (record.events.length === 0) return entry;
                  const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
                    expected: providerThread,
                    events: record.events,
                  });
                  if (committed) {
                    return { ...entry, recordedByRelease: new Set(record.recorded) };
                  }
                }
                return entry;
              }).pipe(
                // The roster's own write after the close records it then.
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.provider-session-release-record-failed", {
                    providerSessionId: entry.providerSessionId,
                    providerThreadId: entry.providerThreadId,
                    cause,
                  }).pipe(Effect.as(entry)),
                ),
              ),
        );

      // The closed process cannot report its background subagents' end either, and the release
      // already ended its subscribers. Ended here, like the roster, or they show as running.
      const endReleasedSubagents = Effect.fnUntraced(function* (input: {
        readonly threadId: ThreadId;
        readonly providerSessionId: ProviderSessionId;
        readonly stopped: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
        readonly now: DateTime.Utc;
      }) {
        const nativeTaskIds = new Set(
          input.stopped.flatMap((task) => (task.kind === "subagent" ? [task.taskId] : [])),
        );
        if (nativeTaskIds.size === 0) return [];
        const open = ["pending", "running", "waiting"] as const;
        const projection = yield* projectionStore.getThreadRecords(
          input.threadId,
          ["nodes", "subagents", "turnItems"],
          { turnItemTypes: ["subagent"], turnItemStatuses: open },
        );
        const endedChildThreadIds = new Set<ThreadId>();
        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const item of projection.turnItems) {
          if (item.type !== "subagent" || !nativeTaskIds.has(item.nativeItemRef?.nativeId ?? ""))
            continue;
          events.push(
            ...(yield* endDeadNativeSubagent({
              projection,
              subagent: item,
              status: "cancelled",
              now: input.now,
              emitted: events,
              allocateEventId: () => idAllocator.allocate.event(),
              readChildThread: (childThreadId) =>
                projectionStore
                  .getThreadRecords(
                    childThreadId,
                    ["nodes", "providerTurns", "subagents", "turnItems"],
                    { turnItemRunIds: [null], turnItemStatuses: open },
                  )
                  .pipe(
                    Effect.catchTags({
                      ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                    }),
                  ),
              endedChildThreadIds,
            })),
          );
        }
        return events;
      });

      // Dead processes cannot report task endings; stale rosters keep threads Waiting. What the
      // release stopped is recorded in the roster's own write unless it was recorded before.
      const writeReleasedBackgroundWorkEvents = (
        released: ReadonlyArray<ReleasedBackgroundTasks>,
        reason: ProviderSessionReleaseReason,
      ) =>
        // Shutdown releases no roster here: restart recovery reconciles it.
        reason === "server_shutdown"
          ? Effect.void
          : Effect.forEach(
              released,
              ({
                threadId,
                providerSessionId,
                providerThreadId,
                tasks: stopped,
                recordedByRelease,
              }) =>
                Effect.gen(function* () {
                  const taskIds = new Set(stopped.map((task) => task.taskId));
                  for (let attempt = 0; attempt < 3; attempt++) {
                    const projection = yield* projectionStore.getThreadRecords(threadId, [
                      "providerThreads",
                      "runs",
                    ]);
                    const providerThread = projection.providerThreads.find(
                      (candidate) => candidate.id === providerThreadId,
                    );
                    if (providerThread === undefined) return;
                    const tasks = providerThread.pendingBackgroundTasks ?? [];
                    const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
                    const now = yield* DateTime.now;
                    // Recorded from what the process ran when it was released: its replacement
                    // may already have stored its own empty roster.
                    const record = yield* releasedWorkRecord({
                      reason,
                      threadId,
                      providerSessionId,
                      providerThread,
                      runs: projection.runs,
                      stopped,
                      recordedByRelease,
                      now,
                    });
                    const cleared: ReadonlyArray<OrchestrationV2DomainEvent> =
                      remaining.length === tasks.length
                        ? []
                        : [
                            {
                              id: yield* idAllocator.allocate.event(),
                              type: "provider-thread.updated",
                              threadId,
                              driver: providerThread.driver,
                              providerInstanceId: providerThread.providerInstanceId,
                              occurredAt: now,
                              payload: {
                                ...providerThread,
                                pendingBackgroundTasks: remaining,
                                updatedAt: now,
                              },
                            },
                          ];
                    const ended = yield* endReleasedSubagents({
                      threadId,
                      providerSessionId,
                      stopped,
                      now,
                    });
                    if (
                      cleared.length === 0 &&
                      record.events.length === 0 &&
                      record.effects.length === 0 &&
                      ended.length === 0
                    )
                      return;
                    const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
                      expected: providerThread,
                      events: [...cleared, ...record.events, ...ended],
                      effects: record.effects,
                    });
                    if (committed) return;
                  }
                  yield* Effect.logWarning(
                    "orchestration-v2.provider-session-release-roster-conflict",
                    {
                      providerSessionId,
                      providerThreadId,
                    },
                  );
                }),
              { discard: true },
            );

      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly releasedBackgroundTasks: ReadonlyArray<ReleasedBackgroundTasks>;
        readonly releasedAt: DateTime.Utc;
        readonly replaced: boolean;
      }) =>
        Effect.all(
          [
            input.replaced
              ? Effect.succeed(Exit.void)
              : Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
            Effect.exit(
              writeReleasedBackgroundWorkEvents(input.releasedBackgroundTasks, input.reason),
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.flatMap(Exit.asVoidAll));

      // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
      const retryReleaseRecords = (
        input: Omit<Parameters<typeof writeReleaseRecords>[0], "replaced">,
      ) => {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            sessionOpen.withLock(
              providerSessionId,
              Effect.gen(function* () {
                const replaced = (yield* Ref.get(sessions)).has(sessionKey(providerSessionId));
                yield* writeReleaseRecords({ ...input, replaced });
              }),
            ),
          );
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
            providerSessionId,
            cause: exit.cause,
          });
          // SQL commit failures are defects; retry every cause except interruption.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (providerSessionId: ProviderSessionId) =>
        <E, R>(release: Effect.Effect<void, E, R>) =>
          release.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );

      // A request the event pump is persisting for this runtime lands before
      // the cutoff, and once the entry is gone the pump persists no more for
      // it.
      const removeLiveEntry = Effect.fn("ProviderSessionManager.removeLiveEntry")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly onlyIfIdleGeneration?: number;
          readonly keepIfBusyOtherThan?: ReadonlyArray<ProviderThreadId>;
          readonly keepIfEventAfterMs?: number;
        }): Effect.fn.Return<readonly [Option.Option<LiveSessionEntry>, DateTime.Utc]> {
          const key = sessionKey(input.providerSessionId);
          const candidate = (yield* Ref.get(sessions)).get(key);
          if (candidate === undefined) {
            return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
          }
          const removed = yield* Effect.zip(
            Ref.modify(sessions, (current) => {
              const existing = current.get(key);
              if (existing !== candidate) {
                return [existing === undefined ? "gone" : "changed", current] as const;
              }
              if (
                input.onlyIfIdleGeneration !== undefined &&
                (existing.busyTurns.size > 0 ||
                  existing.idleGeneration !== input.onlyIfIdleGeneration)
              ) {
                return ["kept", current] as const;
              }
              const own = input.keepIfBusyOtherThan;
              if (
                own !== undefined &&
                [...existing.busyTurns].some(
                  (turnKey) => !own.some((id) => turnKey.startsWith(busyTurnPrefix(id))),
                )
              ) {
                return ["kept", current] as const;
              }
              if (
                input.keepIfEventAfterMs !== undefined &&
                Ref.getUnsafe(existing.lastProviderEventAtMs) > input.keepIfEventAfterMs
              ) {
                return ["kept", current] as const;
              }
              const updated = new Map(current);
              updated.delete(key);
              return ["removed", updated] as const;
            }),
            DateTime.now,
          ).pipe(candidate.requestEventPermit.withPermits(1));
          const [outcome, releasedAt] = removed;
          if (outcome === "changed") return yield* removeLiveEntry(input);
          return [
            outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
            releasedAt,
          ] as const;
        },
      );

      // A close that outlives its deadline goes on, and shutdown waits for it: Effect detaches a
      // closing scope from its parent, so closing sessionScopes alone would let a session's processes
      // outlive the server's teardown.
      const lateScopeCloses = new Set<Fiber.Fiber<Exit.Exit<void>>>();

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream).
      const closeScopeWithin = Effect.fn("ProviderSessionManager.closeScopeWithin")(function* (
        scope: Scope.Closeable,
        annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
      ) {
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.tap(() => Effect.sync(() => scopeWorkspaces.delete(scope))),
          Effect.exit,
          Effect.forkDetach({ startImmediately: true }),
        );
        const closeExit = yield* Fiber.join(closeFiber).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
        );
        if (Option.isNone(closeExit)) {
          yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
            ...annotations,
            timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
          });
          lateScopeCloses.add(closeFiber);
          yield* Fiber.join(closeFiber).pipe(
            Effect.flatMap((exit) =>
              Exit.isFailure(exit)
                ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                    ...annotations,
                    cause: exit.cause,
                  })
                : Effect.logInfo(
                    "orchestration-v2.provider-session-scope-close-completed-late",
                    annotations,
                  ),
            ),
            Effect.ensuring(Effect.sync(() => lateScopeCloses.delete(closeFiber))),
            Effect.forkDetach,
          );
        }
        return closeExit;
      });

      const releaseEntry = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly detachedThreadId?: ThreadId;
        readonly cancelIdleFiber?: boolean;
        readonly onlyIfIdleGeneration?: number;
        readonly keepIfBusyOtherThan?: ReadonlyArray<ProviderThreadId>;
        readonly keepIfEventAfterMs?: number;
        readonly gracefulSubscribers?: boolean;
      }) =>
        Effect.acquireUseRelease(
          removeLiveEntry(input),
          ([entry, releasedAt]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                Effect.gen(function* () {
                  const detachedForUpdate =
                    input.reason === "server_shutdown" && (yield* isEntryDetachedForUpdate(entry));
                  if (detachedForUpdate) {
                    if (input.cancelIdleFiber !== false) {
                      yield* cancelIdleFiber(entry.idleFiber);
                    }
                    yield* interruptSubscribers(entry);
                    yield* closeScopeWithin(entry.scope, {
                      providerSessionId: input.providerSessionId,
                      reason: input.reason,
                    });
                    return;
                  }
                  const releasedBackgroundTasks = yield* recordReleasedBackgroundWork(
                    yield* readReleasedBackgroundTasks({
                      entry,
                      reason: input.reason,
                      ...(input.detachedThreadId === undefined
                        ? {}
                        : { detachedThreadId: input.detachedThreadId }),
                    }),
                    input.reason,
                  );
                  if (input.cancelIdleFiber !== false) {
                    yield* cancelIdleFiber(entry.idleFiber);
                  }
                  if (input.gracefulSubscribers === true) {
                    yield* endSubscribers(entry);
                  } else if (input.reason === "server_shutdown") {
                    yield* interruptSubscribers(entry);
                  } else {
                    yield* failSubscribers(
                      entry,
                      input.detail ?? `Provider session released: ${input.reason}.`,
                    );
                  }
                  const closeExit = yield* closeScopeWithin(entry.scope, {
                    providerSessionId: input.providerSessionId,
                    reason: input.reason,
                  });
                  const records = {
                    entry,
                    reason: input.reason,
                    ...(input.detail === undefined ? {} : { detail: input.detail }),
                    releasedBackgroundTasks,
                    releasedAt,
                  };
                  const recorded = yield* Effect.exit(
                    writeReleaseRecords({ ...records, replaced: false }),
                  );
                  if (Exit.isFailure(recorded)) {
                    yield* retryReleaseRecords(records);
                    return yield* recorded;
                  }
                  if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                    return yield* Effect.failCause(closeExit.value.cause);
                  }
                }).pipe(
                  withMetrics({
                    counter: providerSessionsTotal,
                    attributes: {
                      provider: entry.runtime.driver,
                      operation: "release",
                      reason: input.reason,
                    },
                  }),
                ),
            }),
          ([entry]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: Effect.fn("ProviderSessionManager.revokeReleasedMcpCredentials")(
                function* (entry) {
                  if (
                    input.reason === "server_shutdown" &&
                    (yield* isEntryDetachedForUpdate(entry))
                  ) {
                    return;
                  }
                  // Revoke recorded credentials after process death, except those held by live replacements.
                  const current = yield* Ref.get(sessions);
                  yield* Effect.forEach(
                    entry.mcpCredentialIdByThread,
                    ([threadId, mcpCredentialId]) => {
                      // Only holders of this credential may prevent its revocation; stale credentials must not leak it.
                      const heldElsewhere =
                        isMcpCredentialReserved(threadId, mcpCredentialId) ||
                        Array.from(current.values()).some(
                          (other) =>
                            other !== entry &&
                            (other.attachedThreadIds.has(threadId) ||
                              other.mcpCredentialIdByThread.get(threadId) === mcpCredentialId),
                        );
                      return heldElsewhere
                        ? Effect.void
                        : clearMcpSession(threadId, mcpCredentialId);
                    },
                    { discard: true },
                  );
                },
              ),
            }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionReleaseError({
                providerSessionId: input.providerSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
        );

      // Untraced: each caller is its own traced method.
      const releaseEntryAndReport = Effect.fnUntraced(function* (
        input: Parameters<typeof releaseEntry>[0],
      ) {
        const key = sessionKey(input.providerSessionId);
        const before = (yield* Ref.get(sessions)).get(key);
        yield* releaseEntry(input);
        // Identity, not presence: open can install a replacement under the same id meanwhile.
        return before !== undefined && (yield* Ref.get(sessions)).get(key) !== before;
      });

      const releaseIfStillIdle = Effect.fn("ProviderSessionManager.releaseIfStillIdle")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly generation: number;
        }): Effect.fn.Return<void> {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.busyTurns.size > 0 ||
            entry.idleGeneration !== input.generation
          ) {
            return;
          }
          // Capture runtime identity before yielding; replacements can reuse the session id.
          const probedRuntime = entry.runtime;
          const hasPendingWork =
            probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                );
          if (hasPendingWork) {
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            if (now - pinnedSinceMs < maxIdlePinMs) {
              const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleGeneration !== input.generation ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return [false, latest] as const;
                }
                const updated = new Map(latest);
                updated.set(key, { ...latestEntry, pinnedSinceMs });
                return [true, updated] as const;
              });
              if (!shouldContinuePin) {
                return;
              }
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
              });
              // Recheck on this fiber; scheduleIdleReleaseInternal would interrupt it and self-deadlock.
              yield* Effect.sleep(Duration.millis(idleTimeoutMs));
              return yield* releaseIfStillIdle(input);
            }
            yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
              providerSessionId: input.providerSessionId,
              pinnedForMs: now - pinnedSinceMs,
            });
          }
          // Adapter probes yield; guard busyTurns and idleGeneration atomically when removing the entry.
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: false,
            onlyIfIdleGeneration: input.generation,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        },
      );

      const withActivityError = <A, E, R>(
        providerSessionId: ProviderSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, ProviderSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionActivityError({
                providerSessionId,
                cause,
              }),
            ),
          ),
        );

      // Provider activity restarts the pin budget, so background work that keeps
      // reporting progress (a long Claude workflow) is never cut off; only work
      // that went silent for maxIdlePinMs is released. This runs for every
      // provider event, so keep it untraced.
      const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) {
        const key = sessionKey(providerSessionId);
        const current = yield* Ref.get(sessions);
        const entry = current.get(key);
        if (entry === undefined || entry.busyTurns.size > 0) {
          return;
        }

        yield* cancelIdleFiber(entry.idleFiber);
        const generation = entry.idleGeneration + 1;
        const idleFiber = yield* Effect.sleep(Duration.millis(idleTimeoutMs)).pipe(
          Effect.andThen(releaseIfStillIdle({ providerSessionId, generation })),
          Effect.forkIn(layerScope),
        );
        yield* Ref.update(sessions, (latest) => {
          const latestEntry = latest.get(key);
          if (latestEntry === undefined || latestEntry.busyTurns.size > 0) {
            return latest;
          }
          const updated = new Map(latest);
          updated.set(key, {
            ...latestEntry,
            idleGeneration: generation,
            idleFiber,
            ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
          });
          return updated;
        });
      });

      const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
        withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

      const touchActivity = (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) =>
        withActivityError(
          providerSessionId,
          scheduleIdleReleaseInternal(providerSessionId, options),
        );

      const attachThread = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) =>
        withActivityError(
          input.providerSessionId,
          Ref.modify(sessions, (current) => {
            const entry = current.get(sessionKey(input.providerSessionId));
            if (entry === undefined || entry.attachedThreadIds.has(input.threadId)) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.set(sessionKey(input.providerSessionId), {
              ...entry,
              attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
            });
            return [entry.runtime, updated] as const;
          }),
        );

      const removeThreadAttachment = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return current;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            attachedThreadIds,
            loadedProviderThreadKeyByThread,
          });
          return updated;
        });

      const isProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map(
            (current) =>
              current
                .get(sessionKey(input.providerSessionId))
                ?.loadedProviderThreadKeyByThread.get(input.threadId) === input.providerThreadKey,
          ),
        );

      const markProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.set(input.threadId, input.providerThreadKey);
          const updated = new Map(current);
          updated.set(key, { ...entry, loadedProviderThreadKeyByThread });
          return updated;
        });

      const ensureThreadAttached = <E = never>(input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
        /** Replaces issuing a credential, as for a process that already runs with one. */
        readonly prepareCredential?: Effect.Effect<PreparedMcpCredential, E>;
      }) =>
        Effect.suspend(() => {
          let attachedTo: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
          let preparedForCleanup: PreparedMcpCredential | undefined;
          let reservationDropped = false;
          const dropReservation = () => {
            if (!reservationDropped && preparedForCleanup?.mcpCredentialId !== undefined) {
              reservationDropped = true;
              dropMcpCredentialReservation(input.threadId, preparedForCleanup.mcpCredentialId);
            }
          };
          // Lock attach through rollback so concurrent attaches cannot observe an attachment about to be undone.
          const attach = Effect.gen(function* () {
            const attached = yield* attachThread(input).pipe(
              // Record without interruption so cleanup undoes only this call's attachment.
              Effect.tap((runtime) => Effect.sync(() => (attachedTo = runtime))),
              Effect.uninterruptible,
            );
            if (attached !== undefined) {
              // A refused review attach rolls back; the adapter then finds no review session and refuses the turn.
              const prepared = yield* (
                input.prepareCredential ??
                prepareMcpSession(input.threadId, input.providerInstanceId).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionActivityError({
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
                )
              );
              preparedForCleanup = prepared;
              if (prepared.mcpCredentialId !== undefined) {
                const mcpCredentialId = prepared.mcpCredentialId;
                yield* Ref.update(sessions, (current) => {
                  const key = sessionKey(input.providerSessionId);
                  const entry = current.get(key);
                  if (entry === undefined) return current;
                  const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
                  mcpCredentialIdByThread.set(input.threadId, mcpCredentialId);
                  const updated = new Map(current);
                  updated.set(key, { ...entry, mcpCredentialIdByThread });
                  return updated;
                });
              }
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry !== undefined) {
                yield* withActivityError(
                  input.providerSessionId,
                  writeProviderSessionEvents({
                    runtime: entry.runtime,
                    threadIds: [input.threadId],
                    type: "provider-session.attached",
                    payload: entry.runtime.providerSession,
                  }),
                );
              }
            }
          }).pipe(
            Effect.onError(() =>
              attachedTo === undefined
                ? Effect.void
                : removeThreadAttachment({ ...input, runtime: attachedTo }).pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        dropReservation();
                        // Other live processes hold reused MCP credentials; revocation would break their clients.
                        if (preparedForCleanup?.issued !== true) return Effect.void;
                        const mcpCredentialId = preparedForCleanup.mcpCredentialId;
                        const attachedRuntime = attachedTo;
                        return Ref.get(sessions).pipe(
                          Effect.flatMap((current) =>
                            (mcpCredentialId !== undefined &&
                              isMcpCredentialReserved(input.threadId, mcpCredentialId)) ||
                            Array.from(current.values()).some(
                              (other) =>
                                other.runtime !== attachedRuntime &&
                                (other.attachedThreadIds.has(input.threadId) ||
                                  (mcpCredentialId !== undefined &&
                                    other.mcpCredentialIdByThread.get(input.threadId) ===
                                      mcpCredentialId)),
                            )
                              ? Effect.void
                              : clearMcpSession(input.threadId, mcpCredentialId),
                          ),
                        );
                      }),
                    ),
                  ),
            ),
          );
          return threadAttachment
            .withLock(threadAttachmentKey(input), attach)
            .pipe(Effect.ensuring(Effect.sync(dropReservation)));
        });

      // Marks only the entry this runtime belongs to: a released or replaced session must not
      // gain a busy turn that never ends. Succeeds with whether the turn was marked.
      const markBusy = (
        providerSessionId: ProviderSessionId,
        turnKey: string,
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const marked = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (
                entry === undefined ||
                entry.runtime !== runtime ||
                changingCredentials.has(runtime.instanceId)
              ) {
                return [undefined, current] as const;
              }
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns: new Set(entry.busyTurns).add(turnKey),
                idleFiber: null,
                pinnedSinceMs: null,
              });
              return [{ idleFiber: entry.idleFiber }, updated] as const;
            });
            if (marked === undefined) return false;
            yield* cancelIdleFiber(marked.idleFiber);
            return true;
          }),
        );

      const markIdle = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        runOrdinal: number,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            yield* Ref.update(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined) {
                return current;
              }
              const busyTurns = new Set(entry.busyTurns);
              busyTurns.delete(busyTurnKey(providerThreadId, runOrdinal));
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns,
              });
              return updated;
            });
            yield* scheduleIdleReleaseInternal(providerSessionId);
            yield* scheduleThreadUnload(providerSessionId, providerThreadId);
          }),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
        const prefix = busyTurnPrefix(providerThreadId);
        for (const turnKey of entry.busyTurns) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const updateIdleThreadUnload = (
        providerSessionId: ProviderSessionId,
        threadId: ThreadId,
        update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) return [undefined, current] as const;
          const previous = entry.idleThreadUnloads.get(threadId);
          const next = update(previous);
          const idleThreadUnloads = new Map(entry.idleThreadUnloads);
          if (next === undefined) idleThreadUnloads.delete(threadId);
          else idleThreadUnloads.set(threadId, next);
          const updated = new Map(current);
          updated.set(key, { ...entry, idleThreadUnloads });
          return [previous, updated] as const;
        });

      /**
       * Called before the thread is resumed or given a turn, so an unload
       * cannot land between a resume that found the thread loaded and the turn
       * that relies on it.
       */
      const holdThreadLoaded = Effect.fn("ProviderSessionManager.holdThreadLoaded")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThread: OrchestrationV2ProviderThread;
        }) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          if (
            entry === undefined ||
            !entry.supportsMultipleProviderThreads ||
            entry.exposedRuntime.unloadThread === undefined ||
            input.providerThread.nativeThreadRef === null
          ) {
            return;
          }
          const previous = yield* updateIdleThreadUnload(
            input.providerSessionId,
            input.threadId,
            (current) => ({
              providerThread: input.providerThread,
              generation: (current?.generation ?? 0) + 1,
              fiber: null,
            }),
          );
          yield* cancelIdleFiber(previous?.fiber ?? null);
        },
      );

      const scheduleThreadUnload = Effect.fn("ProviderSessionManager.scheduleThreadUnload")(
        function* (providerSessionId: ProviderSessionId, providerThreadId: ProviderThreadId) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (entry === undefined || hasBusyTurn(entry, providerThreadId)) return;
          const tracked = Array.from(entry.idleThreadUnloads).find(
            ([, pending]) => pending.providerThread.id === providerThreadId,
          );
          if (tracked === undefined) return;
          const [threadId, pending] = tracked;
          const generation = pending.generation + 1;
          const fiber = yield* Effect.sleep(Duration.millis(idleTimeoutMs)).pipe(
            Effect.andThen(unloadIdleThread({ providerSessionId, threadId, generation })),
            Effect.forkIn(layerScope),
          );
          const previous = yield* updateIdleThreadUnload(providerSessionId, threadId, (current) =>
            current?.generation === pending.generation
              ? { ...current, generation, fiber }
              : current,
          );
          yield* cancelIdleFiber(
            previous?.generation === pending.generation ? previous.fiber : fiber,
          );
        },
      );

      const unloadIdleThread = Effect.fn("ProviderSessionManager.unloadIdleThread")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly generation: number;
        }): Effect.fn.Return<void> {
          const outcome = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const key = sessionKey(input.providerSessionId);
              const entry = (yield* Ref.get(sessions)).get(key);
              const pending = entry?.idleThreadUnloads.get(input.threadId);
              const unloadThread = entry?.exposedRuntime.unloadThread;
              if (
                entry === undefined ||
                pending === undefined ||
                pending.generation !== input.generation ||
                unloadThread === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                hasBusyTurn(entry, pending.providerThread.id)
              ) {
                return "skipped" as const;
              }
              // Unloading kills background terminals; keep threads with pending work loaded.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(pending.providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (hasPendingWork) return "deferred" as const;
              const unloading = yield* Ref.modify(sessions, (current) => {
                const latest = current.get(key);
                if (
                  latest?.runtime !== entry.runtime ||
                  latest.idleThreadUnloads.get(input.threadId)?.generation !== input.generation
                ) {
                  return [false, current] as const;
                }
                const loadedProviderThreadKeyByThread = new Map(
                  latest.loadedProviderThreadKeyByThread,
                );
                loadedProviderThreadKeyByThread.delete(input.threadId);
                const idleThreadUnloads = new Map(latest.idleThreadUnloads);
                idleThreadUnloads.delete(input.threadId);
                const updated = new Map(current);
                updated.set(key, {
                  ...latest,
                  loadedProviderThreadKeyByThread,
                  idleThreadUnloads,
                });
                return [true, updated] as const;
              });
              if (!unloading) return "skipped" as const;
              yield* unloadThread({ providerThread: pending.providerThread }).pipe(
                Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerThreadId: pending.providerThread.id,
                    cause,
                  }),
                ),
              );
              return "unloaded" as const;
            }),
          );
          // Wait outside the lock so the next attach is not blocked.
          if (outcome === "deferred") {
            yield* Effect.sleep(Duration.millis(idleTimeoutMs));
            return yield* unloadIdleThread(input);
          }
        },
      );

      const observeActivity = (
        providerSessionId: ProviderSessionId,
        activity: Effect.Effect<void, ProviderSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              providerSessionId,
              cause,
            }),
          ),
        );

      const makeEventSubscription = Effect.fn("ProviderSessionManager.makeEventSubscription")(
        function* (
          subscribers: Ref.Ref<
            ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
          >,
        ): Effect.fn.Return<ProviderAdapter.ProviderAdapterV2EventSubscription> {
          const queue = yield* Queue.unbounded<ProviderSessionEventSignal, Cause.Done>();
          const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
          yield* Ref.update(subscribers, (current) => {
            const updated = new Map(current);
            updated.set(subscriberId, queue);
            return updated;
          });
          // Unread signals are dropped on close, also after the manager ended the queue, so no barrier waits on a reader that left.
          const close = Ref.modify(subscribers, (current) => {
            if (!current.has(subscriberId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.delete(subscriberId);
            return [true, updated] as const;
          }).pipe(
            Effect.flatMap((removed) =>
              Queue.clear(queue).pipe(
                Effect.flatMap(passBarriers),
                Effect.andThen(removed ? Queue.end(queue) : Effect.void),
                Effect.asVoid,
              ),
            ),
          );
          let barrierFlush: Effect.Effect<boolean> = Effect.succeed(true);
          // One signal per pull: a barrier is taken only once the reader asks for the next event.
          const nextEvent: Effect.Effect<
            ProviderAdapter.ProviderAdapterV2Event,
            ProviderAdapter.ProviderAdapterV2Error | Cause.Done
          > = Queue.take(queue).pipe(
            Effect.flatMap((signal) => {
              switch (signal.type) {
                case "event":
                  return Effect.succeed(signal.event);
                case "barrier":
                  return Effect.suspend(() => barrierFlush).pipe(
                    Effect.flatMap((stored) => Deferred.succeed(signal.passed, stored)),
                    Effect.ensuring(Deferred.succeed(signal.passed, false)),
                    Effect.andThen(Effect.suspend(() => nextEvent)),
                  );
                case "failure":
                  return Effect.failCause(signal.cause);
              }
            }),
          );
          const events = Stream.fromEffectRepeat(nextEvent).pipe(Stream.ensuring(close));
          const setBarrierFlush = (flush: Effect.Effect<boolean>) =>
            Effect.sync(() => {
              barrierFlush = flush;
            });
          return {
            events,
            close,
            setBarrierFlush,
          } satisfies ProviderAdapter.ProviderAdapterV2EventSubscription;
        },
      );

      const decorateRuntime = (
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        eventSubscribers: Ref.Ref<
          ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
        >,
      ): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
        const providerSessionId = runtime.providerSessionId;
        const subscribeEvents = makeEventSubscription(eventSubscribers);
        const turnMetrics = (operation: string, model?: string) =>
          withMetrics({
            counter: providerTurnsTotal,
            ...(operation === "send" ? { timer: providerTurnDuration } : {}),
            attributes: {
              provider: runtime.driver,
              operation,
              modelFamily: normalizeModelMetricLabel(model),
            },
          });
        // Every root turn holds the session until its turn.terminal: an idle release would stop the
        // provider mid-turn. Failed or stopped calls may omit turn.terminal, so they clear the turn.
        const runAsBusyTurn = (
          input: ProviderAdapter.ProviderAdapterV2TurnInput,
          call: Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>,
        ) =>
          observeActivity(
            providerSessionId,
            ensureThreadAttached({
              providerSessionId,
              threadId: input.threadId,
              providerInstanceId: runtime.instanceId,
            }),
          ).pipe(
            Effect.andThen(requireReviewSession(runtime.driver, input)),
            // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
            Effect.andThen(
              holdThreadLoaded({
                providerSessionId,
                threadId: input.threadId,
                providerThread: input.providerThread,
              }),
            ),
            Effect.andThen(
              Effect.acquireUseRelease(
                markBusy(
                  providerSessionId,
                  busyTurnKey(input.providerThread.id, input.runOrdinal),
                  runtime,
                ).pipe(
                  Effect.mapError((cause) =>
                    ProviderAdapter.executionProfileRefusal(runtime.driver, input, cause),
                  ),
                  // A release between attach and markBusy leaves nothing to mark: fail the
                  // start instead of running it on a runtime being torn down.
                  Effect.flatMap((marked) =>
                    marked
                      ? Effect.void
                      : Effect.fail(
                          new ProviderAdapter.ProviderAdapterTurnStartError({
                            driver: runtime.driver,
                            threadId: input.threadId,
                            providerThreadId: input.providerThread.id,
                            runId: input.runId,
                            beforePrompt: true,
                            cause: changingCredentials.has(runtime.instanceId)
                              ? "Provider sign-in is changing. Try again after it finishes."
                              : "The provider session was released while the turn started.",
                          }),
                        ),
                  ),
                ),
                () => call,
                (_, exit) =>
                  Exit.isFailure(exit)
                    ? observeActivity(
                        providerSessionId,
                        markIdle(providerSessionId, input.providerThread.id, input.runOrdinal),
                      )
                    : Effect.void,
              ),
            ),
          );
        const { compactThread, adoptTurn } = runtime;
        return {
          ...runtime,
          subscribeEvents,
          events: Stream.unwrap(
            subscribeEvents.pipe(Effect.map((subscription) => subscription.events)),
          ),
          ensureThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(runtime.ensureThread(input)),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.threadId,
                  providerThreadKey: providerThreadLoadKey({
                    providerThread,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                  }),
                }),
              ),
            ),
          resumeThread: (input) => {
            const threadId = input.threadId ?? input.providerThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return runtime.resumeThread(input);
            }
            const providerThreadKey = providerThreadLoadKey({
              providerThread: input.providerThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            return observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(
                holdThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                isProviderThreadLoaded({ providerSessionId, threadId, providerThreadKey }),
              ),
              Effect.flatMap((loaded) =>
                loaded
                  ? (
                      runtime.loadedThreadNeedsResume?.(input.providerThread) ??
                      Effect.succeed(false)
                    ).pipe(
                      Effect.flatMap((needsResume) =>
                        needsResume
                          ? runtime.resumeThread(input)
                          : Effect.succeed(input.providerThread),
                      ),
                    )
                  : runtime.resumeThread(input),
              ),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThreadKey: providerThreadLoadKey({
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                }),
              ),
            );
          },
          forkThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.targetThreadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(runtime.forkThread(input)),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.targetThreadId,
                  providerThreadKey: providerThreadLoadKey({
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                }),
              ),
            ),
          startTurn: (input) =>
            runAsBusyTurn(
              input,
              ProviderAdapter.dispatchProviderTurn(runtime, input, "start").pipe(
                turnMetrics("send", input.modelSelection.model),
              ),
            ),
          ...(compactThread === undefined
            ? {}
            : {
                compactThread: (input) =>
                  runAsBusyTurn(
                    input,
                    ProviderAdapter.dispatchProviderTurn(runtime, input, "compact").pipe(
                      turnMetrics("compact", input.modelSelection.model),
                    ),
                  ),
              }),
          ...(adoptTurn === undefined
            ? {}
            : {
                adoptTurn: (input) =>
                  runAsBusyTurn(
                    input.turnInput,
                    adoptTurn(input).pipe(
                      turnMetrics("adopt", input.turnInput.modelSelection.model),
                    ),
                  ),
              }),
          steerTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(runtime.steerTurn(input).pipe(turnMetrics("steer"))),
            ),
          // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
          interruptTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime.interruptTurn(input).pipe(
                  Effect.timeoutOrElse({
                    duration: PROVIDER_INTERRUPT_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver: runtime.driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId: input.providerTurnId,
                          timeoutMs: PROVIDER_INTERRUPT_TIMEOUT_MS,
                        }),
                      ),
                  }),
                  turnMetrics("interrupt"),
                ),
              ),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime
                  .respondToRuntimeRequest(input)
                  .pipe(turnMetrics("runtime-request-response")),
              ),
            ),
        };
      };

      const persistProviderSessionUpdate = Effect.fn(
        "ProviderSessionManager.persistProviderSessionUpdate",
      )(
        function* (
          entry: LiveSessionEntry,
          event: Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { readonly type: "provider_session.updated" }
          >,
        ) {
          const current = (yield* Ref.get(sessions)).get(
            sessionKey(entry.runtime.providerSessionId),
          );
          if (current?.runtime !== entry.runtime) {
            return;
          }
          yield* writeProviderSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "provider-session.updated",
            payload: event.providerSession,
          });
        },
        (effect, entry, _event) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              }),
            ),
          ),
      );

      const startEventPump = Effect.fnUntraced(function* (entry: LiveSessionEntry) {
        let stoppedByProvider = false;
        // A session host's process is outside the server's process group, so the signal does not
        // stop it, and a planned update keeps it: its events up to the detach must be persisted.
        const hostedOutsideProcessGroup =
          Option.isSome(sessionHostOption) &&
          (yield* sessionHostOption.value.hostsProviderSession(entry.runtime.providerSessionId));
        const handlePumpedEvent = (
          event: ProviderAdapter.ProviderAdapterV2Event,
        ): Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> => {
          if (!shutdownSignal.received) return persistPumpedEvent(event);
          if (!hostedOutsideProcessGroup) return Effect.void;
          return Effect.flatMap(isPlannedUpdateShutdown, (planned) =>
            planned ? persistPumpedEvent(event) : Effect.void,
          );
        };
        const persistPumpedEvent = (
          event: ProviderAdapter.ProviderAdapterV2Event,
        ): Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> => {
          // Live output bypasses persistence and subscribers so floods cannot delay domain events.
          if (event.type === "command_output.delta") {
            return commandOutput.append(event);
          }
          const releaseLiveOutput =
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            !isOrchestrationV2WorkActive(event.turnItem.status)
              ? commandOutput.finish({
                  threadId: event.turnItem.threadId,
                  itemId: event.turnItem.id,
                })
              : Effect.void;
          if (
            event.type === "provider_session.updated" &&
            event.providerSession.status === "stopped"
          ) {
            stoppedByProvider = true;
          }
          return observeActivity(
            entry.runtime.providerSessionId,
            event.type === "turn.terminal"
              ? markIdle(entry.runtime.providerSessionId, event.providerThreadId, event.runOrdinal)
              : touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
          ).pipe(
            Effect.andThen(
              event.type === "provider_session.updated"
                ? persistProviderSessionUpdate(entry, event)
                : Effect.void,
            ),
            Effect.andThen(
              Effect.gen(function* () {
                if (
                  event.type === "provider_thread.updated" &&
                  event.providerThread.status === "error"
                ) {
                  const threadId = event.providerThread.appThreadId;
                  yield* Ref.update(sessions, (sessions) => {
                    const key = sessionKey(entry.runtime.providerSessionId);
                    const latest = sessions.get(key);
                    if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                    const loadedProviderThreadKeyByThread = new Map(
                      latest.loadedProviderThreadKeyByThread,
                    );
                    loadedProviderThreadKeyByThread.delete(threadId);
                    return new Map(sessions).set(key, {
                      ...latest,
                      loadedProviderThreadKeyByThread,
                    });
                  });
                }
                // Some providers can block before a run subscriber exists
                // (project trust, login, or session-switch hooks). Persist
                // their runless request artifacts directly so the normal T3
                // request UI can answer them and unblock session setup.
                const threadId = sessionScopedRuntimeRequestThreadId(event);
                if (threadId !== undefined) {
                  yield* Effect.gen(function* () {
                    const current = (yield* Ref.get(sessions)).get(
                      sessionKey(entry.runtime.providerSessionId),
                    );
                    if (current?.runtime !== entry.runtime) return;
                    yield* providerEventIngestor
                      .ingestNormalized({
                        providerSessionId: entry.runtime.providerSessionId,
                        providerInstanceId: entry.runtime.instanceId,
                        threadId,
                        event,
                      })
                      .pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProviderAdapter.ProviderAdapterEventStreamError({
                              driver: entry.runtime.driver,
                              providerSessionId: entry.runtime.providerSessionId,
                              cause,
                            }),
                        ),
                      );
                  }).pipe(entry.requestEventPermit.withPermits(1));
                  return;
                }
                yield* publishToSubscribers(entry.eventSubscribers, { type: "event", event });
                yield* releaseLiveOutput;
              }),
            ),
          );
        };
        return yield* entry.runtime.events.pipe(
          Stream.tap(() =>
            Effect.clockWith((clock) =>
              Ref.set(entry.lastProviderEventAtMs, clock.currentTimeMillisUnsafe()),
            ),
          ),
          Stream.runForEach((event) =>
            Effect.suspend(() => handlePumpedEvent(event)).pipe(
              Effect.ensuring(SubscriptionRef.update(entry.handledEvents, (count) => count + 1)),
            ),
          ),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              if (shutdownSignal.received) return;
              // The detach for an update ends the stream; the next server takes the process over,
              // so the shutdown owns this session and its run stays running.
              if (yield* isEntryDetachedForUpdate(entry)) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByProvider && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        cause: "Provider event stream ended unexpectedly.",
                      }),
                    );
              yield* publishToSubscribers(entry.eventSubscribers, {
                type: "failure",
                cause,
              });
              yield* Ref.set(entry.eventSubscribers, new Map());
              // lastError is the thread banner, so it gets the same bounded
              // message as a failed turn; the raw cause survives only in the log.
              yield* Effect.logWarning("orchestration-v2.provider-session-runtime-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              });
              yield* releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                reason: "runtime_error",
                detail: makeProviderFailure({ cause }).message,
              }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            }),
          ),
          Effect.forkIn(layerScope),
        );
      });

      const prepareDetachForUpdate: ProviderSessionManagerV2Shape["prepareDetachForUpdate"] =
        Effect.fn("ProviderSessionManager.prepareDetachForUpdate")(function* (providerSessionId) {
          const entry = (yield* Ref.get(sessions)).get(
            sessionKey(ProviderSessionId.make(providerSessionId)),
          );
          const drainForDetach = entry?.runtime.drainForDetach;
          if (entry === undefined || drainForDetach === undefined) return undefined;
          const drain = Effect.gen(function* () {
            const emitted = yield* drainForDetach;
            yield* SubscriptionRef.changes(entry.handledEvents).pipe(
              Stream.takeUntil((handled) => handled >= emitted),
              Stream.runDrain,
            );
            const barriers = yield* Effect.forEach(
              (yield* Ref.get(entry.eventSubscribers)).values(),
              (queue) =>
                Effect.gen(function* () {
                  const passed = yield* Deferred.make<boolean>();
                  const queued = yield* Queue.offer(queue, { type: "barrier", passed });
                  if (!queued) yield* Deferred.succeed(passed, true);
                  return passed;
                }),
            );
            const passed = yield* Effect.forEach(barriers, Deferred.await);
            if (passed.includes(false)) {
              return yield* new ProviderSessionDetachDrainError({
                providerSessionId: entry.runtime.providerSessionId,
              });
            }
          });
          return { threadIds: [...entry.attachedThreadIds], drain };
        });

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        // A close that ran late before shutdown shares the releases' deadline; one a shutdown release
        // gives up on has had its deadline already.
        const earlierLateCloses = [...lateScopeCloses];
        const releaseActiveSessions = Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
        const awaitEarlierLateCloses = Fiber.awaitAll(earlierLateCloses).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
          Effect.flatMap((done) =>
            Option.isNone(done)
              ? Effect.logWarning("orchestration-v2.provider-session-late-scope-closes-timeout", {
                  count: earlierLateCloses.length,
                  timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
                })
              : Effect.void,
          ),
        );
        yield* Effect.all([releaseActiveSessions, awaitEarlierLateCloses], {
          concurrency: "unbounded",
          discard: true,
        });
      });
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      return ProviderSessionManagerV2.of({
        shutdown,
        prepareDetachForUpdate,
        reserveIdleCredentialBinding,
        open: (input) =>
          sessionOpen
            .withLock(
              input.providerSessionId,
              Effect.gen(function* () {
                const cwd = input.runtimePolicy.cwd;
                if (cwd !== null) {
                  const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                    Effect.map((stat) => stat.type === "Directory"),
                    Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
                  );
                  if (!workspaceIsDirectory) {
                    return yield* new ProviderWorkspaceMissingError({
                      threadId: input.threadId,
                      cwd,
                    });
                  }
                }
                const key = sessionKey(input.providerSessionId);
                let existing = (yield* Ref.get(sessions)).get(key);
                // Every thread the taken-over process serves is adopted into the one session.
                if (
                  input.adoptRunningProcess === true &&
                  existing !== undefined &&
                  existing.adoptedProcess !== true
                ) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause:
                      "This provider session is already live; there is no process left to take over.",
                  });
                }
                // A taken-over process only finishes the turns it was running; later turns get a process
                // started with this server's MCP credential and instructions.
                if (
                  input.adoptRunningProcess !== true &&
                  existing?.adoptedProcess === true &&
                  existing.busyTurns.size === 0
                ) {
                  yield* releaseEntry({
                    providerSessionId: input.providerSessionId,
                    reason: "idle_timeout",
                    detail: "The provider process taken over after the update finished its turn.",
                  }).pipe(logReleaseFailure(input.providerSessionId));
                  existing = undefined;
                }
                if (existing !== undefined) {
                  const attached = existing.attachedThreadIds.has(input.threadId);
                  if (
                    input.runtimePolicy.reviewAssignment !== undefined &&
                    [...existing.attachedThreadIds].some((threadId) => threadId !== input.threadId)
                  ) {
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: new McpProviderSession.ReviewAssignmentRefusedError({
                        reason: "a restricted review cannot join a shared provider session",
                      }),
                    });
                  }
                  if (!attached && !existing.supportsMultipleProviderThreads) {
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                    });
                  }
                  if (!attached) yield* agentScope.clear(input.threadId);
                  yield* ensureThreadAttached({
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerInstanceId: existing.runtime.instanceId,
                    ...(input.adoptRunningProcess === true
                      ? {
                          prepareCredential: prepareAdoptedMcpSession({
                            threadId: input.threadId,
                            providerSessionId: input.providerSessionId,
                            instanceId: existing.runtime.instanceId,
                          }),
                        }
                      : {}),
                  });
                  yield* touchActivity(input.providerSessionId);
                  return existing.exposedRuntime;
                }

                const adapter = yield* registry.get(input.modelSelection.instanceId).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
                );
                // Only credential setup, the adapter handshake and the attach write may be interrupted, each
                // with its cleanup; elsewhere a session would be left unregistered or without its event pump.
                return yield* Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    const prepared = yield* restore(
                      input.adoptRunningProcess === true
                        ? prepareAdoptedMcpSession({
                            threadId: input.threadId,
                            providerSessionId: input.providerSessionId,
                            instanceId: input.modelSelection.instanceId,
                          })
                        : prepareMcpSession(
                            input.threadId,
                            input.modelSelection.instanceId,
                            input.runtimePolicy.reviewAssignment,
                          ).pipe(
                            Effect.mapError(
                              (cause) =>
                                new ProviderSessionOpenError({
                                  instanceId: input.modelSelection.instanceId,
                                  providerSessionId: input.providerSessionId,
                                  cause,
                                }),
                            ),
                          ),
                    );
                    const mcpCredentialId = prepared.mcpCredentialId;
                    let reservationDropped = mcpCredentialId === undefined;
                    const dropReservation = Effect.sync(() => {
                      if (!reservationDropped && mcpCredentialId !== undefined) {
                        reservationDropped = true;
                        dropMcpCredentialReservation(input.threadId, mcpCredentialId);
                      }
                    });
                    const sessionScope = yield* Scope.fork(sessionScopes);
                    // A runtime can still own its cwd after removal from the live-session map.
                    if (cwd !== null) scopeWorkspaces.set(sessionScope, cwd);
                    yield* agentScope.clear(input.threadId);
                    const runtime = yield* restore(
                      adapter
                        .openSession({
                          threadId: input.threadId,
                          providerSessionId: input.providerSessionId,
                          modelSelection: input.modelSelection,
                          runtimePolicy: input.runtimePolicy,
                          ...(input.resumeFromSession === undefined
                            ? {}
                            : { resumeFromSession: input.resumeFromSession }),
                          ...(input.initialNativeThreadId === undefined
                            ? {}
                            : { initialNativeThreadId: input.initialNativeThreadId }),
                          ...(input.initialProviderItemIdentityVersion === undefined
                            ? {}
                            : {
                                initialProviderItemIdentityVersion:
                                  input.initialProviderItemIdentityVersion,
                              }),
                          ...(input.initialPinnedSystemInstructions === undefined
                            ? {}
                            : {
                                initialPinnedSystemInstructions:
                                  input.initialPinnedSystemInstructions,
                              }),
                          ...(input.adoptRunningProcess === true
                            ? { adoptRunningProcess: true as const }
                            : {}),
                        })
                        .pipe(Effect.provideService(Scope.Scope, sessionScope)),
                    ).pipe(
                      // Bound scope close after cleanup; a wedged finalizer must not hold the open lock or interrupter.
                      Effect.onError(() =>
                        dropReservation.pipe(
                          Effect.andThen(
                            prepared.issued
                              ? clearMcpSession(input.threadId, mcpCredentialId)
                              : Effect.void,
                          ),
                          Effect.ensuring(
                            closeScopeWithin(sessionScope, {
                              providerSessionId: input.providerSessionId,
                              reason: "open_failed",
                            }),
                          ),
                        ),
                      ),
                      Effect.mapError(
                        (cause) =>
                          new ProviderSessionOpenError({
                            instanceId: input.modelSelection.instanceId,
                            providerSessionId: input.providerSessionId,
                            cause,
                          }),
                      ),
                      withMetrics({
                        counter: providerSessionsTotal,
                        attributes: { provider: adapter.driver, operation: "open" },
                      }),
                    );
                    const eventSubscribers = yield* Ref.make<
                      ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
                    >(new Map());
                    const exposedRuntime = decorateRuntime(runtime, eventSubscribers);
                    const entry: LiveSessionEntry = {
                      attachedThreadIds: new Set([input.threadId]),
                      loadedProviderThreadKeyByThread: new Map(),
                      mcpCredentialIdByThread:
                        mcpCredentialId === undefined
                          ? new Map()
                          : new Map([[input.threadId, mcpCredentialId]]),
                      supportsMultipleProviderThreads:
                        runtime.providerSession.capabilities.sessions
                          .supportsMultipleProviderThreadsPerSession,
                      runtime,
                      exposedRuntime,
                      eventSubscribers,
                      requestEventPermit: yield* Semaphore.make(1),
                      scope: sessionScope,
                      idleGeneration: 0,
                      busyTurns: new Set(),
                      idleFiber: null,
                      pinnedSinceMs: null,
                      idleThreadUnloads: new Map(),
                      lastProviderEventAtMs: yield* Ref.make(yield* Clock.currentTimeMillis),
                      adoptedProcess: input.adoptRunningProcess === true,
                      handledEvents: yield* SubscriptionRef.make(0),
                    };
                    yield* Ref.update(sessions, (current) => {
                      const updated = new Map(current);
                      updated.set(key, entry);
                      return updated;
                    });
                    yield* dropReservation;
                    yield* restore(
                      withActivityError(
                        input.providerSessionId,
                        writeProviderSessionEvents({
                          runtime,
                          threadIds: [input.threadId],
                          type: "provider-session.attached",
                          payload: runtime.providerSession,
                        }),
                      ),
                    ).pipe(
                      // Release on interruption too; no event pump or idle timer exists to clean up yet.
                      Effect.onError((cause) =>
                        releaseEntry(
                          Cause.hasInterruptsOnly(cause)
                            ? {
                                providerSessionId: input.providerSessionId,
                                reason: "manual_shutdown",
                                detail: "The provider session start was interrupted.",
                              }
                            : {
                                providerSessionId: input.providerSessionId,
                                reason: "runtime_error",
                                detail: "Failed to persist the provider-session attachment.",
                              },
                        ).pipe(logReleaseFailure(input.providerSessionId)),
                      ),
                    );
                    yield* startEventPump(entry);
                    yield* scheduleIdleRelease(input.providerSessionId);
                    return exposedRuntime;
                  }),
                );
              }),
            )
            .pipe(trackOpeningSession(input), (opening) =>
              withWorkspaceProcessStart(opening, [input.runtimePolicy.cwd]),
            ),
        occupiedWorkspaces: Effect.sync(() => [...scopeWorkspaces.values()]),
        isLive: (providerSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => current.has(sessionKey(providerSessionId))),
          ),
        get: Effect.fn("ProviderSessionManager.get")(
          function* (providerSessionId) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry === undefined) {
              return Option.none<ProviderAdapter.ProviderAdapterV2SessionRuntime>();
            }
            yield* touchActivity(providerSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionLookupError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        close: (providerSessionId) =>
          releaseEntry({ providerSessionId, reason: "manual_shutdown" }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId,
                  cause,
                }),
            ),
          ),
        closeInstance: Effect.fn("ProviderSessionManager.closeInstance")(
          function* (instanceId) {
            const active = [...(yield* Ref.get(sessions)).values()].filter(
              (entry) => entry.runtime.instanceId === instanceId,
            );
            const outcomes = yield* Effect.forEach(
              active,
              (entry) =>
                releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  detail: `Provider instance ${instanceId} logged out.`,
                }).pipe(Effect.exit),
              { concurrency: "unbounded" },
            );
            const failure = outcomes.find(Exit.isFailure);
            if (failure !== undefined && Exit.isFailure(failure)) {
              return yield* Effect.failCause(failure.cause);
            }
          },
          (effect, instanceId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionCloseError({
                    providerSessionId: ProviderSessionId.make(
                      `provider-session:provider-instance:${instanceId}`,
                    ),
                    cause,
                  }),
              ),
            ),
        ),
        release: releaseEntry,
        releaseUnlessBusy: Effect.fn("ProviderSessionManager.releaseUnlessBusy")(function* (input) {
          return yield* releaseEntryAndReport({
            providerSessionId: input.providerSessionId,
            reason: input.reason,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            keepIfBusyOtherThan: input.ownProviderThreadIds,
          });
        }),
        releaseIfSilent: Effect.fn("ProviderSessionManager.releaseIfSilent")(function* (input) {
          return yield* releaseEntryAndReport({
            providerSessionId: input.providerSessionId,
            reason: "runtime_error",
            detail: input.detail,
            keepIfEventAfterMs: (yield* Clock.currentTimeMillis) - input.silentForMs,
          });
        }),
        otherWorkingThreads: Effect.fn("ProviderSessionManager.otherWorkingThreads")(
          function* (input) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (entry === undefined || !entry.supportsMultipleProviderThreads) return [];
            return yield* Effect.filter(
              [...entry.attachedThreadIds].filter((threadId) => threadId !== input.threadId),
              (threadId) =>
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"]),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.some((run) => WORKING_RUN_STATUSES.has(run.status)) ||
                    (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                ),
            );
          },
        ),
        detach: Effect.fn("ProviderSessionManager.detach")(
          function* (input) {
            const key = sessionKey(input.providerSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
            if (currentEntry?.supportsMultipleProviderThreads === true) {
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(input.threadId, [
                  "providerThreads",
                  "providerTurns",
                ]),
              );
              if (Option.isSome(projection)) {
                const providerThreads = new Map(
                  projection.value.providerThreads
                    .filter((thread) => thread.providerSessionId === input.providerSessionId)
                    .map((thread) => [thread.id, thread] as const),
                );
                detachedProviderThreads = [...providerThreads.values()];
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        providerThread: providerThreads.get(turn.providerThreadId)!,
                        providerTurnId: turn.id,
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }
            }
            const detachResult = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                return [
                  Option.none<{
                    readonly entry: LiveSessionEntry;
                    readonly idleUnloadFiber: Fiber.Fiber<void, never> | null;
                  }>(),
                  current,
                ] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              const loadedProviderThreadKeyByThread = new Map(
                entry.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const idleThreadUnloads = new Map(entry.idleThreadUnloads);
              idleThreadUnloads.delete(input.threadId);
              const updatedEntry = {
                ...entry,
                attachedThreadIds,
                loadedProviderThreadKeyByThread,
                mcpCredentialIdByThread,
                idleThreadUnloads,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              return [
                Option.some({
                  entry: updatedEntry,
                  idleUnloadFiber: entry.idleThreadUnloads.get(input.threadId)?.fiber ?? null,
                }),
                updated,
              ] as const;
            });
            if (Option.isSome(detachResult)) {
              yield* cancelIdleFiber(detachResult.value.idleUnloadFiber);
            }
            const detached = Option.map(detachResult, (result) => result.entry);
            // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
            if (input.revokeMcpCredential === true) {
              yield* clearMcpSession(input.threadId);
            }
            if (Option.isNone(detached)) {
              return;
            }
            if (
              detached.value.attachedThreadIds.size === 0 &&
              !detached.value.supportsMultipleProviderThreads
            ) {
              yield* releaseEntry({
                providerSessionId: input.providerSessionId,
                reason: "manual_shutdown",
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                detachedThreadId: input.threadId,
              });
              return;
            }
            const unloadThread = detached.value.exposedRuntime.unloadThread;
            if (detached.value.supportsMultipleProviderThreads && unloadThread !== undefined) {
              // Serialize unload with attachment so attached threads stay loaded and later attaches resume after unload.
              yield* threadAttachment.withLock(
                threadAttachmentKey(input),
                Effect.gen(function* () {
                  const entry = (yield* Ref.get(sessions)).get(key);
                  if (
                    entry?.runtime !== detached.value.runtime ||
                    entry.attachedThreadIds.has(input.threadId)
                  ) {
                    return;
                  }
                  yield* Effect.forEach(
                    detachedProviderThreads.filter((thread) => thread.nativeThreadRef !== null),
                    (providerThread) =>
                      unloadThread({ providerThread }).pipe(
                        Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-unload-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerThreadId: providerThread.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                    { concurrency: 1, discard: true },
                  );
                }),
              );
            }
            yield* scheduleIdleRelease(input.providerSessionId);
          },
          (effect, input) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  new ProviderSessionReleaseError({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
                ),
              ),
            ),
        ),
      } satisfies ProviderSessionManagerV2Shape);
    }),
  );

export const layer = layerWithOptions();
