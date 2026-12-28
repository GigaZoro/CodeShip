import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import { assert, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import { EventId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import * as BootService from "../cloud/bootService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { doctorCommand, runDoctor } from "./doctor.ts";
import { publishServer } from "./service.testkit.ts";
import * as DatabaseMaintenanceModule from "../persistence/DatabaseMaintenance.ts";
import { DatabaseMaintenance } from "../persistence/DatabaseMaintenance.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { WORKTREE_OWNERSHIP_SCHEMA_SQL } from "../persistence/CodeShipMigrations/078_WorktreeOwnership.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { makePersistedServerRuntimeState } from "../serverRuntimeState.ts";

// An empty home, so no boot service unit installed on this machine is read.
const layerHost = Layer.mergeAll(
  ProcessRunner.layer,
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ),
  Layer.succeed(HostProcess.Environment, {}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** `t3 doctor --fix` with an installed service that runs `restart` when it starts again. */
const doctor = (input: {
  readonly baseDir: string;
  readonly dryRun: boolean;
  readonly calls: string[];
  readonly restart: Effect.Effect<unknown>;
}) =>
  runDoctor(
    {
      baseDir: input.baseDir,
      serverRuntimeStatePath: `${input.baseDir}/userdata/server-runtime.json`,
      dbPath: `${input.baseDir}/userdata/statev2.sqlite`,
      settingsPath: `${input.baseDir}/userdata/settings.json`,
    },
    { fix: true, dryRun: input.dryRun, interactive: false },
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(BootService.BootService)({
          status: Effect.succeed({
            supported: true,
            installed: true,
            current: true,
            unitPath: "/home/me/.config/systemd/user/t3code.service",
            logPath: "/home/me/.t3/userdata/logs/boot-service.log",
          }),
          withStopped: (operation) =>
            Effect.sync(() => input.calls.push("pause")).pipe(
              Effect.andThen(operation),
              Effect.ensuring(
                Effect.sync(() => input.calls.push("resume")).pipe(Effect.andThen(input.restart)),
              ),
              Effect.map((result) => ({ result, restarted: true })),
            ),
        }),
        Layer.succeed(DatabaseMaintenance, {
          inspect: () =>
            Effect.succeed({
              databaseBytes: 2000,
              reclaimableBytes: 1000,
              fragmentedBytes: 0,
              unstrippedToolImageBytes: 0,
              incrementalVacuumEnabled: false,
              legacyOnlyRecords: null,
              legacyDatabaseBytes: 4000,
            }),
          compact: (_path, options) =>
            Effect.sync(() => {
              input.calls.push(`compact:${options!.toolOutputAfterDays}`);
              return {
                beforeBytes: 2000,
                afterBytes: 1000,
                deletedEventCount: 1,
                deletedReceiptCount: 0,
              };
            }),
          removeLegacyDatabase: () => Effect.sync(() => input.calls.push("remove legacy")),
        }),
      ),
    ),
  );

it.layer(layerHost)("t3 doctor", (it) => {
  it.effect("warns about stale worktree releases", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const dbPath = path.join(stateDir, "statev2.sqlite");
      yield* Effect.acquireUseRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
        (db) =>
          Effect.sync(() => {
            for (const stmt of WORKTREE_OWNERSHIP_SCHEMA_SQL) db.exec(stmt);
            db.prepare(
              `INSERT INTO workspaces (
                id, canonical_path, folded_path, workspace_kind, state, release_stage,
                queued_at, created_at, updated_at
              ) VALUES (?, ?, ?, 'worktree', 'active', 'queued', ?, ?, ?)`,
            ).run(
              "0".repeat(64),
              "/tmp/stale-worktree",
              "/tmp/stale-worktree",
              "1970-01-01T00:00:00.000Z",
              "1970-01-01T00:00:00.000Z",
              "1970-01-01T00:00:00.000Z",
            );
          }),
        (db) => Effect.sync(() => db.close()),
      );
      yield* TestClock.adjust("48 hours");
      yield* doctor({ baseDir, dryRun: true, calls: [], restart: Effect.void });
      expect(yield* TestConsole.warnLines).toContain(
        "Worktree releases: 1 pending, 1 stale, oldest pending 48 hours. Run `t3 thread release-queue` to see each hold and its reason.",
      );
    }).pipe(Effect.provide(TestConsole.layer)),
  );
  it.effect(
    "--fix reclaims space with the service paused and keeps the V1 database, and --dry-run changes nothing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-test-" });
        const calls: string[] = [];
        const restart = publishServer(fs, baseDir);
        yield* doctor({ baseDir, dryRun: true, calls, restart });
        assert.deepEqual(calls, []);
        yield* doctor({ baseDir, dryRun: false, calls, restart });
        // The retention default applies when settings.json says nothing.
        assert.deepEqual(calls, ["pause", "compact:7", "resume"]);
      }),
  );

  it.effect("--fix removes tool output after the days stored in settings.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-test-" });
      yield* fs.makeDirectory(`${baseDir}/userdata`, { recursive: true });
      yield* fs.writeFileString(
        `${baseDir}/userdata/settings.json`,
        JSON.stringify({ storageCleanup: { toolOutputAfterDays: 3 } }),
      );
      const calls: string[] = [];
      yield* doctor({ baseDir, dryRun: false, calls, restart: publishServer(fs, baseDir) });
      assert.deepEqual(calls, ["pause", "compact:3", "resume"]);
    }),
  );

  // regression: `t3 doctor --fix` returned before the service it restarted served
  it.effect("--fix says so when the service it restarted never serves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-test-" });
      const restarted = yield* Deferred.make<void>();
      const run = yield* doctor({
        baseDir,
        dryRun: false,
        calls: [],
        restart: Deferred.succeed(restarted, undefined),
      }).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(restarted);
      yield* TestClock.adjust("2 minutes");

      expect(yield* Fiber.join(run)).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringContaining("did not start within 2 minutes"),
      });
    }),
  );
});

it.effect("doctor --dry-run leaves the data directory and uploads alone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-dry-run-" });
    const stateDir = path.join(baseDir, "userdata");
    const attachmentsDir = path.join(stateDir, "attachments");
    const upload = path.join(attachmentsDir, "upload.part");
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* fs.writeFileString(upload, "partial upload");
    yield* fs.utimes(upload, 0, 0);
    yield* TestClock.setTime(2 * 60 * 60 * 1_000);
    yield* SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql`CREATE TABLE fixture (id INTEGER)`),
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "statev2.sqlite") })),
    );

    yield* Command.runWith(doctorCommand, { version: "0.0.0" })([
      "--base-dir",
      baseDir,
      "--fix",
      "--dry-run",
    ]).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_PORT: "3773",
              T3CODE_TRACE_FILE: path.join(baseDir, "trace", "trace.ndjson"),
            },
          }),
        ),
      ),
    );

    assert.isTrue(yield* fs.exists(upload));
    assert.deepEqual(yield* fs.readDirectory(baseDir), ["userdata"]);
    assert.deepEqual((yield* fs.readDirectory(stateDir)).toSorted(), [
      "attachments",
      "statev2.sqlite",
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(layerHost, NetService.layer))),
);

it.effect(
  "--fix locks the home while the service is paused, names a server that holds it, keeps the V1 database, and --dry-run changes nothing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-" });
      const serverRuntimeStatePath = path.join(stateDir, "server-runtime.json");
      const calls: string[] = [];
      const services =
        yield* Effect.context<Effect.Services<ReturnType<typeof acquireServerOwnership>>>();
      // Stands in for a server launched for the same home, for example over SSH.
      const startServer = Effect.scoped(acquireServerOwnership(serverRuntimeStatePath)).pipe(
        Effect.result,
        Effect.map((result) =>
          calls.push(result._tag === "Success" ? "server started" : result.failure._tag),
        ),
        Effect.provide(services),
      );
      const doctor = (dryRun: boolean) =>
        runDoctor(
          {
            baseDir: stateDir,
            settingsPath: path.join(stateDir, "settings.json"),
            dbPath: path.join(stateDir, "statev2.sqlite"),
            serverRuntimeStatePath,
          },
          { fix: true, dryRun, interactive: false },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(BootService.BootService)({
                withStopped: (operation) =>
                  Effect.sync(() => calls.push("pause")).pipe(
                    Effect.andThen(operation),
                    Effect.ensuring(Effect.sync(() => calls.push("resume"))),
                    Effect.map((result) => ({ result, restarted: false })),
                  ),
              }),
              Layer.succeed(DatabaseMaintenance, {
                inspect: () =>
                  Effect.succeed({
                    databaseBytes: 2000,
                    reclaimableBytes: 1000,
                    fragmentedBytes: 0,
                    unstrippedToolImageBytes: 0,
                    incrementalVacuumEnabled: false,
                    legacyDatabaseBytes: 4000,
                    legacyOnlyRecords: { projects: 0, threads: 0 },
                  }),
                compact: () =>
                  startServer.pipe(
                    Effect.map(() => {
                      calls.push("compact");
                      return {
                        beforeBytes: 2000,
                        afterBytes: 1000,
                        deletedEventCount: 1,
                        deletedReceiptCount: 0,
                      };
                    }),
                  ),
                removeLegacyDatabase: () => Effect.sync(() => calls.push("remove legacy")),
              }),
            ),
          ),
        );
      yield* doctor(true);
      assert.deepEqual(calls, []);
      yield* doctor(false);
      yield* startServer;
      assert.deepEqual(calls, [
        "pause",
        "ServerAlreadyRunningError",
        "compact",
        "resume",
        "server started",
      ]);

      calls.length = 0;
      const state = yield* makePersistedServerRuntimeState({
        config: { host: undefined, devUrl: undefined },
        port: 3773,
      });
      const refused = yield* Effect.scoped(
        acquireServerOwnership(serverRuntimeStatePath).pipe(
          Effect.tap((owner) => owner.publish(state)),
          Effect.andThen(doctor(false)),
        ),
      ).pipe(Effect.flip);
      assert.equal(
        refused.message,
        `Stop T3.CodeShip server process ${state.pid}, which the background service did not start, before repairing the database.`,
      );
      assert.deepEqual(calls, ["pause", "resume"]);
    }).pipe(Effect.provide(layerHost)),
);

it.effect("reports sizes just under the next unit in that unit", () =>
  Effect.gen(function* () {
    yield* runDoctor(
      {
        baseDir: "/test",
        settingsPath: "/test/settings.json",
        dbPath: "/test/statev2.sqlite",
        serverRuntimeStatePath: "/test/server-runtime.json",
      },
      { fix: false, dryRun: true },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BootService.BootService)({}),
          Layer.mock(DatabaseMaintenance)({
            inspect: () =>
              Effect.succeed({
                databaseBytes: 1024 ** 3 - 4096,
                reclaimableBytes: 1024 ** 2 - 512,
                fragmentedBytes: 0,
                unstrippedToolImageBytes: 0,
                incrementalVacuumEnabled: true,
                legacyDatabaseBytes: null,
                legacyOnlyRecords: null,
              }),
          }),
        ),
      ),
    );
    const [summary] = yield* TestConsole.logLines;
    assert.strictEqual(summary, "Database: 1.00 GiB, 1.0 MiB free, about 0 KiB fragmented.");
  }).pipe(Effect.provide(Layer.merge(layerHost, TestConsole.layer))),
);

it.effect("warns how long reclaiming can take and reports each step with its elapsed time", () =>
  Effect.gen(function* () {
    const output: string[] = [];
    const steps = [
      ["prune-events", "65 seconds"],
      ["vacuum", "701 seconds"],
      ["rebuild-search", "1 second"],
      ["checkpoint", "1 second"],
    ] as const;
    const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const path = yield* Path.Path;
    yield* runDoctor(
      {
        baseDir: stateDir,
        settingsPath: path.join(stateDir, "settings.json"),
        dbPath: path.join(stateDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      },
      { fix: true, dryRun: false, interactive: false },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BootService.BootService)({
            withStopped: (operation) =>
              Effect.sync(() => output.push("<pause>")).pipe(
                Effect.andThen(operation),
                Effect.ensuring(Effect.sync(() => output.push("<resume>"))),
                Effect.map((result) => ({ result, restarted: false })),
              ),
          }),
          Layer.succeed(DatabaseMaintenance, {
            inspect: () =>
              Effect.succeed({
                databaseBytes: 12.8 * 1024 ** 3,
                reclaimableBytes: 0,
                fragmentedBytes: 0,
                unstrippedToolImageBytes: 0,
                incrementalVacuumEnabled: false,
                legacyDatabaseBytes: null,
                legacyOnlyRecords: null,
              }),
            compact: (_databasePath, _options, onStep) =>
              Effect.gen(function* () {
                for (const [step, duration] of steps) {
                  if (onStep) yield* onStep(step);
                  yield* TestClock.adjust(duration);
                }
                return {
                  beforeBytes: 12.8 * 1024 ** 3,
                  afterBytes: 12.8 * 1024 ** 3,
                  deletedEventCount: 0,
                  deletedReceiptCount: 0,
                };
              }),
            removeLegacyDatabase: () => Effect.void,
          }),
        ),
      ),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => {
          output.push(...args.join(" ").split("\n"));
        },
      }),
    );

    const paused = output.indexOf("<pause>");
    const resumed = output.indexOf("<resume>");
    assert.isAbove(paused, -1, "the repair must run with the service paused");
    const beforePause = output.slice(0, paused).join("\n");
    const description = beforePause.slice(beforePause.indexOf("Reclaim database space"));
    assert.include(description, "12.80 GiB", "the repair must state the database size up front");
    assert.match(description, /hour/, "the repair must warn it can take over an hour");
    const progress = output
      .slice(paused + 1, resumed)
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("Done"))
      .map((line) => /\[(\d+:\d{2})\]/.exec(line)?.[1] ?? `unprefixed: ${line}`);
    assert.deepEqual(
      progress,
      ["0:00", "1:05", "12:46", "12:47"],
      "each compaction step must print one line with the elapsed time as it starts",
    );
  }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "--fix detects and shrinks a database bloated with unstripped Read images even with zero free pages",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-read-images-" });
      const userdataDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(userdataDir, { recursive: true });
      const dbPath = path.join(userdataDir, "statev2.sqlite");
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:doctor-read-images");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const readBase64 = Buffer.alloc(300_000, 7).toString("base64");
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("event:doctor-img:created"),
          type: "thread.created",
          threadId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project:doctor-img"),
            title: "Active chat with Read images",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "claude-opus-5-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        ...Array.from({ length: 4 }, (_, index): OrchestrationV2DomainEvent => ({
          id: EventId.make(`event:doctor-img:read:${index}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${threadId}:read:${index}`),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            title: "Read",
            type: "dynamic_tool",
            toolName: "Read",
            viewedImagePath: `/workspace/shot-${index}.png`,
            input: { file_path: `/workspace/shot-${index}.png` },
            output: {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: readBase64 },
                },
              ],
            },
          },
        })),
      ];

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      }).pipe(
        Effect.provide(
          EventSink.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
            Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
          ),
        ),
      );

      const beforeSize = Number((yield* fs.stat(dbPath)).size);
      const doctorDeps = Layer.mergeAll(
        Layer.mock(BootService.BootService)({
          withStopped: (operation) =>
            operation.pipe(Effect.map((result) => ({ result, restarted: false }))),
        }),
        DatabaseMaintenanceModule.layer,
      );
      const paths = {
        baseDir,
        settingsPath: path.join(userdataDir, "settings.json"),
        dbPath,
        serverRuntimeStatePath: path.join(userdataDir, "server-runtime.json"),
      };

      const fixLogs: Array<string> = [];
      yield* runDoctor(paths, { fix: true, dryRun: false, interactive: false }).pipe(
        Effect.provide(doctorDeps),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => fixLogs.push(args.join(" ")),
          warn: () => {},
        }),
      );
      const fixOutput = fixLogs.join("\n");
      assert.include(fixOutput, "unstripped tool images");
      assert.include(fixOutput, "Reclaim database space (recommended)");
      assert.include(fixOutput, "without rewriting the whole database");
      assert.include(fixOutput, "Reclaiming freed database pages in place");
      assert.notInclude(fixOutput, "Rewriting the database file");
      assert.notInclude(fixOutput, "Nothing to repair.");

      const afterSize = Number((yield* fs.stat(dbPath)).size);
      assert.isBelow(afterSize, beforeSize - 2_000_000);

      // A follow-up dry run now sees zero pending unstripped images.
      const afterLogs: Array<string> = [];
      yield* runDoctor(paths, { fix: false, dryRun: true, interactive: false }).pipe(
        Effect.provide(doctorDeps),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => afterLogs.push(args.join(" ")),
          warn: () => {},
        }),
      );
      assert.include(afterLogs.join("\n"), "Nothing to repair.");
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "--fix discloses possible full rewrite up front when post-cleanup fragmentation crosses the vacuum threshold",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-threshold-" });
      const userdataDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(userdataDir, { recursive: true });
      const dbPath = path.join(userdataDir, "statev2.sqlite");
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const threadId = ThreadId.make("thread:doctor-threshold");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      // Medium-sized inline-page Read images shrink in place inside B-tree leaf pages, increasing
      // intra-page unused bytes (fragmentation) across the threshold during cleanup.
      const readBase64 = Buffer.alloc(1_200, 7).toString("base64");
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("event:doctor-th:created"),
          type: "thread.created",
          threadId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project:doctor-th"),
            title: "Threshold crossing chat",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "claude-opus-5-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        ...Array.from({ length: 30 }, (_, index): OrchestrationV2DomainEvent => ({
          id: EventId.make(`event:doctor-th:read:${index}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${threadId}:read:${index}`),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            title: "Read",
            type: "dynamic_tool",
            toolName: "Read",
            viewedImagePath: `/workspace/th-${index}.png`,
            input: { file_path: `/workspace/th-${index}.png` },
            output: {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: readBase64 },
                },
              ],
            },
          },
        })),
      ];

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      }).pipe(
        Effect.provide(
          EventSink.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
            Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
          ),
        ),
      );

      const doctorDeps = Layer.mergeAll(
        Layer.mock(BootService.BootService)({
          withStopped: (operation) =>
            operation.pipe(Effect.map((result) => ({ result, restarted: false }))),
        }),
        DatabaseMaintenanceModule.layer,
      );
      const before = yield* Effect.gen(function* () {
        const maint = yield* DatabaseMaintenance;
        return yield* maint.inspect(dbPath);
      }).pipe(Effect.provide(doctorDeps));
      assert.isTrue(before.incrementalVacuumEnabled);
      assert.isAbove(before.unstrippedToolImageBytes, 40_000);

      // Set threshold 1 byte above pre-cleanup fragmentation so shrinking rows crosses it mid-repair.
      const thresholdBytes = before.fragmentedBytes + 1;
      const paths = {
        baseDir,
        settingsPath: path.join(userdataDir, "settings.json"),
        dbPath,
        serverRuntimeStatePath: path.join(userdataDir, "server-runtime.json"),
      };

      const fixLogs: Array<string> = [];
      yield* runDoctor(paths, { fix: true, dryRun: false, interactive: false }).pipe(
        Effect.provide(doctorDeps),
        Effect.provideService(
          DatabaseMaintenanceModule.FullVacuumFragmentationThresholdBytes,
          thresholdBytes,
        ),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => fixLogs.push(args.join(" ")),
          warn: () => {},
        }),
      );
      const output = fixLogs.join("\n");
      // Doctor must never promise in-place-only reclamation when post-cleanup fragmentation can cross.
      assert.notInclude(output, "without rewriting the whole database");
      assert.include(output, "checks fragmentation after cleanup:");
      assert.include(output, "otherwise returns freed pages in place");
      assert.include(output, "temporary disk space");
      assert.include(output, "Rewriting the database file");
      assert.include(output, "Rebuilding the search index");

      const after = yield* Effect.gen(function* () {
        const maint = yield* DatabaseMaintenance;
        return yield* maint.inspect(dbPath);
      }).pipe(Effect.provide(doctorDeps));
      assert.equal(after.unstrippedToolImageBytes, 0);
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "--fix discloses conditional rewrite and runs incremental vacuum when cleanup lowers fragmentation below the threshold",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-downward-" });
      const userdataDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(userdataDir, { recursive: true });
      const dbPath = path.join(userdataDir, "statev2.sqlite");
      const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
      const deletedThreadId = ThreadId.make("thread:doctor-downward-deleted");
      const liveThreadId = ThreadId.make("thread:doctor-downward-live");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      // Each ~1.5 KiB row leaves ~1 KiB unused inside its 4 KiB B-tree leaf page. Purging the
      // deleted thread frees those leaf pages onto the freelist, lowering dbstat unused bytes
      // strictly below the pre-cleanup threshold so offline repair stays incremental.
      const padText = "x".repeat(1_500);
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("event:doctor-dn:live"),
          type: "thread.created",
          threadId: liveThreadId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: liveThreadId,
            projectId: ProjectId.make("project:doctor-dn"),
            title: "Live chat",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "claude-opus-5-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              rootThreadId: liveThreadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make("event:doctor-dn:deleted"),
          type: "thread.created",
          threadId: deletedThreadId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: deletedThreadId,
            projectId: ProjectId.make("project:doctor-dn"),
            title: "Deleted fragmented chat",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "claude-opus-5-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              rootThreadId: deletedThreadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: now,
          },
        },
        ...Array.from({ length: 120 }, (_, index): OrchestrationV2DomainEvent => ({
          id: EventId.make(`event:doctor-dn:item:${index}`),
          type: "turn-item.updated",
          threadId: deletedThreadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${deletedThreadId}:item:${index}`),
            threadId: deletedThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            title: "Read",
            type: "dynamic_tool",
            toolName: "Read",
            input: { file_path: `/workspace/dn-${index}.txt` },
            output: { text: padText },
          },
        })),
      ];

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      }).pipe(
        Effect.provide(
          EventSink.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
            Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
          ),
        ),
      );

      const doctorDeps = Layer.mergeAll(
        Layer.mock(BootService.BootService)({
          withStopped: (operation) =>
            operation.pipe(Effect.map((result) => ({ result, restarted: false }))),
        }),
        DatabaseMaintenanceModule.layer,
      );
      const before = yield* Effect.gen(function* () {
        const maint = yield* DatabaseMaintenance;
        return yield* maint.inspect(dbPath);
      }).pipe(Effect.provide(doctorDeps));
      assert.isTrue(before.incrementalVacuumEnabled);
      assert.isAbove(before.fragmentedBytes, 0);

      // Pin threshold at pre-cleanup fragmentation so pre-cleanup is >= threshold while purging
      // the deleted thread frees fragmented leaf pages and drops fragmentation below threshold.
      const thresholdBytes = before.fragmentedBytes;
      const paths = {
        baseDir,
        settingsPath: path.join(userdataDir, "settings.json"),
        dbPath,
        serverRuntimeStatePath: path.join(userdataDir, "server-runtime.json"),
      };

      const fixLogs: Array<string> = [];
      yield* runDoctor(paths, { fix: true, dryRun: false, interactive: false }).pipe(
        Effect.provide(doctorDeps),
        Effect.provideService(
          DatabaseMaintenanceModule.FullVacuumFragmentationThresholdBytes,
          thresholdBytes,
        ),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => fixLogs.push(args.join(" ")),
          warn: () => {},
        }),
      );
      const output = fixLogs.join("\n");
      // Must announce conditional post-cleanup decision (never a definite full rewrite), then run in place.
      assert.include(output, "checks fragmentation after cleanup:");
      assert.include(output, "otherwise returns freed pages in place");
      assert.notInclude(output, "Rewrites the whole ");
      assert.include(output, "Reclaiming freed database pages in place");
      assert.notInclude(output, "Rewriting the database file");
      assert.notInclude(output, "Rebuilding the search index");

      const after = yield* Effect.gen(function* () {
        const maint = yield* DatabaseMaintenance;
        return yield* maint.inspect(dbPath);
      }).pipe(Effect.provide(doctorDeps));
      assert.isBelow(after.fragmentedBytes, thresholdBytes);
    }).pipe(Effect.provide(layerHost)),
);
