import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { ServerSelfUpdateMethod } from "@t3tools/contracts/environment";
import {
  SERVER_UPDATE_RECEIPTS_MAX,
  ServerUpdateReceipt,
  type ServerUpdateFirstTurnCache,
  type ServerUpdateInstallerOutcome,
} from "@t3tools/contracts/serverUpdate";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { PersistenceDecodeError, PersistenceSqlError } from "../persistence/Errors.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { BOOT_SERVICE_LOG_FILE } from "./bootService.ts";
import * as UpdateDrain from "./updateDrain.ts";

/** Threads with a provider turn this long before the handoff count as warm. */
const WARM_THREAD_WINDOW = Duration.hours(1);
const MAX_WARM_THREADS = 200;
const MAX_CUT_RUNS = 10_000;
const SERVER_RECOVERY_NOTICE_SUFFIX = ":signal:server-recovery";
const DESKTOP_UPDATER_LOG_FILE = "desktop.trace.ndjson";

/**
 * The attempt this server handed off, read by the server that starts next. It lives outside the
 * database so a launcher that restores a database snapshot on rollback cannot drop it.
 */
const PendingAttempt = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    method: ServerSelfUpdateMethod,
    fromVersion: Schema.String,
    targetVersion: Schema.String,
    updateId: Schema.NullOr(Schema.String),
    handedOffAt: Schema.String,
    drainMs: Schema.Int,
    /**
     * Set once the installer reported a failure while this server lived on. Its receipt is
     * written then; the next start replaces it only if that start runs another version.
     */
    failure: Schema.optional(Schema.String),
  }),
);
type PendingAttempt = typeof PendingAttempt.Type;
const decodePendingAttempt = Schema.decodeUnknownEffect(PendingAttempt);
const encodePendingAttempt = Schema.encodeEffect(PendingAttempt);

const StoredReceipt = ServerUpdateReceipt.mapFields(({ firstTurnCache: _, ...fields }) => fields);
type StoredReceipt = typeof StoredReceipt.Type;
const WarmThread = Schema.Struct({
  threadId: Schema.String,
  providerInstanceId: Schema.NullOr(Schema.String),
});
type WarmThread = typeof WarmThread.Type;
const ReceiptRow = Schema.Struct({
  receipt: Schema.fromJsonString(StoredReceipt),
  warmThreads: Schema.fromJsonString(Schema.Array(WarmThread)),
});
const decodeReceiptRows = Schema.decodeUnknownEffect(Schema.Array(ReceiptRow));
const encodeStoredReceipt = Schema.encodeEffect(Schema.fromJsonString(StoredReceipt));
const encodeWarmThreads = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(WarmThread)));

export type UpdateReceiptsError = PersistenceSqlError | PersistenceDecodeError;

export class UpdateReceipts extends Context.Service<
  UpdateReceipts,
  {
    /**
     * Notes an update this server just handed off, for the server that starts next. Never fails:
     * a missing receipt must not stop an update.
     */
    readonly recordHandoff: (input: {
      readonly method: ServerSelfUpdateMethod;
      readonly targetVersion: string;
      readonly updateId?: string | undefined;
    }) => Effect.Effect<void>;
    /**
     * Settles the handed-off attempt at once as failed when its installer failed or the handoff
     * never stopped this server.
     */
    readonly recordInstallFailure: (reason: string) => Effect.Effect<void>;
    /**
     * Records an update attempt that failed a pre-install check before draining or stopping this
     * server. Never fails.
     */
    readonly recordPreInstallFailure: (input: {
      readonly method: ServerSelfUpdateMethod;
      readonly targetVersion: string;
      readonly reason: string;
    }) => Effect.Effect<void>;
    /**
     * Records that automatic updates held a repeating pre-install failure without draining or
     * retrying until a relevant condition changes. Never fails; returns `true` when persisted.
     */
    readonly recordHold: (input: {
      readonly method: ServerSelfUpdateMethod;
      readonly targetVersion: string;
      readonly reason: string;
      readonly holdKey?: string | undefined;
    }) => Effect.Effect<boolean>;
    /**
     * Writes the receipt of the attempt an earlier server handed off, once its cut runs and lost
     * commands are recorded. Writes nothing when no attempt is pending.
     */
    readonly settleAfterRestart: Effect.Effect<
      ServerUpdateReceipt | undefined,
      UpdateReceiptsError
    >;
    /** Receipts, newest first. */
    readonly list: (input: {
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<ServerUpdateReceipt>, UpdateReceiptsError>;
  }
>()("t3/cloud/updateReceipts") {}

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const cacheReadRatio = (
  inputTokens: number | null,
  cachedInputTokens: number | null,
): ServerUpdateFirstTurnCache["cacheReadRatio"] =>
  cachedInputTokens === null || inputTokens === null || inputTokens <= 0
    ? "unknown"
    : cachedInputTokens / inputTokens;

export const make = Effect.fn("cloud.update_receipts.make")(function* (options?: {
  /** The running version; tests start the same code as different releases. */
  readonly version?: string;
}) {
  const version = options?.version ?? packageJson.version;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const drain = yield* UpdateDrain.UpdateDrain;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pendingPath = path.join(config.baseDir, "runtime", "update-attempt.json");

  // Monotonic, so a wall-clock step while draining cannot skew the duration.
  let drainStartedAtNanos: bigint | undefined;
  yield* UpdateDrain.watchDrainingRef(drain).pipe(
    Stream.runForEach((draining) =>
      Clock.currentTimeNanos.pipe(
        Effect.map((now) => {
          drainStartedAtNanos = draining ? (drainStartedAtNanos ?? now) : undefined;
        }),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );

  const writePending = (contents: string) =>
    writeFileStringAtomically({ filePath: pendingPath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const readPending = fs.readFileString(pendingPath).pipe(
    Effect.flatMap(decodePendingAttempt),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.catch((error) =>
      Effect.logWarning("Ignoring an unreadable update attempt record.", { error }).pipe(
        Effect.andThen(fs.remove(pendingPath, { force: true })),
        Effect.ignore({ log: true }),
        Effect.as(undefined),
      ),
    ),
  );

  const currentDrainMs = Effect.gen(function* () {
    const nowNanos = yield* Clock.currentTimeNanos;
    return drainStartedAtNanos === undefined
      ? 0
      : Number((nowNanos - drainStartedAtNanos) / 1_000_000n);
  });

  const recordHandoff: UpdateReceipts["Service"]["recordHandoff"] = Effect.fn(
    "UpdateReceipts.recordHandoff",
  )(
    function* (input) {
      const nowMillis = yield* Clock.currentTimeMillis;
      const drainMs = yield* currentDrainMs;
      const contents = yield* encodePendingAttempt({
        id: `update:${version}:${input.targetVersion}:${nowMillis}`,
        method: input.method,
        fromVersion: version,
        targetVersion: input.targetVersion,
        updateId: input.updateId ?? null,
        handedOffAt: isoAt(nowMillis),
        drainMs,
      });
      yield* writePending(contents);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the update handoff for its receipt.", { cause }),
    ),
  );

  const installerLogPath = Effect.fn("UpdateReceipts.installerLogPath")(function* (
    method: ServerSelfUpdateMethod,
  ) {
    const file =
      method === "boot-service"
        ? BOOT_SERVICE_LOG_FILE
        : method === "desktop-app"
          ? DESKTOP_UPDATER_LOG_FILE
          : undefined;
    if (file === undefined) return null;
    const logPath = path.join(config.logsDir, file);
    return (yield* fs.exists(logPath).pipe(Effect.orElseSucceed(() => false))) ? logPath : null;
  });

  const installerOutcome = (
    attempt: PendingAttempt,
  ): { readonly outcome: ServerUpdateInstallerOutcome; readonly reason: string | null } => {
    const settled = launcher.settledOutcome;
    if (settled !== undefined && attempt.updateId !== null && settled.id === attempt.updateId) {
      return {
        outcome: settled.status === "committed" ? "applied" : settled.status,
        reason: settled.reason ?? null,
      };
    }
    if (version === attempt.targetVersion) return { outcome: "applied", reason: null };
    return version === attempt.fromVersion
      ? { outcome: "not-applied", reason: null }
      : { outcome: "applied", reason: `Started on ${version}, not ${attempt.targetVersion}.` };
  };

  const settle = Effect.fn("UpdateReceipts.settle")(function* (
    attempt: PendingAttempt,
    failure: string | undefined,
  ) {
    const replacesFailure = failure === undefined && attempt.failure !== undefined;
    const settledAt = isoAt(yield* Clock.currentTimeMillis);
    const handedOffMillis = DateTime.toEpochMillis(DateTime.makeUnsafe(attempt.handedOffAt));
    const warmSince = isoAt(handedOffMillis - Duration.toMillis(WARM_THREAD_WINDOW));

    const notices = yield* sql<{
      readonly runId: string;
      readonly providerInstanceId: string;
      readonly noticeId: string;
    }>`
      SELECT r.run_id AS "runId", COALESCE(r.provider_instance_id, r.provider) AS "providerInstanceId",
        t.turn_item_id AS "noticeId"
      FROM orchestration_v2_projection_turn_items t
      JOIN orchestration_v2_projection_runs r ON r.run_id = t.run_id
      WHERE t.type = 'system_notice'
        AND t.updated_at >= ${attempt.handedOffAt}
        AND t.updated_at <= ${settledAt}
        AND t.turn_item_id LIKE ${`%${SERVER_RECOVERY_NOTICE_SUFFIX}`}
      LIMIT ${MAX_CUT_RUNS}
    `.pipe(NodeSqliteClient.readOnly);
    const turnsCut: Record<string, number> = {};
    for (const notice of notices) {
      const serverRecovery = derive.runSignalTurnItem({
        runId: RunId.make(notice.runId),
        signal: "server-recovery",
      });
      if (notice.noticeId !== serverRecovery) continue;
      turnsCut[notice.providerInstanceId] = (turnsCut[notice.providerInstanceId] ?? 0) + 1;
    }

    const [lost] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM command_runs
      WHERE status = 'lost'
        AND started_at < ${attempt.handedOffAt}
        AND ended_at >= ${attempt.handedOffAt}
    `.pipe(NodeSqliteClient.readOnly);

    // SQLite takes the provider from the row that holds MAX(completed_at).
    const warmThreads = yield* sql<WarmThread>`
      SELECT pt.thread_id AS "threadId", ra.provider_instance_id AS "providerInstanceId",
        MAX(pt.completed_at) AS "lastCompletedAt"
      FROM orchestration_v2_projection_provider_turns pt
      LEFT JOIN orchestration_v2_projection_run_attempts ra ON ra.attempt_id = pt.run_attempt_id
      WHERE pt.started_at < ${attempt.handedOffAt} AND pt.completed_at >= ${warmSince}
      GROUP BY pt.thread_id
      ORDER BY "lastCompletedAt" DESC
      LIMIT ${MAX_WARM_THREADS}
    `.pipe(NodeSqliteClient.readOnly);

    const installer = installerOutcome(attempt);
    const receipt: StoredReceipt = {
      id: attempt.id,
      method: attempt.method,
      track: "cold",
      fromVersion: attempt.fromVersion,
      targetVersion: attempt.targetVersion,
      runningVersion: version,
      handedOffAt: attempt.handedOffAt,
      settledAt,
      drainMs: attempt.drainMs,
      turnsCut,
      lostCommands: lost?.count ?? 0,
      installer: {
        outcome: failure === undefined ? installer.outcome : "failed",
        exitCode: null,
        logPath: yield* installerLogPath(attempt.method),
        reason: failure ?? installer.reason,
      },
    };
    const warm = warmThreads.map(({ threadId, providerInstanceId }) => ({
      threadId,
      providerInstanceId,
    }));
    const receiptJson = yield* encodeStoredReceipt(receipt);
    const warmJson = yield* encodeWarmThreads(warm);
    // A re-settle after a crash keeps the first row; a start on a new version after a reported
    // failure replaces it, since the install went ahead after all.
    yield* replacesFailure
      ? sql`
          INSERT OR REPLACE INTO server_update_receipts
            (receipt_id, settled_at, receipt_json, warm_thread_ids_json)
          VALUES (${receipt.id}, ${settledAt}, ${receiptJson}, ${warmJson})
        `
      : sql`
          INSERT OR IGNORE INTO server_update_receipts
            (receipt_id, settled_at, receipt_json, warm_thread_ids_json)
          VALUES (${receipt.id}, ${settledAt}, ${receiptJson}, ${warmJson})
        `;
    yield* failure === undefined
      ? fs.remove(pendingPath, { force: true })
      : encodePendingAttempt({ ...attempt, failure }).pipe(Effect.flatMap(writePending));
    yield* Effect.logInfo("Recorded the server update receipt.", {
      receiptId: receipt.id,
      fromVersion: receipt.fromVersion,
      targetVersion: receipt.targetVersion,
      outcome: receipt.installer.outcome,
      turnsCut,
      lostCommands: receipt.lostCommands,
    });
    return { ...receipt, firstTurnCache: warm.map(noTurnYet) };
  });

  const settleAfterRestart: UpdateReceipts["Service"]["settleAfterRestart"] = readPending.pipe(
    Effect.flatMap((attempt) =>
      attempt === undefined
        ? Effect.undefined
        : attempt.failure !== undefined && attempt.fromVersion === version
          ? fs.remove(pendingPath, { force: true }).pipe(Effect.as(undefined))
          : settle(attempt, undefined),
    ),
    Effect.mapError(receiptsError("settleUpdateReceipt")),
    Effect.withSpan("UpdateReceipts.settleAfterRestart"),
  );

  const recordInstallFailure: UpdateReceipts["Service"]["recordInstallFailure"] = Effect.fn(
    "UpdateReceipts.recordInstallFailure",
  )(
    function* (reason) {
      const attempt = yield* readPending;
      if (
        attempt === undefined ||
        attempt.fromVersion !== version ||
        attempt.failure !== undefined
      ) {
        return;
      }
      yield* settle(attempt, reason);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the failed update's receipt.", { cause }),
    ),
  );

  let preHandoffSeq = 0;
  const writePreHandoffReceipt = Effect.fn("UpdateReceipts.writePreHandoffReceipt")(
    function* (input: {
      readonly kind: "pre-install-failed" | "held";
      readonly method: ServerSelfUpdateMethod;
      readonly targetVersion: string;
      readonly reason: string;
      readonly holdKey?: string | undefined;
    }) {
      const nowMillis = yield* Clock.currentTimeMillis;
      const timestamp = isoAt(nowMillis);
      const seq = String(++preHandoffSeq).padStart(6, "0");
      const id =
        input.kind === "held" && input.holdKey !== undefined && input.holdKey !== ""
          ? `update:hold:${version}:${input.targetVersion}:${input.holdKey}`
          : `update:${version}:${input.targetVersion}:${nowMillis}:${seq}:${input.kind}`;
      const drainMs = input.kind === "held" ? 0 : yield* currentDrainMs;
      const receipt: StoredReceipt = {
        id,
        method: input.method,
        track: "cold",
        fromVersion: version,
        targetVersion: input.targetVersion,
        runningVersion: version,
        handedOffAt: timestamp,
        settledAt: timestamp,
        drainMs,
        turnsCut: {},
        lostCommands: 0,
        installer: {
          outcome: input.kind === "held" ? "not-applied" : "failed",
          exitCode: null,
          logPath: yield* installerLogPath(input.method),
          reason: input.reason,
        },
        ...(input.kind === "held" ? { hold: { reason: input.reason } } : {}),
      };
      const receiptJson = yield* encodeStoredReceipt(receipt);
      const warmJson = yield* encodeWarmThreads([]);
      yield* sql`
        INSERT OR IGNORE INTO server_update_receipts
          (receipt_id, settled_at, receipt_json, warm_thread_ids_json)
        VALUES (${receipt.id}, ${timestamp}, ${receiptJson}, ${warmJson})
      `;
      yield* Effect.logInfo("Recorded the server update receipt.", {
        receiptId: receipt.id,
        fromVersion: receipt.fromVersion,
        targetVersion: receipt.targetVersion,
        outcome: receipt.installer.outcome,
        ...(receipt.hold === undefined ? {} : { holdReason: receipt.hold.reason }),
        turnsCut: {},
        lostCommands: 0,
      });
    },
  );

  const recordPreInstallFailure: UpdateReceipts["Service"]["recordPreInstallFailure"] = Effect.fn(
    "UpdateReceipts.recordPreInstallFailure",
  )(
    function* (input) {
      yield* writePreHandoffReceipt({ kind: "pre-install-failed", ...input });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the pre-install update failure receipt.", { cause }),
    ),
  );

  const recordHold: UpdateReceipts["Service"]["recordHold"] = Effect.fn(
    "UpdateReceipts.recordHold",
  )(
    function* (input) {
      yield* writePreHandoffReceipt({ kind: "held", ...input });
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the held update receipt.", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  // The old server holds every start from the handoff on, so the first turn after it ran on the
  // new server, even one recovery resumed before the receipt settled.
  const firstTurnCache = Effect.fn("UpdateReceipts.firstTurnCache")(function* (
    handedOffAt: string,
    warmThreads: ReadonlyArray<WarmThread>,
  ) {
    if (warmThreads.length === 0) return [];
    const warmJson = yield* encodeWarmThreads(warmThreads);
    const firstTurns = yield* sql<{
      readonly threadId: string;
      readonly providerInstanceId: string | null;
      readonly inputTokens: number | null;
      readonly cachedInputTokens: number | null;
    }>`
      WITH ranked AS (
        SELECT pt.thread_id AS thread_id, ra.provider_instance_id AS provider,
          json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens') AS input_tokens,
          json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens') AS cached_tokens,
          ROW_NUMBER() OVER (PARTITION BY pt.thread_id ORDER BY pt.started_at, pt.ordinal) AS rn
        FROM json_each(${warmJson}) warm
        JOIN orchestration_v2_projection_provider_turns pt
          ON pt.thread_id = json_extract(warm.value, '$.threadId')
        LEFT JOIN orchestration_v2_projection_run_attempts ra ON ra.attempt_id = pt.run_attempt_id
        WHERE pt.started_at >= ${handedOffAt}
          AND pt.status IN ('completed', 'interrupted', 'failed', 'cancelled')
          AND COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.localCommand'), 0) = 0
      )
      SELECT thread_id AS "threadId", provider AS "providerInstanceId",
        input_tokens AS "inputTokens", cached_tokens AS "cachedInputTokens"
      FROM ranked WHERE rn = 1
    `;
    const byThread = new Map(firstTurns.map((turn) => [turn.threadId, turn]));
    return warmThreads.map((warm): ServerUpdateFirstTurnCache => {
      const turn = byThread.get(warm.threadId);
      return turn === undefined
        ? noTurnYet(warm)
        : {
            threadId: warm.threadId,
            providerInstanceId: turn.providerInstanceId ?? warm.providerInstanceId,
            cacheReadRatio: cacheReadRatio(turn.inputTokens, turn.cachedInputTokens),
          };
    });
  });

  const list: UpdateReceipts["Service"]["list"] = Effect.fn("UpdateReceipts.list")(
    function* ({ limit }) {
      const rows = yield* sql`
        SELECT receipt_json AS "receipt", warm_thread_ids_json AS "warmThreads"
        FROM server_update_receipts
        ORDER BY settled_at DESC, receipt_id DESC
        LIMIT ${Math.min(Math.max(limit, 1), SERVER_UPDATE_RECEIPTS_MAX)}
      `.pipe(Effect.flatMap(decodeReceiptRows));
      return yield* Effect.forEach(rows, ({ receipt, warmThreads }) =>
        firstTurnCache(receipt.handedOffAt, warmThreads).pipe(
          Effect.map((cache): ServerUpdateReceipt => ({ ...receipt, firstTurnCache: cache })),
        ),
      );
    },
    NodeSqliteClient.readOnly,
    Effect.mapError(receiptsError("listUpdateReceipts")),
  );

  return UpdateReceipts.of({
    recordHandoff,
    recordInstallFailure,
    recordPreInstallFailure,
    recordHold,
    settleAfterRestart,
    list,
  });
});

const noTurnYet = (warm: WarmThread): ServerUpdateFirstTurnCache => ({
  threadId: warm.threadId,
  providerInstanceId: warm.providerInstanceId,
  cacheReadRatio: "no-turn-yet",
});

const receiptsError = (operation: string) => (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? PersistenceDecodeError.fromSchemaError("ServerUpdateReceipt", cause)
    : new PersistenceSqlError({ operation, cause });

export const layer = Layer.effect(UpdateReceipts, make());
