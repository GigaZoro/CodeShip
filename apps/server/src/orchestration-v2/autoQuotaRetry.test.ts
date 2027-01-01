import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type AutoRouteDecision,
  MAX_AUTO_ROUTE_REFUSALS,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { seedLiveParent } from "./testkit/LiveParentThread.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { QuotaRouteUnavailable } from "./AutoQuotaRouting.ts";
import { retryRefusedAutoRun } from "./autoQuotaRetry.ts";

const driver = ProviderDriverKind.make("codex");
const alternateDriver = ProviderDriverKind.make("claudeAgent");
const first = ProviderInstanceId.make("first");
const second = ProviderInstanceId.make("second");
const author = ProviderInstanceId.make("author");
const account = (instanceId: typeof first): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  checkedAt: "2026-11-01T00:00:00Z",
  auth: { status: "authenticated" },
  models: [],
  slashCommands: [],
  skills: [],
});
const adapter = (instanceId: typeof first) =>
  ({
    instanceId,
    driver: instanceId === second ? alternateDriver : driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No native session is needed to journal a refusal"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];
const adapters = ProviderAdapterRegistry.layerFromAdapters([adapter(first), adapter(second)]);
const database = SqlitePersistence.layerMemory;
const runtime = Layer.mergeAll(
  IdAllocator.layer,
  adapters,
  database,
  ProviderReplayHarness.layerWithRegistry({ name: "auto-refusal" }, adapters, {
    databaseLayer: database,
    runEffectWorker: false,
  }),
).pipe(Layer.provide(ProviderContinuationRequests.layer));

it.layer(runtime)("pre-prompt Auto refusals", (it) => {
  it.effect.each([
    "starting",
    "running",
    "refusal-limit",
    "isolated-review",
    "isolated-research",
    "cancelled",
    "owner-cancelled",
    "pinned-accept-first",
    "linked-accept-first",
    "pinned-rebind-first",
    "linked-rebind-first",
  ] as const)(
    "keeps the %s run and its restrictions, enqueuing at most one eligible alternative",
    (scenario) =>
      Effect.gen(function* () {
        const racesAcceptance = scenario.startsWith("pinned-") || scenario.startsWith("linked-");
        const rebindFirst = scenario.endsWith("-rebind-first");
        const status = scenario === "running" ? ("running" as const) : ("starting" as const);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
        const sql = yield* SqlClient.SqlClient;
        const at = yield* DateTime.now;
        const isolated = scenario === "isolated-review" || scenario === "isolated-research";
        const requiredOptions = [{ id: isolated ? "effort" : "reasoningEffort", value: "max" }];
        const role = scenario === "isolated-research" ? "research" : "review";
        const routingConstraints = { excludeVendorFamily: isolated ? "google" : "anthropic" };
        const selection = isolated
          ? { instanceId: second, model: "claude-opus-4-8", options: requiredOptions }
          : { instanceId: first, model: "gpt-6.2-astra", options: requiredOptions };
        const decision: AutoRouteDecision = {
          version: 1,
          driver: isolated ? alternateDriver : driver,
          selection,
          entitlement: "first-account",
          workClass: "delegated",
          role,
          runtimeMode: "approval-required",
          ...(role === "review" && { reviewOfInstanceId: author }),
          requiredOptions,
          routingConstraints,
          decidedAt: DateTime.formatIso(at),
          reason: "only_available",
          alternative: null,
          resetsAt: null,
          observedAt: null,
          inventory: "unknown",
        };
        const parent = yield* seedLiveParent({
          name: `pre-prompt-refusal-${scenario}`,
          driver: decision.driver,
          modelSelection: selection,
        });
        const delegate = {
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate-${scenario}`),
          createdBy: "user",
          creationSource: "web",
          parentThreadId: parent.threadId,
          parentNodeId: parent.rootNodeId,
          parentRunId: parent.runId,
          task: "Review the change",
          role,
          ...(isolated && {
            reviewAssignment: {
              handle: "assignment-1",
              ...(role === "research" && { planOnly: true as const }),
            },
          }),
          modelSelection: selection,
          runtimeMode: "approval-required",
          interactionMode: "default",
        } as const;
        yield* orchestrator.dispatch({
          ...delegate,
          ...(racesAcceptance
            ? {
                workflowParticipation: {
                  participant: "reviewer",
                  rounds: [
                    {
                      id: "review",
                      participants: [
                        { id: "reviewer", role: "review" },
                        { id: "next", targets: [{ differentDriverFrom: ["reviewer"] }] },
                      ],
                    },
                  ],
                },
              }
            : {}),
        });
        const parentTask = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents[0]!;
        const threadId = parentTask.childThreadId!;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const starting = projection.runs[0]!;
        const runId = starting.id;
        const root = projection.nodes.find((row) => row.id === starting.rootNodeId)!;
        const previousThread = projection.providerThreads.find(
          (row) => row.id === starting.providerThreadId,
        )!;
        const attempt = {
          ...projection.attempts[0]!,
          status: "running" as const,
          startedAt: at,
          explicitWorktreeRetry: true,
        };
        assert.isUndefined(starting.delegatedTaskId);
        assert.deepEqual(projection.thread.forkedFrom, { type: "node", nodeId: parentTask.id });
        const run = {
          ...starting,
          status,
          activeAttemptId: attempt.id,
          autoRoute: decision,
          ...(scenario === "refusal-limit"
            ? { autoRouteRefusals: Array.from({ length: MAX_AUTO_ROUTE_REFUSALS }, () => decision) }
            : {}),
        };
        yield* sink.write({
          commandId: CommandId.make(`seed-auto-first-${scenario}`),
          events: [
            {
              id: EventId.make(`attempt-auto-first-${scenario}`),
              type: "run-attempt.updated",
              threadId,
              runId,
              occurredAt: at,
              payload: attempt,
            },
            {
              id: EventId.make(`run-auto-first-${scenario}`),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at,
              payload: run,
            },
            {
              id: EventId.make(`user-renamed-thread-${scenario}`),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: at,
              payload: {
                ...projection.thread,
                ...(status === "starting" ? { autoRouteOwnerRunId: run.id } : {}),
                title: "Renamed during provider start",
                updatedAt: at,
              },
            },
          ],
        });
        const replacement = {
          ...decision,
          entitlement: "second-account",
          driver: alternateDriver,
          selection: {
            instanceId: second,
            model: "claude-opus-4-8",
            options: [...requiredOptions, { id: "speed", value: "fast" }],
          },
        };
        let checkedAssignment = false;
        const retry = (route: AutoRouteDecision, retrySink = sink) =>
          retryRefusedAutoRun({
            run: { ...run, autoRoute: route },
            attempt,
            parentTask,
            ...(parentTask.workflowParticipation
              ? { workflow: parentTask.workflowParticipation, declarationTaskId: parentTask.id }
              : {}),
            role,
            root,
            thread: projection.thread,
            previousThread,
            cwd: "/worktree",
            runtimeMode: "full-access",
            sink: retrySink,
            ids,
            providers: Effect.succeed([]),
            adapters: registry,
            routes: {
              // Another Auto start can hold the permit after the account refused.
              withAdmission: (effect) => TestClock.adjust("1 minute").pipe(Effect.andThen(effect)),
              select: (request) => {
                assert.notEqual(
                  scenario,
                  "refusal-limit",
                  "must not restart a saturated refusal chain",
                );
                assert.deepEqual(request.requiredOptions, requiredOptions);
                assert.equal(request.role, role);
                assert.equal(request.reviewOfInstanceId, role === "review" ? author : undefined);
                assert.equal(request.runtimeMode, "approval-required");
                assert.deepEqual(request.routingConstraints, routingConstraints);
                assert.isFalse(
                  request.accepts(
                    {
                      ...account(second),
                      supportedRuntimeModes: ["full-access"],
                    },
                    replacement.selection,
                  ),
                );
                if (isolated) {
                  const offer = (instanceId: typeof first, candidateDriver = alternateDriver) =>
                    request.accepts(
                      { ...account(instanceId), driver: candidateDriver },
                      { ...selection, instanceId },
                    );
                  assert.deepEqual(
                    {
                      planOnly: request.planOnly,
                      refused: offer(second),
                      codex: offer(first, driver),
                      sibling: offer(first),
                    },
                    {
                      planOnly: role === "research" ? true : undefined,
                      refused: false,
                      codex: false,
                      sibling: true,
                    },
                  );
                  // A replacement must support both the original and resolved modes.
                  for (const mode of ["approval-required", "full-access"] as const) {
                    assert.isFalse(
                      request.accepts(
                        {
                          ...account(first),
                          driver: alternateDriver,
                          supportedRuntimeModes: [mode],
                        },
                        { ...selection, instanceId: first },
                      ),
                    );
                  }
                  checkedAssignment = true;
                  return Effect.fail(
                    new QuotaRouteUnavailable({ message: "No compatible plan has room." }),
                  );
                }
                assert.isUndefined(request.planOnly);
                const canUse = (instanceId: typeof first) =>
                  request.accepts(account(instanceId), {
                    model: selection.model,
                    instanceId,
                  });
                assert.isFalse(canUse(first));
                assert.isTrue(canUse(second));
                if (racesAcceptance) {
                  assert.deepEqual(request.retryWorkflowAssignment, {
                    taskId: parentTask.id,
                    expectedDriver: driver,
                  });
                }
                return Effect.succeed(replacement);
              },
            },
          });
        assert.isFalse(
          yield* retry({ ...decision, linkedBinding: { driver, proof: "0123456789abcdef" } }),
        );
        if (isolated) {
          assert.isFalse(yield* retry(decision));
          assert.isTrue(checkedAssignment);
          return;
        }
        const latestParentTask = {
          ...parentTask,
          title: "Parent title edited during startup",
          ...(scenario === "cancelled" ? { status: "cancelled" as const, completedAt: at } : {}),
          updatedAt: at,
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make(`parent-edit-${scenario}`),
              type: "subagent.updated",
              threadId: parent.threadId,
              runId: parent.runId,
              nodeId: parentTask.id,
              occurredAt: at,
              payload: latestParentTask,
            },
          ],
        });
        if (scenario === "owner-cancelled") {
          const owner = (yield* orchestrator.getThreadProjection(parent.threadId)).runs.find(
            (row) => row.id === parent.runId,
          )!;
          yield* sink.write({
            events: [
              {
                id: EventId.make("cancel-owning-parent-run"),
                type: "run.updated",
                threadId: parent.threadId,
                runId: parent.runId,
                occurredAt: at,
                payload: { ...owner, status: "cancelled", completedAt: at },
              },
            ],
          });
        }
        yield* TestClock.adjust("3 minutes");
        const refusedAt = yield* DateTime.now;
        const accepted = scenario === "starting" || scenario === "running" || rebindFirst;
        if (racesAcceptance) {
          const commandId = CommandId.make(`downstream-${scenario}`);
          const review = {
            ...delegate,
            commandId,
            task: "Independent review",
            modelSelection: replacement.selection,
            workflowParticipation: { participant: "next", declaredBy: parentTask.id },
          };
          const accept = () =>
            orchestrator.dispatch(
              scenario.startsWith("linked-")
                ? {
                    ...review,
                    type: "delegated_task.remote.request",
                    driver: alternateDriver,
                    remoteChild: {
                      environmentId: EnvironmentId.make("elsewhere"),
                      threadId: ThreadId.make(`elsewhere-${scenario}`),
                      label: "Other machine",
                    },
                  }
                : review,
            );
          const reviewPlanned = yield* Deferred.make<void>();
          const retryPlanned = yield* Deferred.make<void>();
          const releaseReview = yield* Deferred.make<void>();
          const releaseRetry = yield* Deferred.make<void>();
          const commit = sink.commitCommand;
          using _barrier = vi
            .spyOn(sink, "commitCommand")
            .mockImplementation((input) =>
              input.commandId === commandId
                ? Deferred.succeed(reviewPlanned, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseReview)),
                    Effect.andThen(commit(input)),
                  )
                : commit(input),
            );
          const reviewing = yield* accept().pipe(Effect.result, Effect.forkChild);
          const rebinding = yield* retry(decision, {
            ...sink,
            writeIfRunCurrent: (input) =>
              Deferred.succeed(retryPlanned, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRetry)),
                Effect.andThen(sink.writeIfRunCurrent(input)),
              ),
          }).pipe(Effect.forkChild);
          yield* Deferred.await(reviewPlanned);
          yield* Deferred.await(retryPlanned);
          if (rebindFirst) {
            yield* Deferred.succeed(releaseRetry, undefined);
            assert.isTrue(yield* Fiber.join(rebinding));
            yield* Deferred.succeed(releaseReview, undefined);
          } else {
            yield* Deferred.succeed(releaseReview, undefined);
            assert.equal((yield* Fiber.join(reviewing))._tag, "Success");
            yield* Deferred.succeed(releaseRetry, undefined);
            assert.isFalse(yield* Fiber.join(rebinding));
          }
          const outcome = yield* Fiber.join(reviewing);
          const replay = yield* Effect.result(accept());
          if (rebindFirst) {
            assert.equal(outcome._tag, "Failure");
            assert.equal(replay._tag, "Failure");
            assert.include(
              replay._tag === "Failure" ? replay.failure.message : "",
              "permitted choices",
            );
          } else {
            assert.equal(replay._tag === "Success" && replay.success.replayed, true);
          }
          const tasks = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
          assert.equal(tasks.length, rebindFirst ? 1 : 2);
          if (!rebindFirst)
            assert.equal(tasks.find((t) => t.id !== parentTask.id)?.driver, alternateDriver);
          const reviewStarts = yield* sql<{
            total: number;
          }>`SELECT count(*) AS total FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId} AND effect_type = 'provider-turn.start'`;
          assert.equal(reviewStarts[0]?.total, scenario === "pinned-accept-first" ? 1 : 0);
        } else {
          assert.equal(yield* retry(decision), accepted);
        }
        if (accepted) yield* retry(decision);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const routed = after.runs[0]!;
        const parentAfter = yield* orchestrator.getThreadProjection(parent.threadId);
        const updatedTask = parentAfter.subagents.find((task) => task.id === parentTask.id)!;
        assert.equal(updatedTask.title, "Parent title edited during startup");
        const starts = yield* sql<{
          total: number;
        }>`SELECT count(*) AS total FROM orchestration_v2_effect_outbox WHERE command_id = ${`auto-refusal:${attempt.id}`} AND effect_type = 'provider-turn.start'`;
        if (!accepted) {
          assert.equal(updatedTask.status, scenario === "cancelled" ? "cancelled" : "running");
          assert.equal(updatedTask.providerInstanceId, first);
          assert.equal(routed.activeAttemptId, attempt.id);
          assert.equal(starts[0]?.total, 0);
          return;
        }
        assert.deepEqual(updatedTask.modelSelection, replacement.selection);
        assert.equal(updatedTask.model, replacement.selection.model);
        assert.equal(updatedTask.providerInstanceId, second);
        assert.equal(updatedTask.driver, replacement.driver);
        const actor = parentAfter.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === parentTask.id,
        );
        assert.equal(actor?.type === "subagent" ? actor.providerInstanceId : null, second);
        assert.equal(starts[0]?.total, 1);
        assert.equal(routed.id, run.id);
        assert.deepEqual(routed.autoRouteRefusals, [
          { ...decision, refusedAt: DateTime.formatIso(refusedAt) },
        ]);
        assert.deepEqual(routed.autoRoute, replacement);
        assert.equal(after.thread.providerInstanceId, status === "starting" ? second : first);
        // Mobile sends the chat's own selection back, and only the mark keeps that on Auto.
        assert.deepEqual(
          after.thread.modelSelection,
          status === "starting" ? { ...replacement.selection, quotaAwareAuto: true } : selection,
        );
        assert.equal(after.thread.title, "Renamed during provider start");
        assert.deepEqual(
          after.attempts.map((entry) => entry.status),
          ["superseded", "pending"],
        );
        assert.equal(after.attempts[0]?.explicitWorktreeRetry, true);
        assert.equal(after.attempts[1]?.explicitWorktreeRetry, false);
      }),
  );

  it.effect.each([true, false])("keeps whether the chat was raised: %s", (raised) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const at = yield* DateTime.now;
      const threadId = ThreadId.make(`refused-chat-${raised}`);
      const select = (instanceId: typeof first, model: string, id: string, value: string) => ({
        instanceId,
        model,
        options: [{ id, value }],
      });
      const usual = select(first, "gpt-6.3-astra", "reasoningEffort", "high");
      const selection = raised ? select(first, usual.model, "reasoningEffort", "xhigh") : usual;
      const decision: AutoRouteDecision = {
        version: 1,
        driver,
        selection,
        ...(raised && { raisedFrom: usual }),
        entitlement: "first-account",
        workClass: "interactive",
        decidedAt: DateTime.formatIso(at),
        reason: "only_available",
        alternative: null,
        resetsAt: null,
        observedAt: null,
        inventory: "unknown",
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Refused chat",
        modelSelection: usual,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:message`),
        threadId,
        messageId: MessageId.make(`${threadId}:message`),
        text: "Rename the button",
        attachments: [],
        modelSelection: selection,
        requestedModelSelection: { ...usual, quotaAwareAuto: true },
        autoRoute: decision,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const chosen = select(second, "claude-opus-5-6", "effort", "high");
      const replacement = { ...decision, driver: alternateDriver, selection: chosen };
      const { raisedFrom: _raisedFrom, ...route } = replacement;
      const claude: ServerProvider = {
        ...account(second),
        driver: alternateDriver,
        models: [
          {
            slug: chosen.model,
            name: "Claude Opus",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: ["high", "xhigh"].map((id) => ({ id, label: id })),
                },
              ],
            },
          },
        ],
      };
      assert.isTrue(
        yield* retryRefusedAutoRun({
          run,
          attempt: projection.attempts[0]!,
          root: projection.nodes.find((row) => row.id === run.rootNodeId)!,
          thread: projection.thread,
          previousThread: projection.providerThreads.find(
            (row) => row.id === run.providerThreadId,
          )!,
          cwd: "/worktree",
          runtimeMode: "full-access",
          sink,
          ids,
          providers: Effect.succeed([claude]),
          adapters: registry,
          routes: { withAdmission: (effect) => effect, select: () => Effect.succeed(route) },
        }),
      );
      const after = yield* orchestrator.getThreadProjection(threadId);
      const expected = raised ? select(second, chosen.model, "effort", "xhigh") : chosen;
      assert.deepEqual(after.runs[0]!.modelSelection, expected);
      assert.deepEqual(after.runs[0]!.autoRoute?.raisedFrom, raised ? chosen : undefined);
      assert.deepEqual(after.thread.modelSelection, { ...expected, quotaAwareAuto: true });
    }),
  );
});
