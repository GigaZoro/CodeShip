import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };
const emitterId = "emitter:store-barrier";

// A wake waits on this barrier and then reads the thread from the database, so it must pass only
// once the run's batched commits hold every event the provider sent before it.
it.effect("a store barrier passes only after the snapshots a run batched before it commit", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("provider-event-store-barrier");
    const threadId = ThreadId.make("thread:store-barrier");
    const heldItemId = TurnItemId.make("turn-item:store-barrier-held");
    const batchedItemId = TurnItemId.make("turn-item:store-barrier-batched");
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    let emitted = 0;
    const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      Queue.offer(events, event).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            emitted += 1;
          }),
        ),
      );
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    let providerSessionId: ProviderSessionId | undefined;
    const commitHeld = yield* Deferred.make<void>();
    const mayCommit = yield* Deferred.make<void>();
    let holdArmed = true;
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          providerSessionId = input.providerSessionId;
          const now = yield* DateTime.now;
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            emitterId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:codex:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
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
            startTurn: (turn) =>
              Effect.gen(function* () {
                started.push(turn);
                yield* emit({
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:store-barrier"),
        title: "Store barrier",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start"),
        threadId,
        messageId: MessageId.make("message:start"),
        text: "Think it over",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(running);

      const turn = started[0]!;
      const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      const reasoning = (id: TurnItemId, ordinal: number, text: string) =>
        ({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id,
            threadId,
            runId: turn.runId,
            nodeId: turn.rootNodeId,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "reasoning",
            text,
            streaming: false,
          },
        }) satisfies ProviderAdapter.ProviderAdapterV2Event;

      // The first snapshot's commit is held open; the later ones queue behind it in the batch,
      // the last two coalescing into one write.
      yield* emit(reasoning(heldItemId, 1, "held"));
      yield* Deferred.await(commitHeld);
      yield* emit(reasoning(batchedItemId, 2, "first draft"));
      yield* emit(reasoning(batchedItemId, 2, "second draft"));
      yield* emit(reasoning(batchedItemId, 2, "final"));

      const stored = yield* sessions
        .awaitEventsStored({
          providerSessionId: providerSessionId!,
          emitterId,
          emittedEvents: emitted,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));
      assert.isUndefined(stored.pollUnsafe(), "the barrier passed with snapshots uncommitted");

      yield* Deferred.succeed(mayCommit, undefined);
      assert.isTrue(yield* Fiber.join(stored));
      const items = (yield* orchestrator.getThreadProjection(threadId)).turnItems;
      const text = (id: TurnItemId) => {
        const item = items.find((candidate) => candidate.id === id);
        return item?.type === "reasoning" ? item.text : undefined;
      };
      assert.strictEqual(text(heldItemId), "held");
      assert.strictEqual(text(batchedItemId), "final");
    }).pipe(
      // A failed assertion must not leave the commit held, or the run never stops and teardown hangs.
      Effect.ensuring(Deferred.succeed(mayCommit, undefined)),
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "provider-event-store-barrier" },
          ProviderAdapterRegistry.layerSingle(adapter),
          {
            runEffectWorker: false,
            wrapProjectionStore: (store) => ({
              ...store,
              apply: (event) => {
                if (
                  !holdArmed ||
                  event.type !== "turn-item.updated" ||
                  event.payload.id !== heldItemId
                ) {
                  return store.apply(event);
                }
                holdArmed = false;
                return Deferred.succeed(commitHeld, undefined).pipe(
                  Effect.andThen(Deferred.await(mayCommit)),
                  Effect.andThen(store.apply(event)),
                );
              },
            }),
          },
        ),
      ),
      Effect.scoped,
    );
  }),
);
