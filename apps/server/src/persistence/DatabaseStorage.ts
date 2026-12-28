import { DatabaseReclaimError, type DatabaseStorageStatus } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { readFragmentedBytes } from "./databaseFragmentation.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";

// Bound each reclaim pass to one minute of churn (~16 MiB/min = ~22.5 GiB/day).
const RECLAIM_PAGES_PER_PASS = 4096;
const RECLAIM_BATCH_PAGES = 16;
const COMPACTION_INTERVAL = Duration.hours(6);
const SIZE_SAMPLE_INTERVAL_MS = Duration.toMillis(Duration.days(1));
const SIZE_SAMPLE_INTERVAL_NANOS = BigInt(SIZE_SAMPLE_INTERVAL_MS) * 1_000_000n;
// Eight daily samples span the past week.
const SIZE_SAMPLE_WINDOW_MS = SIZE_SAMPLE_INTERVAL_MS * 8;
const GROWTH_WARNING_HORIZON_DAYS = 7;

export class DatabaseStorage extends Context.Service<
  DatabaseStorage,
  {
    /** Return free pages to the filesystem on databases with incremental auto_vacuum. */
    readonly reclaim: Effect.Effect<void>;
    /** Current file accounting, re-published after each maintenance pass. Null until first read. */
    readonly status: Stream.Stream<DatabaseStorageStatus | null>;
    /** Checks free space, then stops the server; its shutdown runs the offline repair. */
    readonly requestReclaim: Effect.Effect<void, DatabaseReclaimError>;
  }
>()("t3/persistence/DatabaseStorage") {}

/** Stops this server so its desktop app or background service starts it again; null when run by hand. */
export const ServerRestart = Context.Reference<Effect.Effect<void> | null>(
  "t3/persistence/DatabaseStorage/ServerRestart",
  { defaultValue: () => null },
);

// Above this size, scanning every page via dbstat online takes minutes and pins the WAL;
// `t3 doctor` still measures fragmentation offline.
export const OnlineFragmentationScanMaxBytes = Context.Reference<number>(
  "t3/persistence/DatabaseStorage/OnlineFragmentationScanMaxBytes",
  { defaultValue: () => 512 * 1024 * 1024 },
);

/** Reads free bytes on the database volume; overridden in tests. */
export const FreeDiskBytes = Context.Reference<
  (directory: string) => Effect.Effect<number, DatabaseMaintenance.DiskSpaceCheckError>
>("t3/persistence/DatabaseStorage/FreeDiskBytes", {
  defaultValue: () => DatabaseMaintenance.freeDiskBytes,
});

const formatGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const settingsService = yield* Settings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statusRef = yield* SubscriptionRef.make<DatabaseStorageStatus | null>(null);
  const restart = yield* ServerRestart;
  const maxFragmentationScanBytes = yield* OnlineFragmentationScanMaxBytes;
  const readFreeDiskBytes = yield* FreeDiskBytes;
  const reclaimFiles = DatabaseMaintenance.reclaimFiles(path, config.dbPath);
  let reclaimFailure = Option.getOrUndefined(
    yield* fs.readFileString(reclaimFiles.failure).pipe(Effect.option),
  );

  // The notice shows host-shell quoting verbatim; desktop needs its launcher because t3 is absent from PATH.
  const { command: compactCommand } = yield* resolveHostCliCommand("doctor", [
    "--base-dir",
    config.baseDir,
  ]);
  // doctor --base-dir targets userdata, not implicit dev homes; suppress status to avoid touching the live install.
  const doctorTargetsThisDatabase =
    path.resolve(config.dbPath) ===
    path.resolve(config.baseDir, "userdata", path.basename(config.dbPath));
  // Only VACUUM changes these, and doctor refuses to VACUUM while a server has the database open.
  let layout:
    | {
        readonly pageSize: number;
        readonly autoVacuum: number;
        readonly incrementalVacuum: boolean;
      }
    | undefined;
  const readLayout = Effect.suspend(() =>
    layout !== undefined
      ? Effect.succeed(layout)
      : Effect.gen(function* () {
          const size = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
          const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
          const autoVacuum = mode[0]?.auto_vacuum ?? 0;
          layout = {
            pageSize: size[0]?.page_size ?? 0,
            autoVacuum,
            incrementalVacuum: autoVacuum === 2,
          };
          return layout;
        }),
  );
  // Samples survive restarts, which come several times a day. Growth is read between samples
  // only, so the status stays equal, and unsent, until the next daily sample.
  const dailyGrowthBytes = Effect.fn("DatabaseStorage.dailyGrowthBytes")(function* (
    databaseBytes: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    type Sample = { readonly sampled_at: number; readonly database_bytes: number };
    let [newest] = yield* sql<Sample>`
      SELECT sampled_at, database_bytes FROM database_size_samples
      ORDER BY sampled_at DESC LIMIT 1
    `;
    if (newest === undefined || now - newest.sampled_at >= SIZE_SAMPLE_INTERVAL_MS) {
      yield* sql.withTransaction(
        sql`
          INSERT OR REPLACE INTO database_size_samples (sampled_at, database_bytes)
          VALUES (${now}, ${databaseBytes})
        `.pipe(
          Effect.andThen(
            sql`DELETE FROM database_size_samples WHERE sampled_at < ${now - SIZE_SAMPLE_WINDOW_MS}`,
          ),
        ),
      );
      newest = { sampled_at: now, database_bytes: databaseBytes };
    }
    const [oldest] = yield* sql<Sample>`
      SELECT sampled_at, database_bytes FROM database_size_samples
      ORDER BY sampled_at LIMIT 1
    `;
    if (oldest === undefined || newest.sampled_at - oldest.sampled_at < SIZE_SAMPLE_INTERVAL_MS) {
      return null;
    }
    return Math.round(
      ((newest.database_bytes - oldest.database_bytes) * SIZE_SAMPLE_INTERVAL_MS) /
        (newest.sampled_at - oldest.sampled_at),
    );
  });

  // Counting it reads every page, so it is measured once per compaction pass, not per status publish.
  let fragmentedBytes = 0;
  const readPages = Effect.gen(function* () {
    const { pageSize, incrementalVacuum } = yield* readLayout;
    const pages = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
    const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
    return {
      databaseBytes: (pages[0]?.page_count ?? 0) * pageSize,
      reclaimableBytes: (free[0]?.freelist_count ?? 0) * pageSize,
      incrementalVacuum,
    };
  });
  // Deduplicates the 7-day disk exhaustion and disk-check failure warnings across per-minute status publishes.
  let lastGrowthWarningAtNanos: bigint | null = null;
  let lastDiskCheckFailureAtNanos: bigint | null = null;
  const publishStatus = Effect.gen(function* () {
    if (!doctorTargetsThisDatabase) return;
    const { databaseBytes, reclaimableBytes, incrementalVacuum } = yield* readPages;
    const growth = yield* dailyGrowthBytes(databaseBytes);
    const next: DatabaseStorageStatus = {
      databaseBytes,
      reclaimableBytes,
      fragmentedBytes,
      incrementalVacuumEnabled: incrementalVacuum,
      compactCommand,
      canReclaim: restart !== null,
      ...(reclaimFailure === undefined ? {} : { reclaimFailure }),
      dailyGrowthBytes: growth,
    };
    if (growth !== null && growth > 0) {
      const freeResult = yield* Effect.result(readFreeDiskBytes(path.dirname(config.dbPath)));
      const nowNanos = yield* Clock.monotonicTimeNanos;
      if (Result.isFailure(freeResult)) {
        const shouldWarnFailure =
          lastDiskCheckFailureAtNanos === null ||
          nowNanos - lastDiskCheckFailureAtNanos >= SIZE_SAMPLE_INTERVAL_NANOS;
        if (shouldWarnFailure) {
          lastDiskCheckFailureAtNanos = nowNanos;
          yield* Effect.logWarning(
            "Database disk free-space check failed; growth exhaustion alert unavailable",
            {
              databaseBytes,
              dailyGrowthBytes: growth,
              cause: freeResult.failure,
            },
          );
        }
      } else {
        lastDiskCheckFailureAtNanos = null;
        const freeBytes = freeResult.success;
        if (growth * GROWTH_WARNING_HORIZON_DAYS >= freeBytes) {
          const shouldWarn =
            lastGrowthWarningAtNanos === null ||
            nowNanos - lastGrowthWarningAtNanos >= SIZE_SAMPLE_INTERVAL_NANOS;
          if (shouldWarn) {
            lastGrowthWarningAtNanos = nowNanos;
            yield* Effect.logWarning(
              "Database growth could exhaust free disk space within 7 days",
              {
                databaseBytes,
                dailyGrowthBytes: growth,
                projected7DayGrowthBytes: growth * GROWTH_WARNING_HORIZON_DAYS,
                freeDiskBytes: freeBytes,
                estimatedDaysRemaining: Number((freeBytes / growth).toFixed(1)),
              },
            );
          }
        } else {
          lastGrowthWarningAtNanos = null;
        }
      }
    } else {
      lastGrowthWarningAtNanos = null;
      lastDiskCheckFailureAtNanos = null;
    }
    // Every set reaches each open Storage page; most passes change nothing.
    if (!Equal.equals(yield* SubscriptionRef.get(statusRef), next)) {
      yield* SubscriptionRef.set(statusRef, next);
    }
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Database storage inspection failed", { cause })),
  );

  const reclaim = Effect.suspend(() => {
    let reclaimed = 0;
    return Effect.gen(function* () {
      if (!(yield* readLayout).incrementalVacuum) return;
      // The driver steps once per statement; incremental_vacuum frees one page per step.
      // Check freelist_count and yield per small batch to cut PRAGMA overhead without starving writers.
      while (reclaimed < RECLAIM_PAGES_PER_PASS) {
        const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const available = free[0]?.freelist_count ?? 0;
        if (available === 0) break;
        const batch = Math.min(RECLAIM_BATCH_PAGES, RECLAIM_PAGES_PER_PASS - reclaimed, available);
        for (let index = 0; index < batch; index++) {
          yield* sql`PRAGMA incremental_vacuum(1)`;
          reclaimed += 1;
        }
        yield* Effect.yieldNow;
      }
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => Effect.annotateCurrentSpan("db.reclaimed_pages", reclaimed)),
      ),
      Effect.catch((cause) => Effect.logWarning("Database space reclamation failed", { cause })),
      // The pass owns the span; tracing each page's PRAGMAs floods the server trace.
      Effect.withTracerEnabled(false),
      Effect.withSpan("DatabaseStorage.reclaim"),
    );
  });

  const stripStoredToolOutputImages = Effect.fn("DatabaseStorage.stripStoredToolOutputImages")(
    function* (betweenPages: Effect.Effect<void>) {
      const result = yield* maintenance.stripStoredToolOutputImageBytes({ betweenPages });
      if (result.itemCount > 0 || result.eventCount > 0 || result.unreadableItemCount > 0) {
        yield* Effect.logInfo("Stripped unserved image bytes from stored tool outputs", result);
      }
    },
    Effect.catch((cause) =>
      Effect.logWarning("Stored tool output image stripping failed", { cause }),
    ),
  );

  const pruneToolOutput = Effect.fn("DatabaseStorage.pruneToolOutput")(
    function* (betweenPages: Effect.Effect<void>) {
      const result = yield* ProjectionMaintenance.pruneToolOutputAfterDays(
        (yield* settingsService.getSettings).storageCleanup.toolOutputAfterDays,
        betweenPages,
      ).pipe(Effect.provideService(ProjectionMaintenance.ProjectionMaintenanceV2, maintenance));
      if (result !== null && (result.threadCount > 0 || result.unreadableItemCount > 0)) {
        yield* Effect.logInfo("Removed old tool output from idle chats", result);
      }
    },
    Effect.catch((cause) => Effect.logWarning("Old tool output removal failed", { cause })),
  );

  const compactIdleHistory = Effect.fn("DatabaseStorage.compactIdleHistory")(
    function* (betweenPages: Effect.Effect<void>) {
      const result = yield* ProjectionMaintenance.compactIdleThreadHistory(betweenPages).pipe(
        Effect.provideService(ProjectionMaintenance.ProjectionMaintenanceV2, maintenance),
      );
      if (result.deletedEventCount > 0) {
        yield* Effect.logInfo("Removed superseded events from idle chats", result);
      }
    },
    Effect.catch((cause) => Effect.logWarning("Idle chat history compaction failed", { cause })),
  );

  // Even a pass that deletes nothing scans the event store. Persist completion
  // so restarting does not trigger another scan before the six-hour interval.
  // Versioned: a stamp from before passes purged deleted threads or stripped unserved tool
  // output image bytes must not delay the first cleanup.
  const compactedAtPath = path.join(path.dirname(config.dbPath), "compacted-at-v3");
  const compact = Effect.gen(function* () {
    let sliceStarted = yield* Clock.monotonicTimeNanos;
    const betweenPages = Effect.gen(function* () {
      const elapsed = (yield* Clock.monotonicTimeNanos) - sliceStarted;
      if (elapsed < 25_000_000n) return;
      // Keep background maintenance at 10% duty, including pages that exceed the budget.
      yield* Effect.sleep((Number(elapsed) / 1_000_000) * 9);
      sliceStarted = yield* Clock.monotonicTimeNanos;
    });
    const result = yield* maintenance.pruneEventStore(betweenPages);
    yield* compactIdleHistory(betweenPages);
    yield* pruneToolOutput(betweenPages);
    yield* stripStoredToolOutputImages(betweenPages);
    const completedAt = yield* Clock.currentTimeMillis;
    yield* fs.writeFileString(compactedAtPath, String(completedAt)).pipe(Effect.ignore);
    if (
      result.deletedEventCount > 0 ||
      result.deletedReceiptCount > 0 ||
      result.purgedRowCount > 0
    ) {
      yield* Effect.logInfo("Compacted orchestration history", result);
    }
    const { databaseBytes, reclaimableBytes } = yield* readPages;
    const fragmentationScanSkipped = databaseBytes > maxFragmentationScanBytes;
    fragmentedBytes = fragmentationScanSkipped
      ? 0
      : yield* readFragmentedBytes.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
    yield* Effect.logInfo("Database size", {
      databaseBytes,
      reclaimableBytes,
      fragmentedBytes,
      ...(fragmentationScanSkipped ? { fragmentationScanSkipped: true } : {}),
    });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Orchestration history compaction failed", { cause }),
    ),
  );
  const lastCompactedAt = yield* fs.readFileString(compactedAtPath).pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => Number.NaN),
  );
  const intervalMs = Duration.toMillis(COMPACTION_INTERVAL);
  const untilDueMs = Number.isFinite(lastCompactedAt)
    ? lastCompactedAt + intervalMs - (yield* Clock.currentTimeMillis)
    : 0;
  const firstCompactionDelay = Duration.millis(
    Math.min(intervalMs, Math.max(Duration.toMillis(Duration.minutes(1)), untilDueMs)),
  );

  yield* forkParked(
    Effect.sleep(firstCompactionDelay).pipe(
      Effect.andThen(
        compact.pipe(
          Effect.andThen(publishStatus),
          Effect.repeat(Schedule.spaced(COMPACTION_INTERVAL)),
        ),
      ),
    ),
  );
  yield* forkParked(
    publishStatus.pipe(
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.andThen(
        reclaim.pipe(Effect.andThen(publishStatus), Effect.repeat(Schedule.spaced("1 minute"))),
      ),
    ),
  );

  const requestReclaim = Effect.gen(function* () {
    if (restart === null || !doctorTargetsThisDatabase) {
      return yield* new DatabaseReclaimError({
        reason: `Stop T3.CodeShip on this machine, then run: ${compactCommand}`,
      });
    }
    // Only databases without automatic shrinking need it; a stale dialog can ask after another client's repair.
    if ((yield* readLayout).autoVacuum !== 0) {
      return yield* new DatabaseReclaimError({
        reason: "This database already shrinks on its own. Nothing to reclaim.",
      });
    }
    const { databaseBytes, reclaimableBytes } = yield* readPages;
    const shortfall = yield* DatabaseMaintenance.reclaimSpaceShortfall(
      config.dbPath,
      databaseBytes - reclaimableBytes,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (shortfall !== null) {
      return yield* new DatabaseReclaimError({
        reason: `Reclaiming needs ${formatGiB(shortfall.neededBytes)} of free disk space on this machine. ${formatGiB(shortfall.freeBytes)} is free.`,
      });
    }
    yield* fs.remove(reclaimFiles.failure, { force: true });
    reclaimFailure = undefined;
    yield* publishStatus;
    const requestedAt = yield* Clock.currentTimeMillis;
    // One step: a request interrupted between them would repair on some unrelated later exit.
    yield* Effect.uninterruptible(
      fs.writeFileString(reclaimFiles.request, String(requestedAt)).pipe(
        // Reply before stopping: the restart closes this connection.
        Effect.andThen(restart.pipe(Effect.delay("500 millis"), Effect.forkDetach)),
      ),
    );
    yield* Effect.logInfo("Restarting to reclaim database space");
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "DatabaseReclaimError"
        ? cause
        : new DatabaseReclaimError({ reason: "Could not prepare the repair. Try again." }),
    ),
    Effect.withSpan("DatabaseStorage.requestReclaim"),
  );

  return DatabaseStorage.of({
    reclaim,
    status: SubscriptionRef.changes(statusRef),
    requestReclaim,
  });
});

export const layer = Layer.effect(DatabaseStorage, make);
