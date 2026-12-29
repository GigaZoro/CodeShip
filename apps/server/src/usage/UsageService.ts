import {
  defaultInstanceIdForDriver,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  resolveProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import {
  type UsageAccessRequest,
  USAGE_CONTRACT_VERSION,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
  UsageDay,
  type UsageTokenTotals,
  UsageReadError,
} from "@t3tools/contracts/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The settings stream needs a synchronous opaque key.
import * as NodeCrypto from "node:crypto";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { retryWhileWindowsLocked, writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import {
  type UsageScanSettings,
  usageScanSettings,
  usageScanSettingsKey,
} from "@t3tools/shared/usageScanSettings";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import { ClaudeDriver } from "../provider/Drivers/ClaudeDriver.ts";
import { claudeUsageReader } from "../provider/Drivers/claudeUsage.ts";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import {
  mergedProviderInstanceEnvironmentName,
  mergeProviderInstanceEnvironment,
} from "@t3tools/provider-core/server/instanceEnvironment";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import {
  canonicalModelFilter,
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
} from "./usageAggregation.ts";
import {
  attributeClaudeSpend,
  CLAUDE_LAUNCH_RETENTION_MS,
  launchSpendsGrantOf,
  type ClaudeLaunch,
  type MeteredClaudeAccount,
} from "./claudeSpendAttribution.ts";
import anthropicRates from "./anthropicRates.json" with { type: "json" };
import {
  createOverrideRateTable,
  parseRateTable,
  priceUsage,
  isUnlistedModel,
  type RateTable,
} from "./usagePricing.ts";
import {
  isPathCallPending,
  makeFileCallGate,
  PathCallPendingError,
  type FileCallLane,
} from "./usageFileCallGate.ts";
import {
  DESKTOP_HOST_SCOPE_ENV,
  isGone,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
  STAT_CONCURRENCY,
  statTranscriptFiles,
  type TranscriptPathFailure,
} from "./usageTranscriptReader.ts";
import {
  afterEvictedRead,
  carrySuperseded,
  claimedLegacyScanCacheName,
  decodeScanCache,
  dedupeWithinFile,
  hasRetainedSuperseded,
  isClaimedLegacyScanCacheName,
  isLegacyScanCacheFileName,
  isRetained,
  isFullSaveDue,
  isScanCacheInput,
  isScanCacheTemporaryName,
  markMissing,
  markPresent,
  MAX_PACKED_RECORDS,
  mergeCachedSource,
  mergeScanEntry,
  packedRecordDecodes,
  packedRecordStats,
  packRecords,
  pruneSuperseded,
  releaseRecords,
  retainedSuperseded,
  settleTailGroups,
  PREVIOUS_SCAN_CACHE_DIRECTORY_NAMES,
  SCAN_CACHE_DIRECTORY_NAME,
  scanCacheDocumentPieces,
  scanCacheSnapshotName,
  USAGE_SCAN_CACHE_VERSION,
  type CachedFile,
  type CachedSource,
  type ScanCache,
} from "./usageScanCache.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;
const METER_RATE_WAIT_MS = 5_000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const usageRetentionCutoff = (
  settings: Pick<UsageScanSettings, "usageHistoryRetentionDays">,
  nowMs: number,
) =>
  settings.usageHistoryRetentionDays === "unlimited"
    ? 0
    : Math.max(0, nowMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);

const usageRetentionWindowMs = (settings: Pick<UsageScanSettings, "usageHistoryRetentionDays">) =>
  settings.usageHistoryRetentionDays === "unlimited"
    ? Infinity
    : settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000;

// A check on a hung network mount can only be abandoned, not cancelled, so the pass stops
// waiting at its limit and leaves an abandoned path alone for the backoff.
const EXPIRED_FILE_CHECKS_TIMEOUT_MS = 5_000;
const EXPIRED_FILE_CHECK_BACKOFF_MS = 60 * 60 * 1000;
const CACHE_GAP_RETRY_MS = 60_000;
// Past this a sync is taken as stuck on disk, and the scan goes on with what memory holds
// in the rest of the caller's deadline.
const SAVED_USAGE_LOAD_WAIT_MS = 20_000;
// A store disk that hangs must not hang server shutdown: past this the final save is abandoned,
// and the rows it had not saved are lost.
const SHUTDOWN_SAVE_LIMIT_MS = 10_000;
// A row no summary used for one pass's interval keeps its records packed until a summary needs them.
const IDLE_ROW_PACK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_STORE_RELISTS = 3;
// Each piece a save writes renews its temporary's time, so one this old outlived its writer. A
// writer paused longer, such as on a sleeping laptop, only fails that save and writes it again.
const ABANDONED_SAVE_MS = 24 * 60 * 60 * 1000;

const TRANSCRIPT_READ_CONCURRENCY = 4;
const LISTING_TTL_MS = 5_000;
const ACTIVE_TRANSCRIPT_AGE_MS = 24 * 60 * 60 * 1000;
const SUMMARY_DEADLINE = "30 seconds";
const SCAN_STALL_MS = 5 * 60 * 1000;
const FOLLOW_UP_TTL_MS = 10_000;
const MAX_SCAN_KEYS = 16;
const monotonicMillis = Clock.monotonicTimeNanos.pipe(Effect.map((ns) => Number(ns / 1_000_000n)));

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const readerEnvironmentVariables = new Set(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) => usage?.environmentVariables ?? []),
);

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
const decodeCachedSource = Schema.decodeUnknownOption(
  Schema.Struct({
    dir: Schema.String,
    volumeId: Schema.String,
    seenAtMs: Schema.optionalKey(Schema.Number),
  }),
);
const decodeCacheVersion = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.Number }));
const decodeSourceRows = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    coveredSince: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  }),
);
const decodeFileRows = Schema.decodeUnknownOption(
  Schema.Struct({ files: Schema.Record(Schema.String, Schema.Unknown) }),
);
// Old snapshots stored just the cutoff. A tuple also dates the newest live record in an older-mtime file.
const EvictedRead = Schema.Union([
  Schema.Finite,
  Schema.Tuple([Schema.NullOr(Schema.Finite), Schema.Finite]),
]);
type EvictedRead = typeof EvictedRead.Type;
const evictedThrough = (read: EvictedRead | undefined) =>
  typeof read === "number" ? read : (read?.[0] ?? -Infinity);
const evictedRecordTime = (read: EvictedRead | undefined) =>
  typeof read === "number" ? -Infinity : (read?.[1] ?? -Infinity);

const coversEviction = (a: EvictedRead, b: EvictedRead) =>
  evictedThrough(a) >= evictedThrough(b) && evictedRecordTime(a) >= evictedRecordTime(b);

function mergeEviction(held: EvictedRead | undefined, incoming: EvictedRead): EvictedRead {
  if (held === undefined) return incoming;
  if (coversEviction(held, incoming)) return held;
  if (coversEviction(incoming, held)) return incoming;
  return [
    Math.max(evictedThrough(held), evictedThrough(incoming)),
    Math.max(evictedRecordTime(held), evictedRecordTime(incoming)),
  ];
}

const decodeCacheShape = Schema.decodeUnknownOption(
  Schema.Struct({
    version: Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: USAGE_SCAN_CACHE_VERSION })),
    models: Schema.Array(Schema.String),
    sessions: Schema.Array(Schema.String),
    /** Covered snapshots of every older store: the name dates from when v11 was the only one. */
    importedV11: Schema.optionalKey(Schema.Array(Schema.String)),
    importedClaims: Schema.optionalKey(Schema.Array(Schema.String)),
    evictedReads: Schema.optionalKey(Schema.Record(Schema.String, EvictedRead)),
  }),
);

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly { readonly records: readonly UsageRecord[] }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}

export interface AccountSpend {
  /** One or more of the same records count against more than one distinct grant. */
  readonly sharedSpend?: true;
  readonly unpricedModels?: ReadonlyArray<string>;
  /** Positive history spend with no matching launch in a fully retained journal. */
  readonly noApiLaunches?: true;
  readonly spendUsd: number | null;
  readonly unpricedUsage: boolean;
}

export interface SpendAccount {
  readonly instanceId: ProviderInstanceId;
  readonly linkedPlanInstanceId: string;
  readonly since: string;
}

const PAYER_SEPARATOR = ",";

export class UsageService extends Context.Service<
  UsageService,
  {
    /** Each API credit account's own spend; `launches` is the journal of every Claude launch. */
    readonly readAccountSpend: (
      accounts: ReadonlyArray<SpendAccount>,
      launches: ReadonlyArray<ClaudeLaunch>,
    ) => Effect.Effect<ReadonlyMap<ProviderInstanceId, AccountSpend>, UsageReadError>;
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
    /** Changes with every usage setting, secret environment values included, and reveals none. */
    readonly clientSettingsKey: (settings: ServerSettingsValue) => string;
    /** Standard-speed API-equivalent cost per item at the current prices, aliases and overrides; null when the model has no price. */
    readonly priceTokens: (
      items: ReadonlyArray<{ readonly model: string; readonly totals: UsageTokenTotals }>,
    ) => Effect.Effect<ReadonlyArray<number | null>, UsageReadError>;
  }
>()("t3/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  const fileCalls = makeFileCallGate();
  const runFileCall = Effect.runPromiseExitWith(yield* Effect.context<never>());
  // Runs apart from the caller's fiber: interrupting it would not take back a started native call.
  const callOnLane = <A, E>(lane: FileCallLane, filePath: string, call: Effect.Effect<A, E>) =>
    Effect.tryPromise({
      try: (signal) => lane.call(filePath, signal, () => runFileCall(call)),
      // The lane rejects only to refuse the call, or once its caller is interrupted.
      catch: () => new PathCallPendingError(),
    }).pipe(Effect.flatten);
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet, or the scan that asked stopped.
  // A read in flight is not shared either: it would end for every caller with its first one's.
  const physicalSourceIds = new Map<string, string>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(async (signal) => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = await readPhysicalSourceId(dir, hostScope, hostPlatform, {
        lane: fileCalls.lane(dir),
        signal,
      });
      if (id !== undefined) physicalSourceIds.set(dir, id);
      return id;
    });
  const hostname = yield* HostProcess.Hostname;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();
  const scope = yield* Effect.scope;
  const random = yield* SecureRandom.SecureRandom;
  // A plain hash would let a client test guesses at a low-entropy secret. A persisted key keeps
  // the value stable across restarts, so clients keep their retained answers.
  const settingsKeySecret = yield* (yield* ServerSecretStore.ServerSecretStore)
    .getOrCreateRandom("usage-settings-key", 32)
    .pipe(Effect.orDie);
  // Host values place readers' folders too. They change only with a restart, so the scan key
  // within this process leaves them out. Windows reads variable names without regard to case.
  // No path or environment entry can hold NUL, so it separates them without ambiguity.
  const readerEnvironment = yield* mergeProviderInstanceEnvironment(undefined, hostEnvironment);
  const hostReadKey = [
    yield* HostProcess.HomeDirectory,
    ...Object.entries(readerEnvironment)
      .filter(
        ([name, value]) =>
          value !== undefined &&
          readerEnvironmentVariables.has(mergedProviderInstanceEnvironmentName(name, hostPlatform)),
      )
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`),
  ].join("\0");
  const clientSettingsKey = (settings: ServerSettingsValue) =>
    NodeCrypto.createHmac("sha256", settingsKeySecret)
      .update(usageScanSettingsKey(settings))
      .update("\0")
      .update(hostReadKey)
      .digest("base64url");

  const fileCache: ScanCache = new Map();
  // A row the last idle pass found that no summary has read since stayed idle a whole interval.
  let passedRows = new WeakSet<CachedFile>();
  let usedRows = new WeakSet<CachedFile>();
  // A peer can publish an arbitrarily old read under a new name, even after compaction.
  // Keep its per-path cutoff after the records themselves have been evicted.
  const evictedReads = new Map<string, EvictedRead>();
  const unsavedEvictions = new Map<string, EvictedRead>();
  /**
   * Saved cutoffs a full save that retires every input listed at `listedAtMs` drops. Eviction
   * comes a retention period after the read; the second period covers a retired snapshot that
   * comes back, from a peer that saves late or a restored copy.
   */
  const retirableCutoffs = (listedAtMs: number, retentionMs: number) => {
    const retirableThrough = listedAtMs - 2 * retentionMs;
    const retired = new Map<string, EvictedRead>();
    for (const [filePath, read] of evictedReads) {
      const throughMs = evictedThrough(read);
      if (
        Number.isFinite(throughMs) &&
        throughMs < retirableThrough &&
        !unsavedEvictions.has(filePath)
      ) {
        retired.set(filePath, read);
      }
    }
    return retired;
  };
  /** Peer tail reads before this were all merged and retired, so their groups are settled. */
  let settledThroughMs = -Infinity;
  const batchTimestamps = new WeakMap<readonly UsageRecord[], number>();
  const latestRecordTime = (records: readonly UsageRecord[]) => {
    const cached = batchTimestamps.get(records);
    if (cached !== undefined) return cached;
    const latest = records.reduce((max, record) => Math.max(max, record.timestampMs), -Infinity);
    batchTimestamps.set(records, latest);
    return latest;
  };
  const latestFileUsage = (entry: CachedFile) =>
    Math.max(
      packedRecordStats(entry)?.latestMs ?? latestRecordTime(entry.records),
      latestRecordTime(entry.tailRecords),
    );
  const reachesWindow = (entry: CachedFile, windowStartMs: number) =>
    entry.mtimeMs >= windowStartMs || latestFileUsage(entry) >= windowStartMs;
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, CachedSource>();
  /** Monotonic time from which a path whose existence check was abandoned may be checked again. */
  const expiredCheckRetryAt = new Map<string, number>();
  /** A sync writes while this generation is ahead of the last durable generation. */
  let generation = 0;
  const observedAt = (filePath: string, nowMs: number) =>
    Math.max(
      nowMs,
      Math.max(
        fileCache.get(filePath)?.observedAtMs ?? -Infinity,
        evictedThrough(evictedReads.get(filePath)),
      ) + 1,
    );
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  let coverageGeneration = 0;
  let savedCoverageGeneration = 0;
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    coverageGeneration += 1;
    generation += 1;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const writeCacheFile = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["T3CODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = new Map();
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  const ratesLock = yield* Semaphore.make(1);
  // All first-party Anthropic entries in the pinned LiteLLM snapshot go through the
  // regular parser. Never fill gaps in a newer table with older prices.
  const fallbackRates = yield* Effect.cached(
    Effect.sync(() => parseRateTable(anthropicRates.models)),
  );
  const meterRates = Effect.suspend(() =>
    rates.size === 0 ? fallbackRates : Effect.succeed(rates),
  );

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        // A fetch may have finished during the read; its rates are newer.
        if (parsed.size === 0 || ratesFetchedAtMs !== null) return;
        rates = parsed;
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  // One wait budget per fetch, including the mirror. Other receipts must not
  // start a new five-second wait while the same request holds ratesLock.
  let meterWaitUntilMs: number | undefined;
  const fetchRateTable = Effect.gen(function* () {
    meterWaitUntilMs = (yield* monotonicMillis) + METER_RATE_WAIT_MS;
    const primary = yield* fetchRates(LITELLM_RATES_URL);
    return primary ?? (yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json"));
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        meterWaitUntilMs = undefined;
      }),
    ),
  );

  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    yield* loadSavedRates;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

    const fetched = yield* fetchRateTable;
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    rates = fetched.parsed;
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.ignoreCause,
    );
  });

  const ensureRates = (force: boolean) => ratesLock.withPermit(loadRates(force));
  const warmRates = ratesLock
    .withPermitsIfAvailable(1)(loadRates(false))
    .pipe(Effect.forkIn(scope));

  // Rates are kept for RATES_TTL_MS, so a model released after the table was fetched would stay unpriced
  // that long. A scan that meets a model the table does not list refetches early: once per model against
  // a fresh table, with loadRates keeping RATES_REFRESH_FLOOR_MS between attempts.
  const checkedUnlistedModels = new Set<string>();
  const refreshForUnlistedModels = Effect.fn("UsageService.refreshForUnlistedModels")(function* (
    models: ReadonlySet<string>,
  ) {
    const unlisted = [...models].filter(
      (model) => !checkedUnlistedModels.has(model) && isUnlistedModel(rates, model),
    );
    if (unlisted.length === 0) return;
    yield* ensureRates(true);
    const now = yield* Clock.currentTimeMillis;
    // A failed fetch leaves the models unchecked, so a later scan tries again.
    if (ratesFetchedAtMs === null || now - ratesFetchedAtMs >= RATES_REFRESH_FLOOR_MS) return;
    for (const model of unlisted) checkedUnlistedModels.add(model);
  });

  // Only an unpriced debit can delay admission. The budget includes waiting behind a
  // background refresh. An unknown or still-unpriced model stays blocked.
  const refreshMissingRates = Effect.fn("UsageService.refreshMissingRates")(function* (
    models: ReadonlySet<string>,
  ) {
    const now = yield* monotonicMillis;
    const waitMs = meterWaitUntilMs === undefined ? METER_RATE_WAIT_MS : meterWaitUntilMs - now;
    if (waitMs > 0) {
      // A timeout limits this reader, not the fetch. It may be the force refresh
      // that acquired the lock first, and its late result can still price a receipt.
      const refresh = yield* refreshForUnlistedModels(models).pipe(Effect.forkIn(scope));
      yield* Fiber.join(refresh).pipe(Effect.timeoutOption(waitMs));
    }
    return yield* meterRates;
  });

  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.map((current) => ({
      settings: usageScanSettings(current),
      key: usageScanSettingsKey(current),
    })),
    Effect.mapError(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause,
        }),
    ),
  );

  // Only enabled instances, and by default only those the user allowed; the rest are never read.
  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: UsageScanSettings,
    access: "allowed" | "unasked" | "any" = "allowed",
  ) {
    const entries = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === driver.driverKind,
    );
    const defaultId = defaultInstanceIdForDriver(driver.driverKind);
    if (
      driver.metadata.hasDefaultInstance !== false &&
      !Object.hasOwn(settings.providerInstances, defaultId)
    ) {
      entries.push([defaultId, { driver: driver.driverKind }]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries.filter(
        ([, instance]) =>
          resolveProviderInstanceEnabled(instance) &&
          (access === "any" ||
            instance.usageAccess === (access === "allowed" ? "allowed" : undefined)),
      ),
      Effect.fnUntraced(function* ([id, instance]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId: ProviderInstanceId.make(id),
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured: Object.hasOwn(settings.providerInstances, id),
        };
        return instanceConfig;
      }),
    );
  });

  // Enabled instances nobody has answered for yet. Finding a transcript folder only resolves paths.
  const accessRequests = Effect.fn("UsageService.accessRequests")(function* (
    settings: UsageScanSettings,
  ) {
    const requests: Array<UsageAccessRequest> = [];
    for (const driver of BUILT_IN_USAGE_DRIVERS) {
      const reader = driver.usage;
      if (reader === undefined) continue;
      for (const instance of yield* usageInstances(driver, settings, "unasked")) {
        const paths =
          reader.kind === "transcripts"
            ? (yield* reader.directories(instance, { awaitRefresh: false })).flatMap((entry) =>
                entry.refreshing ? [] : [entry.dir],
              )
            : [];
        requests.push({
          instanceId: instance.instanceId,
          driver: driver.driverKind,
          provider: reader.provider,
          paths,
        });
      }
    }
    return requests;
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: UsageScanSettings,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    onProgress: () => void,
    instanceIds?: ReadonlySet<ProviderInstanceId>,
    claudeDirs: ReadonlyArray<string> = [],
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    for (const { driver, reader } of transcriptReaders) {
      const { provider, format } = reader;
      const directories = yield* Effect.forEach(
        (yield* usageInstances(driver, settings)).filter(
          (instance) => instanceIds === undefined || instanceIds.has(instance.instanceId),
        ),
        (instance) =>
          reader
            .directories(instance, { awaitRefresh })
            .pipe(Effect.tap(() => Effect.sync(onProgress))),
      );
      if (provider === claudeUsageReader.provider)
        directories.push(claudeDirs.map((dir) => ({ dir })));
      for (const { dir: directory, fileName, refreshing } of directories.flat()) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const dir = yield* callOnLane(
          fileCalls.lane(previous?.dir ?? directory),
          directory,
          fileSystem.realPath(directory),
        ).pipe(Effect.orElseSucceed(() => previous?.dir ?? directory));
        onProgress();
        const currentVolumeId = yield* Effect.promise((signal) =>
          readDirectoryVolumeId(dir, fileCalls, signal),
        );
        onProgress();
        const hasRetainedHistory = fileCache
          .entries()
          .some(
            ([filePath, entry]) =>
              entry.provider === provider &&
              ((isRetained(entry, retentionCutoffMs) &&
                ((packedRecordStats(entry)?.count ?? entry.records.length) +
                  entry.tailRecords.length >
                  0 ||
                  entry.malformedRecords.length > 0)) ||
                hasRetainedSuperseded(entry, retentionCutoffMs)) &&
              isWithinDirectory(filePath, dir),
          );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        if (previous?.dir !== dir || previous.volumeId !== volumeId) {
          sourceCache.set(sourceKey, { dir, volumeId, seenAtMs: yield* Clock.currentTimeMillis });
          generation += 1;
        }
        const key = `${provider}\0${dir}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const sourceId = yield* physicalSourceId(dir);
        dirs.push({
          provider,
          format,
          dir,
          volumeId,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending };
  });

  const storeDir = path.join(config.stateDir, SCAN_CACHE_DIRECTORY_NAME);
  const previousStoreDirs = PREVIOUS_SCAN_CACHE_DIRECTORY_NAMES.map((name) =>
    path.join(config.stateDir, name),
  );
  const inPreviousStore = (file: string) => previousStoreDirs.includes(path.dirname(file));
  const writerId = yield* random.uuidV4().pipe(Effect.orDie);
  // The store sits on this process's disk, whichever host platform a test says the scan reads
  // transcripts for; Windows locks renames and cannot fsync a directory.
  const platform = HostProcess.Platform.defaultValue() === "win32" ? "win32" : hostPlatform;
  let snapshotSeq = 0;
  /** Every name this process wrote or tried to write; a full save deletes all but itself. */
  const ownSnapshots = new Set<string>();
  /** A name fixes its content, so each one is merged at most once. */
  const mergedInputs = new Map<string, "complete" | "incomplete">();
  const unreadInputs = new Set<string>();
  const claimedFrom = new Map<string, string>();
  /** Merged complete and not yet deleted: only a later full save of ours may retire them. */
  const retirable = new Set<string>();
  /** Retirable names in an older format: their rows are saved again, so a full save retires them. */
  const olderFormatInputs = new Set<string>();
  // A still-running older writer owns these immutable snapshots. Remember which ones a current
  // snapshot covers so a restart cannot reimport rows after their missing time expires.
  const importedPrevious = new Set<string>();
  const unsavedImports = new Set<string>();
  /**
   * Claimed older caches merged complete. Every full save names them, so after a stop between
   * that save and the claim's delete, a restart deletes the claim unread. A new claim of the same
   * older name has a new id and is imported in full.
   */
  const importedClaims = new Set<string>();
  const failedDeletes = new Set<string>();
  /** Characters in each name this process wrote or merged complete, to bound the store. */
  const storedChars = new Map<string, number>();
  /**
   * The row or source a current-format snapshot holds for each key. A snapshot is deleted only
   * after a full save of its deleter holds every live row it held, so a save writes only the
   * keys whose rows differ from these.
   */
  let durableFiles = new Map<string, CachedFile>();
  let durableSources = new Map<string, CachedSource>();
  /** Rows memory dropped that a snapshot still holds; they count toward the next full save. */
  const droppedRows = new Set<string>();
  let savedGeneration = 0;
  let cacheLoaded = false;
  let retryCacheAt = 0;

  type SavedUsageGapKind = "list" | "claim" | "read" | "incomplete" | "load";
  const SAVED_USAGE_GAPS: Record<
    SavedUsageGapKind,
    { readonly log: string; readonly message: string }
  > = {
    list: {
      log: "Could not list saved transcript usage",
      message: "Saved usage could not be listed.",
    },
    claim: {
      log: "Could not move older saved transcript usage into the current cache",
      message: "Older saved usage could not be moved into the current cache.",
    },
    read: {
      log: "Could not read some saved transcript usage",
      message: "Some saved usage could not be read.",
    },
    incomplete: {
      log: "Saved transcript usage is damaged or from a newer version",
      message: "Some saved usage is damaged or from a newer version and is only partly counted.",
    },
    load: {
      log: "Saved transcript usage did not load in time",
      message: "Saved usage has not finished loading.",
    },
  };
  const savedUsageGaps = new Map<
    string,
    {
      readonly kind: SavedUsageGapKind;
      readonly path: string;
      readonly damagedFiles?: readonly string[];
    }
  >();
  const gapKey = (kind: SavedUsageGapKind, file: string) => `${kind}\0${file}`;
  const reportGap = Effect.fn("UsageService.reportSavedUsageGap")(function* (
    kind: SavedUsageGapKind,
    file: string,
    cause: unknown,
    damagedFiles?: readonly string[],
  ) {
    const key = gapKey(kind, file);
    if (savedUsageGaps.has(key)) return;
    savedUsageGaps.set(key, { kind, path: file, ...(damagedFiles ? { damagedFiles } : {}) });
    yield* Effect.logError(SAVED_USAGE_GAPS[kind].log, { path: file, cause });
  });
  const recoverGap = (kind: SavedUsageGapKind, file: string) =>
    savedUsageGaps.delete(gapKey(kind, file))
      ? Effect.logInfo("Recovered saved transcript usage", { path: file })
      : Effect.void;
  const clearGap = (kind: SavedUsageGapKind, file: string) => {
    savedUsageGaps.delete(gapKey(kind, file));
  };
  const savedUsageGapMessage = (meterDir?: string) => {
    const kinds = new Set<SavedUsageGapKind>();
    for (const { kind, damagedFiles } of savedUsageGaps.values()) {
      // A shard may contain several providers. Only narrow a gap when every lost row
      // has an absolute path in a readable index. A lost shard or source can affect any home.
      if (
        meterDir !== undefined &&
        damagedFiles &&
        !damagedFiles.some((file) => isWithinDirectory(file, meterDir))
      )
        continue;
      kinds.add(kind);
    }
    const messages = (Object.keys(SAVED_USAGE_GAPS) as SavedUsageGapKind[])
      .filter((kind) => kinds.has(kind))
      .map((kind) => SAVED_USAGE_GAPS[kind].message);
    return messages.length === 0 ? undefined : messages.join(" ");
  };
  // A damaged file cannot change under its name and a late load ends on its own, so only the
  // other gaps are worth a retry.
  const hasRetryableGap = () =>
    [...savedUsageGaps.values()].some(({ kind }) => kind !== "incomplete" && kind !== "load");

  const decodeDocument = Effect.fn("UsageService.decodeScanCache")(function* (raw: string) {
    const document = yield* decodeScanCacheFile(raw).pipe(Effect.orElseSucceed(() => null));
    const version = Option.getOrUndefined(decodeCacheVersion(document))?.version;
    const shape = decodeCacheShape(document);
    const entries = decodeScanCache(document, transcriptFormats);
    const rows = decodeSourceRows(document);
    const sources = new Map<string, CachedSource>();
    const sourceRows = Option.getOrUndefined(rows)?.sources ?? {};
    for (const [key, row] of Object.entries(sourceRows)) {
      const parsed = decodeCachedSource(row);
      if (Option.isSome(parsed)) sources.set(key, parsed.value);
    }
    const fileRows = decodeFileRows(document);
    const entriesDropped = Option.isSome(fileRows)
      ? Object.keys(fileRows.value.files).length - entries.size
      : null;
    const sourcesDropped = Option.isSome(rows)
      ? Object.keys(sourceRows).length - sources.size
      : null;
    const complete = Option.isSome(shape) && entriesDropped === 0 && sourcesDropped === 0;
    const metadata = Option.getOrUndefined(shape);
    const dropped =
      !complete && metadata && sourcesDropped === 0 && Option.isSome(fileRows)
        ? Object.keys(fileRows.value.files).filter((file) => !entries.has(file))
        : [];
    const damagedFiles =
      dropped.length > 0 &&
      dropped.every((file) => path.isAbsolute(file) && path.normalize(file) === file)
        ? dropped
        : undefined;
    return {
      damagedFiles,
      version,
      entries,
      sources,
      metadata,
      complete,
      entriesDropped,
      sourcesDropped,
      coveredSince: Option.getOrUndefined(rows)?.coveredSince,
    };
  });

  // A physical read after an eviction has a later observation time than the saved cutoff.
  // A row that wins unchanged is already saved, unless an older format holds it: a later
  // build may not read that format, so a snapshot of ours saves the row again.
  const mergeIntoMemory = (
    entries: ScanCache,
    sources: ReadonlyMap<string, CachedSource>,
    durable: boolean,
  ) => {
    let changed = false;
    for (const [file, row] of entries) {
      const cutoff = evictedThrough(evictedReads.get(file));
      const incoming = Number.isFinite(cutoff) ? afterEvictedRead(row, cutoff) : row;
      if (incoming === undefined) continue;
      const held = fileCache.get(file);
      const merged = held === undefined ? incoming : mergeScanEntry(held, incoming);
      if (durable && merged === row) durableFiles.set(file, row);
      if (merged === held) continue;
      fileCache.set(file, merged);
      changed = true;
    }
    for (const [key, incoming] of sources) {
      const held = sourceCache.get(key);
      const merged = held === undefined ? incoming : mergeCachedSource(held, incoming);
      if (durable && merged === incoming) durableSources.set(key, incoming);
      if (merged === held) continue;
      sourceCache.set(key, merged);
      changed = true;
    }
    if (changed) generation += 1;
  };

  const mergeSavedUsage = Effect.fn("UsageService.mergeSavedUsage")(function* (file: string) {
    const currentStore = path.dirname(file) === storeDir;
    const claimedPath = claimedFrom.get(file);
    claimedFrom.delete(file);
    const raw = yield* fileSystem.readFileString(file).pipe(Effect.result);
    if (raw._tag === "Failure") {
      if (claimedPath !== undefined) clearGap("claim", claimedPath);
      if (raw.failure.reason._tag === "NotFound") {
        // Retired after a durable snapshot covered it: a relist finds that snapshot.
        unreadInputs.delete(file);
        clearGap("read", file);
        return "missing" as const;
      }
      unreadInputs.add(file);
      yield* reportGap("read", file, raw.failure);
      return "unread" as const;
    }
    unreadInputs.delete(file);
    const decoded = yield* decodeDocument(raw.success);
    const currentFormat = currentStore && decoded.version === USAGE_SCAN_CACHE_VERSION;
    for (const [filePath, incoming] of Object.entries(decoded.metadata?.evictedReads ?? {})) {
      const previous = evictedReads.get(filePath);
      const merged = mergeEviction(previous, incoming);
      if (currentFormat && coversEviction(incoming, merged)) unsavedEvictions.delete(filePath);
      if (merged === previous) continue;
      evictedReads.set(filePath, merged);
      if (!currentFormat) unsavedEvictions.set(filePath, merged);
      const throughMs = evictedThrough(merged);
      const held = fileCache.get(filePath);
      if (held !== undefined && throughMs > evictedThrough(previous)) {
        const retained = afterEvictedRead(held, throughMs);
        if (retained === undefined) fileCache.delete(filePath);
        else if (retained !== held) fileCache.set(filePath, retained);
      }
      generation += 1;
    }
    mergeIntoMemory(decoded.entries, decoded.sources, currentFormat);
    if (currentFormat && decoded.complete) {
      for (const [key, since] of Object.entries(decoded.coveredSince ?? {})) {
        coveredSince.set(key, Math.min(since, coveredSince.get(key) ?? Infinity));
      }
    }
    if (decoded.complete) {
      mergedInputs.set(file, "complete");
      // An older writer may still append deltas that depend on its earlier snapshots.
      if (currentStore) {
        retirable.add(file);
        if (!currentFormat) olderFormatInputs.add(file);
        storedChars.set(file, raw.success.length);
        if (currentFormat) {
          for (const name of decoded.metadata?.importedV11 ?? []) {
            if (isScanCacheInput(name)) importedPrevious.add(name);
          }
          for (const name of decoded.metadata?.importedClaims ?? []) {
            if (isClaimedLegacyScanCacheName(name)) importedClaims.add(name);
          }
        } else if (isClaimedLegacyScanCacheName(path.basename(file))) {
          importedClaims.add(path.basename(file));
        }
      } else {
        // Its rows include those of the snapshots and claims it names.
        for (const name of [
          path.basename(file),
          ...(decoded.metadata?.importedV11 ?? []),
          ...(decoded.metadata?.importedClaims ?? []),
        ]) {
          if (!isScanCacheInput(name)) continue;
          importedPrevious.add(name);
          unsavedImports.add(name);
        }
        generation += 1;
      }
      yield* recoverGap("read", file);
      if (claimedPath !== undefined) yield* recoverGap("claim", claimedPath);
      return "complete" as const;
    }
    // Kept and counted as far as it decodes: deleting it would lose what a newer build or a
    // repair could still read.
    mergedInputs.set(file, "incomplete");
    clearGap("read", file);
    if (claimedPath !== undefined) clearGap("claim", claimedPath);
    yield* reportGap(
      "incomplete",
      file,
      {
        version: decoded.version ?? null,
        entriesDropped: decoded.entriesDropped,
        sourcesDropped: decoded.sourcesDropped,
      },
      decoded.damagedFiles,
    );
    return "incomplete" as const;
  });

  const syncStoreDirectory =
    platform === "win32"
      ? Effect.void
      : Effect.scoped(Effect.flatMap(fileSystem.open(storeDir), (handle) => handle.sync));

  const deleteSavedUsage = Effect.fn("UsageService.deleteSavedUsage")(function* (file: string) {
    const removed = yield* fileSystem.remove(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.void,
      ),
      Effect.result,
    );
    if (removed._tag === "Success") {
      failedDeletes.delete(file);
      return true;
    }
    if (!failedDeletes.has(file)) {
      failedDeletes.add(file);
      yield* Effect.logError("Could not delete saved transcript usage", {
        path: file,
        cause: removed.failure,
      });
    }
    return false;
  });

  const evictFile = (filePath: string, entry: CachedFile, retentionCutoffMs: number) => {
    fileCache.delete(filePath);
    // A cold file read for a historical query can leave the cache immediately. Only an expired
    // observation or missing period is evidence against an older peer.
    const throughMs =
      entry.missingSinceMs !== undefined
        ? Math.max(entry.missingSinceMs, entry.observedAtMs)
        : entry.observedAtMs < retentionCutoffMs
          ? entry.observedAtMs
          : entry.expiredThroughMs;
    const previous = evictedReads.get(filePath);
    const lastRecord = latestFileUsage(entry);
    // A restored file may need rediscovery by its record time even after its cached rows expire.
    const discover = entry.missingSinceMs === undefined && lastRecord > entry.mtimeMs;
    const incoming = discover ? ([throughMs ?? null, lastRecord] as const) : throughMs;
    if (incoming === undefined) return;
    const merged = mergeEviction(previous, incoming);
    if (merged === previous) return;
    evictedReads.set(filePath, merged);
    unsavedEvictions.set(filePath, merged);
  };

  // An old mtime on a file newly found missing starts deletion retention today. A file still
  // present can lose its cache row once its displaced records have also expired.
  const checkExpiredFiles = Effect.fn("UsageService.checkExpiredFiles")(function* (
    retentionCutoffMs: number,
    listings: ReadonlyMap<string, Listing>,
  ) {
    const startedMs = yield* monotonicMillis;
    for (const [filePath, retryAtMs] of expiredCheckRetryAt) {
      if (retryAtMs <= startedMs) expiredCheckRetryAt.delete(filePath);
    }
    const hasRecentUsage = (entry: CachedFile) =>
      latestFileUsage(entry) >= retentionCutoffMs ||
      hasRetainedSuperseded(entry, retentionCutoffMs);
    let listedPaths: Set<string> | undefined;
    const wasListed = (file: string) => {
      listedPaths ??= new Set(
        [...listings.values()].flatMap(({ files }) => files.map(({ path }) => path)),
      );
      return listedPaths.has(file);
    };
    const unchecked: Array<readonly [string, CachedFile]> = [];
    for (const [filePath, entry] of fileCache) {
      if (
        entry.missingSinceMs === undefined &&
        !isRetained(entry, retentionCutoffMs) &&
        !(hasRecentUsage(entry) && wasListed(filePath)) &&
        !expiredCheckRetryAt.has(filePath)
      ) {
        unchecked.push([filePath, entry]);
      }
    }
    if (unchecked.length === 0) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const lanes = new Map<string, FileCallLane>();
    const laneOf = (filePath: string) => {
      const parent = path.dirname(filePath);
      let lane = lanes.get(parent);
      if (lane === undefined) {
        let sourceDir: string | undefined;
        for (const { dir } of sourceCache.values()) {
          if (
            (sourceDir === undefined || dir.length > sourceDir.length) &&
            isWithinDirectory(filePath, dir)
          ) {
            sourceDir = dir;
          }
        }
        lane = fileCalls.lane(sourceDir ?? parent);
        lanes.set(parent, lane);
      }
      return lane;
    };
    const unsettled = new Set<string>();
    yield* Effect.forEach(
      unchecked,
      ([filePath, entry]) =>
        Effect.suspend(() => {
          unsettled.add(filePath);
          return callOnLane(laneOf(filePath), filePath, fileSystem.exists(filePath));
        }).pipe(
          Effect.map((exists) => {
            unsettled.delete(filePath);
            // A scan may have stored a newer row while the check ran.
            if (fileCache.get(filePath) !== entry) return;
            if (exists) {
              if (hasRecentUsage(entry)) return;
              evictFile(filePath, entry, retentionCutoffMs);
            } else {
              fileCache.set(filePath, markMissing(entry, nowMs));
            }
            generation += 1;
          }),
          // A failed or refused check says nothing of the file: it stays unsettled and backs off.
          Effect.ignore,
        ),
      { concurrency: STAT_CONCURRENCY, discard: true },
    ).pipe(Effect.timeoutOption(EXPIRED_FILE_CHECKS_TIMEOUT_MS));
    const retryAtMs = (yield* monotonicMillis) + EXPIRED_FILE_CHECK_BACKOFF_MS;
    for (const filePath of unsettled) expiredCheckRetryAt.set(filePath, retryAtMs);
  });

  /**
   * Drops rows whose files went missing, and replaced versions' usage that went, longer than
   * retention ago, without touching the disk. A time ahead of the clock counts from now. A row
   * with a missing time drops a presence time ahead of the clock instead: kept, it would make
   * merges discard the missing time as older than the file's return.
   */
  const dropExpired = Effect.fn("UsageService.dropExpired")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const latest = yield* settingsService.getSettings.pipe(Effect.option);
    const retentionCutoffMs = Option.isSome(latest) ? usageRetentionCutoff(latest.value, nowMs) : 0;
    for (const [filePath, held] of fileCache) {
      const entry = settleTailGroups(
        pruneSuperseded(held, nowMs, retentionCutoffMs),
        settledThroughMs,
      );
      const { missingSinceMs, presentSinceMs } = entry;
      if (
        missingSinceMs !== undefined &&
        missingSinceMs < retentionCutoffMs &&
        !hasRetainedSuperseded(entry, retentionCutoffMs)
      ) {
        evictFile(filePath, entry, retentionCutoffMs);
      } else if ((missingSinceMs ?? 0) > nowMs || (presentSinceMs ?? 0) > nowMs) {
        const { missingSinceMs: _missing, presentSinceMs: _present, ...contents } = entry;
        fileCache.set(
          filePath,
          missingSinceMs === undefined
            ? { ...contents, presentSinceMs: nowMs }
            : { ...contents, missingSinceMs: Math.min(missingSinceMs, nowMs) },
        );
      } else if (entry !== held) {
        fileCache.set(filePath, entry);
      } else continue;
      generation += 1;
    }
  });

  /**
   * Publishes a snapshot under a name no reader takes until it is complete. Each piece is written
   * before the next is encoded, so the event loop runs while each write waits. Returns its
   * characters.
   */
  const writeSnapshotFile = Effect.fn("UsageService.writeSnapshotFile")(function* (
    file: string,
    pieces: Iterable<string>,
  ) {
    const temporary = `${file}.tmp`;
    const encoder = new TextEncoder();
    let chars = 0;
    yield* fileSystem.makeDirectory(storeDir, { recursive: true });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(temporary, { flag: "w" });
        for (const piece of pieces) {
          chars += piece.length;
          yield* handle.writeAll(encoder.encode(piece));
        }
        yield* handle.sync;
      }),
    ).pipe(
      Effect.andThen(retryWhileWindowsLocked(platform, fileSystem.rename(temporary, file))),
      Effect.onError(() => fileSystem.remove(temporary).pipe(Effect.ignore({ log: true }))),
    );
    yield* syncStoreDirectory;
    return chars;
  });

  /**
   * A full save is due by isFullSaveDue; a name whose delete failed does not keep it due. The
   * cutoffs it would retire count as stale rows. Live evicted reads are a few bytes each, so they
   * do not count as live rows: that would let stale file rows grow past the bound.
   */
  const fullSaveDue = (
    changedRows: number,
    retiringListedAtMs: number | undefined,
    retentionMs: number,
  ) =>
    [...olderFormatInputs].some((name) => !failedDeletes.has(name)) ||
    isFullSaveDue({
      liveRows: fileCache.size,
      staleRows:
        changedRows +
        droppedRows.size +
        (retiringListedAtMs === undefined
          ? 0
          : retirableCutoffs(retiringListedAtMs, retentionMs).size),
      retirableChars: [...ownSnapshots, ...retirable]
        .filter((name) => !failedDeletes.has(name))
        .map((name) => storedChars.get(name) ?? 0),
    });

  /**
   * Saves the rows and sources that differ from saved ones, or every live one when a full save
   * is due. Only a full save deletes: it holds every row the names it retires held. After a sync
   * that merged every saved input, listed at `retiringListedAtMs`, it also drops what only they
   * could still need.
   */
  const writeSnapshot = Effect.fn("UsageService.writeScanCacheSnapshot")(function* (
    retiringListedAtMs: number | undefined,
    retentionMs: number,
  ) {
    yield* dropExpired();
    for (const file of durableFiles.keys()) {
      if (fileCache.has(file)) continue;
      durableFiles.delete(file);
      droppedRows.add(file);
    }
    let changedRows = 0;
    for (const [file, entry] of fileCache) if (durableFiles.get(file) !== entry) changedRows += 1;
    const full = fullSaveDue(changedRows, retiringListedAtMs, retentionMs);
    const retiring = full && retiringListedAtMs !== undefined;
    const retiredCutoffs = retiring
      ? retirableCutoffs(retiringListedAtMs, retentionMs)
      : new Map<string, EvictedRead>();
    if (retiring) {
      // A snapshot written after the listing comes from a writer that pruned the reads before it.
      settledThroughMs = Math.max(settledThroughMs, retiringListedAtMs - retentionMs);
      for (const [file, entry] of fileCache) {
        const settled = settleTailGroups(entry, settledThroughMs);
        if (settled === entry) continue;
        fileCache.set(file, settled);
        generation += 1;
      }
    }
    const capturedGeneration = generation;
    const capturedCoverage = coverageGeneration;
    const files = new Map(fileCache);
    const sources = new Map(sourceCache);
    const changedFiles = [...files].filter(([file, entry]) => durableFiles.get(file) !== entry);
    const changedSources = [...sources].filter(
      ([key, source]) => durableSources.get(key) !== source,
    );
    if (
      !full &&
      changedFiles.length === 0 &&
      changedSources.length === 0 &&
      capturedCoverage === savedCoverageGeneration &&
      unsavedImports.size === 0 &&
      unsavedEvictions.size === 0
    ) {
      savedGeneration = capturedGeneration;
      return true;
    }
    const covered = [...retirable];
    const imports = [...(full ? importedPrevious : unsavedImports)];
    const evictions = new Map(full ? evictedReads : unsavedEvictions);
    for (const [filePath, read] of retiredCutoffs) {
      const recordMs = evictedRecordTime(read);
      if (Number.isFinite(recordMs)) evictions.set(filePath, [null, recordMs]);
      else evictions.delete(filePath);
    }
    snapshotSeq += 1;
    const name = scanCacheSnapshotName(writerId, snapshotSeq);
    const file = path.join(storeDir, name);
    ownSnapshots.add(file);
    const written = yield* writeSnapshotFile(
      file,
      scanCacheDocumentPieces(full ? files : changedFiles, {
        sources: Object.fromEntries(full ? sources : changedSources),
        coveredSince: Object.fromEntries(coveredSince),
        ...(imports.length === 0 ? {} : { importedV11: imports }),
        ...(full && importedClaims.size > 0 ? { importedClaims: [...importedClaims] } : {}),
        ...(evictions.size === 0 ? {} : { evictedReads: Object.fromEntries(evictions) }),
      }),
    ).pipe(Effect.result);
    if (written._tag === "Failure") {
      yield* Effect.logError("Could not save transcript usage", {
        path: file,
        cause: written.failure,
      });
      return false;
    }
    storedChars.set(file, written.success);
    unsavedImports.clear();
    for (const [filePath, throughMs] of evictions) {
      if (unsavedEvictions.get(filePath) === throughMs) unsavedEvictions.delete(filePath);
    }
    savedGeneration = capturedGeneration;
    savedCoverageGeneration = capturedCoverage;
    if (!full) {
      for (const [changed, entry] of changedFiles) durableFiles.set(changed, entry);
      for (const [key, source] of changedSources) durableSources.set(key, source);
      return true;
    }
    durableFiles = files;
    durableSources = sources;
    droppedRows.clear();
    // Only now is everything these names held durable in a snapshot of ours.
    let retiredAll = true;
    for (const own of ownSnapshots) {
      if (own === file) continue;
      if (yield* deleteSavedUsage(own)) {
        ownSnapshots.delete(own);
        storedChars.delete(own);
      } else retiredAll = false;
    }
    for (const input of covered) {
      if (yield* deleteSavedUsage(input)) {
        retirable.delete(input);
        olderFormatInputs.delete(input);
        storedChars.delete(input);
      } else retiredAll = false;
    }
    for (const [filePath, read] of retiredCutoffs) {
      if (evictedReads.get(filePath) !== read || unsavedEvictions.has(filePath)) continue;
      const kept = evictions.get(filePath);
      // A name left behind can still hold a row the cutoff trims, so the next save publishes it.
      if (!retiredAll) unsavedEvictions.set(filePath, read);
      else if (kept === undefined) evictedReads.delete(filePath);
      else evictedReads.set(filePath, kept);
    }
    return true;
  });

  // The save temporaries the latest sync listed. Only a persist removes them, after its save, so
  // they never spend the time shutdown gives the final save.
  let unfinishedSaves = new Map<string, FileSystem.File.Type | undefined>();
  const unremovableSaves = new Set<string>();
  /** Removes a save's temporary its writer left behind; a peer may publish or remove it first. */
  const removeAbandonedSave = Effect.fnUntraced(
    function* (temporary: string, staleBefore: number, kind?: FileSystem.File.Type) {
      const info = yield* fileSystem.stat(temporary);
      const modified = Option.getOrUndefined(info.mtime)?.getTime();
      if (modified === undefined || modified > staleBefore) return;
      if (kind !== undefined && info.type !== kind) return;
      yield* fileSystem.remove(temporary, { recursive: true });
      yield* Effect.logInfo("Removed an unfinished transcript usage save", { path: temporary });
    },
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.void,
    ),
    // Every persist retries it, so a temporary that cannot be removed warns once.
    (effect, temporary) =>
      Effect.catch(effect, (cause) => {
        if (unremovableSaves.has(temporary)) return Effect.void;
        unremovableSaves.add(temporary);
        return Effect.logWarning("Could not remove an unfinished transcript usage save", {
          path: temporary,
          cause,
        });
      }),
  );
  const removeUnfinishedSaves = Effect.gen(function* () {
    const abandonedBefore = (yield* Clock.currentTimeMillis) - ABANDONED_SAVE_MS;
    for (const [file, kind] of unfinishedSaves) {
      yield* removeAbandonedSave(file, abandonedBefore, kind);
    }
  });

  /**
   * Lists the store, claims older single-file caches into it and merges every name not merged
   * before. With `write`, it then saves what memory holds that no snapshot does, or compacts the
   * store when a full save is due. Returns false when that write failed.
   */
  const syncScanCache = Effect.fn("UsageService.syncScanCache")(function* (write: boolean) {
    const retryDue = (yield* monotonicMillis) >= retryCacheAt;
    const recoveredLists: string[] = [];
    const present = new Set<string>();
    const listedStores = new Set<string>();
    const unfinished = new Map<string, FileSystem.File.Type | undefined>();
    let mergedAllComplete = true;

    const list = Effect.fnUntraced(function* (dir: string) {
      if (!retryDue && savedUsageGaps.has(gapKey("list", dir))) return undefined;
      const listed = yield* fileSystem.readDirectory(dir).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed<readonly string[]>([]),
        ),
        Effect.result,
      );
      if (listed._tag === "Failure") {
        yield* reportGap("list", dir, listed.failure);
        return undefined;
      }
      if (savedUsageGaps.delete(gapKey("list", dir))) recoveredLists.push(dir);
      return listed.success;
    });
    // Claims come last: a snapshot merged before them can show one is already imported.
    const listStores = Effect.gen(function* () {
      const inputs: string[] = [];
      const claims: string[] = [];
      for (const dir of [storeDir, ...previousStoreDirs]) {
        const names = yield* list(dir);
        if (names === undefined) continue;
        listedStores.add(dir);
        for (const name of names) {
          const file = path.join(dir, name);
          if (isScanCacheTemporaryName(name)) unfinished.set(file, undefined);
          if (!isScanCacheInput(name)) continue;
          present.add(file);
          (isClaimedLegacyScanCacheName(name) ? claims : inputs).push(file);
        }
      }
      return [...inputs, ...claims];
    });

    const listedAtMs = yield* Clock.currentTimeMillis;
    let pending = yield* listStores;
    let missing = false;
    const stateNames = yield* list(config.stateDir);
    if (stateNames !== undefined) {
      for (const name of stateNames) {
        const suffix = name.lastIndexOf(".");
        if (suffix < 0 || !isLegacyScanCacheFileName(name.slice(0, suffix))) continue;
        unfinished.set(path.join(config.stateDir, name), "Directory");
      }
      for (const gap of savedUsageGaps.values()) {
        if (gap.kind === "claim" && !stateNames.includes(path.basename(gap.path))) {
          clearGap("claim", gap.path);
        }
      }
      for (const legacyName of stateNames.filter(isLegacyScanCacheFileName)) {
        const legacyPath = path.join(config.stateDir, legacyName);
        if (!retryDue && savedUsageGaps.has(gapKey("claim", legacyPath))) continue;
        const claimId = yield* random.uuidV4().pipe(Effect.orDie);
        const claimedName = claimedLegacyScanCacheName(claimId, legacyName);
        const claimedFile = path.join(storeDir, claimedName);
        const claimed = yield* fileSystem
          .makeDirectory(storeDir, { recursive: true })
          .pipe(Effect.andThen(fileSystem.rename(legacyPath, claimedFile)), Effect.result);
        if (claimed._tag === "Success") {
          claimedFrom.set(claimedFile, legacyPath);
          present.add(claimedFile);
          pending.push(claimedFile);
        } else if (claimed.failure.reason._tag === "NotFound") {
          // A peer claimed it first; its claim, or the snapshot that covers it, is in the store.
          clearGap("claim", legacyPath);
          missing = true;
        } else {
          yield* reportGap("claim", legacyPath, claimed.failure);
        }
      }
    }

    for (let relists = 0; ; relists += 1) {
      for (const name of pending) {
        if (inPreviousStore(name)) {
          if (missing) break;
          if (importedPrevious.has(path.basename(name))) continue;
        }
        if (ownSnapshots.has(name) || mergedInputs.has(name)) continue;
        if (path.dirname(name) === storeDir && importedClaims.has(path.basename(name))) {
          if (yield* deleteSavedUsage(name)) present.delete(name);
          continue;
        }
        if (unreadInputs.has(name) && !retryDue) continue;
        const outcome = yield* mergeSavedUsage(name);
        if (outcome === "missing") missing = true;
        else if (outcome !== "complete") mergedAllComplete = false;
      }
      if (!missing) break;
      if (relists === MAX_STORE_RELISTS) {
        yield* reportGap("list", storeDir, "Saved usage kept changing while it was read.");
        mergedAllComplete = false;
        break;
      }
      missing = false;
      pending = yield* listStores;
    }

    if (listedStores.size > 0) {
      // Names are never reused, so a name the store no longer lists needs no tracking.
      for (const name of [...mergedInputs.keys(), ...ownSnapshots]) {
        if (!listedStores.has(path.dirname(name)) || present.has(name)) continue;
        mergedInputs.delete(name);
        ownSnapshots.delete(name);
        retirable.delete(name);
        olderFormatInputs.delete(name);
        failedDeletes.delete(name);
        storedChars.delete(name);
      }
      for (const gap of savedUsageGaps.values()) {
        if (!listedStores.has(path.dirname(gap.path)) || present.has(gap.path)) continue;
        if (gap.kind === "incomplete") {
          clearGap("incomplete", gap.path);
          yield* Effect.logWarning(
            "Damaged saved transcript usage was removed; the part that could not be read is not counted",
            { path: gap.path },
          );
        } else if (gap.kind === "read") {
          clearGap("read", gap.path);
          unreadInputs.delete(gap.path);
        }
      }
    }

    if (previousStoreDirs.every((dir) => listedStores.has(dir))) {
      for (const name of importedPrevious) {
        if (!previousStoreDirs.some((dir) => present.has(path.join(dir, name)))) {
          importedPrevious.delete(name);
        }
      }
    }
    if (listedStores.has(storeDir)) {
      for (const name of importedClaims) {
        if (!present.has(path.join(storeDir, name))) importedClaims.delete(name);
      }
    }
    // A full save after this sync retires every saved input, so nothing but its own rows remains.
    const retiresEveryInput =
      listedStores.size === 1 + previousStoreDirs.length &&
      mergedAllComplete &&
      savedUsageGaps.size === 0 &&
      failedDeletes.size === 0 &&
      [...present].every((name) =>
        inPreviousStore(name)
          ? importedPrevious.has(path.basename(name))
          : ownSnapshots.has(name) || retirable.has(name),
      );
    const retiringListedAtMs = retiresEveryInput ? listedAtMs : undefined;
    const latestRetentionSettings = yield* settingsService.getSettings.pipe(Effect.option);
    const retentionMs = Option.isSome(latestRetentionSettings)
      ? usageRetentionWindowMs(latestRetentionSettings.value)
      : Infinity;
    const needsWrite =
      write && (generation !== savedGeneration || fullSaveDue(0, retiringListedAtMs, retentionMs));
    const saved = needsWrite ? yield* writeSnapshot(retiringListedAtMs, retentionMs) : true;
    unfinishedSaves = unfinished;

    for (const dir of recoveredLists) {
      if (mergedAllComplete && !savedUsageGaps.has(gapKey("list", dir))) {
        yield* Effect.logInfo("Recovered saved transcript usage", { path: dir });
      }
    }
    cacheLoaded = true;
    if (retryDue && hasRetryableGap()) {
      retryCacheAt = (yield* monotonicMillis) + CACHE_GAP_RETRY_MS;
    }
    return saved;
  });

  const syncLock = yield* Semaphore.make(1);
  /** Every sync runs on a fiber held here, so shutdown can stop them all and take the permit at once. */
  const syncFibers = new Set<Fiber.Fiber<boolean>>();
  const forkSync = (sync: Effect.Effect<boolean>) =>
    Effect.forkDetach(syncLock.withPermit(sync)).pipe(
      Effect.tap((fiber) =>
        Effect.sync(() => {
          syncFibers.add(fiber);
          fiber.addObserver(() => syncFibers.delete(fiber));
        }),
      ),
    );
  const scanCacheLoadDue = Effect.gen(function* () {
    if (!cacheLoaded) return true;
    return hasRetryableGap() && (yield* monotonicMillis) >= retryCacheAt;
  });
  const loadScanCache = Effect.gen(function* () {
    return (yield* scanCacheLoadDue) ? yield* syncScanCache(false) : true;
  });
  // Only a first load or a due retry makes a scan wait, and never for a write: the scan's own
  // persist saves what the load merged. A late load keeps running, and scans skip it until it ends.
  const ensureScanCacheLoaded = Effect.gen(function* () {
    if (savedUsageGaps.has(gapKey("load", storeDir)) || !(yield* scanCacheLoadDue)) return;
    let ended: Exit.Exit<boolean> | undefined;
    // Only a load that outlived its wait, and so reported the gap, has no caller left to see its end.
    // That end says only that the load ended; a list or read gap it left reports itself.
    const settleLateLoad = Effect.suspend(() => {
      if (ended === undefined || !savedUsageGaps.delete(gapKey("load", storeDir))) {
        return Effect.void;
      }
      if (Exit.isSuccess(ended)) {
        return Effect.logInfo("Saved transcript usage finished loading", { path: storeDir });
      }
      return Cause.hasInterruptsOnly(ended.cause)
        ? Effect.void
        : Effect.logError("Saved transcript usage failed to load", {
            path: storeDir,
            cause: ended.cause,
          });
    });
    const load = yield* forkSync(
      loadScanCache.pipe(
        Effect.onExit((exit) => {
          ended = exit;
          return settleLateLoad;
        }),
      ),
    );
    const loaded = yield* Fiber.join(load).pipe(Effect.timeoutOption(SAVED_USAGE_LOAD_WAIT_MS));
    if (Option.isSome(loaded) || ended !== undefined) return;
    yield* reportGap("load", storeDir, "The saved usage sync did not finish in time.");
    // The load can end while the gap is reported, before there is a gap for it to settle.
    yield* settleLateLoad;
  });
  // A persist saves memory as it is when it gets the lock, so one still waiting covers every scan
  // behind it, and a hung sync holds one waiting persist rather than one per scan.
  let persistWaiting = false;
  const schedulePersist = Effect.suspend(() => {
    if (persistWaiting) return Effect.void;
    persistWaiting = true;
    const persist = Effect.suspend(() => {
      persistWaiting = false;
      return syncScanCache(true).pipe(Effect.tap(() => removeUnfinishedSaves));
    });
    return forkSync(persist).pipe(Effect.asVoid);
  });
  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...syncFibers])).pipe(Effect.asVoid);
  // An interrupted sync loses nothing: the final sync writes whatever it left unsaved. It runs
  // detached so its limit holds even while an interrupted sync's cleanup waits on a hung disk.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const finalSync = yield* Effect.forkDetach(
        Effect.suspend(() => Fiber.interruptAll([...syncFibers])).pipe(
          Effect.andThen(syncLock.withPermit(syncScanCache(true))),
        ),
      );
      const saved = yield* Fiber.join(finalSync).pipe(Effect.timeoutOption(SHUTDOWN_SAVE_LIMIT_MS));
      if (Option.isSome(saved) && saved.value) return;
      if (Option.isNone(saved)) yield* Effect.forkDetach(Fiber.interrupt(finalSync));
      yield* Effect.logError(
        Option.isSome(saved)
          ? "Could not finish saving transcript usage at shutdown"
          : "Saving transcript usage at shutdown did not finish in time",
        {
          path: storeDir,
          unsavedRows: [...fileCache].filter(([file, entry]) => durableFiles.get(file) !== entry)
            .length,
        },
      );
    }),
  );
  /**
   * Packs the records of rows that stayed idle since the last pass, and drops what summaries
   * decoded from packed rows they no longer use. A row stored since then, such as one a summary
   * corrected after reading it, waits for the next pass. It holds the sync lock so that a save's
   * record of which rows are durable follows each row it replaces.
   */
  const packIdleRows = Effect.gen(function* () {
    const passed = passedRows;
    const used = usedRows;
    passedRows = new WeakSet();
    usedRows = new WeakSet();
    let packed = 0;
    let released = 0;
    let work = 0;
    for (const [filePath, entry] of fileCache) {
      let row = entry;
      work += 1;
      if (passed.has(entry) && !used.has(entry) && !usedRows.has(entry)) {
        if (packedRecordStats(entry) !== undefined) {
          if (releaseRecords(entry)) released += 1;
        } else {
          work += entry.records.length;
          row = packRecords(entry) ?? entry;
          if (row !== entry) {
            fileCache.set(filePath, row);
            if (durableFiles.get(filePath) === entry) durableFiles.set(filePath, row);
            packed += 1;
          }
        }
      }
      passedRows.add(row);
      // One row packs at most MAX_PACKED_RECORDS, so less than twice that runs between yields.
      if (work >= MAX_PACKED_RECORDS) {
        work = 0;
        yield* Effect.yieldNow;
      }
    }
    if (packed + released === 0) return;
    yield* Effect.logDebug("Packed idle transcript usage", {
      packed,
      released,
      decodes: packedRecordDecodes(),
    });
  });
  // Forked after the finalizer so a shutdown stops it before the final sync.
  yield* Effect.sleep(IDLE_ROW_PACK_INTERVAL_MS).pipe(
    Effect.andThen(syncLock.withPermit(packIdleRows)),
    Effect.catchDefect((defect) =>
      Effect.logError("Could not pack idle transcript usage", { cause: defect }),
    ),
    Effect.forever,
    Effect.forkIn(scope),
  );
  // Claim older caches promptly, before an older build sharing this directory rewrites them.
  // Forked after the finalizer so a shutdown stops this fiber before the final sync.
  yield* Effect.suspend(() => fileSystem.readDirectory(config.stateDir)).pipe(
    Effect.map((names) => names.some(isLegacyScanCacheFileName)),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(false),
    ),
    Effect.orElseSucceed(() => true),
    Effect.flatMap((due) => (due ? forkSync(loadScanCache) : Effect.void)),
    Effect.forkIn(scope),
  );

  const readFileRecords = Effect.fn("UsageService.readFileRecords")(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
    lane: FileCallLane,
    onProgress: () => void,
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly failure?: TranscriptPathFailure;
    readonly parsed: boolean;
  }> {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      !cached.needsReparse &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
    ) {
      // The request sums these records later, so a pass in between must not drop them.
      usedRows.add(cached);
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
        parsed: false,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined &&
      !cached.needsReparse &&
      cached.provider === provider &&
      size > cached.size
        ? cached.position
        : undefined;

    const read = yield* Effect.tryPromise({
      try: (signal) =>
        readTranscriptRecords(filePath, format, resumeFrom, { signal, onProgress, lane }),
      catch: (cause): TranscriptPathFailure => ({ path: filePath, cause }),
    }).pipe(Effect.result);
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (read._tag === "Failure") {
      const reused = cached?.provider === provider ? cached : undefined;
      if (reused !== undefined) usedRows.add(reused);
      const kept = {
        records: reused === undefined ? [] : [...reused.records, ...reused.tailRecords],
        malformedRecords: reused?.malformedRecords ?? [],
        parsed: false,
      };
      // A file removed since the listing is gone, not unreadable; the next listing marks it missing.
      if (isGone(read.failure.cause)) return kept;
      return { ...kept, failure: read.failure };
    }
    const parsed = read.success;

    const identity = (record: UsageRecord) =>
      encodeUsageRecordKey([
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        record.rateModel,
        record.totals,
        record.reportedCostUsd,
        record.dedupeKey,
      ]);
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (parsed.resumed && cached !== undefined && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const base = parsed.resumed && cached !== undefined ? cached.records : [];
    const records = dedupeWithinFile([...base, ...parsed.records]);
    const tailRecords = parsed.tailRecords;
    const seen = new Set<string>();
    for (const record of records) {
      if (record.dedupeKey !== null) seen.add(record.dedupeKey);
    }
    for (const record of tailRecords) {
      if (record.dedupeKey !== null) seen.add(record.dedupeKey);
    }

    const row: CachedFile = {
      size,
      mtimeMs,
      provider,
      observedAtMs: observedAt(filePath, yield* Clock.currentTimeMillis),
      records: correctedBatch(records),
      tailRecords: correctedBatch(tailRecords),
      malformedRecords: parsed.malformedRecords,
      position: parsed.position,
    };
    const held = fileCache.get(filePath);
    fileCache.set(
      filePath,
      held === undefined
        ? row
        : carrySuperseded(row, held, {
            liveKeys: seen,
            ...(parsed.resumed && cached !== undefined ? { retainedPrefix: cached } : {}),
          }),
    );
    generation += 1;
    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      parsed: true,
    };
  });

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files:
      | readonly {
          readonly path: string;
          readonly records: readonly UsageRecord[];
          readonly malformedRecords: readonly number[];
        }[]
      | null;

    readonly refreshing?: true;
  }

  type Listing = Awaited<ReturnType<typeof listTranscriptFiles>>;
  const listings = new Map<string, Listing & { readonly expiresAt: number }>();

  const transcriptListing = Effect.fn("UsageService.transcriptListing")(function* (
    key: string,
    dir: string,
    fileName: string | undefined,
    lane: FileCallLane,
    onProgress: () => void,
  ) {
    const now = yield* monotonicMillis;
    const cached = listings.get(key);
    if (cached === undefined || cached.expiresAt <= now) {
      const result = yield* Effect.promise((signal) =>
        listTranscriptFiles(dir, -Infinity, { fileName, signal, onProgress, lane }),
      );
      const completedAt = yield* monotonicMillis;
      for (const [key, entry] of listings) {
        if (entry.expiresAt <= completedAt) listings.delete(key);
      }
      listings.set(key, { ...result, expiresAt: completedAt + LISTING_TTL_MS });
      return result;
    }

    const hotSince = (yield* Clock.currentTimeMillis) - ACTIVE_TRANSCRIPT_AGE_MS;
    const hotPaths = cached.files
      .filter((file) => file.mtimeMs >= hotSince)
      .map((file) => file.path);
    const updated = yield* Effect.promise((signal) =>
      statTranscriptFiles(hotPaths, -Infinity, { signal, onProgress, lane }),
    );
    const byPath = new Map(updated.files.map((file) => [file.path, file]));
    const files = cached.files.flatMap((file) => {
      if (file.mtimeMs < hotSince) return [file];
      const current = byPath.get(file.path);
      return current === undefined ? [] : [current];
    });
    return { files, failures: [...cached.failures, ...updated.failures] };
  });

  /**
   * Paths each listing key logged as unreadable. A path logs again after it reads or goes, or when a
   * real cause follows a pending call, whose own result reaches no caller.
   */
  type LoggedFailure = "pending" | "failed";
  const loggedUnreadable = new Map<string, ReadonlyMap<string, LoggedFailure>>();
  const logUnreadablePaths = Effect.fn("UsageService.logUnreadablePaths")(function* (
    key: string,
    failures: readonly TranscriptPathFailure[],
    listing: Listing,
    read: readonly { readonly path: string }[],
  ) {
    const logged = loggedUnreadable.get(key);
    if (logged === undefined && failures.length === 0) return;
    const unreadable = new Map<string, LoggedFailure>();
    for (const { path: failedPath, cause } of failures) {
      const before = unreadable.get(failedPath) ?? logged?.get(failedPath);
      const now: LoggedFailure = isPathCallPending(cause) ? "pending" : "failed";
      if (before === undefined || (before === "pending" && now === "failed")) {
        yield* Effect.logError("Could not read transcript usage", { path: failedPath, cause });
      }
      unreadable.set(failedPath, before === "failed" ? before : now);
    }
    if (logged !== undefined) {
      // A path this scan did not try has not read again while it is listed, or while a failed path
      // above it may have hidden it. Otherwise it is gone or, as a folder, read again.
      const tried = new Set(read.map((file) => file.path));
      const listed = new Set(listing.files.map((file) => file.path));
      for (const [loggedPath, before] of logged) {
        if (unreadable.has(loggedPath) || tried.has(loggedPath)) continue;
        const hidden = listing.failures.some(({ path: failedPath }) =>
          isWithinDirectory(loggedPath, failedPath),
        );
        if (listed.has(loggedPath) || hidden) unreadable.set(loggedPath, before);
      }
    }
    if (unreadable.size === 0) loggedUnreadable.delete(key);
    else loggedUnreadable.set(key, unreadable);
  });

  /**
   * A listed file that had gone missing clears its missing time and records when it came back.
   * observedAtMs stays: only a read of the file may make a row win over another process's row.
   */
  const recordPresent = (provider: UsageProviderKind, present: Listing["files"], nowMs: number) => {
    for (const { path: filePath } of present) {
      const entry = fileCache.get(filePath);
      if (entry?.provider !== provider || entry.missingSinceMs === undefined) continue;
      fileCache.set(filePath, markPresent(entry, nowMs));
      generation += 1;
    }
  };

  /** A complete listing that lacks a cached file starts its missing time. */
  const recordMissing = (
    provider: UsageProviderKind,
    dir: string,
    present: ReadonlySet<string>,
    nowMs: number,
  ) => {
    for (const [filePath, entry] of fileCache) {
      if (
        entry.provider !== provider ||
        entry.missingSinceMs !== undefined ||
        present.has(filePath) ||
        !isWithinDirectory(filePath, dir)
      ) {
        continue;
      }
      fileCache.set(filePath, markMissing(entry, nowMs));
      generation += 1;
    }
  };

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    scanListings: Map<string, Listing>,
    onProgress: () => void,
  ) {
    const { provider, format, dir, volumeId, physicalSourceId, fileName } = source;
    const identity = {
      provider,
      dir,
      volumeId,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    const key = `${dir}\0${fileName ?? ""}`;
    const lane = fileCalls.lane(dir);
    const exists = yield* callOnLane(lane, dir, fileSystem.exists(dir)).pipe(
      Effect.catchCause(() => Effect.void),
    );
    if (exists !== true) {
      listings.delete(key);
      // A failed check says nothing about the files, so only a directory known gone marks them.
      if (exists === false) {
        loggedUnreadable.delete(key);
        recordMissing(provider, dir, new Set(), yield* Clock.currentTimeMillis);
        cover(source, windowStartMs);
        return { ...identity, files: null } satisfies ScannedDir;
      }
      return {
        ...identity,
        files: null,
        status: "failed",
        message: "Could not check the transcript directory.",
      } satisfies ScannedDir;
    }
    const listing =
      scanListings.get(key) ?? (yield* transcriptListing(key, dir, fileName, lane, onProgress));
    scanListings.set(key, listing);
    const listedAtMs = yield* Clock.currentTimeMillis;
    recordPresent(provider, listing.files, listedAtMs);
    // A listing that could not read every path cannot tell which files are gone.
    if (listing.failures.length === 0) {
      recordMissing(provider, dir, new Set(listing.files.map((file) => file.path)), listedAtMs);
    }
    const candidates = listing.files.filter((file) => {
      if (file.mtimeMs >= windowStartMs) return true;
      // A changed file can have an older mtime than either version's usage.
      const held = fileCache.get(file.path);
      if (
        held?.provider === provider &&
        (held.size !== file.size ||
          held.mtimeMs !== file.mtimeMs ||
          reachesWindow(held, windowStartMs))
      )
        return true;
      return evictedRecordTime(evictedReads.get(file.path)) >= windowStartMs;
    });
    const read = yield* Effect.forEach(
      candidates,
      (file) =>
        readFileRecords(
          file.path,
          file.size,
          file.mtimeMs,
          provider,
          format,
          lane,
          onProgress,
        ).pipe(
          Effect.map((result) => {
            onProgress();
            return { path: file.path, ...result };
          }),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const failures = [
      ...listing.failures,
      ...read.flatMap(({ failure }) => (failure === undefined ? [] : [failure])),
    ];
    yield* logUnreadablePaths(key, failures, listing, read);
    const unread = failures.length;
    if (unread === 0) {
      const livePaths = new Set(listing.files.map((file) => file.path));
      for (const file of read) {
        if (file.failure !== undefined || !file.path.endsWith(".jsonl.zst")) continue;
        const original = file.path.slice(0, -4);
        if (!livePaths.has(original) && fileCache.delete(original)) generation += 1;
      }
      cover(source, windowStartMs);
    }
    yield* Effect.annotateCurrentSpan({
      "usage.files": candidates.length,
      "usage.files_parsed": read.filter((file) => file.parsed).length,
    });
    return {
      ...identity,
      files: read,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  const collectProviderDirs = Effect.fn("UsageService.collectProviderDirs")(function* (
    windowStartMs: number,
    settings: UsageScanSettings,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    providers?: ReadonlySet<UsageProviderKind>,
    completed?: Map<UsageProviderKind, readonly ScannedDir[]>,
  ) {
    const scanned = yield* Effect.forEach(
      scanReaders.filter(({ reader }) => providers === undefined || providers.has(reader.provider)),
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({ instances, settings, windowStartMs, retentionCutoffMs, awaitRefresh }),
          ),
          Effect.flatMap((sources) =>
            Effect.forEach(sources, ({ volumeId, ...source }) =>
              Effect.map(
                // A reader's own volumeId names a remote account, not a local directory.
                volumeId === undefined
                  ? Effect.all([
                      Effect.promise((signal) =>
                        readDirectoryVolumeId(source.dir, fileCalls, signal),
                      ),
                      physicalSourceId(source.dir),
                    ])
                  : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
                ([resolved, sourceId]): ScannedDir => ({
                  ...source,
                  files: source.files?.map((file) => ({ ...file, malformedRecords: [] })) ?? null,
                  provider: reader.provider,
                  volumeId: resolved,
                  ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
                }),
              ),
            ),
          ),
          Effect.tap((sources) => Effect.sync(() => completed?.set(reader.provider, sources))),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    return scanned.flat();
  });

  type ScanWindow = {
    readonly hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null;
    readonly windowStartMs: number;
    readonly retentionCutoffMs: number;
    readonly startedAtMs: number;
    readonly rates: RateTable;
    readonly pricing: UsagePricing;
    readonly fromMemory?: boolean;
  };

  interface ScanFlight {
    readonly key: string;
    readonly input: UsageSummaryInput;
    readonly settings: UsageScanSettings;
    readonly saved: Deferred.Deferred<UsageSummary, UsageReadError>;
    readonly initial: Deferred.Deferred<UsageSummary, UsageReadError>;
    readonly refreshed: Deferred.Deferred<UsageSummary, UsageReadError>;
    snapshot?: UsageSummary;
    hadInitialCaller: boolean;
    needsFollowUp: boolean;
  }

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: UsageScanSettings,
    flight: ScanFlight,
    onProgress: () => void,
  ): Effect.fn.Return<UsageSummary, UsageReadError> {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 7 days",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    yield* ensureScanCacheLoaded;
    // A backup restored after deletion retention expired cannot revive the displaced contents.
    yield* dropExpired();

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }
    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs = usageRetentionCutoff(settings, startedAtMs);

    const completedProviders = new Map<UsageProviderKind, readonly ScannedDir[]>();
    const rateLoad = yield* ensureRates(false).pipe(Effect.forkChild);
    const providerLoad = yield* collectProviderDirs(
      windowStartMs,
      settings,
      retentionCutoffMs,
      false,
      undefined,
      completedProviders,
    ).pipe(Effect.forkChild);
    const { dirs, pending } = yield* resolveTranscriptDirs(
      settings,
      retentionCutoffMs,
      false,
      onProgress,
    ).pipe(Effect.provideContext(readerContext));
    const makeWindow = (fromMemory = false): ScanWindow => ({
      hourlyWindow,
      windowStartMs,
      retentionCutoffMs,
      startedAtMs,
      rates,
      pricing: pricing(),
      fromMemory,
    });
    const providerProgress = () =>
      scanReaders.flatMap(
        ({ reader }) =>
          completedProviders.get(reader.provider) ?? [
            {
              provider: reader.provider,
              dir: `usage-refresh:${reader.provider}`,
              volumeId: "",
              files: [],
              status: "partial" as const,
              message: "Usage source is still refreshing.",
              refreshing: true as const,
            },
          ],
      );
    if (
      input.provisional === true &&
      input.awaitRefresh !== true &&
      savedUsageGapMessage() === undefined &&
      dirs.length > 0 &&
      new Set(dirs.map(({ dir }) => dir)).size === dirs.length &&
      dirs.every((source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs)
    ) {
      yield* loadSavedRates;
      const saved = yield* aggregateSummary(
        input,
        settings,
        [
          ...dirs.map((source): ScannedDir => ({ ...source, files: [] })),
          ...pending,
          ...providerProgress(),
        ],
        makeWindow(true),
      );
      if (saved.buckets.length > 0) {
        flight.snapshot = saved;
        yield* Deferred.succeed(flight.saved, saved);
      }
    }
    const scanListings = new Map<string, Listing>();
    const transcripts = yield* Effect.forEach(dirs, (dir) =>
      scanTranscriptDir(dir, windowStartMs, scanListings, onProgress),
    );
    const latestRetention = yield* settingsService.getSettings.pipe(Effect.option);
    if (Option.isSome(latestRetention)) {
      yield* checkExpiredFiles(
        usageRetentionCutoff(latestRetention.value, startedAtMs),
        scanListings,
      );
    }

    yield* Fiber.join(rateLoad);
    const window = makeWindow();
    if (providerLoad.pollUnsafe() === undefined) {
      flight.snapshot = yield* aggregateSummary(
        input,
        settings,
        [...transcripts, ...pending, ...providerProgress()],
        window,
      );
    }
    const providers = yield* Fiber.join(providerLoad);
    const initial = yield* aggregateSummary(
      input,
      settings,
      [...transcripts, ...pending, ...providers],
      window,
      flight,
    );
    flight.snapshot = initial;
    const refreshing = new Set(
      providers.filter((source) => source.refreshing).map((source) => source.provider),
    );
    if (refreshing.size === 0 && pending.length === 0) return initial;

    yield* schedulePersist;
    if (flight.hadInitialCaller) flight.needsFollowUp = true;
    yield* Deferred.succeed(flight.saved, initial);
    yield* Deferred.succeed(flight.initial, initial);
    const refreshedProviders = collectProviderDirs(
      windowStartMs,
      settings,
      retentionCutoffMs,
      true,
      refreshing,
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Usage source refresh failed", { reason: error.reason }).pipe(
          Effect.as(
            providers
              .filter((source) => refreshing.has(source.provider))
              .map(({ refreshing: _, ...source }): ScannedDir => ({
                ...source,
                status: "failed",
                message: "Usage source could not be refreshed.",
              })),
          ),
        ),
      ),
    );
    const refreshedTranscripts =
      pending.length === 0
        ? Effect.succeed(transcripts)
        : resolveTranscriptDirs(settings, retentionCutoffMs, true, onProgress).pipe(
            Effect.provideContext(readerContext),
            Effect.flatMap(({ dirs, pending }) =>
              Effect.forEach(dirs, (dir) =>
                scanTranscriptDir(dir, windowStartMs, scanListings, onProgress),
              ).pipe(Effect.map((scanned) => [...scanned, ...pending])),
            ),
          );
    const [refreshed, updatedTranscripts] = yield* Effect.all(
      [refreshedProviders, refreshedTranscripts],
      { concurrency: 2 },
    );
    return yield* aggregateSummary(
      input,
      settings,
      [
        ...updatedTranscripts,
        ...providers.filter((source) => !refreshing.has(source.provider)),
        ...refreshed,
      ],
      makeWindow(),
    );
  });

  const aggregateSummary = Effect.fn("UsageService.aggregateSummary")(function* (
    input: UsageSummaryInput,
    settings: UsageScanSettings,
    scannedDirs: readonly ScannedDir[],
    window: ScanWindow,
    flight?: ScanFlight,
    /** Names each record's bucket in place of its folder; null leaves the record out. */
    attribute?: (
      files: ReadonlyArray<{ readonly dir: string; readonly records: readonly UsageRecord[] }>,
    ) => (record: UsageRecord, dir: string) => string | null,
  ) {
    const { hourlyWindow, windowStartMs, retentionCutoffMs, startedAtMs, fromMemory } = window;
    const inWindow = usageTimestampFilter({ ...input, ...hourlyWindow });
    // Deleted transcripts' and replaced versions' saved usage aggregates and deduplicates normally.
    const filesByDir = scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles = [...(files ?? [])];
      const liveIndex = new Map(retainedFiles.map((file, index) => [file.path, index]));
      for (const [filePath, entry] of fileCache) {
        if (entry.provider !== provider) continue;
        const index = liveIndex.get(filePath);
        if (index !== undefined) usedRows.add(entry);
        const includeCached =
          index === undefined &&
          reachesWindow(entry, windowStartMs) &&
          isRetained(entry, retentionCutoffMs);
        if (!includeCached && !hasRetainedSuperseded(entry, retentionCutoffMs)) continue;
        if (index === undefined && !isWithinDirectory(filePath, dir)) continue;
        const superseded = retainedSuperseded(entry, retentionCutoffMs, provider);
        if (index !== undefined) {
          if (superseded.length === 0) continue;
          const file = retainedFiles[index]!;
          retainedFiles[index] = { ...file, records: [...file.records, ...superseded] };
        } else if (includeCached) {
          usedRows.add(entry);
          retainedFiles.push({
            path: filePath,
            records: [...entry.records, ...entry.tailRecords, ...superseded],
            malformedRecords: entry.malformedRecords,
          });
        } else if (superseded.length > 0) {
          retainedFiles.push({ path: filePath, records: superseded, malformedRecords: [] });
        }
      }
      return retainedFiles.flatMap((file) => {
        // A keyed copy outside the window still claims its key, so a later copy is not counted.
        const records = file.records.filter(
          (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
        );
        const malformedRecords = file.malformedRecords.filter(inWindow);
        return records.length === 0 && malformedRecords.length === 0
          ? []
          : [{ ...file, records, malformedRecords }];
      });
    });
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    let scanRates = window.rates;
    let scanPricing = window.pricing;
    if (flight !== undefined && !fromMemory) {
      const rateModels = new Set<string>();
      for (const files of filesByDir) {
        for (const { records } of files) {
          for (const record of records) {
            const alias = modelAliases.get(record.model);
            if (!priceOverrides.has((alias ?? record.model).trim())) {
              rateModels.add(alias ?? record.rateModel ?? record.model);
            }
          }
        }
      }
      yield* refreshForUnlistedModels(rateModels);
      scanRates = rates;
      scanPricing = pricing();
    }
    const finish = Effect.fn("UsageService.finishSummary")(function* () {
      const aggregator = new UsageAggregator({
        timeZone: input.timeZone,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        resolution: input.resolution ?? "day",
        ...hourlyWindow,
        rates: scanRates,
        priceOverrides,
        modelAliases,
        rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
        ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      });

      const crossFileSessions = sharedSessions(filesByDir.flat());
      const bucketOf = attribute?.(
        filesByDir.flatMap((files, source) =>
          files.map(({ records }) => ({ dir: scannedDirs[source]!.dir, records })),
        ),
      );
      const counts = filesByDir.map(() => ({
        scannedFiles: 0,
        skippedFiles: 0,
        malformedRecords: 0,
        latestMalformedMs: -Infinity,
        sessionIds: new Set<string>(),
        counted: false,
      }));
      // The earliest first record wins duplicate credit, with byte-ordered paths breaking ties.
      const orderedFiles = filesByDir
        .flatMap((files, source) =>
          files.map((file) => ({
            file,
            source,
            first: file.records[0]?.timestampMs ?? Infinity,
            pathBytes: Buffer.from(file.path),
          })),
        )
        .sort(
          (left, right) =>
            left.first - right.first || Buffer.compare(left.pathBytes, right.pathBytes),
        );
      for (const { file, source } of orderedFiles) {
        const count = counts[source]!;
        const { dir } = scannedDirs[source]!;
        count.malformedRecords += file.malformedRecords.length;
        if (attribute) {
          for (const timestamp of file.malformedRecords) {
            count.latestMalformedMs = Math.max(count.latestMalformedMs, timestamp);
          }
        }
        if (file.records.length === 0) {
          count.skippedFiles++;
          continue;
        }
        count.scannedFiles++;
        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of file.records) {
          const record = correctedRecord(rawRecord);
          const bucket = bucketOf === undefined ? dir : bucketOf(record, dir);
          if (bucket === null) continue;
          let usageRecord = record;
          if (
            sharedSessionProviders.has(record.provider) &&
            crossFileSessions.has(record.sessionId)
          ) {
            // Preserve repeated equal events within a file, including second-precision timestamps.
            const key = encodeUsageRecordKey([
              record.provider,
              record.sessionId,
              record.timestampMs,
              record.model,
              record.totals,
            ]);
            const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
            eventOccurrences.set(key, occurrence);
            usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
          }
          if (aggregator.add(usageRecord, bucket)) {
            count.counted = true;
            if (record.sessionId.length > 0) count.sessionIds.add(record.sessionId);
          }
        }
      }

      const sources: Array<UsageSource & { readonly latestMalformedMs?: number }> = [];
      const summaryGap = attribute ? undefined : savedUsageGapMessage();
      for (const [
        index,
        {
          provider,
          dir,
          volumeId,
          physicalSourceId,
          files,
          status,
          message,
          refreshing,
          hostId: sourceHostId,
        },
      ] of scannedDirs.entries()) {
        const { scannedFiles, skippedFiles, malformedRecords, sessionIds, counted } =
          counts[index]!;
        const savedUsageMessage = attribute ? savedUsageGapMessage(dir) : summaryGap;
        const savedUsageGap = savedUsageMessage !== undefined && transcriptFormats.has(provider);
        const sourceMessage = savedUsageGap
          ? [message, savedUsageMessage].filter(Boolean).join(" ")
          : (message ?? (files === null ? "No transcript directory on this environment." : null));
        sources.push({
          fingerprint: {
            hostId: sourceHostId ?? hostId,
            provider,
            resolvedHomePath: dir,
            volumeId,
            ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
          },
          status:
            savedUsageGap && (status === undefined || status === "ok" || status === "missing")
              ? "partial"
              : files === null && scannedFiles === 0
                ? status === "failed"
                  ? "failed"
                  : "missing"
                : malformedRecords > 0 && !attribute
                  ? status === undefined || status === "ok"
                    ? "partial"
                    : status
                  : (status ?? "ok"),
          scannedFiles,
          skippedFiles,
          malformedRecords,
          // The ordinary summary uses calendar days. Grants sharing one directory may
          // have different start times even within the same day.
          ...(attribute && malformedRecords > 0
            ? { latestMalformedMs: counts[index]!.latestMalformedMs }
            : {}),
          distinctSessions: sessionIds.size,
          message:
            malformedRecords > 0
              ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                  .filter(Boolean)
                  .join(" ")
              : sourceMessage,
          ...(refreshing || (fromMemory && counted && transcriptFormats.has(provider))
            ? { refreshing: true }
            : {}),
        });
      }

      const aggregated = aggregator.finish();
      const readAt = yield* DateTime.now;
      const finishedAtMs = yield* Clock.currentTimeMillis;

      return {
        contractVersion: USAGE_CONTRACT_VERSION,
        readAt: DateTime.formatIso(readAt),
        timeZone: input.timeZone,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        buckets: aggregated.buckets,
        sources,
        pricing: scanPricing,
        scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
        ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
        accessRequests: yield* accessRequests(settings).pipe(Effect.provideContext(readerContext)),
      } satisfies UsageSummary;
    });

    if (flight === undefined) {
      const first = yield* finish();
      if (!attribute) return first;
      const missing = new Set(
        first.buckets.filter((bucket) => bucket.unpricedRecords > 0).map((bucket) => bucket.model),
      );
      if (missing.size === 0) return first;
      const refreshed = yield* refreshMissingRates(missing);
      if (refreshed === scanRates) return first;
      scanRates = refreshed;
      scanPricing = pricing();
      return yield* finish();
    }

    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;
    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      flight.snapshot ??= yield* finish();
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        resolvedAny = true;
      }
    }
    if (resolvedAny) {
      // A resolved tier derives from the same read, so the row keeps its read time and a
      // peer's later read of the file still wins the merge.
      for (const [filePath, entry] of fileCache) {
        // A packed row holds no unresolved tier, and reading it would decode it.
        if (packedRecordStats(entry) !== undefined) continue;
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        fileCache.set(filePath, { ...entry, records, tailRecords });
        generation += 1;
      }
    }
    yield* dropExpired();

    return yield* finish();
  });

  const flights = new Map<string, ScanFlight>();
  const completed = new Map<
    string,
    { readonly summary: UsageSummary; readonly followUpUntil: number }
  >();
  let draining = false;

  const deadlineAnswer = (flight: ScanFlight) => {
    const snapshot = flight.snapshot ?? completed.get(flight.key)?.summary;
    if (snapshot === undefined) {
      return Effect.fail(
        new UsageReadError({
          reason: "scanPending",
          detail: "The usage scan has no figures yet.",
        }),
      );
    }
    const detail = "The usage scan timed out. Some usage may still be refreshing.";
    return Effect.succeed({
      ...snapshot,
      partialReason: "scanTimedOut",
      sources: snapshot.sources.map(({ refreshing, ...source }): UsageSource =>
        source.status === "ok" || refreshing
          ? { ...source, status: "partial", message: detail }
          : source,
      ),
    } satisfies UsageSummary);
  };

  const runFlight = Effect.fn("UsageService.runFlight")(function* (flight: ScanFlight) {
    const clock = yield* Clock.Clock;
    const now = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
    let lastProgress = now();
    const stalled = Effect.gen(function* () {
      let remaining = SCAN_STALL_MS;
      while (remaining > 0) {
        yield* Effect.sleep(remaining);
        remaining = SCAN_STALL_MS - (now() - lastProgress);
      }
      return yield* deadlineAnswer(flight);
    });
    return yield* Effect.raceFirst(
      scanSummary(flight.input, flight.settings, flight, () => {
        lastProgress = now();
      }),
      stalled,
    );
  });

  const drainScans = Effect.gen(function* () {
    while (true) {
      const next = flights.values().next();
      if (next.done) {
        draining = false;
        return;
      }
      const flight = next.value;
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* restore(runFlight(flight)).pipe(Effect.exit);
          const exit =
            Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)
              ? Exit.fail(
                  new UsageReadError({
                    reason: "scanFailed",
                    detail: "The usage scan was interrupted.",
                  }),
                )
              : result;
          yield* schedulePersist;
          if (Exit.isSuccess(exit) && exit.value.partialReason === undefined) {
            const now = yield* monotonicMillis;
            completed.delete(flight.key);
            completed.set(flight.key, {
              summary: exit.value,
              followUpUntil: flight.needsFollowUp ? now + FOLLOW_UP_TTL_MS : 0,
            });
            if (completed.size > MAX_SCAN_KEYS) {
              const oldest = completed.keys().next();
              if (!oldest.done) completed.delete(oldest.value);
            }
          }
          flights.delete(flight.key);
          yield* Deferred.done(flight.saved, exit);
          yield* Deferred.done(flight.initial, exit);
          yield* Deferred.done(flight.refreshed, exit);
        }),
      );
    }
  }).pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        draining = false;
      }),
    ),
    Effect.withSpan("UsageService.drainScans"),
  );

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const query = encodeUsageRecordKey([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      modelFilter ?? null,
    ]);
    let admitted: ScanFlight | undefined;
    return yield* Effect.gen(function* () {
      const { settings, key: settingsKey } = yield* readSettings;
      const key = encodeUsageRecordKey([query, settingsKey]);
      const now = yield* monotonicMillis;
      const cached = completed.get(key);
      if (
        input.awaitRefresh &&
        !flights.has(key) &&
        cached !== undefined &&
        cached.followUpUntil > now
      ) {
        return cached.summary;
      }
      const flight = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const existing = flights.get(key);
          if (existing !== undefined) {
            if (!input.awaitRefresh) existing.hadInitialCaller = true;
            admitted = existing;
            return existing;
          }
          if (flights.size >= MAX_SCAN_KEYS) {
            return yield* new UsageReadError({
              reason: "scanFailed",
              detail: "The usage scan queue is full.",
            });
          }
          const created: ScanFlight = {
            key,
            input,
            settings,
            saved: Deferred.makeUnsafe(),
            initial: Deferred.makeUnsafe(),
            refreshed: Deferred.makeUnsafe(),
            hadInitialCaller: !input.awaitRefresh,
            needsFollowUp: false,
          };
          flights.set(key, created);
          admitted = created;
          if (!draining) {
            draining = true;
            yield* drainScans.pipe(Effect.interruptible, Effect.forkIn(scope));
          }
          return created;
        }),
      );
      return yield* Deferred.await(
        input.awaitRefresh ? flight.refreshed : input.provisional ? flight.saved : flight.initial,
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: SUMMARY_DEADLINE,
        orElse: () => {
          if (admitted === undefined)
            return Effect.fail(
              new UsageReadError({
                reason: "scanFailed",
                detail: "The usage scan timed out before it could start.",
              }),
            );
          admitted.needsFollowUp = true;
          return deadlineAnswer(admitted);
        },
      }),
    );
  });

  const priceTokens: UsageService["Service"]["priceTokens"] = Effect.fn("UsageService.priceTokens")(
    function* (items) {
      const { settings } = yield* readSettings;
      if (items.length === 0) return [];
      yield* loadSavedRates;
      yield* warmRates;
      const overrides = createOverrideRateTable(settings.usagePriceOverrides);
      const aliases = resolveModelAliases(settings.usageModelAliases);
      const records = items.map(({ model, totals }) => ({
        model: aliases.get(model) ?? model,
        totals,
        speed: "standard" as const,
        reportedCostUsd: null,
      }));
      const price = (table: RateTable) =>
        records.map((record) => {
          const priced = priceUsage(table, record, overrides);
          return priced.costSource === "unpriced" ? null : priced.costUsd;
        });
      const current = yield* meterRates;
      const first = price(current);
      const missing = new Set(
        records.filter((_, index) => first[index] === null).map((record) => record.model),
      );
      if (missing.size === 0) return first;
      const refreshed = yield* refreshMissingRates(missing);
      return refreshed === current ? first : price(refreshed);
    },
  );

  const readAccountSpend = Effect.fn("UsageService.readAccountSpend")(function* (
    accounts: ReadonlyArray<SpendAccount>,
    launches: ReadonlyArray<ClaudeLaunch>,
  ) {
    const result = new Map<ProviderInstanceId, AccountSpend>();
    const meterable = accounts
      .map(({ since, ...account }) => ({ ...account, sinceMs: Date.parse(since) }))
      .filter(({ sinceMs }) => Number.isFinite(sinceMs));
    for (const account of accounts)
      result.set(account.instanceId, { spendUsd: null, unpricedUsage: true });
    if (meterable.length === 0) return result;
    yield* ensureScanCacheLoaded;
    const { settings } = yield* readSettings;
    const now = yield* DateTime.now;
    const retainedSince = usageRetentionCutoff(settings, DateTime.toEpochMillis(now));
    const transcriptDirs = new Map<string, TranscriptSource>();
    const metered: Array<MeteredClaudeAccount> = [];
    const launchedDirs = new Map<ProviderInstanceId, ReadonlySet<string>>();
    const withoutLaunches = new Set<ProviderInstanceId>();
    const allowed = new Set<string>(
      (yield* usageInstances(ClaudeDriver, settings)).map(({ instanceId }) => instanceId),
    );
    // A deleted account has no answer left, and its launches spent the grant of the account asking.
    const mayRead = (instanceId: string) =>
      allowed.has(instanceId) ||
      (instanceId !== defaultInstanceIdForDriver(ClaudeDriver.driverKind) &&
        !Object.hasOwn(settings.providerInstances, instanceId));
    const resolveDirs = (instanceIds: ReadonlyArray<ProviderInstanceId>, claudeDirs: string[]) =>
      resolveTranscriptDirs(
        settings,
        retainedSince,
        false,
        () => {},
        new Set(instanceIds),
        claudeDirs,
      ).pipe(
        Effect.provideContext(readerContext),
        Effect.map(({ dirs }) => new Map(dirs.map((source) => [source.dir, source]))),
      );
    for (const account of meterable) {
      if (!mayRead(account.instanceId)) continue;
      const matching = launches.filter(
        (launch) =>
          launchSpendsGrantOf(launch, account) && (launch.endedAtMs ?? Infinity) >= account.sinceMs,
      );
      if (
        matching.length === 0 &&
        account.sinceMs >= DateTime.toEpochMillis(now) - CLAUDE_LAUNCH_RETENTION_MS
      ) {
        withoutLaunches.add(account.instanceId);
      }
      const launchDirs = (from: ReadonlyArray<ClaudeLaunch>) =>
        resolveDirs([], [...new Set(from.map(({ historyDir }) => historyDir).filter(Boolean))]);
      const ownDirs = yield* resolveDirs([account.instanceId], []);
      const ranIn = yield* launchDirs(matching.filter(({ instanceId }) => mayRead(instanceId)));
      // Part of the grant went into a folder nobody allowed reading, so the spend stays unknown.
      const withheld = yield* launchDirs(matching.filter(({ instanceId }) => !mayRead(instanceId)));
      if ([...withheld.keys()].some((dir) => !ownDirs.has(dir) && !ranIn.has(dir))) continue;
      for (const [dir, source] of [...ownDirs, ...ranIn]) transcriptDirs.set(dir, source);
      launchedDirs.set(account.instanceId, new Set(ranIn.keys()));
      metered.push({ ...account, historyDirs: new Set([...ownDirs.keys(), ...ranIn.keys()]) });
    }
    if (transcriptDirs.size === 0) return result;
    const separateMeteredIds = new Set(
      meterable
        .filter(({ instanceId, linkedPlanInstanceId }) => linkedPlanInstanceId !== instanceId)
        .map(({ instanceId }) => instanceId),
    );
    // Without an entry of its own, the default Claude account is a plan account. So is a consolidated
    // one: its folder holds both kinds of launches and the journal tells them apart. Every plan
    // account counts, whatever its usage access: this resolves folders and reads nothing in them,
    // and usage in a folder left out would be charged to a grant.
    const plans = (yield* usageInstances(ClaudeDriver, settings, "any")).filter(
      ({ instanceId, configured, config }) =>
        (configured || !Object.hasOwn(settings.providerInstances, instanceId)) &&
        !separateMeteredIds.has(instanceId) &&
        config?.billingKind !== "payPerUse",
    );
    const planHistory = yield* Effect.forEach(plans, (plan) =>
      claudeUsageReader.directories(plan),
    ).pipe(Effect.provideContext(readerContext));
    const planDirs = new Set(
      (yield* resolveDirs(
        [],
        planHistory.flat().map(({ dir }) => dir),
      )).keys(),
    );
    const earliestSinceMs = Math.min(...metered.map(({ sinceMs }) => sinceMs));
    yield* loadSavedRates;
    const startedAtMs = DateTime.toEpochMillis(now);
    const windowStartMs = earliestSinceMs - MTIME_SLACK_MS;
    const listings = new Map<string, Listing>();
    const scannedDirs = yield* Effect.forEach([...transcriptDirs.values()], (source) =>
      scanTranscriptDir(source, windowStartMs, listings, () => {}),
    );
    // Start a background refresh for stale prices. Only unpriced debits wait for it.
    yield* warmRates;
    const summary = yield* aggregateSummary(
      {
        timeZone: "UTC",
        sinceDay: UsageDay.make(
          DateTime.formatIso(DateTime.makeUnsafe(earliestSinceMs)).slice(0, 10),
        ),
        untilDay: UsageDay.make(DateTime.formatIso(now).slice(0, 10)),
      },
      settings,
      scannedDirs,
      {
        hourlyWindow: null,
        windowStartMs,
        retentionCutoffMs: retainedSince,
        startedAtMs,
        rates: yield* meterRates,
        pricing: pricing(),
      },
      undefined,
      (files) => {
        const payers = attributeClaudeSpend({ accounts: metered, launches, planDirs, files });
        return (record, dir) => {
          const charged = payers(record, dir);
          return charged.length === 0 ? null : charged.join(PAYER_SEPARATOR);
        };
      },
    );
    for (const [index, { instanceId, historyDirs, sinceMs }] of metered.entries()) {
      const buckets = summary.buckets.filter((bucket) =>
        bucket.sourcePath?.split(PAYER_SEPARATOR).includes(String(index)),
      );
      const sources = summary.sources.filter((source) =>
        historyDirs.has(source.fingerprint.resolvedHomePath),
      );
      // A history folder Claude has not created yet holds no spend. With no folder at all, or one
      // the account ran in gone, its spend cannot be known.
      const incomplete = sources.some(
        ({ status, fingerprint, latestMalformedMs }) =>
          (latestMalformedMs !== undefined && latestMalformedMs >= sinceMs) ||
          (status !== "ok" &&
            (status !== "missing" ||
              launchedDirs.get(instanceId)!.has(fingerprint.resolvedHomePath))),
      );
      const spendUsd =
        sources.length === 0 ? null : buckets.reduce((total, bucket) => total + bucket.costUsd, 0);
      const shared = buckets.some(
        (bucket) =>
          (bucket.costUsd > 0 || bucket.unpricedRecords > 0) &&
          bucket.sourcePath
            ?.split(PAYER_SEPARATOR)
            .some(
              (payer) =>
                metered[Number(payer)]!.linkedPlanInstanceId !==
                metered[index]!.linkedPlanInstanceId,
            ),
      );
      const unpricedModels = [
        ...new Set(
          buckets.filter((bucket) => bucket.unpricedRecords > 0).map((bucket) => bucket.model),
        ),
      ].sort();
      result.set(instanceId, {
        spendUsd,
        unpricedUsage: incomplete || unpricedModels.length > 0,
        ...(unpricedModels.length > 0 ? { unpricedModels } : {}),
        ...(shared ? { sharedSpend: true as const } : {}),
        ...(spendUsd !== null && spendUsd > 0 && withoutLaunches.has(instanceId)
          ? { noApiLaunches: true as const }
          : {}),
      });
    }
    yield* schedulePersist;
    return result;
  });

  return {
    readSummary,
    refreshRates,
    clientSettingsKey,
    awaitPersisted,
    priceTokens,
    readAccountSpend,
  } as const;
});

export const layer = Layer.effect(UsageService, make);
