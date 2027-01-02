import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  DELEGATED_REVIEW_ROUND_LIMIT,
  OrchestrationV2Command,
  type OrchestrationV2DelegatedReviewRequest,
  type OrchestrationV2ReviewSubject,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeSubagentConversationArtifacts } from "@t3tools/provider-core/server/subagentProjection";
import { limitRecoveryDeclined } from "@t3tools/shared/orchestrationV2ThreadError";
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
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceGuard from "../workspace/WorkspaceGuardService.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  approvedLastRound,
  placeReviewRound,
  REVIEW_VERDICT_SCHEMA,
  reviewRecordOf,
} from "./reviewRecord.ts";
import { checkOutput, rejectionText } from "./runOutput.ts";
import { seedLiveParent as seedLiveParentThread } from "./testkit/LiveParentThread.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

// Reviews share a round history by work item, falling back to the parent for unkeyed reviews.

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
  item?: { readonly workKey: string; readonly capExemption?: "broken_main" | "incident" },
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
      remoteChild: item
        ? { ...remoteChild, threadId: ThreadId.make(`thread:reviewer:${key}`) }
        : remoteChild,
      ...item,
      ...(review === null ? {} : { review }),
    }),
  );

/** A reviewer in this environment, with a thread of its own. */
const requestLocalReview = (
  parent: Parent,
  key: string,
  subject?: OrchestrationV2ReviewSubject,
  reviewRebase?: { readonly approvedHead: string; readonly head: string },
  work?: { readonly workKey?: string; readonly title?: string; readonly completionWake?: "always" },
) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "delegated_task.request",
      ...work,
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
      review:
        subject === undefined
          ? {}
          : {
              head: subject.head,
              ...(subject.path === undefined ? {} : { worktree: subject.path }),
            },
      ...(subject === undefined ? {} : { reviewEvidence: { subject } }),
      ...(reviewRebase === undefined ? {} : { reviewRebase }),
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
  status: "running" | "completed" | "failed" | "interrupted" | "rolled_back" | "cancelled",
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
    const commandId = CommandId.make(`command:reviewer-run:${key}:${ordinal}:${status}`);
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.writeWithEffects({
        commandId,
        effects:
          status === "cancelled"
            ? [
                {
                  id: `effect:restart-continuation:${run.id}`,
                  commandId,
                  threadId,
                  request: { type: "provider-runtime.continue", sourceRunId: run.id },
                },
              ]
            : [],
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

const APPROVED_HEAD = "3".repeat(40);
const REBASED_HEAD = "4".repeat(40);
/** `APPROVED_HEAD` rebased onto a later base. */
const rebased = { ...subject, head: REBASED_HEAD, base: "e".repeat(40) };
/** What the delegate tool passes once git shows `head` is `APPROVED_HEAD` rebased. */
const rebaseOf = (head: string) => ({ approvedHead: APPROVED_HEAD, head });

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

/** What a local reviewer's `t3_submit_output` call leaves on one of its runs. */
const submitOutput = (
  parent: Parent,
  key: string,
  value: Readonly<Record<string, string>>,
  ordinal = 1,
) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      Effect.gen(function* () {
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const run = runs.find((candidate) => candidate.ordinal === ordinal)!;
        yield* orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make(`command:submit-output:${key}`),
          threadId,
          runId: run.id,
          attemptId: run.activeAttemptId,
          value,
        });
      }),
    );
  });

/** A local reviewer's first run ends, then takes a result, before the parent reads either. */
const completeThenSubmit = (parent: Parent, key: string, value: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const { runs } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    );
    const run = runs[0]!;
    const now = yield* DateTime.now;
    const place = {
      threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
    };
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:complete-then-submit:${key}`),
        events: [
          {
            ...place,
            id: EventId.make(`event:complete-then-submit:${key}`),
            type: "run.updated",
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
          {
            ...place,
            id: EventId.make(`event:submit-after-complete:${key}`),
            type: "run.output-submitted",
            payload: { runId: run.id, output: { value, submittedAt: DateTime.formatIso(now) } },
          },
        ],
      }),
    );
  });

/** A second attempt of a local reviewer's first run, as a restart or a refused start opens one. */
const openSecondAttempt = (
  parent: Parent,
  key: string,
  reason: "provider_recovery" | "retry" = "provider_recovery",
) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const { runs, attempts } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    );
    const run = runs[0]!;
    const first = attempts.find((attempt) => attempt.id === run.activeAttemptId)!;
    const id = RunAttemptId.make(`attempt:restarted:${key}`);
    const place = {
      threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: yield* DateTime.now,
    };
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:restart-attempt:${key}`),
        events: [
          {
            ...place,
            id: EventId.make(`event:restart-attempt:${key}`),
            type: "run-attempt.created",
            payload: { ...first, id, attemptOrdinal: first.attemptOrdinal + 1, reason },
          },
          {
            ...place,
            id: EventId.make(`event:restart-run:${key}`),
            type: "run.updated",
            payload: { ...run, activeAttemptId: id },
          },
        ],
      }),
    );
  });

/** A question a local reviewer asked during its run, and the answer it got. */
const answerQuestion = (parent: Parent, key: string, text: string) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const { runs } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    );
    const run = runs[0]!;
    const now = yield* DateTime.now;
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:answer-question:${key}`),
        events: [
          {
            id: EventId.make(`event:answer-question:${key}`),
            type: "runtime-request.updated",
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId!,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make(`request:${key}`),
              nodeId: run.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "resolved",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: now,
              answers: { question: text },
            },
          },
        ],
      }),
    );
  });

const assertUnrecorded = (parent: Parent, key: string, head: string, reason = "unverified_turn") =>
  Effect.gen(function* () {
    yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);
    const task = yield* taskFor(parent, key);
    assert.equal(task.status, "completed");
    assert.isUndefined(task.review?.outcome);
    assert.equal(task.review?.unrecorded?.reason, reason);
    const records = yield* recordsFor(parent, { head });
    assert.deepInclude(
      records.find((record) => record.taskId === task.id),
      {
        verdict: null,
        reviewer: null,
        unrecorded: task.review?.unrecorded,
      },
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
    if (answered.verdict !== undefined) {
      yield* submitOutput(parent, key, { verdict: answered.verdict });
    }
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

/** One more message sent to a local reviewer's thread, by the server, an agent or a person. */
const messageReviewer = (
  parent: Parent,
  key: string,
  from: "server" | "provider" | "agent" | "person",
  dispatchMode: "start_immediately" | "queue_after_active",
  options: { readonly key?: string } = {},
) =>
  Effect.gen(function* () {
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const messageKey = options.key ?? key;
    return yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
      Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          ...(from === "person"
            ? { createdBy: "user" as const, creationSource: "web" as const }
            : {
                createdBy: "agent" as const,
                creationSource: from === "agent" ? ("mcp" as const) : from,
              }),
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

/** Stops a local reviewer's first run on its provider's usage limit, or leaves it paused there. */
const limitReviewer = (parent: Parent, key: string, stop: "failed" | "paused") =>
  Effect.gen(function* () {
    yield* endReviewerRun(parent, key, 1, "running");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = (yield* taskFor(parent, key)).childThreadId!;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    const id = TurnItemId.make(`item:usage-limit:${key}`);
    yield* EventSink.EventSinkV2.use((sink) =>
      sink.write({
        commandId: CommandId.make(`command:usage-limit:${key}`),
        events: [
          {
            id: EventId.make(`event:usage-limit:${key}`),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id,
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: stop === "paused" ? "running" : "failed",
              title: "Usage limit",
              startedAt: now,
              completedAt: stop === "paused" ? null : now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                code: "usage_limit",
                message: "Usage limit reached",
                retryable: true,
                resetAt: DateTime.formatIso(DateTime.add(now, { hours: 4 })),
              },
            },
          },
          ...(stop === "paused"
            ? [
                {
                  id: EventId.make(`event:paused-turn:${key}`),
                  type: "provider-turn.updated" as const,
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    id: ProviderTurnId.make(`provider-turn:paused:${key}`),
                    providerThreadId: run.providerThreadId!,
                    nodeId: run.rootNodeId!,
                    runAttemptId: run.activeAttemptId!,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: "running" as const,
                    startedAt: now,
                    completedAt: null,
                  },
                },
              ]
            : []),
        ],
      }),
    );
    if (stop === "failed") yield* endReviewerRun(parent, key, 1, "failed");
    return { threadId, run };
  });

const reviewerRuns = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.getThreadProjection(threadId),
  ).pipe(Effect.map(({ runs }) => runs.map(({ ordinal, status }) => ({ ordinal, status }))));

const seedLiveParent = (name: string) => seedLiveParentThread({ name, driver, modelSelection });

const reviewService = (
  reviewCheckoutProblem: WorkspaceGuard.WorkspaceGuard["Service"]["reviewCheckoutProblem"],
) =>
  ThreadManagementService.ThreadManagementService.pipe(
    Effect.provide(
      ThreadManagementService.layerWithLegacyImporter.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
            ensureTranscript: () =>
              Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
          }),
        ),
        Layer.provide(Layer.mock(WorkspaceGuard.WorkspaceGuard)({ reviewCheckoutProblem })),
      ),
    ),
  );

/** A pinned review of `head` that ends with `verdict`. */
const pinnedRound = (parent: Parent, key: string, head: string, verdict: string) =>
  Effect.gen(function* () {
    yield* requestLocalReview(parent, key, { ...subject, head });
    yield* finishLocalReview(parent, key, { verdict });
  });

/**
 * Pinned rounds 1 to 3 of the first part; round 3 ends with `verdict` on `APPROVED_HEAD`.
 * Keys start with `test`: the tests of one layer share command ids.
 */
const pinnedThreeRounds = (parent: Parent, test: string, verdict = "approved") =>
  Effect.gen(function* () {
    for (const round of [1, 2]) {
      yield* pinnedRound(
        parent,
        `${test}:pinned-${round}`,
        String(round).repeat(40),
        "changes_required",
      );
    }
    yield* pinnedRound(parent, `${test}:pinned-3`, APPROVED_HEAD, verdict);
    assert.deepInclude((yield* taskFor(parent, `${test}:pinned-3`)).review, { part: 1, round: 3 });
  });

it.layer(layerFor(SqlitePersistence.layerMemory))("delegated review rounds", (it) => {
  it.effect("keep each item's rounds separate while another item awaits a verdict", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-interleaved");
      const start = (key: string, workKey: string) =>
        requestLocalReview(parent, key, undefined, undefined, { workKey });
      for (const [key, item] of [
        ["first-a", "AB#23315"],
        ["second-a", "AB#23315"],
        ["first-b", "AB#23527"],
      ] as const) {
        yield* start(key, item);
        yield* finishLocalReview(parent, key, {});
      }

      const next = yield* Effect.result(start("first-c", "AB#23462"));
      assert.equal(next._tag, "Success", "the third item still has its first round");
      assert.deepInclude((yield* taskFor(parent, "first-c")).review, { part: 1, round: 1 });
      yield* start("second-b", "AB#23527");
      assert.deepInclude((yield* taskFor(parent, "second-b")).review, { part: 1, round: 2 });
    }),
  );

  it.effect("preserve the item limit when a different coordinator continues the review", () =>
    Effect.gen(function* () {
      const first = yield* seedLiveParent("first-coordinator");
      const second = yield* seedLiveParent("next-coordinator");
      const start = (parent: Parent, key: string) =>
        requestLocalReview(parent, key, undefined, undefined, {
          title: "Review AB#9421",
        });
      for (const key of ["switch-1", "switch-2", "switch-3"]) {
        yield* start(first, key);
        yield* finishLocalReview(first, key, {});
      }

      const next = yield* Effect.result(start(second, "switch-4"));
      assert.equal(next._tag, "Failure", "a new coordinator cannot reset the item's limit");
      if (next._tag === "Failure")
        assert.equal(next.failure._tag, "OrchestratorReviewRoundLimitError");
    }),
  );

  it.effect("keep a rebase in round three when another item already approved round three", () =>
    Effect.gen(function* () {
      const first = yield* seedLiveParent("earlier-reviews");
      const next = yield* seedLiveParent("two-approvals");
      yield* pinnedRound(first, "initial AB#23167", HEAD, "changes_required");
      const approvedHead = "6".repeat(40);
      yield* pinnedRound(first, "approved AB#23167", approvedHead, "approved");
      yield* pinnedThreeRounds(next, "approved AB#20557");

      const key = "rebase AB#23167";
      const head = "7".repeat(40);
      const result = yield* Effect.result(
        requestLocalReview(next, key, { ...rebased, head }, { approvedHead, head }),
      );
      assert.equal(result._tag, "Success", "the other item's approval cannot block this rebase");
      assert.deepInclude((yield* taskFor(next, key)).review, { part: 1, round: 3, head });
      yield* requestLocalReview(next, "rebase AB#20557", rebased, rebaseOf(REBASED_HEAD));
      assert.deepInclude((yield* taskFor(next, "rebase AB#20557")).review, { part: 1, round: 4 });
    }),
  );

  it.effect("use the one rebase review across coordinators, even with another item's veto", () =>
    Effect.gen(function* () {
      const first = yield* seedLiveParent("approved-item");
      const second = yield* seedLiveParent("rebased-item");
      yield* pinnedThreeRounds(first, "change AB#105");
      yield* pinnedThreeRounds(second, "change AB#106", "changes_required");
      const key = "rebased AB#105";
      yield* requestLocalReview(second, key, rebased, rebaseOf(REBASED_HEAD));
      assert.deepInclude((yield* taskFor(second, key)).review, { part: 1, round: 4 });
      yield* finishLocalReview(second, key, { verdict: "approved" });
      const again = yield* requestLocalReview(
        first,
        "again AB#105",
        rebased,
        rebaseOf(REBASED_HEAD),
      ).pipe(Effect.flip);
      assert.deepInclude(again, { workKey: "AB#105", rounds: 4, rebaseRefusal: "used" });
      const veto = yield* requestLocalReview(
        first,
        "veto AB#106",
        rebased,
        rebaseOf(REBASED_HEAD),
      ).pipe(Effect.flip);
      assert.deepInclude(veto, { workKey: "AB#106", rounds: 3, rebaseRefusal: "not_approved" });
    }),
  );

  it.effect("charge linked and local reviews to the same item and keep a split local to it", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("linked-item");
      const other = yield* seedLiveParent("local-item");
      const item = { workKey: "AB#101" };
      yield* requestReview(parent, "linked-first", {}, item);
      yield* answer(parent, "linked-first");
      yield* requestLocalReview(other, "local-second", undefined, undefined, item);
      assert.deepInclude((yield* taskFor(other, "local-second")).review, { part: 1, round: 2 });
      yield* requestReview(parent, "linked-split", { newPartReason: "Split the migration." }, item);
      assert.deepInclude((yield* taskFor(parent, "linked-split")).review, { part: 2, round: 1 });
      yield* requestReview(parent, "without-item");
      assert.deepEqual((yield* taskFor(parent, "without-item")).review, { part: 1, round: 1 });
    }),
  );

  it.effect("serialize the last delegate across parents and exempt only explicit emergencies", () =>
    Effect.gen(function* () {
      const first = yield* seedLiveParent("ceiling-one");
      const second = yield* seedLiveParent("ceiling-two");
      const item = { workKey: "AB#102" };
      for (let index = 0; index < 11; index++) {
        yield* requestReview(first, `ceiling-${index}`, null, item);
      }
      const racing = yield* Effect.all(
        [
          Effect.result(requestReview(first, "ceiling-a", {}, item)),
          Effect.result(requestReview(second, "ceiling-b", {}, item)),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(racing.map((r) => r._tag).sort(), ["Failure", "Success"]);
      const replan = (capExemption?: "broken_main") =>
        requestReview(
          first,
          "ceiling-replan",
          { newPartReason: "Split it." },
          {
            ...item,
            ...(capExemption ? { capExemption } : {}),
          },
        );
      const refused = yield* replan().pipe(Effect.flip);
      assert.include(
        userFacingDispatchErrorMessage(refused) ?? "",
        "AB#102 already started 12 delegates. Re-plan",
      );
      const exempt = yield* Effect.result(replan("broken_main"));
      assert.equal(exempt._tag, "Success", "an exempt retry must reconsider the delegate limit");
      assert.instanceOf(refused, Orchestrator.OrchestratorItemDelegateLimitError);
      assert.isTrue((yield* replan("broken_main")).replayed);
      yield* requestReview(second, "ceiling-other", null, { workKey: "AB#103" });
    }),
  );

  it.effect(
    "excludes local pre-start failures from the 12-delegate cap while keeping held, cancelled, and post-start failures counted",
    () =>
      Effect.gen(function* () {
        const parent = yield* seedLiveParent("local-limit");
        const requestLocal = (
          key: string,
          workKey: string,
          extra?: {
            readonly holdForRepoCap?: true;
            readonly workspaceStrategy?: { readonly type: "worktree"; readonly baseRef: string };
          },
        ) =>
          Orchestrator.OrchestratorV2.use((orchestrator) =>
            orchestrator.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:local:${key}`),
              parentThreadId: parent.threadId,
              parentRunId: parent.runId,
              parentNodeId: parent.rootNodeId,
              task: `Local task (${key}) for ${workKey}.`,
              workKey,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              ...extra,
            }),
          );
        const taskByKey = (key: string) =>
          Orchestrator.OrchestratorV2.use((orchestrator) =>
            orchestrator
              .getThreadProjection(parent.threadId)
              .pipe(
                Effect.map((projection) =>
                  projection.subagents.find((row) => row.prompt.includes(`(${key})`)),
                ),
              ),
          );

        // Item 1: 10 real local starts + 2 local pre-start failures leave 2 slots free.
        for (let index = 1; index <= 10; index += 1) {
          yield* requestLocal(`prestart-ok-${index}`, "AB#24858");
        }
        // Failure 1: workspace preparation failure with allocated child thread & run (startedAt: null).
        yield* requestLocal("prestart-prep-fail", "AB#24858", {
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        });
        const prepTask = (yield* taskByKey("prestart-prep-fail"))!;
        const prepChild = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.getThreadProjection(prepTask.childThreadId!),
        );
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "prepared-run.fail",
            commandId: CommandId.make("command:prep-fail:prestart-prep-fail"),
            threadId: prepTask.childThreadId!,
            runId: prepChild.runs[0]!.id,
            failure: {
              class: "transport_error",
              message: "The worktree volume is full.",
              code: null,
              retryable: false,
            },
          }),
        );
        // Failure 2: local run fails before provider execution starts (startedAt: null, zero turns).
        yield* requestLocal("prestart-unstarted-fail", "AB#24858");
        const unstartedTask = (yield* taskByKey("prestart-unstarted-fail"))!;
        const unstartedChild = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.getThreadProjection(unstartedTask.childThreadId!),
        );
        const now = yield* DateTime.now;
        yield* EventSink.EventSinkV2.use((sink) =>
          sink.write({
            commandId: CommandId.make("command:fail:prestart-unstarted-fail"),
            events: [
              {
                id: EventId.make("event:fail:prestart-unstarted-fail"),
                type: "run.updated",
                threadId: unstartedTask.childThreadId!,
                runId: unstartedChild.runs[0]!.id,
                occurredAt: now,
                payload: {
                  ...unstartedChild.runs[0]!,
                  status: "failed",
                  startedAt: null,
                  completedAt: now,
                },
              },
            ],
          }),
        );
        yield* Orchestrator.OrchestratorV2.use(
          (orchestrator) => orchestrator.recoverDelegatedTasks,
        );
        assert.equal((yield* taskByKey("prestart-prep-fail"))?.status, "failed");
        assert.equal((yield* taskByKey("prestart-prep-fail"))?.refusedBeforeStart, true);
        assert.equal((yield* taskByKey("prestart-unstarted-fail"))?.status, "failed");
        assert.equal((yield* taskByKey("prestart-unstarted-fail"))?.refusedBeforeStart, true);

        // Starts 11 and 12 succeed; start 13 hits the 12-delegate cap.
        // Also verify a follow-up message to the pre-start-failed child clears refusedBeforeStart.
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("command:followup:prestart-unstarted-fail"),
            threadId: unstartedTask.childThreadId!,
            messageId: MessageId.make("message:followup:prestart-unstarted-fail"),
            text: "Follow-up after pre-start failure.",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
          }),
        );
        const followupTasks = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator
            .getThreadProjection(parent.threadId)
            .pipe(
              Effect.map((projection) =>
                projection.subagents.filter(
                  (row) =>
                    row.childThreadId === unstartedTask.childThreadId &&
                    row.id !== unstartedTask.id,
                ),
              ),
            ),
        );
        assert.equal(followupTasks.length, 1);
        assert.isUndefined(followupTasks[0]!.refusedBeforeStart);

        yield* requestLocal("prestart-ok-11", "AB#24858");
        yield* requestLocal("prestart-ok-12", "AB#24858");
        const capped1 = yield* requestLocal("prestart-ok-13", "AB#24858").pipe(Effect.flip);
        assert.instanceOf(capped1, Orchestrator.OrchestratorItemDelegateLimitError);

        // Item 2: 9 real local starts + 1 held task + 1 post-start failure + 1 cancelled unstarted = 12 counted.
        for (let index = 1; index <= 9; index += 1) {
          yield* requestLocal(`counted-ok-${index}`, "AB#24859");
        }
        // #10: held task (queued for repo cap).
        yield* requestLocal("counted-held", "AB#24859", { holdForRepoCap: true });
        // #11: post-start failure (startedAt set, provider turn delivered).
        yield* requestLocal("counted-post-start", "AB#24859");
        const postStartTask = (yield* taskByKey("counted-post-start"))!;
        const postStartChild = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.getThreadProjection(postStartTask.childThreadId!),
        );
        const postStartRun = postStartChild.runs[0]!;
        const postStartAttemptId = RunAttemptId.make("attempt:counted-post-start");
        const postStartTurnId = ProviderTurnId.make("provider-turn:counted-post-start");
        yield* EventSink.EventSinkV2.use((sink) =>
          sink.write({
            commandId: CommandId.make("command:fail:counted-post-start"),
            events: [
              {
                id: EventId.make("event:pturn:counted-post-start"),
                type: "provider-turn.updated",
                threadId: postStartTask.childThreadId!,
                runId: postStartRun.id,
                nodeId: postStartRun.rootNodeId!,
                driver,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: postStartTurnId,
                  providerThreadId: postStartRun.providerThreadId!,
                  nodeId: postStartRun.rootNodeId!,
                  runAttemptId: postStartAttemptId,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "failed",
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make("event:run:counted-post-start"),
                type: "run.updated",
                threadId: postStartTask.childThreadId!,
                runId: postStartRun.id,
                occurredAt: now,
                payload: {
                  ...postStartRun,
                  activeAttemptId: postStartAttemptId,
                  status: "failed",
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          }),
        );
        // #12: cancelled before provider start (status: "cancelled", startedAt: null) stays counted.
        yield* requestLocal("counted-cancelled", "AB#24859");
        const cancelledTask = (yield* taskByKey("counted-cancelled"))!;
        const cancelledChild = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.getThreadProjection(cancelledTask.childThreadId!),
        );
        yield* EventSink.EventSinkV2.use((sink) =>
          sink.write({
            commandId: CommandId.make("command:cancel:counted-cancelled"),
            events: [
              {
                id: EventId.make("event:cancel:counted-cancelled"),
                type: "run.updated",
                threadId: cancelledTask.childThreadId!,
                runId: cancelledChild.runs[0]!.id,
                occurredAt: now,
                payload: {
                  ...cancelledChild.runs[0]!,
                  status: "cancelled",
                  startedAt: null,
                  completedAt: now,
                },
              },
            ],
          }),
        );
        yield* Orchestrator.OrchestratorV2.use(
          (orchestrator) => orchestrator.recoverDelegatedTasks,
        );

        // #13 must fail with OrchestratorItemDelegateLimitError.
        assert.isUndefined((yield* taskByKey("counted-held"))?.refusedBeforeStart);
        assert.isUndefined((yield* taskByKey("counted-post-start"))?.refusedBeforeStart);
        assert.isUndefined((yield* taskByKey("counted-cancelled"))?.refusedBeforeStart);
        const capped2 = yield* requestLocal("counted-over-limit", "AB#24859").pipe(Effect.flip);
        assert.instanceOf(capped2, Orchestrator.OrchestratorItemDelegateLimitError);
      }),
  );

  it.effect(
    "enforces refusedBeforeStart invariants on remote completion and confirm-unstarted commands",
    () =>
      Effect.gen(function* () {
        const parent = yield* seedLiveParent("remote-invariants");
        // A remote task with an attached runId ignores refusedBeforeStart: true.
        yield* requestReview(parent, "with-run", null, { workKey: "AB#24861" });
        const withRun = yield* taskFor(parent, "with-run");
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.attach-run",
            commandId: CommandId.make("command:attach-run:with-run"),
            parentThreadId: parent.threadId,
            taskId: withRun.id,
            runId: RunId.make("run:remote:with-run"),
          }),
        );
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("command:complete:with-run"),
            parentThreadId: parent.threadId,
            taskId: withRun.id,
            status: "failed",
            result: "Failed after start",
            stoppedThere: "stopped",
            refusedBeforeStart: true,
          }),
        );
        assert.isUndefined((yield* taskFor(parent, "with-run")).refusedBeforeStart);

        // A remote task completed without stoppedThere: "stopped" ignores refusedBeforeStart: true.
        yield* requestReview(parent, "uncertain", null, { workKey: "AB#24861" });
        const uncertain = yield* taskFor(parent, "uncertain");
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("command:complete:uncertain"),
            parentThreadId: parent.threadId,
            taskId: uncertain.id,
            status: "failed",
            result: "Remote status uncertain.",
            refusedBeforeStart: true,
          }),
        );
        assert.isUndefined((yield* taskFor(parent, "uncertain")).refusedBeforeStart);

        // confirm-unstarted is a no-op when stoppedThere is not true or runId is set.
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.confirm-unstarted",
            commandId: CommandId.make("command:confirm:uncertain"),
            parentThreadId: parent.threadId,
            taskId: uncertain.id,
          }),
        );
        assert.isUndefined((yield* taskFor(parent, "uncertain")).refusedBeforeStart);
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.confirm-unstarted",
            commandId: CommandId.make("command:confirm:with-run"),
            parentThreadId: parent.threadId,
            taskId: withRun.id,
          }),
        );
        assert.isUndefined((yield* taskFor(parent, "with-run")).refusedBeforeStart);

        // A legacy failed remote task with stoppedThere: true and no runId CAN be confirmed.
        yield* requestReview(parent, "legacy-refused", null, { workKey: "AB#24861" });
        const legacyRefused = yield* taskFor(parent, "legacy-refused");
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("command:complete:legacy-refused"),
            parentThreadId: parent.threadId,
            taskId: legacyRefused.id,
            status: "failed",
            result: "The task could not be started in Box: disk_full",
            stoppedThere: "stopped",
          }),
        );
        assert.isUndefined((yield* taskFor(parent, "legacy-refused")).refusedBeforeStart);
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.confirm-unstarted",
            commandId: CommandId.make("command:confirm:legacy-refused"),
            parentThreadId: parent.threadId,
            taskId: legacyRefused.id,
          }),
        );
        assert.equal((yield* taskFor(parent, "legacy-refused")).refusedBeforeStart, true);
      }),
  );

  it.effect("start rounds 1 to 3, refuse round 4, and start a re-planned part at round 1", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-limit");
      yield* reviewThreeRounds(parent);

      const refused = yield* requestReview(parent, "round-4").pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorReviewRoundLimitError");
      // Unpinned reviewers record no verdict, so no rebase review may follow either.
      assert.deepInclude(refused, { part: 1, rounds: 3, rebaseRefusal: "not_approved" });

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

  it.effect("admit one rebase review after round 3 approved, recorded for the rebased commit", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("rebase-review");
      yield* pinnedThreeRounds(parent, "rebase-review");

      yield* requestLocalReview(parent, "rebase-review:rebase", rebased, rebaseOf(REBASED_HEAD));
      assert.deepInclude((yield* taskFor(parent, "rebase-review:rebase")).review, {
        part: 1,
        round: 4,
        head: REBASED_HEAD,
      });
      yield* finishLocalReview(parent, "rebase-review:rebase", { verdict: "approved" });
      assert.deepInclude((yield* recordsFor(parent, { head: REBASED_HEAD }))[0], {
        part: 1,
        round: 4,
        verdict: "approved",
      });

      const otherHead = "5".repeat(40);
      for (const [key, reviewed, rebase] of [
        ["rebase-review:rebase-again", rebased, rebaseOf(REBASED_HEAD)],
        ["rebase-review:rebase-another", { ...rebased, head: otherHead }, rebaseOf(otherHead)],
        ["rebase-review:ordinary", rebased, undefined],
      ] as const) {
        const refused = yield* requestLocalReview(parent, key, reviewed, rebase).pipe(Effect.flip);
        assert.deepInclude(refused, {
          _tag: "OrchestratorReviewRoundLimitError",
          part: 1,
          rounds: 4,
          rebaseRefusal: "used",
          approvedHead: APPROVED_HEAD,
        });
      }
    }),
  );

  it.effect("refuse a fourth review the server did not verify as the approved commit rebased", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("rebase-unverified");
      yield* pinnedThreeRounds(parent, "rebase-unverified");
      for (const [key, reviewed, rebase] of [
        ["rebase-unverified:ordinary", rebased, undefined],
        [
          "rebase-unverified:other-approval",
          rebased,
          { approvedHead: "9".repeat(40), head: REBASED_HEAD },
        ],
        ["rebase-unverified:other-commit", rebased, rebaseOf("5".repeat(40))],
        [
          "rebase-unverified:unchanged-commit",
          { ...subject, head: APPROVED_HEAD },
          rebaseOf(APPROVED_HEAD),
        ],
      ] as const) {
        const refused = yield* requestLocalReview(parent, key, reviewed, rebase).pipe(Effect.flip);
        assert.deepInclude(refused, {
          part: 1,
          rounds: 3,
          rebaseRefusal: "unverified",
          approvedHead: APPROVED_HEAD,
        });
      }

      // Even when reviewRebase is present, Orchestrator requires pinned reviewEvidence that can record a verdict.
      const unpinnedRebase = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
        orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:review:rebase-unverified:no-evidence"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Review the rebase without pinned evidence.",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          review: { head: REBASED_HEAD },
          reviewRebase: rebaseOf(REBASED_HEAD),
        }),
      ).pipe(Effect.flip);
      assert.deepInclude(unpinnedRebase, {
        _tag: "OrchestratorReviewRoundLimitError",
        rounds: 3,
        rebaseRefusal: "unverified",
        approvedHead: APPROVED_HEAD,
      });

      const commandTaskRebase = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
        orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:review:rebase-unverified:slash-command"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "/compact",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          review: { head: REBASED_HEAD },
          reviewEvidence: { subject: rebased },
          reviewRebase: rebaseOf(REBASED_HEAD),
        }),
      ).pipe(Effect.flip);
      assert.deepInclude(commandTaskRebase, {
        _tag: "OrchestratorReviewRoundLimitError",
        rounds: 3,
        rebaseRefusal: "unverified",
        approvedHead: APPROVED_HEAD,
      });

      // A refusal spends nothing, so the verified review still has its slot.
      yield* requestLocalReview(
        parent,
        "rebase-unverified:rebase",
        rebased,
        rebaseOf(REBASED_HEAD),
      );
      assert.deepInclude((yield* taskFor(parent, "rebase-unverified:rebase")).review, { round: 4 });
    }),
  );

  it.effect("refuse a rebase review unless every review of round 3 finished approving it", () =>
    Effect.gen(function* () {
      const changes = yield* seedLiveParent("rebase-after-findings");
      yield* pinnedThreeRounds(changes, "rebase-after-findings", "changes_required");
      const afterFindings = yield* requestLocalReview(
        changes,
        "rebase-after-findings:rebase",
        rebased,
        rebaseOf(REBASED_HEAD),
      ).pipe(Effect.flip);
      assert.deepInclude(afterFindings, { rounds: 3, rebaseRefusal: "not_approved" });
      assert.notProperty(afterFindings, "approvedHead");

      const running = yield* seedLiveParent("rebase-while-reviewing");
      for (const round of [1, 2]) {
        yield* pinnedRound(
          running,
          `rebase-while-reviewing:pinned-${round}`,
          String(round).repeat(40),
          "changes_required",
        );
      }
      yield* requestLocalReview(running, "rebase-while-reviewing:approves", {
        ...subject,
        head: APPROVED_HEAD,
      });
      yield* requestLocalReview(running, "rebase-while-reviewing:still-reviewing", {
        ...subject,
        head: APPROVED_HEAD,
      });
      yield* finishLocalReview(running, "rebase-while-reviewing:approves", { verdict: "approved" });
      assert.deepInclude(
        (yield* taskFor(running, "rebase-while-reviewing:still-reviewing")).review,
        { round: 3 },
      );
      const whileReviewing = yield* requestLocalReview(
        running,
        "rebase-while-reviewing:rebase",
        rebased,
        rebaseOf(REBASED_HEAD),
      ).pipe(Effect.flip);
      assert.deepInclude(whileReviewing, { rounds: 3, rebaseRefusal: "not_approved" });
    }),
  );

  it.effect("let another reviewer join the open rebase review of the same commit only", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("rebase-joined");
      yield* pinnedThreeRounds(parent, "rebase-joined");
      for (const key of ["rebase-joined:rebase", "rebase-joined:rebase-second-reviewer"]) {
        yield* requestLocalReview(parent, key, rebased, rebaseOf(REBASED_HEAD));
        assert.deepInclude((yield* taskFor(parent, key)).review, {
          part: 1,
          round: 4,
          head: REBASED_HEAD,
        });
      }
      // Unpinned or remote retries targeting the open rebase commit report unverified, not used.
      const unpinnedSame = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
        orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:review:rebase-joined:unpinned-same"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Join the rebase review unpinned.",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          review: { head: REBASED_HEAD },
        }),
      ).pipe(Effect.flip);
      assert.deepInclude(unpinnedSame, {
        rounds: 4,
        rebaseRefusal: "unverified",
        approvedHead: APPROVED_HEAD,
      });

      const remoteSame = yield* requestReview(parent, "rebase-joined:remote-same", {
        head: REBASED_HEAD,
      }).pipe(Effect.flip);
      assert.deepInclude(remoteSame, {
        rounds: 4,
        rebaseRefusal: "unverified",
        approvedHead: APPROVED_HEAD,
      });

      const remoteUnpinned = yield* requestReview(parent, "rebase-joined:remote-unpinned").pipe(
        Effect.flip,
      );
      assert.deepInclude(remoteUnpinned, {
        rounds: 4,
        rebaseRefusal: "unverified",
        approvedHead: APPROVED_HEAD,
      });

      const otherHead = "5".repeat(40);
      const refused = yield* requestLocalReview(
        parent,
        "rebase-joined:rebase-another",
        { ...rebased, head: otherHead },
        rebaseOf(otherHead),
      ).pipe(Effect.flip);
      assert.deepInclude(refused, { rounds: 4, rebaseRefusal: "used" });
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

  it.effect("record shared reviews on the requested commits across rounds of the same part", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-target");
      const parentHead = "0".repeat(40);
      const path = "/work/review-target";
      const firstHead = "1".repeat(40);
      const secondHead = "2".repeat(40);
      for (const [round, head] of [
        [1, firstHead],
        [2, secondHead],
      ] as const) {
        const key = `target-${round}`;
        const target = { head, path };
        yield* requestLocalReview(parent, key, target);
        yield* submitOutput(parent, key, { verdict: "approved", head });
        yield* endReviewerRun(parent, key, 1, "completed");
        yield* Orchestrator.OrchestratorV2.use(
          (orchestrator) => orchestrator.recoverDelegatedTasks,
        );

        const [record] = yield* recordsFor(parent, { head });
        assert.deepInclude(record, { part: 1, round, head, verdict: "approved" });
        assert.deepInclude((yield* taskFor(parent, key)).review, { head, worktree: path });
      }
      assert.deepEqual(yield* recordsFor(parent, { head: parentHead }), []);
    }),
  );

  it.effect.each([
    { reason: "target_head_moved", verdict: "approved", detail: "HEAD moved" },
    { reason: "target_dirty", verdict: "blocked", detail: "uncommitted tracked changes" },
  ] as const)(
    "preserve a shared review refusal on the parent for $reason",
    ({ reason, verdict, detail }) =>
      Effect.gen(function* () {
        const parent = yield* seedLiveParent(reason);
        yield* requestLocalReview(parent, reason, { head: HEAD, path: "/work/review-target" });
        const threadId = (yield* taskFor(parent, reason)).childThreadId!;
        yield* endReviewerRun(parent, reason, 1, "running");
        const service = yield* reviewService(() => Effect.succeed(reason));
        const refusal = yield* service
          .submitRunOutput({
            threadId,
            commandId: CommandId.make(`command:refuse:${reason}`),
            json: JSON.stringify({ verdict, head: HEAD }),
          })
          .pipe(Effect.flip);
        yield* reviewerSays(parent, reason, "I could not record my verdict.");
        yield* endReviewerRun(parent, reason, 1, "completed");
        yield* assertUnrecorded(parent, reason, HEAD, reason);
        assert.include(refusal.message, detail);
        assert.include(refusal.message, "No verdict can be recorded");
        assert.include(refusal.message, "final message");
        assert.include((yield* taskFor(parent, reason)).result!, "I could not record my verdict.");
      }),
  );

  it.effect("keep a verified verdict after a refusal, checkout repair and receipt replay", () =>
    Effect.gen(function* () {
      const key = "review-target-restored";
      const parent = yield* seedLiveParent(key);
      yield* requestLocalReview(parent, key, { head: HEAD, path: "/work/review-target" });
      const threadId = (yield* taskFor(parent, key)).childThreadId!;
      yield* endReviewerRun(parent, key, 1, "running");
      let dirty = true;
      const service = yield* reviewService(() => Effect.succeed(dirty ? "target_dirty" : null));
      const input = {
        threadId,
        commandId: CommandId.make("command:review-target-restored"),
        json: JSON.stringify({ verdict: "approved", head: HEAD }),
      };
      yield* service.submitRunOutput(input).pipe(Effect.flip);
      dirty = false;
      const accepted = yield* service.submitRunOutput(input);
      dirty = true;
      assert.deepEqual(yield* service.submitRunOutput(input), accepted);
      yield* finishLocalReview(parent, key, {});
      const [record] = yield* recordsFor(parent, { head: HEAD });
      assert.equal(record?.verdict, "approved");
      assert.isUndefined(record?.unrecorded);
    }),
  );

  it.effect.each(["correction", "wake"])(
    "explain a refused shared verdict on a $0 without replacing the earlier result",
    (scenario) =>
      Effect.gen(function* () {
        const key = `refused-${scenario}`;
        const parent = yield* seedLiveParent(key);
        yield* requestLocalReview(parent, key, { head: HEAD, path: "/work/review-target" });
        const threadId = (yield* taskFor(parent, key)).childThreadId!;
        yield* endReviewerRun(parent, key, 1, "running");
        if (scenario === "correction") {
          yield* submitOutput(parent, key, { verdict: "approved", head: HEAD });
        } else {
          yield* messageReviewer(parent, key, "server", "queue_after_active");
          yield* endReviewerRun(parent, key, 1, "completed");
          yield* endReviewerRun(parent, key, 2, "running");
        }
        const service = yield* reviewService(() => Effect.succeed("target_head_moved"));
        const refusal = yield* service
          .submitRunOutput({
            threadId,
            commandId: CommandId.make(`command:${key}`),
            json: JSON.stringify({ verdict: "blocked", head: HEAD }),
          })
          .pipe(Effect.flip);
        assert.match(refusal.message, /HEAD moved.*No verdict can be recorded.*final message/);
        const { runs } = yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.getThreadRecords(threadId, ["runs"]),
        );
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const receipt = yield* receipts.getByCommandId(
          CommandId.make(`review-target-refused:${runs[0]!.id}`),
        );
        assert.equal(receipt._tag === "Some" && receipt.value.status, "accepted");
        if (scenario === "correction") {
          yield* finishLocalReview(parent, key, {});
          const [record] = yield* recordsFor(parent, { head: HEAD });
          assert.equal(record?.verdict, "approved");
        } else {
          yield* endReviewerRun(parent, key, 2, "completed");
          yield* assertUnrecorded(parent, key, HEAD, "woken");
        }
      }),
  );

  it.effect("reject a targeted review verdict naming a different commit", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-target-mismatch");
      const wrongHead = "d".repeat(40);
      const key = "target-mismatch";
      yield* requestLocalReview(parent, key, { head: HEAD, path: "/work/review-target" });
      const task = yield* taskFor(parent, key);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { runs } = yield* orchestrator.getThreadProjection(task.childThreadId!);
      const wrongVerdict = { verdict: "approved", head: wrongHead };
      const outputSchema = runs[0]!.outputSchema!;
      const checked = yield* checkOutput(outputSchema, JSON.stringify(wrongVerdict));
      assert.equal(checked._tag, "Failure");
      if (checked._tag === "Failure") assert.include(rejectionText(checked.failure), HEAD);

      // Even if a stored result bypassed the submission check, it cannot approve either commit.
      yield* submitOutput(parent, key, wrongVerdict);
      yield* endReviewerRun(parent, key, 1, "completed");
      yield* orchestrator.recoverDelegatedTasks;
      assert.deepEqual(
        (yield* recordsFor(parent, { head: HEAD })).map((r) => r.verdict),
        ["unstated"],
      );
      assert.deepEqual(yield* recordsFor(parent, { head: wrongHead }), []);
    }),
  );

  it.effect.each([
    { wake: "server" as const, head: "8".repeat(40) },
    // As Claude's buffered wake of native background work is projected: a turn the provider was
    // already running when the server checked the checkout.
    { wake: "provider" as const, head: "6".repeat(40) },
  ])("flag a reviewer woken by the $wake without accepting the verdict", ({ wake, head }) =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent(`review-record-woken-${wake}`);
      yield* requestLocalReview(parent, `woken-${wake}`, { head });
      yield* reviewerSays(parent, `woken-${wake}`, "Waiting for the tests.");

      const { run } = yield* messageReviewer(parent, `woken-${wake}`, wake, "queue_after_active");
      assert.equal(run.ordinal, 2);
      assert.isUndefined(run.outputSchema);

      yield* submitOutput(parent, `woken-${wake}`, { verdict: "approved" });
      yield* endReviewerRun(parent, `woken-${wake}`, 1, "completed");
      yield* endReviewerRun(parent, `woken-${wake}`, 2, "running");
      yield* endReviewerRun(parent, `woken-${wake}`, 2, "completed");

      yield* assertUnrecorded(parent, `woken-${wake}`, head, "woken");
    }),
  );

  it.effect("a reviewer's command wake releases the command and reports the missing verdict", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-own-command");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* requestLocalReview(parent, "own-command", subject);
      const threadId = (yield* taskFor(parent, "own-command")).childThreadId!;
      yield* endReviewerRun(parent, "own-command", 1, "running");
      const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      yield* orchestrator.dispatch({
        type: "delegated_task.command.request",
        commandId: CommandId.make("command:review-tests"),
        parentThreadId: threadId,
        parentRunId: run!.id,
        parentNodeId: run!.rootNodeId!,
        driver,
        providerInstanceId: instanceId,
        command: {
          command: "vp test run",
          cwd: "/work",
          logPath: "/output.log",
          timeoutMinutes: 10,
        },
      });
      const [command] = (yield* orchestrator.getThreadProjection(threadId)).subagents;
      yield* endReviewerRun(parent, "own-command", 1, "completed");
      yield* orchestrator.dispatch({
        type: "delegated_task.command.complete",
        commandId: CommandId.make("command:review-tests-ended"),
        parentThreadId: threadId,
        taskId: command!.id,
        status: "completed",
        result: "Tests passed.",
      });
      const [ended] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const delivery = ended!.delegatedCompletion!.delivery!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:review-tests-wake"),
        threadId,
        messageId: delivery.messageId,
        text: "Command finished.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: run!.id,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
      });
      const reviewer = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(reviewer.runs, 1);
      assert.equal(reviewer.subagents[0]?.completionDelivery?.state, "disposed");
      yield* assertUnrecorded(parent, "own-command", HEAD, "woken");
    }),
  );

  it.effect("read a verdict submitted after the reviewer's run completed as no verdict", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-late");
      const head = "2".repeat(40);
      yield* requestLocalReview(parent, "late", { head });
      // Committed together at one instant: only their order says the run had already ended, and
      // the parent reads after both.
      yield* completeThenSubmit(parent, "late", { verdict: "approved" });
      yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);

      assert.deepEqual(
        (yield* recordsFor(parent, { head })).map((record) => record.verdict),
        ["unstated"],
      );
    }),
  );

  it.effect("read a submission with a field the verdict schema lacks as no verdict", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-extra-field");
      const head = "3".repeat(40);
      yield* requestLocalReview(parent, "extra", { head });
      yield* submitOutput(parent, "extra", { verdict: "approved", artifact: "build" });
      yield* endReviewerRun(parent, "extra", 1, "completed");
      yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);

      assert.deepEqual(
        (yield* recordsFor(parent, { head })).map((record) => record.verdict),
        ["unstated"],
      );
    }),
  );

  it.effect("record nothing once a run opens a second attempt, as a held restart does", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-restarted");
      const head = "2".repeat(40);
      yield* requestLocalReview(parent, "restarted", { head });
      yield* submitOutput(parent, "restarted", { verdict: "approved" });
      yield* openSecondAttempt(parent, "restarted");
      yield* endReviewerRun(parent, "restarted", 1, "completed");

      yield* assertUnrecorded(parent, "restarted", head);
    }),
  );

  it.effect("record the verdict of the account that took over a start another one refused", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-rerouted");
      yield* requestLocalReview(parent, "rerouted", subject);
      yield* openSecondAttempt(parent, "rerouted", "retry");
      yield* finishLocalReview(parent, "rerouted", { verdict: "approved" });
      assert.equal((yield* taskFor(parent, "rerouted")).review?.outcome?.verdict, "approved");
    }),
  );

  it.effect("refuse a result checked against an attempt the run has since left", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-output-restarted");
      yield* requestLocalReview(parent, "crossing", { head: "2".repeat(40) });
      const threadId = (yield* taskFor(parent, "crossing")).childThreadId!;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const [observed] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      yield* openSecondAttempt(parent, "crossing");
      yield* orchestrator
        .dispatch({
          type: "run.output.submit",
          commandId: CommandId.make("command:submit-output:crossing"),
          threadId,
          runId: observed!.id,
          attemptId: observed!.activeAttemptId,
          value: { verdict: "approved" },
        })
        .pipe(Effect.flip);

      assert.isUndefined((yield* orchestrator.getThreadProjection(threadId)).runs[0]?.output);
    }),
  );

  it.effect("a restart cuts a pinned review and a fresh reviewer can answer the same round", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-cut");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* requestLocalReview(parent, "cut", subject);
      const threadId = (yield* taskFor(parent, "cut")).childThreadId!;
      yield* reviewerSays(parent, "cut", "Still reviewing.");
      yield* endReviewerRun(parent, "cut", 1, "cancelled");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const sourceRunId = before.runs[0]!.id;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:restart-continuation:${sourceRunId}`),
        messageId: MessageId.make(`message:restart-continuation:${sourceRunId}`),
        threadId,
        createdBy: "agent",
        creationSource: "server",
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        restartContinuationOfRunId: sourceRunId,
      });
      yield* orchestrator.recoverDelegatedTask(threadId, { sourceRunId });
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 1);
      assert.deepEqual(after.messages, before.messages);
      const cut = yield* taskFor(parent, "cut");
      const unrecorded = { reason: "restart", cause: "server" } as const;
      assert.deepInclude(cut.review, { unrecorded });
      assert.deepInclude((yield* recordsFor(parent, { head: HEAD }))[0], {
        taskId: cut.id,
        unrecorded,
      });
      const wake = Orchestrator.delegatedCompletionWakeDetail([cut.id], [cut]);
      assert.include(wake, "restart");
      assert.include(wake, "delegate_task");
      const oversized = Orchestrator.delegatedCompletionWakeDetail(
        [cut.id],
        [{ ...cut, result: "x".repeat(20_000) }],
      );
      assert.include(oversized, "unrecorded");
      assert.include(oversized, "task_status");

      yield* requestLocalReview(parent, "fresh", subject);
      yield* finishLocalReview(parent, "fresh", { verdict: "approved" });
      const fresh = yield* taskFor(parent, "fresh");
      assert.deepInclude(fresh.review, { part: 1, round: 1 });
      assert.equal(fresh.review?.outcome?.verdict, "approved");
    }),
  );

  it.effect("only two server cuts in the same round are free", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-restart-cap");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      for (const key of ["cut-one", "cut-two", "cut-three"]) {
        yield* requestLocalReview(parent, key, subject);
        const task = yield* taskFor(parent, key);
        assert.equal(task.review?.round, 1);
        yield* endReviewerRun(parent, key, 1, "cancelled");
        const child = yield* orchestrator.getThreadProjection(task.childThreadId!);
        yield* orchestrator.recoverDelegatedTask(child.thread.id, {
          sourceRunId: child.runs[0]!.id,
        });
      }
      yield* requestLocalReview(parent, "after-cuts", subject);
      assert.equal((yield* taskFor(parent, "after-cuts")).review?.round, 2);
    }),
  );

  it.effect("a manual continuation never asks for the original review verdict", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-resume-no-schema");
      yield* requestLocalReview(parent, "manual", subject);
      yield* endReviewerRun(parent, "manual", 1, "interrupted");
      const threadId = (yield* taskFor(parent, "manual")).childThreadId!;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.recoverDelegatedTasks;
      const [first] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.isDefined(first!.outputSchema);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:resume-review"),
        messageId: MessageId.make("message:resume-review"),
        threadId,
        createdBy: "user",
        creationSource: "web",
        text: "Continue.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: first!.id,
      });
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(runs, 2);
      assert.isUndefined(runs[1]!.outputSchema);
    }),
  );

  it.effect("record nothing once a wake was queued for the reviewer, even one cancelled", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-unsent");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* requestLocalReview(parent, "unsent", subject);
      const wake = yield* messageReviewer(parent, "unsent", "server", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("command:unsent:cancel"),
        threadId: wake.threadId,
        runId: wake.run.id,
      });
      yield* submitOutput(parent, "unsent", { verdict: "approved" });
      yield* endReviewerRun(parent, "unsent", 1, "completed");

      yield* assertUnrecorded(parent, "unsent", HEAD, "woken");
    }),
  );

  it.effect("leave the round open once the reviewer's task has a second run", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-resumed");
      const head = "5".repeat(40);
      yield* requestLocalReview(parent, "resumed", { head });
      // The next run starts before the first one ends, so the task stays open for it, as it does
      // while a restart continuation is owed.
      yield* endReviewerRun(parent, "resumed", 2, "running");
      yield* endReviewerRun(parent, "resumed", 1, "interrupted");
      yield* submitOutput(parent, "resumed", { verdict: "approved" }, 2);
      yield* endReviewerRun(parent, "resumed", 2, "completed");

      yield* assertUnrecorded(parent, "resumed", head);
      yield* requestLocalReview(parent, "retry", { head });
      assert.deepInclude((yield* taskFor(parent, "retry")).review, { part: 1, round: 1 });
    }),
  );

  it.effect(
    "t3_thread_send and a usage-limit resume into an open review task are refused; the review records its verdict",
    () =>
      Effect.gen(function* () {
        const parent = yield* seedLiveParent("review-sealed");
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const head = "7".repeat(40);
        yield* requestLocalReview(parent, "sealed", { head });
        const { childThreadId } = yield* taskFor(parent, "sealed");
        yield* endReviewerRun(parent, "sealed", 1, "running");
        for (const from of ["agent", "person"] as const) {
          for (const mode of ["start_immediately", "queue_after_active"] as const) {
            const refused = yield* messageReviewer(parent, "sealed", from, mode, {
              key: `sealed:${from}:${mode}`,
            }).pipe(Effect.flip);
            assert.equal(refused._tag, "OrchestratorReviewRunningError");
          }
        }
        yield* finishLocalReview(parent, "sealed", { verdict: "approved" });
        assert.deepEqual(yield* reviewerRuns(childThreadId!), [
          { ordinal: 1, status: "completed" },
        ]);
        assert.equal((yield* taskFor(parent, "sealed")).review?.outcome?.verdict, "approved");
        // The task has its answer, so its thread takes messages again.
        const { run } = yield* messageReviewer(parent, "sealed", "agent", "start_immediately", {
          key: "sealed:afterwards",
        });
        assert.equal(run.ordinal, 2);

        yield* requestLocalReview(parent, "limited", subject);
        const limited = yield* limitReviewer(parent, "limited", "failed");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:limited:reset"),
          messageId: MessageId.make("message:limited:reset"),
          threadId: limited.threadId,
          usageLimitContinuationOfRunId: limited.run.id,
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.deepEqual(yield* reviewerRuns(limited.threadId), [{ ordinal: 1, status: "failed" }]);
        assert.deepEqual((yield* taskFor(parent, "limited")).review?.unrecorded, {
          reason: "failed",
          cause: "unknown",
        });
        // The chat that asked for the review can still continue it on purpose.
        yield* messageReviewer(parent, "limited", "agent", "start_immediately", {
          key: "limited:afterwards",
        });
        assert.lengthOf(yield* reviewerRuns(limited.threadId), 2);
      }),
  );

  it.effect("a paused review stops instead of moving to another account", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-paused");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* requestLocalReview(parent, "paused", subject, undefined, { completionWake: "always" });
      const { threadId, run } = yield* limitReviewer(parent, "paused", "paused");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("limit-failover:paused"),
        messageId: MessageId.make("limit-failover:paused"),
        threadId,
        automaticContinuationOfRunId: run.id,
        expectedHeldAttemptId: run.activeAttemptId!,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "restart_active", targetRunId: run.id },
        createdBy: "user",
        creationSource: "server",
      });
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 1);
      assert.lengthOf(after.attempts, 1);
      const stop = after.turnItems.find((item) => item.type === "run_interrupt_request");
      assert.include(stop?.type === "run_interrupt_request" ? stop.message : "", "review");

      // The provider confirms the stop.
      yield* endReviewerRun(parent, "paused", 1, "interrupted");
      yield* orchestrator.recoverDelegatedTasks;
      const paused = yield* taskFor(parent, "paused");
      assert.equal(paused.status, "interrupted");
      assert.deepEqual(paused.review?.unrecorded, { reason: "interrupted", cause: "unknown" });
      const { runs } = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.deepEqual(
        runs.flatMap((asking) => asking.delegatedCompletion?.delivery?.taskIds ?? []),
        [paused.id],
      );

      // Stopping it costs no round: the next reviewer answers the same one.
      yield* requestLocalReview(parent, "after-pause", subject);
      yield* finishLocalReview(parent, "after-pause", { verdict: "approved" });
      assert.deepInclude((yield* taskFor(parent, "after-pause")).review, { part: 1, round: 1 });
    }),
  );

  it.effect("a review another machine asked for takes no message or automatic resume", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-from-afar");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* requestLocalReview(parent, "from-afar");
      const threadId = (yield* taskFor(parent, "from-afar")).childThreadId!;
      const { thread } = yield* orchestrator.getThreadProjection(threadId);
      const occurredAt = yield* DateTime.now;
      yield* EventSink.EventSinkV2.use((sink) =>
        sink.write({
          commandId: CommandId.make("command:from-afar"),
          events: [
            {
              id: EventId.make("event:from-afar"),
              type: "thread.metadata-updated",
              threadId,
              occurredAt,
              payload: {
                ...thread,
                forkedFrom: null,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                delegatedFrom: {
                  environmentId: remoteChild.environmentId,
                  threadId: parent.threadId,
                  title: "Asks for the review",
                  reviewHead: HEAD,
                },
              },
            },
          ],
        }),
      );
      const message = (key: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(key),
          messageId: MessageId.make(key),
          threadId,
          text: "Also check the docs.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
      const refused = yield* message("from-afar:open").pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorReviewRunningError");

      const { run } = yield* limitReviewer(parent, "from-afar", "failed");
      const resume = (id: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          threadId,
          manualContinuationOfRunId: run.id,
          automaticContinuationOfRunId: run.id,
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        });
      const notResumed = yield* resume("network-resume:from-afar").pipe(Effect.flip);
      assert.deepInclude(notResumed, { _tag: "OrchestratorResumeRefusedError", reason: "review" });
      // A usage-limit failover ends here too, and the thread keeps the refusal as final.
      yield* resume(`limit-failover:${threadId}:${run.id}`);
      const failed = yield* orchestrator.getThreadProjection(threadId);
      assert.isTrue(limitRecoveryDeclined(failed.thread.limitRecovery, run.id));
      assert.deepEqual(yield* reviewerRuns(threadId), [{ ordinal: 1, status: "failed" }]);

      // Its run has ended, so the chat that asked can continue it on purpose.
      yield* message("from-afar:ended");
      assert.lengthOf(yield* reviewerRuns(threadId), 2);
    }),
  );

  it.effect("a person's retry of a review a restart cut before its start keeps the verdict", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-retried");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* requestLocalReview(parent, "retried", subject);
      const threadId = (yield* taskFor(parent, "retried")).childThreadId!;
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* endReviewerRun(parent, "retried", 1, "cancelled");
      const now = yield* DateTime.now;
      yield* EventSink.EventSinkV2.use((sink) =>
        sink.write({
          commandId: CommandId.make("command:retried:notice"),
          events: [
            {
              id: EventId.make("event:retried:notice"),
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`turn-item:run:${run.id}:signal:server-recovery`),
                type: "system_notice",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "completed",
                title: "Server restarted",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                message: "The server restarted.",
              },
            },
          ],
        }),
      );
      yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make("command:retried"),
        threadId,
        runId: run.id,
      });
      const retried = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        retried.attempts.map(({ id }) => id),
        [run.activeAttemptId],
      );
      yield* finishLocalReview(parent, "retried", { verdict: "approved" });
      // The restart's own continuation finds its run done, and the parent stops waiting on it.
      yield* orchestrator.recoverDelegatedTask(threadId, { sourceRunId: run.id });
      assert.equal((yield* taskFor(parent, "retried")).review?.outcome?.verdict, "approved");
    }),
  );

  it.effect("refuse to edit the brief of a review that is still queued", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-queued-brief");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* requestLocalReview(parent, "queued-brief", subject);
      const threadId = (yield* taskFor(parent, "queued-brief")).childThreadId!;
      const { runs, messages } = yield* orchestrator.getThreadProjection(threadId);
      const run = runs[0]!;
      const occurredAt = yield* DateTime.now;
      yield* EventSink.EventSinkV2.use((sink) =>
        sink.write({
          commandId: CommandId.make("command:queue-brief"),
          events: [
            {
              id: EventId.make("event:queue-brief"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt,
              payload: { ...run, status: "queued", startedAt: null },
            },
          ],
        }),
      );
      const refused = yield* orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("command:edit-brief"),
          threadId,
          runId: run.id,
          text: "Review another commit instead.",
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorReviewRunningError");
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).messages, messages);
    }),
  );

  it.effect("an open review's question takes no answer, and dismissing it keeps the verdict", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-question");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* requestLocalReview(parent, "question", subject);
      const threadId = (yield* taskFor(parent, "question")).childThreadId!;
      const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      yield* endReviewerRun(parent, "question", 1, "running");
      const requestId = RuntimeRequestId.make("request:question");
      yield* orchestrator.dispatch({
        type: "user_input_request.record",
        commandId: CommandId.make("command:question:ask"),
        threadId,
        runId: run!.id,
        requestId,
        questions: [{ id: "q1", header: "Docs", question: "Which docs apply?", options: [] }],
      });
      const [question] = (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests;
      yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.use((reactor) =>
        reactor.handle({
          id: EventId.make("event:question:asked"),
          type: "runtime-request.updated",
          threadId,
          runId: run!.id,
          occurredAt: question!.createdAt,
          payload: question!,
        }),
      ).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer));
      const wake = (yield* orchestrator.getThreadProjection(parent.threadId)).messages.at(-1)!;
      assert.include(wake.text, requestId);
      assert.include(wake.text, "task_cancel");
      assert.notInclude(wake.text, "action respond");

      for (const [key, reply] of Object.entries({
        answered: { answers: { q1: "The ADRs." } },
        commented: { decision: "decline" as const, feedback: "Read the ADRs." },
      })) {
        const refused = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`command:question:${key}`),
            threadId,
            requestId,
            ...reply,
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorReviewRunningError", key);
      }
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("command:question:dismiss"),
        threadId,
        requestId,
      });
      yield* finishLocalReview(parent, "question", { verdict: "approved" });
      assert.equal((yield* taskFor(parent, "question")).review?.outcome?.verdict, "approved");
    }),
  );

  it.effect("record nothing once someone answered the reviewer's question", () =>
    Effect.gen(function* () {
      const parent = yield* seedLiveParent("review-record-answered");
      const head = "1".repeat(40);
      yield* requestLocalReview(parent, "answered", { head });
      yield* answerQuestion(parent, "answered", "Approve it.");
      yield* submitOutput(parent, "answered", { verdict: "approved" });
      yield* endReviewerRun(parent, "answered", 1, "completed");

      yield* assertUnrecorded(parent, "answered", head);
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
          const records = yield* recordsFor(asker, { head });
          assert.lengthOf(records, asker === parent ? 1 : 2);
          for (const record of records) assert.isNull(record.verdict);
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
    "count an unpinned round answered once a reviewer's run completes, before the parent records it",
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

it.effect("spends the one rebase review for good across a server restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "rebase-review-" });
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite")).pipe(
      Layer.provide(NodeServices.layer),
    );

    const parent = yield* Effect.gen(function* () {
      const seeded = yield* seedLiveParent("rebase-restart");
      yield* pinnedThreeRounds(seeded, "rebase-restart");
      return seeded;
    }).pipe(Effect.provide(layerFor(database)));
    yield* Effect.gen(function* () {
      yield* requestLocalReview(parent, "rebase", rebased, rebaseOf(REBASED_HEAD));
      assert.deepInclude((yield* taskFor(parent, "rebase")).review, { round: 4 });
      yield* finishLocalReview(parent, "rebase", { verdict: "changes_required" });
    }).pipe(Effect.provide(layerFor(database)));

    const refused = yield* requestLocalReview(
      parent,
      "rebase-again",
      rebased,
      rebaseOf(REBASED_HEAD),
    ).pipe(Effect.flip, Effect.provide(layerFor(database)));
    assert.deepInclude(refused, { rounds: 4, rebaseRefusal: "used" });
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
    reviewRebase: { approvedHead: APPROVED_HEAD, head: HEAD },
  });
  assert.notProperty(decoded, "reviewEvidence");
  assert.notProperty(decoded, "reviewRebase");
  assert.deepEqual(decoded.type === "delegated_task.request" ? decoded.review : null, {
    head: HEAD,
  });
});

it("refuses a reviewer who would join a stored round past the limit", () => {
  const latest = {
    part: 1,
    round: DELEGATED_REVIEW_ROUND_LIMIT + 1,
    newPartReason: null,
    answered: false,
  };

  assert.deepEqual(placeReviewRound(latest, undefined), { refused: latest });
});

it("reads round 3 as approved only when each verdict it recorded approves one commit", () => {
  const reviewer = { driver, providerInstanceId: instanceId, model: "gpt-5.4" };
  const task = (
    reviewSubject: OrchestrationV2ReviewSubject,
    verdict: "approved" | "changes_required" | "unstated",
  ) => ({
    status: "completed" as const,
    review: { part: 1, round: 3, subject: reviewSubject, outcome: { verdict, reviewer } },
  });
  const approved = task({ ...subject, head: APPROVED_HEAD }, "approved");
  const remoteApproved = task({ head: APPROVED_HEAD }, "approved");

  assert.deepInclude(
    approvedLastRound([approved, task({ ...subject, head: APPROVED_HEAD }, "unstated")], 1),
    { head: APPROVED_HEAD, base: subject.base },
  );
  // A remote verdict without base before a local verdict with base still yields the recorded base.
  assert.deepInclude(approvedLastRound([remoteApproved, approved], 1), {
    head: APPROVED_HEAD,
    base: subject.base,
  });
  assert.deepInclude(approvedLastRound([approved, remoteApproved], 1), {
    head: APPROVED_HEAD,
    base: subject.base,
  });
  assert.deepEqual(approvedLastRound([remoteApproved], 1), { head: APPROVED_HEAD });
  // Disagreement between recorded bases fails closed rather than picking one arbitrarily.
  assert.isUndefined(
    approvedLastRound(
      [approved, task({ ...subject, head: APPROVED_HEAD, base: "f".repeat(40) }, "approved")],
      1,
    ),
  );
  assert.isUndefined(
    approvedLastRound([approved, task({ ...subject, head: REBASED_HEAD }, "approved")], 1),
  );
  assert.isUndefined(
    approvedLastRound([approved, task({ ...subject, head: APPROVED_HEAD }, "changes_required")], 1),
  );
  assert.isUndefined(approvedLastRound([task({ ...subject, head: APPROVED_HEAD }, "unstated")], 1));
  assert.isUndefined(approvedLastRound([approved], 2));
});
