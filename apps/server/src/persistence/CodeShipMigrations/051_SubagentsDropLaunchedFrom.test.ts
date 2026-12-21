import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectionReplay from "../../orchestration-v2/testkit/ProjectionReplay.ts";
import { runMigrations } from "../Migrations.ts";

// Built after migrating to fork migration 50: the stores read projection tables when they start.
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
const createdAt = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
const launcher = ThreadId.make("thread:launcher");
const launched = ThreadId.make("thread:launched");
const subagent = ThreadId.make("thread:launched-subagent");

const thread = (
  id: ThreadId,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  createdBy: "agent",
  creationSource: "mcp",
  id,
  projectId: ProjectId.make("project:launched-from"),
  title: id,
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  activeProviderThreadId: null,
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  launchedFrom: { threadId: launcher },
  ...overrides,
});

const created = (payload: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${payload.id}:created`),
  type: "thread.created",
  threadId: payload.id,
  occurredAt: createdAt,
  payload,
});

// A later whole-thread event replaces the thread on rebuild, so it must lose the link too.
const renamed = (payload: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${payload.id}:renamed`),
  type: "thread.metadata-updated",
  threadId: payload.id,
  occurredAt: createdAt,
  payload: { ...payload, title: `${payload.title} renamed` },
});

const subagentThread = thread(subagent, {
  lineage: { parentThreadId: launched, relationshipToParent: "subagent", rootThreadId: launched },
});

it.effect("drops launchedFrom from subagent children only, and keeps that on rebuild", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 50 });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* eventSink.write({
        events: [created(thread(launched)), created(subagentThread), renamed(subagentThread)],
      });

      yield* runMigrations({ toCodeShipMigrationInclusive: 51 });
      const read = Effect.all({
        launched: store.getThreadShell(launched).pipe(Effect.map((s) => s?.launchedFrom)),
        subagent: store.getThreadShell(subagent).pipe(Effect.map((s) => s?.launchedFrom)),
      });
      const expected = { launched: { threadId: launcher }, subagent: undefined };
      assert.deepEqual(yield* read, expected);

      const replay = yield* ProjectionReplay.ProjectionReplay;
      assert.isTrue((yield* replay.rebuild).valid);
      assert.deepEqual(yield* read, expected);
    }).pipe(Effect.provide(storesLayer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
