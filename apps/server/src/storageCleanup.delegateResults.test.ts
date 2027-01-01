// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { compactLegacyIdsInJson } from "@t3tools/provider-core/server/compactId";
import { countSpans } from "./observability/spanCounts.testkit.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import { queueWorktreeRelease } from "./workspace/worktreeRelease.ts";
import { decodeReleaseRequest } from "./workspace/WorktreeOwnershipStore.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import { resultFingerprint } from "./orchestration-v2/taskResultReadEvidence.ts";
import { recordDelegateReceipt } from "./peer/DelegateResultReceipt.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  DAY_MS,
  NOW_MS,
  at,
  cleanupFixture,
  runCleanupTest,
  seedDelegateResult,
  shell,
  sqliteWithOwnershipLayer,
} from "./storageCleanup.testkit.ts";

// Above what all sweeps of one test repeat for their own steps, so only a span per row reaches it.
const PER_ROW_PROBE = 400;

it.effect(
  "replays an owner-qualified delegated checkout release after its parent receives the result",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const runId = RunId.make("delegate-run");
        const parentId = ThreadId.make("parent");
        const thread = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledAt: at(-DAY_MS),
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([thread]);
        const recordParentRead = yield* seedDelegateResult(sql, {
          childId: thread.id,
          childRunId: runId,
          parentId,
          observerRunId: RunId.make("reader"),
        });
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: thread.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Parent has not received this delegate's result",
        );
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        yield* recordParentRead;
        yield* fixture.activate(Stream.empty);
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report?.counts.removed === 1),
          Stream.take(1),
          Stream.runDrain,
        );
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect("requires the approved child's result and a completed parent run that received it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const taskId = NodeId.make("node:delegated-task:command:fixture");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        rootThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: taskId },
    });
    const run = RunId.make("child-run");
    const consumed = () => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    const now = DateTime.formatIso(at(0));
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${run}, 'child', 1, 'test', 'completed', ${now}, ${now}, '{}'),
        ('spawner', 'parent', 1, 'test', 'completed', ${now}, ${now}, '{}'),
        ('reader', 'parent', 2, 'test', 'completed', ${now}, ${now}, '{"userMessageId":"wake"}'),
        ('stranger', 'elsewhere', 1, 'test', 'completed', ${now}, ${now}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
       status, completed_at, updated_at, payload_json, completion_delivery_state)
      VALUES (${taskId},'parent','spawner','root','test','child','app_owned','completed',${now},${now},
        '{"result":"Done","completionDelivery":{"state":"acknowledged","observedByRunId":"reader"}}','acknowledged')`;
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
      VALUES ('transfer','child','parent','spawner','subagent_result','consumed',${now},'{"sourcePoint":{"runId":"previous"}}')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers
      SET payload_json = json_set(payload_json, '$.sourcePoint.runId', ${run})`;
    // A later write can carry an observer that acknowledged the task before it published its result.
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation', json(${JSON.stringify({ runId: "reader", at: now, verified: true })}))`;
    expect(yield* consumed()).toBe(false);
    const historical = {
      id: taskId,
      status: "completed",
      result: "Done",
      updatedAt: now,
      completionDelivery: { state: "acknowledged", observedByRunId: "reader" },
    };
    yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,
      command_id,actor_kind,payload_json,metadata_json,application_event_version)
      VALUES ('observation','thread','parent',1,'subagent.updated',${now},'read-result','server',${JSON.stringify(historical)},'{}',2)`;
    yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,command_type,
      accepted_at,result_sequence,status) VALUES ('read-result','thread','parent',
        'delegated_task.completion-delivery.acknowledge',${now},1,'accepted')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_command_receipts SET command_type='delegated_task.completion-delivery.observe-disposed' WHERE command_id='read-result'`;
    yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.completionDelivery.state','disposed','$.result','Old result') WHERE event_id='observation'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.result','Done') WHERE event_id='observation'`;
    expect(yield* consumed()).toBe(true);
    yield* sql`DELETE FROM orchestration_events WHERE event_id='observation'`;

    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(payload_json, '$.terminalResultObservation')`;
    const later = DateTime.formatIso(at(DAY_MS));
    yield* sql`UPDATE orchestration_v2_projection_subagents SET updated_at = ${later}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.observedAt', ${now})`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.resultFingerprint', ${resultFingerprint("Done")})`;
    expect(yield* consumed()).toBe(true);
    for (const status of ["failed", "cancelled", "interrupted"]) {
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status} WHERE run_id = ${run}`;
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status = ${status}`;
      expect(yield* consumed(), status).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_context_transfers SET status = 'pending'`;
      expect(yield* consumed(), `${status}, not handed over`).toBe(false);
      yield* sql`UPDATE orchestration_v2_projection_context_transfers SET status = 'consumed'`;
    }
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = ${run}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${run}`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed'`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at = ${later}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at = ${now}, updated_at = ${now}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"delegatedTaskId":"other-task"}' WHERE run_id = ${run}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.delegatedTaskId', ${taskId}) WHERE run_id = ${run}`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.observedByRunId', 'stranger')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state = 'delivered'`;
    const member = {
      id: taskId,
      childThreadId: child.id,
      status: "completed",
      title: null,
      result: "Done",
    };
    const fullText = Orchestrator.delegatedCompletionWakeDetail([taskId], [member]);
    const wake = {
      createdBy: "agent",
      creationSource: "server",
      text: fullText,
      delegatedCompletion: { parentRunId: "spawner", taskIds: [taskId] },
    };
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('wake','parent','reader','user',0,${now},${now},${JSON.stringify(wake)})`;
    const setWake = (message: typeof wake) =>
      sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${JSON.stringify(message)} WHERE message_id = 'wake'`;
    const review = {
      part: 1,
      round: 1,
      subject: { head: "a".repeat(40) },
      unrecorded: { reason: "woken", cause: "unknown" },
    } as const;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.review', json(${JSON.stringify(review)})) WHERE subagent_id = ${taskId}`;
    expect(yield* consumed()).toBe(false);
    yield* setWake({
      ...wake,
      text: Orchestrator.delegatedCompletionWakeDetail([taskId], [{ ...member, review }]),
    });
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_remove(payload_json, '$.review.unrecorded') WHERE subagent_id = ${taskId}`;
    yield* setWake(wake);
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_remove(payload_json, '$.review') WHERE subagent_id = ${taskId}`;
    for (const other of [
      { ...member, childThreadId: ThreadId.make("different-child") },
      { ...member, result: "A different result" },
    ]) {
      yield* setWake({
        ...wake,
        text: Orchestrator.delegatedCompletionWakeDetail([taskId], [other]),
      });
      expect(yield* consumed()).toBe(false);
    }
    // The pre-child-label formatter could also send an ID that migration 091 left unchanged.
    const oldWake = { ...wake, text: `Delegated task ${taskId} [completed]:\nDone` };
    yield* setWake(oldWake);
    expect(yield* consumed()).toBe(true);
    yield* setWake({ ...oldWake, text: oldWake.text + " later" });
    expect(yield* consumed()).toBe(false);
    yield* setWake(wake);
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', payload_json = '{"userMessageId":"started-earlier"}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(true);
    yield* setWake(oldWake);
    expect(yield* consumed()).toBe(true);
    yield* setWake(wake);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET target_thread_id = 'elsewhere'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET target_thread_id = 'parent'`;
    // Older notifications can retain a display ID from before the structured task was remapped.
    const historicText =
      "Delegated task node:delegated-task:command%253Afixture (Build) [completed]:\nDone";
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json, '$.title', 'Build') WHERE subagent_id = ${taskId}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"userMessageId":"wake"}' WHERE run_id = 'reader'`;
    for (const changed of [
      { ...wake, text: historicText.replace("command%253Afixture", "command%253Aother") },
      { ...wake, text: historicText.replace("(Build)", "(Different task)") },
      { ...wake, text: historicText + " later" },
      { ...wake, text: historicText.slice(0, -1) },
      { ...wake, text: historicText, creationSource: "client" },
      {
        ...wake,
        text: historicText,
        delegatedCompletion: { parentRunId: "spawner", taskIds: [NodeId.make("other")] },
      },
      {
        ...wake,
        text: historicText,
        delegatedCompletion: { parentRunId: "other", taskIds: [taskId] },
      },
    ]) {
      yield* setWake(changed);
      expect(yield* consumed()).toBe(false);
    }
    yield* setWake({ ...wake, text: historicText });
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"userMessageId":"wake"}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(true);
    const oversizedResult = "é".repeat(8_000);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json, '$.result', ${oversizedResult}) WHERE subagent_id = ${taskId}`;
    yield* setWake({ ...wake, text: historicText.replace("Done", oversizedResult) });
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(json_set(payload_json, '$.result', 'Done'), '$.title') WHERE subagent_id = ${taskId}`;
    // A sibling can quote the full result even when the budget omitted this task's own report.
    const sibling = fullText.padStart(15_970, "x");
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES ('s','parent','spawner','root','test','app_owned','completed',${now},${JSON.stringify({ result: sibling })})`;
    const siblingId = NodeId.make("s");
    const members = [member, { ...member, id: siblingId, childThreadId: null, result: sibling }];
    const batch = (taskIds: NodeId[]) =>
      setWake({
        ...wake,
        delegatedCompletion: { parentRunId: "spawner", taskIds },
        text: Orchestrator.delegatedCompletionWakeDetail(taskIds, members),
      });
    yield* batch([taskId, siblingId]);
    expect(yield* consumed()).toBe(true);
    yield* batch([siblingId, taskId]);
    expect(yield* consumed()).toBe(false);
    const unlabelled = members.map((row) => ({ ...row, childThreadId: null }));
    const olderBatch = (taskIds: NodeId[]) =>
      setWake({
        ...wake,
        delegatedCompletion: { parentRunId: "spawner", taskIds },
        text: Orchestrator.delegatedCompletionWakeDetail(taskIds, unlabelled),
      });
    yield* olderBatch([taskId, siblingId]);
    expect(yield* consumed()).toBe(true);
    yield* olderBatch([siblingId, taskId]);
    expect(yield* consumed()).toBe(false);
    yield* batch([siblingId, taskId]);
    // A Stop closes the spawning run's delivery, which ends a wake already delivered.
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json,
      '$.delegatedCompletion', json('{"disposition":"stopped","nextGeneration":2,"delivery":null}'))
      WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state = 'disposed',
      payload_json = json_set(payload_json, '$.completionDelivery', json('{"state":"disposed","observedByRunId":null}'))
      WHERE subagent_id = ${taskId}`;
    expect(yield* consumed()).toBe(true);
    // A result whose spawning run is gone was dropped without anyone deciding to.
    yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = 'gone' WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(false);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("binds explicit reads and inline wakes to the saved child's published result", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const parent = ThreadId.make("parent");
    const task = NodeId.make("node:delegated-task:release-result");
    const original = RunId.make("original");
    const continuation = RunId.make("continuation");
    const reader = RunId.make("reader");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
      forkedFrom: { type: "node", nodeId: task },
    });
    const consumed = (run: RunId) => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    const parentConsumed = () => StorageCleanup.ownerTaskResultsConsumed(sql, parent);
    const first = DateTime.formatIso(at(-2 * DAY_MS));
    const published = DateTime.formatIso(at(-DAY_MS - 1000));
    const observed = DateTime.formatIso(at(-DAY_MS));
    const recordRead = yield* seedDelegateResult(sql, {
      childId: child.id,
      childRunId: original,
      parentId: parent,
      observerRunId: reader,
    });
    yield* recordRead;
    // The older transfer lacks timestamps. There is only one possible publisher.
    expect(yield* consumed(original)).toBe(true);
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${continuation},${child.id},2,'codex','completed',${first},${published},'{}')`;
    expect(yield* consumed(original)).toBe(false);

    const result = "A different result from the continuation.";
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at=${published},
      payload_json=json_set(payload_json,'$.completedAt',${published},'$.result',${result},
        '$.completionDelivery.resultFingerprint',${resultFingerprint(result)}) WHERE subagent_id=${task}`;
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id,source_thread_id,target_thread_id,target_run_id,type,status,updated_at,payload_json)
      VALUES ('publication',${child.id},${parent},'spawner','subagent_result','consumed',${published},
        ${JSON.stringify({ sourcePoint: { threadId: child.id, runId: continuation }, createdAt: published, consumedAt: published })})`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(true);

    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='delivered',
      payload_json=json_set(payload_json,'$.completionDelivery',json('{"state":"delivered","observedByRunId":null}'))
      WHERE subagent_id=${task}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json='{"userMessageId":"wake"}' WHERE run_id=${reader}`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES ('wake',${parent},${reader},'user',0,${first},${first},${JSON.stringify({
        createdBy: "agent",
        creationSource: "server",
        text: Orchestrator.delegatedCompletionWakeDetail(
          [task],
          [{ id: task, childThreadId: child.id, title: null, status: "completed", result }],
        ),
        delegatedCompletion: { parentRunId: "spawner", taskIds: [task] },
      })})`;
    expect(yield* consumed(continuation)).toBe(false);
    // The parent's own release must not count a wake sent before the result was published either.
    expect(yield* parentConsumed()).toBe(false);
    // A result that completes while the wake run is queued is appended to that wake.
    const readerStarted = (startedAt: string) =>
      sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.startedAt',${startedAt}) WHERE run_id=${reader}`;
    yield* readerStarted(observed);
    expect(yield* consumed(continuation)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_messages SET updated_at=${observed} WHERE message_id='wake'`;
    expect(yield* consumed(continuation)).toBe(true);
    expect(yield* parentConsumed()).toBe(true);
    yield* readerStarted(published);
    expect(yield* consumed(continuation)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_remove(payload_json,'$.startedAt') WHERE run_id=${reader}`;
    expect(yield* consumed(continuation)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_messages SET created_at=${observed}, updated_at=${observed} WHERE message_id='wake'`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(true);
    // An independent read cannot identify either publisher when both transfers claim the same instant.
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET payload_json=json_set(payload_json,
      '$.sourcePoint.threadId',${child.id},'$.createdAt',${published},'$.consumedAt',${published}) WHERE context_transfer_id='transfer'`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(false);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("requires the native delegate response for the exact approved child run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const taskId = NodeId.make("node:delegated-task:command:native-read");
    const approved = RunId.make("approved-child-run");
    const previous = RunId.make("previous-child-run");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        rootThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: taskId },
      latestRunId: approved,
      status: "completed",
      settledAt: at(5000),
    });
    const summary = "Finished reviewing the checkout.\nThe files are recoverable.";
    const started = DateTime.formatIso(at(0));
    const earlier = DateTime.formatIso(at(1000));
    const reported = DateTime.formatIso(at(2000));
    const acknowledged = DateTime.formatIso(at(3000));
    const returned = DateTime.formatIso(at(4000));
    const completed = DateTime.formatIso(at(5000));
    const task: OrchestrationV2Subagent = {
      id: taskId,
      threadId: ThreadId.make("parent"),
      origin: "app_owned",
      runId: RunId.make("spawner"),
      parentNodeId: NodeId.make("root"),
      createdBy: "agent",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: null,
      childThreadId: child.id,
      nativeTaskRef: null,
      prompt: "Review the checkout",
      title: null,
      model: null,
      status: "completed",
      startedAt: at(0),
      completedAt: at(2000),
      result: summary,
      updatedAt: at(3000),
      completionDelivery: { state: "acknowledged", observedByRunId: RunId.make("spawner") },
    };

    // Historical child runs can identify their task only through the child thread's original fork.
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${child.id}, 'project', 'Child', 'claudeAgent', 'full-access', 'default', ${started}, ${completed}, ${JSON.stringify(child)})`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
      VALUES ('spawner','parent',1,'claudeAgent','provider-thread','completed',${started},${completed},'{}'),
        (${previous},${child.id},1,'claudeAgent','child-provider','completed',${started},${earlier},'{}'),
        (${approved},${child.id},2,'claudeAgent','child-provider','completed',${reported},${reported},'{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
       status, completed_at, updated_at, payload_json, completion_delivery_state)
      VALUES (${taskId},'parent','spawner','root','claudeAgent',${child.id},'app_owned',
        'completed',${reported},${acknowledged},${JSON.stringify(task)},'acknowledged')`;
    for (const run of [previous, approved]) {
      const published = run === previous ? earlier : reported;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
        VALUES (${"transfer-" + run},${child.id},'parent','spawner','subagent_result','consumed',${published},
          ${JSON.stringify({ sourcePoint: { threadId: child.id, runId: run }, createdAt: published, consumedAt: published })})`;
    }
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json)
      VALUES ('attempt','parent','spawner',1,'root','claudeAgent','provider-thread','turn','completed',
        ${JSON.stringify({ startedAt: started, completedAt: completed })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
      VALUES ('turn','parent','provider-thread','root','attempt',1,'completed',${started},${completed},'{}')`;
    yield* sql`INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      command_id, actor_kind, payload_json, metadata_json, application_event_version)
      VALUES ('ack','thread','parent',1,'subagent.updated',${acknowledged},'read-result','server',${JSON.stringify(task)},'{}',2)`;
    yield* sql`INSERT INTO orchestration_command_receipts(command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status)
      VALUES ('read-result','thread','parent','delegated_task.completion-delivery.acknowledge',${acknowledged},1,'accepted')`;
    const consumed = (run: RunId) => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    expect(yield* consumed(approved)).toBe(false);

    // readTask returns the original run and its transfer even after a continuation publishes
    // the same summary. The latest terminal fields identify the continuation's publication.
    const responseFor = (
      latestTerminalRunId: RunId | undefined,
      transferIds?: {
        resultContextTransferId?: string | null;
        latestTerminalResultContextTransferId?: string | null;
      },
    ) => {
      const response = {
        taskId,
        childThreadId: child.id,
        childRunId: previous,
        childNodeId: taskId,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
        options: [],
        summary,
        latestTerminalRunId,
        latestTerminalStatus: latestTerminalRunId === undefined ? undefined : "completed",
        latestTerminalSummary: latestTerminalRunId === undefined ? undefined : null,
        latestTerminalResultContextTransferId: latestTerminalRunId === undefined ? undefined : null,
        hasPendingQuestion: false,
        pendingApproval: null,
        waitTimedOut: false,
        ...transferIds,
      };
      return JSON.stringify({
        nativeItemRef: { driver: "claudeAgent", nativeId: "toolu_delegate", strength: "strong" },
        toolName: "mcp__t3-code__delegate_task",
        input: { task: "Review the checkout", mode: "wait" },
        startedAt: started,
        completedAt: returned,
        output: { structuredContent: response, content: JSON.stringify(response) },
      });
    };
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('call','parent','spawner','root','provider-thread','turn',1,'dynamic_tool','completed',${returned},${responseFor(approved)})`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    const transfers = {
      resultContextTransferId: "transfer-" + previous,
      latestTerminalResultContextTransferId: "transfer-" + approved,
    };
    const updateResponse = (payload: string) =>
      sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload} WHERE turn_item_id = 'call'`;
    yield* updateResponse(responseFor(previous));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(previous, { resultContextTransferId: null }));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(undefined));
    expect(yield* consumed(approved)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = ${previous}`;
    expect(yield* consumed(approved)).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${previous}`;
    yield* updateResponse(
      responseFor(approved, {
        resultContextTransferId: null,
        latestTerminalResultContextTransferId: "unrelated",
      }),
    );
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, { ...transfers, resultContextTransferId: null }));
    expect(yield* consumed(approved)).toBe(true);
    yield* updateResponse(responseFor(previous, transfers));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(
      responseFor(approved, { ...transfers, latestTerminalResultContextTransferId: "unrelated" }),
    );
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, transfers));
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    // Migration 091 rewrote the structured result while its embedded JSON text retained the original IDs.
    const migratedCall = compactLegacyIdsInJson(
      responseFor(approved, transfers).replaceAll(
        taskId,
        "node:delegated-task:command%253Anative-read",
      ),
    );
    yield* updateResponse(migratedCall);
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    const store = yield* ProjectionStore.ProjectionStoreV2;
    const historical = yield* store.firstProvenTaskResultRead(task);
    expect(historical).toMatchObject({
      runId: "spawner",
      at: at(4000),
      sourceChildRunId: approved,
      proofVersion: 2,
    });
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation', json(${JSON.stringify({ ...historical, resultFingerprint: resultFingerprint(summary) })}))
      WHERE subagent_id = ${taskId}`;
    // Prove the versioned projected read alone still identifies which child's identical summary was returned.
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_remove(payload_json, '$.output') WHERE turn_item_id = 'call'`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    // An unversioned cached inferred observation (from the parent revision's looser SQL) must not
    // authorize release once raw tool output is gone.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(payload_json,
      '$.terminalResultObservation.proofVersion') WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation.proofVersion', 2) WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(approved)).toBe(true);

    // A projected observation inherited from the old original-run inference must not
    // release that earlier checkout, including after the original tool output was pruned.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation.sourceChildRunId', ${previous}) WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, transfers));
    expect(yield* consumed(approved)).toBe(true);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect(
  "only the launching peer's exact confirmed result releases a remote delegate's checkout",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const run = RunId.make("remote-run");
        const atEnd = DateTime.formatIso(at(-DAY_MS));
        const origin = {
          environmentId: EnvironmentId.make("laptop"),
          threadId: ThreadId.make("parent"),
          title: "Parent",
        };
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: run,
          latestRunCompletedAt: at(-DAY_MS),
          delegatedFrom: origin,
          linkOrigin: { sessionId: "link", label: "Laptop", access: "full-access" },
        });
        fixture.setThreads([owner]);
        const text = "Delivered the revision.";
        const fingerprint = resultFingerprint(
          JSON.stringify([origin.environmentId, origin.threadId, owner.id, run, text]),
        );
        yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${owner.id},${owner.projectId},'Delegate','codex','full-access','default',${atEnd},${atEnd},${JSON.stringify(owner)})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES (${run},${owner.id},1,'codex','completed',${atEnd},${atEnd},'{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,run_id,node_id,provider_thread_id,provider_turn_id,ordinal,type,status,updated_at,payload_json)
        VALUES ('answer',${owner.id},${run},'root','provider-thread','turn',1,'assistant_message','completed',${atEnd},${JSON.stringify({ text })})`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: run,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const held = Effect.gen(function* () {
          const entry = (yield* fixture.service.runNow).entries.find(
            (row) => row.threadId === owner.id,
          );
          expect(entry?.outcome).toBe("kept");
          expect(entry?.reason).toMatch(/peer/i);
          expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: "queued",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        });
        yield* held;
        yield* sql`INSERT INTO delegate_result_receipts
        (thread_id,run_id,project_id,worktree_path,branch,session_id,parent_environment_id,parent_thread_id,fingerprint)
        VALUES (${owner.id},${run},${owner.projectId},${fixture.worktree},'feature','link','other','parent',${fingerprint})`;
        yield* held;
        yield* sql`DELETE FROM delegate_result_receipts WHERE thread_id=${owner.id}`;
        const confirm = (sessionId: string) =>
          recordDelegateReceipt(
            sql,
            {
              environmentId: EnvironmentId.make("box"),
              requestNamespace: "client:" + sessionId,
              thread: undefined,
              client: {
                sessionId,
                label: "Laptop",
                access: "full-access",
                linked: true,
                linkedFrom: origin.environmentId,
                senderThread: origin,
                delegateReceipt: fingerprint,
              },
              capabilities: new Set(["orchestration", "worktree"]),
              issuedAt: 0,
            },
            owner,
          );
        yield* confirm("other-link");
        yield* held;
        yield* confirm("link");
        yield* sql`UPDATE delegate_result_receipts SET worktree_path=worktree_path || '-other'`;
        yield* held;
        yield* sql`UPDATE delegate_result_receipts SET worktree_path=${fixture.worktree}`;
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{"text":"Different reply"}' WHERE turn_item_id='answer'`;
        yield* held;
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${JSON.stringify({ text })} WHERE turn_item_id='answer'`;
        const entry = (yield* fixture.service.runNow).entries.find(
          (row) => row.threadId === owner.id,
        );
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

const resultConsumerCheckouts = [
  "private delegate",
  "delegate via wake",
  "parent via wake",
  "background command",
  "foreign background command",
] as const;

it.effect.each(resultConsumerCheckouts)(
  "requires a completed result consumer to release the %s checkout",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const spans = yield* countSpans;
        const fixture = yield* cleanupFixture(undefined, true, sql).pipe(spans.trace);
        for (let row = 0; row < PER_ROW_PROBE; row++) {
          yield* sql`INSERT INTO command_runs
            (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
            VALUES (${`unrelated-${row}`}, 'unrelated-thread', 'unrelated-run', 'echo hi',
              ${NodePath.join(fixture.config.stateDir, `unrelated-${row}`)}, ${fixture.config.stateDir},
              'exited', 0, ${DateTime.formatIso(at(0))}, ${DateTime.formatIso(at(DAY_MS))},
              ${DateTime.formatIso(at(0))}, ${DateTime.formatIso(at(0))})`;
        }
        fixture.disable();
        const child = kind === "private delegate" || kind === "delegate via wake";
        const foreign = kind === "foreign background command";
        const ownerId = ThreadId.make("thread-1");
        const childThreadId = child
          ? ownerId
          : kind === "parent via wake"
            ? ThreadId.make("delegate")
            : null;
        const parentId = child
          ? ThreadId.make("parent")
          : foreign
            ? ThreadId.make("foreign")
            : ownerId;
        const taskId = NodeId.make("node:delegated-task:result-consumer");
        const childRun = RunId.make("child-run");
        const laterRun = RunId.make("later-run");
        const ownerRun = child ? childRun : foreign ? RunId.make("owner-finished") : laterRun;
        const result = "Final task result";
        const cwd = foreign
          ? NodePath.join(fixture.config.stateDir, "command-alias")
          : fixture.worktree;
        if (foreign) {
          yield* Effect.promise(() =>
            NodeFSP.symlink(fixture.worktree, cwd, isWindowsHost ? "junction" : "dir"),
          );
        }
        const command = {
          command: "echo result",
          cwd,
          logPath: "command.log",
          timeoutMinutes: 1,
        };
        const reportedAt = DateTime.formatIso(at(-3 * DAY_MS));
        const failedAt = DateTime.formatIso(at(-2 * DAY_MS));
        const laterAt = DateTime.formatIso(at(-DAY_MS));
        // Only work recorded after the checkout's Git pointer was written can concern it.
        const checkoutBorn = DateTime.formatIso(
          DateTime.makeUnsafe(
            Number(
              (yield* Effect.promise(() =>
                NodeFSP.stat(NodePath.join(fixture.worktree, ".git"), { bigint: true }),
              )).birthtimeNs / 1_000_000n,
            ),
          ),
        );
        const insertCommandRun = () => sql`INSERT INTO command_runs
          (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
          VALUES (${taskId}, ${parentId}, 'spawner', ${command.command}, ${cwd},
            ${fixture.config.stateDir}, 'exited', 0, ${reportedAt}, ${failedAt}, ${reportedAt}, ${reportedAt})`;
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: ownerRun,
          latestRunCompletedAt: child ? at(-3 * DAY_MS) : at(-DAY_MS),
          ...(child && {
            forkedFrom: { type: "node" as const, nodeId: taskId },
            lineage: {
              rootThreadId: parentId,
              parentThreadId: parentId,
              relationshipToParent: "subagent" as const,
            },
          }),
        });
        fixture.setThreads([owner]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('spawner', ${parentId}, 1, 'test', 'completed', ${reportedAt}, ${reportedAt}, '{}'),
            ('failed-reader', ${parentId}, 2, 'test', 'failed', ${reportedAt}, ${failedAt}, '{"userMessageId":"wake"}'),
            (${laterRun}, ${parentId}, 3, 'test', 'completed', ${failedAt}, ${laterAt}, '{"userMessageId":"unrelated"}'),
            ('foreign-reader', 'another-parent', 1, 'test', 'completed', ${failedAt}, ${laterAt}, '{}')`;
        if (childThreadId !== null) {
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES (${childRun}, ${childThreadId}, 1, 'test', 'completed', ${reportedAt}, ${reportedAt},
              ${JSON.stringify({ delegatedTaskId: taskId })})`;
          yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
            (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
            VALUES ('transfer', ${childThreadId}, ${parentId}, 'spawner', 'subagent_result', 'consumed', ${reportedAt},
              ${JSON.stringify({ sourcePoint: { runId: childRun } })})`;
        } else {
          if (foreign) {
            yield* sql`INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
              VALUES (${ownerRun}, ${ownerId}, 1, 'test', 'completed', ${failedAt}, ${laterAt}, '{}')`;
          }
          yield* insertCommandRun();
        }
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
           completed_at, updated_at, payload_json, completion_delivery_state)
          VALUES (${taskId}, ${parentId}, 'spawner', 'root', 'test', ${childThreadId},
            'app_owned', 'completed', ${reportedAt}, ${foreign ? checkoutBorn : reportedAt},
            ${JSON.stringify({ result, ...(childThreadId === null ? { command } : {}), completionDelivery: { state: "delivered", observedByRunId: null } })}, 'delivered')`;
        const wake = {
          createdBy: "agent",
          creationSource: "server",
          text: Orchestrator.delegatedCompletionWakeDetail(
            [taskId],
            [
              {
                id: taskId,
                childThreadId,
                title: null,
                status: "completed",
                result,
                command: childThreadId === null ? command : null,
              },
            ],
          ),
          delegatedCompletion: { parentRunId: "spawner", generation: 1, taskIds: [taskId] },
        };
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('wake', ${parentId}, 'failed-reader', 'user', 0, ${reportedAt}, ${reportedAt}, ${JSON.stringify(wake)}),
            ('unrelated', ${parentId}, ${laterRun}, 'user', 0, ${failedAt}, ${failedAt}, '{"text":"Unrelated work"}')`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const receipt = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const expectKept = (evidence: string) =>
          Effect.gen(function* () {
            const entry = (yield* fixture.service.runNow).entries.find(
              (row) => row.threadId === ownerId,
            );
            expect(entry?.outcome, `${evidence}: ${entry?.reason}`).toBe("kept");
            expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
              state: "active",
              releaseStage: "queued",
              requestJson: receipt,
            });
            expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          });
        const recordDelivery = (
          state: "acknowledged" | "disposed" | "delivered",
          observedByRunId: string | null,
        ) => sql`
          UPDATE orchestration_v2_projection_subagents
          SET completion_delivery_state = ${state},
            payload_json = json_set(payload_json, '$.completionDelivery',
              json(${JSON.stringify({ state, observedByRunId })}))
          WHERE subagent_id = ${taskId}`;

        yield* expectKept("failed wake followed by an unrelated completed run");
        if (foreign) {
          yield* sql`DELETE FROM command_runs WHERE task_id = ${taskId}`;
          yield* expectKept("foreign unread command in an aliased cwd after command-run pruning");
          yield* insertCommandRun();
        }
        yield* recordDelivery("acknowledged", null);
        yield* expectKept("acknowledgement without an observer");
        yield* recordDelivery("acknowledged", "failed-reader");
        yield* expectKept("acknowledgement from a failed observer");
        // Only a result whose spawning run is gone still needs a reader once its delivery is disposed.
        yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = 'gone' WHERE run_id = 'spawner'`;
        yield* recordDelivery("disposed", null);
        yield* expectKept("completion delivery disposed without being read");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'failed-reader'`;
        yield* expectKept("disposed result in an otherwise valid wake");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'failed-reader'`;
        yield* recordDelivery("acknowledged", laterRun);
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET completion_delivery_state = 'disposed' WHERE subagent_id = ${taskId}`;
        yield* expectKept("disposed delivery column without a matching payload state");
        yield* recordDelivery("disposed", "foreign-reader");
        yield* expectKept("disposed result with an observer on another thread");
        yield* recordDelivery("disposed", "failed-reader");
        yield* expectKept("disposed result with a failed observer");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL WHERE run_id = ${laterRun}`;
        yield* recordDelivery("disposed", laterRun);
        yield* expectKept("disposed result read by a parent run that is still running");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${laterAt} WHERE run_id = ${laterRun}`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = ${parentId} WHERE run_id = 'spawner'`;
        if (childThreadId === null) {
          yield* sql`UPDATE command_runs SET run_id = 'wrong-spawner' WHERE task_id = ${taskId}`;
          yield* expectKept("command belongs to a different run than its projected task");
          yield* sql`UPDATE command_runs SET run_id = 'spawner' WHERE task_id = ${taskId}`;
        }
        if (foreign) {
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET payload_json = json_set(payload_json, '$.command.cwd', ${fixture.repo})
            WHERE subagent_id = ${taskId}`;
          yield* expectKept("command cwd disagrees with its projected task");
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET payload_json = json_set(payload_json, '$.command.cwd', ${cwd})
            WHERE subagent_id = ${taskId}`;
          yield* sql`DELETE FROM command_runs WHERE task_id = ${taskId}`;
          yield* sql`INSERT INTO orchestration_v2_projection_subagents
            (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
             completed_at, updated_at, payload_json, completion_delivery_state)
            VALUES ('node:delegated-task:earlier-checkout', ${parentId}, 'earlier-spawner', 'root', 'test',
              NULL, 'app_owned', 'completed', ${reportedAt}, ${reportedAt},
              ${JSON.stringify({ result, command, completionDelivery: { state: "delivered", observedByRunId: null } })}, 'delivered')`;
        }
        if (kind === "delegate via wake" || kind === "parent via wake") {
          yield* recordDelivery("delivered", null);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'failed-reader'`;
        }
        const entry = (yield* fixture.service.runNow.pipe(spans.trace)).entries.find(
          (row) => row.threadId === ownerId,
        );
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        // A span per command row once filled the whole server trace ring.
        expect(spans.repeated(PER_ROW_PROBE)).toEqual([]);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(
  (["command", "delegate"] as const).flatMap((kind) =>
    (
      [
        ["cancelled", "Cancelled.", "disposed", "disposed", "open", "removed"],
        ["cancelled", null, "disposed", "disposed", "open", "removed"],
        ["completed", "Final output", "disposed", "disposed", "open", "removed"],
        ["failed", "Exited with 1", "disposed", "disposed", "open", "removed"],
        ["interrupted", "Stopped with its parent.", "disposed", "disposed", "stopped", "removed"],
        ["completed", "Final output", "disposed", "disposed", "archived", "removed"],
        ["completed", "Final output", "delivered", "delivered", "stopped", "removed"],
        ["completed", "Final output", "delivered", "delivered", "open", "kept"],
        ["cancelled", "Cancelled.", "disposed", "delivered", "open", "kept"],
        ["completed", "Final output", "disposed", "disposed", "missing", "kept"],
        ["interrupted", "Stopped with its parent.", "disposed", "disposed", "missing", "kept"],
      ] as const
    ).map(([status, result, delivery, payloadState, spawner, outcome]) => ({
      kind,
      status,
      result,
      delivery,
      payloadState,
      spawner,
      outcome,
    })),
  ),
)(
  "a $status $kind result with delivery $delivery ($payloadState in its payload) whose spawning run is $spawner leaves its owner $outcome",
  ({ kind, status, result, delivery, payloadState, spawner, outcome }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerId = ThreadId.make("thread-1");
        const ownerRun = RunId.make("owner-run");
        const taskId = NodeId.make("node:delegated-task:disposed");
        const stoppedAt = DateTime.formatIso(at(-2 * DAY_MS));
        const finishedAt = DateTime.formatIso(at(-DAY_MS));
        const command = {
          command: "sleep 600",
          cwd: fixture.worktree,
          logPath: "command.log",
          timeoutMinutes: 10,
        };
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            status: "completed",
            latestRunId: ownerRun,
            latestRunCompletedAt: at(-DAY_MS),
          }),
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('spawner', ${spawner === "missing" ? "gone" : ownerId}, 1, 'test', 'cancelled',
              ${stoppedAt}, ${stoppedAt}, ${JSON.stringify(
                spawner === "stopped" || spawner === "archived"
                  ? {
                      delegatedCompletion: {
                        disposition: spawner === "stopped" ? "stopped" : "disposed",
                        nextGeneration: 2,
                        delivery: null,
                      },
                    }
                  : {},
              )}),
            (${ownerRun}, ${ownerId}, 2, 'test', 'completed', ${stoppedAt}, ${finishedAt}, '{}')`;
        if (kind === "command") {
          yield* sql`INSERT INTO command_runs
            (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
            VALUES (${taskId}, ${ownerId}, 'spawner', ${command.command}, ${command.cwd},
              ${fixture.config.stateDir}, 'stopped', NULL, ${stoppedAt}, ${finishedAt}, ${stoppedAt}, ${stoppedAt})`;
        }
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
           completed_at, updated_at, payload_json, completion_delivery_state)
          VALUES (${taskId}, ${ownerId}, 'spawner', 'root', 'test',
            ${kind === "delegate" ? "child-thread" : null}, 'app_owned', ${status}, ${stoppedAt}, ${stoppedAt},
            ${JSON.stringify({
              ...(result === null ? {} : { result }),
              ...(kind === "command" ? { command } : {}),
              completionDelivery: { state: payloadState, observedByRunId: null },
            })}, ${delivery})`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const entry = (yield* fixture.service.runNow).entries.find(
          (row) => row.threadId === ownerId,
        );
        expect(entry?.outcome, entry?.reason).toBe(outcome);
        if (outcome === "kept") {
          expect(entry?.reason).toContain("has no verified consumer in a completed run");
        }
        expect(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage ===
            "released",
        ).toBe(outcome === "removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(outcome === "kept");
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(
  (
    [
      ["failed", "removed"],
      ["pending", "kept"],
      ["running", "kept"],
    ] as const
  ).map(([status, outcome]) => ({ status, outcome })),
)(
  "a $status durable effect of a finished owner leaves its worktree $outcome",
  ({ status, outcome }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerId = ThreadId.make("thread-1");
        const ownerRun = RunId.make("owner-run");
        const finishedAt = DateTime.formatIso(at(-DAY_MS));
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            status: "completed",
            latestRunId: ownerRun,
            latestRunCompletedAt: at(-DAY_MS),
          }),
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES (${ownerRun}, ${ownerId}, 1, 'test', 'completed', ${finishedAt}, ${finishedAt}, '{}')`;
        // A failed effect is terminal: the outbox never retries it, so it cannot hold a release.
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "steer",
          command_id: "steer",
          thread_id: ownerId,
          effect_type: "provider-turn.steer",
          payload_json: "{}",
          status,
          available_at: finishedAt,
          created_at: finishedAt,
          updated_at: finishedAt,
        })}`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const entry = (yield* fixture.service.runNow).entries.find(
          (row) => row.threadId === ownerId,
        );
        expect(entry?.outcome, entry?.reason).toBe(outcome);
        if (outcome === "kept") {
          expect(entry?.reason).toContain("durable effect is pending");
        }
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(outcome === "kept");
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(["helper", "own command", "command of another chat"] as const)(
  "a result whose holding chat settled after it finished no longer holds the checkout (%s)",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerId = ThreadId.make("thread-1");
        const holderId = kind === "own command" ? ownerId : ThreadId.make("holder");
        const ownerRun = RunId.make("owner-run");
        const taskId = NodeId.make("node:delegated-task:settled-holder");
        const beforeResult = DateTime.formatIso(at(-4 * DAY_MS));
        const reportedAt = DateTime.formatIso(at(-3 * DAY_MS));
        const cutAt = DateTime.formatIso(at(-2 * DAY_MS));
        const settledAt = DateTime.formatIso(at(-DAY_MS));
        const command = {
          command: "echo result",
          cwd: fixture.worktree,
          logPath: "command.log",
          timeoutMinutes: 1,
        };
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            status: "completed",
            latestRunId: ownerRun,
            latestRunCompletedAt: at(-3 * DAY_MS),
            ...(kind === "helper" && {
              forkedFrom: { type: "node" as const, nodeId: taskId },
              lineage: {
                rootThreadId: holderId,
                parentThreadId: holderId,
                relationshipToParent: "subagent" as const,
              },
            }),
          }),
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('spawner', ${holderId}, 1, 'test', 'completed', ${beforeResult}, ${reportedAt}, '{}'),
            ('cut-reader', ${holderId}, 2, 'test', 'interrupted', ${reportedAt}, ${cutAt}, '{}'),
            (${ownerRun}, ${ownerId}, 3, 'test', 'completed', ${beforeResult}, ${reportedAt},
              ${JSON.stringify(kind === "helper" ? { delegatedTaskId: taskId } : {})})`;
        if (kind === "helper") {
          yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
            (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
            VALUES ('transfer', ${ownerId}, ${holderId}, 'spawner', 'subagent_result', 'consumed', ${reportedAt},
              ${JSON.stringify({ sourcePoint: { runId: ownerRun } })})`;
        }
        // The checkout is created at the real time, and only later work can concern it.
        const updatedAt = "2999-01-01T00:00:00.000Z";
        const result = "Final task result";
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
           completed_at, updated_at, payload_json, completion_delivery_state)
          VALUES (${taskId}, ${holderId}, 'spawner', 'root', 'test', ${kind === "helper" ? ownerId : null},
            'app_owned', 'completed', ${reportedAt}, ${updatedAt},
            ${JSON.stringify({
              result,
              ...(kind === "helper" ? {} : { command }),
              completionDelivery: {
                state: "acknowledged",
                observedByRunId: "cut-reader",
                observedAt: cutAt,
                resultFingerprint: resultFingerprint(result),
              },
            })}, 'acknowledged')`;
        const taskRow = sql`SELECT * FROM orchestration_v2_projection_subagents WHERE subagent_id = ${taskId}`;
        const recorded = yield* taskRow;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const release = fixture.service.runNow.pipe(
          Effect.map((report) => report.entries.find((row) => row.threadId === ownerId)),
        );
        const expectKept = (holder: string) =>
          Effect.gen(function* () {
            const entry = yield* release;
            expect(entry?.outcome, `${holder}: ${entry?.reason}`).toBe("kept");
            expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          });
        const settled = { settledOverride: "settled", settledReason: "agent", settledAt };
        const recordHolder = (thread: object) => sql`
          INSERT OR REPLACE INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${holderId}, 'project-1', 'Holder', 'test', 'full-access', 'default', ${beforeResult}, ${settledAt},
            ${JSON.stringify(thread)})`;

        yield* expectKept("no record of the holder");
        yield* recordHolder({ settledOverride: null, settledAt: null });
        yield* expectKept("open");
        yield* recordHolder({ ...settled, settledOverride: "active" });
        yield* expectKept("reopened");
        yield* recordHolder({ ...settled, settledReason: "parked" });
        yield* expectKept("parked, so it resumes");
        yield* recordHolder({ ...settled, settledAt: beforeResult });
        yield* expectKept("settled before the result finished");
        yield* recordHolder({ ...settled, settledAt: null });
        yield* expectKept("settled at an unknown time");

        yield* recordHolder(settled);
        for (const state of ["pending", "claimed", null]) {
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET completion_delivery_state = ${state} WHERE subagent_id = ${taskId}`;
          yield* expectKept(`settled with a delivery that is ${state}`);
        }
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET completion_delivery_state = 'acknowledged' WHERE subagent_id = ${taskId}`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'queued' WHERE run_id = 'cut-reader'`;
        yield* expectKept("settled with a queued run");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted' WHERE run_id = 'cut-reader'`;
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "resume",
          command_id: "resume",
          thread_id: holderId,
          effect_type: "provider-runtime.continue",
          payload_json: "{}",
          status: "pending",
          available_at: cutAt,
          created_at: cutAt,
          updated_at: cutAt,
        })}`;
        yield* expectKept("settled with a pending effect");
        yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = 'resume'`;
        for (const [sibling, payload] of [
          ["helper", {}],
          ["command", { command: { ...command, cwd: "/elsewhere" } }],
        ] as const)
          for (const [status, delivery] of [
            ["completed", "pending"],
            ["failed", "claimed"],
            ["running", null],
          ] as const) {
            yield* sql`INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, completed_at, updated_at,
               payload_json, completion_delivery_state)
              VALUES ('sibling', ${holderId}, 'spawner', 'root', 'test', 'app_owned', ${status},
                ${status === "running" ? null : cutAt}, ${cutAt}, ${JSON.stringify(payload)}, ${delivery})`;
            yield* expectKept(`settled with another ${sibling} ${status}, delivery ${delivery}`);
            yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'sibling'`;
          }

        const entry = yield* release;
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        // A chat that reopens still finds the result and who read it.
        expect(yield* taskRow).toEqual(recorded);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(["failed", "cancelled", "interrupted"] as const)(
  "a last run that ended %s releases its checkout only once its chat was settled after it",
  (status) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const runId = RunId.make("cut-run");
        const settled = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status,
          latestRunId: runId,
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledOverride: "settled",
          settledReason: "agent",
          settledAt: at(-DAY_MS),
        });
        const endedAt = DateTime.formatIso(at(-2 * DAY_MS));
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES (${runId}, ${settled.id}, 1, 'test', ${status}, ${endedAt}, ${endedAt}, '{}')`;
        fixture.setThreads([settled]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: settled.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const release = fixture.service.runNow.pipe(
          Effect.map((report) => report.entries.find((row) => row.threadId === settled.id)),
        );
        const open = { settledOverride: null, settledReason: null, settledAt: null } as const;
        const kept: ReadonlyArray<readonly [string, Partial<OrchestrationV2ThreadShell>]> = [
          ["open", open],
          ["reopened", { ...open, settledOverride: "active", unsettledAt: at(-DAY_MS) }],
          ["settled before the run ended", { settledAt: at(-3 * DAY_MS) }],
          ["parked, so it resumes", { settledReason: "parked" }],
          ["pinned", { pinnedAt: at(-DAY_MS) }],
          ["holding a queued message", { queueHeld: true }],
          ["waiting for another chat", { blockedOnThreadWait: true }],
          ["asked again after the run", { latestUserMessageAt: at(-DAY_MS) }],
          [
            "open with a usage-limit retry ahead",
            {
              ...open,
              status: "failed",
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            },
          ],
        ];
        for (const [reason, change] of kept) {
          fixture.setThreads([{ ...settled, ...change }]);
          const entry = yield* release;
          expect(entry?.outcome, `${reason}: ${entry?.reason}`).toBe("kept");
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }
        fixture.setThreads([{ ...settled, ...open }]);
        expect((yield* release)?.reason).toBe(
          `Last run ended ${status} and its thread was not settled as finished after it`,
        );

        fixture.setThreads([settled]);
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "restart",
          command_id: "restart",
          thread_id: settled.id,
          effect_type: "provider-runtime.continue",
          payload_json: "{}",
          status: "pending",
          available_at: endedAt,
          created_at: endedAt,
          updated_at: endedAt,
        })}`;
        expect((yield* release)?.reason).toContain("durable effect is pending");
        yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = 'restart'`;

        const entry = yield* release;
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(["fork", "subagent"] as const)(
  "a settled chat does not finish the cut-off run of a chat that shares its checkout (%s)",
  (relationshipToParent) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerRunId = RunId.make("root-run");
        const childRunId = RunId.make("child-run");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: ownerRunId,
          latestRunCompletedAt: at(-DAY_MS),
          settledOverride: "settled",
          settledReason: "agent",
          settledAt: at(-DAY_MS),
        });
        const child = {
          ...owner,
          id: ThreadId.make("child"),
          latestRunId: childRunId,
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledOverride: null,
          settledReason: null,
          settledAt: null,
          lineage: {
            ...owner.lineage,
            parentThreadId: owner.id,
            relationshipToParent,
            sideChat: relationshipToParent === "fork",
          },
        };
        const recordParentRead = yield* seedDelegateResult(sql, {
          childId: child.id,
          childRunId,
          parentId: owner.id,
          observerRunId: ownerRunId,
        });
        yield* recordParentRead;
        fixture.setThreads([child, owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: ownerRunId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const queued = yield* decodeReleaseRequest(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
        );
        yield* fixture.ownershipStore.queueRelease({
          request: {
            ...queued,
            family: [child, owner].map((member) => ({
              threadId: member.id,
              runId: member.latestRunId!,
              projectId: member.projectId,
              lineage: member.lineage,
            })),
          },
        });
        for (const status of ["failed", "cancelled", "interrupted"] as const) {
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status} WHERE run_id = ${childRunId}`;
          yield* sql`UPDATE orchestration_v2_projection_subagents SET status = ${status}`;
          // A usage limit with no reset time and no work done moves to another account by itself.
          const limited = { lastErrorClass: "usage_limit", latestRunWorkDone: false } as const;
          fixture.setThreads([{ ...child, status, ...(status === "failed" && limited) }, owner]);
          expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: `Last run ended ${status} and its thread was not settled as finished after it`,
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }
        const settledAt = { settledOverride: "settled", settledAt: at(-DAY_MS) } as const;
        fixture.setThreads([{ ...child, status: "interrupted", ...settledAt }, owner]);
        const entry = (yield* fixture.service.runNow).entries[0];
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect("a cut-off helper of a linked machine waits for the launcher's own decision", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("cut-run");
      const helper = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "cancelled",
        latestRunId: runId,
        latestRunCompletedAt: at(-2 * DAY_MS),
        settledOverride: "settled",
        settledReason: "agent",
        settledAt: at(-DAY_MS),
        delegatedFrom: {
          environmentId: EnvironmentId.make("launcher"),
          threadId: ThreadId.make("launcher-thread"),
          title: "Launcher",
        },
      });
      fixture.setThreads([helper]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: helper.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("launching peer has not confirmed"),
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }),
  ),
);
