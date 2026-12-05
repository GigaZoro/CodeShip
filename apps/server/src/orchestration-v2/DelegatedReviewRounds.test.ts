import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  PlanId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2DelegatedReviewRequest,
  type OrchestrationV2ReviewSubject,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeSubagentConversationArtifacts } from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { MigrationError } from "effect/sql/Migrator";
import type { SqlError } from "effect/sql/SqlError";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { reviewRecordOf } from "./reviewRecord.ts";
import { seedLiveParent as seedLiveParentThread } from "./testkit/LiveParentThread.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

// A parent thread counts the review rounds it delegates, so a fourth round nobody re-planned
// is refused instead of started.

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for review round records"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);

const layerFor = (
  databaseLayer: Layer.Layer<
    SqlClient.SqlClient,
    MigrationError | PlatformError.PlatformError | SqlError
  >,
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "delegated-review-rounds" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer, runEffectWorker: false },
  );

const remoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:reviewer-on-the-box"),
  label: "Box",
};

type Parent = Effect.Success<ReturnType<typeof seedLiveParentThread>>;

const requestReview = (
  parent: Parent,
  key: string,
  // null: a task that is not a review.
  review: OrchestrationV2DelegatedReviewRequest | null = {},
) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make(`command:review:${key}`),
      parentThreadId: parent.threadId,
      parentRunId: parent.runId,
      parentNodeId: parent.rootNodeId,
      task: `Review the diff (${key}).`,
      driver: ProviderDriverKind.make("remote"),
      modelSelection,
      remoteChild,
      ...(review === null ? {} : { review }),
    }),
  );

/** A reviewer in this environment, with a thread of its own. */
const requestLocalReview = (parent: Parent, key: string, subject?: OrchestrationV2ReviewSubject) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`command:review:${key}`),
      parentThreadId: parent.threadId,
      parentRunId: parent.runId,
      parentNodeId: parent.rootNodeId,
      task: `Review the diff (${key}).`,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      review: subject === undefined ? {} : { head: subject.head },
      ...(subject === undefined ? {} : { reviewEvidence: { subject } }),
    }),
  );

/**
 * Ends the run at `ordinal` in a local reviewer's thread, adding it as a continuation when the
 * thread has no such run yet. The parent records nothing until its worker runs.
 */
const endReviewerRun = (
  parent: Parent,
  key: string,
  ordinal: number,
  status: "completed" | "failed" | "rolled_back",
) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const { runs } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    );
    const now = yield* DateTime.now;
    const run = runs.find((candidate) => candidate.ordinal === ordinal) ?? {
      ...runs.at(-1)!,
      id: RunId.make(`run:${key}:${ordinal}`),
      ordinal,
      userMessageId: MessageId.make(`message:${key}:${ordinal}`),
      requestedAt: now,
      startedAt: now,
    };
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:reviewer-run:${key}:${ordinal}:${status}`),
        events: [
          {
            id: EventId.make(`event:reviewer-run:${key}:${ordinal}:${status}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, status, completedAt: now },
          },
        ],
      }),
    );
  });

/** The task a request started, with its place in the parent's review count. */
const taskFor = (parent: Parent, key: string) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.getThreadProjection(parent.threadId),
  ).pipe(
    Effect.map((projection) =>
      projection.subagents.find((task) => task.prompt === `Review the diff (${key}).`)!,
    ),
  );

/** The parent's record of a completed follow-up in a reviewer's thread; it holds no review. */
const recordCompletedFollowup = (parent: Parent, key: string) =>
  Effect.gen(function* () {
    const { review: _review, ...original } = yield* taskFor(parent, key);
    const now = yield* DateTime.now;
    const followup = {
      ...original,
      id: NodeId.make(`node:followup:${key}`),
      prompt: `Finish the review (${key}).`,
      status: "completed" as const,
      result: "Found a blocking defect.",
      completedAt: now,
      updatedAt: now,
    };
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:followup:${key}`),
        events: [
          {
            id: EventId.make(`event:followup:${key}`),
            type: "subagent.updated",
            threadId: parent.threadId,
            ...(followup.runId === null ? {} : { runId: followup.runId }),
            nodeId: followup.id,
            driver: followup.driver,
            providerInstanceId: followup.providerInstanceId,
            occurredAt: now,
            payload: followup,
          },
        ],
      }),
    );
  });

const answer = (parent: Parent, key: string, result = "Found a blocking defect.") =>
  Effect.gen(function* () {
    const task = yield* taskFor(parent, key);
    yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:review-result:${key}`),
        parentThreadId: parent.threadId,
        taskId: task.id,
        status: "completed",
        result,
      }),
    );
  });

/** Starts and answers rounds 1 to 3 of the first part. */
const reviewThreeRounds = (parent: Parent) =>
  Effect.gen(function* () {
    for (const round of [1, 2, 3]) {
      yield* requestReview(parent, `round-${round}`);
      assert.deepEqual((yield* taskFor(parent, `round-${round}`)).review, { part: 1, round });
      yield* answer(parent, `round-${round}`);
    }
  });

const HEAD = "a".repeat(40);
const subject = {
  head: HEAD,
  base: "b".repeat(40),
  tree: "c".repeat(40),
  branch: "cs/reviewed",
};

const recordsFor = (parent: Parent, query: { branch?: string; head?: string }) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    Effect.gen(function* () {
      const shell = yield* orchestrator.getThreadShell(parent.threadId);
      const tasks = yield* orchestrator.listReviewRecords({
        projectId: shell!.projectId,
        limit: 20,
        ...query,
      });
      return tasks.flatMap(reviewRecordOf);
    }),
  );

/** A message in a local reviewer's latest run: its own answer, or one more instruction to it. */
const reviewerSays = (
  parent: Parent,
  key: string,
  text: string,
  role: "assistant" | "user" = "assistant",
) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const { runs } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    );
    const run = runs.at(-1)!;
    const now = yield* DateTime.now;
    const { message, turnItem } = makeSubagentConversationArtifacts({
      messageId: MessageId.make(`message:reviewer-${role}:${key}`),
      turnItemId: TurnItemId.make(`item:reviewer-${role}:${key}`),
      threadId,
      rootNodeId: run.rootNodeId!,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      role,
      text,
      ordinal: 1,
      now,
    });
    const place = { threadId, runId: run.id, occurredAt: now };
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:reviewer-${role}:${key}`),
        events: [
          {
            ...place,
            id: EventId.make(`event:reviewer-${role}:${key}`),
            type: "message.updated",
            payload: {
              ...message,
              runId: run.id,
              ...(role === "user" ? { createdBy: "agent" as const } : {}),
            },
          },
          {
            ...place,
            id: EventId.make(`event:reviewer-item-${role}:${key}`),
            type: "turn-item.updated",
            payload: { ...turnItem, runId: run.id },
          },
        ],
      }),
    );
  });

/** Ends a local reviewer's first run with `report` and lets the server record it on the parent. */
const finishLocalReview = (
  parent: Parent,
  key: string,
  report: string,
  status: "completed" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    // The answer lands before the run ends, which is when the server reads it.
    yield* reviewerSays(parent, key, report);
    yield* endReviewerRun(parent, key, 1, status);
    yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);
  });

/** Changes a local reviewer's thread as it stands before its run ends. */
const changeReviewer = (
  parent: Parent,
  key: string,
  change: "edit the instruction" | "answer with a plan",
) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const { runs, messages } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    );
    const run = runs.at(-1)!;
    const now = yield* DateTime.now;
    const place = {
      id: EventId.make(`event:reviewer-change:${key}`),
      threadId,
      runId: run.id,
      occurredAt: now,
    };
    const { turnItem } = makeSubagentConversationArtifacts({
      messageId: MessageId.make(`message:reviewer-plan:${key}`),
      turnItemId: TurnItemId.make(`item:reviewer-plan:${key}`),
      threadId,
      rootNodeId: run.rootNodeId!,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      role: "assistant",
      text: "",
      ordinal: 2,
      now,
    });
    const edited: OrchestrationV2DomainEvent = {
      ...place,
      type: "message.updated",
      payload: {
        ...messages.find((message) => message.id === run.userMessageId)!,
        text: "Review another commit instead.",
      },
    };
    const planned: OrchestrationV2DomainEvent = {
      ...place,
      type: "turn-item.updated",
      payload: {
        ...turnItem,
        runId: run.id,
        type: "proposed_plan",
        planId: PlanId.make(`plan:reviewer:${key}`),
        markdown: "1. Approve it.\n\nVerdict: approved",
        streaming: false,
      } as OrchestrationV2TurnItem,
    };
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:reviewer-change:${key}`),
        events: [change === "edit the instruction" ? edited : planned],
      }),
    );
  });

const seedLiveParent = (name: string) => seedLiveParentThread({ name, driver, modelSelection });

it.layer(layerFor(SqlitePersistence.layerMemory))("delegated review rounds", (it) => {
  it.effect("start rounds 1 to 3, refuse round 4, and start a re-planned part at round 1", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-limit");
      yield* reviewThreeRounds(parent);

      const refused = yield* requestReview(parent, "round-4").pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorReviewRoundLimitError");
      assert.deepInclude(refused, { part: 1, rounds: 3 });

      // The refusal records no receipt, so the same call goes through once it says how it split.
      const newPartReason = "Split the schema migration into its own change.";
      yield* requestReview(parent, "round-4", { newPartReason });
      assert.deepEqual((yield* taskFor(parent, "round-4")).review, {
        part: 2,
        round: 1,
        newPartReason,
      });
    }),
  );

  it.effect("record a pinned reviewer's verdict, found by branch and by commit", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record");
      yield* requestLocalReview(parent, "recorded", subject);
      assert.deepEqual(yield* recordsFor(parent, { head: HEAD }), []);
      yield* finishLocalReview(
        parent,
        "recorded",
        "One Major defect.\n\nVerdict: changes_required",
      );

      const task = yield* taskFor(parent, "recorded");
      const [record, ...others] = yield* recordsFor(parent, { head: HEAD });
      assert.deepEqual(others, []);
      assert.deepInclude(record, {
        ...subject,
        taskId: task.id,
        threadId: parent.threadId,
        reviewerThreadId: task.childThreadId,
        verdict: "changes_required",
        reviewer: { driver, providerInstanceId: instanceId, model: "gpt-5.4" },
      });
      assert.deepEqual(yield* recordsFor(parent, { branch: subject.branch }), [record!]);
      assert.deepEqual(yield* recordsFor(parent, { branch: subject.branch, head: HEAD }), [
        record!,
      ]);
      assert.deepEqual(yield* recordsFor(parent, { branch: "cs/another" }), []);
      assert.deepEqual(yield* recordsFor(parent, { head: "d".repeat(40) }), []);
    }),
  );

  it.effect(
    "record nothing without a pinned checkout, a completed run and an unsteered answer",
    () =>
      Effect.gen(function* () {
        const parent = yield* seedLiveParent("review-record-none");
        const head = "e".repeat(40);
        const approval = "Verdict: approved";

        yield* requestLocalReview(parent, "failed-review", { head });
        yield* finishLocalReview(parent, "failed-review", approval, "failed");

        // Its checkout may have held anything, though the request names the same commit.
        yield* requestLocalReview(parent, "shared-checkout");
        yield* finishLocalReview(parent, "shared-checkout", approval);

        yield* requestReview(parent, "linked", { head });
        yield* answer(parent, "linked", approval);

        yield* requestLocalReview(parent, "steered", { head });
        yield* reviewerSays(parent, "steered", "Review another commit instead.", "user");
        yield* finishLocalReview(parent, "steered", approval);

        assert.deepEqual(yield* recordsFor(parent, { head }), []);
        for (const key of ["failed-review", "shared-checkout", "linked", "steered"]) {
          assert.isUndefined((yield* taskFor(parent, key)).review?.outcome, key);
        }
      }),
  );

  it.effect("record nothing for an edited instruction or an answer that is only a plan", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-unbound");
      const head = "f".repeat(40);
      const approval = "Verdict: approved";

      yield* requestLocalReview(parent, "edited", { head });
      yield* changeReviewer(parent, "edited", "edit the instruction");
      yield* finishLocalReview(parent, "edited", approval);

      // The plan is the task's result, and no report of a review.
      yield* requestLocalReview(parent, "planned", { head });
      yield* changeReviewer(parent, "planned", "answer with a plan");
      yield* endReviewerRun(parent, "planned", 1, "completed");
      yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);
      assert.include((yield* taskFor(parent, "planned")).result, approval);

      assert.deepEqual(yield* recordsFor(parent, { head }), []);
    }),
  );

  it.effect.each(["local", "linked"] as const)(
    "leave a round open when its %s reviewer answers blocked",
    (where) =>
      Effect.gen(function* () {
        const parent = yield* seedLiveParent(`blocked-round-${where}`);
        for (const round of [1, 2]) {
          yield* requestReview(parent, `${where}-${round}`);
          yield* answer(parent, `${where}-${round}`);
        }
        const blocked = `${where}-blocked`;
        const report = "No access to the commit.\n\nVerdict: blocked";
        if (where === "linked") {
          yield* requestReview(parent, blocked);
          yield* answer(parent, blocked, report);
        } else {
          yield* requestLocalReview(parent, blocked);
          yield* finishLocalReview(parent, blocked, report);
        }
        assert.isTrue((yield* taskFor(parent, blocked)).review?.blocked);

        yield* requestReview(parent, `${where}-replacement`);
        assert.deepEqual((yield* taskFor(parent, `${where}-replacement`)).review, {
          part: 1,
          round: 3,
        });
      }),
  );

  it.effect("let reviewers started before a round answers share it", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("parallel-reviewers");
      yield* requestReview(parent, "first-reviewer");
      yield* requestReview(parent, "second-reviewer");
      yield* requestReview(parent, "not-a-review", null);
      assert.deepEqual((yield* taskFor(parent, "second-reviewer")).review, {
        part: 1,
        round: 1,
      });
      assert.isUndefined((yield* taskFor(parent, "not-a-review")).review);

      yield* answer(parent, "first-reviewer");
      yield* requestReview(parent, "after-the-answer");
      assert.deepEqual((yield* taskFor(parent, "after-the-answer")).review, {
        part: 1,
        round: 2,
      });
    }),
  );

  it.effect(
    "count a round answered once a reviewer's run completes, before the parent records it",
    () =>
      Effect.gen(function* () {
        const parent = yield* seedLiveParent("answered-in-its-thread");
        yield* requestLocalReview(parent, "reviewer");
        yield* endReviewerRun(parent, "reviewer", 1, "failed");
        yield* requestReview(parent, "retry-after-a-failure");
        assert.deepEqual((yield* taskFor(parent, "retry-after-a-failure")).review, {
          part: 1,
          round: 1,
        });

        yield* endReviewerRun(parent, "reviewer", 2, "completed");
        assert.notEqual((yield* taskFor(parent, "reviewer")).status, "completed");
        yield* requestReview(parent, "after-the-continuation");
        assert.deepEqual((yield* taskFor(parent, "after-the-continuation")).review, {
          part: 1,
          round: 2,
        });
      }),
  );

  it.effect("keep a round answered after the reviewer's thread rolls its answer back", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("answer-rolled-back");
      yield* requestLocalReview(parent, "rolled-back");
      yield* endReviewerRun(parent, "rolled-back", 1, "failed");
      yield* endReviewerRun(parent, "rolled-back", 2, "completed");
      yield* recordCompletedFollowup(parent, "rolled-back");
      yield* endReviewerRun(parent, "rolled-back", 2, "rolled_back");

      yield* requestReview(parent, "after-the-rollback");
      assert.deepEqual((yield* taskFor(parent, "after-the-rollback")).review, {
        part: 1,
        round: 2,
      });
    }),
  );

  it.effect("start a part split off while a round is open, shared by its reviewers", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("split-in-round-one");
      yield* requestReview(parent, "whole-change");
      const newPartReason = "Split the cache migration into its own change.";
      for (const key of ["split", "split-second-reviewer"]) {
        yield* requestReview(parent, key, { newPartReason });
        assert.deepEqual((yield* taskFor(parent, key)).review, {
          part: 2,
          round: 1,
          newPartReason,
        });
      }
      yield* requestReview(parent, "unnamed-reviewer");
      assert.deepEqual((yield* taskFor(parent, "unnamed-reviewer")).review, { part: 2, round: 1 });
      yield* requestReview(parent, "another-split", { newPartReason: "Split the decoder fix." });
      assert.deepInclude((yield* taskFor(parent, "another-split")).review, { part: 3, round: 1 });
    }),
  );
});

it.effect("keeps the review count of a parent thread across a server restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "review-rounds-" });
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite")).pipe(
      Layer.provide(NodeServices.layer),
    );

    const parent = yield* Effect.gen(function* () {
      const seeded = yield* seedLiveParent("review-restart");
      yield* reviewThreeRounds(seeded);
      return seeded;
    }).pipe(Effect.provide(layerFor(database)));

    const refused = yield* requestReview(parent, "round-4").pipe(
      Effect.flip,
      Effect.provide(layerFor(database)),
    );
    assert.equal(refused._tag, "OrchestratorReviewRoundLimitError");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("drops a client's claim to have pinned a reviewer's checkout", () => {
  const decoded = decodeCommand({
    type: "delegated_task.request",
    createdBy: "user",
    creationSource: "web",
    commandId: "command:forged-review",
    parentThreadId: "thread:parent",
    parentRunId: "run:parent",
    parentNodeId: "node:parent",
    task: "Review it.",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    review: { head: HEAD, subject },
    reviewEvidence: { subject },
  });
  assert.notProperty(decoded, "reviewEvidence");
  assert.deepEqual(decoded.type === "delegated_task.request" ? decoded.review : null, {
    head: HEAD,
  });
});
