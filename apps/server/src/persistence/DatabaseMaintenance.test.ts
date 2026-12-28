import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as Sqlite from "./Sqlite.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const COMMAND_OUTPUT_BYTES = 1_000_000;

/** An archived chat whose one finished command printed `COMMAND_OUTPUT_BYTES` of output at `at`. */
function archivedChatWithOutput(key: string, at: DateTime.Utc) {
  const threadId = ThreadId.make(`thread:${key}`);
  const instanceId = ProviderInstanceId.make("codex");
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`event:${key}:created`),
      type: "thread.created",
      threadId,
      providerInstanceId: instanceId,
      occurredAt: at,
      payload: {
        id: threadId,
        projectId: ProjectId.make(`project:${key}`),
        title: key,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: at,
        updatedAt: at,
        archivedAt: at,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    },
    {
      id: EventId.make(`event:${key}:command`),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: {
        id: TurnItemId.make(`${threadId}:command`),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        title: "cat build.log",
        type: "command_execution",
        input: "cat build.log",
        output: "x".repeat(COMMAND_OUTPUT_BYTES),
        exitCode: 0,
      },
    },
  ];
  return { threadId, events };
}

it.layer(DatabaseMaintenance.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "DatabaseMaintenance",
  (it) => {
    it.effect("reports an unreadable database as an inspection failure", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-inspect-" }),
          "statev2.sqlite",
        );
        yield* fs.writeFileString(dbPath, "not a database");
        const failure = yield* Effect.flip(maintenance.inspect(dbPath));
        assert.equal(failure._tag, "DatabaseInspectError");
      }),
    );

    it.effect("estimates space that shrunken rows left inside pages, which VACUUM returns", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-fragmented-" }),
          "statev2.sqlite",
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE rows (id INTEGER PRIMARY KEY, value BLOB)`;
          yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
            INSERT INTO rows SELECT i, zeroblob(500) FROM n`;
          // Shrinking rows in place, as removing tool output does, leaves their pages partly empty.
          yield* sql`UPDATE rows SET value = zeroblob(20)`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const fragmented = (yield* maintenance.inspect(dbPath)).fragmentedBytes;
        assert.isAbove(fragmented, 500_000);

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`VACUUM`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.isBelow((yield* maintenance.inspect(dbPath)).fragmentedBytes, fragmented / 4);
      }).pipe(Effect.scoped),
    );

    it.effect("reports and deletes only the database from before 0.1.0", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-" });
        const dbPath = path.join(userdata, "statev2.sqlite");
        const legacy = path.join(userdata, "state.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY)`;
          yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY)`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);

        const openLegacy = NodeSqliteClient.layer({ filename: legacy });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE v1_data (value TEXT)`;
          yield* sql`INSERT INTO v1_data VALUES ('rollback')`;
          yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
          yield* sql`CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
          yield* sql`INSERT INTO projection_projects VALUES ('legacy-project', NULL)`;
          yield* sql`INSERT INTO projection_threads VALUES ('legacy-thread', NULL), ('deleted-thread', '2026-10-01')`;
        }).pipe(Effect.provide(openLegacy));
        assert.isAbove((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes ?? 0, 0);

        assert.deepEqual((yield* maintenance.inspect(dbPath)).legacyOnlyRecords, {
          projects: 1,
          threads: 1,
        });
        const missing = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
        assert.equal(missing._tag, "LegacyDatabaseHasUnmigratedRecordsError");
        assert.isTrue(yield* fs.exists(legacy));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO projection_projects VALUES ('legacy-project')`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('legacy-thread')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.deepEqual((yield* maintenance.inspect(dbPath)).legacyOnlyRecords, {
          projects: 0,
          threads: 0,
        });

        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM v1_data`;
          const failure = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
          assert.deepEqual(yield* sql`SELECT value FROM v1_data`, [{ value: "rollback" }]);
          return failure;
        }).pipe(Effect.provide(openLegacy));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.isTrue(yield* fs.exists(legacy));

        yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (service) =>
          service.removeLegacyDatabase(dbPath),
        ).pipe(
          Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              Effect.gen(function* () {
                if (target === legacy) {
                  yield* Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    yield* sql`PRAGMA busy_timeout = 0`;
                    yield* sql`BEGIN EXCLUSIVE`;
                    yield* sql`COMMIT`;
                  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacy })));
                  // Create sidecars after the probe closes so only Doctor can remove them.
                  yield* fs.writeFileString(`${legacy}-wal`, "leftover WAL");
                  yield* fs.writeFileString(`${legacy}-shm`, "leftover SHM");
                }
                yield* fs.remove(target, options);
              }),
          }),
        );
        assert.isFalse(yield* fs.exists(legacy));
        assert.isFalse(yield* fs.exists(`${legacy}-wal`));
        assert.isFalse(yield* fs.exists(`${legacy}-shm`));
        assert.isTrue(yield* fs.exists(dbPath));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);
      }),
    );

    it.effect("runs a repair requested from Settings once and keeps its failure for Settings", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-requested-reclaim-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        const files = DatabaseMaintenance.reclaimFiles(path, dbPath);
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        const autoVacuum = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`,
        ).pipe(
          Effect.map((rows) => rows[0]?.auto_vacuum),
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        // Every server exit runs this; without a request it must leave the database alone.
        yield* DatabaseMaintenance.runRequestedReclaim(dbPath);
        assert.equal(yield* autoVacuum, 0);

        yield* fs.writeFileString(files.request, "");
        yield* fs.writeFileString(files.failure, "an earlier failure");
        yield* DatabaseMaintenance.runRequestedReclaim(dbPath);
        assert.isFalse(yield* fs.exists(files.request));
        assert.isFalse(yield* fs.exists(files.failure));
        assert.equal(yield* autoVacuum, 2);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

        const brokenPath = path.join(baseDir, "broken", "statev2.sqlite");
        const broken = DatabaseMaintenance.reclaimFiles(path, brokenPath);
        yield* fs.makeDirectory(path.dirname(brokenPath));
        yield* fs.writeFileString(brokenPath, "not a database");
        yield* fs.writeFileString(broken.request, "");
        yield* DatabaseMaintenance.runRequestedReclaim(brokenPath);
        assert.isFalse(
          yield* fs.exists(broken.request),
          "a failed repair must not rerun on every exit",
        );
        assert.equal(
          yield* fs.readFileString(broken.failure),
          new DatabaseMaintenance.DatabaseCompactError({ path: brokenPath, cause: null }).message,
        );
      }),
    );

    it.effect("refuses a repair whose copies would not fit on disk", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-reclaim-space-" }),
          "statev2.sqlite",
        );
        assert.isNull(yield* DatabaseMaintenance.reclaimSpaceShortfall(dbPath, 1024));
        const huge = 2 ** 60;
        const shortfall = yield* DatabaseMaintenance.reclaimSpaceShortfall(dbPath, huge);
        assert.isAtLeast(shortfall?.neededBytes ?? 0, huge);
        assert.isBelow(shortfall?.freeBytes ?? Infinity, huge);
      }),
    );

    it.effect("compacts an existing database offline only once its server has stopped", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        // Opening the database migrates it.
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
          yield* sql`CREATE TABLE discarded_data (value BLOB)`;
          yield* sql`INSERT INTO discarded_data VALUES (zeroblob(4194304))`;
          yield* sql`DROP TABLE discarded_data`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            )
            VALUES (
              'message-1', 'thread-1', NULL, NULL, 'user', 0,
              '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '{"text":"needle"}'
            )
          `;
          // An index that drifted from its rows, as a renumbering VACUUM would leave it.
          yield* sql`
            INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
            VALUES ('delete-all')
          `;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          yield* sql`INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count
          ) VALUES ('imported', '2026-10-17', '2026-10-17', '2026-10-17', 0)`;
          yield* sql`WITH RECURSIVE history(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 51
          ) INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
          ) SELECT 'legacy-' || n, 'thread', 'imported', '2026-10-17', 0, 'accepted', 'legacy' FROM history`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const sizeBefore = (yield* fs.stat(dbPath)).size;
        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM retained_data`;
          return yield* maintenance.compact(dbPath, { toolOutputAfterDays: 7 }).pipe(Effect.flip);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.equal((yield* fs.stat(dbPath)).size, sizeBefore);

        const clock = yield* Clock.Clock;
        const pauses: number[] = [];
        let activeNanos = 0n;
        const steps: string[] = [];
        const result = yield* maintenance
          .compact(dbPath, { toolOutputAfterDays: 7 }, (step) =>
            Effect.sync(() => steps.push(step)),
          )
          .pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              // Exceed the background budget whenever the compactor checks elapsed time.
              monotonicTimeNanos: Effect.sync(() => (activeNanos += 30_000_000n)),
              sleep: (duration) =>
                Effect.sync(() => {
                  pauses.push(Duration.toMillis(duration));
                }),
            }),
          );
        assert.deepEqual(pauses, [], "offline doctor must not throttle compaction");
        assert.deepEqual(steps, ["prune-events", "vacuum", "rebuild-search", "checkpoint"]);
        assert.equal(result.deletedReceiptCount, 51);
        assert.isBelow(result.afterBytes, result.beforeBytes - 3 * 1024 * 1024);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
          assert.deepEqual(
            yield* sql`
              SELECT messages.message_id AS "messageId"
              FROM orchestration_v2_message_search AS search
              INNER JOIN orchestration_v2_projection_messages AS messages
                ON messages.rowid = search.rowid
              WHERE orchestration_v2_message_search MATCH '"needle"'
            `,
            [{ messageId: "message-1" }],
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
      }),
    );

    it.effect("removes expired tool output before VACUUM and keeps newer output", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-output-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        const idle = archivedChatWithOutput(
          "idle",
          DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
        );
        const recent = archivedChatWithOutput(
          "recent",
          DateTime.makeUnsafe("2026-11-10T00:00:00.000Z"),
        );
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: [...idle.events, ...recent.events] });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        }).pipe(
          Effect.provide(
            EventSink.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  EventStore.layer,
                  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
                ),
              ),
              Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
            ),
          ),
        );

        // Seven days before now falls between the two chats' last activity.
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-13T00:00:00.000Z")),
        );
        const result = yield* maintenance.compact(dbPath, { toolOutputAfterDays: 7 });

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(
            yield* sql`
              SELECT stream_id AS "threadId"
              FROM orchestration_events
              WHERE event_type = 'turn-item.updated'
                AND json_extract(payload_json, '$.output') IS NOT NULL
            `,
            [{ threadId: recent.threadId }],
          );
          assert.deepEqual(
            yield* sql`
              SELECT thread_id AS "threadId"
              FROM orchestration_v2_projection_turn_items
              WHERE json_extract(payload_json, '$.output') IS NOT NULL
            `,
            [{ threadId: recent.threadId }],
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        // VACUUM returns the removed output's pages only when the removal runs before it.
        assert.isBelow(result.afterBytes, result.beforeBytes - COMMAND_OUTPUT_BYTES);
      }).pipe(Effect.scoped),
    );

    it.effect("strips unserved Read image bytes from active chats offline before VACUUM", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-read-image-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        const now = DateTime.makeUnsafe("2026-11-13T00:00:00.000Z");
        const threadId = ThreadId.make("thread:active-read-image");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const readBase64 = Buffer.alloc(600_000, 7).toString("base64");
        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("event:active-img:created"),
            type: "thread.created",
            threadId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: threadId,
              projectId: ProjectId.make("project:active-img"),
              title: "Active chat with Read image",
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
          {
            id: EventId.make("event:active-img:read"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:read`),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              title: "Read",
              type: "dynamic_tool",
              toolName: "Read",
              viewedImagePath: "/workspace/huge.png",
              input: { file_path: "/workspace/huge.png" },
              output: {
                content: [
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: readBase64 },
                  },
                ],
                structuredContent: {
                  type: "image",
                  file: { base64: readBase64, type: "image/png", originalSize: 600_000 },
                },
              },
            },
          },
        ];

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        }).pipe(
          Effect.provide(
            EventSink.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  EventStore.layer,
                  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
                ),
              ),
              Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
            ),
          ),
        );

        const inspectedBefore = yield* maintenance.inspect(dbPath);
        assert.isAbove(inspectedBefore.unstrippedToolImageBytes, 2_000_000);
        assert.isTrue(inspectedBefore.incrementalVacuumEnabled);

        const steps: Array<string> = [];
        const result = yield* maintenance.compact(dbPath, { toolOutputAfterDays: 7 }, (step) =>
          Effect.sync(() => {
            steps.push(step);
          }),
        );
        // Incremental auto_vacuum + low fragmentation reclaims freed overflow pages in place without full VACUUM.
        assert.deepEqual(steps, ["prune-events", "incremental-vacuum", "checkpoint"]);
        // Both event and projection stored ~1.6 MB of base64 each (~3.2 MB total) on an active chat.
        assert.isBelow(result.afterBytes, result.beforeBytes - 2_000_000);
        assert.equal((yield* maintenance.inspect(dbPath)).unstrippedToolImageBytes, 0);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [eventRow] = yield* sql<{ readonly bytes: number }>`
            SELECT octet_length(payload_json) AS bytes
            FROM orchestration_events
            WHERE event_id = 'event:active-img:read'
          `;
          const [itemRow] = yield* sql<{ readonly bytes: number }>`
            SELECT octet_length(payload_json) AS bytes
            FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id = ${`${threadId}:read`}
          `;
          assert.isBelow(eventRow!.bytes, 4_096);
          assert.isBelow(itemRow!.bytes, 4_096);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
      }).pipe(Effect.scoped),
    );

    it.effect(
      "inspects and repairs a raw projection row offline even when saved backfill cursors are past MAX(rowid)",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-compact-cursor-behind-",
          });
          const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
          const now = DateTime.makeUnsafe("2026-11-13T00:00:00.000Z");
          const threadId = ThreadId.make("thread:cursor-behind");
          const instanceId = ProviderInstanceId.make("claudeAgent");
          const readBase64 = Buffer.alloc(600_000, 7).toString("base64");
          const itemId = TurnItemId.make(`${threadId}:read`);

          yield* Effect.gen(function* () {
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("event:cb:created"),
                  type: "thread.created",
                  threadId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: threadId,
                    projectId: ProjectId.make("project:cb"),
                    title: "Chat with post-cursor raw projection",
                    providerInstanceId: instanceId,
                    modelSelection: { instanceId, model: "claude-opus-5-6" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: null,
                    lineage: {
                      rootThreadId: threadId,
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
                  id: EventId.make("event:cb:read"),
                  type: "turn-item.updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    id: itemId,
                    threadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "completed",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    title: "Read",
                    type: "dynamic_tool",
                    toolName: "Read",
                    viewedImagePath: "/workspace/huge.png",
                    input: { file_path: "/workspace/huge.png" },
                    output: {
                      content: [
                        {
                          type: "image",
                          source: { type: "base64", media_type: "image/png", sizeBytes: 600_000 },
                        },
                      ],
                    },
                  },
                },
              ],
            });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          }).pipe(
            Effect.provide(
              EventSink.layer.pipe(
                Layer.provideMerge(
                  Layer.mergeAll(
                    EventStore.layer,
                    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
                  ),
                ),
                Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
              ),
            ),
          );

          // Advance cursors via an initial compact, then reintroduce raw bytes only in the projection row.
          yield* maintenance.compact(dbPath, { toolOutputAfterDays: 7 });
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              UPDATE orchestration_v2_projection_turn_items
              SET payload_json = ${JSON.stringify({
                title: "Read",
                toolName: "Read",
                viewedImagePath: "/workspace/huge.png",
                input: { file_path: "/workspace/huge.png" },
                output: {
                  content: [
                    {
                      type: "image",
                      source: { type: "base64", media_type: "image/png", data: readBase64 },
                    },
                  ],
                },
                startedAt: now,
                completedAt: now,
                nativeItemRef: null,
              })}
              WHERE turn_item_id = ${itemId}
            `;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

          assert.isAbove((yield* maintenance.inspect(dbPath)).unstrippedToolImageBytes, 700_000);
          yield* maintenance.compact(dbPath, { toolOutputAfterDays: 7 });
          assert.equal((yield* maintenance.inspect(dbPath)).unstrippedToolImageBytes, 0);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "completes offline compaction and strips active Read images when an archived chat has >1,000-level nested JSON",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-deep-json-" });
          const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
          const oldAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
          const now = DateTime.makeUnsafe("2026-11-13T00:00:00.000Z");
          yield* TestClock.setTime(DateTime.toEpochMillis(now));
          const archivedThreadId = ThreadId.make("thread:archived-deep-json");
          const activeThreadId = ThreadId.make("thread:active-img-alongside-deep");
          const instanceId = ProviderInstanceId.make("claudeAgent");
          const readBase64 = Buffer.alloc(60_000, 5).toString("base64");
          let deepInput: unknown = "leaf";
          for (let depth = 0; depth < 1_005; depth += 1) deepInput = [deepInput];

          yield* Effect.gen(function* () {
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("event:dj-off:t1"),
                  type: "thread.created",
                  threadId: archivedThreadId,
                  providerInstanceId: instanceId,
                  occurredAt: oldAt,
                  payload: {
                    id: archivedThreadId,
                    projectId: ProjectId.make("project:dj-off"),
                    title: "Archived deep chat",
                    providerInstanceId: instanceId,
                    modelSelection: { instanceId, model: "claude-opus-5-6" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: null,
                    lineage: {
                      rootThreadId: archivedThreadId,
                      parentThreadId: null,
                      relationshipToParent: null,
                    },
                    forkedFrom: null,
                    createdBy: "user",
                    creationSource: "web",
                    createdAt: oldAt,
                    updatedAt: oldAt,
                    archivedAt: oldAt,
                    settledOverride: null,
                    settledAt: null,
                    lastVisitedAt: null,
                    deletedAt: null,
                  },
                },
                {
                  id: EventId.make("event:dj-off:deep-item"),
                  type: "turn-item.updated",
                  threadId: archivedThreadId,
                  occurredAt: oldAt,
                  payload: {
                    id: TurnItemId.make(`${archivedThreadId}:deep`),
                    threadId: archivedThreadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "completed",
                    startedAt: oldAt,
                    completedAt: oldAt,
                    updatedAt: oldAt,
                    title: "Read",
                    type: "dynamic_tool",
                    toolName: "Read",
                    viewedImagePath: "/workspace/archived-deep.png",
                    input: deepInput,
                    output: {
                      content: [
                        {
                          type: "image",
                          source: { type: "base64", media_type: "image/png", data: readBase64 },
                        },
                      ],
                    },
                  },
                },
                {
                  id: EventId.make("event:dj-off:t2"),
                  type: "thread.created",
                  threadId: activeThreadId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: activeThreadId,
                    projectId: ProjectId.make("project:dj-off"),
                    title: "Active chat with Read image",
                    providerInstanceId: instanceId,
                    modelSelection: { instanceId, model: "claude-opus-5-6" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: null,
                    lineage: {
                      rootThreadId: activeThreadId,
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
                  id: EventId.make("event:dj-off:active-img"),
                  type: "turn-item.updated",
                  threadId: activeThreadId,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make(`${activeThreadId}:img`),
                    threadId: activeThreadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "completed",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    title: "Read",
                    type: "dynamic_tool",
                    toolName: "Read",
                    viewedImagePath: "/workspace/active.png",
                    input: { file_path: "/workspace/active.png" },
                    output: {
                      content: [
                        {
                          type: "image",
                          source: { type: "base64", media_type: "image/png", data: readBase64 },
                        },
                      ],
                    },
                  },
                },
              ],
            });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          }).pipe(
            Effect.provide(
              EventSink.layer.pipe(
                Layer.provideMerge(
                  Layer.mergeAll(
                    EventStore.layer,
                    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
                  ),
                ),
                Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
              ),
            ),
          );

          assert.isAbove((yield* maintenance.inspect(dbPath)).unstrippedToolImageBytes, 150_000);
          yield* maintenance.compact(dbPath, { toolOutputAfterDays: 7 });
          assert.equal((yield* maintenance.inspect(dbPath)).unstrippedToolImageBytes, 0);

          // With clock pinned to November 2026, both cold-history and retention marks must be written.
          const marks = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const history = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM orchestration_v2_thread_history_compaction
              WHERE thread_id = ${archivedThreadId}
            `;
            const retention = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM orchestration_v2_thread_output_retention
              WHERE thread_id = ${archivedThreadId}
            `;
            return { history, retention };
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
          assert.lengthOf(marks.history, 1);
          assert.lengthOf(marks.retention, 1);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "completes forced full offline compaction and rebuilds message search when a projected thread exceeds SQLite's JSON nesting limit",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-deep-search-" });
          const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
          const now = DateTime.makeUnsafe("2026-11-13T00:00:00.000Z");
          yield* TestClock.setTime(DateTime.toEpochMillis(now));
          const deepThreadId = ThreadId.make("thread:deep-search-parent");
          const deepSubagentId = ThreadId.make("thread:deep-search-subagent");
          const instanceId = ProviderInstanceId.make("claudeAgent");
          let deepField: unknown = "leaf";
          for (let depth = 0; depth < 1_005; depth += 1) deepField = [deepField];

          yield* Effect.gen(function* () {
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("event:ds:t1"),
                  type: "thread.created",
                  threadId: deepThreadId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: deepThreadId,
                    projectId: ProjectId.make("project:ds"),
                    title: "Deep parent thread",
                    providerInstanceId: instanceId,
                    modelSelection: { instanceId, model: "claude-opus-5-6" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: null,
                    lineage: {
                      rootThreadId: deepThreadId,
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
                  id: EventId.make("event:ds:m1"),
                  type: "message.updated",
                  threadId: deepThreadId,
                  occurredAt: now,
                  payload: {
                    createdBy: "user",
                    creationSource: "web",
                    id: MessageId.make("msg:ds:user"),
                    threadId: deepThreadId,
                    runId: null,
                    nodeId: null,
                    role: "user",
                    text: "Findable deepthreadneedle message",
                    attachments: [],
                    streaming: false,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make("event:ds:sub"),
                  type: "thread.created",
                  threadId: deepSubagentId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: deepSubagentId,
                    projectId: ProjectId.make("project:ds"),
                    title: "Deep subagent thread",
                    providerInstanceId: instanceId,
                    modelSelection: { instanceId, model: "claude-opus-5-6" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: null,
                    lineage: {
                      rootThreadId: deepThreadId,
                      parentThreadId: deepThreadId,
                      relationshipToParent: "subagent",
                    },
                    forkedFrom: null,
                    createdBy: "agent",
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
                  id: EventId.make("event:ds:m2"),
                  type: "message.updated",
                  threadId: deepSubagentId,
                  occurredAt: now,
                  payload: {
                    createdBy: "agent",
                    creationSource: "web",
                    id: MessageId.make("msg:ds:subagent"),
                    threadId: deepSubagentId,
                    runId: null,
                    nodeId: null,
                    role: "assistant",
                    text: "Hidden subagentneedle message",
                    attachments: [],
                    streaming: false,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
              ],
            });
            const sql = yield* SqlClient.SqlClient;
            // Inject >1,000-level valid JSON into both projected thread rows so json_valid() is 0.
            for (const tid of [deepThreadId, deepSubagentId]) {
              const [row] = yield* sql<{ readonly payload_json: string }>`
                SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${tid}
              `;
              const updated = {
                ...(JSON.parse(row!.payload_json) as Record<string, unknown>),
                extra: deepField,
              };
              yield* sql`
                UPDATE orchestration_v2_projection_threads
                SET payload_json = ${JSON.stringify(updated)}
                WHERE thread_id = ${tid}
              `;
            }
            // Also inject a valid deep assistant message payload and a genuinely corrupt row
            // (role='assistant' avoids the unrelated deferred-command partial index on user rows).
            yield* sql`
              INSERT INTO orchestration_v2_projection_messages (
                message_id, thread_id, run_id, node_id, role, streaming,
                created_at, updated_at, payload_json
              ) VALUES
                ('msg:ds:deep-payload', ${deepThreadId}, NULL, NULL, 'assistant', 0,
                  ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)},
                  ${JSON.stringify({
                    id: "msg:ds:deep-payload",
                    threadId: deepThreadId,
                    role: "assistant",
                    text: "Findable deepmsgpayloadneedle text",
                    extra: deepField,
                  })}),
                ('msg:ds:corrupt', ${deepThreadId}, NULL, NULL, 'assistant', 0,
                  ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)},
                  '{corrupt-message-json')
            `;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          }).pipe(
            Effect.provide(
              EventSink.layer.pipe(
                Layer.provideMerge(
                  Layer.mergeAll(
                    EventStore.layer,
                    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
                  ),
                ),
                Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
              ),
            ),
          );

          const steps: Array<DatabaseMaintenance.DatabaseCompactStep> = [];
          yield* maintenance
            .compact(dbPath, { toolOutputAfterDays: 7 }, (step) =>
              Effect.sync(() => {
                steps.push(step);
              }),
            )
            .pipe(
              Effect.provideService(DatabaseMaintenance.FullVacuumFragmentationThresholdBytes, 0),
            );

          assert.deepEqual(steps, ["prune-events", "vacuum", "rebuild-search", "checkpoint"]);

          const hits = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const parentHits = yield* sql<{ readonly text: string }>`
              SELECT text FROM orchestration_v2_message_search
              WHERE orchestration_v2_message_search MATCH '"deepthreadneedle"'
            `;
            const deepMsgHits = yield* sql<{ readonly text: string }>`
              SELECT text FROM orchestration_v2_message_search
              WHERE orchestration_v2_message_search MATCH '"deepmsgpayloadneedle"'
            `;
            const subagentHits = yield* sql<{ readonly text: string }>`
              SELECT text FROM orchestration_v2_message_search
              WHERE orchestration_v2_message_search MATCH '"subagentneedle"'
            `;
            return { parentHits, deepMsgHits, subagentHits };
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
          assert.lengthOf(hits.parentHits, 1);
          assert.lengthOf(hits.deepMsgHits, 1);
          assert.lengthOf(hits.subagentHits, 0);
        }).pipe(Effect.scoped),
    );
  },
);
