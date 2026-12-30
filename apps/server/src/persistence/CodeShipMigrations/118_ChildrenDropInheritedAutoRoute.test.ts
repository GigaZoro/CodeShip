import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  AutoRouteDecision,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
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
  step: string = type,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${payload.id}:${step}`),
  type,
  threadId: payload.threadId,
  runId: payload.id,
  providerInstanceId,
  occurredAt: at,
  payload,
});

/** A child whose only run was parked when its slot came, after it changed as `meanwhile` says. */
const parkedChild = (
  name: string,
  created: Partial<OrchestrationV2Run> = {},
  meanwhile: ReadonlyArray<Partial<OrchestrationV2Run>> = [],
  createdBy: OrchestrationV2ConversationMessage["createdBy"] = "agent",
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const id = ThreadId.make(`thread:${name}`);
  const { queueHeldByRepoCap: _line, ...parked } = queuedRun(id);
  return [
    ...threadEvents(thread(id, "subagent", rootRun)),
    {
      id: EventId.make(`event:${id}:message`),
      type: "message.updated",
      threadId: id,
      runId: parked.id,
      occurredAt: at,
      payload: {
        id: parked.userMessageId,
        threadId: id,
        runId: parked.id,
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
    runEvent("run.created", { ...queuedRun(id), ...created }),
    ...meanwhile.map((change, index) =>
      runEvent("run.updated", { ...parked, ...change }, `change-${index}`),
    ),
    runEvent("run.updated", { ...parked, queueNeedsAutoRoute: true }),
  ];
};

it.effect("118 drops a source's route owner from its children, and keeps that on rebuild", () =>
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
          ...parkedChild("named-typed", {}, [], "user"),
          ...parkedChild("asked-for-auto", { autoRoute }),
          ...parkedChild("stopped"),
          ...parkedChild("compacted"),
          // Stopped while it waited for a slot, then set to Auto on the same model.
          ...parkedChild("stopped-then-edited", {}, [{ queueHeld: true }]),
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
        ["named", "named-typed", "asked-for-auto", "stopped", "compacted", "stopped-then-edited"],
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
      const holds = [
        [true, true, undefined],
        // A person who typed the message was told to resume it. It then starts on the named model.
        [true, undefined, undefined],
        parked,
        // A Stop keeps the hold. Its Resume then starts it on the named model too.
        [true, undefined, undefined],
        parked,
        parked,
      ];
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

// regression: AB#14886 a pick for the child's chat hid that its message was parked by mistake
it.effect(
  "118 frees a named child whatever was picked for its chat since, and 119 keeps that",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toCodeShipMigrationInclusive: 117 });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const otherModel = { instanceId: providerInstanceId, model: "gpt-5.5-mini" };
        const auto = { quotaAwareAuto: true } as const;
        /** The child's chat after a pick, which dropped an owner it was not picked with. */
        const chatEvent = (
          name: string,
          step: string,
          modelSelection: ModelSelection,
          autoRouteOwnerRunId?: RunId,
        ): OrchestrationV2DomainEvent => {
          const { autoRouteOwnerRunId: _owner, ...chat } = thread(
            ThreadId.make(`thread:${name}`),
            "subagent",
            rootRun,
          );
          return {
            id: EventId.make(`event:${name}:${step}`),
            type: "thread.model-selection-updated",
            threadId: chat.id,
            occurredAt: at,
            payload: {
              ...chat,
              modelSelection,
              ...(autoRouteOwnerRunId === undefined ? {} : { autoRouteOwnerRunId }),
            },
          };
        };
        /** A chat on this pick when its message was parked. */
        const pickedBefore = (name: string, ...pick: [ModelSelection, RunId?]) => {
          const events = parkedChild(name);
          return [...events.slice(0, -1), chatEvent(name, "before", ...pick), ...events.slice(-1)];
        };
        const line = [true, true, undefined];
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
          readonly chat: ModelSelection;
          readonly hold: ReadonlyArray<boolean | undefined>;
        }> = [
          { name: "unchanged", events: parkedChild("unchanged"), chat: named, hold: line },
          ...[otherModel, { ...otherModel, ...auto }, { ...named, ...auto }].map((chat, index) => {
            const name = `picked-${index}`;
            return {
              name,
              events: [...parkedChild(name), chatEvent(name, "after", chat)],
              chat,
              hold: line,
            };
          }),
          {
            name: "stopped-since",
            events: [
              ...parkedChild("stopped-since", {}, [], "user"),
              chatEvent("stopped-since", "after", otherModel),
            ],
            chat: otherModel,
            hold: [true, undefined, undefined],
          },
          // The chat itself was on Auto when the message was parked, so Auto routes it.
          {
            name: "own-route",
            events: pickedBefore("own-route", named, RunId.make("run:thread:own-route")),
            chat: named,
            hold: [true, true, true],
          },
          {
            name: "own-pick",
            events: pickedBefore("own-pick", { ...named, ...auto }, rootRun),
            chat: { ...named, ...auto },
            hold: [true, true, true],
          },
          // What the chat was on cannot be read any more, and a later pick does not tell it.
          ...[otherModel, { ...otherModel, ...auto }].map((chat, index) => {
            const name = `unproven-${index}`;
            return {
              name,
              events: [...pickedBefore(name, named, rootRun), chatEvent(name, "after", chat)],
              chat,
              hold: [true, undefined, true],
            };
          }),
        ];
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            ...threadEvents(thread(root, null, rootRun)),
            runEvent("run.created", { ...queuedRun(root), status: "completed", queueHeld: false }),
            ...cases.flatMap(({ events }) => events),
          ],
        });
        yield* sql`UPDATE orchestration_events SET payload_json = '{'
        WHERE event_id GLOB 'event:unproven-*:before'`;

        yield* runMigrations({ toCodeShipMigrationInclusive: 119 });

        const read = Effect.forEach(cases, ({ name }) =>
          Effect.map(
            store.getThreadRecords(ThreadId.make(`thread:${name}`), ["runs"]),
            ({ thread: chat, runs: [run] }) => ({
              name,
              chat: chat.modelSelection,
              asked: run?.modelSelection,
              hold: [run?.queueHeld, run?.queueHeldByRepoCap, run?.queueNeedsAutoRoute],
            }),
          ),
        );
        const expected = cases.map(({ name, chat, hold }) => ({
          name,
          chat,
          asked: named,
          hold: [...hold],
        }));
        assert.deepEqual(yield* read, expected);

        yield* sql`DELETE FROM orchestration_events
        WHERE event_id GLOB 'event:unproven-*:before'`;
        const replay = yield* ProjectionReplay.ProjectionReplay;
        assert.isTrue((yield* replay.rebuild).valid);
        assert.deepEqual(yield* read, expected);
      }).pipe(Effect.provide(storesLayer));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("118 keeps the route owners a child had of its own in its history", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 117 });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const id = ThreadId.make("thread:mixed-owners");
      const own = queuedRun(id);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          ...threadEvents(thread(root, null, rootRun)),
          runEvent("run.created", { ...queuedRun(root), status: "completed", queueHeld: false }),
          runEvent("run.created", { ...own, autoRoute }),
          ...[rootRun, own.id, rootRun].map((owner, index): OrchestrationV2DomainEvent => ({
            id: EventId.make(`event:mixed-owners:${index}`),
            type: index === 0 ? "thread.created" : "thread.metadata-updated",
            threadId: id,
            occurredAt: at,
            payload: thread(id, "subagent", owner),
          })),
        ],
      });

      yield* runMigrations({ toCodeShipMigrationInclusive: 118 });

      assert.deepEqual(
        yield* sql`SELECT json_extract(payload_json, '$.autoRouteOwnerRunId') AS owner
          FROM orchestration_events
          WHERE stream_id = ${id} AND event_type LIKE 'thread.%' ORDER BY sequence`,
        [{ owner: null }, { owner: own.id }, { owner: null }],
      );
      const replay = yield* ProjectionReplay.ProjectionReplay;
      assert.isTrue((yield* replay.rebuild).valid);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      assert.isUndefined((yield* store.getThread(id)).autoRouteOwnerRunId);
    }).pipe(Effect.provide(storesLayer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("118 migrates readable children beside damaged ones, which keep their holds", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 117 });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          ...threadEvents(thread(root, null, rootRun)),
          runEvent("run.created", { ...queuedRun(root), status: "completed", queueHeld: false }),
          ...["readable", "damaged-event", "damaged-run", "damaged-thread"].flatMap((name) =>
            parkedChild(name, {}, name === "damaged-event" ? [{ queueHeldByRepoCap: true }] : []),
          ),
        ],
      });
      const damaged = "{";
      yield* sql`UPDATE orchestration_events SET payload_json = ${damaged}
        WHERE event_id = 'event:run:thread:damaged-event:change-0'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = ${damaged}
        WHERE thread_id = 'thread:damaged-run'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${damaged}
        WHERE thread_id = 'thread:damaged-thread'`;

      yield* runMigrations({ toCodeShipMigrationInclusive: 118 });

      assert.deepEqual(
        yield* sql`SELECT thread_id AS thread,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.queueNeedsAutoRoute') ELSE payload_json END AS parked
          FROM orchestration_v2_projection_runs WHERE status = 'queued' ORDER BY thread_id`,
        [
          { thread: "thread:damaged-event", parked: 1 },
          { thread: "thread:damaged-run", parked: damaged },
          { thread: "thread:damaged-thread", parked: 1 },
          { thread: "thread:readable", parked: null },
        ],
      );
      assert.deepEqual(
        yield* sql`SELECT thread_id AS thread,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.autoRouteOwnerRunId') ELSE payload_json END AS owner
          FROM orchestration_v2_projection_threads
          WHERE thread_id != ${root} ORDER BY thread_id`,
        [
          { thread: "thread:damaged-event", owner: null },
          { thread: "thread:damaged-run", owner: null },
          { thread: "thread:damaged-thread", owner: damaged },
          { thread: "thread:readable", owner: null },
        ],
      );
    }).pipe(Effect.provide(storesLayer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
