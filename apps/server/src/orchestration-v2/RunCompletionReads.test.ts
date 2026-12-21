import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect.each(["sqlite"] as const)(
  "checks queue eligibility and delivery ownership without unrelated history in %s",
  (storage) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:completion-reads");
      const runId = RunId.make("run:completion-reads");
      const messageId = MessageId.make("message:completion-reads");
      const instanceId = ProviderInstanceId.make("codex");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project:completion-reads"),
        title: "Completion controls",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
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
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "queued",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const putThread = (value: OrchestrationV2AppThread) =>
        store.apply({
          id: EventId.make(`event:thread:${value.id}`),
          type: "thread.created",
          threadId: value.id,
          occurredAt: now,
          payload: value,
        });
      const putRun = (value: OrchestrationV2Run) =>
        store.apply({
          id: EventId.make(`event:run:${value.id}:${value.status}`),
          type: "run.updated",
          threadId,
          runId: value.id,
          occurredAt: now,
          payload: value,
        });
      yield* putThread(thread);
      yield* putRun(run);
      const message = {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user" as const,
        text: "Continue",
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        createdAt: now,
        updatedAt: now,
        delegatedCompletion: { parentRunId: RunId.make("parent-run"), generation: 1, taskIds: [] },
      };
      yield* store.apply({
        id: EventId.make("event:input"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: message,
      });
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('obsolete-history', ${threadId}, NULL, NULL, 'assistant', 0, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
        assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
      }
      assert.deepEqual(yield* store.getRunMessage(threadId, runId), message);
      // Steered user messages join the opening one; replies and other runs' messages stay out.
      const steered = {
        ...message,
        id: MessageId.make("message:steered"),
        createdAt: DateTime.add(now, { seconds: 1 }),
      };
      for (const extra of [
        steered,
        { ...message, id: MessageId.make("message:reply"), role: "assistant" as const },
        { ...message, id: MessageId.make("message:elsewhere"), runId: RunId.make("run:other") },
      ]) {
        yield* store.apply({
          id: EventId.make(`event:${extra.id}`),
          type: "message.updated",
          threadId,
          runId: extra.runId,
          occurredAt: now,
          payload: extra,
        });
      }
      assert.deepEqual(yield* store.getRunUserMessages(threadId, runId), [message, steered]);
      // Only an agent's answer to a question this run asked counts.
      const putQuestion = (name: string, nodeRunId: RunId, answeredByAgent?: true) =>
        Effect.gen(function* () {
          const nodeId = NodeId.make(`node:${name}`);
          yield* store.apply({
            id: EventId.make(`event:node:${name}`),
            type: "node.updated",
            threadId,
            runId: nodeRunId,
            nodeId,
            occurredAt: now,
            payload: {
              id: nodeId,
              threadId,
              runId: nodeRunId,
              parentNodeId: null,
              rootNodeId: nodeId,
              kind: "user_input_request",
              status: "completed",
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: RuntimeRequestId.make(name),
              checkpointScopeId: null,
              startedAt: null,
              completedAt: null,
            },
          });
          yield* store.apply({
            id: EventId.make(`event:request:${name}`),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make(name),
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "resolved",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: now,
              answers: { pick: "A" },
              ...(answeredByAgent ? { answeredByAgent } : {}),
            },
          });
        });
      yield* putQuestion("answered-by-person", runId);
      yield* putQuestion("answered-by-agent-elsewhere", RunId.make("run:other"), true);
      assert.isFalse(yield* store.runHasAgentAnswer(threadId, runId));
      yield* putQuestion("answered-by-agent", runId, true);
      assert.isTrue(yield* store.runHasAgentAnswer(threadId, runId));
      assert.isTrue(yield* store.canStartQueuedRun(threadId));
      yield* putRun({ ...run, queueHeld: true });
      assert.isFalse(yield* store.canStartQueuedRun(threadId));
      yield* putRun(run);
      const blocker = { ...run, id: RunId.make("blocker"), ordinal: 2 };
      for (const status of ["preparing", "starting", "running", "waiting"] as const) {
        yield* putRun({ ...blocker, status });
        assert.isFalse(yield* store.canStartQueuedRun(threadId));
      }
      yield* putRun({ ...blocker, status: "completed" });
      assert.isTrue(yield* store.canStartQueuedRun(threadId));
      for (const barrier of ["archivedAt", "deletedAt"] as const) {
        yield* putThread({ ...thread, [barrier]: now });
        assert.isFalse(yield* store.canStartQueuedRun(threadId));
      }
      yield* putThread(thread);
      yield* putRun({ ...run, status: "completed" });
      assert.isFalse(yield* store.canStartQueuedRun(threadId));
      const otherId = ThreadId.make("thread:other");
      yield* putThread({ ...thread, id: otherId });
      assert.isUndefined(yield* store.getRunMessage(otherId, runId));
      assert.isUndefined(yield* store.getRunMessage(threadId, RunId.make("missing-run")));
      assert.deepEqual(yield* store.getRunUserMessages(threadId, RunId.make("missing-run")), []);
      const missing = ThreadId.make("missing-thread");
      assert.instanceOf(
        yield* store.canStartQueuedRun(missing).pipe(Effect.flip),
        ProjectionStore.ProjectionStoreThreadNotFoundError,
      );
      assert.instanceOf(
        yield* store.getRunMessage(missing, runId).pipe(Effect.flip),
        ProjectionStore.ProjectionStoreThreadNotFoundError,
      );
    }).pipe(Effect.provide(layerDatabase)),
);
