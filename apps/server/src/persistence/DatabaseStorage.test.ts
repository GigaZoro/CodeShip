import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { DatabaseStorageStatus } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as Sqlite from "./Sqlite.ts";

const freePages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  ),
  (rows) => rows[0]?.freelist_count ?? 0,
);

const storageLayer = <E>(
  config: Layer.Layer<ServerConfig.ServerConfig, E, FileSystem.FileSystem | Path.Path>,
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(config),
    Layer.provide(NodeServices.layer),
  );

const testConfig = ServerConfig.layerTest(process.cwd(), { prefix: "database-storage-" });

const minute = 60_000;
const startupTime = Date.UTC(2026, 9, 19);

/** Open while both background loops of the server sleep, so no pass is running. */
class ServerIdle extends Context.Service<ServerIdle, Latch.Latch>()(
  "t3/persistence/DatabaseStorage.test/ServerIdle",
) {}

// Uses the SQL client of the test, so a test can write rows before the service reads them.
const growthLayer = Layer.unwrap(
  TestClock.testClockWith((testClock) =>
    Effect.sync(() => {
      const idle = Latch.makeUnsafe(false);
      let sleepingLoops = 0;
      const sleep = (duration: Duration.Duration) =>
        // Tests move the clock by whole minutes. A shorter sleep, such as a save's retry, ends by itself.
        Duration.toMillis(duration) < minute
          ? testClock.withLive(Effect.sleep(duration))
          : Effect.acquireUseRelease(
              Effect.sync(() => {
                sleepingLoops += 1;
                if (sleepingLoops === 2) idle.openUnsafe();
              }),
              () => testClock.sleep(duration),
              () =>
                Effect.sync(() => {
                  sleepingLoops -= 1;
                  idle.closeUnsafe();
                }),
            );
      return DatabaseStorage.layer.pipe(
        Layer.provide(ProjectionMaintenance.layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.succeed(Clock.Clock, { ...testClock, sleep })),
        Layer.merge(Layer.succeed(ServerIdle, idle)),
      );
    }),
  ),
);

const gib = 1024 ** 3;
const diskFloorBytes = 10 * gib;

/** The server's disk check, reading the free bytes a test sets; it fails on null. */
const volumeWith =
  (freeBytes: () => number | null): HostResources.StatFs =>
  async () => {
    const bavail = freeBytes();
    if (bavail === null) throw new Error("EIO");
    return {
      blocks: 1000 * gib,
      bsize: 1,
      bavail,
      volumeId: "database",
      floorBytes: diskFloorBytes,
    };
  };

it.effect("a new database returns freed pages online without losing data", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(20971520))`;
    yield* sql`DROP TABLE discarded`;
    const before = yield* freePages;
    assert.isAbove(before, 4096);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    yield* storage.reclaim.pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
    assert.equal(before - (yield* freePages), 4096);
    assert.lengthOf(spans, 1);
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), 4096);
    yield* storage.reclaim;
    assert.equal(yield* freePages, 0);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(
    Effect.provide(storageLayer(testConfig)),
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => 300 * gib),
    ),
  ),
);

/** Leaves `pages` free pages at least, as a large deletion does. */
const leaveFreePages = (pages: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(${pages * 4096}))`;
    yield* sql`DROP TABLE discarded`;
    assert.isAtLeast(yield* freePages, pages);
  });

/** Pages returned in each batch; every batch starts by reading the free page count. */
const recordBatches = (beforePages: (pages: number) => Effect.Effect<void> = () => Effect.void) => {
  const batches: Array<number> = [];
  const transformer: Statement.Transformer = (statement) => {
    const [query] = statement.compile();
    if (query.includes("PRAGMA freelist_count")) batches.push(0);
    const pages = Number(/incremental_vacuum\((\d+)\)/.exec(query)?.[1] ?? 0);
    if (pages === 0) return Effect.succeed(statement);
    batches[batches.length - 1]! += pages;
    return Effect.as(beforePages(pages), statement);
  };
  return { batches, transformer };
};

it.effect("returns pages faster below the machine's disk limit and slows down above it", () => {
  let freeBytes = 300 * gib;
  return Effect.gen(function* () {
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* leaveFreePages(45_000);
    const returned = Effect.gen(function* () {
      const before = yield* freePages;
      yield* storage.reclaim;
      return before - (yield* freePages);
    });
    assert.equal(yield* returned, 4096);
    freeBytes = diskFloorBytes - 1;
    assert.equal(yield* returned, 8 * 4096);
    freeBytes = diskFloorBytes;
    assert.equal(yield* returned, 4096);
  }).pipe(
    Effect.provide(storageLayer(testConfig)),
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => freeBytes),
    ),
  );
});

it.effect("stops a fast pass as soon as the disk is back above its limit", () => {
  let freeBytes = diskFloorBytes - 1;
  return Effect.gen(function* () {
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* leaveFreePages(20_000);
    const before = yield* freePages;
    let returning = 0;
    const { transformer } = recordBatches((pages) =>
      Effect.sync(() => {
        returning += pages;
        if (returning >= 5000) freeBytes = diskFloorBytes;
      }),
    );
    yield* storage.reclaim.pipe(Effect.provideService(Statement.CurrentTransformer, transformer));
    const returned = before - (yield* freePages);
    assert.isAtLeast(returned, 5000);
    assert.isBelow(returned, 5000 + 256);
  }).pipe(
    Effect.provide(storageLayer(testConfig)),
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => freeBytes),
    ),
  );
});

it.effect.each([{ pageMs: 10 }, { pageMs: 16 }, { pageMs: 20 }, { pageMs: 100 }])(
  "a disk that turns slow, $pageMs ms a page, delays a chat write 250 ms at most",
  ({ pageMs }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* leaveFreePages(10_000);
      yield* sql`CREATE TABLE chat_writes (value INTEGER)`;
      const writeAskedAt = yield* Queue.unbounded<number>();
      const waits: Array<number> = [];
      yield* Queue.take(writeAskedAt).pipe(
        Effect.tap(() => sql`INSERT INTO chat_writes VALUES (1)`),
        Effect.flatMap((askedAt) =>
          Effect.map(Clock.currentTimeMillis, (now) => waits.push(now - askedAt)),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
      let returning = 0;
      const { batches, transformer } = recordBatches((pages) =>
        Effect.gen(function* () {
          returning += pages;
          // The disk is slow for a while, 256 pages into the pass.
          if (returning <= 256 || returning > 1000) return;
          const batchStarts = batches.at(-1) === pages;
          if (batchStarts) yield* Queue.offer(writeAskedAt, yield* Clock.currentTimeMillis);
          yield* TestClock.adjust(pageMs * pages);
        }),
      );
      yield* storage.reclaim.pipe(Effect.provideService(Statement.CurrentTransformer, transformer));
      assert.isAbove(waits.length, 10);
      assert.isAtMost(Math.max(...waits), 250);
      // Batches shrink while it is slow, and grow back.
      const returned = batches.filter((size) => size > 0);
      assert.isAtMost(Math.min(...returned), 2);
      assert.equal(Math.max(...returned.slice(-10)), batches[0]);
    }).pipe(
      Effect.scoped,
      Effect.provide(storageLayer(testConfig)),
      Effect.provideService(
        HostResources.WorkspaceStatFs,
        volumeWith(() => diskFloorBytes - 1),
      ),
    ),
);

it.effect("returns one small batch a pass while the free space cannot be read", () => {
  let freeBytes: number | null = 24 * 1024 ** 2;
  return Effect.gen(function* () {
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* leaveFreePages(10_000);
    const { batches, transformer } = recordBatches(() =>
      Effect.sync(() => {
        freeBytes = null;
      }),
    );
    const pass = storage.reclaim.pipe(
      Effect.provideService(Statement.CurrentTransformer, transformer),
    );
    // The reading fails during the first pass and stays away.
    yield* pass;
    yield* pass;
    yield* pass;
    assert.deepEqual(batches, [8, 8, 8]);
  }).pipe(
    Effect.provide(storageLayer(testConfig)),
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => freeBytes),
    ),
  );
});

it.effect("a full disk ends the pass and leaves the next one working", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* sql`CREATE TABLE retained (value BLOB)`;
    yield* leaveFreePages(100);
    const [size] = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
    yield* sql.unsafe(`PRAGMA max_page_count = ${size!.page_count}`);
    // SQLite answers a full disk by rolling the open transaction back itself.
    const overflow = sql`INSERT INTO retained VALUES (zeroblob(100000000))`;
    const fullDisk: Statement.Transformer = (statement) =>
      Effect.succeed(statement.compile()[0].includes("incremental_vacuum(") ? overflow : statement);
    const before = yield* freePages;
    yield* storage.reclaim.pipe(Effect.provideService(Statement.CurrentTransformer, fullDisk));
    assert.equal(yield* freePages, before);
    yield* storage.reclaim;
    assert.equal(yield* freePages, 0);
  }).pipe(Effect.provide(storageLayer(testConfig))),
);

it.effect("leaves room for the log when the disk is almost full", () => {
  const startBytes = 24 * 1024 ** 2;
  let freeBytes = startBytes;
  return Effect.gen(function* () {
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* leaveFreePages(20_000);
    const before = yield* freePages;
    // The file shrinks only after a checkpoint; until then each page adds up to eight log pages.
    const { transformer } = recordBatches((pages) =>
      Effect.sync(() => {
        freeBytes -= pages * 8 * 4096;
      }),
    );
    const pass = storage.reclaim.pipe(
      Effect.provideService(Statement.CurrentTransformer, transformer),
    );
    yield* pass;
    assert.isAbove(before - (yield* freePages), 8);
    assert.isAtLeast(freeBytes, startBytes / 2);
    // Even with no room to spare, a pass still returns a first small batch.
    freeBytes = 0;
    const almostFull = yield* freePages;
    yield* pass;
    assert.equal(almostFull - (yield* freePages), 8);
  }).pipe(
    Effect.provide(storageLayer(testConfig)),
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => freeBytes),
    ),
  );
});

const compactionLayer = (
  pruneEventStore: ProjectionMaintenance.ProjectionMaintenanceV2["Service"]["pruneEventStore"],
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(
      Layer.succeed(ProjectionMaintenance.ProjectionMaintenanceV2, {
        pruneEventStore,
        pruneColdThreadToolOutput: () => Effect.succeed(emptyRetention),
        compactColdThreadHistory: () => Effect.succeed({ threadCount: 0, deletedEventCount: 0 }),
        stripStoredToolOutputImageBytes: () =>
          Effect.succeed({ itemCount: 0, eventCount: 0, unreadableItemCount: 0 }),
        purgeDeletedThread: () => Effect.succeed(0),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Sqlite.layerMemory),
  );

/** Waits for the pass to end: its disk check and its saved warning are work the test clock does not wait for. */
const passEnded = Effect.gen(function* () {
  yield* (yield* ServerIdle).await;
  // The latch opens just before the test clock knows of that last sleep.
  yield* Effect.yieldNow;
});
const passMinutes = (minutes: number) =>
  Effect.repeat(
    passEnded.pipe(Effect.andThen(TestClock.adjust(minute)), Effect.andThen(passEnded)),
    { times: minutes - 1 },
  );

/** Waits for the published status to match, and for its pass to end. */
const statusWhere = (matches: (status: DatabaseStorageStatus) => boolean = () => true) =>
  Effect.gen(function* () {
    const storage = yield* DatabaseStorage.DatabaseStorage;
    const status = yield* storage.status.pipe(
      Stream.filter((entry) => entry !== null),
      Stream.filter(matches),
      Stream.runHead,
    );
    yield* passEnded;
    return Option.getOrThrow(status);
  });
const emptyCompaction = {
  deletedEventCount: 0,
  deletedReceiptCount: 0,
  purgedRowCount: 0,
  reclaimableBytes: 0,
};
const emptyRetention = { threadCount: 0, itemCount: 0, eventCount: 0, unreadableItemCount: 0 };

it.effect("remembers completion only after the paced pass finishes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const timestampPath = path.join(path.dirname(config.dbPath), "compacted-at-v3");
    const betweenPagesReached = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const timestampWritten = yield* Deferred.make<void>();
    const compact = (betweenPages: Effect.Effect<void> = Effect.void) =>
      Effect.gen(function* () {
        yield* Effect.sleep(30);
        yield* Deferred.succeed(betweenPagesReached, undefined);
        yield* betweenPages;
        yield* Deferred.succeed(completed, undefined);
        return emptyCompaction;
      });
    yield* Effect.gen(function* () {
      yield* TestClock.adjust(minute);
      yield* TestClock.adjust(30);
      yield* Deferred.await(betweenPagesReached);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* fs.exists(timestampPath));
      yield* TestClock.adjust(269);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* fs.exists(timestampPath));
      yield* TestClock.adjust(1);
      yield* Deferred.await(timestampWritten);
      assert.isTrue(yield* Deferred.isDone(completed));
      assert.equal(Number(yield* fs.readFileString(timestampPath)), startupTime + minute + 300);
    }).pipe(
      Effect.provide(compactionLayer(compact)),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        writeFileString: (file, content, options) =>
          fs
            .writeFileString(file, content, options)
            .pipe(Effect.ensuring(Deferred.succeed(timestampWritten, undefined))),
      }),
    );
  }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("reports the average daily growth over the past week of size samples", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const sql = yield* SqlClient.SqlClient;
    const day = 24 * 60 * minute;
    const mib = 1024 ** 2;
    const [layout] = yield* sql<{ readonly bytes: number }>`
      SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
    `;
    const bytes = layout!.bytes;
    // A fresh service per case, so its first status reads the samples written just before.
    const growthWith = (samples: ReadonlyArray<readonly [ageMs: number, bytes: number]>) =>
      Effect.gen(function* () {
        yield* sql`DELETE FROM database_size_samples`;
        for (const [ageMs, sampleBytes] of samples) {
          yield* sql`
            INSERT INTO database_size_samples (sampled_at, database_bytes)
            VALUES (${startupTime - ageMs}, ${sampleBytes})
          `;
        }
        const status = yield* Effect.gen(function* () {
          const storage = yield* DatabaseStorage.DatabaseStorage;
          return yield* storage.status.pipe(
            Stream.filter((status) => status !== null),
            Stream.runHead,
          );
        }).pipe(Effect.provide(growthLayer));
        const kept = yield* sql<{ readonly sampled_at: number }>`
          SELECT sampled_at FROM database_size_samples ORDER BY sampled_at
        `;
        return {
          dailyGrowthBytes: Option.getOrThrow(status).dailyGrowthBytes,
          sampleAges: kept.map((sample) => startupTime - sample.sampled_at),
        };
      });

    assert.deepEqual(yield* growthWith([]), { dailyGrowthBytes: null, sampleAges: [0] });
    // A sample from today is the newest, so no new one is taken and growth waits for a day.
    assert.deepEqual(yield* growthWith([[day / 2, bytes - mib]]), {
      dailyGrowthBytes: null,
      sampleAges: [day / 2],
    });
    // The sample past the week drops out, so growth averages over the remaining two days.
    assert.deepEqual(
      yield* growthWith([
        [9 * day, bytes - 9 * mib],
        [2 * day, bytes - 2 * mib],
      ]),
      { dailyGrowthBytes: mib, sampleAges: [2 * day, 0] },
    );
    assert.deepEqual(yield* growthWith([[4 * day, bytes + 4 * mib]]), {
      dailyGrowthBytes: -mib,
      sampleAges: [4 * day, 0],
    });
    // Between samples growth comes from the samples alone, so the status stays unchanged.
    assert.deepEqual(
      yield* growthWith([
        [day * 1.5, bytes - 2 * mib],
        [day / 2, bytes - mib],
      ]),
      { dailyGrowthBytes: mib, sampleAges: [day * 1.5, day / 2] },
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(Sqlite.layerMemory, testConfig).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

// NONE is a database from before automatic shrinking, which the repair converts.
const reclaimLayer = (
  restart: Effect.Effect<void> | null,
  autoVacuum: "NONE" | "FULL" | "INCREMENTAL" = "NONE",
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(Layer.succeed(DatabaseStorage.ServerRestart, restart)),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`PRAGMA auto_vacuum = ${autoVacuum}`);
          yield* sql`VACUUM`;
        }),
      ).pipe(Layer.provideMerge(Sqlite.layerMemory)),
    ),
  );

it.effect(
  "a reclaim from Settings saves its request, then restarts the server after replying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const files = DatabaseMaintenance.reclaimFiles(path, config.dbPath);
      const request = Effect.flatMap(
        DatabaseStorage.DatabaseStorage,
        (storage) => storage.requestReclaim,
      );
      const restarted = yield* Deferred.make<void>();
      const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);

      // Nothing starts a server run by hand again, so it keeps pointing at the command.
      const unsupervised = yield* request.pipe(Effect.flip, Effect.provide(reclaimLayer(null)));
      assert.equal(unsupervised._tag, "DatabaseReclaimError");
      // A database that already shrinks on its own (or a stale dialog after another client's
      // repair) has nothing to reclaim, so it must not restart.
      for (const autoVacuum of ["FULL", "INCREMENTAL"] as const) {
        const refused = yield* request.pipe(
          Effect.flip,
          Effect.provide(reclaimLayer(restart, autoVacuum)),
        );
        assert.equal(refused._tag, "DatabaseReclaimError", autoVacuum);
      }
      assert.isFalse(yield* fs.exists(files.request));

      yield* fs.writeFileString(files.failure, "an earlier failure");
      yield* Effect.gen(function* () {
        const storage = yield* DatabaseStorage.DatabaseStorage;
        const shownFailure = storage.status.pipe(
          Stream.filter((status) => status !== null),
          Stream.runHead,
          Effect.map((status) => Option.getOrThrow(status)?.reclaimFailure),
        );
        assert.equal(yield* shownFailure, "an earlier failure");
        yield* storage.requestReclaim;
        // The retry clears it at once, so Settings shows the restart, not the old failure.
        assert.isUndefined(yield* shownFailure);
      }).pipe(Effect.provide(reclaimLayer(restart)));
      assert.isTrue(yield* fs.exists(files.request));
      assert.isFalse(yield* fs.exists(files.failure));
      assert.isFalse(yield* Deferred.isDone(restarted), "the reply must go out before the restart");
      yield* TestClock.adjust(500);
      yield* Deferred.await(restarted);
    }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "purges threads deleted before upgrading without waiting for the next six-hour pass",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startupTime);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.dirname(config.dbPath), { recursive: true });
      // The previous version compacted a minute ago, but never purged deleted threads.
      yield* fs.writeFileString(
        path.join(path.dirname(config.dbPath), "compacted-at"),
        String(startupTime - minute),
      );
      const contentRows = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages
        WHERE thread_id = 'thread:deleted-before-upgrade'
      `,
      ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const at = DateTime.formatIso(DateTime.makeUnsafe(startupTime - 2 * minute));
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          'thread:deleted-before-upgrade', 'project:upgrade', 'private title', 'codex',
          'full-access', 'default', ${at}, ${at}, ${at}, '{"title":"private title"}'
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'message:deleted-before-upgrade', 'thread:deleted-before-upgrade', 'user', 0,
          ${at}, ${at}, '{"text":"private message"}'
        )
      `;
        assert.equal(yield* contentRows, 1);
        yield* DatabaseStorage.DatabaseStorage;

        yield* TestClock.adjust(5 * minute);

        assert.equal(yield* contentRows, 0);
      }).pipe(
        Effect.provide(
          DatabaseStorage.layer.pipe(
            Layer.provide(ProjectionMaintenance.layer),
            Layer.provideMerge(Sqlite.layerMemory),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        testConfig.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(ServerSettings.layerTest()),
        ),
      ),
    ),
);

it.effect(
  "strips unserved tool image bytes after upgrading from compacted-at-v2 without waiting six hours",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startupTime);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.dirname(config.dbPath), { recursive: true });
      // The previous version compacted a minute ago under v2, before image backfilling existed.
      yield* fs.writeFileString(
        path.join(path.dirname(config.dbPath), "compacted-at-v2"),
        String(startupTime - minute),
      );
      const readBase64 = Buffer.alloc(6_000, 7).toString("base64");
      const at = DateTime.formatIso(DateTime.makeUnsafe(startupTime - 2 * minute));
      const payload = JSON.stringify({
        id: "turn-item:upgrade-read",
        threadId: "thread:upgrade-read",
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "Read",
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "dynamic_tool",
        toolName: "Read",
        viewedImagePath: "/workspace/shot.png",
        input: { file_path: "/workspace/shot.png" },
        output: {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: readBase64 },
            },
          ],
        },
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            'turn-item:upgrade-read', 'thread:upgrade-read', 1, 'dynamic_tool', 'completed',
            ${at}, ${payload}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'event:upgrade-read', 'thread', 'thread:upgrade-read', 1, 'turn-item.updated',
            ${at}, 'server', ${payload}, '{}', 2
          )
        `;
        yield* DatabaseStorage.DatabaseStorage;

        yield* TestClock.adjust(5 * minute);

        const [itemRow] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = 'turn-item:upgrade-read'
        `;
        const [eventRow] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_events
          WHERE event_id = 'event:upgrade-read'
        `;
        assert.isFalse(itemRow!.payload_json.includes(readBase64));
        assert.isFalse(eventRow!.payload_json.includes(readBase64));
        assert.isTrue(yield* fs.exists(path.join(path.dirname(config.dbPath), "compacted-at-v3")));
      }).pipe(
        Effect.provide(
          DatabaseStorage.layer.pipe(
            Layer.provide(ProjectionMaintenance.layer),
            Layer.provideMerge(Sqlite.layerMemory),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        testConfig.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(ServerSettings.layerTest()),
        ),
      ),
    ),
);

it.effect(
  "runs event-store pruning before per-thread passes and traces background dbstat reads",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startupTime);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const order: Array<string> = [];
      const dbstatInBackground: Array<boolean> = [];
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      const observeDbstat: Statement.Transformer = (statement, _sql, fiber) => {
        const [query] = statement.compile();
        if (query.includes("FROM dbstat")) {
          dbstatInBackground.push(fiber.getRef(NodeSqliteClient.Background));
        }
        return Effect.succeed(statement);
      };
      const layer = DatabaseStorage.layer.pipe(
        Layer.provide(
          Layer.succeed(ProjectionMaintenance.ProjectionMaintenanceV2, {
            pruneEventStore: () =>
              Effect.sync(() => {
                order.push("pruneEventStore");
                return emptyCompaction;
              }),
            compactColdThreadHistory: () =>
              Effect.sync(() => {
                order.push("compactColdThreadHistory");
                return { threadCount: 0, deletedEventCount: 0 };
              }),
            pruneColdThreadToolOutput: () =>
              Effect.sync(() => {
                order.push("pruneColdThreadToolOutput");
                return emptyRetention;
              }),
            stripStoredToolOutputImageBytes: () =>
              Effect.sync(() => {
                order.push("stripStoredToolOutputImageBytes");
                return { itemCount: 0, eventCount: 0, unreadableItemCount: 0 };
              }),
            purgeDeletedThread: () => Effect.succeed(0),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Sqlite.layerMemory),
      );
      const runPass = (maxFragmentationScanBytes?: number) =>
        Effect.gen(function* () {
          const sizeLogged = Deferred.makeUnsafe<Record<string, unknown>>();
          const captureLogger = Logger.make(({ message }) => {
            if (
              Array.isArray(message) &&
              message[0] === "Database size" &&
              typeof message[1] === "object" &&
              message[1] !== null
            ) {
              Deferred.doneUnsafe(
                sizeLogged,
                Effect.succeed(message[1] as Record<string, unknown>),
              );
            }
          });
          const run = Effect.gen(function* () {
            yield* DatabaseStorage.DatabaseStorage;
            yield* TestClock.adjust(minute);
            return yield* Deferred.await(sizeLogged);
          }).pipe(
            Effect.provide(
              layer.pipe(
                Layer.provide(Logger.layer([captureLogger], { mergeWithExisting: false })),
              ),
            ),
            Effect.provideService(Statement.CurrentTransformer, observeDbstat),
            Effect.withTracer(tracer),
            Effect.withTracerEnabled(true),
          );
          return yield* maxFragmentationScanBytes === undefined
            ? run
            : Effect.provideService(
                run,
                DatabaseStorage.OnlineFragmentationScanMaxBytes,
                maxFragmentationScanBytes,
              );
        });

      const scannedLog = yield* runPass();
      assert.deepEqual(order, [
        "pruneEventStore",
        "compactColdThreadHistory",
        "pruneColdThreadToolOutput",
        "stripStoredToolOutputImageBytes",
      ]);
      assert.deepEqual(dbstatInBackground, [true]);
      assert.include(spans, "DatabaseStorage.readFragmentedBytes");
      assert.isUndefined(scannedLog.fragmentationScanSkipped);

      // Above the online scan cap, compaction skips the full-file dbstat scan.
      yield* fs.remove(path.join(path.dirname(config.dbPath), "compacted-at-v3"), { force: true });
      dbstatInBackground.length = 0;
      spans.length = 0;
      const skippedLog = yield* runPass(1);
      assert.deepEqual(dbstatInBackground, []);
      assert.notInclude(spans, "DatabaseStorage.readFragmentedBytes");
      assert.isTrue(skippedLog.fragmentationScanSkipped);
    }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("warns once per day when seven days of database growth would fill the volume", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const sql = yield* SqlClient.SqlClient;
    const day = 24 * 60 * minute;
    const [layout] = yield* sql<{ readonly bytes: number }>`
      SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
    `;
    const bytes = layout!.bytes;
    // Two samples one day apart showing 2 GiB/day growth, with the next daily sample due in 2 min.
    yield* sql`
      INSERT INTO database_size_samples (sampled_at, database_bytes)
      VALUES (${startupTime - 2 * day + 2 * minute}, ${bytes - 3 * gib}),
             (${startupTime - day + 2 * minute}, ${bytes - 1 * gib})
    `;

    let freeBytes = 8 * gib; // 4 days remaining (< 7 days)
    const warnings: Array<Record<string, unknown>> = [];
    const captureLogger = Logger.make(({ message }) => {
      if (
        Array.isArray(message) &&
        message[0] === "Database growth could exhaust free disk space within 7 days" &&
        typeof message[1] === "object" &&
        message[1] !== null
      ) {
        warnings.push(message[1] as Record<string, unknown>);
      }
    });

    yield* Effect.gen(function* () {
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* storage.status.pipe(
        Stream.filter((status) => status !== null),
        Stream.runHead,
      );
      assert.lengthOf(warnings, 1);
      assert.equal(warnings[0]?.dailyGrowthBytes, 2 * gib);
      assert.equal(warnings[0]?.freeDiskBytes, 8 * gib);

      // Crossing the daily sample boundary changes dailyGrowthBytes (2 GiB/day -> ~1.5 GiB/day)
      // while still projected to exhaust disk within 7 days; cooldown must not re-warn early.
      yield* passMinutes(2);
      const afterSample = yield* storage.status.pipe(
        Stream.filter((status) => status !== null),
        Stream.runHead,
      );
      const updatedGrowth = Option.getOrThrow(afterSample).dailyGrowthBytes;
      assert.isNotNull(updatedGrowth);
      assert.notEqual(updatedGrowth, 2 * gib);
      assert.isAtLeast(updatedGrowth! * 7, freeBytes);
      assert.lengthOf(warnings, 1);

      // Still inside the 24-hour monotonic cooldown window.
      yield* passMinutes(day / minute - 3);
      assert.lengthOf(warnings, 1);

      // Once 24 monotonic hours elapse during a continuous breach, warn again with the new rate.
      yield* passMinutes(1);
      assert.lengthOf(warnings, 2);
      assert.equal(warnings[1]?.dailyGrowthBytes, updatedGrowth);

      // Freeing disk above the 7-day horizon clears the warning latch; dipping back warns again.
      freeBytes = 30 * gib;
      yield* passMinutes(1);
      yield* statusWhere(({ growthWarning }) => growthWarning === undefined);
      assert.lengthOf(warnings, 2);
      freeBytes = 6 * gib;
      yield* passMinutes(1);
      yield* statusWhere(({ growthWarning }) => growthWarning !== undefined);
      assert.lengthOf(warnings, 3);
      assert.equal(warnings[2]?.freeDiskBytes, 6 * gib);
    }).pipe(
      Effect.provide(
        growthLayer.pipe(
          Layer.provide(Logger.layer([captureLogger], { mergeWithExisting: false })),
        ),
      ),
      Effect.provideService(
        HostResources.WorkspaceStatFs,
        volumeWith(() => freeBytes),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(Sqlite.layerMemory, testConfig).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect(
  "warns when disk free-space monitoring fails, keeps publishing status, and recovers",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startupTime);
      const sql = yield* SqlClient.SqlClient;
      const day = 24 * 60 * minute;
      const [layout] = yield* sql<{ readonly bytes: number }>`
      SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
    `;
      const bytes = layout!.bytes;
      yield* sql`
      INSERT INTO database_size_samples (sampled_at, database_bytes)
      VALUES (${startupTime - 1.5 * day}, ${bytes - 2 * gib}),
             (${startupTime - 0.5 * day}, ${bytes})
    `;

      let probeState: { readonly ok: false } | { readonly ok: true; readonly freeBytes: number } = {
        ok: false,
      };
      const failureWarnings: Array<Record<string, unknown>> = [];
      const exhaustionWarnings: Array<Record<string, unknown>> = [];
      const captureLogger = Logger.make(({ message }) => {
        if (!Array.isArray(message) || typeof message[1] !== "object" || message[1] === null)
          return;
        if (
          message[0] ===
          "Database disk free-space check failed; growth exhaustion alert unavailable"
        ) {
          failureWarnings.push(message[1] as Record<string, unknown>);
        } else if (message[0] === "Database growth could exhaust free disk space within 7 days") {
          exhaustionWarnings.push(message[1] as Record<string, unknown>);
        }
      });

      yield* Effect.gen(function* () {
        const storage = yield* DatabaseStorage.DatabaseStorage;
        const status = yield* storage.status.pipe(
          Stream.filter((entry) => entry !== null),
          Stream.runHead,
        );
        assert.equal(Option.getOrThrow(status).dailyGrowthBytes, 2 * gib);
        assert.lengthOf(failureWarnings, 1);
        assert.lengthOf(exhaustionWarnings, 0);

        // Deduplicated across per-minute publishes while the failure persists.
        yield* passMinutes(2);
        assert.lengthOf(failureWarnings, 1);

        // Recovery clears the failure latch and immediately triggers exhaustion detection.
        probeState = { ok: true, freeBytes: 8 * gib };
        yield* passMinutes(1);
        yield* statusWhere(({ growthWarning }) => growthWarning !== undefined);
        assert.lengthOf(exhaustionWarnings, 1);

        // A subsequent monitoring failure warns again.
        probeState = { ok: false };
        yield* passMinutes(1);
        assert.lengthOf(failureWarnings, 2);
      }).pipe(
        Effect.provide(
          growthLayer.pipe(
            Layer.provide(Logger.layer([captureLogger], { mergeWithExisting: false })),
          ),
        ),
        Effect.provideService(
          HostResources.WorkspaceStatFs,
          volumeWith(() => (probeState.ok ? probeState.freeBytes : null)),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Sqlite.layerMemory, testConfig).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect("reports one growth warning per episode in the status, across restarts", () => {
  const day = 24 * 60 * minute;
  let freeBytes: number | null = 20 * gib;
  return Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const sql = yield* SqlClient.SqlClient;
    const [layout] = yield* sql<{ readonly bytes: number }>`
      SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
    `;
    const bytes = layout!.bytes;
    // 5 GiB a day.
    yield* sql`
      INSERT INTO database_size_samples (sampled_at, database_bytes)
      VALUES (${startupTime - 1.5 * day}, ${bytes - 5 * gib}), (${startupTime - 0.5 * day}, ${bytes})
    `;
    /** The warning once it is there, or once it is gone. */
    const warning = (present: boolean) =>
      Effect.map(
        statusWhere((status) => (status.growthWarning !== undefined) === present),
        (status) => status.growthWarning,
      );

    yield* Effect.gen(function* () {
      assert.deepEqual(yield* warning(true), { startedAt: startupTime, daysLeft: 4 });
      assert.equal((yield* statusWhere()).dailyGrowthBytes, 5 * gib);
      freeBytes = 14 * gib;
      yield* passMinutes(1);
      assert.deepEqual(yield* warning(true), { startedAt: startupTime, daysLeft: 2 });
    }).pipe(Effect.provide(growthLayer));

    // A restarted server that cannot read the disk yet still knows the warning, or every client
    // would take its notice back for good.
    freeBytes = null;
    yield* Effect.gen(function* () {
      assert.deepEqual((yield* statusWhere()).growthWarning, {
        startedAt: startupTime,
        daysLeft: 2,
      });
    }).pipe(Effect.provide(growthLayer));

    // A restarted server continues the same episode, so nobody is told twice.
    freeBytes = 14 * gib;
    yield* Effect.gen(function* () {
      assert.deepEqual(yield* warning(true), { startedAt: startupTime, daysLeft: 2 });
      // Just past the seven days is not over yet: free space moves around that line all day.
      freeBytes = 36 * gib;
      yield* passMinutes(1);
      assert.deepEqual(yield* warning(true), { startedAt: startupTime, daysLeft: 7 });
      freeBytes = 40 * gib;
      yield* passMinutes(1);
      assert.isUndefined(yield* warning(false));
    }).pipe(Effect.provide(growthLayer));

    yield* Effect.gen(function* () {
      assert.isUndefined((yield* statusWhere()).growthWarning);
      freeBytes = 20 * gib;
      yield* passMinutes(1);
      assert.deepEqual(yield* warning(true), {
        startedAt: startupTime + 4 * minute,
        daysLeft: 4,
      });
      // The pace fell: the week's samples show no growth.
      yield* sql`UPDATE database_size_samples SET database_bytes = ${bytes}`;
      yield* passMinutes(1);
      assert.isUndefined(yield* warning(false));
    }).pipe(Effect.provide(growthLayer));
  }).pipe(
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => freeBytes),
    ),
    Effect.provide(
      Layer.mergeAll(Sqlite.layerMemory, testConfig).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
});

it.effect("saves a warning that a full disk refused as soon as there is room", () => {
  const day = 24 * 60 * minute;
  let diskFull = true;
  const refused = PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "write",
    description: "ENOSPC: no space left on device",
  });
  return Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    const sql = yield* SqlClient.SqlClient;
    const [layout] = yield* sql<{ readonly bytes: number }>`
      SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
    `;
    yield* sql`
      INSERT INTO database_size_samples (sampled_at, database_bytes)
      VALUES (${startupTime - 1.5 * day}, ${layout!.bytes - 5 * gib}),
             (${startupTime - 0.5 * day}, ${layout!.bytes})
    `;
    const saveRefused = yield* Deferred.make<void>();
    const refuse = Deferred.succeed(saveRefused, undefined).pipe(
      Effect.andThen(Effect.fail(refused)),
    );
    const server = Layer.provide(
      growthLayer,
      Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        makeTempDirectory: (options) => (diskFull ? refuse : fs.makeTempDirectory(options)),
        writeFileString: (path, data, options) =>
          diskFull ? refuse : fs.writeFileString(path, data, options),
      }),
    );
    yield* Effect.gen(function* () {
      yield* Deferred.await(saveRefused);
      yield* passEnded;
      diskFull = false;
      yield* passMinutes(1);
    }).pipe(Effect.provide(server));
    yield* Effect.gen(function* () {
      const { growthWarning } = yield* statusWhere();
      assert.deepEqual(growthWarning, { startedAt: startupTime, daysLeft: 4 });
    }).pipe(Effect.provide(server));
  }).pipe(
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => 20 * gib),
    ),
    Effect.provide(
      Layer.mergeAll(Sqlite.layerMemory, testConfig).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
});

it.effect("a server stopped while it saves a warning has told nobody of it", () => {
  const day = 24 * 60 * minute;
  return Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    const sql = yield* SqlClient.SqlClient;
    const [layout] = yield* sql<{ readonly bytes: number }>`
      SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
    `;
    yield* sql`
      INSERT INTO database_size_samples (sampled_at, database_bytes)
      VALUES (${startupTime - 1.5 * day}, ${layout!.bytes - 5 * gib}),
             (${startupTime - 0.5 * day}, ${layout!.bytes})
    `;
    const saving = yield* Deferred.make<void>();
    const stuckDisk = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      open: () => Deferred.succeed(saving, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* Deferred.await(saving);
      const [told] = yield* storage.status.pipe(Stream.take(1), Stream.runCollect);
      assert.isUndefined(told?.growthWarning);
    }).pipe(Effect.provide(Layer.provide(growthLayer, stuckDisk)));

    // The next server starts the episode, and tells of it once it is saved.
    yield* TestClock.adjust(minute);
    const warning = { startedAt: startupTime + minute, daysLeft: 4 };
    for (const _restart of ["first", "second"]) {
      const { growthWarning } = yield* statusWhere().pipe(Effect.provide(growthLayer));
      assert.deepEqual(growthWarning, warning);
    }
  }).pipe(
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => 20 * gib),
    ),
    Effect.provide(
      Layer.mergeAll(Sqlite.layerMemory, testConfig).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
});

it.effect.each([
  { saved: { startedAt: 0, daysLeft: 4 } },
  { saved: { startedAt: 1.5, daysLeft: 4 } },
  { saved: { startedAt: startupTime - minute, daysLeft: -1 } },
])("ignores a saved warning that no server could have written: $saved", ({ saved }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const directory = path.dirname(config.dbPath);
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(
      path.join(directory, "database-growth-warning.json"),
      JSON.stringify(saved),
    );
    // The database grows, so a warning the server knows stays while the disk cannot be read.
    const sql = yield* SqlClient.SqlClient;
    const day = 24 * 60 * minute;
    yield* sql`
      INSERT INTO database_size_samples (sampled_at, database_bytes)
      VALUES (${startupTime - 1.5 * day}, 1), (${startupTime - 0.5 * day}, ${5 * gib})
    `;
    const { growthWarning } = yield* statusWhere().pipe(Effect.provide(growthLayer));
    assert.isUndefined(growthWarning);
  }).pipe(
    Effect.provideService(
      HostResources.WorkspaceStatFs,
      volumeWith(() => null),
    ),
    Effect.provide(
      Layer.mergeAll(Sqlite.layerMemory, testConfig).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
