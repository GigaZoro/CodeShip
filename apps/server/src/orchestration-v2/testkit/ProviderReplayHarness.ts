import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as ProviderSkillsTestkit from "../../provider/ProviderSkills.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import type * as SqlClient from "effect/sql/SqlClient";
import type { MigrationError } from "effect/sql/Migrator";
import type { SqlError } from "effect/sql/SqlError";

import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as WorktreeOwnershipStore from "../../workspace/WorktreeOwnershipStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as MemoryAdmission from "../../resourceTelemetry/MemoryAdmission.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import type * as ReviewAssignmentRegistry from "../../mcp/ReviewAssignmentRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import type * as AccountRouting from "../AccountRouting.ts";
import * as AutoDecisionRecord from "../AutoDecisionRecord.ts";
import { NetworkProbe } from "../NetworkProbe.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as CheckpointCaptureService from "../CheckpointCaptureService.ts";
import * as CheckpointService from "../CheckpointService.ts";
import * as CheckpointRollbackService from "../CheckpointRollbackService.ts";
import * as CommandPolicy from "../CommandPolicy.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as ContextHandoffService from "../ContextHandoffService.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as ThreadViewers from "../ThreadViewers.ts";
import * as EventStore from "../EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as MemoryAdmissionQueue from "../MemoryAdmissionQueue.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionMaintenance from "../ProjectionMaintenance.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "../ProviderContinuationService.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import { makeReplayServerConfig } from "./ReplayServerConfig.ts";
import * as CommandOutputRecorder from "./CommandOutputRecorder.ts";
import * as ProviderSwitchService from "../ProviderSwitchService.ts";
import * as ProviderTurnControlService from "../ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../ProviderTurnStartService.ts";
import * as ProviderTurnStartServiceTestkit from "../ProviderTurnStartService.testkit.ts";
import * as McpAppModelContext from "../../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../../preview/PreviewAgentActivity.ts";
import * as RunExecutionService from "../RunExecutionService.ts";
import * as RunFinalizationService from "../RunFinalizationService.ts";
import * as ThreadTitleRegenerationService from "../ThreadTitleRegenerationService.ts";
import * as RuntimePolicy from "../RuntimePolicy.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../../workspace/TaskFolderStore.ts";
import * as TurnItemPositionStore from "../TurnItemPositionStore.ts";
import * as RuntimeRequestService from "../RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import * as ThreadForkService from "../ThreadForkService.ts";
import * as WorkspaceGuard from "../../workspace/WorkspaceGuardService.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStepError,
  type OrchestratorV2Scenario,
  type OrchestratorV2ScenarioResult,
} from "./OrchestratorScenario.ts";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@t3tools/provider-testing/replayGate";

export { makeReplayServerConfig };

export interface OrchestratorV2ProviderReplayScenario<
  Transcript extends ProviderReplayTranscript = ProviderReplayTranscript,
> extends OrchestratorV2Scenario {
  readonly transcript: Transcript;
  readonly runtimePolicyOverride?: RuntimePolicy.RuntimePolicyV2Override;
}

export interface OrchestratorV2ProviderReplayHarness<
  Transcript extends ProviderReplayTranscript = ProviderReplayTranscript,
  Error = never,
> {
  readonly driver: ProviderDriverKind;
  readonly decodeTranscript: (
    transcript: ProviderReplayTranscript,
  ) => Effect.Effect<Transcript, Error>;
  readonly makeProviderAdapterRegistryLayer: (
    transcript: Transcript,
    options?: { readonly replayGate?: ProviderReplayGate },
  ) => Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    McpProviderSessions.McpProviderSessions
  >;
}

const makeMemoryCheckpointStoreLayer = (): Layer.Layer<CheckpointStore.CheckpointStore> =>
  Layer.sync(CheckpointStore.CheckpointStore, () => {
    const refsByCwd = new Map<string, Set<CheckpointRef>>();
    const refsFor = (cwd: string) => {
      let refs = refsByCwd.get(cwd);
      if (refs === undefined) {
        refs = new Set<CheckpointRef>();
        refsByCwd.set(cwd, refs);
      }
      return refs;
    };
    return CheckpointStore.CheckpointStore.of({
      isGitRepository: Effect.fn("CheckpointStore.CheckpointStore.isGitRepository")(function* (
        cwd: string,
      ) {
        return cwd.trim().length > 0;
      }),
      captureCheckpoint: Effect.fn("CheckpointStore.CheckpointStore.captureCheckpoint")(function* ({
        cwd,
        checkpointRef,
      }) {
        refsFor(cwd).add(checkpointRef);
        return null;
      }),
      resolveCleanHead: Effect.fn("CheckpointStore.CheckpointStore.resolveCleanHead")(function* () {
        return null;
      }),
      cleanWorktreeMatchesCheckpoint: () => Effect.succeed(false),
      captureHeadCheckpoint: Effect.fn("CheckpointStore.CheckpointStore.captureHeadCheckpoint")(
        function* ({ cwd, checkpointRef }) {
          refsFor(cwd).add(checkpointRef);
        },
      ),
      hasCheckpointRef: Effect.fn("CheckpointStore.CheckpointStore.hasCheckpointRef")(function* ({
        cwd,
        checkpointRef,
      }) {
        return refsByCwd.get(cwd)?.has(checkpointRef) ?? false;
      }),
      restoreCheckpoint: Effect.fn("CheckpointStore.CheckpointStore.restoreCheckpoint")(function* ({
        cwd,
        checkpointRef,
        fallbackToHead,
      }) {
        return (refsByCwd.get(cwd)?.has(checkpointRef) ?? false) || fallbackToHead === true;
      }),
      diffCheckpoints: Effect.fn("CheckpointStore.CheckpointStore.diffCheckpoints")(function* () {
        return "";
      }),
      listAuthoredPaths: Effect.fn("CheckpointStore.CheckpointStore.listAuthoredPaths")(
        function* () {
          return null;
        },
      ),
      deleteCheckpointRefs: Effect.fn("CheckpointStore.CheckpointStore.deleteCheckpointRefs")(
        function* ({ cwd, checkpointRefs }) {
          const refs = refsByCwd.get(cwd);
          if (refs === undefined) return;
          for (const ref of checkpointRefs) refs.delete(ref);
        },
      ),
    });
  });

export function runOrchestratorV2ProviderReplayScenario<
  Transcript extends ProviderReplayTranscript,
  Error,
>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly managedPolicy?: ManagedPolicyDocument;
    readonly providerInstances?: Partial<
      ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
    >;
    readonly inMemoryCheckpoints?: boolean;
  } = {},
): Effect.Effect<
  OrchestratorV2ScenarioResult,
  | Orchestrator.OrchestratorV2Error
  | OrchestratorV2ScenarioStepError
  | Error
  | MigrationError
  | PlatformError.PlatformError
  | SqlError,
  never
> {
  const replayGate = makeProviderReplayGate(
    scenario.steps?.flatMap((step) =>
      step.type === "release_replay_gate" || step.type === "release_replay_gate_after_waiting"
        ? [step.label]
        : [],
    ) ?? [],
  );
  const layer = layerProviderReplay(scenario, harness, {
    ...options,
    replayGate,
  });

  return Effect.gen(function* () {
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const result = yield* runOrchestratorV2Scenario(scenario, {
      replayGate,
      closeProviderSession: sessions.close,
    });
    const recorder = yield* CommandOutputRecorder.CommandOutputRecorder;
    return { ...result, commandOutput: yield* recorder.snapshot };
  }).pipe(Effect.provide(layer));
}

export function layerProviderReplay<Transcript extends ProviderReplayTranscript, Error>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly managedPolicy?: ManagedPolicyDocument;
    readonly replayGate?: ProviderReplayGate;
    readonly providerInstances?: Partial<
      ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
    >;
    readonly inMemoryCheckpoints?: boolean;
  } = {},
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EffectOutbox.EffectOutboxV2
  | EventSink.EventSinkV2
  | CommandOutputRecorder.CommandOutputRecorder
  | ProviderSessionManager.ProviderSessionManagerV2
  | ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
  Error | MigrationError | PlatformError.PlatformError | SqlError
> {
  const layerRegistry = harness.makeProviderAdapterRegistryLayer(
    scenario.transcript,
    options.replayGate === undefined ? {} : { replayGate: options.replayGate },
  );
  return layerWithRegistry(scenario, layerRegistry, options);
}

export function layerWithRegistry<Error>(
  scenario: Pick<OrchestratorV2ProviderReplayScenario, "name" | "runtimePolicyOverride">,
  registryLayer: Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    McpProviderSessions.McpProviderSessions
  >,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly retryThreadsAfterNetworkErrors?: boolean;
    /**
     * Admits held automatic starts as production does, with memory always to spare. On by default
     * only with an effect worker or a recovery: a test that drives the effect worker itself owns
     * admission too, and may run a memory admission queue of its own.
     */
    readonly runMemoryAdmission?: boolean;
    /** Lets a test hold a projection read open to order concurrent dispatches. */
    readonly wrapProjectionStore?: (
      store: ProjectionStore.ProjectionStoreV2Shape,
    ) => ProjectionStore.ProjectionStoreV2Shape;
    readonly wrapEventStore?: (
      store: EventStore.EventStoreV2["Service"],
    ) => EventStore.EventStoreV2["Service"];
    readonly wrapEffectOutbox?: (
      outbox: EffectOutbox.EffectOutboxV2Shape,
    ) => EffectOutbox.EffectOutboxV2Shape;
    /** Lets a test refuse or count what the effect and continuation workers dispatch. */
    readonly wrapThreadDispatch?: (
      dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"],
    ) => ThreadManagementService.ThreadManagementService["Service"]["dispatch"];
    /** Lets a test fail the project reads of the workspace folders alone, not the orchestrator's. */
    readonly wrapWorkspaceFoldersProjectStore?: (
      store: ProjectStore.ProjectStoreV2["Service"],
    ) => ProjectStore.ProjectStoreV2["Service"];
    readonly managedPolicy?: ManagedPolicyDocument;
    /** The instances the ingestor reads snapshots from, such as an endpoint behind a hub. */
    readonly providerInstances?: Partial<
      ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
    >;
    readonly inMemoryCheckpoints?: boolean;
    /**
     * Real MCP credentials, and the review read broker when the layer has one. Without it the
     * session manager configures no MCP and refuses every restricted review.
     */
    readonly mcp?: Layer.Layer<
      McpSessionRegistry.McpSessionRegistry | ReviewAssignmentRegistry.ReviewAssignmentRegistry
    >;
    readonly providerRegistry?: Layer.Layer<ProviderRegistry.ProviderRegistry>;
    /** What a turn start rechecks an account Auto chose with. Without it, every such start fails. */
    readonly autoAccounts?: Layer.Layer<
      AccountRouting.AccountRouting | ProviderRegistry.ProviderRegistry
    >;
  } = {},
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectOutbox.EffectOutboxV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EventSink.EventSinkV2
  | ProjectionStore.ProjectionStoreV2
  | CommandReceiptStore.CommandReceiptStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService
  | CommandOutputRecorder.CommandOutputRecorder
  | ThreadCommandExecutor.ThreadCommandExecutor,
  Error | MigrationError | PlatformError.PlatformError | SqlError
> {
  const layerServerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    makeReplayServerConfig(scenario.name).pipe(Effect.orDie),
  ).pipe(Layer.provide(NodeServices.layer));
  // A thread without a worktree would otherwise fall back to process.cwd(), so checkpoints
  // would run git against the checkout running the tests and race its other users.
  const layerScenarioWorkspacePolicy = Layer.effect(
    RuntimePolicy.RuntimePolicyV2,
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace(
        scenario.name.replace(/[^a-z0-9_-]+/gi, "-"),
      ).pipe(Effect.orDie);
      return {
        resolve: (input) =>
          Effect.succeed({
            runtimeMode: input.thread.runtimeMode,
            interactionMode: input.thread.interactionMode,
            cwd: input.thread.worktreePath ?? workspace,
            ...(input.thread.reviewAssignment === undefined
              ? {}
              : { reviewAssignment: input.thread.reviewAssignment }),
          }),
      };
    }),
  );
  const layerRuntimeBase =
    scenario.runtimePolicyOverride === undefined
      ? layerScenarioWorkspacePolicy
      : RuntimePolicy.layerWithOverride(scenario.runtimePolicyOverride).pipe(
          Layer.provide(layerScenarioWorkspacePolicy),
        );
  const layerDatabase = WorktreeOwnershipStore.layer.pipe(
    Layer.provideMerge(options.databaseLayer ?? SqlitePersistence.layerMemory),
  );
  // Share one continuation queue across adapters, orchestrator, and worker through layer memoization.
  const layerContinuationRequests =
    options.runContinuationWorker === true ? ProviderContinuationRequests.layer : Layer.empty;
  const layerProvidedRegistry = registryLayer.pipe(
    Layer.provide(Layer.merge(layerContinuationRequests, McpProviderSessions.layer)),
  );
  const layerServerSettings = Layer.unwrap(
    Effect.map(ManagedPolicy.fromDocument("/test/policy.json", options.managedPolicy), (policy) =>
      ServerSettings.layerTest(
        {
          responseStreamingMode: "turn",
          ...(options.retryThreadsAfterNetworkErrors === undefined
            ? {}
            : { retryThreadsAfterNetworkErrors: options.retryThreadsAfterNetworkErrors }),
          ...(options.continueThreadsAfterServerUpdate === undefined
            ? {}
            : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
        },
        policy.summary,
      ),
    ),
  ).pipe(Layer.orDie);
  const wrapEffectOutbox = options.wrapEffectOutbox;
  const layerEffectOutboxProvided = (
    wrapEffectOutbox === undefined
      ? EffectOutbox.layer
      : Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.map(EffectOutbox.EffectOutboxV2, wrapEffectOutbox),
        ).pipe(Layer.provide(EffectOutbox.layer))
  ).pipe(Layer.provide(layerDatabase));
  const wrapProjectionStore = options.wrapProjectionStore;
  const layerProjectionStore =
    wrapProjectionStore === undefined
      ? ProjectionStore.layer
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            return wrapProjectionStore(yield* ProjectionStore.ProjectionStoreV2);
          }),
        ).pipe(Layer.provide(ProjectionStore.layer));
  const wrapEventStore = options.wrapEventStore;
  const layerEventStore =
    wrapEventStore === undefined
      ? EventStore.layer
      : Layer.effect(
          EventStore.EventStoreV2,
          Effect.map(EventStore.EventStoreV2, wrapEventStore),
        ).pipe(Layer.provide(EventStore.layer));
  const layerStores = Layer.mergeAll(
    layerEventStore,
    layerProjectionStore,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    layerEffectOutboxProvided,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(layerDatabase));
  const layerEventSinkProvided = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDatabase, ThreadViewers.layer)),
  );
  const layerRuntime = RuntimePolicy.layerEnforcingCeiling.pipe(
    Layer.provide(Layer.merge(layerRuntimeBase, layerServerSettings)),
  );
  const layerCommandReceiptStoreProvided = CommandReceiptStore.layer.pipe(
    Layer.provide(layerDatabase),
  );
  const layerGitVcsDriver = GitVcsDriver.layer.pipe(
    Layer.provide(layerServerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerProviderEventIngestorProvided = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)(
          options.providerInstances ?? { getInstance: () => Effect.undefined },
        ),
        layerStores,
        layerEventSinkProvided,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        layerGitVcsDriver,
      ),
    ),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerServerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerCheckpointStore =
    options.inMemoryCheckpoints === true
      ? makeMemoryCheckpointStoreLayer()
      : CheckpointStore.layer.pipe(
          Layer.provide(layerVcsDriverRegistry),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
  const wrapWorkspaceFoldersProjectStore = options.wrapWorkspaceFoldersProjectStore;
  const layerWorkspaceFolders = WorkspaceFolders.layer.pipe(
    Layer.provide(
      wrapWorkspaceFoldersProjectStore === undefined
        ? Layer.empty
        : Layer.effect(
            ProjectStore.ProjectStoreV2,
            Effect.map(ProjectStore.ProjectStoreV2, wrapWorkspaceFoldersProjectStore),
          ).pipe(Layer.provide(layerStores)),
    ),
    Layer.provide(layerStores),
    Layer.provide(TaskFolderStore.layer.pipe(Layer.provide(layerDatabase))),
  );
  const layerCheckpointServiceProvided = CheckpointService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerCheckpointStore, IdAllocator.layer, layerWorkspaceFolders)),
  );
  const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
    Layer.provide(IdAllocator.layer),
  );
  const layerPersistence = Layer.mergeAll(
    layerStores,
    layerEventSinkProvided,
    layerCommandReceiptStoreProvided,
    IdAllocator.layer,
    layerProviderEventIngestorProvided,
  );
  const layerCommandOutputHubProvided = CommandOutputRecorder.layer.pipe(
    Layer.provide(Layer.merge(layerEventSinkProvided, layerStores)),
  );
  const layerProviderSessionManagerProvided = ProviderSessionManager.layerWithOptions({
    configureMcp: options.mcp !== undefined,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCommandOutputHubProvided,
        layerProvidedRegistry,
        layerEventSinkProvided,
        IdAllocator.layer,
        McpProviderSessions.layer,
        options.mcp ?? McpSessionRegistryTestkit.layer,
        layerProviderEventIngestorProvided,
        layerStores,
        ProviderInstallationGate.layer,
      ),
    ),
  );
  const layerProviderSwitchServiceProvided = ProviderSwitchService.layer.pipe(
    Layer.provide(layerProvidedRegistry),
  );
  const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        PreviewAgentActivity.layer,
        ThreadCommandExecutor.layer,
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerProviderEventIngestorProvided,
        layerServerSettings,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerProviderTurnStartServiceProvided = ProviderTurnStartService.layer.pipe(
    Layer.provide(ProviderSkillsTestkit.layer),
    Layer.provide(
      Layer.mergeAll(
        WorktreeSetupTracker.layer,
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
        Layer.mock(TerminalManager.TerminalManager)({
          activeWorkspaces: Effect.succeed([]),
        }),
        layerContextHandoffServiceProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerStores,
        layerProviderSessionManagerProvided,
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        layerRunExecutionServiceProvided,
        layerRuntime,
        layerServerConfig,
        layerServerSettings,
        WorkspaceGuard.layerNoop,
        ...(options.autoAccounts === undefined
          ? []
          : [
              options.autoAccounts,
              layerProvidedRegistry,
              Layer.succeed(NetworkProbe, Effect.succeed(true)),
            ]),
      ),
    ),
  );
  const layerProviderTurnControlServiceProvided = ProviderTurnControlService.layer.pipe(
    Layer.provide(ProviderSkillsTestkit.layer),
    Layer.provide(layerServerSettings),
    Layer.provide(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        layerEventSinkProvided,
        layerStores,
        layerProviderSessionManagerProvided,
        layerRunExecutionServiceProvided,
      ),
    ),
  );
  const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
    Layer.provide(Layer.merge(layerStores, layerProviderSessionManagerProvided)),
  );
  const layerCheckpointRollbackServiceProvided = CheckpointRollbackService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerStores,
        layerProviderSessionManagerProvided,
        ThreadCommandExecutor.layer,
        layerRuntime,
        layerServerConfig,
        layerServerSettings,
        WorkspaceGuard.layerNoop,
      ),
    ),
  );
  const layerCheckpointCaptureServiceProvided = CheckpointCaptureService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
    Layer.provide(Layer.merge(layerCheckpointCaptureServiceProvided, layerStores)),
  );
  const layerThreadTitleRegenerationTest = Layer.succeed(
    ThreadTitleRegenerationService.ThreadTitleRegenerationService,
    ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
      execute: Effect.fn("ThreadTitleRegenerationService.execute")(function () {
        return Effect.void;
      }),
    }),
  );
  const layerOrchestratorProvided = Orchestrator.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        AutoDecisionRecord.layer.pipe(Layer.provide(layerDatabase)),
        ...(options.providerRegistry === undefined ? [] : [options.providerRegistry]),
        layerCheckpointServiceProvided,
        CommandPolicy.layer,
        layerContextHandoffServiceProvided,
        layerPersistence,
        layerProvidedRegistry,
        layerContinuationRequests,
        layerRuntime,
        layerProviderSessionManagerProvided,
        layerProviderSwitchServiceProvided,
        layerRunExecutionServiceProvided,
        layerServerConfig,
        layerServerSettings,
        TaskFolderStore.layer.pipe(Layer.provide(layerDatabase)),
        layerWorkspaceFolders,
        ThreadForkService.layer,
        layerGitVcsDriver,
      ),
    ),
  );
  const layerThreadManagementProvided = Layer.unwrap(
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: options.wrapThreadDispatch?.(orchestrator.dispatch) ?? orchestrator.dispatch,
        getThreadRecords: orchestrator.getThreadRecords,
        getThreadProjection: orchestrator.getThreadProjection,
        deliverRunAbort: orchestrator.deliverRunAbort,
        recoverDelegatedTask: orchestrator.recoverDelegatedTask,
        cancelDelegatedTask: orchestrator.cancelDelegatedTask,
        delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
        // A Stop that holds the queue asks for this; a replayed thread has no app-owned tasks.
        stopDelegatedTasks: () => Effect.void,
        streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
      });
    }),
  ).pipe(Layer.provide(layerOrchestratorProvided));
  const layerContinuationWorkerProvided =
    options.runContinuationWorker === true
      ? ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerContinuationRequests,
              layerThreadManagementProvided,
              layerProviderSessionManagerProvided,
              IdAllocator.layer,
            ),
          ),
        )
      : Layer.empty;
  const layerEffectExecutorProvided = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerRunFinalizationServiceProvided.pipe(Layer.provide(layerThreadManagementProvided)),
        layerCheckpointRollbackServiceProvided,
        layerProviderSessionManagerProvided,
        layerProviderTurnControlServiceProvided,
        layerProviderTurnStartServiceProvided,
        layerRuntimeRequestServiceProvided,
        layerThreadTitleRegenerationTest,
        layerServerSettings,
        layerContinuationRequests,
        layerThreadManagementProvided,
        layerStores,
        ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase)),
      ),
    ),
  );
  const layerEffectWorkerProvided = EffectWorker.layer.pipe(
    Layer.provide(Layer.merge(layerStores, layerEffectExecutorProvided)),
  );
  // As in production, recovery hands a process that survived an update to the turn start
  // service, and the same session manager then serves the rest of the runtime.
  const layerRecoveryProvided = ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerServerSettings,
        layerProviderTurnStartServiceProvided,
      ),
    ),
  );
  const layerReplayRuntime = Layer.mergeAll(
    layerEffectOutboxProvided,
    layerOrchestratorProvided,
    layerRecoveryProvided,
    layerProviderSessionManagerProvided,
    layerEffectWorkerProvided,
    layerEventSinkProvided,
    layerStores,
    layerContinuationRequests,
    layerContinuationWorkerProvided,
    layerCommandOutputHubProvided,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const layerRuntimeWithWorker =
    options.runEffectWorker === false && options.recoverOnStartup !== true
      ? layerReplayRuntime
      : (() => {
          // Build recovery before runtime so it commits before the effect worker claims work.
          const layerStartupRecovery: Layer.Layer<
            never,
            Error | MigrationError | PlatformError.PlatformError | SqlError
          > =
            options.recoverOnStartup === true
              ? Layer.effectDiscard(
                  ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
                    (recovery) => recovery.recover,
                  ).pipe(Effect.orDie),
                ).pipe(
                  Layer.provide(layerRecoveryProvided),
                  Layer.provide(ProviderTurnStartServiceTestkit.layer),
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                )
              : Layer.empty;
          return Layer.effect(
            Orchestrator.OrchestratorV2,
            Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              yield* orchestrator.recoverDelegatedTasks;
              if (options.runEffectWorker !== false) {
                yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
              }
              return orchestrator;
            }),
          ).pipe(Layer.provideMerge(layerReplayRuntime), Layer.provide(layerStartupRecovery));
        })();
  const runMemoryAdmission =
    options.runMemoryAdmission ??
    (options.runEffectWorker !== false || options.recoverOnStartup === true);
  if (!runMemoryAdmission) return layerRuntimeWithWorker;
  return MemoryAdmissionQueue.layer.pipe(
    Layer.provide(Layer.merge(Scheduler.layer, MemoryAdmission.layerTest())),
    Layer.provideMerge(layerRuntimeWithWorker),
  );
}
