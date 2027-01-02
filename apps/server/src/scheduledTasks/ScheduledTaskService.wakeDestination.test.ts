// A root chat's wake, from its refused command to its next turn, over one real database: the
// command runner, the repository admission and the scheduler read what the others wrote.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  type ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { layerHeldProcessGroups } from "@t3tools/shared/processGroup";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { seedLiveParent } from "../orchestration-v2/testkit/LiveParentThread.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as CpuAdmission from "../resourceTelemetry/CpuAdmission.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { releaseCommandHolders } from "../testUtils/commandHolders.ts";
import { makeFixtureDirectory } from "../testUtils/fixtureDirectory.ts";
import { layerLiftedProcessDeadlines } from "../testUtils/liftedProcessDeadlines.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { finishedRuns, layerSharedTaskIdentities } from "./sharedTaskTestLayers.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("A wake that is counted here starts no provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

const POLYBOT = "github.com/acme/polybot";
const CODESHIP = "github.com/acme/codeship";
const identityOf = (canonicalKey: string) => ({
  canonicalKey,
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: `https://${canonicalKey}.git`,
  },
});

type Mode = "shadow" | "enforce";

type Chat = Effect.Success<ReturnType<typeof seedLiveParent>>;

/** A chat at PolyBot's root, in its first turn, and one at CodeShip's root, between turns. */
const makeMachine = Effect.fnUntraced(function* (mode: Mode) {
  yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const folder = yield* makeFixtureDirectory({ prefix: "t3-wake-destination-" });
  const folders = {
    polybot: path.join(folder, "polybot"),
    codeship: path.join(folder, "codeship"),
    codeshipWork: path.join(folder, "codeship-work"),
  };
  yield* Effect.forEach(Object.values(folders), (directory) => fs.makeDirectory(directory));
  const chat = yield* seedLiveParent({ name: "polybot", driver, modelSelection });
  const occupant = yield* seedLiveParent({ name: "codeship", driver, modelSelection });
  const main: Record<string, string> = { [POLYBOT]: "SUCCESS", [CODESHIP]: "SUCCESS" };
  let events = 0;

  /** Ends the turn a chat runs. */
  const finishTurn = Effect.fnUntraced(function* (
    { threadId }: Chat,
    status: OrchestrationV2RunStatus = "completed",
  ) {
    const now = yield* DateTime.now;
    const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
    const run = runs.find((candidate) => candidate.status === "running")!;
    yield* sink.write({
      commandId: CommandId.make(`command:end:${++events}`),
      events: [
        {
          id: EventId.make(`event:end:${events}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run, status, completedAt: now },
        },
      ],
    });
  });

  /** A chat's next turn, as a message to it starts one. */
  const startTurn = Effect.fnUntraced(function* ({
    threadId,
    runId: firstRunId,
    rootNodeId,
  }: Chat) {
    const now = yield* DateTime.now;
    const { runs, nodes } = yield* orchestrator.getThreadRecords(threadId, ["runs", "nodes"]);
    const ordinal = runs.length + 1;
    const runId = RunId.make(`${firstRunId}:${ordinal}`);
    const nodeId = NodeId.make(`${rootNodeId}:${ordinal}`);
    const source = { threadId, runId, nodeId, providerInstanceId: instanceId, occurredAt: now };
    yield* sink.write({
      commandId: CommandId.make(`command:turn:${++events}`),
      events: [
        {
          ...source,
          id: EventId.make(`event:node:${events}`),
          type: "node.updated",
          driver,
          payload: {
            ...nodes.find((node) => node.id === rootNodeId)!,
            id: nodeId,
            rootNodeId: nodeId,
            runId,
            startedAt: now,
          },
        },
        {
          ...source,
          id: EventId.make(`event:turn:${events}`),
          type: "run.updated",
          payload: {
            ...runs.find((run) => run.id === firstRunId)!,
            id: runId,
            ordinal,
            rootNodeId: nodeId,
            userMessageId: MessageId.make(`message:${runId}`),
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    return runId;
  });

  /** Keeps starts out of CodeShip the way the mode does: its one slot is taken, or its main is red. */
  const block =
    mode === "shadow"
      ? Effect.asVoid(startTurn(occupant))
      : Effect.sync(() => void (main[CODESHIP] = "FAILURE"));
  const unblock =
    mode === "shadow" ? finishTurn(occupant) : Effect.sync(() => void (main[CODESHIP] = "SUCCESS"));
  yield* finishTurn(occupant);

  const projects = [
    { id: "project:polybot", workspaceRoot: folders.polybot, canonicalKey: POLYBOT },
    { id: "project:codeship", workspaceRoot: folders.codeship, canonicalKey: CODESHIP },
  ].map((project) => ({ ...project, title: project.id }));
  const projectOf = (id: ProjectId): Option.Option<Project> => {
    const project = projects.find((candidate) => candidate.id === id);
    return project === undefined
      ? Option.none()
      : Option.some<Project>({
          id,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          repositoryIdentity: identityOf(project.canonicalKey),
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-11-10T12:00:00.000Z",
          updatedAt: "2026-11-10T12:00:00.000Z",
          deletedAt: null,
        });
  };
  const layerProjects = Layer.mergeAll(
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) => Effect.succeed(projectOf(id)),
      getWithRepositoryIdentity: (id) => Effect.succeed(projectOf(id)),
      listPage: () =>
        Effect.succeed({
          projects: projects.flatMap(({ id }) => Option.toArray(projectOf(ProjectId.make(id)))),
          nextCursor: null,
        } as never),
    }),
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      readRepositoryIdentity: (directory) =>
        Effect.succeed(identityOf(directory === folders.polybot ? POLYBOT : CODESHIP)),
    }),
  );
  const layerAdmission = RepoConcurrencyAdmission.layerLive({ limit: 1 }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjects,
        MemoryAdmission.layerTest(),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_IMPLEMENTATION_ADMISSION: mode,
              T3CODE_MACHINE_IMPLEMENTATION_SLOTS: "4",
            },
          }),
        ),
        Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
          string: (command) =>
            Effect.sync(() => {
              const args = command._tag === "StandardCommand" ? command.args : [];
              return args.includes("name=codeship") ? main[CODESHIP]! : main[POLYBOT]!;
            }),
        }),
      ),
    ),
  );

  /** The turns the scheduler started. */
  const turns: Array<RunId> = [];
  const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: orchestrator.dispatch,
    getThreadRecords: orchestrator.getThreadRecords,
    getThreadShell: orchestrator.getThreadShell,
    streamDomainEvents: orchestrator.streamDomainEvents,
    // The scheduler follows a turn's outcome by the message that started it: this one is not its.
    getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
    sendToThread: () =>
      startTurn(chat).pipe(
        Effect.tap((runId) => Effect.sync(() => turns.push(runId))),
        Effect.as({} as never),
        Effect.orDie,
      ),
  });
  const layerScheduler = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
        ServerSettings.layerTest(),
        MemoryAdmission.layerTest(),
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          isNonGitProject: () => Effect.succeed(false),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: folder,
          isScratchProject: () => Effect.succeed(false),
        }),
        layerThreads,
        layerProjects,
        layerSharedTaskIdentities(projects),
        Layer.mock(SecretRequests.SecretRequests)({}),
        layerAdmission,
      ),
    ),
  );
  const layerRunner = CommandRunner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreads,
        layerProjects,
        layerAdmission,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.succeed({ instanceId, enabled: true } as ProviderInstance),
        }),
        ProcessRunner.layer,
        NodeCrypto.layer,
        MemoryAdmission.layerTest(),
        CpuAdmission.layerTest(),
        layerLiftedProcessDeadlines,
      ),
    ),
  );

  /** One server's life over the database, with nothing the last one held in memory. */
  const onServer = <A, E, R>(
    use: (server: {
      readonly tasks: ScheduledTaskService.ScheduledTaskService["Service"];
      readonly admission: RepoConcurrencyAdmission.RepoConcurrencyAdmission["Service"];
      /** The chat runs a command in `cwd`; its id once it started, else why it was refused. */
      readonly run: (cwd: string) => Effect.Effect<string>;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const runner = yield* CommandRunner.CommandRunner;
      // The commands are real processes, started and watched on the real clock, so a time limit is
      // set and read on the same one; the schedule has the test's.
      yield* TestClock.withLive(runner.start());
      return yield* use({
        tasks: yield* ScheduledTaskService.ScheduledTaskService,
        admission: yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission,
        run: (cwd) =>
          runner
            .run(
              {
                environmentId: EnvironmentId.make("environment-here"),
                capabilities: new Set(),
                issuedAt: 0,
                requestNamespace: "provider-session:polybot",
                thread: {
                  threadId: chat.threadId,
                  providerSessionId: "provider-session:polybot",
                  providerInstanceId: instanceId,
                },
                client: undefined,
              },
              { command: "echo moved", cwd, clientRequestId: `request-${++events}` },
            )
            .pipe(
              Effect.as("started"),
              Effect.catch((error) => Effect.succeed(error.gateFailure ?? error.code)),
              TestClock.withLive,
            ),
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.fresh(Layer.mergeAll(layerRunner, layerScheduler, layerAdmission))),
      Effect.provideService(CommandRunner.WatchInterval, Duration.millis(50)),
      Effect.ensuring(releaseCommandHolders(chat.threadId)),
    );

  const wakeOnce = (tasks: ScheduledTaskService.ScheduledTaskService["Service"]) =>
    Effect.gen(function* () {
      const input = yield* decodeUpsertInput({
        title: "Continue the CodeShip work",
        prompt: "Continue.",
        enabled: true,
        schedule: {
          type: "once",
          runAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 30 })),
        },
        projectId: "project:polybot",
        threadId: chat.threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      return (yield* tasks.upsert(input, ScheduledTaskService.CHANGED_IN_APP)).task.id;
    });
  const waitOf = (id: ScheduledTaskId) =>
    sql<{ readonly repoKey: string | null }>`
      SELECT repo_wait_key AS repoKey FROM scheduled_tasks WHERE task_id = ${id}
    `.pipe(Effect.map((rows) => rows[0]?.repoKey ?? null));
  const refusals = sql<{ readonly checkout: string; readonly run: string }>`
    SELECT checkout_path AS checkout, run_id AS run FROM command_slot_refusals
  `;

  return {
    folders,
    chat,
    main,
    turns,
    block,
    unblock,
    startTurn: startTurn(chat),
    finishTurn: (status?: OrchestrationV2RunStatus) => finishTurn(chat, status),
    onServer,
    wakeOnce,
    waitOf,
    refusals,
  };
});

const reasons = (runs: ReadonlyArray<{ outcome: string; skipReason?: string | null }>) =>
  runs.map((run) => run.skipReason ?? run.outcome);

/** The end of each command, offered to its chat. */
class CommandEnds extends Context.Service<
  CommandEnds,
  Queue.Queue<ProviderContinuationRequests.ProviderContinuationRequest>
>()("t3/scheduledTasks/ScheduledTaskService.wakeDestination.test/CommandEnds") {}
const layerStores = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "wake-destination" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-wake-destination-state-" }),
).pipe(
  Layer.provide(
    Layer.effect(
      ProviderContinuationRequests.ProviderContinuationRequests,
      CommandEnds.pipe(
        Effect.map((ends) => ({
          offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
            Queue.offer(ends, request).pipe(Effect.asVoid),
          take: Effect.never,
        })),
      ),
    ),
  ),
  Layer.provideMerge(
    Layer.effect(
      CommandEnds,
      Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>(),
    ),
  ),
  Layer.provideMerge(layerHeldProcessGroups.pipe(Layer.provideMerge(NodeServices.layer))),
);
/** Waits for a chat's command to end: each one ran, and none was timed out or stopped. */
const commandEnd = Effect.gen(function* () {
  yield* Effect.flatMap(CommandEnds, Queue.take);
  const sql = yield* SqlClient.SqlClient;
  const ends = yield* sql`SELECT DISTINCT status, exit_code AS exitCode FROM command_runs`;
  assert.deepEqual(ends, [{ status: "exited", exitCode: 0 }]);
});

it.effect.each([
  { work: "was refused", mode: "shadow", skip: "repo_capacity" },
  { work: "ended", mode: "shadow", skip: "repo_capacity" },
  { work: "ended", mode: "enforce", skip: "main_red" },
] as const)(
  "holds a chat's wake for the repository its last command $work in ($mode)",
  ({ work, mode, skip }) =>
    Effect.gen(function* () {
      const machine = yield* makeMachine(mode);
      const { folders, turns } = machine;
      if (work === "was refused") yield* machine.block;
      const task = yield* machine.onServer(({ tasks, run }) =>
        Effect.gen(function* () {
          const outcome = yield* run(folders.codeshipWork);
          assert.equal(outcome, work === "ended" ? "started" : "repo_capacity_full");
          if (work === "ended") {
            yield* commandEnd;
            yield* machine.block;
          }
          const id = yield* machine.wakeOnce(tasks);
          yield* machine.finishTurn();
          return id;
        }),
      );
      // After a restart, only the database knows where the chat works.
      yield* machine.onServer(({ tasks, run }) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("35 seconds");
          assert.deepEqual(reasons(yield* finishedRuns(tasks, task)), [skip]);
          assert.equal(yield* machine.waitOf(task), CODESHIP);
          yield* TestClock.adjust("125 seconds");
          assert.deepEqual(reasons(yield* finishedRuns(tasks, task, 2)), [skip, skip]);
          assert.deepEqual(turns, []);

          yield* machine.unblock;
          yield* TestClock.adjust("125 seconds");
          assert.equal(reasons(yield* finishedRuns(tasks, task, 3))[0], "succeeded");
          assert.lengthOf(turns, 1);
          assert.equal(yield* run(folders.codeshipWork), "started");
          yield* commandEnd;
          assert.deepEqual(yield* machine.refusals, []);
          yield* TestClock.adjust("10 minutes");
          assert.lengthOf(turns, 1);
        }),
      );
    }).pipe(Effect.provide(layerStores)),
);

it.effect.each([
  { name: "it only works at its root", mode: "shadow", root: "SUCCESS" },
  { name: "its newer turn worked at its root", mode: "shadow", root: "SUCCESS" },
  { name: "only its root's main is red", mode: "enforce", root: "FAILURE" },
] as const)("starts a chat's wake at once when $name", ({ name, mode, root }) =>
  Effect.gen(function* () {
    const machine = yield* makeMachine(mode);
    const { folders, turns } = machine;
    if (mode === "shadow") yield* machine.block;
    yield* machine.onServer(({ tasks, run }) =>
      Effect.gen(function* () {
        if (name === "its newer turn worked at its root") {
          assert.equal(yield* run(folders.codeshipWork), "repo_capacity_full");
          yield* machine.finishTurn();
          yield* machine.startTurn;
        }
        assert.equal(
          yield* run(mode === "shadow" ? folders.polybot : folders.codeshipWork),
          "started",
        );
        yield* commandEnd;
        machine.main[POLYBOT] = root;
        const task = yield* machine.wakeOnce(tasks);
        yield* machine.finishTurn();
        yield* TestClock.adjust("35 seconds");
        assert.deepEqual(reasons(yield* finishedRuns(tasks, task)), ["succeeded"]);
        assert.lengthOf(turns, 1);
      }),
    );
  }).pipe(Effect.provide(layerStores)),
);

it.effect("starts nothing for a wake cancelled while it waits", () =>
  Effect.gen(function* () {
    const machine = yield* makeMachine("shadow");
    yield* machine.block;
    yield* machine.onServer(({ tasks, run }) =>
      Effect.gen(function* () {
        yield* run(machine.folders.codeshipWork);
        const task = yield* machine.wakeOnce(tasks);
        yield* machine.finishTurn("cancelled");
        yield* TestClock.adjust("35 seconds");
        assert.deepEqual(reasons(yield* finishedRuns(tasks, task)), ["repo_capacity"]);
        yield* tasks.delete({ id: task });
        assert.deepEqual((yield* tasks.list()).tasks, []);
        yield* machine.unblock;
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual(machine.turns, []);
      }),
    );
  }).pipe(Effect.provide(layerStores)),
);

it.effect("asks for the slot anew in each turn and keeps none between them", () =>
  Effect.gen(function* () {
    const machine = yield* makeMachine("shadow");
    const { folders, turns } = machine;
    const codeshipStart = { projectId: ProjectId.make("project:codeship") };
    yield* machine.onServer(({ tasks, admission, run }) =>
      Effect.gen(function* () {
        // The wake has its slot, but another start takes it before the chat's first command.
        yield* machine.finishTurn();
        const first = yield* machine.wakeOnce(tasks);
        yield* TestClock.adjust("35 seconds");
        yield* finishedRuns(tasks, first);
        assert.lengthOf(turns, 1);
        yield* machine.block;
        assert.equal(yield* run(folders.codeshipWork), "repo_capacity_full");
        assert.equal(yield* run(folders.codeshipWork), "repo_capacity_full");
        assert.deepEqual(yield* machine.refusals, [
          { checkout: folders.codeshipWork, run: turns[0]! },
        ]);

        const task = yield* machine.wakeOnce(tasks);
        yield* machine.finishTurn();
        yield* TestClock.adjust("35 seconds");
        assert.deepEqual(reasons(yield* finishedRuns(tasks, task)), ["repo_capacity"]);
        yield* machine.unblock;
        // Waiting for the slot does not hold it.
        assert.isTrue((yield* admission.check(codeshipStart)).allowed);
        yield* TestClock.adjust("125 seconds");
        yield* finishedRuns(tasks, task, 2);
        assert.lengthOf(turns, 2);
        assert.equal(yield* run(folders.codeshipWork), "started");
        yield* commandEnd;
        assert.isFalse((yield* admission.check(codeshipStart)).allowed);
        yield* machine.finishTurn();
        assert.isTrue((yield* admission.check(codeshipStart)).allowed);

        yield* machine.block;
        yield* machine.startTurn;
        assert.equal(yield* run(folders.codeshipWork), "repo_capacity_full");
      }),
    );
  }).pipe(Effect.provide(layerStores)),
);
