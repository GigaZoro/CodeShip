import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { orchestrationV2RunAwaitsMemory } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for worktree setup retry tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "worktree-setup-retry" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
);

const person = { createdBy: "user", creationSource: "web" } as const;
const agent = { createdBy: "agent", creationSource: "mcp" } as const;
const server = { createdBy: "agent", creationSource: "server" } as const;

/** A chat whose first message, `setup`, waits for a worktree that could not be prepared. */
const chatWithFailedSetup = Effect.fn("test.worktreeSetupRetry.chatWithFailedSetup")(function* (
  name: string,
  failure: { readonly cancelledByPerson?: boolean } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  let commands = 0;
  const command = (step: string) => ({
    commandId: CommandId.make(`command:${name}:${step}:${++commands}`),
    threadId,
  });
  const runs = orchestrator
    .getThreadProjection(threadId)
    .pipe(Effect.map((projection) => projection.runs));
  const runOf = (message: string) =>
    runs.pipe(
      Effect.map((all) =>
        all.find((run) => run.userMessageId === MessageId.make(`${name}:${message}`))!,
      ),
    );
  const send = (
    message: string,
    sender: typeof person | typeof agent | typeof server,
    options: {
      readonly holdForRepoCap?: true;
      readonly manualContinuationOfRunId?: RunId;
    } = {},
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      ...command(`send-${message}`),
      messageId: MessageId.make(`${name}:${message}`),
      text: message,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      ...sender,
      ...options,
    });

  yield* orchestrator.dispatch({
    type: "thread.create",
    ...person,
    ...command("create"),
    projectId: ProjectId.make("project:worktree-setup-retry"),
    title: name,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    ...person,
    ...command("send-setup"),
    messageId: MessageId.make(`${name}:setup`),
    text: "setup",
    attachments: [],
    modelSelection,
    dispatchMode: {
      type: "defer_start",
      workspaceStrategy: { type: "worktree", baseRef: "main" },
    },
  });
  const { id: setupRunId } = yield* runOf("setup");
  const failSetup = () =>
    orchestrator.dispatch({
      type: "prepared-run.fail",
      ...command("fail"),
      runId: setupRunId,
      failure: {
        class: "validation_error",
        message: "No space left on device.",
        code: null,
        retryable: false,
        ...failure,
      },
    });
  yield* failSetup();

  return {
    threadId,
    setupRunId,
    command,
    send,
    runOf,
    failSetup,
    /** Each run's message, status and hold, in queue order. */
    state: runs.pipe(
      Effect.map((all) =>
        all
          .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
          .map((run) => [
            run.userMessageId.slice(name.length + 1),
            run.status,
            run.queueHeldByRepoCap === true
              ? "held for a slot"
              : run.queueHeld === true
                ? "held"
                : "free",
          ]),
      ),
    ),
  };
});

type FailedSetupChat = Effect.Success<ReturnType<typeof chatWithFailedSetup>>;

const agentWithoutSlot = { respectRepoCapHold: true } as const;
const agentWithSlot = { ...agentWithoutSlot, repoSlotAdmitted: true } as const;
const client = {} as const;
type ResumedBy = typeof agentWithoutSlot | typeof agentWithSlot | typeof client;

const resume = (chat: FailedSetupChat, by: ResumedBy) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({ type: "queue.resume", ...chat.command("resume"), ...by }),
  );

const sendNow = (chat: FailedSetupChat, runId: RunId, by: ResumedBy) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({ type: "queued-run.start", ...chat.command("send-now"), runId, ...by }),
  );

/** Finishes the retried setup, as the memory queue and the workspace preparation do. */
const finishSetup = Effect.fn("test.worktreeSetupRetry.finishSetup")(function* (
  chat: FailedSetupChat,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "run.memory-admit",
    ...chat.command("memory-admit"),
    runId: chat.setupRunId,
  });
  yield* orchestrator.dispatch({
    type: "prepared-run.release",
    ...chat.command("release"),
    runId: chat.setupRunId,
  });
});

/** Waits until the message is held, which happens after the failure is recorded. */
const holdPlaced = Effect.fn("test.worktreeSetupRetry.holdPlaced")(function* (
  chat: FailedSetupChat,
  message: string,
) {
  const sink = yield* EventSink.EventSinkV2;
  const { id } = yield* chat.runOf(message);
  const held = yield* sink.stream({ threadId: chat.threadId }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "run.updated" && event.payload.id === id && event.payload.queueHeld === true,
    ),
    Stream.runHead,
    Effect.timeoutOption("10 seconds"),
    TestClock.withLive,
  );
  assert.isTrue(Option.isSome(held), `${message} was never held`);
});

it.effect("an agent's message sets the worktree up again, ahead of everything that waited", () =>
  Effect.gen(function* () {
    const chat = yield* chatWithFailedSetup("agent-message");
    yield* chat.send("from-person", person);
    assert.deepEqual(yield* chat.state, [
      ["setup", "failed", "free"],
      ["from-person", "queued", "held"],
    ]);

    yield* chat.send("from-agent", agent);

    assert.isTrue(orchestrationV2RunAwaitsMemory(yield* chat.runOf("setup")));
    assert.deepEqual(yield* chat.state, [
      ["setup", "preparing", "free"],
      ["from-person", "queued", "free"],
      ["from-agent", "queued", "free"],
    ]);
    yield* finishSetup(chat);
    assert.equal((yield* chat.runOf("setup")).status, "starting");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["with messages waiting", "with nothing waiting"] as const)(
  "an agent's Resume sets the worktree up again %s",
  (queue) =>
    Effect.gen(function* () {
      const chat = yield* chatWithFailedSetup(`agent-resume ${queue}`);
      const waits = queue === "with messages waiting";
      if (waits) yield* chat.send("from-person", person);

      yield* resume(chat, agentWithSlot);

      assert.isTrue(orchestrationV2RunAwaitsMemory(yield* chat.runOf("setup")));
      assert.deepEqual(yield* chat.state, [
        ["setup", "preparing", "free"],
        ...(waits ? [["from-person", "queued", "free"]] : []),
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an agent's Send now sets the worktree up again and puts its message next", () =>
  Effect.gen(function* () {
    const chat = yield* chatWithFailedSetup("agent-send-now");
    yield* chat.send("first", person);
    yield* chat.send("second", person);

    yield* sendNow(chat, (yield* chat.runOf("second")).id, agentWithSlot);

    assert.deepEqual(yield* chat.state, [
      ["setup", "preparing", "free"],
      ["second", "queued", "free"],
      ["first", "queued", "free"],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["Resume", "Send now"] as const)(
  "an agent's %s without a repository slot leaves the failed setup alone",
  (action) =>
    Effect.gen(function* () {
      const chat = yield* chatWithFailedSetup(`no-slot ${action}`);
      yield* chat.send("from-person", person);

      const refusal = yield* (
        action === "Resume"
          ? resume(chat, agentWithoutSlot)
          : sendNow(chat, (yield* chat.runOf("from-person")).id, agentWithoutSlot)
      ).pipe(Effect.flip);

      assert.equal(refusal._tag, "OrchestratorRepoCapAdmissionRequiredError");
      assert.deepEqual(yield* chat.state, [
        ["setup", "failed", "free"],
        ["from-person", "queued", "held"],
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a setup that fails again holds the messages again, until the next one asks", () =>
  Effect.gen(function* () {
    const chat = yield* chatWithFailedSetup("fails-again");
    yield* chat.send("first", agent);
    yield* chat.failSetup();
    yield* holdPlaced(chat, "first");
    const afterFailure = yield* chat.state;

    yield* chat.send("second", agent);

    assert.deepEqual(afterFailure, [
      ["setup", "failed", "free"],
      ["first", "queued", "held"],
    ]);
    assert.deepEqual(yield* chat.state, [
      ["setup", "preparing", "free"],
      ["first", "queued", "free"],
      ["second", "queued", "free"],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an agent's message to a settled chat sets its worktree up again", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = yield* chatWithFailedSetup("settled");
    yield* orchestrator.dispatch({ type: "thread.settle", ...chat.command("settle") });

    yield* chat.send("from-agent", agent);

    assert.equal((yield* chat.runOf("setup")).status, "preparing");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a setup the person cancelled waits for the person, who can still retry it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = yield* chatWithFailedSetup("cancelled", { cancelledByPerson: true });
    yield* chat.send("from-agent", agent);
    const refusal = yield* resume(chat, agentWithSlot).pipe(Effect.flip);
    const afterAgent = yield* chat.state;

    yield* orchestrator.dispatch({
      type: "prepared-run.retry",
      ...chat.command("retry"),
      runId: chat.setupRunId,
    });

    assert.include(String(refusal.cause), "A person has to retry it");
    assert.deepEqual(afterAgent, [
      ["setup", "failed", "free"],
      ["from-agent", "queued", "held"],
    ]);
    assert.deepEqual(yield* chat.state, [
      ["setup", "preparing", "free"],
      ["from-agent", "queued", "free"],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("at the repository's cap the setup starts again once a slot is free", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = yield* chatWithFailedSetup("at-cap");
    yield* chat.send("from-person", person);
    yield* chat.send("from-agent", agent, { holdForRepoCap: true });
    const atCap = yield* chat.state;

    yield* orchestrator.dispatch({
      type: "run.repo-cap-admit",
      ...chat.command("cap-admit"),
      runId: (yield* chat.runOf("from-agent")).id,
    });

    assert.deepEqual(atCap, [
      ["setup", "failed", "free"],
      ["from-person", "queued", "held"],
      ["from-agent", "queued", "held for a slot"],
    ]);
    assert.isTrue(orchestrationV2RunAwaitsMemory(yield* chat.runOf("setup")));
    assert.deepEqual(yield* chat.state, [
      ["setup", "preparing", "free"],
      ["from-person", "queued", "free"],
      ["from-agent", "queued", "free"],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("at the cap a message to a cancelled setup waits for the person, not for a slot", () =>
  Effect.gen(function* () {
    const chat = yield* chatWithFailedSetup("cancelled-at-cap", { cancelledByPerson: true });

    yield* chat.send("from-agent", agent, { holdForRepoCap: true });

    assert.deepEqual(yield* chat.state, [
      ["setup", "failed", "free"],
      ["from-agent", "queued", "held"],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  {
    name: "failed by itself",
    failure: {},
    advice: "Send the message without continuationOfRunId",
  },
  {
    name: "was cancelled",
    failure: { cancelledByPerson: true },
    advice: "A person has to retry it in the app",
  },
])("continuing a run whose setup $name says what helps", ({ name, failure, advice }) =>
  Effect.gen(function* () {
    const chat = yield* chatWithFailedSetup(`continue ${name}`, failure);

    const refusal = yield* chat
      .send("continue", agent, { manualContinuationOfRunId: chat.setupRunId })
      .pipe(Effect.flip);

    assert.include(String(refusal.cause), advice);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("neither a person's message nor the server's own sets the worktree up again", () =>
  Effect.gen(function* () {
    const chat = yield* chatWithFailedSetup("not-an-agent");
    yield* chat.send("from-person", person);
    yield* chat.send("from-server", server);
    const refusal = yield* resume(chat, client).pipe(Effect.flip);

    assert.include(String(refusal.cause), "Retry worktree setup or choose a workspace");
    assert.deepEqual(yield* chat.state, [
      ["setup", "failed", "free"],
      ["from-person", "queued", "held"],
      ["from-server", "queued", "held"],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a stopped setup stays stopped when an agent asks", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = yield* chatWithFailedSetup("stopped");
    yield* orchestrator.dispatch({
      type: "prepared-run.retry",
      ...chat.command("retry"),
      runId: chat.setupRunId,
    });
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      ...chat.command("stop"),
      runId: chat.setupRunId,
    });

    yield* chat.send("from-agent", agent);
    yield* resume(chat, agentWithSlot).pipe(Effect.flip);

    assert.deepEqual(yield* chat.state, [
      ["setup", "interrupted", "free"],
      ["from-agent", "queued", "held"],
    ]);
  }).pipe(Effect.provide(layerTest)),
);
