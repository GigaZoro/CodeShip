import { GuestShareId, ProjectId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

export const liveThreadShell = (
  id: ThreadId,
  modes: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly activeRunId?: RunId | null;
  } = {},
): OrchestrationV2ThreadShell => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id,
    projectId: ProjectId.make("project:mcp-test"),
    title: id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: modes.runtimeMode ?? "full-access",
    interactionMode: modes.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    latestRunId: null,
    activeRunId: modes.activeRunId === undefined ? RunId.make("run:mcp-test") : modes.activeRunId,
    status: "running",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

export const threadRecordsFromShell = (
  getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"],
): Pick<
  ThreadManagement.ThreadManagementService["Service"],
  "getThreadShell" | "getThreadRecords"
> => ({
  getThreadShell,
  getThreadRecords: ((threadId: ThreadId) =>
    getThreadShell(threadId).pipe(
      Effect.flatMap((shell) => {
        if (shell === null) {
          return Effect.fail(
            new OrchestratorProjectionError({
              threadId,
              cause: new ProjectionStoreThreadNotFoundError({ threadId }),
            }),
          );
        }
        const projection = idleThreadProjection(shell);
        const guestShare =
          shell.readOnlyGuestShare === true
            ? {
                id: GuestShareId.make(`guest:${threadId}`),
                host: "guest.example.test",
                createdAt: "2026-01-01T00:00:00.000Z",
                expiresAt: "2026-01-02T00:00:00.000Z",
                guestName: null,
                messages: [],
                access: "read-only" as const,
              }
            : projection.thread.guestShare;
        return Effect.succeed({
          ...projection,
          thread: { ...projection.thread, ...(guestShare !== undefined ? { guestShare } : {}) },
        });
      }),
    )) as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"],
});

export const liveThreadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)(
  threadRecordsFromShell((threadId) => Effect.succeed(liveThreadShell(threadId))),
);

export const idleThreadProjection = (
  shell: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadProjection => {
  const {
    status: _status,
    activeRunId: _activeRunId,
    latestRunId: _latestRunId,
    pendingRuntimeRequest: _pendingRuntimeRequest,
    latestVisibleMessage: _latestVisibleMessage,
    latestUserMessageAt: _latestUserMessageAt,
    hasActionableProposedPlan: _hasActionableProposedPlan,
    itemCount: _itemCount,
    visibleItemCount: _visibleItemCount,
    lastVisitedAt,
    ...thread
  } = shell;
  return {
    thread: { ...thread, lastVisitedAt: lastVisitedAt ?? null },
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
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: shell.updatedAt,
  };
};
