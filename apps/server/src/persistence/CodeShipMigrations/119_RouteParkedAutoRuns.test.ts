import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
const otherSelection = { ...modelSelection, model: "gpt-5.5-mini" };
const lowSelection = { ...modelSelection, options: [{ id: "reasoningEffort", value: "low" }] };
const at = DateTime.makeUnsafe("2026-12-28T00:00:00.000Z");
const requiredOptions = [{ id: "reasoningEffort", value: "high" }];
const reviewOfInstanceId = ProviderInstanceId.make("author");
const routingConstraints = { minTier: "deep" as const };
/** The decision of a delegated review that asked for a level of effort and a minimum tier. */
const reviewRoute: AutoRouteDecision = {
  version: 1,
  selection: modelSelection,
  driver: ProviderDriverKind.make("codex"),
  entitlement: "codex-plan",
  decidedAt: "2026-12-27T23:00:00Z",
  workClass: "delegated",
  reason: "only_available",
  alternative: null,
  observedAt: null,
  resetsAt: null,
  inventory: "measured",
  requiredOptions,
  reviewOfInstanceId,
  routingConstraints,
};

/** An Auto chat whose queued message the server parked, after it waited as `waited` says. It then
 * changed as `afterwards` says. */
const parkedChat = (
  name: string,
  waited: Partial<OrchestrationV2Run> | ReadonlyArray<Partial<OrchestrationV2Run>>,
  createdBy: OrchestrationV2ConversationMessage["createdBy"] = "agent",
  chat: Partial<OrchestrationV2AppThread> = {},
  afterwards: ReadonlyArray<Partial<OrchestrationV2Run>> = [],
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
    ...chat,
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
  const runEvent = (step: number, payload: OrchestrationV2Run) => ({
    id: EventId.make(`event:${name}:run-${step}`),
    type: step === 0 ? ("run.created" as const) : ("run.updated" as const),
    threadId,
    runId,
    providerInstanceId,
    occurredAt: at,
    payload,
  });
  const steps = [waited].flat();
  const { autoRoute: _route, queueHeldByRepoCap: _line, ...kept } = steps.at(-1) ?? {};
  const parked = { ...kept, queueHeld: true, queueNeedsAutoRoute: true as const };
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
    ...[...steps, parked, ...afterwards.map((change) => ({ ...parked, ...change }))].map(
      (change, step) => runEvent(step, { ...queued, ...change }),
    ),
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
          // Stopped while it waited for a slot, then set to Auto.
          ...parkedChat("stopped-then-edited", [
            { queueHeld: true, queueHeldByRepoCap: true },
            { queueHeld: true },
          ]),
          // A failure held it and that change was compacted since; then it was set to Auto.
          ...parkedChat("edited", {}),
        ],
      });
      yield* sql`UPDATE orchestration_events SET command_id = 'command:edit'
        WHERE event_id = 'event:edited:run-1'`;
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
        "stopped-then-edited",
        "edited",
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

it.effect("117 releases readable messages beside damaged ones, which stay held", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 116 });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* (yield* EventSink.EventSinkV2).write({
        events: ["event", "message", "readable", "run", "thread"].flatMap((name) =>
          parkedChat(name, name === "event" ? [{}, {}] : {}),
        ),
      });
      const damaged = "{";
      yield* sql`UPDATE orchestration_events SET payload_json = ${damaged}
        WHERE event_id = 'event:event:run-1'`;
      // An index over message payloads refuses a damaged one, so a message can only be missing.
      yield* sql`DELETE FROM orchestration_v2_projection_messages
        WHERE message_id = 'message:message'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = ${damaged}
        WHERE run_id = 'run:run'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${damaged}
        WHERE thread_id = 'thread:thread'`;

      yield* runMigrations({ toCodeShipMigrationInclusive: 117 });

      assert.deepEqual(
        yield* sql`SELECT run_id AS run,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.queueHeld') ELSE payload_json END AS held
          FROM orchestration_v2_projection_runs ORDER BY run_id`,
        [
          { run: "run:event", held: 1 },
          { run: "run:message", held: 1 },
          { run: "run:readable", held: 0 },
          { run: "run:run", held: damaged },
          { run: "run:thread", held: 1 },
        ],
      );
    }).pipe(Effect.provide(storesLayer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("116 and 117 together leave each parked child what it asked for, also on rebuild", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 115 });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const root = ThreadId.make("thread:root");
      const inLine = { queueHeld: true, queueHeldByRepoCap: true } as const;
      const ownConstraints = { minTier: "frontier" } as const;
      const child = (
        name: string,
        waited: ReadonlyArray<Partial<OrchestrationV2Run>>,
        createdBy: OrchestrationV2ConversationMessage["createdBy"] = "agent",
        afterwards: ReadonlyArray<Partial<OrchestrationV2Run>> = [],
      ) =>
        parkedChat(
          name,
          waited,
          createdBy,
          {
            autoRouteOwnerRunId: RunId.make("run:root"),
            lineage: { parentThreadId: root, relationshipToParent: "subagent", rootThreadId: root },
          },
          afterwards,
        );
      // The server moved each to another account, which dropped its decision.
      const switched = [{ ...inLine, autoRoute: reviewRoute }, inLine];
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          ...parkedChat("root", {}),
          ...child("named", [inLine]),
          ...child("named-typed", [inLine], "user"),
          ...child("auto", [{ ...inLine, autoRoute: reviewRoute }]),
          ...child("auto-switched", switched),
          ...child("auto-switched-typed", switched, "user"),
          ...child("auto-behind-a-turn", [{ autoRoute: reviewRoute }, {}]),
          ...child("own-constraints", [
            { ...inLine, autoRoute: reviewRoute },
            { ...inLine, queueRoutingConstraints: ownConstraints },
          ]),
          // Someone gave it another model by name after its Auto decision.
          ...child("auto-then-named", [
            { ...inLine, autoRoute: reviewRoute },
            { ...inLine, modelSelection: otherSelection },
          ]),
          // A setting changed by a command, such as its place in the queue, is no other pick.
          ...child("auto-then-moved", switched),
          ...child("named-stopped", [inLine]),
          // Its account ran out while it waited, so the server parked it on another one.
          ...child("named-switched", [
            inLine,
            {
              ...inLine,
              modelSelection: { ...lowSelection, instanceId: reviewOfInstanceId },
              providerInstanceId: reviewOfInstanceId,
              crossProviderFailoverFrom: providerInstanceId,
            },
          ]),
          ...child("named-moved", [inLine], "agent", [{ queuePosition: 2 }]),
          // Someone chose Auto for it after the server had parked it.
          ...child("named-then-auto", [inLine], "agent", [{}]),
          ...child("auto-stopped", [{ ...inLine, autoRoute: reviewRoute }]),
          // Someone chose Auto again, with a lower effort than its decision had been asked for.
          ...child("auto-parked-then-lower", [{ ...inLine, autoRoute: reviewRoute }], "agent", [
            { modelSelection: lowSelection, queueRoutingConstraints: routingConstraints },
          ]),
        ],
      });
      const byCommand = (type: string, eventIds: ReadonlyArray<string>) =>
        Effect.forEach(
          eventIds,
          (eventId) =>
            sql`UPDATE orchestration_events SET command_id = ${`command:${eventId}`}
            WHERE event_id = ${eventId}`.pipe(
              Effect.andThen(sql`INSERT INTO orchestration_command_receipts
              (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
              VALUES (${`command:${eventId}`}, ${type}, 'thread', ${eventId.split(":")[1]!},
                '2026-12-28T00:00:00.000Z', 1, 'accepted')`),
            ),
          { discard: true },
        );
      yield* byCommand("queued-run.edit", [
        "event:auto-then-named:run-1",
        "event:named-then-auto:run-2",
        "event:auto-parked-then-lower:run-2",
      ]);
      yield* byCommand("queued-run.reorder", [
        "event:auto-then-moved:run-1",
        "event:named-moved:run-2",
      ]);
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('command:stop-named', 'thread.stop', 'thread', 'thread:named-stopped',
            '2026-12-28T00:00:01.000Z', 1, 'accepted'),
          ('command:stop-auto', 'thread.stop', 'thread', 'thread:auto-stopped',
            '2026-12-28T00:00:01.000Z', 1, 'accepted')`;

      yield* runMigrations({ toCodeShipMigrationInclusive: 117 });

      const readRuns = Effect.forEach(
        [
          "named",
          "named-typed",
          "auto",
          "auto-switched",
          "auto-switched-typed",
          "auto-behind-a-turn",
          "own-constraints",
          "auto-then-named",
          "auto-then-moved",
          "named-stopped",
          "named-switched",
          "named-moved",
          "named-then-auto",
          "auto-stopped",
          "auto-parked-then-lower",
        ],
        (name) =>
          store.getThreadRecords(ThreadId.make(`thread:${name}`), ["runs"]).pipe(
            Effect.map(({ runs: [run] }) => ({
              name,
              held: run?.queueHeld,
              inLine: run?.queueHeldByRepoCap,
              needsRoute: run?.queueNeedsAutoRoute,
              constraints: run?.queueRoutingConstraints,
              request: run?.queueRouteRequest,
            })),
          ),
      );
      const asked = {
        needsRoute: true,
        constraints: routingConstraints,
        request: { requiredOptions, reviewOfInstanceId },
      } as const;
      const named = { needsRoute: undefined, constraints: undefined, request: undefined };
      const runs = [
        { name: "named", held: true, inLine: true, ...named },
        { name: "named-typed", held: true, inLine: undefined, ...named },
        { name: "auto", held: true, inLine: true, ...asked },
        { name: "auto-switched", held: true, inLine: true, ...asked },
        { name: "auto-switched-typed", held: true, inLine: undefined, ...asked },
        { name: "auto-behind-a-turn", held: false, inLine: undefined, ...asked },
        {
          name: "own-constraints",
          held: true,
          inLine: true,
          ...asked,
          constraints: ownConstraints,
        },
        { name: "auto-then-named", held: true, inLine: true, ...named },
        { name: "auto-then-moved", held: true, inLine: true, ...asked },
        // A hold that is not the server's alone stays. It says nothing about the model asked for.
        { name: "named-stopped", held: true, inLine: undefined, ...named },
        { name: "named-switched", held: true, inLine: true, ...named },
        { name: "named-moved", held: true, inLine: undefined, ...named },
        {
          name: "named-then-auto",
          held: true,
          inLine: undefined,
          ...named,
          needsRoute: true as const,
        },
        { name: "auto-stopped", held: true, inLine: undefined, ...asked },
        {
          name: "auto-parked-then-lower",
          held: true,
          inLine: undefined,
          ...asked,
          // The newer choice replaces the options asked for, not whose work is reviewed.
          request: { requiredOptions: lowSelection.options, reviewOfInstanceId },
        },
      ];
      assert.deepEqual(yield* readRuns, runs);
      const readSwitched = sql`SELECT provider, provider_instance_id AS instance,
          json_extract(payload_json, '$.providerInstanceId') AS account,
          json_extract(payload_json, '$.modelSelection') AS selection,
          json_extract(payload_json, '$.crossProviderFailoverFrom') AS "switchedFrom"
        FROM orchestration_v2_projection_runs WHERE run_id = 'run:named-switched'`;
      const back = {
        provider: providerInstanceId,
        instance: providerInstanceId,
        account: providerInstanceId,
        selection: JSON.stringify(modelSelection),
        switchedFrom: null,
      };
      assert.deepEqual(yield* readSwitched, [back]);

      const replay = yield* ProjectionReplay.ProjectionReplay;
      assert.isTrue((yield* replay.rebuild).valid);
      assert.deepEqual(yield* readRuns, runs);
      assert.deepEqual(yield* readSwitched, [back]);
    }).pipe(Effect.provide(storesLayer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
