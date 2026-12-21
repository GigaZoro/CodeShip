import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";
import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/serverUpdate";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { BOOT_SERVICE_LOG_FILE } from "./bootService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import * as UpdateDrain from "./updateDrain.ts";
import * as UpdateReceipts from "./updateReceipts.ts";

const at = (time: string) => `2026-11-30T${time}.000Z`;

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const run = (runId: string, threadId: string, providerInstanceId: string) =>
    sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id, status,
        requested_at, completed_at, payload_json
      ) VALUES (
        ${runId}, ${threadId}, 1, ${providerInstanceId}, ${providerInstanceId}, NULL, 'cancelled',
        ${at("09:50:00")}, ${at("10:01:45")}, '{}'
      )
    `;
  const notice = (runId: string, threadId: string, signal: string, updatedAt: string) =>
    sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        ${derive.runSignalTurnItem({ runId: RunId.make(runId), signal })}, ${threadId}, ${runId},
        99, 'system_notice', 'completed', ${updatedAt}, '{}'
      )
    `;
  const turn = (input: {
    readonly id: string;
    readonly threadId: string;
    readonly attemptId: string;
    readonly providerInstanceId: string;
    readonly startedAt: string;
    readonly completedAt: string;
    readonly ordinal?: number;
    readonly usage?: object;
  }) =>
    sql`
      INSERT INTO orchestration_v2_projection_run_attempts (
        attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_instance_id, provider_thread_id, status, payload_json
      ) VALUES (
        ${input.attemptId}, ${input.threadId}, ${`run:${input.id}`}, 1, 'node:root',
        ${input.providerInstanceId}, ${input.providerInstanceId}, 'provider-thread', 'completed',
        '{}'
      ) ON CONFLICT DO NOTHING
    `.pipe(
      Effect.andThen(
        sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
            status, started_at, completed_at, payload_json
          ) VALUES (
            ${input.id}, ${input.threadId}, ${`provider-thread:${input.threadId}`}, 'node:root',
            ${input.attemptId}, ${input.ordinal ?? 1}, 'completed', ${input.startedAt}, ${input.completedAt},
            ${JSON.stringify(input.usage === undefined ? {} : { turnTokenUsage: input.usage })}
          )
        `,
      ),
    );
  const command = (taskId: string, status: string, startedAt: string, endedAt: string) =>
    sql`
      INSERT INTO command_runs (
        task_id, thread_id, run_id, command, cwd, directory, status, started_at, deadline_at,
        ended_at, lost_reason
      ) VALUES (
        ${taskId}, 'thread-a', 'run-a', 'vp test run', '/repo', '/commands', ${status},
        ${startedAt}, ${at("11:00:00")}, ${endedAt}, ${status === "lost" ? "gone" : null}
      )
    `;
  return { run, notice, turn, command };
});

const launcher = (settledOutcome?: ServerSelfUpdateOutcome) =>
  Layer.succeed(
    ServiceLauncherClient.ServiceLauncherClient,
    ServiceLauncherClient.ServiceLauncherClient.of({
      managed: true,
      settledOutcome,
      protocol: undefined,
      requestUpdate: () => Effect.die("receipts never ask the launcher for an update"),
      prepareTrial: () => Effect.undefined,
      reportPreparing: Effect.void,
    }),
  );

/** Starts the receipts service as the given release would, against the same database and home. */
const boot = (baseDir: string, version: string, settledOutcome?: ServerSelfUpdateOutcome) =>
  UpdateReceipts.make({ version }).pipe(
    Effect.provide(
      Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), launcher(settledOutcome)),
    ),
  );

const withDatabase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, UpdateDrain.layer)));

it.layer(NodeServices.layer)("update receipts", (it) => {
  describe("a restart update", () => {
    it.effect(
      "writes exactly one receipt with versions, cut turns, lost commands and installer",
      () =>
        withDatabase(
          Effect.gen(function* () {
            const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
            const drain = yield* UpdateDrain.UpdateDrain;
            const rows = yield* seed;
            yield* TestClock.setTime(Date.parse(at("10:00:00")));
            yield* SubscriptionRef.update(drain, (state) => ({ ...state, holders: 1 }));
            const before = yield* boot(baseDir, "1.0.0");
            yield* rows.turn({
              id: "turn-before-a",
              threadId: "thread-a",
              attemptId: "attempt-a",
              providerInstanceId: "claude",
              startedAt: at("09:40:00"),
              completedAt: at("09:45:00"),
            });
            yield* rows.turn({
              id: "turn-before-b",
              threadId: "thread-b",
              attemptId: "attempt-b",
              providerInstanceId: "codex",
              startedAt: at("09:41:00"),
              completedAt: at("09:42:00"),
            });
            yield* TestClock.adjust(Duration.seconds(90));
            yield* before.recordHandoff({
              method: "boot-service",
              targetVersion: "1.1.0",
              updateId: "update-1",
            });

            // The shutdown cuts two Claude runs and one Codex run; an earlier restart and a
            // user's interrupt are not this update's cost.
            yield* rows.run("run-1", "thread-a", "claude");
            yield* rows.notice("run-1", "thread-a", "server-recovery", at("10:01:45"));
            yield* rows.run("run-2", "thread-c", "claude");
            yield* rows.notice("run-2", "thread-c", "server-recovery", at("10:02:10"));
            yield* rows.run("run-3", "thread-b", "codex");
            yield* rows.notice("run-3", "thread-b", "server-recovery", at("10:01:50"));
            yield* rows.run("run-4", "thread-d", "claude");
            yield* rows.notice("run-4", "thread-d", "interrupt-request", at("10:01:46"));
            yield* rows.run("run-5", "thread-e", "claude");
            yield* rows.notice("run-5", "thread-e", "server-recovery", at("08:00:00"));
            yield* rows.command("task-lost", "lost", at("09:30:00"), at("10:02:30"));
            yield* rows.command("task-done", "completed", at("09:30:00"), at("10:01:00"));
            yield* rows.command("task-lost-earlier", "lost", at("07:00:00"), at("08:00:00"));

            yield* TestClock.setTime(Date.parse(at("10:03:00")));
            const after = yield* boot(baseDir, "1.1.0", {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            });
            const settled = yield* after.settleAfterRestart;
            const again = yield* after.settleAfterRestart;
            // Recovery resumed thread A's run before the receipt settled; that turn is its first.
            yield* rows.turn({
              id: "turn-after-a",
              threadId: "thread-a",
              attemptId: "attempt-a2",
              providerInstanceId: "claude",
              startedAt: at("10:02:40"),
              completedAt: at("10:02:55"),
              ordinal: 2,
              usage: { inputTokens: 1000, cachedInputTokens: 250 },
            });
            yield* rows.turn({
              id: "turn-later-a",
              threadId: "thread-a",
              attemptId: "attempt-a3",
              providerInstanceId: "claude",
              startedAt: at("10:05:00"),
              completedAt: at("10:06:00"),
              ordinal: 3,
              usage: { inputTokens: 1000, cachedInputTokens: 900 },
            });
            const receipts = yield* after.list({ limit: 10 });

            expect(again).toBeUndefined();
            expect(receipts).toHaveLength(1);
            expect(receipts[0]).toEqual({
              ...settled,
              id: expect.any(String),
              method: "boot-service",
              track: "cold",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              runningVersion: "1.1.0",
              handedOffAt: at("10:01:30"),
              settledAt: at("10:03:00"),
              drainMs: 90_000,
              turnsCut: { claude: 2, codex: 1 },
              lostCommands: 1,
              installer: { outcome: "applied", exitCode: null, logPath: null, reason: null },
              firstTurnCache: [
                { threadId: "thread-a", providerInstanceId: "claude", cacheReadRatio: 0.25 },
                {
                  threadId: "thread-b",
                  providerInstanceId: "codex",
                  cacheReadRatio: "no-turn-yet",
                },
              ],
            });
          }),
        ),
    );

    it.effect("points a boot-service receipt at the installer log the launcher wrote", () =>
      withDatabase(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped();
          yield* TestClock.setTime(Date.parse(at("10:00:00")));
          const server = yield* boot(baseDir, "1.0.0");
          const config = yield* ServerConfig.ServerConfig.pipe(
            Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
          );
          const logPath = (yield* Path.Path).join(config.logsDir, BOOT_SERVICE_LOG_FILE);
          yield* fs.makeDirectory(config.logsDir, { recursive: true });
          yield* fs.writeFileString(logPath, "installer output\n");
          yield* server.recordHandoff({ method: "boot-service", targetVersion: "1.1.0" });

          const restarted = yield* boot(baseDir, "1.1.0");
          yield* restarted.settleAfterRestart;
          const receipts = yield* restarted.list({ limit: 10 });

          expect(receipts.map((receipt) => receipt.installer.logPath)).toEqual([logPath]);
        }),
      ),
    );

    it.effect("settles a desktop install that failed in place as failed, once", () =>
      withDatabase(
        Effect.gen(function* () {
          const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
          yield* TestClock.setTime(Date.parse(at("10:00:00")));
          const server = yield* boot(baseDir, "1.0.0");
          yield* server.recordHandoff({ method: "desktop-app", targetVersion: "1.1.0" });

          yield* server.recordInstallFailure("The desktop updater reported an error.");
          const restarted = yield* boot(baseDir, "1.0.0");
          const settledLater = yield* restarted.settleAfterRestart;
          const receipts = yield* restarted.list({ limit: 10 });

          expect(settledLater).toBeUndefined();
          expect(receipts.map((receipt) => receipt.installer)).toEqual([
            {
              outcome: "failed",
              exitCode: null,
              logPath: null,
              reason: "The desktop updater reported an error.",
            },
          ]);
        }),
      ),
    );

    it.effect("replaces a reported failure when the next start runs the new version", () =>
      withDatabase(
        Effect.gen(function* () {
          const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
          yield* TestClock.setTime(Date.parse(at("10:00:00")));
          const server = yield* boot(baseDir, "1.0.0");
          yield* server.recordHandoff({ method: "desktop-app", targetVersion: "1.1.0" });
          yield* server.recordInstallFailure("The desktop app did not report an install result.");

          yield* TestClock.setTime(Date.parse(at("10:04:00")));
          const restarted = yield* boot(baseDir, "1.1.0");
          const settled = yield* restarted.settleAfterRestart;
          const receipts = yield* restarted.list({ limit: 10 });

          expect(receipts.map((receipt) => [receipt.id, receipt.installer])).toEqual([
            [settled?.id, { outcome: "applied", exitCode: null, logPath: null, reason: null }],
          ]);
        }),
      ),
    );

    it.effect.each([
      ["rolls back", "1.0.0", "rolled-back", "rolled-back"],
      ["does not apply", "1.0.0", undefined, "not-applied"],
    ] as const)("records an update that %s", ([, runningVersion, launcherStatus, outcome]) =>
      withDatabase(
        Effect.gen(function* () {
          const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
          yield* TestClock.setTime(Date.parse(at("10:00:00")));
          const server = yield* boot(baseDir, "1.0.0");
          yield* server.recordHandoff({
            method: "boot-service",
            targetVersion: "1.1.0",
            updateId: "update-2",
          });

          const restarted = yield* boot(
            baseDir,
            runningVersion,
            launcherStatus === undefined
              ? undefined
              : {
                  id: "update-2",
                  fromVersion: "1.0.0",
                  targetVersion: "1.1.0",
                  status: launcherStatus,
                  reason: "The new release did not start.",
                },
          );
          const receipt = yield* restarted.settleAfterRestart;

          expect(receipt?.installer.outcome).toBe(outcome);
        }),
      ),
    );

    it.effect(
      "records pre-install failures and held attempts without draining or cutting work",
      () =>
        withDatabase(
          Effect.gen(function* () {
            const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
            yield* TestClock.setTime(Date.parse(at("10:00:00")));
            const server = yield* boot(baseDir, "1.0.0");
            const reason =
              "Database backup precondition failed (db-pin-failed): the SQLite WAL could not be pinned before updating. The server was not stopped.";
            yield* server.recordPreInstallFailure({
              method: "boot-service",
              targetVersion: "1.1.0",
              reason,
            });
            expect(
              yield* server.recordHold({
                method: "boot-service",
                targetVersion: "1.1.0",
                reason,
                holdKey: "1.1.0:db-pin-failed:1",
              }),
            ).toBe(true);
            // Retrying the same holdKey is idempotent and does not insert a duplicate row.
            expect(
              yield* server.recordHold({
                method: "boot-service",
                targetVersion: "1.1.0",
                reason,
                holdKey: "1.1.0:db-pin-failed:1",
              }),
            ).toBe(true);

            const receipts = yield* server.list({ limit: 10 });
            expect(receipts).toHaveLength(2);
            expect(receipts[0]).toMatchObject({
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              runningVersion: "1.0.0",
              drainMs: 0,
              turnsCut: {},
              lostCommands: 0,
              installer: { outcome: "not-applied", exitCode: null, reason },
              hold: { reason },
              firstTurnCache: [],
            });
            expect(receipts[1]).toMatchObject({
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              runningVersion: "1.0.0",
              drainMs: 0,
              turnsCut: {},
              lostCommands: 0,
              installer: { outcome: "failed", exitCode: null, reason },
              firstTurnCache: [],
            });
            expect(receipts[1]?.hold).toBeUndefined();

            const sql = yield* SqlClient.SqlClient;
            yield* sql`DROP TABLE server_update_receipts`;
            expect(
              yield* server.recordHold({
                method: "boot-service",
                targetVersion: "1.1.0",
                reason,
                holdKey: "1.1.0:db-pin-failed:2",
              }),
            ).toBe(false);
          }),
        ),
    );
  });
});
