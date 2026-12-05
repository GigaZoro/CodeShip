import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2Command,
  type OrchestrationV2DelegatedReviewRequest,
  type OrchestrationV2ReviewSubject,
  type OrchestrationV2Subagent,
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
import { REVIEW_VERDICT_SCHEMA, reviewRecordOf, withReviewOutcome } from "./reviewRecord.ts";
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
  status: "running" | "completed" | "failed" | "interrupted" | "rolled_back",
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
            payload: {
              ...run,
              status,
              startedAt: run.startedAt ?? now,
              completedAt: status === "running" ? null : now,
            },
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

/** What a local reviewer's `t3_submit_output` call leaves on its first run. */
const submitVerdict = (parent: Parent, key: string, verdict: string, ordinal = 1) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      Effect.gen(function* () {
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        yield* orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make(`command:submit-verdict:${key}`),
          threadId,
          runId: runs.find((run) => run.ordinal === ordinal)!.id,
          value: { verdict },
        });
      }),
    );
  });

/** Ends a local reviewer's first run and lets the server record it on the parent. */
const finishLocalReview = (
  parent: Parent,
  key: string,
  answered: { readonly report?: string; readonly verdict?: string },
  status: "completed" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    // The answer lands before the run ends, which is when the server reads it.
    yield* reviewerSays(parent, key, answered.report ?? "Reviewed.");
    if (answered.verdict !== undefined) yield* submitVerdict(parent, key, answered.verdict);
    yield* endReviewerRun(parent, key, 1, status);
    yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);
  });

/** Rewrites the instruction a local reviewer was given, before its run ends. */
const editInstruction = (parent: Parent, key: string) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const { runs, messages } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    );
    const run = runs.at(-1)!;
    const occurredAt = yield* DateTime.now;
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:reviewer-edit:${key}`),
        events: [
          {
            id: EventId.make(`event:reviewer-edit:${key}`),
            type: "message.updated",
            threadId,
            runId: run.id,
            occurredAt,
            payload: {
              ...messages.find((message) => message.id === run.userMessageId)!,
              text: "Review another commit instead.",
            },
          },
        ],
      }),
    );
  });

/** One more message sent to a local reviewer's thread, by the server or by a person. */
const messageReviewer = (
  parent: Parent,
  key: string,
  from: "server" | "provider" | "person",
  dispatchMode: "start_immediately" | "queue_after_active",
  messageKey = key,
) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    return yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          ...(from === "person"
            ? { createdBy: "user" as const, creationSource: "web" as const }
            : { createdBy: "agent" as const, creationSource: from }),
          ...(from === "provider"
            ? {
                notification: {
                  source: { kind: "background_task" as const },
                  outcome: "updated" as const,
                  summary: "Background activity updated",
                },
              }
            : {}),
          commandId: CommandId.make(`command:message-reviewer:${messageKey}`),
          threadId,
          messageId: MessageId.make(`message:message-reviewer:${messageKey}`),
          text: "A command you left running has finished.",
          attachments: [],
          dispatchMode: { type: dispatchMode },
        });
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        return { threadId, run: runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]! };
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
      yield* finishLocalReview(parent, "recorded", {
        report: "One Major defect.",
        verdict: "changes_required",
      });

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

  it.effect.each([
    { wake: "server" as const, head: "8".repeat(40) },
    // As Claude's buffered wake of native background work is projected.
    { wake: "provider" as const, head: "6".repeat(40) },
  ])("ask a reviewer woken by the $wake for the verdict again, and record it", ({ wake, head }) =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent(`review-record-woken-${wake}`);
      yield* requestLocalReview(parent, `woken-${wake}`, { head });
      yield* reviewerSays(parent, `woken-${wake}`, "Waiting for the tests.");

      const { run } = yield* messageReviewer(parent, `woken-${wake}`, wake, "queue_after_active");
      assert.equal(run.ordinal, 2);
      assert.deepEqual(run.outputSchema, REVIEW_VERDICT_SCHEMA);

      yield* endReviewerRun(parent, `woken-${wake}`, 1, "completed");
      yield* endReviewerRun(parent, `woken-${wake}`, 2, "running");
      yield* submitVerdict(parent, `woken-${wake}`, "approved", 2);
      yield* endReviewerRun(parent, `woken-${wake}`, 2, "completed");
      yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);

      assert.deepEqual(
        (yield* recordsFor(parent, { head })).map((record) => record.verdict),
        ["approved"],
      );
    }),
  );

  it.effect("mark the message a recovery worker resumes a reviewer with", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-resumed");
      const head = "5".repeat(40);
      yield* requestLocalReview(parent, "resumed", { head });
      yield* endReviewerRun(parent, "resumed", 1, "interrupted");
      const threadId = (yield* taskFor(parent, "resumed")).childThreadId!;
      const resumed = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
        Effect.gen(function* () {
          const failed = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          // As the network recovery worker signs its resume.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "server",
            commandId: CommandId.make("command:resume-reviewer"),
            threadId,
            messageId: MessageId.make("message:resume-reviewer"),
            manualContinuationOfRunId: failed.id,
            automaticContinuationOfRunId: failed.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          return yield* orchestrator.getThreadProjection(threadId);
        }),
      );
      assert.isTrue(
        resumed.messages.find((message) => message.id === "message:resume-reviewer")
          ?.automaticResume,
      );
    }),
  );

  it.effect("record the verdict when a message queued for the reviewer never reached it", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-unsent");
      const head = "7".repeat(40);
      yield* requestLocalReview(parent, "unsent", { head });
      const { threadId, run } = yield* messageReviewer(
        parent,
        "unsent",
        "person",
        "queue_after_active",
      );
      yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
        orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("command:cancel-unsent"),
          threadId,
          runId: run.id,
        }),
      );
      const wake = yield* messageReviewer(
        parent,
        "unsent",
        "server",
        "queue_after_active",
        "unsent-wake",
      );
      assert.deepEqual(wake.run.outputSchema, REVIEW_VERDICT_SCHEMA);
      yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
        orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("command:cancel-unsent-wake"),
          threadId,
          runId: wake.run.id,
        }),
      );
      const reviewerRuns = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
        orchestrator.getThreadProjection(threadId),
      );
      assert.deepInclude(
        reviewerRuns.runs.find((candidate) => candidate.id === run.id)!,
        {
          status: "cancelled",
          startedAt: null,
        },
      );

      yield* reviewerSays(parent, "unsent", "Reviewed.");
      yield* submitVerdict(parent, "unsent", "approved");
      yield* endReviewerRun(parent, "unsent", 1, "completed");
      yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);

      assert.deepEqual(
        (yield* recordsFor(parent, { head })).map((record) => record.verdict),
        ["approved"],
      );
    }),
  );

  it.effect("read no verdict from a report, and ask only a pinned reviewer to submit one", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-prose");
      const head = "9".repeat(40);
      yield* requestLocalReview(parent, "prose", { head });
      yield* requestLocalReview(parent, "unpinned");
      const asked = (key: string) =>
        Effect.gen(function* () {
          const threadId = (yield* taskFor(parent, key)).childThreadId!;
          const { runs } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
            orchestrator.getThreadProjection(threadId),
          );
          return runs[0]!.outputSchema;
        });
      assert.deepEqual(yield* asked("prose"), REVIEW_VERDICT_SCHEMA);
      assert.isUndefined(yield* asked("unpinned"));

      yield* finishLocalReview(parent, "prose", { report: "Verdict: approved" });

      assert.deepEqual(
        (yield* recordsFor(parent, { head })).map((record) => record.verdict),
        ["unstated"],
      );
    }),
  );

  it.effect(
    "record nothing without a pinned checkout, a completed run and the task's own instruction",
    () =>
      Effect.gen(function* () {
        const parent = yield* seedLiveParent("review-record-none");
        const head = "e".repeat(40);
        const approved = { verdict: "approved" };

        yield* requestLocalReview(parent, "failed-review", { head });
        yield* finishLocalReview(parent, "failed-review", approved, "failed");

        // Its checkout may have held anything, though the request names the same commit.
        yield* requestLocalReview(parent, "shared-checkout");
        yield* finishLocalReview(parent, "shared-checkout", {});

        yield* requestReview(parent, "linked", { head });
        yield* answer(parent, "linked", "Verdict: approved");

        const other = yield* seedLiveParent("review-record-unbound");
        yield* requestLocalReview(other, "steered", { head });
        yield* reviewerSays(other, "steered", "Review another commit instead.", "user");
        yield* finishLocalReview(other, "steered", approved);

        yield* requestLocalReview(other, "edited", { head });
        yield* editInstruction(other, "edited");
        yield* finishLocalReview(other, "edited", approved);

        for (const [asker, keys] of [
          [parent, ["failed-review", "shared-checkout", "linked"]],
          [other, ["steered", "edited"]],
        ] as const) {
          assert.deepEqual(yield* recordsFor(asker, { head }), []);
          for (const key of keys) {
            assert.isUndefined((yield* taskFor(asker, key)).review?.outcome, key);
          }
        }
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

it.effect("keeps a verdict when the server itself resumed the reviewer's failed run", () =>
  Effect.gen(function* () {
    const completedAt = yield* DateTime.now;
    const message = (
      id: string,
      createdBy: "agent" | "user",
      creationSource: "mcp" | "server",
      text: string,
      automaticResume?: true,
    ) => ({
      ...(automaticResume ? { automaticResume } : {}),
      id: MessageId.make(id),
      runId: RunId.make(`run:${id}`),
      createdBy,
      creationSource,
      text,
      attachments: [],
    });
    const outcomeWhen = (automatic: boolean) =>
      withReviewOutcome(
        {
          prompt: "Review the diff.",
          status: "completed",
          completedAt,
          review: { part: 1, round: 1, subject: { head: HEAD } },
        } as unknown as OrchestrationV2Subagent,
        {
          messages: [
            message("task", "agent", "mcp", "Review the diff."),
            // As the network recovery worker signs its resume.
            message(
              "resume",
              "user",
              "server",
              "Continue where you left off.",
              automatic ? true : undefined,
            ),
          ],
          runs: [],
          submitted: { verdict: "approved" },
          reviewer: { driver, providerInstanceId: instanceId, model: "gpt-5.4" },
        },
      ).review?.outcome?.verdict;

    assert.equal(outcomeWhen(true), "approved");
    // The same words relayed for a person, such as an answer, are a further instruction.
    assert.isUndefined(outcomeWhen(false));
  }),
);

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
