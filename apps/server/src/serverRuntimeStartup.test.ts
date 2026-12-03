import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId, CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerLifecycleStreamEvent } from "@t3tools/contracts/server";
import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/serverUpdate";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServerConfig from "./config.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as MachineReboot from "./cloud/machineReboot.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Keybindings from "./keybindings.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import { UpdateShutdownState } from "./cloud/updateHandoff.ts";

type BootstrapScenario =
  | "disabled-codex"
  | "disabled-default"
  | "launch-failure"
  | "project-failure"
  | "project-refused";

/** Startup's services; `steps` records, in order, the ones whose order matters. */
const makeStartupDependencies = Effect.fn("test.make_startup_dependencies")(function* (
  scenario: BootstrapScenario,
  machineReboot?: (steps: Array<string>) => Layer.Layer<MachineReboot.MachineReboot>,
  updateOutcome?: ServerSelfUpdateOutcome,
) {
  const steps: Array<string> = [];
  const projectId = ProjectId.make("bootstrap-project");
  const instanceId = ProviderInstanceId.make(scenario === "disabled-default" ? "custom" : "codex");
  const events: ServerLifecycleStreamEvent[] = [];
  const recovery = {
    terminalizedRuns: 0,
    stoppedSessions: 0,
    closedRequests: 0,
    retiredEffects: 0,
    requeuedEffects: 0,
  };
  const imports = { importedThreadCount: 0, importedMessageCount: 0 };
  const dependencies = Layer.mergeAll(
    Layer.succeed(UpdateShutdownState, { isPlannedUpdateShutdown: Effect.succeed(false) }),
    NodeCrypto.layer,
    Path.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      ...(yield* ServerConfig.deriveServerPaths("/bootstrap-project", undefined).pipe(
        Effect.provide(Path.layer),
      )),
      baseDir: "/bootstrap-project",
      logLevel: "Error",
      traceMinLevel: "Info",
      traceTimingEnabled: false,
      traceBatchWindowMs: 200,
      traceMaxBytes: 1024,
      traceMaxFiles: 1,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      otelEnvironment: OtelEnvironment.none,
      staticDir: undefined,
      devAllowedOrigins: [],
      desktopBootstrapToken: undefined,
      logWebSocketEvents: false,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      mode: "web",
      cwd: "/bootstrap-project",
      host: "localhost",
      port: 3773,
      devUrl: undefined,
      noBrowser: true,
      startupPresentation: "browser",
      autoBootstrapProjectFromCwd: true,
    }),
    Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
    Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
      pendingThreadCount: Effect.succeed(0),
      reconcileShells: Effect.succeed(imports),
      importPendingTranscripts: Effect.succeed(imports),
    }),
    Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
      recover: Effect.succeed(recovery),
      prepareForShutdown: Effect.void,
      reconcile: () => Effect.succeed(recovery),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      recoverDelegatedTasks: Effect.sync(() => steps.push("recover delegated tasks")),
      resumeQueuedRuns: Effect.sync(() => steps.push("resume queued runs")).pipe(Effect.as(0)),
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
    Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ start: () => Effect.void }),
    Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
    Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
      publish: (event) =>
        Effect.sync(() => {
          const published = { ...event, sequence: events.length + 1 };
          events.push(published);
          return published;
        }),
    }),
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
    Layer.mock(ServerSettings.ServerSettingsService)({
      start: Effect.void,
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection:
          scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
        },
      }),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId: EnvironmentId.make("bootstrap-environment"),
        label: "Test environment",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      }),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({}),
    Layer.mock(ProjectService.ProjectService)({
      bootstrap: () =>
        scenario === "project-failure"
          ? Effect.die("project bootstrap failed")
          : scenario === "project-refused"
            ? Effect.fail(
                new ProjectService.ProjectInvalidError({ projectId, detail: "refused folder" }),
              )
            : Effect.succeed({
                created: true,
                project: {
                  id: projectId,
                  title: "Project",
                  workspaceRoot: "/bootstrap-project",
                  repositoryIdentity: null,
                  faviconPath: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                  deletedAt: null,
                  defaultModelSelection:
                    scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
                },
              }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      countThreads: () => Effect.succeed(0),
      listActiveShellIndex: () => Effect.succeed([]),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) => {
        assert.equal(input.modelSelection.instanceId, instanceId);
        return scenario === "launch-failure"
          ? Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: CommandId.make("bootstrap-command"),
                projectId,
                cause: "test launch failure",
              }),
            )
          : Effect.fail(
              new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                projectId,
                instanceId,
              }),
            );
      },
    }),
    Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
      managed: false,
      protocol: undefined,
      settledOutcome: undefined,
      prepareTrial: () =>
        Effect.sync(() => steps.push("prepare trial")).pipe(Effect.as(updateOutcome)),
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(AnalyticsService.AnalyticsService)({}),
    // No provider logins or Connect link, so startup records no owners.
    FileSystem.layerNoop({}),
    Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(HttpServer.HttpServer)({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
    }),
    machineReboot?.(steps) ?? Layer.empty,
  );
  return { dependencies, events, steps };
});

it.effect.each([
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
] as const)("keeps bootstrap launch failures separate from project failures: %s", (scenario) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("bootstrap-project");
    const { dependencies, events } = yield* makeStartupDependencies(scenario);
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening;
      const ready = yield* Effect.exit(startup.awaitCommandReady);
      assert.equal(Exit.isSuccess(ready), scenario !== "project-failure");
      const welcome = events.find((event) => event.type === "welcome");
      if (scenario === "project-failure") {
        assert.isUndefined(welcome);
      } else {
        assert.isDefined(welcome);
        if (welcome?.type === "welcome") {
          assert.equal(
            welcome.payload.bootstrapProjectId,
            scenario === "project-refused" ? undefined : projectId,
          );
          assert.isUndefined(welcome.payload.bootstrapThreadId);
        }
      }
    }).pipe(
      Effect.provide(ServerRuntimeStartup.layerWithOptions().pipe(Layer.provide(dependencies))),
      Effect.provideService(ServerActivation, Effect.never),
    );
  }),
);

describe("a reboot after an automatic update", () => {
  /** Runs `check` while startup runs with the reboot the installing update left. */
  const startWithReboot = Effect.fn("test.start_with_reboot")(function* (
    reboot: {
      readonly pending: boolean;
      /** How long this start waits for the reboot; `undefined` to activate now. */
      readonly afterInstall: Duration.Duration | undefined;
      /** The launcher's answer to this start. */
      readonly outcome?: ServerSelfUpdateOutcome;
    },
    check: (startup: {
      readonly steps: ReadonlyArray<string>;
      readonly outcomes: ReadonlyArray<ServerSelfUpdateOutcome | undefined>;
      readonly ready: Fiber.Fiber<void, ServerRuntimeStartup.ServerRuntimeStartupError>;
    }) => Effect.Effect<void, ServerRuntimeStartup.ServerRuntimeStartupError>,
  ) {
    const asked = yield* Deferred.make<void>();
    const outcomes: Array<ServerSelfUpdateOutcome | undefined> = [];
    const { dependencies, steps } = yield* makeStartupDependencies(
      "disabled-codex",
      (steps) =>
        Layer.mock(MachineReboot.MachineReboot)({
          rebootPending: Effect.succeed(reboot.pending),
          rebootAfterInstall: (outcome) =>
            Effect.sync(() => {
              steps.push("reboot after install");
              outcomes.push(outcome);
            }).pipe(
              Effect.andThen(Deferred.succeed(asked, undefined)),
              Effect.as(reboot.afterInstall),
            ),
          cancelRebootAfterUpdate: Effect.sync(() => steps.push("withdraw reboot")),
        }),
      reboot.outcome,
    );
    return yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening;
      const ready = yield* Effect.forkChild(startup.awaitCommandReady);
      yield* Deferred.await(asked);
      yield* check({ steps, outcomes, ready });
    }).pipe(
      Effect.provide(ServerRuntimeStartup.layerWithOptions().pipe(Layer.provide(dependencies))),
      Effect.provideService(ServerActivation, Effect.never),
    );
  });

  it.effect("resumes held work before the trial when no reboot is pending", () =>
    startWithReboot({ pending: false, afterInstall: undefined }, ({ steps, ready }) =>
      Effect.gen(function* () {
        yield* Fiber.join(ready);
        assert.deepEqual(steps, [
          "recover delegated tasks",
          "resume queued runs",
          "prepare trial",
          "reboot after install",
        ]);
      }),
    ),
  );

  it.effect("holds queued runs and delegated tasks until the reboot is settled", () =>
    startWithReboot({ pending: true, afterInstall: undefined }, ({ steps, ready }) =>
      Effect.gen(function* () {
        yield* Fiber.join(ready);
        assert.deepEqual(steps, [
          "prepare trial",
          "reboot after install",
          "recover delegated tasks",
          "resume queued runs",
        ]);
      }),
    ),
  );

  it.effect("asks for the reboot with the launcher's answer to this start", () => {
    const outcome: ServerSelfUpdateOutcome = {
      id: "update-1",
      fromVersion: "0.0.1",
      targetVersion: "0.0.2",
      status: "committed",
    };
    return startWithReboot(
      { pending: true, afterInstall: undefined, outcome },
      ({ outcomes, ready }) =>
        Effect.gen(function* () {
          yield* Fiber.join(ready);
          assert.deepEqual(outcomes, [outcome]);
        }),
    );
  });

  it.effect(
    "waits what is left of the reboot wait, then withdraws it and starts the held work",
    () =>
      startWithReboot({ pending: true, afterInstall: Duration.minutes(2) }, ({ steps, ready }) =>
        Effect.gen(function* () {
          const limit = Duration.toMillis(Duration.minutes(2));
          yield* TestClock.adjust(limit - 1);
          assert.deepEqual(steps, ["prepare trial", "reboot after install"]);
          yield* TestClock.adjust(1);
          yield* Fiber.join(ready);
          assert.deepEqual(steps, [
            "prepare trial",
            "reboot after install",
            "withdraw reboot",
            "recover delegated tasks",
            "resume queued runs",
          ]);
        }),
      ),
  );
});

it.effect("interrupts the effect worker when awareness relay startup fails", () =>
  Effect.gen(function* () {
    const workerInterrupted = yield* Ref.make(false);
    const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

    const exit = yield* Effect.scoped(
      Effect.gen(function* () {
        const workerScope = yield* ServerRuntimeStartup.addShutdownFinalizerBeforeWorkerStops(
          Effect.void,
        );
        return yield* ServerRuntimeStartup.startEffectWorkerWithRelay({
          runWorker: Effect.never.pipe(Effect.ensuring(Ref.set(workerInterrupted, true))),
          startRelay: Effect.yieldNow.pipe(
            Effect.andThen(Effect.die("awareness relay startup failed")),
          ),
          workerFiberRef,
          workerScope,
        });
      }),
    ).pipe(Effect.exit);

    assert.isTrue(Exit.isFailure(exit));
    assert.isTrue(yield* Ref.get(workerInterrupted));
    assert.isNull(yield* Ref.get(workerFiberRef));
  }),
);

/** Runs startup inside a scope whose shutdown finalizer detaches, and records what the detach saw. */
const runShutdownAfterStartup = (
  startRelay: (relayStarted: Deferred.Deferred<void>) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const steps: Array<string> = [];
    yield* Effect.scoped(
      Effect.gen(function* () {
        const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
        const workerScope = yield* ServerRuntimeStartup.addShutdownFinalizerBeforeWorkerStops(
          ServerRuntimeStartup.detachForUpdateThenStopWorker({
            detachForUpdate: Ref.get(workerFiberRef).pipe(
              Effect.map((worker) => {
                steps.push(
                  worker !== null && worker.pollUnsafe() === undefined
                    ? "detached, worker running"
                    : "detached, worker stopped",
                );
                return [];
              }),
            ),
            workerFiberRef,
          }),
        );
        // Startup forks the worker after the shutdown finalizer is registered, as the server does.
        const workerStarted = yield* Deferred.make<void>();
        const relayStarted = yield* Deferred.make<void>();
        yield* Effect.forkScoped(
          ServerRuntimeStartup.startEffectWorkerWithRelay({
            runWorker: Deferred.succeed(workerStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Effect.sync(() => steps.push("worker stopped"))),
            ),
            startRelay: startRelay(relayStarted),
            workerFiberRef,
            workerScope,
          }),
        );
        yield* Deferred.await(workerStarted);
        yield* Deferred.await(relayStarted);
      }),
    );
    return steps;
  });

it.effect("keeps the effect worker running until shutdown has detached kept processes", () =>
  Effect.gen(function* () {
    const steps = yield* runShutdownAfterStartup((relayStarted) =>
      Deferred.succeed(relayStarted, undefined).pipe(Effect.asVoid),
    );

    assert.deepEqual(steps, ["detached, worker running", "worker stopped"]);
  }),
);

it.effect("leaves the effect worker to the detach when shutdown interrupts relay startup", () =>
  Effect.gen(function* () {
    const steps = yield* runShutdownAfterStartup((relayStarted) =>
      Deferred.succeed(relayStarted, undefined).pipe(Effect.andThen(Effect.never)),
    );

    assert.deepEqual(steps, ["detached, worker running", "worker stopped"]);
  }),
);

it.effect("queues commands until startup signals readiness", () =>
  Effect.gen(function* () {
    const gate = yield* ServerRuntimeStartup.makeCommandGate;
    const count = yield* Ref.make(0);
    const queued = yield* gate
      .enqueueCommand(Ref.updateAndGet(count, (value) => value + 1))
      .pipe(Effect.forkScoped);

    yield* Effect.yieldNow;
    assert.equal(yield* Ref.get(count), 0);
    yield* gate.signalCommandReady;
    assert.equal(yield* Fiber.join(queued), 1);
  }),
);

it.effect("enqueueCommand fails queued work when readiness fails", () =>
  Effect.gen(function* () {
    const commandGate = yield* ServerRuntimeStartup.makeCommandGate;
    const failure = yield* Deferred.make<void, never>();

    const queuedCommandFiber = yield* commandGate
      .enqueueCommand(Deferred.await(failure).pipe(Effect.as("should-not-run")))
      .pipe(Effect.forkScoped);

    yield* commandGate.failCommandReady(
      new ServerRuntimeStartup.ServerRuntimeStartupError({
        mode: "web",
        host: "127.0.0.1",
        port: 3773,
        cause: new Error("test startup failure"),
      }),
    );

    const error = yield* Effect.flip(Fiber.join(queuedCommandFiber));
    assert.equal(error.message, "Server runtime startup failed before command readiness.");
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const git = {
      statusDetails: (cwd: string) =>
        Effect.succeed({
          isRepo: true,
          isDefaultBranch: cwd !== "/feature",
          hasUpstream: true,
          hasWorkingTreeChanges: cwd === "/dirty",
          aheadCount: cwd === "/ahead" ? 1 : 0,
          behindCount: cwd === "/current" ? 0 : 1,
        } as never),
      pullCurrentBranch: (cwd: string) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return {
            status: "pulled" as const,
            refName: "main",
            upstreamRef: "origin/main",
          };
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];
    const project = (workspaceRoot: string) =>
      ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never;
    const overrides = (entries: Record<string, boolean>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(entries).map(([root, defaultAutoPull]) => [
          ProjectId.make(root),
          { defaultAutoPull },
        ]),
      ),
    });

    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/clean"),
        project("/current"),
        project("/dirty"),
        project("/ahead"),
        project("/feature"),
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));

    assert.deepStrictEqual(pulled, ["/clean"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);
