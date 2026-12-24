import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { listLinkedIssueThreads } from "../../issue/linkedThreads.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectionReplay from "../../orchestration-v2/testkit/ProjectionReplay.ts";
import { runMigrations } from "../Migrations.ts";
import dropInheritedIssues from "./104_SubagentsDropInheritedIssues.ts";

// Built after the earlier migrations: the stores read projection tables when they start.
const storesLayer = ProjectionReplay.layer.pipe(
  Layer.provideMerge(
    EventSink.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        ),
      ),
    ),
  ),
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
} satisfies ModelSelection;
const projectId = ProjectId.make("project:inherited-issues");
const createdAt = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
const root = ThreadId.make("thread:root");
const fork = ThreadId.make("thread:fork");
const mixed = ThreadId.make("thread:subagent-mixed");
const onlyInherited = ThreadId.make("thread:subagent-only-inherited");
const onlyOwn = ThreadId.make("thread:subagent-only-own");

const link = (key: string, linkedAt: string): ThreadIssueLink => ({
  tracker: IssueTrackerKind.make("azure-devops"),
  host: "dev.azure.com",
  scope: "org/project",
  key,
  projectId,
  url: `https://dev.azure.com/org/project/_workitems/edit/${key}`,
  source: "agent",
  linkedAt,
  displayKey: `AB#${key}`,
  title: `Issue ${key}`,
});
const inherited = link("1", "2026-12-19T23:59:59.999Z");
// 23:00Z the day before, although its text sorts after the thread's creation time.
const inheritedWithOffset = link("2", "2026-12-20T02:00:00+03:00");
const linkedAtCreation = link("3", "2026-12-20T00:00:00.000Z");
const linkedLater = link("4", "2026-12-20T00:00:00.001Z");
const unreadableTime = link("5", "unknown");

const thread = (
  id: ThreadId,
  relationshipToParent: OrchestrationV2AppThread["lineage"]["relationshipToParent"],
  issues: ReadonlyArray<ThreadIssueLink>,
): OrchestrationV2AppThread => ({
  createdBy: "agent",
  creationSource: "mcp",
  id,
  projectId,
  title: id,
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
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
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  issues,
});

// The later whole-thread event replaces the thread on rebuild, so it must lose the copies too.
const history = (payload: OrchestrationV2AppThread): ReadonlyArray<OrchestrationV2DomainEvent> => [
  {
    id: EventId.make(`event:${payload.id}:created`),
    type: "thread.created",
    threadId: payload.id,
    occurredAt: createdAt,
    payload,
  },
  {
    id: EventId.make(`event:${payload.id}:renamed`),
    type: "thread.metadata-updated",
    threadId: payload.id,
    occurredAt: createdAt,
    payload: { ...payload, title: `${payload.title} renamed` },
  },
];

it.effect("104 drops only the issue links subagents copied, and keeps that on rebuild", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 103 });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventSink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const own = [linkedAtCreation, linkedLater, unreadableTime];
      yield* eventSink.write({
        events: [
          thread(root, null, [inherited, linkedLater]),
          thread(fork, "fork", [inherited, linkedLater]),
          thread(mixed, "subagent", [
            inherited,
            linkedAtCreation,
            inheritedWithOffset,
            linkedLater,
            unreadableTime,
          ]),
          thread(onlyInherited, "subagent", [inherited, inheritedWithOffset]),
          thread(onlyOwn, "subagent", own),
        ].flatMap(history),
      });
      const readIssues = Effect.forEach([root, fork, mixed, onlyInherited, onlyOwn], (id) =>
        store.getThread(id).pipe(Effect.map((row) => row.issues)),
      );
      const readLinkedIds = listLinkedIssueThreads(inherited).pipe(
        Effect.map(({ threads }) => threads.map(({ id }) => id)),
      );
      const readRows = Effect.all({
        threads: sql`SELECT * FROM orchestration_v2_projection_threads ORDER BY thread_id`,
        events: sql`SELECT * FROM orchestration_events ORDER BY sequence`,
      });
      assert.deepEqual(yield* readLinkedIds, [fork, root, mixed, onlyInherited]);

      yield* runMigrations({ toCodeShipMigrationInclusive: 104 });

      const expected = [[inherited, linkedLater], [inherited, linkedLater], own, undefined, own];
      assert.deepEqual(yield* readIssues, expected);
      assert.deepEqual(yield* readLinkedIds, [fork, root]);

      const migrated = yield* readRows;
      yield* dropInheritedIssues;
      assert.deepEqual(yield* readRows, migrated);

      const replay = yield* ProjectionReplay.ProjectionReplay;
      assert.isTrue((yield* replay.rebuild).valid);
      assert.deepEqual(yield* readIssues, expected);
    }).pipe(Effect.provide(storesLayer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
