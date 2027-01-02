import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectionReplay from "../../orchestration-v2/testkit/ProjectionReplay.ts";
import { runMigrations } from "../Migrations.ts";
import migration121 from "./121_RefusedBeforeStartDelegations.ts";

const storesLayer = ProjectionReplay.layer.pipe(
  Layer.provideMerge(
    EventSink.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
    ),
  ),
);

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" } satisfies ModelSelection;
const projectId = ProjectId.make("project:refused-before-start");
const stamp = DateTime.makeUnsafe("2027-01-01T18:45:00.000Z");
const parentThreadId = ThreadId.make("thread:parent");
const parentRunId = RunId.make("run:parent");
const parentRootNodeId = NodeId.make("node:parent:root");

const makeThread = (id: ThreadId, forkedFromNodeId?: NodeId): OrchestrationV2AppThread => ({
  createdBy: "agent",
  creationSource: "mcp",
  id,
  projectId,
  title: id,
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage:
    forkedFromNodeId === undefined
      ? { parentThreadId: null, relationshipToParent: null, rootThreadId: id }
      : {
          parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: parentThreadId,
        },
  forkedFrom: forkedFromNodeId === undefined ? null : { type: "node", nodeId: forkedFromNodeId },
  activeProviderThreadId: null,
  createdAt: stamp,
  updatedAt: stamp,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const makeSubagent = (
  id: NodeId,
  overrides: Partial<OrchestrationV2Subagent>,
): OrchestrationV2Subagent => ({
  id,
  threadId: parentThreadId,
  runId: parentRunId,
  parentNodeId: parentRootNodeId,
  origin: "app_owned",
  createdBy: "agent",
  driver,
  providerInstanceId: instanceId,
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: `Task ${id}`,
  title: `Title ${id}`,
  model: "gpt-5.4",
  workKey: "AB#24856",
  status: "failed",
  result: "Failed",
  startedAt: stamp,
  completedAt: stamp,
  updatedAt: stamp,
  ...overrides,
});

const makeRun = (
  id: RunId,
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2Run>,
): OrchestrationV2Run => ({
  id,
  threadId,
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
  userMessageId: MessageId.make(`message:${id}`),
  rootNodeId: NodeId.make(`node:root:${id}`),
  activeAttemptId: null,
  status: "failed",
  requestedAt: stamp,
  startedAt: null,
  completedAt: stamp,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

it.effect(
  "121 backfills only proven unstarted local root tasks, leaves legacy remote rows for peer reconciliation, indexes itemDelegateLimitReached, and survives rebuild",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toCodeShipMigrationInclusive: 120 });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;

        const localUnstartedId = NodeId.make("node:local-unstarted");
        const localUnstartedChild = ThreadId.make("thread:local-unstarted");
        const localPostStartId = NodeId.make("node:local-post-start");
        const localPostStartChild = ThreadId.make("thread:local-post-start");
        const localDeliveredTurnId = NodeId.make("node:local-delivered-turn");
        const localDeliveredTurnChild = ThreadId.make("thread:local-delivered-turn");
        const localCancelledId = NodeId.make("node:local-cancelled");
        const localCancelledChild = ThreadId.make("thread:local-cancelled");
        const localFollowupId = NodeId.make("node:local-followup");
        const localNoRunsId = NodeId.make("node:local-no-runs");
        const localNoRunsChild = ThreadId.make("thread:local-no-runs");
        const remoteLegacyRefusalId = NodeId.make("node:remote-legacy-refusal");

        const events: Array<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("event:thread:parent"),
            type: "thread.created",
            threadId: parentThreadId,
            occurredAt: stamp,
            payload: makeThread(parentThreadId),
          },
          // 1. Proven unstarted local root task (running event + terminal failed event).
          {
            id: EventId.make("event:thread:local-unstarted"),
            type: "thread.created",
            threadId: localUnstartedChild,
            occurredAt: stamp,
            payload: makeThread(localUnstartedChild, localUnstartedId),
          },
          {
            id: EventId.make("event:run:local-unstarted"),
            type: "run.created",
            threadId: localUnstartedChild,
            runId: RunId.make("run:local-unstarted"),
            occurredAt: stamp,
            payload: makeRun(RunId.make("run:local-unstarted"), localUnstartedChild, {
              status: "failed",
              startedAt: null,
            }),
          },
          {
            id: EventId.make("event:subagent:local-unstarted:running"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: localUnstartedId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: makeSubagent(localUnstartedId, {
              childThreadId: localUnstartedChild,
              status: "running",
              result: null,
              completedAt: null,
            }),
          },
          {
            id: EventId.make("event:subagent:local-unstarted:failed"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: localUnstartedId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: makeSubagent(localUnstartedId, {
              childThreadId: localUnstartedChild,
              status: "failed",
              result: "Workspace preparation failed.",
            }),
          },
          // 2. Local post-start failure (startedAt set) — must stay counted.
          {
            id: EventId.make("event:thread:local-post-start"),
            type: "thread.created",
            threadId: localPostStartChild,
            occurredAt: stamp,
            payload: makeThread(localPostStartChild, localPostStartId),
          },
          {
            id: EventId.make("event:run:local-post-start"),
            type: "run.created",
            threadId: localPostStartChild,
            runId: RunId.make("run:local-post-start"),
            occurredAt: stamp,
            payload: makeRun(RunId.make("run:local-post-start"), localPostStartChild, {
              status: "failed",
              startedAt: stamp,
            }),
          },
          {
            id: EventId.make("event:subagent:local-post-start"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: localPostStartId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: makeSubagent(localPostStartId, {
              childThreadId: localPostStartChild,
              status: "failed",
              result: "Tests failed.",
            }),
          },
          // 3. Local failure with a delivered provider turn — must stay counted.
          {
            id: EventId.make("event:thread:local-delivered-turn"),
            type: "thread.created",
            threadId: localDeliveredTurnChild,
            occurredAt: stamp,
            payload: makeThread(localDeliveredTurnChild, localDeliveredTurnId),
          },
          {
            id: EventId.make("event:run:local-delivered-turn"),
            type: "run.created",
            threadId: localDeliveredTurnChild,
            runId: RunId.make("run:local-delivered-turn"),
            occurredAt: stamp,
            payload: makeRun(RunId.make("run:local-delivered-turn"), localDeliveredTurnChild, {
              status: "failed",
              startedAt: null,
            }),
          },
          {
            id: EventId.make("event:pturn:local-delivered-turn"),
            type: "provider-turn.updated",
            threadId: localDeliveredTurnChild,
            runId: RunId.make("run:local-delivered-turn"),
            nodeId: NodeId.make("node:root:run:local-delivered-turn"),
            driver,
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: {
              id: ProviderTurnId.make("pturn:local-delivered-turn"),
              providerThreadId: ProviderThreadId.make(`provider-thread:${localDeliveredTurnChild}`),
              nodeId: NodeId.make("node:root:run:local-delivered-turn"),
              runAttemptId: RunAttemptId.make("attempt:local-delivered-turn"),
              nativeTurnRef: null,
              ordinal: 1,
              status: "failed",
              startedAt: stamp,
              completedAt: stamp,
            },
          },
          {
            id: EventId.make("event:subagent:local-delivered-turn"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: localDeliveredTurnId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: makeSubagent(localDeliveredTurnId, {
              childThreadId: localDeliveredTurnChild,
              status: "failed",
              result: "Turn failed.",
            }),
          },
          // 4. Local cancelled unstarted task — must stay counted.
          {
            id: EventId.make("event:thread:local-cancelled"),
            type: "thread.created",
            threadId: localCancelledChild,
            occurredAt: stamp,
            payload: makeThread(localCancelledChild, localCancelledId),
          },
          {
            id: EventId.make("event:run:local-cancelled"),
            type: "run.created",
            threadId: localCancelledChild,
            runId: RunId.make("run:local-cancelled"),
            occurredAt: stamp,
            payload: makeRun(RunId.make("run:local-cancelled"), localCancelledChild, {
              status: "cancelled",
              startedAt: null,
            }),
          },
          {
            id: EventId.make("event:subagent:local-cancelled"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: localCancelledId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: makeSubagent(localCancelledId, {
              childThreadId: localCancelledChild,
              status: "cancelled",
              result: "Cancelled.",
            }),
          },
          // 5. Local follow-up on the unstarted child — not the root task, must stay counted.
          {
            id: EventId.make("event:subagent:local-followup"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: localFollowupId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: makeSubagent(localFollowupId, {
              childThreadId: localUnstartedChild,
              status: "failed",
              result: "Follow-up failed.",
            }),
          },
          // 6. Local failed task with missing runs — ambiguous, must stay counted.
          {
            id: EventId.make("event:thread:local-no-runs"),
            type: "thread.created",
            threadId: localNoRunsChild,
            occurredAt: stamp,
            payload: makeThread(localNoRunsChild, localNoRunsId),
          },
          {
            id: EventId.make("event:subagent:local-no-runs"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: localNoRunsId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: makeSubagent(localNoRunsId, {
              childThreadId: localNoRunsChild,
              status: "failed",
              result: "No runs recorded.",
            }),
          },
          // 7. Legacy remote failed row with disk_full text + stoppedThere: true —
          // MUST stay counted until peer reconciliation confirms thread_not_found.
          {
            id: EventId.make("event:subagent:remote-legacy-refusal"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: remoteLegacyRefusalId,
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: instanceId,
            occurredAt: stamp,
            payload: makeSubagent(remoteLegacyRefusalId, {
              driver: ProviderDriverKind.make("remote"),
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("environment:box"),
                threadId: ThreadId.make("thread:remote-legacy"),
                label: "Box",
                stoppedThere: true,
              },
              status: "failed",
              result:
                "The task could not be started in Box: The worktree volume has 44300000000 bytes free. Free up space until at least 50 GiB is available and retry.",
            }),
          },
        ];

        yield* eventSink.write({ events });

        yield* runMigrations({ toCodeShipMigrationInclusive: 121 });

        const checkProjected = Effect.gen(function* () {
          const { subagents } = yield* store.getThreadRecords(parentThreadId, ["subagents"]);
          const byId = new Map(subagents.map((row) => [row.id, row.refusedBeforeStart]));
          assert.equal(byId.get(localUnstartedId), true);
          assert.isUndefined(byId.get(localPostStartId));
          assert.isUndefined(byId.get(localDeliveredTurnId));
          assert.isUndefined(byId.get(localCancelledId));
          assert.isUndefined(byId.get(localFollowupId));
          assert.isUndefined(byId.get(localNoRunsId));
          assert.isUndefined(byId.get(remoteLegacyRefusalId));
        });
        yield* checkProjected;

        // Running event must not receive refusedBeforeStart; terminal failed event must.
        const unstartedEvents = yield* sql<{
          readonly event_id: string;
          readonly refused: string | null;
        }>`
          SELECT event_id, json_type(payload_json, '$.refusedBeforeStart') AS refused
          FROM orchestration_events
          WHERE event_id IN (
            'event:subagent:local-unstarted:running',
            'event:subagent:local-unstarted:failed'
          )
          ORDER BY event_id
        `;
        assert.deepEqual(unstartedEvents, [
          { event_id: "event:subagent:local-unstarted:failed", refused: "true" },
          { event_id: "event:subagent:local-unstarted:running", refused: null },
        ]);

        // Idempotent when run again.
        const snapshot = yield* sql`
          SELECT subagent_id, payload_json FROM orchestration_v2_projection_subagents ORDER BY subagent_id
        `;
        yield* migration121;
        assert.deepEqual(
          yield* sql`
            SELECT subagent_id, payload_json FROM orchestration_v2_projection_subagents ORDER BY subagent_id
          `,
          snapshot,
        );

        // Full projection rebuild reproduces identical refusedBeforeStart state.
        const replay = yield* ProjectionReplay.ProjectionReplay;
        assert.isTrue((yield* replay.rebuild).valid);
        yield* checkProjected;

        // Malformed JSON row must not break the partial index or itemDelegateLimitReached.
        const stampIso = DateTime.formatIso(stamp);
        yield* sql`INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
          child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json
        ) VALUES (
          'node:malformed', ${parentThreadId}, ${parentRunId}, ${parentRootNodeId}, 'codex',
          NULL, NULL, 'app_owned', 'failed', ${stampIso}, ${stampIso}, ${stampIso}, '{not-valid-json'
        )`;
        assert.isFalse(yield* store.itemDelegateLimitReached("AB#24856"));

        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT 1 FROM orchestration_v2_projection_subagents AS reviewer
          WHERE CASE WHEN json_valid(reviewer.payload_json) THEN json_extract(reviewer.payload_json, '$.workKey') END = 'AB#24856'
            AND CASE WHEN json_valid(reviewer.payload_json) THEN json_type(reviewer.payload_json, '$.refusedBeforeStart') END IS NOT 'true'
          LIMIT 1 OFFSET 11
        `;
        assert.isTrue(
          plan.some((row) => row.detail.includes("orchestration_v2_item_delegate_limit")),
          `Expected query plan to use orchestration_v2_item_delegate_limit, got: ${JSON.stringify(plan)}`,
        );
      }).pipe(Effect.provide(storesLayer));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
