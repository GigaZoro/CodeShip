import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { noProgressContinuationMessageId } from "./DelegateProgress.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const parentThreadId = ThreadId.make("thread:no-progress-parent");
const PLAN = "Plan uncritiqued.\n\n1. Fix the cause.\n2. Land it.";
const SET_ACTIVE = "node ~/tools/long-term-fix.mjs set 13869 Active --comment-file /tmp/start.md";

/** A parent whose own turn has ended waits for one delegate, whose turns the test ends. */
const withDelegate = <A, E>(
  name: string,
  delegation: {
    readonly role?: DelegatedTaskRole;
    readonly kind?: "fix";
    readonly interactionMode?: "plan";
  },
  use: (delegate: {
    readonly cwd: string;
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly childThreadId: ThreadId;
    readonly settle: Effect.Effect<void>;
    readonly endTurn: (reply: string, commands?: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly report: Effect.Effect<
      { readonly status: string; readonly result: string | null; readonly wakes: number },
      Orchestrator.OrchestratorV2Error
    >;
    readonly continuations: Effect.Effect<ReadonlyArray<string>, Orchestrator.OrchestratorV2Error>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const turns: Array<{
      readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
    }> = [];
    const updateTurn = (
      { turn, events }: (typeof turns)[number],
      status: "running" | "completed",
    ) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
            providerThreadId: turn.providerThread.id,
            nodeId: turn.rootNodeId,
            runAttemptId: turn.attemptId,
            nativeTurnRef: null,
            ordinal: turn.providerTurnOrdinal,
            status,
            startedAt: now,
            completedAt: status === "running" ? null : now,
          },
        });
      });
    const endTurnOf = (threadId: ThreadId, reply: string, commands: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const entry = turns.findLast(({ turn }) => turn.threadId === threadId)!;
        const { turn, events } = entry;
        const now = yield* DateTime.now;
        const items: ReadonlyArray<
          | Pick<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>, "type" | "input">
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>,
              "messageId" | "streaming" | "text" | "type"
            >
        > = [
          ...commands.map((input) => ({ type: "command_execution" as const, input })),
          {
            type: "assistant_message",
            messageId: MessageId.make(`message:reply:${turn.attemptId}`),
            text: reply,
            streaming: false,
          },
        ];
        for (const [index, item] of items.entries())
          yield* Queue.offer(events, {
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: TurnItemId.make(`item:${turn.attemptId}:${index}`),
              threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              providerThreadId: turn.providerThread.id,
              providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              nativeItemRef: null,
              parentItemId: null,
              ordinal: turn.runOrdinal * 100 + index,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              ...item,
            },
          });
        yield* updateTurn(entry, "completed");
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
          runOrdinal: turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
      });
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (session) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          return {
            instanceId,
            driver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: ClaudeProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: session.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) => {
              const entry = { turn, events };
              turns.push(entry);
              return updateTurn(entry, "running");
            },
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.die("unused"),
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const settle = Effect.gen(function* () {
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("1 second");
        }
      }).pipe(Effect.orDie);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make(`project:${name}`),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate the work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* settle;
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Fix AB#13869 and land it",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
        ...delegation,
      });
      const readTask = orchestrator
        .getThreadProjection(parentThreadId)
        .pipe(Effect.map((parent) => ({ parent, task: parent.subagents[0]! })));
      const { task } = yield* readTask;
      const childThreadId = task.childThreadId!;
      yield* endTurnOf(parentThreadId, "Waiting for the delegate", []);
      yield* settle;

      return yield* use({
        cwd,
        orchestrator,
        childThreadId,
        settle,
        endTurn: (reply, commands = []) =>
          endTurnOf(childThreadId, reply, commands).pipe(Effect.andThen(settle)),
        report: readTask.pipe(
          Effect.map(({ parent, task: { status, result } }) => ({
            status,
            result,
            wakes: parent.messages.filter(
              (message) => message.delegatedCompletion?.taskIds.includes(task.id) === true,
            ).length,
          })),
        ),
        continuations: orchestrator
          .getThreadProjection(childThreadId)
          .pipe(
            Effect.map(({ messages }) =>
              messages.flatMap((message) =>
                message.id === noProgressContinuationMessageId(task.id) ? [message.text] : [],
              ),
            ),
          ),
      });
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false, runContinuationWorker: true },
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

it.effect("a delegate that ends with only a plan is asked once to carry it out", () =>
  withDelegate("no-progress-continued", { role: "implementation" }, (delegate) =>
    Effect.gen(function* () {
      yield* delegate.endTurn(PLAN, ["git status", SET_ACTIVE]);

      assert.deepEqual(yield* delegate.report, { status: "running", result: null, wakes: 0 });
      const [text, ...others] = yield* delegate.continuations;
      assert.isEmpty(others);
      assert.include(text, "Still Active: AB#13869.");
      assert.isTrue(
        yield* delegate.orchestrator.delegatedTaskResultPending(delegate.childThreadId),
      );

      // A restart, or a repeated update of the ended run, sends nothing more.
      yield* delegate.orchestrator.recoverDelegatedTasks;
      yield* delegate.settle;
      assert.lengthOf(yield* delegate.continuations, 1);
      const { runs } = yield* delegate.orchestrator.getThreadProjection(delegate.childThreadId);
      assert.deepEqual(
        runs.map((run) => run.status),
        ["completed", "running"],
      );
    }),
  ),
);

it.effect("a second turn without progress ends the task as stopped with no_progress", () =>
  withDelegate("no-progress-stopped", { role: "implementation" }, (delegate) =>
    Effect.gen(function* () {
      yield* delegate.endTurn(PLAN, [SET_ACTIVE]);
      yield* delegate.endTurn("The plan stands.");

      const { status, result, wakes } = yield* delegate.report;
      assert.equal(status, "interrupted");
      assert.match(result ?? "", /^no_progress: .*Still Active: AB#13869\..*The plan stands\.$/su);
      assert.equal(wakes, 1);
      assert.lengthOf(yield* delegate.continuations, 1);
      assert.isFalse(
        yield* delegate.orchestrator.delegatedTaskResultPending(delegate.childThreadId),
      );
    }),
  ),
);

it.effect("a dismissed delegate without progress is stopped, not continued", () =>
  withDelegate("no-progress-dismissed", { role: "implementation" }, (delegate) =>
    Effect.gen(function* () {
      const { subagents } = yield* delegate.orchestrator.getThreadProjection(parentThreadId);
      yield* delegate.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("dismiss"),
        parentThreadId,
        taskId: subagents[0]!.id,
      });
      yield* delegate.endTurn(PLAN);

      const { status, wakes } = yield* delegate.report;
      assert.deepEqual({ status, wakes }, { status: "interrupted", wakes: 0 });
      assert.isEmpty(yield* delegate.continuations);
    }),
  ),
);

it.effect("a continued delegate that then does the work completes its task", () =>
  withDelegate("no-progress-recovered", { kind: "fix" }, (delegate) =>
    Effect.gen(function* () {
      yield* delegate.endTurn(PLAN);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${delegate.cwd}/fix.ts`, "export {};\n");
      yield* delegate.endTurn("Fixed the cause.");

      assert.deepEqual(yield* delegate.report, {
        status: "completed",
        result: "Fixed the cause.",
        wakes: 1,
      });
    }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
  ),
);

it.effect("a delegate whose first turn changed a file completes without a second one", () =>
  withDelegate("progress-file", { role: "implementation" }, (delegate) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${delegate.cwd}/fix.ts`, "export {};\n");
      yield* delegate.endTurn("Fixed the cause.");

      assert.deepEqual(yield* delegate.report, {
        status: "completed",
        result: "Fixed the cause.",
        wakes: 1,
      });
      assert.isEmpty(yield* delegate.continuations);
    }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
  ),
);

it.effect.each([
  {
    name: "commits elsewhere",
    delegation: { role: "implementation" },
    reply: "Done.",
    commands: ["git -C /srv/repo commit -am fix"],
  },
  {
    name: "hands back a blocker",
    delegation: { role: "implementation" },
    reply: "Blocked: the API is down.",
  },
  { name: "is a research task", delegation: { role: "research" }, reply: PLAN },
  { name: "is a review task", delegation: { role: "review" }, reply: PLAN },
  {
    name: "only plans",
    delegation: { role: "implementation", interactionMode: "plan" },
    reply: PLAN,
  },
  { name: "has no role or kind", delegation: {}, reply: PLAN },
] as const)(
  "a delegate that $name is reported as completed",
  ({ name, delegation, reply, ...turn }) =>
    withDelegate(`progress-${name.replaceAll(" ", "-")}`, delegation, (delegate) =>
      Effect.gen(function* () {
        yield* delegate.endTurn(reply, "commands" in turn ? turn.commands : []);

        assert.deepEqual(yield* delegate.report, { status: "completed", result: reply, wakes: 1 });
        assert.isEmpty(yield* delegate.continuations);
      }),
    ),
);

it.effect("a delegate a person wrote to is reported as completed", () =>
  withDelegate("progress-person", { role: "implementation" }, (delegate) =>
    Effect.gen(function* () {
      yield* delegate.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("person"),
        threadId: delegate.childThreadId,
        messageId: MessageId.make("message:person"),
        text: "Only explain the plan, please",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* delegate.endTurn(PLAN);
      yield* delegate.endTurn("The plan fixes the cause.");

      assert.equal((yield* delegate.report).status, "completed");
      assert.isEmpty(yield* delegate.continuations);
    }),
  ),
);
