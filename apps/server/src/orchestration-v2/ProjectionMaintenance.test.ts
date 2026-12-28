import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";
import { turnItemDetailResult } from "./WireProjection.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Turn item compaction",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function threadCreated(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  return {
    id: EventId.make("event:turn-item-compaction:thread"),
    type: "thread.created",
    threadId: thread.id,
    providerInstanceId,
    occurredAt: now,
    payload: thread,
  } satisfies OrchestrationV2DomainEvent;
}

const itemSpecs = [
  { key: "command", type: "command_execution", ordinal: 10 },
  { key: "reasoning", type: "reasoning", ordinal: 20 },
  { key: "todo", type: "todo_list", ordinal: 30 },
  { key: "commanded", type: "command_execution", ordinal: 40 },
] as const;

function itemEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  spec: (typeof itemSpecs)[number],
  revision: number,
  eventId = `event:turn-item-compaction:${spec.key}:${revision}`,
): OrchestrationV2DomainEvent {
  const id = TurnItemId.make(`turn-item:compaction:${spec.key}`);
  const growing = `${spec.key}:${revision}:` + "x".repeat((revision + 1) * 192);
  const completed = revision === 69;
  const base = {
    id,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: spec.ordinal,
    status: completed ? ("completed" as const) : ("running" as const),
    title: spec.key,
    startedAt: now,
    completedAt: completed ? now : null,
    updatedAt: now,
  };
  let payload: OrchestrationV2TurnItem;
  switch (spec.type) {
    case "command_execution":
      payload = {
        ...base,
        type: "command_execution",
        input: `run ${spec.key}`,
        output: growing,
      };
      break;
    case "reasoning":
      payload = { ...base, type: "reasoning", text: growing, streaming: !completed };
      break;
    case "todo_list":
      payload = {
        ...base,
        type: "todo_list",
        planId: PlanId.make("plan:turn-item-compaction"),
        steps: [{ id: "step", text: growing, status: completed ? "completed" : "running" }],
        explanation: growing,
      };
      break;
  }
  return {
    id: EventId.make(eventId),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload,
  };
}

function subagentEvents(
  threadId: ThreadId,
  now: DateTime.Utc,
  revision: number,
  eventSuffix = String(revision),
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const id = NodeId.make("subagent:turn-item-compaction");
  const prompt = revision === 0 ? "Review prompt A. ".repeat(40) : "Review prompt B. ".repeat(40);
  const progress = `Review progress ${revision}`;
  return [
    {
      id: EventId.make(`event:turn-item-compaction:subagent:${eventSuffix}`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:turn-item-compaction-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: providerDriver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: {
          driver: providerDriver,
          nativeId: "compaction-review",
          strength: "strong",
        },
        prompt,
        progress,
        title: "Review",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    },
    {
      id: EventId.make(`event:turn-item-compaction:subagent-item:${eventSuffix}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:compaction:subagent"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 50,
        status: "running",
        title: "Review",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: id,
        origin: "provider_native",
        driver: providerDriver,
        providerInstanceId,
        childThreadId: null,
        prompt,
        progress,
        result: null,
      },
    },
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
}

const insertRunningRunUpdate = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        'event:prune:run-running', 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'run.updated', '2026-11-01T00:00:00.000Z', 'server', '{"status":"running"}', '{}', 2
      ) RETURNING sequence
    `,
  );

const remainingEventIds = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `,
  ).pipe(Effect.map((rows) => rows.map((row) => row.event_id)));

it.effect("prunes events the projections cover once the retained day has passed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:prune");
    yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
    for (const revision of [0, 1, 2]) {
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], revision)] });
    }
    yield* sink.write({ events: subagentEvents(threadId, now, 0) });
    yield* insertRunningRunUpdate(threadId);
    yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[1], 0)] });

    // The first pass only marks the head; nothing is a day old yet.
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    const markedThrough = yield* eventStore.latestSequence();

    // Repeating prompt A borrows it from the anchors written before the mark.
    yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
    yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], 3)] });
    const highWater = yield* eventStore.latestSequence();
    const projection = yield* projections.getThreadProjection(threadId);

    yield* TestClock.adjust("23 hours");
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 4);

    assert.deepEqual(yield* remainingEventIds(threadId), [
      "event:turn-item-compaction:thread",
      "event:turn-item-compaction:subagent:0",
      "event:turn-item-compaction:subagent-item:0",
      "event:prune:run-running",
      "event:turn-item-compaction:subagent:repeat",
      "event:turn-item-compaction:subagent-item:repeat",
      "event:turn-item-compaction:command:3",
    ]);
    assert.equal(yield* events.prunedThroughSequence, markedThrough);
    assert.equal(yield* eventStore.latestSequence(), highWater);
    assert.equal(yield* eventStore.latestSequence({ threadId }), highWater);
    assert.deepEqual(yield* projections.getThreadProjection(threadId), projection);
    const repeated = yield* eventStore
      .read({ threadId, eventType: "subagent.updated", afterSequence: markedThrough })
      .pipe(Stream.runCollect);
    assert.deepEqual(
      Array.from(repeated, (stored) =>
        stored.event.type === "subagent.updated" ? stored.event.payload.prompt : null,
      ),
      ["Review prompt A. ".repeat(40)],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the anchor a retained stream head borrows from", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:prune-head");
    yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
    yield* sink.write({ events: subagentEvents(threadId, now, 0) });
    // The stream's newest row borrows prompt A, so it is kept below the boundary.
    yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
    yield* maintenance.pruneEventStore();
    yield* TestClock.adjust("1 day");
    assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);

    assert.include(
      yield* remainingEventIds(threadId),
      "event:turn-item-compaction:subagent-item:0",
    );
    const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
    const head = Array.from(stored).at(-1)?.event;
    assert.deepEqual(
      head?.type === "turn-item.updated" && head.payload.type === "subagent"
        ? head.payload.prompt
        : null,
      "Review prompt A. ".repeat(40),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps an anchor that a row appended during the pass borrows from", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune-race");
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      yield* maintenance.pruneEventStore();
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], 0)] });
      yield* TestClock.adjust("1 day");

      const scanStarted = yield* Deferred.make<void>();
      const releaseScan = yield* Deferred.make<void>();
      let blocked = false;
      const blockFirstScanPage: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (!blocked && query.includes("END AS prunable")) {
          blocked = true;
          return Deferred.succeed(scanStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseScan)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const pass = yield* maintenance
        .pruneEventStore()
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, blockFirstScanPage),
          Effect.forkScoped,
        );
      yield* Deferred.await(scanStarted);
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "late") });
      yield* Deferred.succeed(releaseScan, undefined);
      assert.equal((yield* Fiber.join(pass)).deletedEventCount, 0);

      const late = yield* eventStore
        .read({ threadId, eventType: "subagent.updated" })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        Array.from(late, (stored) =>
          stored.event.type === "subagent.updated" ? stored.event.payload.prompt : null,
        ),
        ["Review prompt A. ".repeat(40), "Review prompt A. ".repeat(40)],
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

function messageUpdated(threadId: ThreadId, now: DateTime.Utc, text: string) {
  return {
    id: EventId.make(`event:purge:${threadId}:message`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: MessageId.make(`message:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  } satisfies OrchestrationV2DomainEvent;
}

const writeThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    Effect.gen(function* () {
      yield* sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make(`event:purge:${thread.id}`) }],
      });
      yield* sink.write({ events: [messageUpdated(thread.id, now, `secret in ${thread.id}`)] });
      yield* sink.write({
        events: [itemEvent(thread.id, now, itemSpecs[0], 0, `event:purge:${thread.id}:item`)],
      });
    }),
  );

const deleteThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:purge:${thread.id}:deleted`),
          type: "thread.deleted",
          threadId: thread.id,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    }),
  );

const contentRowCount = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES, (table) =>
      sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id = ${threadId}
        `.pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    ),
  ).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

const searchMatches = (text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${`"${text}"`}
    `,
  ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

it.effect("a deleted thread keeps only its tombstone", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-deleted"), now);
    const live = makeThread(ThreadId.make("thread:purge-live"), now);
    yield* writeThread(deleted, now);
    yield* writeThread(live, now);
    const liveProjection = yield* projections.getThreadProjection(live.id);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 1);

    yield* deleteThread(deleted, now);
    assert.isAbove(yield* maintenance.purgeDeletedThread(deleted.id), 0);

    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 0);
    assert.deepEqual(yield* remainingEventIds(deleted.id), [
      "event:purge:thread:purge-deleted",
      "event:purge:thread:purge-deleted:deleted",
    ]);
    const tombstone = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly deleted_at: string | null; readonly title: string }>`
        SELECT deleted_at, title FROM orchestration_v2_projection_threads
        WHERE thread_id = ${deleted.id}
      `,
    );
    assert.isNotNull(tombstone[0]?.deleted_at ?? null);
    assert.equal(tombstone[0]?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
    const leaked = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events
            WHERE stream_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          + (SELECT COUNT(*) FROM orchestration_v2_projection_threads
            WHERE thread_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          AS count
      `,
    );
    assert.equal(leaked[0]?.count, 0);
    assert.deepEqual(yield* projections.getThreadProjection(live.id), liveProjection);
    assert.equal(yield* maintenance.purgeDeletedThread(deleted.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("purge keeps a recovered thread deleted when only its creation event survives", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const createdAt = yield* DateTime.now;
    const archivedAt = DateTime.add(createdAt, { hours: 1 });
    const deletedAt = DateTime.add(createdAt, { hours: 2 });
    const thread = makeThread(ThreadId.make("thread:purge-recovered"), createdAt);
    yield* writeThread(thread, createdAt);
    yield* deleteThread({ ...thread, archivedAt }, deletedAt);
    // The deletion event has aged out. The creation event still describes a live thread.
    yield* sql`
      DELETE FROM orchestration_events
      WHERE stream_id = ${thread.id} AND event_type = 'thread.deleted'
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = '{broken'
      WHERE thread_id = ${thread.id}
    `;

    assert.isAbove(yield* maintenance.purgeDeletedThread(thread.id), 0);
    const rows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${thread.id}
      UNION ALL
      SELECT payload_json FROM orchestration_events
      WHERE stream_id = ${thread.id} AND event_type = 'thread.deleted'
    `;
    assert.lengthOf(rows, 2);
    for (const row of rows) {
      assert.include(JSON.parse(row.payload_json), {
        deletedAt: DateTime.formatIso(deletedAt),
        updatedAt: DateTime.formatIso(deletedAt),
        archivedAt: DateTime.formatIso(archivedAt),
        title: ProjectionMaintenance.DELETED_THREAD_TITLE,
      });
    }
    const missing = yield* Effect.flip(projections.getThreadSnapshot(thread.id));
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
    assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { shape: "array", payload: '["private title"]' },
  { shape: "string", payload: '"private title"' },
  { shape: "number", payload: "3" },
  { shape: "boolean", payload: "true" },
  { shape: "null", payload: "null" },
  { shape: "truncated", payload: '{"title":"private title' },
])("a sweep replaces $shape creation and deletion events once", ({ payload }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:damaged-events"), now);
    yield* writeThread(thread, now);
    yield* deleteThread(thread, now);
    yield* maintenance.purgeDeletedThread(thread.id);
    // Nothing else remains to put this thread back on the sweep's candidate list.
    yield* sql`
        UPDATE orchestration_events SET payload_json = ${payload}
        WHERE stream_id = ${thread.id} AND event_type IN ('thread.created', 'thread.deleted')
      `;
    yield* maintenance.pruneEventStore();
    const events = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE stream_id = ${thread.id}
      `;
    assert.lengthOf(events, 2);
    for (const event of events) {
      assert.notInclude(event.payload_json, "private title");
      assert.include(JSON.parse(event.payload_json), {
        title: ProjectionMaintenance.DELETED_THREAD_TITLE,
        deletedAt: DateTime.formatIso(now),
      });
    }
    // purgedRowCount counts deletions, so it cannot detect redundant updates.
    yield* sql`
        CREATE TEMP TRIGGER reject_repeat_purge BEFORE UPDATE OF payload_json ON orchestration_events
        BEGIN SELECT RAISE(ABORT, 'already redacted'); END
      `;
    assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("purge clears unreadable failed requests but retains their worktree markers", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-broken-request"), now);
    yield* writeThread(deleted, now);
    yield* deleteThread(deleted, now);
    for (const [id, payload] of [
      ["truncated", '{"answers":"private'],
      ["array", '["private"]'],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          attempt_count, available_at, last_error, created_at, updated_at
        ) VALUES (
          ${id}, ${id}, ${deleted.id}, 'user-input.reply', ${payload}, 'failed',
          1, ${DateTime.formatIso(now)}, 'private error', ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}
        )
      `;
    }
    yield* maintenance.purgeDeletedThread(deleted.id);
    const failed = yield* sql<{
      readonly payload_json: string;
      readonly last_error: string | null;
    }>`
      SELECT payload_json, last_error FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${deleted.id} AND status = 'failed'
    `;
    assert.lengthOf(failed, 2);
    for (const row of failed) {
      assert.isNull(row.last_error);
      assert.deepEqual(JSON.parse(row.payload_json), {});
    }
    assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

function captureMaintenanceWarnings() {
  const warnings: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  return { warnings, capture: Logger.layer([logger], { mergeWithExisting: false }) };
}

const holdWarning = (
  operation: string,
  counts: { prompt: number; fork: number; family: number },
) => ["Skipped cleanup due to unreadable history references", { operation, ...counts }];

it.effect.each([
  { damage: "missing lineage", lineage: undefined },
  { damage: "missing root", lineage: {} },
  { damage: "null root", lineage: { rootThreadId: null } },
  { damage: "numeric root", lineage: { rootThreadId: 42 } },
  { damage: "object root", lineage: { rootThreadId: {} } },
  { damage: "empty root", lineage: { rootThreadId: "" } },
  { damage: "padded root", lineage: { rootThreadId: "\tthread:family-root " } },
  { damage: "absent root row", lineage: { rootThreadId: "thread:missing" } },
  { damage: "deep missing lineage", lineage: undefined, deep: true },
  { damage: "deep empty root", lineage: { rootThreadId: "" }, deep: true },
  { damage: "deep absent root row", lineage: { rootThreadId: "thread:missing" }, deep: true },
])("both cold passes protect history when an active sibling has $damage", (scenario) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const idleBefore = DateTime.add(now, { days: 1 });
    const root = { ...makeThread(ThreadId.make("thread:family-root"), now), archivedAt: now };
    const child = makeThread(ThreadId.make("thread:family-child"), now);
    const item = makePlainReadToolItem(root.id, "turn-item:protected", now, {
      text: "private output",
    });
    const event = {
      type: "turn-item.updated",
      threadId: root.id,
      occurredAt: now,
      payload: item,
    } as const;
    yield* sink.write({
      events: [
        threadCreated(root, now),
        { ...event, id: EventId.make("event:protected-old") },
        { ...event, id: EventId.make("event:protected-new") },
        {
          ...threadCreated(
            {
              ...child,
              lineage: {
                rootThreadId: root.id,
                parentThreadId: root.id,
                relationshipToParent: "fork",
              },
            },
            now,
          ),
          id: EventId.make("event:protected-child"),
        },
      ],
    });
    const [row] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${child.id}
    `;
    const original = row!.payload_json;
    let extra: unknown = null;
    if ("deep" in scenario && scenario.deep) {
      for (let i = 0; i < 1_005; i++) extra = [extra];
    }
    // The child is too recent to be a candidate. Only the root's dependency check can catch it.
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = ${JSON.stringify({ ...JSON.parse(original), lineage: scenario.lineage, extra })},
          updated_at = ${DateTime.formatIso(idleBefore)}
      WHERE thread_id = ${child.id}
    `;
    const readHistory = () => sql`
      SELECT payload_json FROM orchestration_events WHERE stream_id = ${root.id}
      UNION ALL
      SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id = ${root.id}
    `;
    const before = yield* readHistory();
    const { warnings, capture } = captureMaintenanceWarnings();
    const retained = yield* maintenance
      .pruneColdThreadToolOutput({ idleBefore })
      .pipe(Effect.provide(capture));
    const compacted = yield* maintenance
      .compactColdThreadHistory({ idleBefore })
      .pipe(Effect.provide(capture));
    assert.deepEqual([retained.itemCount, compacted.deletedEventCount], [0, 0]);
    assert.deepEqual(yield* readHistory(), before);
    assert.deepEqual(
      yield* sql`
      SELECT thread_id FROM orchestration_v2_thread_output_retention
      UNION ALL SELECT thread_id FROM orchestration_v2_thread_history_compaction
    `,
      [],
    );
    assert.deepEqual(warnings, [
      holdWarning("prune cold thread tool output", { prompt: 0, fork: 0, family: 1 }),
      holdWarning("compact cold thread history", { prompt: 0, fork: 0, family: 1 }),
    ]);

    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = ${original}, archived_at = ${DateTime.formatIso(now)}, updated_at = ${DateTime.formatIso(now)}
      WHERE thread_id = ${child.id}
    `;
    assert.equal((yield* maintenance.pruneColdThreadToolOutput({ idleBefore })).itemCount, 1);
    assert.equal(
      (yield* maintenance.compactColdThreadHistory({ idleBefore })).deletedEventCount,
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a damaged sibling recovered from creation blocks cleanup with a family warning", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const idleBefore = DateTime.add(now, { days: 1 });
    const root = { ...makeThread(ThreadId.make("thread:hold-root"), now), archivedAt: now };
    const child = makeThread(ThreadId.make("thread:hold-child"), now);
    yield* writeThread(root, now);
    yield* writeThread(
      {
        ...child,
        archivedAt: now,
        lineage: { rootThreadId: root.id, parentThreadId: root.id, relationshipToParent: "fork" },
      },
      now,
    );
    assert.equal((yield* maintenance.compactColdThreadHistory({ idleBefore })).threadCount, 2);
    // Only the root needs work again. The child's immutable family can still be recovered.
    yield* sql`DELETE FROM orchestration_v2_thread_history_compaction WHERE thread_id = ${root.id}`;
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = '{private payload'
      WHERE thread_id = ${child.id}
    `;
    const { warnings, capture } = captureMaintenanceWarnings();
    const result = yield* maintenance
      .compactColdThreadHistory({ idleBefore })
      .pipe(Effect.provide(capture));
    assert.equal(result.threadCount, 0);
    assert.deepEqual(warnings, [
      holdWarning("compact cold thread history", { prompt: 0, fork: 0, family: 1 }),
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an unreadable live dependency warns once per maintenance pass without leaking text",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const live = makeThread(ThreadId.make("thread:bad-reference"), now);
      yield* writeThread(live, now);
      for (const id of ["older", "newer"]) {
        const thread = makeThread(ThreadId.make(`thread:blocked:${id}`), now);
        yield* writeThread(thread, now);
        yield* deleteThread(thread, now);
      }
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = '{private payload'
      WHERE thread_id = ${live.id}
    `;
      yield* sql`
      UPDATE orchestration_events SET payload_json = '{private payload'
      WHERE stream_id = ${live.id} AND event_type = 'thread.created'
    `;
      const { warnings, capture } = captureMaintenanceWarnings();
      for (let pass = 1; pass <= 2; pass++) {
        const result = yield* maintenance.pruneEventStore().pipe(Effect.provide(capture));
        assert.equal(result.purgedRowCount, 0);
        assert.lengthOf(warnings, pass);
      }
      const idleBefore = DateTime.add(now, { days: 1 });
      const cold = yield* maintenance
        .compactColdThreadHistory({ idleBefore })
        .pipe(Effect.provide(capture));
      assert.equal(cold.threadCount, 0);
      const forkHold = holdWarning("prune event store", { prompt: 0, fork: 1, family: 0 });
      assert.deepEqual(warnings, [
        forkHold,
        forkHold,
        holdWarning("compact cold thread history", { prompt: 0, fork: 0, family: 3 }),
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted run-fork source stays until its last live fork is deleted", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const source = makeThread(ThreadId.make("thread:purge-source"), now);
    const fork: OrchestrationV2AppThread = {
      ...makeThread(ThreadId.make("thread:purge-fork"), now),
      forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:purge-source") },
    };
    yield* writeThread(source, now);
    yield* writeThread(fork, now);

    yield* deleteThread(source, now);
    const cold = yield* maintenance.compactColdThreadHistory({
      idleBefore: DateTime.add(now, { days: 1 }),
    });
    assert.equal(cold.threadCount, 0);
    assert.equal(yield* maintenance.purgeDeletedThread(source.id), 0);
    assert.isAbove(yield* contentRowCount(source.id), 0);

    // Damaged references can still be valid SQLite JSON. The source must survive until repair.
    const before = yield* contentRowCount(source.id);
    for (const damaged of [
      { type: "run" },
      { type: "run", threadId: "" },
      { type: "run", threadId: " \t" },
      { type: "run", threadId: ` ${source.id}` },
      { type: "run", threadId: 17 },
      { threadId: source.id },
    ]) {
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom', json(${JSON.stringify(damaged)}))
        WHERE thread_id = ${fork.id}
      `;
      yield* maintenance.purgeDeletedThread(source.id);
      assert.equal(yield* contentRowCount(source.id), before, JSON.stringify(damaged));
    }
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.forkedFrom', json(${JSON.stringify(fork.forkedFrom)}))
      WHERE thread_id = ${fork.id}
    `;

    yield* deleteThread(fork, now);
    yield* maintenance.purgeDeletedThread(fork.id);
    assert.equal(yield* contentRowCount(source.id), 0);
    assert.equal(yield* contentRowCount(fork.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cold compaction preserves a pending merge-back source and its run-fork ancestors", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const idleBefore = DateTime.add(now, { days: 1 });
    const ancestor = makeThread(ThreadId.make("thread:merge-back-ancestor"), now);
    const source = {
      ...makeThread(ThreadId.make("thread:merge-back-source"), now),
      forkedFrom: { type: "run" as const, threadId: ancestor.id, runId: RunId.make("run:source") },
    };
    const target = makeThread(ThreadId.make("thread:merge-back-target"), now);
    yield* writeThread(ancestor, now);
    yield* writeThread(source, now);
    yield* writeThread(target, now);
    yield* deleteThread(source, now);
    yield* deleteThread(ancestor, now);
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers (
      context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json
    ) VALUES ('merge-back', ${source.id}, ${target.id}, 'merge_back', 'pending', ${DateTime.formatIso(now)}, '{}')`;
    assert.equal((yield* maintenance.compactColdThreadHistory({ idleBefore })).threadCount, 0);
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_remove(payload_json, '$.forkedFrom.threadId')
      WHERE thread_id = ${source.id}
    `;
    assert.equal((yield* maintenance.compactColdThreadHistory({ idleBefore })).threadCount, 0);
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.forkedFrom.threadId', ${ancestor.id})
      WHERE thread_id = ${source.id}
    `;
    yield* sql`DELETE FROM orchestration_v2_projection_context_transfers WHERE context_transfer_id = 'merge-back'`;
    assert.equal((yield* maintenance.compactColdThreadHistory({ idleBefore })).threadCount, 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the maintenance pass purges threads deleted before purging existed", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-backfill"), now);
    // Renamed to the placeholder before deletion; its first title is still on record.
    const renamed = makeThread(ThreadId.make("thread:purge-renamed"), now);
    yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
      sink.write({
        events: [{ ...threadCreated(renamed, now), id: EventId.make("event:purge:renamed") }],
      }),
    );
    yield* deleteThread({ ...renamed, title: ProjectionMaintenance.DELETED_THREAD_TITLE }, now);
    yield* writeThread(deleted, now);
    yield* deleteThread(deleted, now);
    // A late transcript import leaves a content event as the stream head.
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [itemEvent(deleted.id, now, itemSpecs[1], 0, "event:purge:late-item")],
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      ) VALUES (
        'effect:purge-backfill', 'command:purge-backfill', ${deleted.id}, 'terminal.cleanup',
        '{"type":"terminal.cleanup"}', 'pending', '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
      )
    `;

    // An earlier effect still reads the thread, so the pass waits for it.
    yield* maintenance.pruneEventStore();
    assert.isAbove(yield* contentRowCount(deleted.id), 0);
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;

    assert.isAbove((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
    const stream = yield* EventStore.EventStoreV2.pipe(
      Effect.flatMap((store) => store.read({ threadId: deleted.id }).pipe(Stream.runCollect)),
    );
    assert.deepEqual(
      Array.from(stream, (stored) => stored.event.type),
      ["thread.created", "thread.deleted", "thread.deleted"],
    );
    const leaked = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events
      WHERE stream_id = ${deleted.id}
        AND (payload_json LIKE '%reasoning:0%' OR payload_json LIKE ${`%${deleted.title}%`})
    `;
    assert.equal(leaked[0]?.count, 0);
    const renamedLeaks = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events
      WHERE stream_id = ${renamed.id} AND payload_json LIKE ${`%${renamed.title}%`}
    `;
    assert.equal(renamedLeaks[0]?.count, 0);
    assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

// A purge can commit content deletion before it has removed the last cleanup effects.
const failAfterEvents: Statement.Transformer = (statement) =>
  statement.compile()[0].includes("DELETE FROM orchestration_v2_effect_outbox")
    ? Effect.die("interrupted")
    : Effect.succeed(statement);

it.effect("only the checked empty side chat keeps release evidence across purges", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const parent = ThreadId.make("parent");
    for (const id of [
      "empty",
      "used",
      "mixed",
      "failed",
      "cancelled",
      "legacy",
      "interrupted",
      "changed",
    ]) {
      const thread = {
        ...makeThread(ThreadId.make(id), now),
        lineage: {
          rootThreadId: parent,
          parentThreadId: parent,
          relationshipToParent: "fork" as const,
          sideChat: true,
        },
        worktreePath: "/checkout",
        branch: "review",
      };
      yield* sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make(`event:create:${id}`) }],
      });
      if (id === "used") yield* sink.write({ events: [messageUpdated(thread.id, now, "private")] });
      yield* deleteThread(thread, now);
      for (const type of [
        "scheduled-tasks.cleanup",
        "terminal.cleanup",
        "preview.cleanup",
        "thread-content.purge",
      ]) {
        const purge = type === "thread-content.purge";
        const preview = type === "preview.cleanup";
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: `${id}:${type}`,
          thread_id: id,
          command_id: preview && id === "mixed" ? "another" : `delete:${id}`,
          effect_type: type,
          payload_json: JSON.stringify(
            purge && id !== "legacy" ? { type, unusedSideChat: true } : { type },
          ),
          status: purge
            ? "running"
            : preview && (id === "failed" || id === "cancelled")
              ? id
              : "succeeded",
          available_at: at,
          created_at: at,
          updated_at: at,
        })}`;
      }
      if (id === "used") {
        const exit = yield* maintenance
          .purgeDeletedThread(thread.id)
          .pipe(Effect.provideService(Statement.CurrentTransformer, failAfterEvents), Effect.exit);
        assert.equal(exit._tag, "Failure");
        assert.equal(yield* contentRowCount(thread.id), 0);
      }
      yield* maintenance.purgeDeletedThread(thread.id);
      assert.equal(yield* contentRowCount(thread.id), 0);
      if (id === "changed") {
        yield* sink.write({ events: [messageUpdated(thread.id, now, "late update")] });
        assert.isAbove(yield* contentRowCount(thread.id), 0);
        yield* maintenance.purgeDeletedThread(thread.id);
      }
    }
    const completed = sql`SELECT thread_id FROM worktree_unused_side_chats WHERE state = 'completed'`;
    assert.deepEqual(yield* completed, []);
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
      WHERE effect_type = 'thread-content.purge' AND thread_id <> 'interrupted'`;
    yield* maintenance.pruneEventStore();
    assert.deepEqual(yield* completed, [{ thread_id: "empty" }]);
    // Crash after removing the cleanup effects and before the worker records purge success.
    yield* maintenance.purgeDeletedThread(ThreadId.make("interrupted"));
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
      WHERE thread_id = 'interrupted' AND effect_type = 'thread-content.purge'`;
    yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE status='succeeded'`;
    yield* maintenance.pruneEventStore();
    const completedInOrder = sql`SELECT thread_id FROM worktree_unused_side_chats WHERE state = 'completed' ORDER BY thread_id`;
    assert.deepEqual(yield* completedInOrder, [
      { thread_id: "empty" },
      { thread_id: "interrupted" },
    ]);
    // Usage that reaches the chat after its purge finished still revokes the release evidence.
    yield* sink.write({ events: [messageUpdated(ThreadId.make("empty"), now, "late send")] });
    yield* maintenance.pruneEventStore();
    assert.equal(yield* contentRowCount(ThreadId.make("empty")), 0);
    assert.deepEqual(yield* completedInOrder, [{ thread_id: "interrupted" }]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted thread's leftover settled request is purged", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const thread = {
      ...makeThread(ThreadId.make("thread:purge-placeholder"), now),
      title: ProjectionMaintenance.DELETED_THREAD_TITLE,
    };
    yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
      sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make("event:purge:placeholder") }],
      }),
    );
    // A rename in between left its private title in a settled request.
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      ) VALUES (
        'effect:purge-placeholder', 'command:purge-placeholder', ${thread.id},
        'provider-session.apply-thread-title',
        '{"type":"provider-session.apply-thread-title","title":"private rename"}', 'succeeded',
        '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
      )
    `;
    yield* deleteThread(thread, now);

    // The sweep alone finds the leftover request too.
    yield* maintenance.pruneEventStore();
    assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);

    // A pass interrupted after the content rows went still leaves a content event.
    yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
      sink.write({ events: [itemEvent(thread.id, now, itemSpecs[0], 0, "event:purge:stray")] }),
    );
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${thread.id}`;
    yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${thread.id}`;
    yield* maintenance.pruneEventStore();
    // It is the stream head, so its row stays as the tombstone.
    assert.deepEqual(
      yield* sql`SELECT event_type FROM orchestration_events WHERE event_id = 'event:purge:stray'`,
      [{ event_type: "thread.deleted" }],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an interrupted purge leaves a stream that still decodes", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:purge-interrupted"), now);
    yield* sink.write({ events: [{ ...threadCreated(thread, now), id: EventId.make("event:i") }] });
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "anchor") });
    yield* deleteThread(thread, now);
    // A late update borrows the anchor's prompt and becomes the stream head.
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "borrower") });

    const exit = yield* maintenance
      .purgeDeletedThread(thread.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, failAfterEvents), Effect.exit);
    assert.isTrue(exit._tag === "Failure");

    const stream = yield* eventStore.read({ threadId: thread.id }).pipe(Stream.runCollect);
    assert.equal(Array.from(stream).at(-1)?.event.type, "thread.deleted");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "skips permanently kept thread.created rows without paging empty slices during event pruning",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const createdEvents: Array<OrchestrationV2DomainEvent> = [];
      for (let index = 0; index < 120; index++) {
        const threadId = ThreadId.make(`thread:prune-skip-${index}`);
        createdEvents.push({
          ...threadCreated(makeThread(threadId, now), now),
          id: EventId.make(`event:prune-skip:created:${index}`),
        });
      }
      yield* sink.write({ events: createdEvents });
      const activeThreadId = ThreadId.make("thread:prune-skip-0");
      yield* sink.write({
        events: [
          itemEvent(activeThreadId, now, itemSpecs[0], 0, "event:prune-skip:item:0"),
          itemEvent(activeThreadId, now, itemSpecs[0], 1, "event:prune-skip:item:1"),
        ],
      });
      yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("1 day");

      let prunePagePauses = 0;
      const result = yield* maintenance.pruneEventStore(
        Effect.sync(() => {
          prunePagePauses += 1;
        }),
      );
      assert.equal(result.deletedEventCount, 1);
      // 1 reference-scan window + 1 kept-heads pause + 1 pruneEvents page + 2 legacy-prune empty pages = 5.
      // Without filtering thread.created out of the pruneEvents scan, 120 kept rows add 2+ extra pages.
      assert.isAtMost(prunePagePauses, 5);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "strips unserved image bytes from active turn items and events while preserving served screenshots and counting unreadable rows",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:image-backfill-active");
      const readBase64 = Buffer.alloc(12_000, 5).toString("base64");
      const screenshotBase64 = Buffer.alloc(9_000, 8).toString("base64");

      // Active (unsettled, unarchived) chat written straight to EventSink, bypassing ProviderEventIngestor.
      const readItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("turn-item:backfill:read"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "Read",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "Read",
        viewedImagePath: "/workspace/screenshot.png",
        input: { file_path: "/workspace/screenshot.png" },
        output: {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: readBase64 },
            },
          ],
          structuredContent: {
            type: "image",
            file: { base64: readBase64, type: "image/png", originalSize: 12_000 },
          },
        },
      };
      const screenshotItem: OrchestrationV2TurnItem = {
        ...readItem,
        id: TurnItemId.make("turn-item:backfill:screenshot"),
        ordinal: 2,
        title: "device_screenshot",
        toolName: "mcp__t3-code__device_screenshot",
        viewedImagePath: undefined,
        input: {},
        output: {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: screenshotBase64 },
            },
          ],
        },
      };
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:bf:thread") },
          {
            id: EventId.make("event:bf:read"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: readItem,
          },
          {
            id: EventId.make("event:bf:screenshot"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: screenshotItem,
          },
        ],
      });
      // Unreadable JSON row in turn items must be counted, not abort the pass.
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          'turn-item:backfill:corrupt', ${threadId}, 3, 'dynamic_tool', 'completed',
          ${DateTime.formatIso(now)}, '{"output":"image/png", broken'
        )
      `;

      const first = yield* maintenance.stripStoredToolOutputImageBytes();
      assert.deepEqual(first, { itemCount: 1, eventCount: 1, unreadableItemCount: 1 });

      const projectedRead = yield* projections.getTurnItem({ threadId, itemId: readItem.id });
      const projectedShot = yield* projections.getTurnItem({ threadId, itemId: screenshotItem.id });
      assert.deepEqual(projectedRead?.type === "dynamic_tool" ? projectedRead.output : null, {
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", sizeBytes: 12_000 },
          },
        ],
        structuredContent: {
          type: "image",
          file: { type: "image/png", originalSize: 12_000, sizeBytes: 12_000 },
        },
      });
      assert.equal(JSON.stringify(projectedRead).includes(readBase64), false);
      assert.equal(JSON.stringify(projectedShot).includes(screenshotBase64), true);

      const storedEvents = yield* eventStore
        .read({ threadId, eventType: "turn-item.updated" })
        .pipe(Stream.runCollect);
      const eventsJson = JSON.stringify(Array.from(storedEvents, (stored) => stored.event));
      assert.equal(eventsJson.includes(readBase64), false);
      assert.equal(eventsJson.includes(screenshotBase64), true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "resumes stored image backfill from saved cursors as a no-op and processes later arrivals",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:image-backfill-resume");
      const firstRead = makeReadImageItem(threadId, "turn-item:bf-resume:first", 1, now, 8_000, 5);
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:bfrsm:t") },
          {
            id: EventId.make("event:bfrsm:1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: firstRead,
          },
        ],
      });
      assert.deepEqual(yield* maintenance.stripStoredToolOutputImageBytes(), {
        itemCount: 1,
        eventCount: 1,
        unreadableItemCount: 0,
      });

      let repeatPauses = 0;
      const repeat = yield* maintenance.stripStoredToolOutputImageBytes({
        betweenPages: Effect.sync(() => {
          repeatPauses += 1;
        }),
      });
      assert.deepEqual(repeat, { itemCount: 0, eventCount: 0, unreadableItemCount: 0 });
      assert.equal(repeatPauses, 0);

      const laterRead = makeReadImageItem(threadId, "turn-item:bf-resume:later", 2, now, 8_000, 6);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:bfrsm:2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: laterRead,
          },
        ],
      });
      assert.deepEqual(yield* maintenance.stripStoredToolOutputImageBytes(), {
        itemCount: 1,
        eventCount: 1,
        unreadableItemCount: 0,
      });
    }).pipe(Effect.provide(layerTest)),
);

function isTopLevelPayloadBatchSql(templateText: string): boolean {
  return (
    templateText.includes("SELECT") &&
    !templateText.includes("octet_length") &&
    !templateText.includes("UPDATE") &&
    (templateText.includes("FROM orchestration_v2_projection_turn_items") ||
      templateText.includes("FROM orchestration_events")) &&
    (templateText.includes("WHERE turn_item_id IN") ||
      templateText.includes("WHERE rowid IN") ||
      templateText.includes("WHERE sequence IN"))
  );
}

function measureReturnedJsonBytes(rows: ReadonlyArray<unknown>): number {
  let bytes = 0;
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    for (const [key, value] of Object.entries(row)) {
      if (key.includes("json") && typeof value === "string") {
        bytes += Buffer.byteLength(value, "utf8");
      }
    }
  }
  return bytes;
}

interface PayloadBatchMeasurement {
  readonly query: string;
  readonly rowCount: number;
  readonly payloadBytes: number;
}

function makeObservedSqlClient(
  sql: SqlClient.SqlClient,
  onPayloadBatch: (measurement: PayloadBatchMeasurement) => void,
): SqlClient.SqlClient {
  const fn = ((first: TemplateStringsArray | string, ...args: ReadonlyArray<unknown>) => {
    if (typeof first === "string") {
      return (sql as unknown as (...values: ReadonlyArray<unknown>) => unknown)(first, ...args);
    }
    const query = first.join("?");
    const statement = sql(first, ...args);
    if (!isTopLevelPayloadBatchSql(query)) return statement;
    return statement.pipe(
      Effect.tap((rows) =>
        Effect.sync(() => {
          onPayloadBatch({
            query,
            rowCount: rows.length,
            payloadBytes: measureReturnedJsonBytes(rows),
          });
        }),
      ),
    );
  }) as unknown as SqlClient.SqlClient;
  Object.defineProperties(fn, Object.getOwnPropertyDescriptors(sql));
  Object.setPrototypeOf(fn, Object.getPrototypeOf(sql));
  return fn;
}

// Shared targeted race fixture: arms only after the intended read query runs and pauses the
// very next writer transaction (never read-only background snapshots), avoiding global tx counts.
function makeWriteTransactionRace<E>(
  sql: SqlClient.SqlClient,
  armAfterQuery: (query: string) => boolean,
  onBeforeWrite: (hitCount: number) => Effect.Effect<void, E>,
  maxHits = 1,
  onPayloadBatch?: (measurement: PayloadBatchMeasurement) => void,
) {
  let armed = false;
  let hits = 0;
  const transformer: Statement.Transformer = (statement) => {
    const [query] = statement.compile();
    if (hits < maxHits && armAfterQuery(query)) {
      armed = true;
    }
    return Effect.succeed(statement);
  };
  const fn =
    onPayloadBatch === undefined
      ? (((strings: TemplateStringsArray, ...args: ReadonlyArray<unknown>) =>
          sql(strings, ...args)) as unknown as SqlClient.SqlClient)
      : makeObservedSqlClient(sql, onPayloadBatch);
  if (onPayloadBatch === undefined) {
    Object.defineProperties(fn, Object.getOwnPropertyDescriptors(sql));
    Object.setPrototypeOf(fn, Object.getPrototypeOf(sql));
  }
  Object.defineProperty(fn, "withTransaction", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const inBackground = yield* NodeSqliteClient.Background;
        if (!inBackground && armed && hits < maxHits) {
          armed = false;
          hits += 1;
          yield* onBeforeWrite(hits).pipe(Effect.orDie);
        }
        return yield* sql.withTransaction(effect);
      }),
  });
  return {
    layer: Layer.fresh(ProjectionMaintenance.layer).pipe(
      Layer.provide(Layer.succeed(SqlClient.SqlClient, fn)),
    ),
    transformer,
  };
}

it.effect("does not overwrite a turn item modified concurrently during image stripping", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { seconds: 5 });
      const threadId = ThreadId.make("thread:image-backfill-race");
      const readBase64 = Buffer.alloc(6_000, 3).toString("base64");
      const itemId = TurnItemId.make("turn-item:backfill:race");
      const initial: OrchestrationV2TurnItem = {
        id: itemId,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Read",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "Read",
        viewedImagePath: "/workspace/live.png",
        input: { file_path: "/workspace/live.png" },
        output: {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: readBase64 },
            },
          ],
        },
      };
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:bfr:t") },
          {
            id: EventId.make("event:bfr:1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: initial,
          },
        ],
      });

      const beforeUpdateTx = yield* Deferred.make<void, Error>();
      const release = yield* Deferred.make<void>();
      const race = makeWriteTransactionRace(
        sql,
        (query) =>
          query.includes("FROM orchestration_v2_projection_turn_items") &&
          query.includes("WHERE rowid IN") &&
          !query.includes("octet_length"),
        () =>
          Deferred.succeed(beforeUpdateTx, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );

      const pass = yield* Effect.flatMap(ProjectionMaintenance.ProjectionMaintenanceV2, (m) =>
        m.stripStoredToolOutputImageBytes(),
      ).pipe(
        Effect.provide(race.layer),
        Effect.provideService(Statement.CurrentTransformer, race.transformer),
        Effect.onExit((exit) =>
          Deferred.fail(beforeUpdateTx, new Error(`strip pass exited early: ${String(exit)}`)).pipe(
            Effect.ignore,
          ),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(beforeUpdateTx);
      // Concurrent live completion writes fresh metadata before the backfill UPDATE runs.
      const completed: OrchestrationV2TurnItem = {
        ...initial,
        status: "completed",
        completedAt: later,
        updatedAt: later,
        output: { content: [{ type: "text", text: "live final output" }] },
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:bfr:2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: later,
            payload: completed,
          },
        ],
      });
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(pass);
      assert.equal(result.itemCount, 0);

      const current = yield* projections.getTurnItem({ threadId, itemId });
      assert.deepEqual(current?.type === "dynamic_tool" ? current.output : null, {
        content: [{ type: "text", text: "live final output" }],
      });
      assert.equal(current?.status, "completed");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "does not overwrite an equal-length same-timestamp projection update during image stripping",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const readBase64 = Buffer.alloc(60, 7).toString("base64"); // 80 base64 chars

        const eqThread = ThreadId.make("thread:image-backfill-equal-len");
        const eqItemId = TurnItemId.make("turn-item:backfill:equal-len");
        const oldOutput = {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: readBase64 },
            },
          ],
          caption: "old-caption",
        };
        const eqItem: OrchestrationV2TurnItem = {
          id: eqItemId,
          threadId: eqThread,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Read",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "dynamic_tool",
          toolName: "Read",
          viewedImagePath: "/workspace/eq.png",
          input: { file_path: "/workspace/eq.png" },
          output: oldOutput,
        };
        yield* sink.write({
          events: [
            {
              ...threadCreated(makeThread(eqThread, now), now),
              id: EventId.make("event:bfeq:thread"),
            },
            {
              id: EventId.make("event:bfeq:1"),
              type: "turn-item.updated",
              threadId: eqThread,
              occurredAt: now,
              payload: eqItem,
            },
          ],
        });
        const [beforeRow] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${eqItemId}
        `;
        const oldLen = Buffer.byteLength(beforeRow!.payload_json);
        const replacementBase = {
          ...eqItem,
          output: { content: [{ type: "text", text: "" }], caption: "new-caption" },
        };
        const baseStoredLen = Buffer.byteLength(
          JSON.stringify({
            nativeItemRef: null,
            title: "Read",
            startedAt: DateTime.formatIso(now),
            completedAt: DateTime.formatIso(now),
            toolName: "Read",
            viewedImagePath: "/workspace/eq.png",
            input: { file_path: "/workspace/eq.png" },
            output: replacementBase.output,
          }),
        );
        const padLen = Math.max(0, oldLen - baseStoredLen);
        const equalLenReplacement: OrchestrationV2TurnItem = {
          ...eqItem,
          output: {
            content: [{ type: "text", text: "p".repeat(padLen) }],
            caption: "new-caption",
          },
        };

        const beforeItemTx = yield* Deferred.make<void, Error>();
        const releaseItemTx = yield* Deferred.make<void>();
        const race = makeWriteTransactionRace(
          sql,
          (query) =>
            query.includes("FROM orchestration_v2_projection_turn_items") &&
            query.includes("WHERE rowid IN") &&
            !query.includes("octet_length"),
          () =>
            Deferred.succeed(beforeItemTx, undefined).pipe(
              Effect.andThen(Deferred.await(releaseItemTx)),
            ),
        );
        const itemPass = yield* Effect.flatMap(ProjectionMaintenance.ProjectionMaintenanceV2, (m) =>
          m.stripStoredToolOutputImageBytes(),
        ).pipe(
          Effect.provide(race.layer),
          Effect.provideService(Statement.CurrentTransformer, race.transformer),
          Effect.onExit((exit) =>
            Deferred.fail(beforeItemTx, new Error(`item pass exited: ${String(exit)}`)).pipe(
              Effect.ignore,
            ),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(beforeItemTx);
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:bfeq:2"),
              type: "turn-item.updated",
              threadId: eqThread,
              occurredAt: now,
              payload: equalLenReplacement,
            },
          ],
        });
        const [replacedRow] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${eqItemId}
        `;
        assert.equal(Buffer.byteLength(replacedRow!.payload_json), oldLen);
        yield* Deferred.succeed(releaseItemTx, undefined);
        const itemResult = yield* Fiber.join(itemPass);
        assert.equal(itemResult.itemCount, 0);
        const afterEq = yield* projections.getTurnItem({ threadId: eqThread, itemId: eqItemId });
        assert.deepEqual(
          afterEq?.type === "dynamic_tool" ? afterEq.output : null,
          equalLenReplacement.output,
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("does not corrupt a concurrent purgeDeletedThread tombstone during image stripping", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const purgedThread = makeThread(ThreadId.make("thread:image-backfill-purge-race"), now);
      yield* sink.write({
        events: [{ ...threadCreated(purgedThread, now), id: EventId.make("event:bfp:created") }],
      });
      yield* deleteThread(purgedThread, now);
      // Late tool event becomes the stream head; purgeDeletedThread will convert it to a tombstone.
      const lateItem = makeReadImageItem(
        purgedThread.id,
        "turn-item:backfill:purge-head",
        1,
        now,
        60,
        7,
      );
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:bfp:late"),
            type: "turn-item.updated",
            threadId: purgedThread.id,
            occurredAt: now,
            payload: lateItem,
          },
        ],
      });
      // Strip projections first so the pass proceeds straight to the event UPDATE transaction.
      yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
          VALUES (
            ${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR},
            1,
            (SELECT MAX(rowid) FROM orchestration_v2_projection_turn_items),
            ${DateTime.formatIso(now)}
          )
          ON CONFLICT(projection_name) DO UPDATE SET
            last_sequence = excluded.last_sequence,
            updated_at = excluded.updated_at
        `;

      const beforeEventTx = yield* Deferred.make<void, Error>();
      const releaseEventTx = yield* Deferred.make<void>();
      const race = makeWriteTransactionRace(
        sql,
        (query) =>
          query.includes("SELECT sequence, payload_json") &&
          query.includes("FROM orchestration_events"),
        () =>
          Deferred.succeed(beforeEventTx, undefined).pipe(
            Effect.andThen(Deferred.await(releaseEventTx)),
          ),
      );
      const eventPass = yield* Effect.flatMap(ProjectionMaintenance.ProjectionMaintenanceV2, (m) =>
        m.stripStoredToolOutputImageBytes(),
      ).pipe(
        Effect.provide(race.layer),
        Effect.provideService(Statement.CurrentTransformer, race.transformer),
        Effect.onExit((exit) =>
          Deferred.fail(beforeEventTx, new Error(`event pass exited: ${String(exit)}`)).pipe(
            Effect.ignore,
          ),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(beforeEventTx);
      yield* maintenance.purgeDeletedThread(purgedThread.id);
      yield* Deferred.succeed(releaseEventTx, undefined);
      const eventResult = yield* Fiber.join(eventPass);
      assert.equal(eventResult.eventCount, 0);

      const replayed = yield* eventStore
        .read({ threadId: purgedThread.id })
        .pipe(Stream.runCollect);
      assert.equal(Array.from(replayed).at(-1)?.event.type, "thread.deleted");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "backfill preserves MCP App chart images within MAX_ON_DEMAND_BYTES in both tables and detail reads",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:image-backfill-mcp");
      const chartBase64 = Buffer.alloc(68, 4).toString("base64");
      const mcpAppItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("turn-item:backfill:mcp-app"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "chart",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "mcp__repro__chart",
        input: {},
        output: {
          t3McpApp: {
            attachmentId: "app-html",
            server: "repro",
            tool: "chart",
            resourceUri: "ui://repro/chart",
          },
          result: {
            content: [
              { type: "text", text: "chart" },
              { type: "image", mimeType: "image/png", data: chartBase64 },
            ],
          },
        },
      };
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:bfm:t") },
          {
            id: EventId.make("event:bfm:mcp"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: mcpAppItem,
          },
        ],
      });
      const pass = yield* maintenance.stripStoredToolOutputImageBytes();
      assert.deepEqual(pass, { itemCount: 0, eventCount: 0, unreadableItemCount: 0 });

      const storedMcp = yield* projections.getTurnItem({ threadId, itemId: mcpAppItem.id });
      assert.isTrue(JSON.stringify(storedMcp).includes(chartBase64));
      assert.isTrue(JSON.stringify(turnItemDetailResult(storedMcp)).includes(chartBase64));
      const mcpEvents = yield* eventStore
        .read({ threadId, eventType: "turn-item.updated" })
        .pipe(Stream.runCollect);
      assert.isTrue(JSON.stringify(Array.from(mcpEvents)).includes(chartBase64));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("backfill reconciles reused rowids at or below the saved projection cursor", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:image-backfill-reused");
    const firstRead = makeReadImageItem(threadId, "turn-item:backfill:reused-1", 1, now, 1_500);
    yield* sink.write({
      events: [
        { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:bfr:t") },
        {
          id: EventId.make("event:bfr:r1"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: firstRead,
        },
      ],
    });
    assert.deepEqual(yield* maintenance.stripStoredToolOutputImageBytes(), {
      itemCount: 1,
      eventCount: 1,
      unreadableItemCount: 0,
    });

    const [firstRowId] = yield* sql<{ readonly rowid: number }>`
      SELECT rowid FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id = ${firstRead.id}
    `;
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${firstRead.id}`;
    const reusedItem = makeReadImageItem(threadId, "turn-item:backfill:reused-2", 2, now, 2_000);
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:bfr:r2"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: reusedItem,
        },
      ],
    });
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items
      SET rowid = ${firstRowId!.rowid}
      WHERE turn_item_id = ${reusedItem.id}
    `;
    assert.deepEqual(yield* maintenance.stripStoredToolOutputImageBytes(), {
      itemCount: 1,
      eventCount: 1,
      unreadableItemCount: 0,
    });
    const cleanedReused = yield* projections.getTurnItem({ threadId, itemId: reusedItem.id });
    assert.isFalse(
      JSON.stringify(cleanedReused).includes(Buffer.alloc(2_000, 7).toString("base64")),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "backfill enforces ToolOutputImageStripBatchMaxBytes on actual returned payload bytes for mixed and oversized rows",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:image-backfill-budget");
      const mediumA = makeReadImageItem(threadId, "turn-item:bf-budget:a", 1, now, 4_500);
      const mediumB = makeReadImageItem(threadId, "turn-item:bf-budget:b", 2, now, 4_500);
      const oversized = makeReadImageItem(threadId, "turn-item:bf-budget:big", 3, now, 15_000);
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:bfb:t") },
          {
            id: EventId.make("event:bfb:a"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: mediumA,
          },
          {
            id: EventId.make("event:bfb:b"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: mediumB,
          },
          {
            id: EventId.make("event:bfb:big"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: oversized,
          },
        ],
      });

      const observedBatches: Array<PayloadBatchMeasurement> = [];
      const observedSql = makeObservedSqlClient(sql, (measurement) => {
        observedBatches.push(measurement);
      });
      const observedLayer = Layer.fresh(ProjectionMaintenance.layer).pipe(
        Layer.provide(Layer.succeed(SqlClient.SqlClient, observedSql)),
      );
      const pass = yield* Effect.gen(function* () {
        const maint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        return yield* maint.stripStoredToolOutputImageBytes();
      }).pipe(
        Effect.provide(observedLayer),
        Effect.provideService(ProjectionMaintenance.ToolOutputImageStripBatchMaxBytes, 10_000),
      );
      assert.deepEqual(pass, { itemCount: 3, eventCount: 3, unreadableItemCount: 0 });
      const projectionBatches = observedBatches.filter((entry) =>
        entry.query.includes("FROM orchestration_v2_projection_turn_items"),
      );
      const eventBatches = observedBatches.filter((entry) =>
        entry.query.includes("FROM orchestration_events"),
      );
      assert.deepEqual(
        projectionBatches.map((entry) => entry.rowCount),
        [1, 1, 1],
      );
      assert.deepEqual(
        eventBatches.map((entry) => entry.rowCount),
        [1, 1, 1],
      );
      // Every multi-row-eligible batch (the two ~6 KB rows) must stay strictly under the 10 KB cap.
      for (const batch of [...projectionBatches.slice(0, 2), ...eventBatches.slice(0, 2)]) {
        assert.isAtMost(batch.payloadBytes, 10_000);
      }
    }).pipe(Effect.provide(layerTest)),
);

function makeReadImageItem(
  threadId: ThreadId,
  id: string,
  ordinal: number,
  at: DateTime.Utc,
  rawBytes: number,
  fill = 7,
): Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> {
  return {
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: "Read",
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "dynamic_tool",
    toolName: "Read",
    viewedImagePath: `/workspace/${id}.png`,
    input: { file_path: `/workspace/${id}.png` },
    output: {
      content: [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: Buffer.alloc(rawBytes, fill).toString("base64"),
          },
        },
      ],
    },
  };
}

function makePlainReadToolItem(
  threadId: ThreadId,
  id: string,
  at: DateTime.Utc,
  output: unknown,
): Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> {
  return {
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: "Read",
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "dynamic_tool",
    toolName: "Read",
    input: { file_path: "/workspace/notes.txt" },
    ...(output === undefined ? {} : { output }),
  };
}

it.effect(
  "cold-thread retention does not overwrite a concurrent same-timestamp MCP App replacement and withholds the completion mark",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const threadId = ThreadId.make("thread:retention-race:mcp");
      const itemId = TurnItemId.make("turn-item:retention-race:mcp");
      const readItem = makePlainReadToolItem(threadId, itemId, oldAt, {
        text: "stale read output ".repeat(50),
      });
      const mcpReplacement: OrchestrationV2TurnItem = {
        ...readItem,
        title: "Chart",
        toolName: "charts.render",
        input: { query: "sales" },
        output: {
          [MCP_APP_OUTPUT_KEY]: {
            attachmentId: "att-rr-mcp",
            server: "charts",
            tool: "render",
            resourceUri: "ui://charts/render",
          },
          result: { content: [{ type: "text", text: "live mcp app result" }] },
        },
      };
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldAt), archivedAt: oldAt }, oldAt),
            id: EventId.make("event:rr:mcp:t"),
          },
          {
            id: EventId.make("event:rr:mcp:i1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldAt,
            payload: readItem,
          },
        ],
      });

      const beforeProjWrite = yield* Deferred.make<void, Error>();
      const allowProjWrite = yield* Deferred.make<void, Error>();
      const race = makeWriteTransactionRace(
        sql,
        (query) =>
          query.includes("FROM orchestration_v2_projection_turn_items") &&
          query.includes("WHERE turn_item_id IN") &&
          !query.includes("octet_length"),
        () =>
          Deferred.succeed(beforeProjWrite, undefined).pipe(
            Effect.andThen(Deferred.await(allowProjWrite)),
          ),
      );

      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          const racingMaint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          return yield* racingMaint.pruneColdThreadToolOutput({ idleBefore });
        }).pipe(
          Effect.provide(race.layer),
          Effect.provideService(Statement.CurrentTransformer, race.transformer),
          Effect.onExit(() =>
            Deferred.fail(beforeProjWrite, new Error("ended early")).pipe(Effect.ignore),
          ),
        ),
      );

      yield* Deferred.await(beforeProjWrite);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:rr:mcp:i2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldAt,
            payload: mcpReplacement,
          },
        ],
      });
      yield* Deferred.succeed(allowProjWrite, undefined);
      const pass1 = yield* Fiber.join(fiber);

      assert.equal(pass1.threadCount, 0);
      const survivingMcp = yield* projections.getTurnItem({ threadId, itemId });
      assert.equal(JSON.stringify(survivingMcp).includes("live mcp app result"), true);
      const marks = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_thread_output_retention WHERE thread_id = ${threadId}
      `;
      assert.lengthOf(marks, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cold-thread retention reconciles pre-race events and withholds the completion mark when a same-timestamp revision removes output",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const threadId = ThreadId.make("thread:retention-race:no-output");
      const itemId = TurnItemId.make("turn-item:retention-race:no-output");
      const bulkyPayload = "Z".repeat(30_000);
      const bulkyItem = makePlainReadToolItem(threadId, itemId, oldAt, { text: bulkyPayload });
      const outputlessItem = makePlainReadToolItem(threadId, itemId, oldAt, undefined);
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldAt), archivedAt: oldAt }, oldAt),
            id: EventId.make("event:rr:noout:t"),
          },
          {
            id: EventId.make("event:rr:noout:i1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldAt,
            payload: bulkyItem,
          },
        ],
      });

      const beforeProjWrite = yield* Deferred.make<void, Error>();
      const allowProjWrite = yield* Deferred.make<void, Error>();
      const race = makeWriteTransactionRace(
        sql,
        (query) =>
          query.includes("FROM orchestration_v2_projection_turn_items") &&
          query.includes("WHERE turn_item_id IN") &&
          !query.includes("octet_length"),
        () =>
          Deferred.succeed(beforeProjWrite, undefined).pipe(
            Effect.andThen(Deferred.await(allowProjWrite)),
          ),
      );

      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          const racingMaint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          return yield* racingMaint.pruneColdThreadToolOutput({ idleBefore });
        }).pipe(
          Effect.provide(race.layer),
          Effect.provideService(Statement.CurrentTransformer, race.transformer),
          Effect.onExit(() =>
            Deferred.fail(beforeProjWrite, new Error("ended early")).pipe(Effect.ignore),
          ),
        ),
      );

      yield* Deferred.await(beforeProjWrite);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:rr:noout:i2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldAt,
            payload: outputlessItem,
          },
        ],
      });
      yield* Deferred.succeed(allowProjWrite, undefined);
      const pass1 = yield* Fiber.join(fiber);

      // Pass 1 must withhold the completion mark while still pruning the pre-race 30 KB event.
      assert.equal(pass1.threadCount, 0);
      assert.equal(pass1.eventCount, 1);
      const marksAfterPass1 = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_thread_output_retention WHERE thread_id = ${threadId}
      `;
      assert.lengthOf(marksAfterPass1, 0);
      const eventsAfterPass1 = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      assert.isFalse(eventsAfterPass1.some((row) => row.payload_json.includes(bulkyPayload)));

      // Pass 2 completes cleanly and writes the completion mark with zero bulky events remaining.
      const pass2 = yield* maintenance.pruneColdThreadToolOutput({ idleBefore });
      assert.equal(pass2.threadCount, 1);
      const marksAfterPass2 = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_thread_output_retention WHERE thread_id = ${threadId}
      `;
      assert.lengthOf(marksAfterPass2, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("cold-thread retention preserves concurrent purgeDeletedThread tombstones", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
    const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
    const threadId = ThreadId.make("thread:retention-race:purge");
    const itemId = TurnItemId.make("turn-item:retention-race:purge");
    yield* sink.write({
      events: [
        {
          ...threadCreated({ ...makeThread(threadId, oldAt), deletedAt: oldAt }, oldAt),
          id: EventId.make("event:rr:purge:t"),
        },
        {
          id: EventId.make("event:rr:purge:i1"),
          type: "turn-item.updated",
          threadId,
          occurredAt: oldAt,
          payload: makePlainReadToolItem(threadId, itemId, oldAt, {
            text: "stale read output ".repeat(50),
          }),
        },
      ],
    });

    const beforeEventWrite = yield* Deferred.make<void, Error>();
    const allowEventWrite = yield* Deferred.make<void, Error>();
    const race = makeWriteTransactionRace(
      sql,
      (query) =>
        query.includes("SELECT sequence, payload_json") &&
        query.includes("FROM orchestration_events"),
      () =>
        Deferred.succeed(beforeEventWrite, undefined).pipe(
          Effect.andThen(Deferred.await(allowEventWrite)),
        ),
    );

    const fiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        const racingMaint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        return yield* racingMaint.pruneColdThreadToolOutput({ idleBefore });
      }).pipe(
        Effect.provide(race.layer),
        Effect.provideService(Statement.CurrentTransformer, race.transformer),
        Effect.onExit(() =>
          Deferred.fail(beforeEventWrite, new Error("ended early")).pipe(Effect.ignore),
        ),
      ),
    );

    yield* Deferred.await(beforeEventWrite);
    yield* maintenance.purgeDeletedThread(threadId);
    yield* Deferred.succeed(allowEventWrite, undefined);
    yield* Fiber.join(fiber);

    const decodedEvents = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
    assert.isAtLeast(Array.from(decodedEvents).length, 1);
    assert.isTrue(
      Array.from(decodedEvents).some((stored) => stored.event.type === "thread.deleted"),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cold-thread retention enforces actual returned payload bytes <= ToolOutputImageStripBatchMaxBytes across projection fetches, event fetches, and growing conflict rereads",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const threadId = ThreadId.make("thread:retention-budget");
      const items = [0, 1, 2].map((index) => ({
        ...makePlainReadToolItem(threadId, `turn-item:ret-budget:${index}`, oldAt, {
          text: String(index).repeat(26_000),
        }),
        ordinal: index + 1,
      }));
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldAt), archivedAt: oldAt }, oldAt),
            id: EventId.make("event:ret-budget:t"),
          },
          ...items.map((item, index) => ({
            id: EventId.make(`event:ret-budget:i${index}`),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: oldAt,
            payload: item,
          })),
        ],
      });

      const observedBatches: Array<PayloadBatchMeasurement & { readonly afterGrowth: boolean }> =
        [];
      let grewEvents = false;
      const race = makeWriteTransactionRace(
        sql,
        (query) =>
          query.includes("SELECT sequence, payload_json") &&
          query.includes("FROM orchestration_events"),
        () =>
          Effect.gen(function* () {
            grewEvents = true;
            // Grow conflicted event payloads from ~26 KB to ~40 KB each so 2 rows (~80 KB)
            // exceed the 60 KB cap and the conflict reread MUST split into 1-row batches.
            for (const [index, item] of items.entries()) {
              yield* sql`
                UPDATE orchestration_events
                SET payload_json = ${JSON.stringify({
                  ...item,
                  output: { text: String(index + 5).repeat(40_000) },
                })}
                WHERE stream_id = ${threadId}
                  AND event_type = 'turn-item.updated'
                  AND json_extract(payload_json, '$.id') = ${item.id}
              `;
            }
          }),
        1,
        (measurement) => {
          observedBatches.push({ ...measurement, afterGrowth: grewEvents });
        },
      );

      const pass = yield* Effect.gen(function* () {
        const racingMaint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        return yield* racingMaint.pruneColdThreadToolOutput({ idleBefore });
      }).pipe(
        Effect.provide(race.layer),
        Effect.provideService(ProjectionMaintenance.ToolOutputImageStripBatchMaxBytes, 60_000),
        Effect.provideService(Statement.CurrentTransformer, race.transformer),
      );

      assert.equal(pass.threadCount, 0);
      const projectionBatches = observedBatches.filter((entry) =>
        entry.query.includes("FROM orchestration_v2_projection_turn_items"),
      );
      const eventBatches = observedBatches.filter((entry) =>
        entry.query.includes("FROM orchestration_events"),
      );
      assert.isAtLeast(projectionBatches.length, 2);
      // Initial event fetch (2 batches) + grown 40 KB conflict reread (at least 2 single-row batches).
      assert.isAtLeast(eventBatches.length, 4);
      // Every single projection, event, and conflict-reread fetch must return <= 60,000 actual bytes.
      for (const batch of observedBatches) {
        assert.isAtMost(batch.payloadBytes, 60_000);
      }
      // Every conflict-reread batch after growing payloads to ~40 KB must fetch 1 row under 60 KB.
      const rereadBatches = eventBatches.filter((entry) => entry.afterGrowth);
      assert.isAtLeast(rereadBatches.length, 2);
      assert.isTrue(
        rereadBatches.every(
          (entry) =>
            entry.rowCount === 1 && entry.payloadBytes >= 40_000 && entry.payloadBytes <= 60_000,
        ),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "backfill preserves partially bounded MCP App thumbnails across two full passes at MAX_ON_DEMAND_BYTES boundaries",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:backfill-mcp-boundary");
      const primaryBase64 = Buffer.alloc(220_000, 3).toString("base64");
      const thumbBase64 = Buffer.alloc(68, 5).toString("base64");
      const app = {
        attachmentId: "att-backfill-boundary",
        server: "charts",
        tool: "render",
        resourceUri: "ui://charts/render",
      };
      const emptyOmitted = {
        content: [{ type: "image", mimeType: "image/png" }],
        structuredContent: {
          thumbnail: { type: "image", mimeType: "image/png", data: thumbBase64 },
          pad: "",
        },
      };
      const padLength = 262_144 - Buffer.byteLength(JSON.stringify(emptyOmitted), "utf8");
      const mcpItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("turn-item:backfill-mcp-262144"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "Render",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "charts.render",
        input: { chart: "boundary" },
        output: {
          [MCP_APP_OUTPUT_KEY]: app,
          result: {
            content: [{ type: "image", mimeType: "image/png", data: primaryBase64 }],
            structuredContent: {
              thumbnail: { type: "image", mimeType: "image/png", data: thumbBase64 },
              pad: "x".repeat(padLength),
            },
          },
        },
      };
      const detailBefore = turnItemDetailResult(mcpItem);
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:bmcp:t") },
          {
            id: EventId.make("event:bmcp:i"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: mcpItem,
          },
        ],
      });

      const pass1 = yield* maintenance.stripStoredToolOutputImageBytes({ fullScan: true });
      const pass2 = yield* maintenance.stripStoredToolOutputImageBytes({ fullScan: true });
      assert.deepEqual(pass1, { itemCount: 1, eventCount: 1, unreadableItemCount: 0 });
      assert.deepEqual(pass2, { itemCount: 0, eventCount: 0, unreadableItemCount: 0 });

      const stored = yield* projections.getTurnItem({ threadId, itemId: mcpItem.id });
      const [eventRow] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event:bmcp:i'
      `;
      assert.isFalse(JSON.stringify(stored).includes(primaryBase64));
      assert.isTrue(JSON.stringify(stored).includes(thumbBase64));
      assert.isFalse(eventRow!.payload_json.includes(primaryBase64));
      assert.isTrue(eventRow!.payload_json.includes(thumbBase64));
      assert.deepEqual(turnItemDetailResult(stored), detailBefore);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "backfill keeps double-conflicted reused-rowid projection repairs durable until a later pass succeeds",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:backfill-double-conflict");
      const anchor = makeReadImageItem(threadId, "turn-item:dc:anchor", 1, now, 1_500);
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:dc:t") },
          {
            id: EventId.make("event:dc:anchor"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: anchor,
          },
        ],
      });
      yield* maintenance.stripStoredToolOutputImageBytes();

      const [anchorRow] = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${anchor.id}
      `;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${anchor.id}`;
      const conflictItem = makeReadImageItem(threadId, "turn-item:dc:target", 2, now, 12_000, 1);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:dc:target"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: conflictItem,
          },
        ],
      });
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET rowid = ${anchorRow!.rowid}
        WHERE turn_item_id = ${conflictItem.id}
      `;

      const race = makeWriteTransactionRace(
        sql,
        (query) =>
          query.includes("FROM orchestration_v2_projection_turn_items") &&
          query.includes("WHERE turn_item_id IN") &&
          !query.includes("octet_length"),
        (hit) => {
          const replacement = makeReadImageItem(threadId, conflictItem.id, 2, now, 12_000, hit + 2);
          return sql`
            UPDATE orchestration_v2_projection_turn_items
            SET payload_json = ${JSON.stringify({
              title: replacement.title,
              toolName: replacement.toolName,
              viewedImagePath: replacement.viewedImagePath,
              input: replacement.input,
              output: replacement.output,
              startedAt: now,
              completedAt: now,
              nativeItemRef: null,
            })}
            WHERE turn_item_id = ${conflictItem.id}
          `.pipe(Effect.asVoid);
        },
        2,
      );

      const conflictPass = yield* Effect.gen(function* () {
        const racingMaint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        return yield* racingMaint.stripStoredToolOutputImageBytes();
      }).pipe(
        Effect.provide(race.layer),
        Effect.provideService(Statement.CurrentTransformer, race.transformer),
      );
      assert.deepEqual(conflictPass, { itemCount: 0, eventCount: 0, unreadableItemCount: 0 });
      assert.isAbove(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 15_000);

      // Remove the raw event before recovery so recovery MUST rely on the durably rewound
      // projection cursor rather than event-scan reconciliation.
      yield* sql`DELETE FROM orchestration_events WHERE event_id = 'event:dc:target'`;
      const recoveryPass = yield* maintenance.stripStoredToolOutputImageBytes();
      assert.deepEqual(recoveryPass, { itemCount: 1, eventCount: 0, unreadableItemCount: 0 });
      assert.equal(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pruneEventStore does not rewind the projection image-strip cursor on already-stripped Claude Read rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:prune-cursor-clean");

      // Already-stripped Claude Read row keeps `"type":"base64"` with no raw image body.
      const cleanReadItem: OrchestrationV2TurnItem = {
        ...makePlainReadToolItem(threadId, "turn-item:prune:clean-claude", oldDay, {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", sizeBytes: 12_000 },
            },
          ],
        }),
        viewedImagePath: "/workspace/clean.png",
      };
      const headItem = {
        ...makePlainReadToolItem(threadId, "turn-item:prune:head", oldDay, { text: "stream head" }),
        ordinal: 2,
      };
      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, oldDay), oldDay),
            id: EventId.make("event:pc:t"),
          },
          {
            id: EventId.make("event:pc:clean"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: cleanReadItem,
          },
          {
            id: EventId.make("event:pc:head"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: headItem,
          },
        ],
      });
      const [maxSeqClean] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${maxSeqClean!.seq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${maxSeqClean!.seq}, ${DateTime.formatIso(oldDay)}),
               (${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}, 1, 1001, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      yield* TestClock.setTime(Date.parse("2026-10-03T00:00:00.000Z"));
      yield* maintenance.pruneEventStore();

      const [cursorAfterClean] = yield* sql<{ readonly last_sequence: number }>`
        SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
      `;
      assert.equal(cursorAfterClean?.last_sequence, 1001);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pruneEventStore rewinds the projection image-strip cursor for unstripped items below the saved cursor",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:prune-cursor-dirty");
      const dirtyItem = makeReadImageItem(threadId, "turn-item:prune:dirty", 1, oldDay, 6_000, 9);
      const headItem = {
        ...makePlainReadToolItem(threadId, "turn-item:prune:head2", oldDay, {
          text: "stream head",
        }),
        ordinal: 2,
      };
      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, oldDay), oldDay),
            id: EventId.make("event:pcd:t"),
          },
          {
            id: EventId.make("event:pc:dirty"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: dirtyItem,
          },
          {
            id: EventId.make("event:pc:head2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: headItem,
          },
        ],
      });
      const [dirtyRow] = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${dirtyItem.id}
      `;
      const [maxSeqDirty] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${maxSeqDirty!.seq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${maxSeqDirty!.seq}, ${DateTime.formatIso(oldDay)}),
               (${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}, 1, 1001, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      yield* TestClock.setTime(Date.parse("2026-10-03T00:00:00.000Z"));
      yield* maintenance.pruneEventStore();

      const [cursorAfterDirty] = yield* sql<{ readonly last_sequence: number }>`
        SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
      `;
      assert.equal(cursorAfterDirty?.last_sequence, dirtyRow!.rowid - 1);
      const afterPrunePass = yield* maintenance.stripStoredToolOutputImageBytes();
      assert.equal(afterPrunePass.itemCount, 1);
      assert.equal(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pruneEventStore handles deeply nested (>1,000-level) and malformed JSON payloads without aborting or skipping image cleanup",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:deep-json-prune");
      let deepInput: unknown = "leaf";
      for (let depth = 0; depth < 1_005; depth += 1) deepInput = [deepInput];

      const deepItem: OrchestrationV2TurnItem = {
        ...makeReadImageItem(threadId, "turn-item:deep:image", 1, oldDay, 6_000, 8),
        input: deepInput,
      };
      const headItem = {
        ...makePlainReadToolItem(threadId, "turn-item:deep:head", oldDay, { text: "head" }),
        ordinal: 2,
      };
      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, oldDay), oldDay),
            id: EventId.make("event:dj:t"),
          },
          {
            id: EventId.make("event:dj:deep"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: deepItem,
          },
        ],
      });
      // Also insert a truly malformed JSON event row strictly in the prunable range (before head).
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:dj:malformed', 'thread', ${threadId}, 3, 'turn-item.updated',
          ${DateTime.formatIso(oldDay)}, 'server', '{broken-json', '{}', 2
        )
      `;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:dj:head"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: headItem,
          },
        ],
      });
      const [maxSeqRow] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${maxSeqRow!.seq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${maxSeqRow!.seq}, ${DateTime.formatIso(oldDay)}),
               (${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}, 1, 1001, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      yield* TestClock.setTime(Date.parse("2026-10-03T00:00:00.000Z"));
      const pruned = yield* maintenance.pruneEventStore();
      assert.isAtLeast(pruned.deletedEventCount, 2);

      // Cursor rewound conservatively so the deeply nested Read image projection still strips cleanly.
      const stripPass = yield* maintenance.stripStoredToolOutputImageBytes();
      assert.equal(stripPass.itemCount, 1);
      assert.equal(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "backfill re-budgets reconciliation projection fetches after pauses when queued rows grow concurrently",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:reconcile-pause-growth");
      const anchors = [0, 1, 2].map((index) =>
        makeReadImageItem(threadId, `turn-item:rpg:anchor:${index}`, index + 1, now, 1_000, 1),
      );
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:rpg:t") },
          ...anchors.map((item, index) => ({
            id: EventId.make(`event:rpg:a:${index}`),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: now,
            payload: item,
          })),
        ],
      });
      yield* maintenance.stripStoredToolOutputImageBytes();

      // Reuse all three anchor rowids below the saved item cursor so the event scan drives reconciliation.
      const anchorRows = yield* sql<{ readonly rowid: number; readonly turn_item_id: string }>`
        SELECT rowid, turn_item_id FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
        ORDER BY rowid ASC
      `;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
      const targets = [0, 1, 2].map((index) =>
        makeReadImageItem(
          threadId,
          `turn-item:rpg:target:${index}`,
          10 + index,
          now,
          11_000,
          2 + index,
        ),
      );
      yield* sink.write({
        events: targets.map((item, index) => ({
          id: EventId.make(`event:rpg:t:${index}`),
          type: "turn-item.updated" as const,
          threadId,
          occurredAt: now,
          payload: item,
        })),
      });
      for (const [index, target] of targets.entries()) {
        yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET rowid = ${anchorRows[index]!.rowid}
          WHERE turn_item_id = ${target.id}
        `;
      }

      // Start targets[0] at ~53 KB (batch 1 = 1 row) and targets[1], targets[2] at ~15 KB each
      // (30 KB combined pre-pause, then grow both to ~40 KB each = 80 KB > 60 KB during pause).
      const initialBig0 = makeReadImageItem(threadId, targets[0]!.id, 10, now, 40_000, 9);
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${JSON.stringify({
          title: initialBig0.title,
          toolName: initialBig0.toolName,
          viewedImagePath: initialBig0.viewedImagePath,
          input: initialBig0.input,
          output: initialBig0.output,
          startedAt: now,
          completedAt: now,
          nativeItemRef: null,
        })}
        WHERE turn_item_id = ${targets[0]!.id}
      `;

      let grewDuringPause = false;
      const observedReconcileBatches: Array<
        PayloadBatchMeasurement & { readonly afterGrowth: boolean }
      > = [];
      const observedSql = makeObservedSqlClient(sql, (measurement) => {
        if (
          measurement.query.includes("FROM orchestration_v2_projection_turn_items") &&
          measurement.query.includes("WHERE turn_item_id IN")
        ) {
          observedReconcileBatches.push({ ...measurement, afterGrowth: grewDuringPause });
        }
      });
      const observedLayer = Layer.fresh(ProjectionMaintenance.layer).pipe(
        Layer.provide(Layer.succeed(SqlClient.SqlClient, observedSql)),
      );

      const pass = yield* Effect.gen(function* () {
        const observedMaint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        return yield* observedMaint.stripStoredToolOutputImageBytes({
          betweenPages: Effect.gen(function* () {
            if (grewDuringPause || observedReconcileBatches.length === 0) return;
            grewDuringPause = true;
            // Grow targets[1] and targets[2] to ~40 KB base64 each (~80 KB combined > 60 KB cap).
            for (const target of targets.slice(1)) {
              const bigger = makeReadImageItem(
                threadId,
                target.id,
                target.ordinal,
                now,
                30_000,
                12,
              );
              yield* sql`
                UPDATE orchestration_v2_projection_turn_items
                SET payload_json = ${JSON.stringify({
                  title: bigger.title,
                  toolName: bigger.toolName,
                  viewedImagePath: bigger.viewedImagePath,
                  input: bigger.input,
                  output: bigger.output,
                  startedAt: now,
                  completedAt: now,
                  nativeItemRef: null,
                })}
                WHERE turn_item_id = ${target.id}
              `;
            }
          }).pipe(Effect.orDie),
        });
      }).pipe(
        Effect.provide(observedLayer),
        Effect.provideService(ProjectionMaintenance.ToolOutputImageStripBatchMaxBytes, 60_000),
      );

      assert.isTrue(grewDuringPause);
      assert.deepEqual(pass, { itemCount: 3, eventCount: 3, unreadableItemCount: 0 });
      assert.equal(observedReconcileBatches.length, 3);
      for (const batch of observedReconcileBatches) {
        assert.equal(batch.rowCount, 1);
        assert.isAtMost(batch.payloadBytes, 60_000);
      }
      const postGrowthBatches = observedReconcileBatches.filter((batch) => batch.afterGrowth);
      assert.equal(postGrowthBatches.length, 2);
      assert.isTrue(
        postGrowthBatches.every(
          (batch) =>
            batch.rowCount === 1 && batch.payloadBytes >= 40_000 && batch.payloadBytes <= 60_000,
        ),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "backfill enforces ToolOutputImageStripBatchMaxBytes on growing projection conflict retries",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:backfill-grow-retry");
      const growItems = [0, 1, 2].map((index) =>
        makeReadImageItem(threadId, `turn-item:grow:${index}`, index + 1, now, 3_000, 4 + index),
      );
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:gr:t") },
          ...growItems.map((item, index) => ({
            id: EventId.make(`event:gr:${index}`),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: now,
            payload: item,
          })),
        ],
      });

      const retryBatches: Array<PayloadBatchMeasurement> = [];
      const race = makeWriteTransactionRace(
        sql,
        (query) =>
          query.includes("FROM orchestration_v2_projection_turn_items") &&
          query.includes("WHERE rowid IN") &&
          !query.includes("octet_length"),
        () =>
          Effect.forEach(growItems, (item, index) => {
            const bigger = makeReadImageItem(threadId, item.id, index + 1, now, 18_750, 10 + index);
            return sql`
              UPDATE orchestration_v2_projection_turn_items
              SET payload_json = ${JSON.stringify({
                title: bigger.title,
                toolName: bigger.toolName,
                viewedImagePath: bigger.viewedImagePath,
                input: bigger.input,
                output: bigger.output,
                startedAt: now,
                completedAt: now,
                nativeItemRef: null,
              })}
              WHERE turn_item_id = ${item.id}
            `;
          }).pipe(Effect.asVoid),
        1,
        (measurement) => {
          if (
            measurement.query.includes("FROM orchestration_v2_projection_turn_items") &&
            measurement.query.includes("WHERE turn_item_id IN")
          ) {
            retryBatches.push(measurement);
          }
        },
      );

      const growPass = yield* Effect.gen(function* () {
        const racingMaint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        return yield* racingMaint.stripStoredToolOutputImageBytes();
      }).pipe(
        Effect.provide(race.layer),
        Effect.provideService(ProjectionMaintenance.ToolOutputImageStripBatchMaxBytes, 60_000),
        Effect.provideService(Statement.CurrentTransformer, race.transformer),
      );

      assert.equal(growPass.itemCount, 3);
      assert.isAtLeast(retryBatches.length, 2);
      for (const batch of retryBatches) {
        assert.isAtMost(batch.payloadBytes, 60_000);
        assert.isAtMost(batch.rowCount, 2);
      }
      assert.isTrue(retryBatches.some((batch) => batch.payloadBytes >= 25_000));
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "backfill invokes betweenPages after every event batch even when projections need no reconciliation",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:backfill-empty-pace");
      const paceItems = [0, 1, 2, 3].map((index) =>
        makeReadImageItem(threadId, `turn-item:pace:${index}`, index + 1, now, 4_500, 15 + index),
      );
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:ep:t") },
          ...paceItems.map((item, index) => ({
            id: EventId.make(`event:ep:${index}`),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: now,
            payload: item,
          })),
        ],
      });
      for (const item of paceItems) {
        yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_json = ${JSON.stringify({
            title: "Read",
            toolName: "Read",
            input: { file_path: "/workspace/plain.txt" },
            output: { text: "plain text" },
            startedAt: now,
            completedAt: now,
            nativeItemRef: null,
          })}
          WHERE turn_item_id = ${item.id}
        `;
      }

      const eventPhaseTrace: Array<"event-batch" | "pause"> = [];
      let inEventPhase = false;
      const observeEventPhase: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (
          query.includes("FROM orchestration_events") &&
          query.includes("WHERE sequence IN") &&
          !query.includes("octet_length")
        ) {
          inEventPhase = true;
          eventPhaseTrace.push("event-batch");
        }
        return Effect.succeed(statement);
      };
      const pacePass = yield* maintenance
        .stripStoredToolOutputImageBytes({
          betweenPages: Effect.sync(() => {
            if (inEventPhase) eventPhaseTrace.push("pause");
          }),
        })
        .pipe(
          Effect.provideService(ProjectionMaintenance.ToolOutputImageStripBatchMaxBytes, 7_000),
          Effect.provideService(Statement.CurrentTransformer, observeEventPhase),
        );
      assert.equal(pacePass.eventCount, 4);
      assert.deepEqual(eventPhaseTrace, [
        "event-batch",
        "pause",
        "event-batch",
        "pause",
        "event-batch",
        "pause",
        "event-batch",
        "pause",
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cold-thread retention withholds the completion mark when a late same-timestamp update arrives after page 1",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const threadId = ThreadId.make("thread:retention-late-same-ts");
      const lateBody = "LATE-REVISION-BODY-".repeat(600);
      const items = Array.from({ length: 51 }, (_, index) => ({
        ...makePlainReadToolItem(threadId, `turn-item:late:${index}`, oldAt, {
          text: `initial-${index}-`.repeat(20),
        }),
        ordinal: index + 1,
      }));
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldAt), archivedAt: oldAt }, oldAt),
            id: EventId.make("event:late:t"),
          },
          ...items.map((item, index) => ({
            id: EventId.make(`event:late:i:${index}`),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: oldAt,
            payload: item,
          })),
        ],
      });

      let injected = false;
      const pass1 = yield* maintenance.pruneColdThreadToolOutput({
        idleBefore,
        betweenPages: Effect.gen(function* () {
          if (injected) return;
          injected = true;
          // Insert a same-timestamp revision for item 0 (already pruned on page 1) after page 1.
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:late:revision"),
                type: "turn-item.updated",
                threadId,
                occurredAt: oldAt,
                payload: {
                  ...items[0]!,
                  output: { text: lateBody },
                },
              },
            ],
          });
        }).pipe(Effect.orDie),
      });
      assert.isTrue(injected);
      assert.equal(pass1.threadCount, 0);
      const marksAfterPass1 = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_thread_output_retention WHERE thread_id = ${threadId}
      `;
      assert.lengthOf(marksAfterPass1, 0);

      // Next pass picks up the unmarked thread and prunes both the late item and late event.
      const pass2 = yield* maintenance.pruneColdThreadToolOutput({ idleBefore });
      assert.equal(pass2.threadCount, 1);
      assert.equal(pass2.itemCount, 1);
      assert.equal(pass2.eventCount, 1);
      const survivingEvents = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      const survivingItems = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}
      `;
      assert.isFalse(survivingEvents.some((row) => row.payload_json.includes(lateBody)));
      assert.isFalse(survivingItems.some((row) => row.payload_json.includes(lateBody)));
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cold-thread retention invalidates a prior completion mark when a later turn-item write reuses the same timestamp",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const threadId = ThreadId.make("thread:retention-post-same-ts");
      const firstItem = makePlainReadToolItem(threadId, "turn-item:post-ts:1", oldAt, {
        text: "first-output-".repeat(80),
      });
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldAt), archivedAt: oldAt }, oldAt),
            id: EventId.make("event:post-ts:t"),
          },
          {
            id: EventId.make("event:post-ts:1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldAt,
            payload: firstItem,
          },
        ],
      });

      const pass1 = yield* maintenance.pruneColdThreadToolOutput({ idleBefore });
      assert.equal(pass1.threadCount, 1);
      assert.lengthOf(
        yield* sql`SELECT thread_id FROM orchestration_v2_thread_output_retention WHERE thread_id = ${threadId}`,
        1,
      );

      // Write a second turn-item revision reusing the exact same timestamp `oldAt`.
      const secondBody = "POST-COMPLETION-SAME-TS-".repeat(400);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:post-ts:2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldAt,
            payload: {
              ...makePlainReadToolItem(threadId, "turn-item:post-ts:2", oldAt, {
                text: secondBody,
              }),
              ordinal: 2,
            },
          },
        ],
      });
      assert.lengthOf(
        yield* sql`SELECT thread_id FROM orchestration_v2_thread_output_retention WHERE thread_id = ${threadId}`,
        0,
      );

      const pass2 = yield* maintenance.pruneColdThreadToolOutput({ idleBefore });
      assert.equal(pass2.threadCount, 1);
      assert.equal(pass2.itemCount, 1);
      assert.equal(pass2.eventCount, 1);
      const events = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      assert.isFalse(events.some((row) => row.payload_json.includes(secondBody)));
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pruneEventStore tolerates a deleted thread with a malformed run.updated event and preserves it conservatively",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:deleted-malformed-run");
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldDay), deletedAt: oldDay }, oldDay),
            id: EventId.make("event:dmr:t"),
          },
          {
            id: EventId.make("event:dmr:item"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: makePlainReadToolItem(threadId, "turn-item:dmr:1", oldDay, {
              text: "purgeable content",
            }),
          },
        ],
      });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:dmr:bad-run', 'thread', ${threadId}, 99, 'run.updated',
          ${DateTime.formatIso(oldDay)}, 'server', '{broken-run-json', '{}', 2
        )
      `;

      const pruned = yield* maintenance.pruneEventStore();
      assert.isAtLeast(pruned.purgedRowCount, 1);
      const survivingBadRun = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events WHERE event_id = 'event:dmr:bad-run'
      `;
      assert.lengthOf(survivingBadRun, 1);
      const remainingItems = yield* sql<{ readonly turn_item_id: string }>`
        SELECT turn_item_id FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}
      `;
      assert.lengthOf(remainingItems, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "compactColdThreadHistory skips >1,000-level nested events conservatively without aborting compaction",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const threadId = ThreadId.make("thread:compact-deep-json");
      let deepInput: unknown = "leaf";
      for (let depth = 0; depth < 1_005; depth += 1) deepInput = [deepInput];

      const normalItem = makePlainReadToolItem(threadId, "turn-item:cdj:normal", oldDay, {
        text: "v1",
      });
      const deepItem: OrchestrationV2TurnItem = {
        ...makePlainReadToolItem(threadId, "turn-item:cdj:deep", oldDay, { text: "deep" }),
        ordinal: 2,
        input: deepInput,
      };
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldDay), archivedAt: oldDay }, oldDay),
            id: EventId.make("event:cdj:t"),
          },
          {
            id: EventId.make("event:cdj:n1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: normalItem,
          },
          {
            id: EventId.make("event:cdj:n2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: { ...normalItem, output: { text: "v2" } },
          },
          {
            id: EventId.make("event:cdj:deep"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: deepItem,
          },
        ],
      });

      const compacted = yield* maintenance.compactColdThreadHistory({ idleBefore });
      assert.equal(compacted.threadCount, 1);
      assert.equal(compacted.deletedEventCount, 1);
      const deepEvent = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events WHERE event_id = 'event:cdj:deep'
      `;
      assert.lengthOf(deepEvent, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "inspection and backfill detect and strip image bodies nested beneath >1,000 arrays",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:deep-nested-image");
      const readBase64 = Buffer.alloc(12_000, 7).toString("base64");
      let nestedOutput: unknown = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: readBase64 },
      };
      for (let depth = 0; depth < 1_005; depth += 1) nestedOutput = [nestedOutput];

      const deepImageItem: OrchestrationV2TurnItem = {
        ...makePlainReadToolItem(threadId, "turn-item:deep-img:1", now, nestedOutput),
        viewedImagePath: "/workspace/deep-img.png",
      };
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:di:t") },
          {
            id: EventId.make("event:di:1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: deepImageItem,
          },
        ],
      });

      assert.isAbove(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 30_000);
      const pass = yield* maintenance.stripStoredToolOutputImageBytes({ fullScan: true });
      assert.deepEqual(pass, { itemCount: 1, eventCount: 1, unreadableItemCount: 0 });
      assert.equal(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "inspection, prune rewind, and incremental backfill handle whitespace-separated JSON image keys without masking base64 markers",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:alt-json-whitespace");
      const pngBase64 = Buffer.alloc(12_000, 3).toString("base64");
      // Uses `{ type: "image", mimeType: "image/png", data: ... }` so there is NO `"base64"` substring.
      const spacedItem: OrchestrationV2TurnItem = {
        ...makePlainReadToolItem(threadId, "turn-item:alt:spaced", oldDay, {
          content: [{ type: "image", mimeType: "image/png", data: pngBase64 }],
        }),
        viewedImagePath: "/workspace/spaced.png",
      };
      const headItem = {
        ...makePlainReadToolItem(threadId, "turn-item:alt:spaced-head", oldDay, { text: "head" }),
        ordinal: 2,
      };
      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, oldDay), oldDay),
            id: EventId.make("event:as:t"),
          },
          {
            id: EventId.make("event:as:spaced"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: spacedItem,
          },
          {
            id: EventId.make("event:as:head"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: headItem,
          },
        ],
      });

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = REPLACE(payload_json, '"data":', '"data" : ')
        WHERE turn_item_id = ${spacedItem.id}
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = REPLACE(payload_json, '"data":', '"data" : ')
        WHERE event_id = 'event:as:spaced'
      `;
      const [stored] = yield* sql<{ readonly row_id: number; readonly payload_json: string }>`
        SELECT rowid AS row_id, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${spacedItem.id}
      `;
      assert.isFalse(stored!.payload_json.includes("base64"));
      assert.isTrue(stored!.payload_json.includes('"data" : '));

      assert.isAbove(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 30_000);

      // Seed saved cursor past this row and prune its event to prove real rewind + incremental recovery.
      const [maxSeq] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${maxSeq!.seq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${maxSeq!.seq}, ${DateTime.formatIso(oldDay)}),
               (${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}, 1, 1001, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      yield* TestClock.setTime(Date.parse("2026-10-03T00:00:00.000Z"));
      yield* maintenance.pruneEventStore();

      const [cursorAfterPrune] = yield* sql<{ readonly last_sequence: number }>`
        SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
      `;
      assert.equal(cursorAfterPrune?.last_sequence, stored!.row_id - 1);

      const pass = yield* maintenance.stripStoredToolOutputImageBytes();
      assert.deepEqual(pass, { itemCount: 1, eventCount: 0, unreadableItemCount: 0 });
      assert.equal(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "inspection, prune rewind, and incremental backfill handle unicode-escaped JSON image keys",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:alt-json-unicode");
      const pngBase64 = Buffer.alloc(12_000, 4).toString("base64");
      const escapedItem: OrchestrationV2TurnItem = {
        ...makePlainReadToolItem(threadId, "turn-item:alt:escaped", oldDay, {
          content: [{ type: "image", mimeType: "image/png", data: pngBase64 }],
        }),
        viewedImagePath: "/workspace/escaped.png",
      };
      const headItem = {
        ...makePlainReadToolItem(threadId, "turn-item:alt:escaped-head", oldDay, { text: "head" }),
        ordinal: 2,
      };
      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, oldDay), oldDay),
            id: EventId.make("event:au:t"),
          },
          {
            id: EventId.make("event:au:escaped"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: escapedItem,
          },
          {
            id: EventId.make("event:au:head"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: headItem,
          },
        ],
      });

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = REPLACE(payload_json, '"data":', '"d\\u0061ta":')
        WHERE turn_item_id = ${escapedItem.id}
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = REPLACE(
          REPLACE(payload_json, '"data":', '"d\\u0061ta":'),
          '"dynamic_tool"',
          '"dynamic_\\u0074ool"'
        )
        WHERE event_id = 'event:au:escaped'
      `;
      const [stored] = yield* sql<{ readonly row_id: number; readonly payload_json: string }>`
        SELECT rowid AS row_id, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${escapedItem.id}
      `;
      assert.isFalse(stored!.payload_json.includes("base64"));
      assert.isFalse(stored!.payload_json.includes('"data"'));

      assert.isAbove(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 30_000);

      const [maxSeq] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${maxSeq!.seq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${maxSeq!.seq}, ${DateTime.formatIso(oldDay)}),
               (${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}, 1, 1001, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      yield* TestClock.setTime(Date.parse("2026-10-03T00:00:00.000Z"));
      yield* maintenance.pruneEventStore();

      const [cursorAfterPrune] = yield* sql<{ readonly last_sequence: number }>`
        SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
      `;
      assert.equal(cursorAfterPrune?.last_sequence, stored!.row_id - 1);

      const pass = yield* maintenance.stripStoredToolOutputImageBytes();
      assert.deepEqual(pass, { itemCount: 1, eventCount: 0, unreadableItemCount: 0 });
      assert.equal(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pruneEventStore does not rewind the projection image-strip cursor for clean Read rows with unrelated metadata.data",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:clean-metadata-data");
      const cleanWithMetadataData: OrchestrationV2TurnItem = {
        ...makePlainReadToolItem(threadId, "turn-item:clean-meta:1", oldDay, {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", sizeBytes: 12_000 },
            },
          ],
          metadata: { data: "caption" },
        }),
        viewedImagePath: "/workspace/clean-meta.png",
      };
      const headItem = {
        ...makePlainReadToolItem(threadId, "turn-item:clean-meta:head", oldDay, { text: "head" }),
        ordinal: 2,
      };
      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, oldDay), oldDay),
            id: EventId.make("event:cm:t"),
          },
          {
            id: EventId.make("event:cm:clean"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: cleanWithMetadataData,
          },
          {
            id: EventId.make("event:cm:head"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: headItem,
          },
        ],
      });
      const [maxSeq] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${maxSeq!.seq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${maxSeq!.seq}, ${DateTime.formatIso(oldDay)}),
               (${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}, 1, 1001, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      yield* TestClock.setTime(Date.parse("2026-10-03T00:00:00.000Z"));
      yield* maintenance.pruneEventStore();

      const [cursor] = yield* sql<{ readonly last_sequence: number }>`
        SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
      `;
      assert.equal(cursor?.last_sequence, 1001);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "inspection and backfill process dense single-image batches linearly without quadratic candidate rescanning",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:dense-linear-scan");
      const count = 40;
      const items = Array.from({ length: count }, (_, index) =>
        makeReadImageItem(threadId, `turn-item:dense:${index}`, index + 1, now, 9_000, index % 10),
      );
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:dense:t") },
          ...items.map((item, index) => ({
            id: EventId.make(`event:dense:${index}`),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: now,
            payload: item,
          })),
        ],
      });

      const countSizingVisits = () => {
        let projectionSizeVisits = 0;
        let eventSizeVisits = 0;
        const transformer: Statement.Transformer = (statement) => {
          const [query, params] = statement.compile();
          if (query.includes("octet_length(payload_json)") && query.includes("WHERE rowid IN")) {
            projectionSizeVisits += params.length;
          } else if (
            query.includes("octet_length(payload_json)") &&
            query.includes("WHERE sequence IN")
          ) {
            eventSizeVisits += params.length;
          }
          return Effect.succeed(statement);
        };
        return {
          transformer,
          counts: () => ({ projectionSizeVisits, eventSizeVisits }),
        };
      };

      const inspectProbe = countSizingVisits();
      const recoverable = yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes.pipe(
        Effect.provideService(ProjectionMaintenance.ToolOutputImageStripBatchMaxBytes, 10_000),
        Effect.provideService(Statement.CurrentTransformer, inspectProbe.transformer),
      );
      assert.isAbove(recoverable, 900_000);
      // Linear O(N): 40 candidates sized once each (vs 820 under quadratic remaining-set rescanning).
      assert.deepEqual(inspectProbe.counts(), {
        projectionSizeVisits: count,
        eventSizeVisits: count,
      });

      const stripProbe = countSizingVisits();
      const stripped = yield* maintenance
        .stripStoredToolOutputImageBytes()
        .pipe(
          Effect.provideService(ProjectionMaintenance.ToolOutputImageStripBatchMaxBytes, 10_000),
          Effect.provideService(Statement.CurrentTransformer, stripProbe.transformer),
        );
      assert.deepEqual(stripped, { itemCount: count, eventCount: count, unreadableItemCount: 0 });
      assert.deepEqual(stripProbe.counts(), {
        projectionSizeVisits: count,
        eventSizeVisits: count,
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "purge preserves deleted source history when referenced by a deep live fork, a transitive deep intermediate fork, or alongside a malformed live thread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const runId = RunId.make("run:deep-fork-src");
      const sourceId = ThreadId.make("thread:deep-fork-source");
      const midId = ThreadId.make("thread:deep-fork-mid");
      const liveForkId = ThreadId.make("thread:deep-fork-live");
      const deepLiveForkId = ThreadId.make("thread:deep-live-direct-fork");
      const directSourceId = ThreadId.make("thread:deep-live-direct-source");
      const unrefDeletedId = ThreadId.make("thread:malformed-guard-source");
      const malformedLiveId = ThreadId.make("thread:malformed-live-guard");

      let deepField: unknown = "leaf";
      for (let depth = 0; depth < 1_005; depth += 1) deepField = [deepField];

      // 1. Direct deep live fork -> deleted source
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(directSourceId, now), deletedAt: now }, now),
            id: EventId.make("event:df:ds:t"),
          },
          {
            id: EventId.make("event:df:ds:item"),
            type: "turn-item.updated",
            threadId: directSourceId,
            occurredAt: now,
            payload: makePlainReadToolItem(directSourceId, "turn-item:df:ds:1", now, {
              text: "direct source content",
            }),
          },
          {
            ...threadCreated(
              {
                ...makeThread(deepLiveForkId, now),
                forkedFrom: { type: "run", threadId: directSourceId, runId },
              },
              now,
            ),
            id: EventId.make("event:df:dlf:t"),
          },
          // 2. Transitive chain: live valid fork -> deleted deep intermediate -> deleted source
          {
            ...threadCreated({ ...makeThread(sourceId, now), deletedAt: now }, now),
            id: EventId.make("event:df:src:t"),
          },
          {
            id: EventId.make("event:df:src:item"),
            type: "turn-item.updated",
            threadId: sourceId,
            occurredAt: now,
            payload: makePlainReadToolItem(sourceId, "turn-item:df:src:1", now, {
              text: "transitive source content",
            }),
          },
          {
            ...threadCreated(
              {
                ...makeThread(midId, now),
                deletedAt: now,
                forkedFrom: { type: "run", threadId: sourceId, runId },
              },
              now,
            ),
            id: EventId.make("event:df:mid:t"),
          },
          {
            id: EventId.make("event:df:mid:item"),
            type: "turn-item.updated",
            threadId: midId,
            occurredAt: now,
            payload: makePlainReadToolItem(midId, "turn-item:df:mid:1", now, {
              text: "intermediate content",
            }),
          },
          {
            ...threadCreated(
              {
                ...makeThread(liveForkId, now),
                forkedFrom: { type: "run", threadId: midId, runId },
              },
              now,
            ),
            id: EventId.make("event:df:live:t"),
          },
        ],
      });

      // Add a 1,005-level unrelated field to both deepLiveForkId and midId so json_valid() is 0.
      for (const tid of [deepLiveForkId, midId]) {
        const [row] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${tid}
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = ${JSON.stringify({ ...(JSON.parse(row!.payload_json) as Record<string, unknown>), extra: deepField })}
          WHERE thread_id = ${tid}
        `;
      }

      assert.equal(yield* maintenance.purgeDeletedThread(directSourceId), 0);
      assert.equal(yield* maintenance.purgeDeletedThread(sourceId), 0);
      assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
      assert.lengthOf(
        yield* sql`SELECT turn_item_id FROM orchestration_v2_projection_turn_items WHERE thread_id IN (${directSourceId}, ${sourceId}, ${midId})`,
        3,
      );

      // 3. A deep fork without its discriminator still protects its deleted source.
      const [deepRow] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${deepLiveForkId}
      `;
      const damagedFork = {
        ...(JSON.parse(deepRow!.payload_json) as Record<string, unknown>),
        forkedFrom: { threadId: directSourceId, runId },
      };
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = ${JSON.stringify(damagedFork)}
        WHERE thread_id = ${deepLiveForkId}
      `;
      assert.equal(yield* maintenance.purgeDeletedThread(directSourceId), 0);
      assert.lengthOf(
        yield* sql`SELECT turn_item_id FROM orchestration_v2_projection_turn_items WHERE thread_id = ${directSourceId}`,
        1,
      );
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = ${deepRow!.payload_json}
        WHERE thread_id = ${deepLiveForkId}
      `;

      // 4. Unrelated malformed live thread whose thread.created is also unreadable fails closed.
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(unrefDeletedId, now), deletedAt: now }, now),
            id: EventId.make("event:df:unref:t"),
          },
          {
            id: EventId.make("event:df:unref:item"),
            type: "turn-item.updated",
            threadId: unrefDeletedId,
            occurredAt: now,
            payload: makePlainReadToolItem(unrefDeletedId, "turn-item:df:unref:1", now, {
              text: "protected while live thread unreadable",
            }),
          },
          {
            ...threadCreated(makeThread(malformedLiveId, now), now),
            id: EventId.make("event:df:bad:t"),
          },
        ],
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = '{corrupt-live-fork'
        WHERE thread_id = ${malformedLiveId}
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = '{corrupt-live-fork'
        WHERE event_id = 'event:df:bad:t'
      `;
      assert.equal(yield* maintenance.purgeDeletedThread(unrefDeletedId), 0);
      assert.lengthOf(
        yield* sql`SELECT turn_item_id FROM orchestration_v2_projection_turn_items WHERE thread_id = ${unrefDeletedId}`,
        1,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cold retention and history compaction preserve an archived root when an active family member has >1,000-level JSON or any thread is malformed",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const rootId = ThreadId.make("thread:deep-family-root");
      const childId = ThreadId.make("thread:deep-family-active-child");
      let deepField: unknown = "leaf";
      for (let depth = 0; depth < 1_005; depth += 1) deepField = [deepField];

      const item = makePlainReadToolItem(rootId, "turn-item:dfr:1", oldAt, {
        text: "root output ".repeat(500),
      });
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(rootId, oldAt), archivedAt: oldAt }, oldAt),
            id: EventId.make("event:dfr:root"),
          },
          {
            id: EventId.make("event:dfr:i1"),
            type: "turn-item.updated",
            threadId: rootId,
            occurredAt: oldAt,
            payload: item,
          },
          {
            id: EventId.make("event:dfr:i2"),
            type: "turn-item.updated",
            threadId: rootId,
            occurredAt: oldAt,
            payload: { ...item, output: { text: "root output v2 ".repeat(500) } },
          },
          {
            ...threadCreated(
              {
                ...makeThread(childId, oldAt),
                lineage: {
                  rootThreadId: rootId,
                  parentThreadId: rootId,
                  relationshipToParent: "fork",
                },
              },
              oldAt,
            ),
            id: EventId.make("event:dfr:child"),
          },
        ],
      });

      const [childRow] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${childId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = ${JSON.stringify({ ...(JSON.parse(childRow!.payload_json) as Record<string, unknown>), extra: deepField })}
        WHERE thread_id = ${childId}
      `;

      const { warnings, capture } = captureMaintenanceWarnings();
      const retained = yield* maintenance
        .pruneColdThreadToolOutput({ idleBefore })
        .pipe(Effect.provide(capture));
      assert.equal(retained.threadCount, 0);
      assert.equal(retained.itemCount, 0);
      const compacted = yield* maintenance
        .compactColdThreadHistory({ idleBefore })
        .pipe(Effect.provide(capture));
      assert.equal(compacted.threadCount, 0);
      assert.equal(compacted.deletedEventCount, 0);
      assert.deepEqual(warnings, []);

      // Activity can no longer be verified once only the child's creation event is readable.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET archived_at = ${DateTime.formatIso(oldAt)}, payload_json = '{broken-thread'
        WHERE thread_id = ${childId}
      `;
      const blockedRetention = yield* maintenance.pruneColdThreadToolOutput({ idleBefore });
      assert.equal(blockedRetention.threadCount, 0);
      const blockedCompaction = yield* maintenance.compactColdThreadHistory({ idleBefore });
      assert.equal(blockedCompaction.threadCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pruneEventStore preserves borrowed prompt anchors for deeply nested retained heads and fails closed on malformed prompt holders",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:deep-prompt-ref");
      let deepField: unknown = "leaf";
      for (let depth = 0; depth < 1_005; depth += 1) deepField = [deepField];

      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, oldDay), oldDay),
            id: EventId.make("event:dp:1"),
          },
          {
            id: EventId.make("event:dp:2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: makePlainReadToolItem(threadId, "turn-item:dp:drop", oldDay, { text: "drop" }),
          },
          {
            id: EventId.make("event:dp:3"),
            type: "subagent.updated",
            threadId,
            occurredAt: oldDay,
            payload: {
              id: NodeId.make("subagent:dp"),
              threadId,
              runId: null,
              parentNodeId: NodeId.make("node:dp-parent"),
              origin: "provider_native",
              createdBy: "agent",
              driver: providerDriver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: {
                driver: providerDriver,
                nativeId: "dp-review",
                strength: "strong",
              },
              prompt: "borrowed prompt anchor",
              progress: "running",
              title: "Review",
              model: null,
              status: "running",
              result: null,
              startedAt: oldDay,
              completedAt: null,
              updatedAt: oldDay,
            },
          },
          {
            id: EventId.make("event:dp:4"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: {
              ...makePlainReadToolItem(threadId, "turn-item:dp:drop2", oldDay, { text: "drop2" }),
              ordinal: 2,
            },
          },
          {
            id: EventId.make("event:dp:5"),
            type: "subagent.updated",
            threadId,
            occurredAt: oldDay,
            payload: {
              id: NodeId.make("subagent:dp"),
              threadId,
              runId: null,
              parentNodeId: NodeId.make("node:dp-parent"),
              origin: "provider_native",
              createdBy: "agent",
              driver: providerDriver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: {
                driver: providerDriver,
                nativeId: "dp-review",
                strength: "strong",
              },
              prompt: "borrowed prompt anchor",
              progress: "done",
              title: "Review",
              model: null,
              status: "completed",
              result: "done",
              startedAt: oldDay,
              completedAt: oldDay,
              updatedAt: oldDay,
            },
          },
        ],
      });

      const seqRows = yield* sql<{
        readonly sequence: number;
        readonly event_id: string;
        readonly payload_json: string;
      }>`
        SELECT sequence, event_id, payload_json
        FROM orchestration_events
        WHERE stream_id = ${threadId}
        ORDER BY sequence ASC
      `;
      const anchorSeq = seqRows.find((row) => row.event_id === "event:dp:3")!.sequence;
      const headRow = seqRows.find((row) => row.event_id === "event:dp:5")!;
      // Make retained head event deeply nested (>1,000 levels) while keeping promptSequence intact.
      const deepHeadPayload = {
        ...(JSON.parse(headRow.payload_json) as Record<string, unknown>),
        promptSequence: anchorSeq,
        extra: deepField,
      };
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = ${JSON.stringify(deepHeadPayload)}
        WHERE sequence = ${headRow.sequence}
      `;

      const maxSeq = headRow.sequence;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${maxSeq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${maxSeq}, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      yield* TestClock.setTime(Date.parse("2026-10-03T00:00:00.000Z"));
      const pruned = yield* maintenance.pruneEventStore();
      assert.equal(pruned.deletedEventCount, 2);

      const keptIds = (yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence ASC
        `).map((row) => row.event_id);
      assert.deepEqual(keptIds, ["event:dp:1", "event:dp:3", "event:dp:5"]);

      // Now corrupt the retained head to malformed JSON and insert a prunable event below it:
      // pruneEventStore must fail closed and delete 0 events.
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:dp:6', 'thread', ${threadId}, 99, 'subagent.updated',
          ${DateTime.formatIso(oldDay)}, 'server', '{corrupt-head', '{}', 2
        )
      `;
      const [newMax] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${newMax!.seq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${newMax!.seq}, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      const { warnings, capture } = captureMaintenanceWarnings();
      const blocked = yield* maintenance.pruneEventStore().pipe(Effect.provide(capture));
      assert.equal(blocked.deletedEventCount, 0);
      assert.deepEqual(warnings, [
        holdWarning("prune event store", { prompt: 1, fork: 0, family: 0 }),
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cold-thread retention reconciles historical ordinary tool events after a same-timestamp MCP App replacement during a pause",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const threadId = ThreadId.make("thread:retention-mcp-replace");
      const oldOrdinaryBody = "OLD-ORDINARY-OUTPUT-".repeat(1_500);
      const items = Array.from({ length: 51 }, (_, index) => ({
        ...makePlainReadToolItem(threadId, `turn-item:mcpr:${index + 1}`, oldAt, {
          text: index === 50 ? oldOrdinaryBody : `item-${index + 1}-`.repeat(20),
        }),
        ordinal: index + 1,
      }));
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldAt), archivedAt: oldAt }, oldAt),
            id: EventId.make("event:mcpr:t"),
          },
          ...items.map((item, index) => ({
            id: EventId.make(`event:mcpr:i:${index + 1}`),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: oldAt,
            payload: item,
          })),
        ],
      });

      const appRef = {
        attachmentId: "att-mcp-replace",
        server: "charts",
        tool: "render",
        resourceUri: "ui://charts/render",
      };
      const liveMcpMarker = "LIVE-MCP-APP-RESULT-PAYLOAD";
      let replaced = false;
      const pass1 = yield* maintenance.pruneColdThreadToolOutput({
        idleBefore,
        betweenPages: Effect.gen(function* () {
          if (replaced) return;
          replaced = true;
          // During pause 1, replace unread item 51 with an MCP App at the exact same timestamp.
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:mcpr:replace-51"),
                type: "turn-item.updated",
                threadId,
                occurredAt: oldAt,
                payload: {
                  ...items[50]!,
                  toolName: "mcp__charts__render",
                  output: {
                    [MCP_APP_OUTPUT_KEY]: appRef,
                    result: { content: [{ type: "text", text: liveMcpMarker }] },
                  },
                },
              },
            ],
          });
        }).pipe(Effect.orDie),
      });
      // Pass 1 already reconciled item 51's superseded ordinary event (<= lastSequence) while
      // withholding the completion mark because the stream head moved during the pause.
      assert.isTrue(replaced);
      assert.equal(pass1.threadCount, 0);
      assert.equal(pass1.eventCount, 51);
      assert.lengthOf(
        yield* sql`SELECT thread_id FROM orchestration_v2_thread_output_retention WHERE thread_id = ${threadId}`,
        0,
      );

      // Pass 2 confirms nothing stale remains, preserves the live MCP App, and publishes the mark.
      const pass2 = yield* maintenance.pruneColdThreadToolOutput({ idleBefore });
      assert.equal(pass2.threadCount, 1);
      assert.equal(pass2.itemCount, 0);
      assert.equal(pass2.eventCount, 0);
      assert.lengthOf(
        yield* sql`SELECT thread_id FROM orchestration_v2_thread_output_retention WHERE thread_id = ${threadId}`,
        1,
      );

      const eventsFor51 = yield* sql<{ readonly event_id: string; readonly payload_json: string }>`
        SELECT event_id, payload_json
        FROM orchestration_events
        WHERE stream_id = ${threadId}
          AND event_id IN ('event:mcpr:i:51', 'event:mcpr:replace-51')
        ORDER BY sequence ASC
      `;
      const oldEvent51 = eventsFor51.find((row) => row.event_id === "event:mcpr:i:51")!;
      const mcpEvent51 = eventsFor51.find((row) => row.event_id === "event:mcpr:replace-51")!;
      assert.isFalse(oldEvent51.payload_json.includes(oldOrdinaryBody));
      assert.isTrue(mcpEvent51.payload_json.includes(liveMcpMarker));

      const [proj51] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${items[50]!.id}
      `;
      assert.isTrue(proj51!.payload_json.includes(liveMcpMarker));

      // Pass 3 skips cleanly with zero stale output left behind.
      const pass3 = yield* maintenance.pruneColdThreadToolOutput({ idleBefore });
      assert.equal(pass3.threadCount, 0);
      assert.equal(pass3.itemCount, 0);
      assert.equal(pass3.eventCount, 0);

      // Also verify before-pass MCP App replacement: a thread whose projection is already an MCP
      // App at pass start still reconciles and prunes its earlier ordinary tool event.
      const preThreadId = ThreadId.make("thread:retention-mcp-before-pass");
      const preItem = makePlainReadToolItem(preThreadId, "turn-item:mcp-pre:1", oldAt, {
        text: oldOrdinaryBody,
      });
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(preThreadId, oldAt), archivedAt: oldAt }, oldAt),
            id: EventId.make("event:mcpp:t"),
          },
          {
            id: EventId.make("event:mcpp:old"),
            type: "turn-item.updated",
            threadId: preThreadId,
            occurredAt: oldAt,
            payload: preItem,
          },
          {
            id: EventId.make("event:mcpp:mcp"),
            type: "turn-item.updated",
            threadId: preThreadId,
            occurredAt: oldAt,
            payload: {
              ...preItem,
              toolName: "mcp__charts__render",
              output: {
                [MCP_APP_OUTPUT_KEY]: appRef,
                result: { content: [{ type: "text", text: liveMcpMarker }] },
              },
            },
          },
        ],
      });
      const prePass = yield* maintenance.pruneColdThreadToolOutput({ idleBefore });
      assert.equal(prePass.threadCount, 1);
      assert.equal(prePass.itemCount, 0);
      assert.equal(prePass.eventCount, 1);
      const [preOldEvent] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event:mcpp:old'
      `;
      const [preMcpEvent] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event:mcpp:mcp'
      `;
      assert.isFalse(preOldEvent!.payload_json.includes(oldOrdinaryBody));
      assert.isTrue(preMcpEvent!.payload_json.includes(liveMcpMarker));
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "purge redacts >1,000-level deep thread projection, created/deleted events, and failed outbox payloads, and reports zero work on re-sweep",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:deep-purge-redaction");
      let deepField: unknown = "leaf";
      for (let depth = 0; depth < 1_005; depth += 1) deepField = [deepField];

      yield* sink.write({
        events: [
          {
            ...threadCreated(
              { ...makeThread(threadId, now), title: "Secret deep conversation", deletedAt: now },
              now,
            ),
            id: EventId.make("event:dpr:created"),
          },
          {
            id: EventId.make("event:dpr:item"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: makePlainReadToolItem(threadId, "turn-item:dpr:1", now, {
              text: "secret tool output",
            }),
          },
        ],
      });

      const [threadRow] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `;
      const deepThreadJson = JSON.stringify({
        ...(JSON.parse(threadRow!.payload_json) as Record<string, unknown>),
        guestShare: { token: "secret-guest-token" },
        ["__proto__"]: "thread field",
        extra: deepField,
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = ${deepThreadJson}
        WHERE thread_id = ${threadId}
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = ${deepThreadJson}
        WHERE event_id = 'event:dpr:created'
      `;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          attempt_count, available_at, last_error, created_at, updated_at
        ) VALUES (
          'effect:dpr:failed', 'cmd:dpr', ${threadId}, 'user-input.reply',
          ${JSON.stringify({
            title: "Secret deep conversation",
            feedback: "secret user feedback",
            answers: { q1: "secret answer" },
            ["__proto__"]: "effect field",
            extra: deepField,
          })},
          'failed', 1, ${DateTime.formatIso(now)}, 'sensitive error', ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}
        )
      `;

      const first = yield* maintenance.pruneEventStore();
      assert.isAtLeast(first.purgedRowCount, 1);

      const [redactedThread] = yield* sql<{
        readonly title: string;
        readonly payload_json: string;
      }>`
        SELECT title, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(redactedThread?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
      assert.isFalse(redactedThread!.payload_json.includes("Secret deep conversation"));
      assert.isFalse(redactedThread!.payload_json.includes("secret-guest-token"));
      assert.propertyVal(JSON.parse(redactedThread!.payload_json), "__proto__", "thread field");
      assert.equal(
        (JSON.parse(redactedThread!.payload_json) as { readonly title: string }).title,
        ProjectionMaintenance.DELETED_THREAD_TITLE,
      );

      const retainedEvents = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      assert.isAtLeast(retainedEvents.length, 1);
      for (const ev of retainedEvents) {
        assert.isFalse(ev.payload_json.includes("Secret deep conversation"));
        assert.isFalse(ev.payload_json.includes("secret-guest-token"));
        assert.equal(
          (JSON.parse(ev.payload_json) as { readonly title: string }).title,
          ProjectionMaintenance.DELETED_THREAD_TITLE,
        );
      }

      const [redactedEffect] = yield* sql<{
        readonly payload_json: string;
        readonly last_error: string | null;
      }>`
        SELECT payload_json, last_error FROM orchestration_v2_effect_outbox
        WHERE effect_id = 'effect:dpr:failed'
      `;
      assert.isNull(redactedEffect?.last_error);
      assert.isFalse(redactedEffect!.payload_json.includes("Secret deep conversation"));
      assert.isFalse(redactedEffect!.payload_json.includes("secret user feedback"));
      assert.isFalse(redactedEffect!.payload_json.includes("secret answer"));
      assert.propertyVal(JSON.parse(redactedEffect!.payload_json), "__proto__", "effect field");

      // Second sweep verifies every retained deep representation is already redacted and does 0 work.
      const second = yield* maintenance.pruneEventStore();
      assert.equal(second.purgedRowCount, 0);

      // Also verify a deleted thread whose projection and thread.created are genuinely corrupt
      // receives a valid minimal tombstone, and stops showing work on re-sweep.
      const corruptThreadId = ThreadId.make("thread:corrupt-purge-tombstone");
      yield* sink.write({
        events: [
          {
            ...threadCreated(
              {
                ...makeThread(corruptThreadId, now),
                title: "Corrupt secret title",
                deletedAt: now,
              },
              now,
            ),
            id: EventId.make("event:cpt:created"),
          },
          {
            id: EventId.make("event:cpt:item"),
            type: "turn-item.updated",
            threadId: corruptThreadId,
            occurredAt: now,
            payload: makePlainReadToolItem(corruptThreadId, "turn-item:cpt:1", now, {
              text: "purgeable corrupt thread item",
            }),
          },
        ],
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = '{corrupt-deleted-projection'
        WHERE thread_id = ${corruptThreadId}
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = '{corrupt-deleted-created'
        WHERE event_id = 'event:cpt:created'
      `;
      const corruptPurge = yield* maintenance.pruneEventStore();
      assert.isAtLeast(corruptPurge.purgedRowCount, 1);
      const [minimalThread] = yield* sql<{ readonly title: string; readonly payload_json: string }>`
        SELECT title, payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${corruptThreadId}
      `;
      assert.equal(minimalThread?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
      assert.equal(
        (JSON.parse(minimalThread!.payload_json) as { readonly title: string }).title,
        ProjectionMaintenance.DELETED_THREAD_TITLE,
      );
      const [minimalCreated] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event:cpt:created'
      `;
      assert.equal(
        (JSON.parse(minimalCreated!.payload_json) as { readonly title: string }).title,
        ProjectionMaintenance.DELETED_THREAD_TITLE,
      );
      assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "purge aborts remaining destructive batches when a live fork is created mid-purge during betweenPages",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const sourceId = ThreadId.make("thread:mid-purge-source");
      const forkId = ThreadId.make("thread:mid-purge-live-fork");
      const runId = RunId.make("run:mid-purge");
      // 75 items require two 50-row purge batches, giving betweenPages a boundary mid-purge.
      const items = Array.from({ length: 75 }, (_, index) => ({
        ...makePlainReadToolItem(sourceId, `turn-item:mp:${index + 1}`, now, {
          text: `item-${index + 1}`,
        }),
        ordinal: index + 1,
      }));
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(sourceId, now), deletedAt: now }, now),
            id: EventId.make("event:mp:t"),
          },
          ...items.map((item, index) => ({
            id: EventId.make(`event:mp:i:${index + 1}`),
            type: "turn-item.updated" as const,
            threadId: sourceId,
            occurredAt: now,
            payload: item,
          })),
        ],
      });

      let forked = false;
      yield* maintenance.pruneEventStore(
        Effect.gen(function* () {
          if (forked) return;
          const remaining = yield* sql<{ readonly cnt: number }>`
            SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${sourceId}
          `;
          if ((remaining[0]?.cnt ?? 75) < 75) {
            forked = true;
            yield* sink.write({
              events: [
                {
                  ...threadCreated(
                    {
                      ...makeThread(forkId, now),
                      forkedFrom: { type: "run", threadId: sourceId, runId },
                    },
                    now,
                  ),
                  id: EventId.make("event:mp:fork"),
                },
              ],
            });
          }
        }).pipe(Effect.orDie),
      );
      assert.isTrue(forked);
      const surviving = yield* sql<{ readonly cnt: number }>`
        SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${sourceId}
      `;
      assert.equal(surviving[0]?.cnt, 25);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "compactColdThreadHistory preserves latest-only events with non-text entity IDs without throwing SchemaError",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const idleBefore = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");
      const threadId = ThreadId.make("thread:non-text-entity-id");
      const normalItem = makePlainReadToolItem(threadId, "turn-item:ntei:normal", oldDay, {
        text: "v1",
      });
      yield* sink.write({
        events: [
          {
            ...threadCreated({ ...makeThread(threadId, oldDay), archivedAt: oldDay }, oldDay),
            id: EventId.make("event:ntei:t"),
          },
          {
            id: EventId.make("event:ntei:n1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: normalItem,
          },
          {
            id: EventId.make("event:ntei:n2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: { ...normalItem, output: { text: "v2" } },
          },
        ],
      });

      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES
          ('event:ntei:num-id', 'thread', ${threadId}, 10, 'turn-item.updated',
            ${DateTime.formatIso(oldDay)}, 'server', '{"id":5,"type":"dynamic_tool"}', '{}', 2),
          ('event:ntei:num-pt', 'thread', ${threadId}, 11, 'provider-thread.pinned-instructions-set',
            ${DateTime.formatIso(oldDay)}, 'server', '{"providerThreadId":7}', '{}', 2)
      `;

      const compacted = yield* maintenance.compactColdThreadHistory({ idleBefore });
      assert.equal(compacted.threadCount, 1);
      assert.equal(compacted.deletedEventCount, 1);
      const preserved = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events
        WHERE event_id IN ('event:ntei:num-id', 'event:ntei:num-pt')
      `;
      assert.lengthOf(preserved, 2);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "10,000-level nested Read image persists through ingest, inspection, and backfill without stack overflow",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:deep-10k-image");
      const readBase64 = Buffer.alloc(4_000, 7).toString("base64");
      let nestedOutput: unknown = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: readBase64 },
      };
      for (let depth = 0; depth < 10_000; depth += 1) nestedOutput = [nestedOutput];

      const rawItem: OrchestrationV2TurnItem = {
        ...makePlainReadToolItem(threadId, "turn-item:deep10k:raw", now, nestedOutput),
        viewedImagePath: "/workspace/deep10k-raw.png",
      };
      const ingestStrippedItem = stripUnservedToolOutputImageBytes({
        ...makePlainReadToolItem(threadId, "turn-item:deep10k:ingest", now, nestedOutput),
        ordinal: 2,
        viewedImagePath: "/workspace/deep10k-ingest.png",
      });

      // Both raw and ingest-stripped 10,000-level items persist cleanly through EventSink.
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(threadId, now), now), id: EventId.make("event:d10k:t") },
          {
            id: EventId.make("event:d10k:raw"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: rawItem,
          },
          {
            id: EventId.make("event:d10k:ingest"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: ingestStrippedItem,
          },
        ],
      });

      assert.isAbove(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 10_000);
      const pass = yield* maintenance.stripStoredToolOutputImageBytes({ fullScan: true });
      assert.deepEqual(pass, { itemCount: 1, eventCount: 1, unreadableItemCount: 0 });
      assert.equal(yield* ProjectionMaintenance.measureUnstrippedToolOutputImageBytes, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pruneEventStore rewinds deep turn-item events in linear projection visits without quadratic fallback scans",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const oldDay = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:linear-deep-rewind");
      let deepField: unknown = "leaf";
      for (let depth = 0; depth < 1_005; depth += 1) deepField = [deepField];

      const count = 200;
      const cleanEvents: Array<OrchestrationV2DomainEvent> = Array.from(
        { length: count },
        (_, index) => ({
          id: EventId.make(`event:ldr:item:${index}`),
          type: "turn-item.updated" as const,
          threadId,
          occurredAt: oldDay,
          payload: {
            ...makePlainReadToolItem(threadId, `turn-item:ldr:${index}`, oldDay, {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", sizeBytes: 12_000 },
                },
              ],
              metadata: { data: "caption" },
            }),
            ordinal: index + 1,
            viewedImagePath: `/workspace/ldr-${index}.png`,
            input: deepField,
          },
        }),
      );
      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, oldDay), oldDay),
            id: EventId.make("event:ldr:t"),
          },
          ...cleanEvents,
          {
            id: EventId.make("event:ldr:head"),
            type: "turn-item.updated",
            threadId,
            occurredAt: oldDay,
            payload: {
              ...makePlainReadToolItem(threadId, "turn-item:ldr:head", oldDay, { text: "head" }),
              ordinal: count + 1,
            },
          },
        ],
      });

      const [maxSeq] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      const [maxRowId] = yield* sql<{ readonly row_id: number }>`
        SELECT MAX(rowid) AS row_id FROM orchestration_v2_projection_turn_items
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', 1, ${maxSeq!.seq}, ${DateTime.formatIso(oldDay)}),
               ('event-log-prune-mark', 1, ${maxSeq!.seq}, ${DateTime.formatIso(oldDay)}),
               (${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}, 1, ${maxRowId!.row_id + 100}, ${DateTime.formatIso(oldDay)})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
      yield* TestClock.setTime(Date.parse("2026-10-03T00:00:00.000Z"));

      let projectionPayloadVisits = 0;
      const observedSql = makeObservedSqlClient(sql, (measurement) => {
        if (measurement.query.includes("FROM orchestration_v2_projection_turn_items")) {
          projectionPayloadVisits += measurement.rowCount;
        }
      });
      const observedLayer = Layer.fresh(ProjectionMaintenance.layer).pipe(
        Layer.provide(Layer.succeed(SqlClient.SqlClient, observedSql)),
      );
      const pruned = yield* Effect.gen(function* () {
        const maint = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        return yield* maint.pruneEventStore();
      }).pipe(Effect.provide(observedLayer));

      assert.equal(pruned.deletedEventCount, count);
      // Linear O(N): each of the 200 deep events resolves its own turn_item_id and visits its
      // projection at most once (<= 200 total visits, vs 800 under quadratic fallback joins).
      assert.isAtMost(projectionPayloadVisits, count);
      const [cursor] = yield* sql<{ readonly last_sequence: number }>`
        SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${ProjectionMaintenance.TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
      `;
      assert.equal(cursor?.last_sequence, maxRowId!.row_id + 100);
    }).pipe(Effect.provide(layerTest)),
);
