import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import routeParkedAutoRuns from "./119_RouteParkedAutoRuns.ts";

// Built after the earlier migrations: the stores read projection tables when they start.
const storesLayer = ProjectionReplay.layer.pipe(
  Layer.provideMerge(
    EventSink.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
    ),
  ),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.5" };
const at = DateTime.makeUnsafe("2026-12-28T00:00:00.000Z");

/** An Auto chat whose queued message the server parked, after it waited as `before` says. */
const parkedChat = (
  name: string,
  before: Partial<OrchestrationV2Run>,
  createdBy: OrchestrationV2ConversationMessage["createdBy"] = "agent",
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const threadId = ThreadId.make(`thread:${name}`);
  const runId = RunId.make(`run:${name}`);
  const messageId = MessageId.make(`message:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "agent",
    creationSource: "mcp",
    id: threadId,
    projectId: ProjectId.make("project:parked-auto-runs"),
    title: name,
    providerInstanceId,
    modelSelection,
    autoRouteOwnerRunId: runId,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    activeProviderThreadId: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const queued: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: messageId,
    rootNodeId: null,
    activeAttemptId: null,
    status: "queued",
    queuePosition: 1,
    requestedAt: at,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const runEvent = (type: "run.created" | "run.updated", payload: OrchestrationV2Run) => ({
    id: EventId.make(`event:${name}:${type}`),
    type,
    threadId,
    runId,
    providerInstanceId,
    occurredAt: at,
    payload,
  });
  return [
    {
      id: EventId.make(`event:${name}:thread`),
      type: "thread.created",
      threadId,
      occurredAt: at,
      payload: thread,
    },
    {
      id: EventId.make(`event:${name}:message`),
      type: "message.updated",
      threadId,
      runId,
      occurredAt: at,
      payload: {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text: name,
        attachments: [],
        streaming: false,
        createdBy,
        creationSource: createdBy === "user" ? "web" : "mcp",
        createdAt: at,
        updatedAt: at,
      },
    },
    runEvent("run.created", { ...queued, ...before }),
    runEvent("run.updated", { ...queued, queueHeld: true, queueNeedsAutoRoute: true }),
  ];
};

it.effect("117 releases the Auto messages only the server parked, and keeps that on rebuild", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 118 });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventSink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* eventSink.write({
        events: [
          ...parkedChat("behind-a-turn", {}),
          ...parkedChat("in-line-for-a-slot", { queueHeld: true, queueHeldByRepoCap: true }),
          ...parkedChat("typed", {}, "user"),
          ...parkedChat("paused-before", { queueHeld: true }),
          ...parkedChat("stopped-after", {}),
          ...parkedChat("compacted", {}),
        ],
      });
      yield* sql`DELETE FROM orchestration_events
        WHERE stream_id = 'thread:compacted' AND event_type = 'run.created'`;
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('command:stop', 'thread.stop', 'thread', 'thread:stopped-after',
          '2026-12-28T00:00:01.000Z', 1, 'accepted')`;

      yield* runMigrations({ toCodeShipMigrationInclusive: 119 });

      const names = [
        "behind-a-turn",
        "in-line-for-a-slot",
        "typed",
        "paused-before",
        "stopped-after",
        "compacted",
      ];
      const readHolds = Effect.forEach(names, (name) =>
        store.getThreadRecords(ThreadId.make(`thread:${name}`), ["runs"]).pipe(
          Effect.map(({ runs: [run] }) => ({
            name,
            held: run?.queueHeld,
            inLine: run?.queueHeldByRepoCap,
            needsRoute: run?.queueNeedsAutoRoute,
          })),
        ),
      );
      const holds = names.map((name) => ({
        name,
        held: name !== "behind-a-turn",
        inLine: name === "in-line-for-a-slot" ? true : undefined,
        needsRoute: true as const,
      }));
      assert.deepEqual(yield* readHolds, holds);
      // The server looks for a route only for the released ones.
      assert.deepEqual(
        (yield* store.getQueuedAutoRuns()).map((run) => run.id),
        [RunId.make("run:behind-a-turn"), RunId.make("run:in-line-for-a-slot")],
      );

      const readRows = Effect.all([
        sql`SELECT * FROM orchestration_v2_projection_runs ORDER BY run_id`,
        sql`SELECT * FROM orchestration_events ORDER BY sequence`,
      ]);
      const migrated = yield* readRows;
      yield* routeParkedAutoRuns;
      assert.deepEqual(yield* readRows, migrated);

      const replay = yield* ProjectionReplay.ProjectionReplay;
      assert.isTrue((yield* replay.rebuild).valid);
      assert.deepEqual(yield* readHolds, holds);
    }).pipe(Effect.provide(storesLayer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
