import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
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
import dropInheritedAutoRoute from "./118_ChildrenDropInheritedAutoRoute.ts";

// Built after the earlier migrations: the stores read projection tables when they start.
const storesLayer = ProjectionReplay.layer.pipe(
  Layer.provideMerge(
    EventSink.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
    ),
  ),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const named = { instanceId: providerInstanceId, model: "gpt-5.5" } satisfies ModelSelection;
const at = DateTime.makeUnsafe("2026-12-28T00:00:00.000Z");
const root = ThreadId.make("thread:root");
const rootRun = RunId.make("run:thread:root");
const autoRoute: AutoRouteDecision = {
  version: 1,
  selection: named,
  driver: ProviderDriverKind.make("codex"),
  entitlement: "codex-plan",
  decidedAt: "2026-12-27T23:00:00Z",
  workClass: "delegated",
  reason: "only_available",
  alternative: null,
  observedAt: null,
  resetsAt: null,
  inventory: "measured",
};

const thread = (
  id: ThreadId,
  relationshipToParent: OrchestrationV2AppThread["lineage"]["relationshipToParent"],
  autoRouteOwnerRunId: RunId,
): OrchestrationV2AppThread => ({
  createdBy: "agent",
  creationSource: "mcp",
  id,
  projectId: ProjectId.make("project:inherited-auto-route"),
  title: id,
  providerInstanceId,
  modelSelection: named,
  autoRouteOwnerRunId,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: {
    parentThreadId: relationshipToParent === null ? null : root,
    relationshipToParent,
    rootThreadId: root,
  },
  forkedFrom: null,
  activeProviderThreadId: null,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const queuedRun = (threadId: ThreadId): OrchestrationV2Run => ({
  id: RunId.make(`run:${threadId}`),
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: named,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${threadId}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "queued",
  queuePosition: 1,
  queueHeld: true,
  queueHeldByRepoCap: true,
  requestedAt: at,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

const threadEvents = (
  payload: OrchestrationV2AppThread,
): ReadonlyArray<OrchestrationV2DomainEvent> => [
  {
    id: EventId.make(`event:${payload.id}:created`),
    type: "thread.created",
    threadId: payload.id,
    occurredAt: at,
    payload,
  },
  // The later whole-thread event replaces the thread on rebuild, so it must lose the owner too.
  {
    id: EventId.make(`event:${payload.id}:renamed`),
    type: "thread.metadata-updated",
    threadId: payload.id,
    occurredAt: at,
    payload: { ...payload, title: `${payload.title} renamed` },
  },
];

const runEvent = (
  type: "run.created" | "run.updated",
  payload: OrchestrationV2Run,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${payload.id}:${type}`),
  type,
  threadId: payload.threadId,
  runId: payload.id,
  providerInstanceId,
  occurredAt: at,
  payload,
});

/** A child whose only run was parked when its slot came. */
const parkedChild = (
  name: string,
  created: Partial<OrchestrationV2Run> = {},
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const id = ThreadId.make(`thread:${name}`);
  const { queueHeldByRepoCap: _line, ...parked } = queuedRun(id);
  return [
    ...threadEvents(thread(id, "subagent", rootRun)),
    runEvent("run.created", { ...queuedRun(id), ...created }),
    runEvent("run.updated", { ...parked, queueNeedsAutoRoute: true }),
  ];
};

it.effect("116 drops a source's route owner from its children, and keeps that on rebuild", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 117 });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventSink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const fork = ThreadId.make("thread:fork");
      const ownRoute = ThreadId.make("thread:own-route");
      const ownRun = queuedRun(ownRoute);
      yield* eventSink.write({
        events: [
          ...threadEvents(thread(root, null, rootRun)),
          runEvent("run.created", { ...queuedRun(root), status: "completed", queueHeld: false }),
          ...threadEvents(thread(fork, "fork", rootRun)),
          ...threadEvents(thread(ownRoute, "subagent", ownRun.id)),
          runEvent("run.created", { ...ownRun, autoRoute }),
          ...parkedChild("named"),
          ...parkedChild("asked-for-auto", { autoRoute }),
          ...parkedChild("stopped"),
          ...parkedChild("compacted"),
        ],
      });
      yield* sql`DELETE FROM orchestration_events
        WHERE stream_id = 'thread:compacted' AND event_type = 'run.created'`;
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('command:stop', 'thread.stop', 'thread', 'thread:stopped',
          '2026-12-28T00:00:01.000Z', 1, 'accepted')`;

      const readThreads = Effect.forEach(
        [
          root,
          fork,
          ownRoute,
          ...["named", "asked-for-auto"].map((n) => ThreadId.make(`thread:${n}`)),
        ],
        (id) =>
          store
            .getThread(id)
            .pipe(
              Effect.map((row) => [
                row.autoRouteOwnerRunId,
                row.modelSelection.quotaAwareAuto === true,
              ]),
            ),
      );
      const readHolds = Effect.forEach(
        ["named", "asked-for-auto", "stopped", "compacted"],
        (name) =>
          store
            .getThreadRecords(ThreadId.make(`thread:${name}`), ["runs"])
            .pipe(
              Effect.map(({ runs: [run] }) => [
                run?.queueHeld,
                run?.queueHeldByRepoCap,
                run?.queueNeedsAutoRoute,
              ]),
            ),
      );

      yield* runMigrations({ toCodeShipMigrationInclusive: 118 });

      const threads = [
        [rootRun, false],
        [undefined, true],
        [ownRun.id, false],
        [undefined, false],
        [undefined, false],
      ];
      const parked = [true, undefined, true];
      const holds = [[true, true, undefined], parked, parked, parked];
      assert.deepEqual(yield* readThreads, threads);
      assert.deepEqual(yield* readHolds, holds);

      const readRows = Effect.all([
        sql`SELECT * FROM orchestration_v2_projection_threads ORDER BY thread_id`,
        sql`SELECT * FROM orchestration_v2_projection_runs ORDER BY run_id`,
        sql`SELECT * FROM orchestration_events ORDER BY sequence`,
      ]);
      const migrated = yield* readRows;
      yield* dropInheritedAutoRoute;
      assert.deepEqual(yield* readRows, migrated);

      const replay = yield* ProjectionReplay.ProjectionReplay;
      assert.isTrue((yield* replay.rebuild).valid);
      assert.deepEqual(yield* readThreads, threads);
      assert.deepEqual(yield* readHolds, holds);
    }).pipe(Effect.provide(storesLayer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
