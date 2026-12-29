import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { IssueTrackerKind, type ThreadIssueLink } from "@t3tools/contracts/issue";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { fullThread } from "./testkit/fullThread.ts";
import * as ThreadForkService from "./ThreadForkService.ts";

const sourceThreadId = ThreadId.make("thread:fork-snoozed-source");
const targetThreadId = ThreadId.make("thread:fork-awake-target");
const sourceRunId = RunId.make("run:fork-snoozed-source");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
const sourceCreatedAt = DateTime.makeUnsafe("2026-07-24T09:00:00.000Z");
const snoozedAt = DateTime.makeUnsafe("2026-07-24T09:05:00.000Z");
const snoozedUntil = DateTime.makeUnsafe("2026-07-25T09:00:00.000Z");
const forkCreatedAt = DateTime.makeUnsafe("2026-07-24T09:10:00.000Z");

function makeSourceThread(): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: sourceThreadId,
    projectId: ProjectId.make("project:fork-snooze"),
    title: "Snoozed source",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "plan",
    branch: "feature/source",
    worktreePath: "/tmp/source-worktree",
    activeProviderThreadId: ProviderThreadId.make("provider-thread:fork-snoozed-source"),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: sourceThreadId,
    },
    forkedFrom: null,
    createdAt: sourceCreatedAt,
    updatedAt: snoozedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil,
    snoozedAt,
    deletedAt: null,
  };
}

function makeSourceRun(status: OrchestrationV2Run["status"]): OrchestrationV2Run {
  return {
    id: sourceRunId,
    threadId: sourceThreadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: ProviderThreadId.make("provider-thread:fork-snoozed-source"),
    userMessageId: MessageId.make("message:fork-snoozed-source"),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    queuePosition: null,
    requestedAt: sourceCreatedAt,
    startedAt: sourceCreatedAt,
    completedAt: snoozedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeSourceProjection(sourceRun: OrchestrationV2Run): OrchestrationV2ThreadProjection {
  return {
    thread: makeSourceThread(),
    runs: [sourceRun],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: snoozedAt,
  };
}

const planFork = (
  sourceRun: OrchestrationV2Run,
  sourceProjection = makeSourceProjection(sourceRun),
  options: { readonly sideChat?: boolean; readonly title?: string } = {},
) =>
  Effect.gen(function* () {
    const service = yield* ThreadForkService.ThreadForkServiceV2;
    return yield* service.plan({
      sourceProjection,
      sourceRun,
      sourceProviderThread: undefined,
      canonicalSourcePoint: {
        threadId: sourceThreadId,
        runId: sourceRunId,
      },
      transferId: ContextTransferId.make("context-transfer:fork-snoozed-source"),
      targetThreadId,
      ...options,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: forkCreatedAt,
    });
  }).pipe(Effect.provide(ThreadForkService.layer));

it.effect("uses the fork title only when there is no inherited work key", () =>
  Effect.gen(function* () {
    const run = makeSourceRun("completed");
    const source = makeSourceProjection(run);
    const options = { title: "Verify AB#14136" };
    const fork = yield* planFork(run, source, options);
    assert.equal(fork.targetThread.workKey, "AB#14136");
    const side = yield* planFork(
      run,
      { ...source, thread: { ...source.thread, workKey: "adhoc:research" } },
      { ...options, sideChat: true },
    );
    assert.equal(side.targetThread.workKey, "adhoc:research");
    const conflict = yield* planFork(run, source, { title: "AB#1 and AB#2" });
    assert.isUndefined(conflict.targetThread.workKey);
    const automatic = yield* planFork(run, {
      ...source,
      thread: { ...source.thread, title: "Fix AB#3", settledOverride: "settled" },
    });
    assert.equal(automatic.targetThread.title, "Fix AB#3 fork");
    assert.equal(automatic.targetThread.workKey, "AB#3");
  }),
);

it.effect("uses the fork's retained links without guessing between conflicting references", () =>
  Effect.gen(function* () {
    const run = makeSourceRun("completed");
    const source = makeSourceProjection(run);
    const link = (key: string, scope = "one/project"): ThreadIssueLink => ({
      tracker: IssueTrackerKind.make("azure-devops"),
      host: "dev.azure.com",
      projectId: source.thread.projectId,
      source: "agent",
      key,
      scope,
      url: "https://dev.azure.com/" + scope + "/_workitems/edit/" + key,
      linkedAt: DateTime.formatIso(sourceCreatedAt),
      title: "Work",
      displayKey: "AB#" + key,
    });
    for (const [title, issues, expected] of [
      ["Verify AB#42", [link("42"), link("43")], undefined],
      ["Verify AB#42", [link("42"), link("42", "two/project")], undefined],
      ["Verify AB#43", [link("42")], undefined],
      ["Verify", [link("42")], "AB#42"],
      ["Verify AB#42", [link("42")], "AB#42"],
    ] as const) {
      const thread = { ...source.thread, issues };
      const result = yield* planFork(run, { ...source, thread }, { title });
      assert.equal(result.targetThread.workKey, expected);
      assert.deepEqual(result.targetThread.issues, issues);
    }
  }),
);

it.effect("resets a fork's pin, snooze, settle and delegation state but keeps its origin", () =>
  Effect.gen(function* () {
    const linkOrigin = { sessionId: "mcp-session:fork-source", label: "Linked laptop" };
    const sourceThread: OrchestrationV2AppThread = {
      ...makeSourceThread(),
      lastSnoozeWakeAt: snoozedAt,
      pinnedAt: snoozedAt,
      pinOrderKey: "a0",
      activeOrderKey: "a1",
      autoSettleDisabledAt: snoozedAt,
      delegatedFrom: {
        environmentId: EnvironmentId.make("linked-environment"),
        threadId: ThreadId.make("linked-parent"),
        title: "Linked parent",
      },
      launchedFrom: { threadId: ThreadId.make("launching-chat") },
      historyOrigin: "v1_import",
      linkOrigin,
      tags: ["private"],
      starredMessageIds: [MessageId.make("message:fork-source-starred")],
      autoRouteOwnerRunId: sourceRunId,
      limitRecovery: {
        runId: sourceRunId,
        resetAt: "2026-07-24T12:00:00.000Z",
        autoResume: true,
      },
    };
    const sourceRun = makeSourceRun("completed");
    const result = yield* planFork(sourceRun, {
      ...makeSourceProjection(sourceRun),
      thread: sourceThread,
    });

    assert.isNull(result.targetThread.snoozedUntil);
    assert.isNull(result.targetThread.snoozedAt);
    assert.isNull(result.targetThread.lastSnoozeWakeAt);
    assert.isNull(result.targetThread.pinnedAt);
    assert.isNull(result.targetThread.pinOrderKey);
    assert.isNull(result.targetThread.activeOrderKey);
    assert.isNull(result.targetThread.autoSettleDisabledAt);
    assert.isUndefined(result.targetThread.delegatedFrom);
    assert.isUndefined(result.targetThread.launchedFrom);
    assert.isUndefined(result.targetThread.starredMessageIds);
    assert.notProperty(result.targetThread, "autoRouteOwnerRunId");
    assert.notProperty(result.targetThread, "limitRecovery");
    assert.equal(result.targetThread.historyOrigin, "v1_import");
    assert.deepEqual(result.targetThread.linkOrigin, linkOrigin);
    assert.deepEqual(result.targetThread.tags, ["private"]);
    assert.equal(result.targetThread.projectId, sourceThread.projectId);
    assert.equal(result.targetThread.providerInstanceId, sourceThread.providerInstanceId);
    // The source chat was on Auto, so its fork is too, and gets a route of its own.
    assert.deepEqual(result.targetThread.modelSelection, {
      ...sourceThread.modelSelection,
      quotaAwareAuto: true,
    });
    assert.equal(result.targetThread.runtimeMode, sourceThread.runtimeMode);
    assert.equal(result.targetThread.interactionMode, sourceThread.interactionMode);
    assert.equal(result.targetThread.branch, sourceThread.branch);
    assert.equal(result.targetThread.worktreePath, sourceThread.worktreePath);
    assert.isNull(result.targetThread.activeProviderThreadId);
    assert.deepEqual(result.targetThread.lineage, {
      parentThreadId: sourceThreadId,
      relationshipToParent: "fork",
      rootThreadId: sourceThreadId,
    });
    assert.deepEqual(result.targetThread.forkedFrom, {
      type: "run",
      threadId: sourceThreadId,
      runId: sourceRunId,
    });
  }),
);

// regression: AB#14886 a fork kept state that named its source's runs
it.effect("gives a fork its source's work and none of its source's own state", () =>
  Effect.gen(function* () {
    const run = { ...makeSourceRun("completed"), threadId: fullThread.id };
    const { targetThread } = yield* planFork(run, {
      ...makeSourceProjection(run),
      thread: fullThread,
    });
    assert.deepEqual(targetThread, {
      // From the source.
      workKey: fullThread.workKey,
      projectId: fullThread.projectId,
      providerInstanceId: fullThread.providerInstanceId,
      modelSelection: { ...fullThread.modelSelection, quotaAwareAuto: true },
      runtimeMode: fullThread.runtimeMode,
      interactionMode: fullThread.interactionMode,
      branch: fullThread.branch,
      worktreePath: fullThread.worktreePath,
      linkedPullRequest: fullThread.linkedPullRequest,
      pullRequests: fullThread.pullRequests,
      branchPullRequest: fullThread.branchPullRequest,
      issues: fullThread.issues,
      historyOrigin: fullThread.historyOrigin,
      linkOrigin: fullThread.linkOrigin,
      reviewAssignment: fullThread.reviewAssignment,
      tags: fullThread.tags,
      notificationLevel: fullThread.notificationLevel,
      color: fullThread.color,
      folder: fullThread.folder,
      // Its own.
      createdBy: "user",
      creationSource: "mobile",
      id: targetThreadId,
      title: "Full thread fork",
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: fullThread.id,
        relationshipToParent: "fork",
        rootThreadId: fullThread.lineage.rootThreadId,
      },
      forkedFrom: { type: "run", threadId: fullThread.id, runId: run.id },
      createdAt: forkCreatedAt,
      updatedAt: forkCreatedAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      settledReason: null,
      parkedWork: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastSnoozeWakeAt: null,
      guestShare: null,
      pinnedAt: null,
      autoSettleDisabledAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      lastVisitedAt: null,
      opens: null,
      titleRegeneration: null,
      titleRenamed: false,
      organizeAfterRun: null,
      deletedAt: null,
    });
  }),
);

it.effect("starts a fork without the source thread's pending title regeneration", () =>
  Effect.gen(function* () {
    const sourceRun = makeSourceRun("completed");
    const titleRegeneration = {
      requestId: CommandId.make("command:fork-source-title"),
      startedAt: snoozedAt,
    };
    const sourceProjection = {
      ...makeSourceProjection(sourceRun),
      thread: { ...makeSourceThread(), titleRegeneration },
    };
    const result = yield* planFork(sourceRun, sourceProjection);

    assert.isNull(result.targetThread.titleRegeneration);
    assert.deepEqual(sourceProjection.thread.titleRegeneration, titleRegeneration);
  }),
);

it.effect("preserves pull request context without inheriting any watches", () =>
  Effect.gen(function* () {
    const sourceRun = makeSourceRun("completed");
    const watch = {
      startedAt: DateTime.formatIso(sourceCreatedAt),
      headSha: "source-head",
      failedChecks: ["lint"],
      passed: false,
      passedChecks: [],
      remarksThrough: DateTime.formatIso(snoozedAt),
      remarkIds: ["review-1"],
      conflicting: true,
      wakes: 2,
    };
    const links = (["agent", "stack", "manual", "stack-dismissed"] as const).map(
      (source, index) =>
        ({
          host: "github.com",
          repository: "example/repo",
          number: index + 1,
          url: `https://github.com/example/repo/pull/${index + 1}`,
          source,
          linkedAt: DateTime.formatIso(sourceCreatedAt),
          snapshot: {
            state: "open",
            title: `Pull request ${index + 1}`,
            headBranch: `feature-${index + 1}`,
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: DateTime.formatIso(snoozedAt),
          },
          stack: {
            kind: "native",
            id: "stack-1",
            number: 1,
            url: "https://github.com/example/repo/stack/1",
            base: "main",
            layers: [{ number: 1, headBranch: "feature-1", state: "open" }],
          },
        }) satisfies ThreadPullRequestLink,
    );
    const watchedLinks: ReadonlyArray<ThreadPullRequestLink> = links.map((link, index) =>
      index < 2 ? { ...link, watch } : link,
    );
    const legacyLink = {
      projectId: makeSourceThread().projectId,
      repository: "example/repo",
      number: 1,
      url: links[0]!.url,
    };
    const sourceProjection = {
      ...makeSourceProjection(sourceRun),
      thread: {
        ...makeSourceThread(),
        pullRequests: watchedLinks,
        linkedPullRequest: legacyLink,
        branchPullRequest: legacyLink,
      },
    };
    const result = yield* planFork(sourceRun, sourceProjection);

    assert.deepEqual(result.targetThread.pullRequests, links);
    assert.deepEqual(result.targetThread.linkedPullRequest, legacyLink);
    assert.deepEqual(result.targetThread.branchPullRequest, legacyLink);
    assert.deepEqual(sourceProjection.thread.pullRequests, watchedLinks);
    assert.deepEqual(sourceProjection.thread.pullRequests[0]?.watch, watch);
    assert.deepEqual(sourceProjection.thread.pullRequests[1]?.watch, watch);
  }),
);

it.effect("rejects in-progress and rolled-back fork sources", () =>
  Effect.gen(function* () {
    for (const status of ["running", "rolled_back"] as const) {
      const sourceRun = makeSourceRun(status);
      const error = yield* planFork(sourceRun).pipe(Effect.flip);
      assert.equal(error._tag, "ThreadForkPlanError");
      assert.equal(error.sourceThreadId, sourceThreadId);
      assert.equal(error.targetThreadId, targetThreadId);
      assert.equal(error.cause, ThreadForkService.forkableSourceRunStatusError(sourceRun));
    }
  }),
);

it.effect("marks only requested forks as side chats and inherits parent permissions", () =>
  Effect.gen(function* () {
    const sourceRun = makeSourceRun("completed");
    const sideChat = yield* planFork(sourceRun, makeSourceProjection(sourceRun), {
      sideChat: true,
    });
    assert.isTrue(sideChat.targetThread.lineage.sideChat);
    assert.equal(sideChat.targetThread.runtimeMode, "full-access");
    for (const runtimeMode of [
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ] as const) {
      const source = makeSourceProjection(sourceRun);
      const inherited = yield* planFork(
        sourceRun,
        {
          ...source,
          thread: { ...source.thread, runtimeMode },
        },
        { sideChat: true },
      );
      assert.equal(inherited.targetThread.runtimeMode, runtimeMode);
    }

    const sideChatSource = makeSourceProjection(sourceRun);
    const sideChatProjection = {
      ...sideChatSource,
      thread: {
        ...sideChatSource.thread,
        lineage: { ...sideChatSource.thread.lineage, sideChat: true },
      },
    };
    const forkOfSideChat = yield* planFork(sourceRun, sideChatProjection);
    assert.isUndefined(forkOfSideChat.targetThread.lineage.sideChat);
    assert.equal(forkOfSideChat.targetThread.runtimeMode, "full-access");

    const nested = yield* planFork(sourceRun, sideChatProjection, { sideChat: true }).pipe(
      Effect.flip,
    );
    assert.equal(nested.cause, "A side chat cannot start another side chat.");

    const subagentSource = makeSourceProjection(sourceRun);
    const fromSubagent = yield* planFork(
      sourceRun,
      {
        ...subagentSource,
        thread: {
          ...subagentSource.thread,
          lineage: { ...subagentSource.thread.lineage, relationshipToParent: "subagent" },
        },
      },
      { sideChat: true },
    ).pipe(Effect.flip);
    assert.equal(fromSubagent.cause, "A subagent cannot start a side chat.");

    const delegatedSource = makeSourceProjection(sourceRun);
    const fromDelegated = yield* planFork(
      sourceRun,
      {
        ...delegatedSource,
        thread: {
          ...delegatedSource.thread,
          delegatedFrom: {
            environmentId: EnvironmentId.make("linked-environment"),
            threadId: ThreadId.make("linked-parent"),
            title: "Linked parent",
          },
        },
      },
      { sideChat: true },
    ).pipe(Effect.flip);
    assert.equal(fromDelegated.cause, "A subagent cannot start a side chat.");
  }),
);
