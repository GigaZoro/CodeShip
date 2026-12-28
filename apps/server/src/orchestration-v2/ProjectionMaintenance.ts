import { failureRetention } from "../failures/ledger.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2AppThreadJson,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  EVENT_LOG_PRUNE_MARK,
  EVENT_LOG_PRUNED_THROUGH,
} from "../persistence/OrchestrationEventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";
import {
  hydrateTurnItemPayloadObject,
  stringifyJsonSafe,
  stripTurnItemPayloadColumns,
  type TurnItemPayloadColumnRow,
} from "./TurnItemPayloadColumns.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";

export class ProjectionMaintenanceError extends Schema.TaggedError<ProjectionMaintenanceError>()(
  "ProjectionMaintenanceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ToolOutputRetentionResult {
  readonly threadCount: number;
  readonly itemCount: number;
  readonly eventCount: number;
  readonly unreadableItemCount: number;
}

export interface ColdThreadHistoryResult {
  readonly threadCount: number;
  readonly deletedEventCount: number;
}

export interface StoredToolOutputImageStripResult {
  readonly itemCount: number;
  readonly eventCount: number;
  readonly unreadableItemCount: number;
}

export interface ProjectionMaintenanceV2Shape {
  /**
   * Deletes events the projections already cover once they are older than the retained history,
   * then purges any deleted thread that still holds conversation content.
   */
  readonly pruneEventStore: (betweenPages?: Effect.Effect<void>) => Effect.Effect<
    {
      readonly deletedEventCount: number;
      readonly deletedReceiptCount: number;
      readonly purgedRowCount: number;
      readonly reclaimableBytes: number;
    },
    ProjectionMaintenanceError
  >;
  /**
   * Store the wire shape of finished command and tool items in chats whose whole family (every
   * chat sharing the root) is archived, deleted or settled, unpinned, and idle since
   * `idleBefore`. The timeline stays the same.
   */
  readonly pruneColdThreadToolOutput: (input: {
    readonly idleBefore: DateTime.Utc;
    readonly betweenPages?: Effect.Effect<void>;
  }) => Effect.Effect<ToolOutputRetentionResult, ProjectionMaintenanceError>;
  /**
   * In chats whose whole family is cold (as above) and idle since `idleBefore`, delete each
   * entity's superseded events, so the log holds one event per entity whatever its revisions.
   * A rebuild yields the same projections, and a resume from before the pass gets a snapshot.
   */
  readonly compactColdThreadHistory: (input: {
    readonly idleBefore: DateTime.Utc;
    readonly betweenPages?: Effect.Effect<void>;
  }) => Effect.Effect<ColdThreadHistoryResult, ProjectionMaintenanceError>;
  /**
   * Rewrites stored tool items and events whose image bytes are no longer served
   * (including active chats), resuming from saved cursors across restarts unless `fullScan` is set.
   */
  readonly stripStoredToolOutputImageBytes: (input?: {
    readonly betweenPages?: Effect.Effect<void>;
    readonly fullScan?: boolean;
  }) => Effect.Effect<StoredToolOutputImageStripResult, ProjectionMaintenanceError>;
  /**
   * Removes a deleted thread's conversation, and that of deleted run-fork sources it alone kept.
   * Returns the number of rows removed.
   */
  readonly purgeDeletedThread: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionMaintenanceError>;
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("t3/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// A single damaged row can stop every batch. Count the blocked checks within this pass and
// report them once, outside the write transactions, without logging any stored text.
class DependencyHolds extends Context.Service<
  DependencyHolds,
  { prompt: number; fork: number; family: number }
>()("t3/orchestration-v2/ProjectionMaintenance/DependencyHolds") {}

const reportDependencyHolds =
  (operation: string) =>
  <A, E>(pass: Effect.Effect<A, E, DependencyHolds>) =>
    Effect.gen(function* () {
      const holds = { prompt: 0, fork: 0, family: 0 };
      const result = yield* Effect.provideService(pass, DependencyHolds, holds);
      if (holds.prompt + holds.fork + holds.family > 0) {
        yield* Effect.logWarning("Skipped cleanup due to unreadable history references", {
          operation,
          ...holds,
        });
      }
      return result;
    });

/** The one retention rule for old tool output, shared by the server's storage pass and `t3 doctor`. */
export const pruneToolOutputAfterDays = Effect.fn("ProjectionMaintenance.pruneToolOutputAfterDays")(
  function* (days: number | null, betweenPages?: Effect.Effect<void>) {
    if (days === null) return null;
    const maintenance = yield* ProjectionMaintenanceV2;
    const idleBefore = DateTime.subtract(yield* DateTime.now, { days });
    return yield* maintenance.pruneColdThreadToolOutput({
      idleBefore,
      ...(betweenPages === undefined ? {} : { betweenPages }),
    });
  },
);

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.days(1);
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
const REFERENCE_SCAN_WINDOW = 1000;
// Scans fetch only row ids and sizes; full payloads are loaded under a byte budget to bound memory.
const IMAGE_STRIP_SCAN_WINDOW = 500;
const IMAGE_STRIP_BATCH_SIZE = 20;
const IMAGE_STRIP_CURSOR_SAVE_WINDOWS = 20;
/** Cumulative payload byte cap per Phase-2 batch; overridden in tests. */
export const ToolOutputImageStripBatchMaxBytes = Context.Reference<number>(
  "t3/orchestration-v2/ProjectionMaintenance/ToolOutputImageStripBatchMaxBytes",
  { defaultValue: () => 4 * 1024 * 1024 },
);
// Durable cursors in orchestration_v2_projection_metadata so multi-GB backfills resume across restarts.
export const TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR = "tool-output-image-strip-v1-items";
const TOOL_OUTPUT_IMAGE_STRIP_EVENTS_CURSOR = "tool-output-image-strip-v1-events";

interface CandidateEstimate<K> {
  readonly key: K;
  readonly estimatedBytes: number | null;
}

type IndexedTurnItemPayloadRow = TurnItemPayloadColumnRow & { readonly row_id: number };

const TURN_ITEM_PAYLOAD_COLUMN_SELECT = `
  turn_item_id,
  thread_id,
  run_id,
  node_id,
  provider_thread_id,
  provider_turn_id,
  parent_item_id,
  ordinal,
  type,
  status,
  updated_at,
  payload_json
`;

function takeNextBoundedBatch<T extends { readonly payloadBytes: number }>(
  candidates: ReadonlyArray<T>,
  maxCount: number,
  maxBytes: number,
): { readonly batch: Array<T>; readonly remaining: Array<T> } {
  const batch: Array<T> = [];
  let currentBytes = 0;
  let index = 0;
  for (; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    if (
      batch.length > 0 &&
      (batch.length >= maxCount || currentBytes + candidate.payloadBytes > maxBytes)
    ) {
      break;
    }
    batch.push(candidate);
    currentBytes += candidate.payloadBytes;
  }
  return { batch, remaining: candidates.slice(index) };
}

// Indexed cursor over a scan window's candidates: advances in O(1) without copying unconsumed
// suffixes and keeps snapshot-deferred overflow rows ahead of the unconsumed tail.
class CandidateCursor<K> {
  private readonly items: ReadonlyArray<CandidateEstimate<K>>;
  private offset = 0;
  private readonly deferred: Array<CandidateEstimate<K>> = [];

  constructor(items: ReadonlyArray<CandidateEstimate<K>>) {
    this.items = items;
  }

  get hasMore(): boolean {
    return this.deferred.length > 0 || this.offset < this.items.length;
  }

  takeProspective(maxCount: number, maxBytes: number): Array<CandidateEstimate<K>> {
    const prospective: Array<CandidateEstimate<K>> = [];
    let currentBytes = 0;
    while (this.hasMore) {
      const next =
        this.deferred.length > 0
          ? this.deferred[this.deferred.length - 1]!
          : this.items[this.offset]!;
      const estimated = next.estimatedBytes ?? 0;
      if (
        prospective.length > 0 &&
        (prospective.length >= maxCount || currentBytes + estimated > maxBytes)
      ) {
        break;
      }
      if (this.deferred.length > 0) {
        this.deferred.pop();
      } else {
        this.offset += 1;
      }
      prospective.push(next);
      currentBytes += estimated;
    }
    return prospective;
  }

  pushDeferred(entries: ReadonlyArray<CandidateEstimate<K>>): void {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      this.deferred.push(entries[index]!);
    }
  }
}
// Nothing visible changes and a resume from before the pass gets a snapshot, so a day is enough.
const COLD_HISTORY_IDLE_DAYS = 1;

/** Bound the event log of chats past retention, for the server's storage pass and `t3 doctor`. */
export const compactIdleThreadHistory = Effect.fn("ProjectionMaintenance.compactIdleThreadHistory")(
  function* (betweenPages?: Effect.Effect<void>) {
    const maintenance = yield* ProjectionMaintenanceV2;
    const idleBefore = DateTime.subtract(yield* DateTime.now, { days: COLD_HISTORY_IDLE_DAYS });
    return yield* maintenance.compactColdThreadHistory({
      idleBefore,
      ...(betweenPages === undefined ? {} : { betweenPages }),
    });
  },
);

/**
 * "latest": the projection replaces the whole row by entity id, so only the newest event per
 * entity matters. "all": the event is kept. A new event type fails typecheck here until it is
 * classified, so the log of chats past retention stays bounded.
 */
const COLD_HISTORY_RULE: Record<OrchestrationV2DomainEvent["type"], "latest" | "all"> = {
  "node.updated": "latest",
  "message.updated": "latest",
  "plan.updated": "latest",
  "runtime-request.updated": "latest",
  // Subagent items keep every snapshot: later rows can reference an earlier prompt.
  "turn-item.updated": "latest",
  // The projection keeps the last token usage when a newer event has none.
  "provider-turn.updated": "latest",
  // Replaces both pin columns; every provider-thread.updated stays, so the row exists on replay.
  "provider-thread.pinned-instructions-set": "latest",
  // Subagent snapshots keep the prompt later rows point at.
  "subagent.updated": "all",
  "checkpoint-scope.created": "all",
  "checkpoint.captured": "all",
  "checkpoint.rollback-requested": "all",
  "context-handoff.updated": "all",
  "context-transfer.created": "all",
  "context-transfer.updated": "all",
  "provider-session.attached": "all",
  "provider-session.detached": "all",
  "provider-session.updated": "all",
  "provider-thread.updated": "all",
  "run-attempt.created": "all",
  "run-attempt.updated": "all",
  "run.background-work-cancelled": "all",
  "run.created": "all",
  "run.delegated-completion-updated": "all",
  "run.updated": "all",
  "run.output-submitted": "all",
  // The global event-store pass keeps the newest of each thread group and the thread.created anchor.
  "thread.created": "all",
  "thread.archived": "all",
  "thread.unarchived": "all",
  "thread.deleted": "all",
  "thread.settled": "all",
  "thread.unsettled": "all",
  "thread.snoozed": "all",
  "thread.unsnoozed": "all",
  "thread.pinned": "all",
  "thread.auto-settle-set": "all",
  "thread.later-set": "all",
  "thread.unpinned": "all",
  "thread.pin-reordered": "all",
  "thread.active-reordered": "all",
  "thread.tags-updated": "all",
  "thread.notification-level-updated": "all",
  "thread.color-updated": "all",
  "thread.message-stars-updated": "all",
  "thread.folder-updated": "all",
  "thread.artifacts-updated": "all",
  "thread.visited": "all",
  "thread.visit-recorded": "all",
  "thread.marked-unread": "all",
  "thread.metadata-updated": "all",
  "thread.pull-request-synced": "all",
  "thread.issue-synced": "all",
  "thread.pull-request-link-updated": "all",
  "thread.runtime-mode-updated": "all",
  "thread.interaction-mode-updated": "all",
  "thread.model-selection-updated": "all",
  "thread.provider-switched": "all",
  "thread.guest-share-updated": "all",
};

const LATEST_ONLY_EVENT_TYPES = Object.entries(COLD_HISTORY_RULE)
  .filter(([, rule]) => rule === "latest")
  .map(([type]) => type);

const encodeEntityKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.NullOr(Schema.String)])),
);

// Bounds how long one purge statement holds the writer: on a real database a 500-row batch of
// turn items took about 400 ms, index and count-trigger work included.
const PURGE_BATCH_SIZE = 50;
// Titles default to the first message, so a tombstone cannot keep the real one.
export const DELETED_THREAD_TITLE = "Deleted thread";

// Every thread_id table that holds conversation text. The thread row stays as the tombstone, and
// the metadata that storage cleanup and usage history still read (checkpoints, provider sessions,
// provider turns, run attempts, context transfers) stays with it.
export const DELETED_THREAD_CONTENT_TABLES = [
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_plans",
  "mcp_app_model_context",
  // Not text, but nothing reads a refused command's folder once its run is gone.
  "command_slot_refusals",
  // A legacy thread's transcript source; deleting it means the importer has nothing to restore.
  "projection_thread_messages",
] as const;

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
  readonly updated_at: string;
};

// Projection rows and turn-item.updated event payloads share this encoding.
const TurnItemPayload = Schema.fromJsonString(OrchestrationV2TurnItemJson);
const decodeTurnItemPayload = Schema.decodeUnknownEffect(TurnItemPayload);
const decodeTurnItemUnknown = Schema.decodeUnknownEffect(OrchestrationV2TurnItemJson);
const encodeTurnItemUnknown = Schema.encodeEffect(OrchestrationV2TurnItemJson);
const decodeThreadJsonOption = Schema.decodeUnknownOption(OrchestrationV2AppThreadJson);
const encodeThreadJsonObject = Schema.encodeSync(OrchestrationV2AppThreadJson);

function parseJsonObjectSafe(payloadJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function tryStringifyJsonSafe(value: unknown): string | null {
  try {
    return stringifyJsonSafe(value);
  } catch {
    return null;
  }
}

function tryStripTurnItemPayloadColumns(payload: Record<string, unknown>): string | null {
  try {
    return stripTurnItemPayloadColumns(payload);
  } catch {
    return null;
  }
}

// Depth-safe JSON serialization via explicit-stack stringifyJsonSafe; returns null when unencodable.
const encodeTurnItemPayloadSafe = Effect.fnUntraced(function* (item: OrchestrationV2TurnItem) {
  const encoded = yield* Effect.result(encodeTurnItemUnknown(item));
  if (Result.isFailure(encoded)) return null;
  return tryStringifyJsonSafe(encoded.success);
});

const encodeStrippedProjectionPayloadSafe = Effect.fnUntraced(function* (
  item: OrchestrationV2TurnItem,
) {
  const encoded = yield* Effect.result(encodeTurnItemUnknown(item));
  if (Result.isFailure(encoded)) return null;
  return tryStripTurnItemPayloadColumns(encoded.success as Record<string, unknown>);
});

// Untraced: runs once per candidate event. Undefined when unreadable/unencodable, json: null when unchanged.
const strippedEventPayload = Effect.fnUntraced(function* (payloadJson: string) {
  const decoded = yield* Effect.result(decodeTurnItemPayload(payloadJson));
  if (Result.isFailure(decoded)) return undefined;
  const stripped = stripUnservedToolOutputImageBytes(decoded.success);
  if (stripped === decoded.success) return { itemId: decoded.success.id, json: null };
  const json = yield* encodeTurnItemPayloadSafe(stripped);
  if (json === null) return undefined;
  return {
    itemId: decoded.success.id,
    json,
  };
});

// Untraced: runs once per candidate projection row. Undefined when unreadable/unencodable, null when unchanged.
const strippedProjectionRow = Effect.fnUntraced(function* (row: TurnItemPayloadColumnRow) {
  const hydrated = hydrateTurnItemPayloadObject(row);
  if (hydrated === null) return undefined;
  const decoded = yield* Effect.result(decodeTurnItemUnknown(hydrated));
  if (Result.isFailure(decoded)) return undefined;
  const stripped = stripUnservedToolOutputImageBytes(decoded.success);
  if (stripped === decoded.success) return null;
  const stored = yield* encodeStrippedProjectionPayloadSafe(stripped);
  if (stored === null) return undefined;
  return stored === row.payload_json ? null : stored;
});

type DecodedPromptRef =
  | { readonly kind: "ok"; readonly promptSequence: number | null }
  | { readonly kind: "unreadable" };

function extractPromptSequenceFromRawJson(payloadJson: string): DecodedPromptRef {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return { kind: "unreadable" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "unreadable" };
  }
  const value = (parsed as { readonly promptSequence?: unknown }).promptSequence;
  if (value === undefined || value === null) {
    return { kind: "ok", promptSequence: null };
  }
  if (typeof value === "number" && Number.isInteger(value)) {
    return { kind: "ok", promptSequence: value };
  }
  return { kind: "unreadable" };
}

function isThreadPayloadRedacted(payloadJson: string, deletedAt?: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  return (
    record.title === DELETED_THREAD_TITLE &&
    (deletedAt === undefined || record.deletedAt === deletedAt) &&
    !("guestShare" in record && record.guestShare !== undefined && record.guestShare !== null)
  );
}

function redactThreadPayloadJson(
  payloadJson: string,
  projection?: ThreadTombstoneColumns,
): string | null {
  const source = parseJsonObjectSafe(payloadJson);
  if (source === null) return null;
  const { guestShare: _guestShare, ...next } = source;
  next.title = DELETED_THREAD_TITLE;
  // A creation event can be the only readable copy. Its timestamps predate the deletion.
  // Keep the original event historical, but use the current row for any deletion tombstone.
  if (projection !== undefined) {
    next.deletedAt = projection.deleted_at;
    next.archivedAt = projection.archived_at;
    next.updatedAt = projection.updated_at;
  }
  return tryStringifyJsonSafe(next);
}

interface ThreadTombstoneColumns {
  readonly thread_id: string;
  readonly project_id: string;
  readonly default_provider: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly active_provider_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
}

function buildMinimalDeletedThreadTombstone(row: ThreadTombstoneColumns): string | null {
  if (row.deleted_at === null) return null;
  const decoded = decodeThreadJsonOption({
    createdBy: "user",
    creationSource: "web",
    id: row.thread_id,
    projectId: row.project_id,
    title: DELETED_THREAD_TITLE,
    providerInstanceId: row.default_provider,
    modelSelection: {
      instanceId: row.default_provider,
      model: "deleted",
    },
    runtimeMode: row.runtime_mode,
    interactionMode: row.interaction_mode,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: row.active_provider_thread_id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: row.thread_id,
    },
    forkedFrom: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
  });
  if (Option.isNone(decoded)) return null;
  try {
    return stringifyJsonSafe(encodeThreadJsonObject(decoded.value));
  } catch {
    return null;
  }
}

function isFailedOutboxPayloadRedacted(payloadJson: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (typeof record.title === "string" && record.title !== DELETED_THREAD_TITLE) return false;
  if ("feedback" in record && record.feedback !== undefined) return false;
  if ("answers" in record && record.answers !== undefined) return false;
  return true;
}

function redactFailedOutboxPayloadJson(payloadJson: string): string | null {
  const source = parseJsonObjectSafe(payloadJson);
  // Only the failed marker protects the worktree. Never keep undecodable request text.
  if (source === null) return "{}";
  const { feedback: _feedback, answers: _answers, ...next } = source;
  if (typeof next.title === "string") next.title = DELETED_THREAD_TITLE;
  return tryStringifyJsonSafe(next);
}

// Conservative RFC 8259 candidate filter: accepts whitespace before `:`, JSON `\u` escapes,
// oversized MCP App results (>256 KiB), and deep/malformed rows; JS stripping decides authority.
const hasRawImageBodyCandidateSql = (alias?: string) => {
  const column = alias === undefined ? "payload_json" : `${alias}.payload_json`;
  return `((${column} LIKE '%image%' AND (${column} LIKE '%"data"%' OR ${column} LIKE '%"blob"%' OR ${column} LIKE '%"base64"%')) OR (${column} LIKE '%"t3McpApp"%' AND octet_length(${column}) > 262144) OR ${column} LIKE '%\\u%' OR NOT json_valid(${column}))`;
};

const hasDynamicToolEventCandidateSql = (alias?: string) => {
  const column = alias === undefined ? "payload_json" : `${alias}.payload_json`;
  return `((${column} LIKE '%"dynamic_tool"%' OR ${column} LIKE '%\\u%' OR NOT json_valid(${column})) AND ${hasRawImageBodyCandidateSql(alias)})`;
};

// Shared short-snapshot bounded reader: re-measures only the next prospective slice via
// `octet_length(payload_json)` inside a read-only snapshot and fetches rows under `maxBatchBytes`.
const fetchNextBoundedBatch = <K, Row>(
  sql: SqlClient.SqlClient,
  cursor: CandidateCursor<K>,
  maxBatchBytes: number,
  querySizes: (
    keys: ReadonlyArray<K>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly key: K; readonly payloadBytes: number }>,
    SqlError.SqlError
  >,
  queryRows: (keys: ReadonlyArray<K>) => Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError>,
): Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError> => {
  if (!cursor.hasMore) return Effect.succeed([]);
  const prospective = cursor.takeProspective(IMAGE_STRIP_BATCH_SIZE, maxBatchBytes);
  const prospectiveKeys = prospective.map((entry) => entry.key);
  return sql
    .withTransaction(
      Effect.gen(function* () {
        const sizes = yield* querySizes(prospectiveKeys);
        if (sizes.length === 0) {
          return {
            rows: [] as ReadonlyArray<Row>,
            deferred: [] as ReadonlyArray<CandidateEstimate<K>>,
          };
        }
        const { batch, remaining: deferred } = takeNextBoundedBatch(
          sizes,
          IMAGE_STRIP_BATCH_SIZE,
          maxBatchBytes,
        );
        const rows = yield* queryRows(batch.map((entry) => entry.key));
        return {
          rows,
          deferred: deferred.map((entry) => ({
            key: entry.key,
            estimatedBytes: entry.payloadBytes,
          })),
        };
      }),
    )
    .pipe(
      NodeSqliteClient.readOnly,
      NodeSqliteClient.inBackground,
      Effect.map(({ rows, deferred }) => {
        if (deferred.length > 0) cursor.pushDeferred(deferred);
        return rows;
      }),
    );
};

// In-transaction variant for callers already holding a transaction (no nested readOnly wrapper).
const fetchNextBoundedBatchInTransaction = <K, Row>(
  cursor: CandidateCursor<K>,
  maxBatchBytes: number,
  querySizes: (
    keys: ReadonlyArray<K>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly key: K; readonly payloadBytes: number }>,
    SqlError.SqlError
  >,
  queryRows: (keys: ReadonlyArray<K>) => Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError>,
): Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError> => {
  if (!cursor.hasMore) return Effect.succeed([]);
  const prospective = cursor.takeProspective(IMAGE_STRIP_BATCH_SIZE, maxBatchBytes);
  const prospectiveKeys = prospective.map((entry) => entry.key);
  return Effect.gen(function* () {
    const sizes = yield* querySizes(prospectiveKeys);
    if (sizes.length === 0) return [] as ReadonlyArray<Row>;
    const { batch, remaining: deferred } = takeNextBoundedBatch(
      sizes,
      IMAGE_STRIP_BATCH_SIZE,
      maxBatchBytes,
    );
    const rows = yield* queryRows(batch.map((entry) => entry.key));
    if (deferred.length > 0) {
      cursor.pushDeferred(
        deferred.map((entry) => ({ key: entry.key, estimatedBytes: entry.payloadBytes })),
      );
    }
    return rows;
  });
};

const fetchNextBoundedProjectionBatchByRowIds = (
  sql: SqlClient.SqlClient,
  cursor: CandidateCursor<number>,
  maxBatchBytes: number,
) =>
  fetchNextBoundedBatch<number, IndexedTurnItemPayloadRow>(
    sql,
    cursor,
    maxBatchBytes,
    (keys) =>
      sql<{ readonly row_id: number; readonly payload_bytes: number }>`
        SELECT rowid AS row_id, octet_length(payload_json) AS payload_bytes
        FROM orchestration_v2_projection_turn_items
        WHERE rowid IN ${sql.in(keys)}
          AND type = 'dynamic_tool'
        ORDER BY rowid ASC
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({ key: row.row_id, payloadBytes: row.payload_bytes })),
        ),
      ),
    (keys) => sql<IndexedTurnItemPayloadRow>`
      SELECT
        rowid AS row_id,
        ${sql.literal(TURN_ITEM_PAYLOAD_COLUMN_SELECT)}
      FROM orchestration_v2_projection_turn_items
      WHERE rowid IN ${sql.in(keys)}
      ORDER BY rowid ASC
    `,
  );

const fetchNextBoundedProjectionBatchByIds = (
  sql: SqlClient.SqlClient,
  cursor: CandidateCursor<string>,
  maxBatchBytes: number,
) =>
  fetchNextBoundedBatch<string, IndexedTurnItemPayloadRow>(
    sql,
    cursor,
    maxBatchBytes,
    (keys) =>
      sql<{ readonly turn_item_id: string; readonly payload_bytes: number }>`
        SELECT turn_item_id, octet_length(payload_json) AS payload_bytes
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id IN ${sql.in(keys)}
          AND type = 'dynamic_tool'
        ORDER BY rowid ASC
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({ key: row.turn_item_id, payloadBytes: row.payload_bytes })),
        ),
      ),
    (keys) => sql<IndexedTurnItemPayloadRow>`
      SELECT
        rowid AS row_id,
        ${sql.literal(TURN_ITEM_PAYLOAD_COLUMN_SELECT)}
      FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id IN ${sql.in(keys)}
      ORDER BY rowid ASC
    `,
  );

const fetchNextBoundedEventBatchBySequences = (
  sql: SqlClient.SqlClient,
  cursor: CandidateCursor<number>,
  maxBatchBytes: number,
) =>
  fetchNextBoundedBatch<number, { readonly sequence: number; readonly payload_json: string }>(
    sql,
    cursor,
    maxBatchBytes,
    (keys) =>
      sql<{ readonly sequence: number; readonly payload_bytes: number }>`
        SELECT sequence, octet_length(payload_json) AS payload_bytes
        FROM orchestration_events
        WHERE sequence IN ${sql.in(keys)}
          AND application_event_version = 2
          AND event_type = 'turn-item.updated'
        ORDER BY sequence ASC
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({ key: row.sequence, payloadBytes: row.payload_bytes })),
        ),
      ),
    (keys) => sql<{ readonly sequence: number; readonly payload_json: string }>`
      SELECT sequence, payload_json
      FROM orchestration_events
      WHERE sequence IN ${sql.in(keys)}
        AND application_event_version = 2
        AND event_type = 'turn-item.updated'
      ORDER BY sequence ASC
    `,
  );

const fetchNextBoundedAnyEventBatchBySequences = (
  sql: SqlClient.SqlClient,
  cursor: CandidateCursor<number>,
  maxBatchBytes: number,
  inTransaction: boolean,
) => {
  const querySizes = (keys: ReadonlyArray<number>) =>
    sql<{ readonly sequence: number; readonly payload_bytes: number }>`
      SELECT sequence, octet_length(payload_json) AS payload_bytes
      FROM orchestration_events
      WHERE sequence IN ${sql.in(keys)}
      ORDER BY sequence ASC
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({ key: row.sequence, payloadBytes: row.payload_bytes })),
      ),
    );
  const queryRows = (keys: ReadonlyArray<number>) =>
    sql<{ readonly sequence: number; readonly payload_json: string }>`
      SELECT sequence, payload_json
      FROM orchestration_events
      WHERE sequence IN ${sql.in(keys)}
      ORDER BY sequence ASC
    `;
  return inTransaction
    ? fetchNextBoundedBatchInTransaction(cursor, maxBatchBytes, querySizes, queryRows)
    : fetchNextBoundedBatch(sql, cursor, maxBatchBytes, querySizes, queryRows);
};

/**
 * Read-only measurement of recoverable unserved tool-output image bytes across both
 * `orchestration_v2_projection_turn_items` and `orchestration_events`, independent of saved
 * backfill cursors, used by `t3 doctor` to detect databases bloated by live-page Read images.
 */
export const measureUnstrippedToolOutputImageBytes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const maxBatchBytes = yield* ToolOutputImageStripBatchMaxBytes;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table'
      AND name IN (
        'orchestration_v2_projection_turn_items',
        'orchestration_events'
      )
  `;
  if (tables.length < 2) return 0;

  const [bounds] = yield* sql<{
    readonly max_item_row_id: number;
    readonly max_event_sequence: number;
  }>`
    SELECT
      COALESCE((SELECT MAX(rowid) FROM orchestration_v2_projection_turn_items), 0) AS max_item_row_id,
      COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS max_event_sequence
  `;
  const maxItemRowId = bounds?.max_item_row_id ?? 0;
  const maxEventSequence = bounds?.max_event_sequence ?? 0;

  let recoverableBytes = 0;

  let itemCursor = 0;
  while (itemCursor < maxItemRowId) {
    const rows = yield* sql<{
      readonly row_id: number;
      readonly candidate: number;
      readonly payload_bytes: number;
    }>`
      SELECT
        rowid AS row_id,
        CASE
          WHEN type = 'dynamic_tool' AND ${sql.literal(hasRawImageBodyCandidateSql())} THEN 1
          ELSE 0
        END AS candidate,
        CASE
          WHEN type = 'dynamic_tool' AND ${sql.literal(hasRawImageBodyCandidateSql())}
          THEN octet_length(payload_json)
          ELSE 0
        END AS payload_bytes
      FROM orchestration_v2_projection_turn_items
      WHERE rowid > ${itemCursor}
        AND rowid <= ${maxItemRowId}
      ORDER BY rowid ASC
      LIMIT ${IMAGE_STRIP_SCAN_WINDOW}
    `;
    const last = rows.at(-1);
    if (last === undefined) break;
    const cursor = new CandidateCursor<number>(
      rows
        .filter((row) => row.candidate === 1)
        .map((row) => ({ key: row.row_id, estimatedBytes: row.payload_bytes })),
    );
    while (cursor.hasMore) {
      const batch = yield* fetchNextBoundedProjectionBatchByRowIds(sql, cursor, maxBatchBytes);
      if (batch.length === 0) continue;
      for (const row of batch) {
        const stripped = yield* strippedProjectionRow(row);
        if (stripped !== undefined && stripped !== null) {
          recoverableBytes += Math.max(
            0,
            Buffer.byteLength(row.payload_json) - Buffer.byteLength(stripped),
          );
        }
      }
    }
    itemCursor = last.row_id;
    if (rows.length < IMAGE_STRIP_SCAN_WINDOW) break;
  }

  let eventCursor = 0;
  while (eventCursor < maxEventSequence) {
    const rows = yield* sql<{
      readonly sequence: number;
      readonly candidate: number;
      readonly payload_bytes: number;
    }>`
      SELECT
        sequence,
        CASE
          WHEN application_event_version = 2
            AND event_type = 'turn-item.updated'
            AND ${sql.literal(hasDynamicToolEventCandidateSql())}
          THEN 1
          ELSE 0
        END AS candidate,
        CASE
          WHEN application_event_version = 2
            AND event_type = 'turn-item.updated'
            AND ${sql.literal(hasDynamicToolEventCandidateSql())}
          THEN octet_length(payload_json)
          ELSE 0
        END AS payload_bytes
      FROM orchestration_events
      WHERE sequence > ${eventCursor}
        AND sequence <= ${maxEventSequence}
      ORDER BY sequence ASC
      LIMIT ${IMAGE_STRIP_SCAN_WINDOW}
    `;
    const last = rows.at(-1);
    if (last === undefined) break;
    const cursor = new CandidateCursor<number>(
      rows
        .filter((row) => row.candidate === 1)
        .map((row) => ({ key: row.sequence, estimatedBytes: row.payload_bytes })),
    );
    while (cursor.hasMore) {
      const batch = yield* fetchNextBoundedEventBatchBySequences(sql, cursor, maxBatchBytes);
      if (batch.length === 0) continue;
      for (const event of batch) {
        const stripped = yield* strippedEventPayload(event.payload_json);
        if (stripped !== undefined && stripped.json !== null) {
          recoverableBytes += Math.max(
            0,
            Buffer.byteLength(event.payload_json) - Buffer.byteLength(stripped.json),
          );
        }
      }
    }
    eventCursor = last.sequence;
    if (rows.length < IMAGE_STRIP_SCAN_WINDOW) break;
  }

  return recoverableBytes;
});

const SETTLED_ITEM_STATUSES = ["completed", "failed", "cancelled", "interrupted"];
// The MCP App frame renders from the full input and output.
const keepsFullOutput = (item: OrchestrationV2TurnItem) =>
  (item.type !== "command_execution" && item.type !== "dynamic_tool") ||
  (item.type === "dynamic_tool" && mcpAppFromToolItem(item) !== undefined);

export const layer: Layer.Layer<ProjectionMaintenanceV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const writeMetadata = (name: string, sequence: number, at: DateTime.Utc) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    // Durably rewind the projection image-strip cursor below `minRowId` so outstanding projection
    // repairs survive conflicts, interruptions, and event pruning independently of retained events.
    const rewindImageStripItemCursor = (minRowId: number, at: DateTime.Utc) =>
      minRowId <= 0
        ? Effect.void
        : sql`
            UPDATE orchestration_v2_projection_metadata
            SET last_sequence = MIN(last_sequence, ${minRowId - 1}),
                updated_at = ${DateTime.formatIso(at)}
            WHERE projection_name = ${TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
              AND last_sequence >= ${minRowId}
          `.pipe(Effect.asVoid);

    // Pass-scoped rewind coordinator: caches saved cursor, verified-clean projection rowids,
    // and exhausted thread-level fallback scans so multi-page event pruning stays O(N).
    const makeRewindCoordinator = (maxBatchBytes: number) => {
      let loadedCursor = false;
      let savedCursor: number | null = null;
      const checkedCleanRowIds = new Set<number>();
      const scannedFallbackThreads = new Set<string>();

      const loadSavedCursor = Effect.fnUntraced(function* () {
        if (!loadedCursor) {
          const [cursorRow] = yield* sql<{ readonly last_sequence: number }>`
            SELECT last_sequence
            FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
          `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
          savedCursor = cursorRow?.last_sequence ?? null;
          loadedCursor = true;
        }
        return savedCursor !== null && savedCursor > 0 ? savedCursor : null;
      });

      // Confirm actual strippable image content via JS before durably rewinding the cursor so
      // clean rows with unrelated matching keys never trigger false rewinds; cache clean rowids.
      const findFirstStrippableRowId = Effect.fnUntraced(function* (
        candidates: ReadonlyArray<CandidateEstimate<number>>,
      ) {
        const filtered = candidates.filter((entry) => !checkedCleanRowIds.has(entry.key));
        if (filtered.length === 0) return null;
        const cursor = new CandidateCursor<number>(filtered);
        while (cursor.hasMore) {
          const batch = yield* fetchNextBoundedProjectionBatchByRowIds(sql, cursor, maxBatchBytes);
          if (batch.length === 0) continue;
          for (const row of batch) {
            const stripped = yield* strippedProjectionRow(row);
            if (stripped !== undefined && stripped !== null) {
              return row.row_id;
            }
            if (stripped === null) {
              checkedCleanRowIds.add(row.row_id);
            }
          }
        }
        return null;
      });

      const findMinRowIdForEvents = Effect.fnUntraced(function* (sequences: ReadonlyArray<number>) {
        if (sequences.length === 0) return null;
        const initialCursor = yield* loadSavedCursor();
        if (initialCursor === null) return null;

        let bestRowId: number | null = null;
        let limitRowId = initialCursor;

        // 1. SQLite-valid events with text $.id join directly on the turn_item_id primary key.
        const validCandidates = yield* sql<{
          readonly row_id: number;
          readonly payload_bytes: number;
        }>`
          SELECT DISTINCT p.rowid AS row_id, octet_length(p.payload_json) AS payload_bytes
          FROM orchestration_events AS e
          JOIN orchestration_v2_projection_turn_items AS p
            ON p.turn_item_id = CASE
              WHEN json_valid(e.payload_json) AND json_type(e.payload_json, '$.id') = 'text'
              THEN json_extract(e.payload_json, '$.id')
            END
          WHERE e.sequence IN ${sql.in(sequences)}
            AND e.application_event_version = 2
            AND e.event_type = 'turn-item.updated'
            AND json_valid(e.payload_json)
            AND json_type(e.payload_json, '$.id') = 'text'
            AND p.rowid <= ${limitRowId}
            AND p.type = 'dynamic_tool'
            AND ${sql.literal(hasRawImageBodyCandidateSql("p"))}
          ORDER BY p.rowid ASC
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);

        if (validCandidates.length > 0) {
          const hit = yield* findFirstStrippableRowId(
            validCandidates.map((entry) => ({
              key: entry.row_id,
              estimatedBytes: entry.payload_bytes,
            })),
          );
          if (hit !== null) {
            bestRowId = hit;
            limitRowId = hit - 1;
          }
        }

        // 2. Decode SQLite-unreadable events once in bounded batches to recover text $.id;
        // only genuinely unparseable events without a text id fall back to a paged thread scan.
        if (limitRowId > 0) {
          const unparsedEvents = yield* sql<{
            readonly sequence: number;
            readonly stream_id: string;
            readonly payload_bytes: number;
          }>`
            SELECT sequence, stream_id, octet_length(payload_json) AS payload_bytes
            FROM orchestration_events
            WHERE sequence IN ${sql.in(sequences)}
              AND application_event_version = 2
              AND event_type = 'turn-item.updated'
              AND NOT json_valid(payload_json)
            ORDER BY sequence ASC
          `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);

          if (unparsedEvents.length > 0) {
            const streamBySeq = new Map(
              unparsedEvents.map((row) => [row.sequence, row.stream_id] as const),
            );
            const decodedItemIds = new Set<string>();
            const fallbackThreads = new Set<string>();
            const eventCursor = new CandidateCursor<number>(
              unparsedEvents.map((row) => ({
                key: row.sequence,
                estimatedBytes: row.payload_bytes,
              })),
            );
            while (eventCursor.hasMore) {
              const eventBatch = yield* fetchNextBoundedEventBatchBySequences(
                sql,
                eventCursor,
                maxBatchBytes,
              );
              for (const event of eventBatch) {
                const parsed = parseJsonObjectSafe(event.payload_json);
                const id = parsed !== null && typeof parsed.id === "string" ? parsed.id : null;
                if (id !== null) {
                  decodedItemIds.add(id);
                } else {
                  const threadId = streamBySeq.get(event.sequence);
                  if (threadId !== undefined && !scannedFallbackThreads.has(threadId)) {
                    fallbackThreads.add(threadId);
                  }
                }
              }
            }

            if (decodedItemIds.size > 0 && limitRowId > 0) {
              const decodedCandidates = yield* sql<{
                readonly row_id: number;
                readonly payload_bytes: number;
              }>`
                SELECT rowid AS row_id, octet_length(payload_json) AS payload_bytes
                FROM orchestration_v2_projection_turn_items
                WHERE turn_item_id IN ${sql.in(Array.from(decodedItemIds))}
                  AND rowid <= ${limitRowId}
                  AND type = 'dynamic_tool'
                  AND ${sql.literal(hasRawImageBodyCandidateSql())}
                ORDER BY rowid ASC
              `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
              if (decodedCandidates.length > 0) {
                const hit = yield* findFirstStrippableRowId(
                  decodedCandidates.map((entry) => ({
                    key: entry.row_id,
                    estimatedBytes: entry.payload_bytes,
                  })),
                );
                if (hit !== null) {
                  bestRowId = bestRowId === null ? hit : Math.min(bestRowId, hit);
                  limitRowId = bestRowId - 1;
                }
              }
            }

            for (const threadId of fallbackThreads) {
              if (limitRowId <= 0) break;
              if (scannedFallbackThreads.has(threadId)) continue;
              const threadLimit = limitRowId;
              let rowCursor = 0;
              let foundHit = false;
              while (rowCursor < threadLimit) {
                const page = yield* sql<{
                  readonly row_id: number;
                  readonly candidate: number;
                  readonly payload_bytes: number;
                }>`
                  SELECT
                    rowid AS row_id,
                    CASE
                      WHEN type = 'dynamic_tool' AND ${sql.literal(hasRawImageBodyCandidateSql())}
                      THEN 1
                      ELSE 0
                    END AS candidate,
                    CASE
                      WHEN type = 'dynamic_tool' AND ${sql.literal(hasRawImageBodyCandidateSql())}
                      THEN octet_length(payload_json)
                      ELSE 0
                    END AS payload_bytes
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId}
                    AND rowid > ${rowCursor}
                    AND rowid <= ${threadLimit}
                  ORDER BY rowid ASC
                  LIMIT ${IMAGE_STRIP_SCAN_WINDOW}
                `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
                const last = page.at(-1);
                if (last === undefined) break;
                const candidates = page
                  .filter((row) => row.candidate === 1)
                  .map((row) => ({ key: row.row_id, estimatedBytes: row.payload_bytes }));
                if (candidates.length > 0) {
                  const hit = yield* findFirstStrippableRowId(candidates);
                  if (hit !== null) {
                    bestRowId = bestRowId === null ? hit : Math.min(bestRowId, hit);
                    limitRowId = bestRowId - 1;
                    foundHit = true;
                    break;
                  }
                }
                rowCursor = last.row_id;
                if (page.length < IMAGE_STRIP_SCAN_WINDOW) break;
              }
              if (!foundHit && threadLimit === initialCursor) {
                scannedFallbackThreads.add(threadId);
              }
            }
          }
        }

        return bestRowId;
      });

      const noteRewind = (minRowId: number) => {
        if (savedCursor !== null && minRowId > 0) {
          savedCursor = Math.min(savedCursor, minRowId - 1);
        }
      };

      return { findMinRowIdForEvents, noteRewind };
    };

    const collectUnparsedPromptReferences = Effect.fnUntraced(function* (
      candidates: ReadonlyArray<CandidateEstimate<number>>,
      maxBatchBytes: number,
      referenced: Set<number>,
      inTransaction: boolean,
    ) {
      if (candidates.length === 0) return false;
      const cursor = new CandidateCursor<number>(candidates);
      while (cursor.hasMore) {
        const batch = yield* fetchNextBoundedAnyEventBatchBySequences(
          sql,
          cursor,
          maxBatchBytes,
          inTransaction,
        );
        for (const event of batch) {
          const decoded = extractPromptSequenceFromRawJson(event.payload_json);
          if (decoded.kind === "unreadable") return true;
          if (decoded.promptSequence !== null) referenced.add(decoded.promptSequence);
        }
      }
      return false;
    });

    // Collects anchors whose prompt later rows borrow through promptSequence.
    // Decodes deep valid JSON in bounded batches and fails closed when any holder is unreadable.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      maxBatchBytes: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{
          readonly sequence: number;
          readonly prompt_sequence: number | null;
          readonly unparsed_json: number;
          readonly payload_bytes: number;
        }>`
          SELECT
            sequence,
            CASE
              WHEN json_valid(payload_json)
                AND json_type(payload_json, '$.promptSequence') = 'integer'
              THEN json_extract(payload_json, '$.promptSequence')
            END AS prompt_sequence,
            CASE WHEN NOT json_valid(payload_json) THEN 1 ELSE 0 END AS unparsed_json,
            CASE WHEN NOT json_valid(payload_json) THEN octet_length(payload_json) ELSE 0 END AS payload_bytes
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND (
              NOT json_valid(payload_json)
              OR (
                json_valid(payload_json)
                AND json_type(payload_json, '$.promptSequence') IS NOT NULL
                AND json_type(payload_json, '$.promptSequence') <> 'null'
              )
            )
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const unparsed: Array<CandidateEstimate<number>> = [];
        for (const row of rows) {
          if (row.unparsed_json === 1) {
            unparsed.push({ key: row.sequence, estimatedBytes: row.payload_bytes });
          } else if (row.prompt_sequence !== null) {
            referenced.add(row.prompt_sequence);
          } else {
            // Non-null, non-integer promptSequence in valid JSON: fail closed.
            return { referenced, unreadable: true };
          }
        }
        if (unparsed.length > 0) {
          const unreadable = yield* collectUnparsedPromptReferences(
            unparsed,
            maxBatchBytes,
            referenced,
            false,
          );
          if (unreadable) return { referenced, unreadable: true };
        }
        cursor = windowEnd;
        yield* betweenPages;
      }
      return { referenced, unreadable: false };
    });

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      now: DateTime.Utc,
      betweenPages: Effect.Effect<void>,
    ) {
      const maxBatchBytes = yield* ToolOutputImageStripBatchMaxBytes;
      const tailRefs = yield* readPromptReferences(
        throughSequence,
        head,
        maxBatchBytes,
        betweenPages,
      );
      const holds = yield* DependencyHolds;
      if (tailRefs.unreadable) {
        holds.prompt++;
        return 0;
      }
      const referenced = tailRefs.referenced;
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      const keptHeadReferences = yield* sql<{
        readonly sequence: number;
        readonly prompt_sequence: number | null;
        readonly unparsed_json: number;
        readonly payload_bytes: number;
      }>`
        SELECT
          event.sequence,
          CASE
            WHEN json_valid(event.payload_json)
              AND json_type(event.payload_json, '$.promptSequence') = 'integer'
            THEN json_extract(event.payload_json, '$.promptSequence')
          END AS prompt_sequence,
          CASE WHEN NOT json_valid(event.payload_json) THEN 1 ELSE 0 END AS unparsed_json,
          CASE WHEN NOT json_valid(event.payload_json) THEN octet_length(event.payload_json) ELSE 0 END AS payload_bytes
        FROM (
          SELECT MAX(sequence) AS sequence FROM orchestration_events
          GROUP BY aggregate_kind, stream_id
        ) AS heads
        JOIN orchestration_events AS event ON event.sequence = heads.sequence
        WHERE heads.sequence <= ${throughSequence}
          AND event.event_type IN ('subagent.updated', 'turn-item.updated')
          AND (
            NOT json_valid(event.payload_json)
            OR (
              json_valid(event.payload_json)
              AND json_type(event.payload_json, '$.promptSequence') IS NOT NULL
              AND json_type(event.payload_json, '$.promptSequence') <> 'null'
            )
          )
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      const unparsedHeads: Array<CandidateEstimate<number>> = [];
      for (const row of keptHeadReferences) {
        if (row.unparsed_json === 1) {
          unparsedHeads.push({ key: row.sequence, estimatedBytes: row.payload_bytes });
        } else if (row.prompt_sequence !== null) {
          referenced.add(row.prompt_sequence);
        } else {
          holds.prompt++;
          return 0;
        }
      }
      if (unparsedHeads.length > 0) {
        const unreadable = yield* collectUnparsedPromptReferences(
          unparsedHeads,
          maxBatchBytes,
          referenced,
          false,
        );
        if (unreadable) {
          holds.prompt++;
          return 0;
        }
      }
      yield* betweenPages;
      const rewindCoordinator = makeRewindCoordinator(maxBatchBytes);
      let referencesThrough = head;
      let deleted = 0;
      let cursor = 0;
      while (cursor < throughSequence) {
        const rows = yield* sql<{ readonly sequence: number; readonly prunable: number }>`
          SELECT
            event.sequence,
            CASE
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND CASE
                  WHEN json_valid(event.payload_json)
                  THEN json_extract(event.payload_json, '$.status') = 'running'
                  ELSE 1
                END THEN 0
              -- The newest row keeps each stream's high water, stream_version, and snapshot sequence.
              WHEN event.sequence = (
                SELECT MAX(newer.sequence) FROM orchestration_events AS newer
                WHERE newer.aggregate_kind = event.aggregate_kind
                  AND newer.stream_id = event.stream_id
              ) THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.application_event_version = 2
            AND event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
            -- The legacy importer treats a thread without thread.created as not yet imported.
            AND event.event_type <> 'thread.created'
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const candidates = rows.filter((row) => row.prunable === 1).map((row) => row.sequence);
        // Never hold a transaction or the reader lock across a yield or a rest.
        const rewindRowId =
          candidates.length > 0 ? yield* rewindCoordinator.findMinRowIdForEvents(candidates) : null;
        yield* Effect.yieldNow;
        let blockedByUnreadableAppend = false;
        if (candidates.length > 0) {
          const outcome = yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              const appended = yield* sql<{
                readonly sequence: number;
                readonly prompt_sequence: number | null;
                readonly unparsed_json: number;
                readonly invalid_prompt_type: number;
                readonly payload_bytes: number;
              }>`
                SELECT
                  sequence,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                      AND json_valid(payload_json)
                      AND json_type(payload_json, '$.promptSequence') = 'integer'
                    THEN json_extract(payload_json, '$.promptSequence')
                  END AS prompt_sequence,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                      AND NOT json_valid(payload_json)
                    THEN 1
                    ELSE 0
                  END AS unparsed_json,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                      AND json_valid(payload_json)
                      AND json_type(payload_json, '$.promptSequence') IS NOT NULL
                      AND json_type(payload_json, '$.promptSequence') NOT IN ('integer', 'null')
                    THEN 1
                    ELSE 0
                  END AS invalid_prompt_type,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                      AND NOT json_valid(payload_json)
                    THEN octet_length(payload_json)
                    ELSE 0
                  END AS payload_bytes
                FROM orchestration_events
                WHERE sequence > ${referencesThrough}
                ORDER BY sequence ASC
              `;
              const unparsedAppended: Array<CandidateEstimate<number>> = [];
              let nextReferencesThrough = referencesThrough;
              for (const row of appended) {
                if (row.invalid_prompt_type === 1) {
                  return { count: 0, unreadable: true, rewound: false };
                }
                if (row.unparsed_json === 1) {
                  unparsedAppended.push({ key: row.sequence, estimatedBytes: row.payload_bytes });
                } else if (row.prompt_sequence !== null) {
                  referenced.add(row.prompt_sequence);
                }
                nextReferencesThrough = Math.max(nextReferencesThrough, row.sequence);
              }
              if (unparsedAppended.length > 0) {
                const unreadable = yield* collectUnparsedPromptReferences(
                  unparsedAppended,
                  maxBatchBytes,
                  referenced,
                  true,
                );
                if (unreadable) {
                  return { count: 0, unreadable: true, rewound: false };
                }
              }
              referencesThrough = nextReferencesThrough;
              const obsolete = candidates.filter((sequence) => !referenced.has(sequence));
              if (obsolete.length === 0) return { count: 0, unreadable: false, rewound: false };
              if (rewindRowId !== null) {
                yield* rewindImageStripItemCursor(rewindRowId, now);
              }
              yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
              return { count: obsolete.length, unreadable: false, rewound: rewindRowId !== null };
            }),
          );
          if (outcome.rewound && rewindRowId !== null) {
            rewindCoordinator.noteRewind(rewindRowId);
          }
          deleted += outcome.count;
          blockedByUnreadableAppend = outcome.unreadable;
          if (blockedByUnreadableAppend) holds.prompt++;
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (blockedByUnreadableAppend || rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? throughSequence;
      }
      return deleted;
    });

    // Imported legacy threads are served from v2 rows; their v1 events and receipts have no reader.
    const pruneImportedLegacyHistory = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
      betweenPages: Effect.Effect<void>,
    ) {
      let deletedEventCount = 0;
      let deletedReceiptCount = 0;
      for (let cursor = 0; ;) {
        const rows = yield* sql<{ readonly sequence: number; readonly imported: number }>`
          SELECT
            event.sequence,
            event.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = event.stream_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_events AS event
            INDEXED BY idx_orchestration_events_application_sequence
          WHERE event.application_event_version = 1
            AND event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.sequence);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
          deletedEventCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? cursor;
      }
      for (let cursor = 0; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly command_id: string;
          readonly imported: number;
        }>`
          SELECT
            receipt.rowid AS row_id,
            receipt.command_id,
            receipt.command_type = 'legacy' AND receipt.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = receipt.aggregate_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_command_receipts AS receipt
          WHERE receipt.rowid > ${cursor} AND receipt.rowid <= ${throughReceiptRowId}
          ORDER BY receipt.rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.command_id);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id IN ${sql.in(obsolete)}`;
          deletedReceiptCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.row_id ?? cursor;
      }
      return { deletedEventCount, deletedReceiptCount };
    });

    interface UnparsedThreadMember {
      readonly threadId: string;
      readonly updatedAt: string;
      readonly archivedAt: string | null;
      readonly deletedAt: string | null;
      readonly pinnedAt: unknown;
      readonly relationshipToParent: unknown;
      readonly sideChat: boolean;
      readonly settledOverride: unknown;
      readonly settledAt: unknown;
      readonly forceWarm: boolean;
    }

    const isUnparsedMemberWarm = (member: UnparsedThreadMember, idleBefore: string): boolean =>
      member.updatedAt >= idleBefore ||
      member.pinnedAt != null ||
      (member.relationshipToParent !== "subagent" &&
        !member.sideChat &&
        member.archivedAt === null &&
        member.deletedAt === null &&
        !(member.settledOverride === "settled" && member.settledAt != null));

    // A raw ID must already match its decoded form before we look it up by primary key.
    const isSourceId = (id: unknown): id is string =>
      typeof id === "string" && id.length > 0 && id.trim() === id;

    const readLineage = (record: Record<string, unknown> | null) => {
      const lineage = record?.lineage;
      return typeof lineage === "object" && lineage !== null && !Array.isArray(lineage)
        ? (lineage as Record<string, unknown>)
        : null;
    };

    // The indexed family lookup misses rows without a usable root. Inspect those in the same
    // paged scan as deep JSON, even when the member itself isn't a cleanup candidate. An
    // exact match against the thread primary key lets ordinary roots stay in the SQL path.
    const needsFamilyInspection = sql`CASE WHEN json_valid(payload_json) THEN
      json_type(payload_json, '$.lineage.rootThreadId') IS NOT 'text'
      OR json_extract(payload_json, '$.lineage.rootThreadId') NOT IN (
        SELECT thread_id FROM orchestration_v2_projection_threads
      )
      ELSE 1 END`;

    const readUnparsedThreadDependencyState = Effect.fnUntraced(function* (
      scope: "forks" | "family" = "forks",
    ) {
      const unparsedThreadIds = new Set<string>();
      const unreadableThreadIds = new Set<string>();
      const unreadableForkThreadIds = new Set<string>();
      const forkParentByThreadId = new Map<string, string>();
      const liveForkParents = new Set<string>();
      const membersByRoot = new Map<string, Array<UnparsedThreadMember>>();
      let hasUnreadableLiveThread = false;
      let hasUnreadableAnyThread = false;
      let hasUnknownFamilyThread = false;
      let threadCursor = "";

      while (true) {
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly updated_at: string;
          readonly archived_at: string | null;
          readonly deleted_at: string | null;
          readonly payload_json: string;
        }>`
          SELECT thread_id, updated_at, archived_at, deleted_at, payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id > ${threadCursor}
            AND ${scope === "family" ? needsFamilyInspection : sql`NOT json_valid(payload_json)`}
          ORDER BY thread_id ASC
          LIMIT ${PAGE_SIZE}
        `;
        if (rows.length === 0) break;
        for (const row of rows) {
          unparsedThreadIds.add(row.thread_id);
          let record = parseJsonObjectSafe(row.payload_json);
          let recoveredFromCreatedEvent = false;
          if (record === null) {
            // forkedFrom and lineage.rootThreadId are immutable from thread.created; recover them
            // when the projection row itself is corrupt while keeping mutable activity warm.
            const [createdEvent] = yield* sql<{ readonly payload_json: string }>`
              SELECT payload_json
              FROM orchestration_events
                INDEXED BY idx_orchestration_events_agent_stream_sequence
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${row.thread_id}
                AND event_type = 'thread.created'
              ORDER BY sequence ASC
              LIMIT 1
            `;
            if (createdEvent !== undefined) {
              record = parseJsonObjectSafe(createdEvent.payload_json);
              if (record !== null) recoveredFromCreatedEvent = true;
            }
          }
          if (record === null) {
            unreadableThreadIds.add(row.thread_id);
            hasUnreadableAnyThread = true;
            if (row.deleted_at === null) hasUnreadableLiveThread = true;
            continue;
          }

          // Extract run-fork parent (fail closed if forkedFrom is malformed).
          const forkedFrom = record.forkedFrom;
          if (forkedFrom !== null) {
            const fork =
              typeof forkedFrom === "object" && !Array.isArray(forkedFrom)
                ? (forkedFrom as Record<string, unknown>)
                : undefined;
            if (fork?.type === "run" && isSourceId(fork.threadId)) {
              forkParentByThreadId.set(row.thread_id, fork.threadId);
              if (row.deleted_at === null) liveForkParents.add(fork.threadId);
            } else if (fork?.type !== "node" && fork?.type !== "provider_thread") {
              unreadableForkThreadIds.add(row.thread_id);
              if (row.deleted_at === null) hasUnreadableLiveThread = true;
            }
          }

          // Extract family membership and warm-activity fields (fail closed if lineage is missing).
          const lineageRecord = readLineage(record);
          const rootThreadId = lineageRecord?.rootThreadId;
          if (lineageRecord === null || !isSourceId(rootThreadId)) {
            hasUnknownFamilyThread = true;
          } else {
            let list = membersByRoot.get(rootThreadId);
            if (list === undefined) {
              list = [];
              membersByRoot.set(rootThreadId, list);
            }
            list.push({
              threadId: row.thread_id,
              updatedAt: row.updated_at,
              archivedAt: row.archived_at,
              deletedAt: row.deleted_at,
              pinnedAt: record.pinnedAt,
              relationshipToParent: lineageRecord.relationshipToParent,
              sideChat: lineageRecord.sideChat === true,
              settledOverride: record.settledOverride,
              settledAt: record.settledAt,
              forceWarm: recoveredFromCreatedEvent,
            });
          }
        }
        const last = rows.at(-1);
        if (last === undefined || rows.length < PAGE_SIZE) break;
        threadCursor = last.thread_id;
      }

      // Deep rows and recovered creation events bypass the SQL root check. A dangling
      // reference cannot prove the member belongs to a different family.
      if (scope === "family" && !hasUnknownFamilyThread) {
        const roots = Array.from(membersByRoot.keys());
        for (let start = 0; start < roots.length; start += PAGE_SIZE) {
          const batch = roots.slice(start, start + PAGE_SIZE);
          const [found] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads
            WHERE thread_id IN ${sql.in(batch)}
          `;
          if (found?.count !== batch.length) {
            hasUnknownFamilyThread = true;
            break;
          }
        }
      }

      return {
        unparsedThreadIds,
        unreadableThreadIds,
        unreadableForkThreadIds,
        forkParentByThreadId,
        liveForkParents,
        membersByRoot,
        hasUnreadableLiveThread,
        hasUnreadableAnyThread,
        hasUnknownFamilyThread,
      };
    });

    type UnparsedThreadDependencyState = Effect.Success<
      ReturnType<typeof readUnparsedThreadDependencyState>
    >;

    // Reserve SQL NULL for a known non-run fork. A missing JSON path also yields SQL NULL,
    // so map incomplete references to an invalid ID instead of losing the dependency.
    const runForkSource = sql`CASE
      WHEN NOT json_valid(payload_json) THEN ''
      WHEN json_type(payload_json, '$.forkedFrom') = 'null'
        OR json_extract(payload_json, '$.forkedFrom.type') IN ('node', 'provider_thread') THEN NULL
      WHEN json_extract(payload_json, '$.forkedFrom.type') = 'run'
        AND json_type(payload_json, '$.forkedFrom.threadId') = 'text'
        THEN json_extract(payload_json, '$.forkedFrom.threadId')
      ELSE ''
    END`;

    // Sources read by live run forks or pending merge-backs, expanded transitively across both
    // SQLite-valid and deep JSON threads; fails closed when any live or referenced fork is unreadable.
    const resolveReferencedSources = Effect.fnUntraced(function* (
      dep: UnparsedThreadDependencyState,
    ) {
      const holds = yield* DependencyHolds;
      const referenced = new Set<string>();
      const blocked = () => {
        holds.fork++;
        return { blocked: true, referenced };
      };
      if (dep.hasUnreadableLiveThread) return blocked();

      const directRows = yield* sql<{ readonly thread_id: string | null }>`
        SELECT ${runForkSource} AS thread_id
        FROM orchestration_v2_projection_threads AS fork
        WHERE fork.deleted_at IS NULL
          AND json_valid(fork.payload_json)
        UNION
        SELECT transfer.source_thread_id AS thread_id
        FROM orchestration_v2_projection_context_transfers AS transfer
        JOIN orchestration_v2_projection_threads AS target
          ON target.thread_id = transfer.target_thread_id
        WHERE transfer.type = 'merge_back'
          AND transfer.status = 'pending'
          AND target.deleted_at IS NULL
      `;

      const frontier: Array<string> = [];
      const enqueue = (threadId: string | null) => {
        if (threadId === null || referenced.has(threadId)) return true;
        if (!isSourceId(threadId)) return false;
        referenced.add(threadId);
        frontier.push(threadId);
        return true;
      };
      for (const row of directRows) {
        if (!enqueue(row.thread_id)) return blocked();
      }
      for (const parentId of dep.liveForkParents) enqueue(parentId);

      let index = 0;
      while (index < frontier.length) {
        const batch = frontier.slice(index, index + PAGE_SIZE);
        index += batch.length;
        const sqlBatch: Array<string> = [];
        for (const threadId of batch) {
          if (dep.unreadableThreadIds.has(threadId) || dep.unreadableForkThreadIds.has(threadId)) {
            return blocked();
          }
          if (dep.unparsedThreadIds.has(threadId)) {
            const parentId = dep.forkParentByThreadId.get(threadId);
            if (parentId !== undefined) enqueue(parentId);
          } else {
            sqlBatch.push(threadId);
          }
        }
        if (sqlBatch.length === 0) continue;
        const parentRows = yield* sql<{ readonly parent_id: string | null }>`
          SELECT ${runForkSource} AS parent_id
          FROM orchestration_v2_projection_threads
          WHERE thread_id IN ${sql.in(sqlBatch)}
        `;
        for (const row of parentRows) {
          if (!enqueue(row.parent_id)) return blocked();
        }
      }

      return { blocked: false, referenced };
    });

    // Transactional dependency gate for every destructive step in purgeThreads.
    const isThreadStillPurgeable = Effect.fnUntraced(function* (threadId: string) {
      const [eligible] = yield* sql<{ readonly ok: number }>`
        SELECT (
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_effect_outbox AS effect
            WHERE effect.thread_id = ${threadId}
              AND effect.status IN ('pending', 'running')
              AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents AS task
            JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
            WHERE task.child_thread_id = ${threadId}
              AND task.status IN ('idle', 'pending', 'running', 'waiting')
              AND parent.deleted_at IS NULL
          )
        ) AS ok
      `;
      if (eligible?.ok !== 1) return false;
      const dep = yield* readUnparsedThreadDependencyState();
      const refs = yield* resolveReferencedSources(dep);
      return !refs.blocked && !refs.referenced.has(threadId);
    });

    const whilePurgeable =
      (threadId: string) =>
      <A, E, R>(write: Effect.Effect<A, E, R>) =>
        sql.withTransaction(
          Effect.flatMap(isThreadStillPurgeable(threadId), (ok) =>
            ok ? Effect.asSome(write) : Effect.succeedNone,
          ),
        );

    // json_set silently leaves arrays and scalars unchanged. Only objects can be redacted in
    // SQL. Use the same boundary when finding work and when applying the bounded fallback.
    const isThreadEventObject = sql`CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json) = 'object' ELSE 0 END`;

    // Verifies whether any retained representation that needs JavaScript handling still holds
    // unredacted conversation content or failed-outbox metadata.
    const hasUnredactedUnparsedRepresentations = Effect.fnUntraced(function* (
      threadId: string,
      maxBatchBytes: number,
    ) {
      const [threadRow] = yield* sql<{
        readonly payload_json: string;
        readonly deleted_at: string;
      }>`
        SELECT payload_json, deleted_at
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
          AND NOT json_valid(payload_json)
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      if (
        threadRow !== undefined &&
        !isThreadPayloadRedacted(threadRow.payload_json, threadRow.deleted_at)
      ) {
        return true;
      }

      let seqCursor = 0;
      while (true) {
        const events = yield* sql<{
          readonly sequence: number;
          readonly payload_bytes: number;
        }>`
          SELECT sequence, octet_length(payload_json) AS payload_bytes
          FROM orchestration_events
            INDEXED BY idx_orchestration_events_agent_stream_sequence
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = ${threadId}
            AND event_type IN ('thread.created', 'thread.deleted')
            AND sequence > ${seqCursor}
            AND NOT ${isThreadEventObject}
          ORDER BY sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        if (events.length === 0) break;
        const cursor = new CandidateCursor<number>(
          events.map((row) => ({ key: row.sequence, estimatedBytes: row.payload_bytes })),
        );
        while (cursor.hasMore) {
          const batch = yield* fetchNextBoundedAnyEventBatchBySequences(
            sql,
            cursor,
            maxBatchBytes,
            false,
          );
          for (const event of batch) {
            if (!isThreadPayloadRedacted(event.payload_json)) return true;
          }
        }
        const last = events.at(-1);
        if (last === undefined || events.length < PAGE_SIZE) break;
        seqCursor = last.sequence;
      }

      let effectCursor = "";
      while (true) {
        const failedEffects = yield* sql<{
          readonly effect_id: string;
          readonly payload_json: string;
        }>`
          SELECT effect_id, payload_json
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND status = 'failed'
            AND effect_type <> 'thread-content.purge'
            AND effect_id > ${effectCursor}
            AND NOT json_valid(payload_json)
          ORDER BY effect_id ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        if (failedEffects.length === 0) break;
        for (const effect of failedEffects) {
          if (!isFailedOutboxPayloadRedacted(effect.payload_json)) return true;
        }
        const last = failedEffects.at(-1);
        if (last === undefined || failedEffects.length < PAGE_SIZE) break;
        effectCursor = last.effect_id;
      }

      return false;
    });

    // A run fork shows its source's history without copying it, through any chain of forks, and a
    // pending merge-back still reads its source. Such a deleted thread keeps its content until
    // every live thread that shows it is deleted too.
    const purgeableThreads = Effect.fnUntraced(function* (
      deletedThreadId: ThreadId | undefined,
      maxBatchBytes: number,
    ) {
      const { blocked, referenced, dep } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const depState = yield* readUnparsedThreadDependencyState();
            const refs = yield* resolveReferencedSources(depState);
            return { ...refs, dep: depState };
          }),
        )
        .pipe(NodeSqliteClient.readOnly);
      if (blocked) return [] as ReadonlyArray<{ readonly thread_id: string }>;

      if (deletedThreadId !== undefined) {
        // Deleting a fork can release the deleted sources it was the last to show, across both
        // SQLite-valid and deep JSON ancestors.
        const candidateIds = new Set<string>();
        const queue: Array<string> = [deletedThreadId];
        candidateIds.add(deletedThreadId);
        let index = 0;
        while (index < queue.length) {
          const batch = queue.slice(index, index + PAGE_SIZE);
          index += batch.length;
          const sqlBatch: Array<string> = [];
          for (const threadId of batch) {
            if (dep.unparsedThreadIds.has(threadId)) {
              const parentId = dep.forkParentByThreadId.get(threadId);
              if (parentId !== undefined && !candidateIds.has(parentId)) {
                candidateIds.add(parentId);
                queue.push(parentId);
              }
            } else {
              sqlBatch.push(threadId);
            }
          }
          if (sqlBatch.length === 0) continue;
          const parentRows = yield* sql<{ readonly parent_id: string | null }>`
            SELECT ${runForkSource} AS parent_id
            FROM orchestration_v2_projection_threads
            WHERE thread_id IN ${sql.in(sqlBatch)}
          `.pipe(NodeSqliteClient.readOnly);
          for (const row of parentRows) {
            if (isSourceId(row.parent_id) && !candidateIds.has(row.parent_id)) {
              candidateIds.add(row.parent_id);
              queue.push(row.parent_id);
            }
          }
        }
        const unreferencedCandidates = Array.from(candidateIds).filter((id) => !referenced.has(id));
        if (unreferencedCandidates.length === 0) {
          return [] as ReadonlyArray<{ readonly thread_id: string }>;
        }
        return yield* sql<{ readonly thread_id: string }>`
          SELECT thread.thread_id
          FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id IN ${sql.in(unreferencedCandidates)}
            AND thread.deleted_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox AS effect
              WHERE effect.thread_id = thread.thread_id
                AND effect.status IN ('pending', 'running')
                AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents AS task
              JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
              WHERE task.child_thread_id = thread.thread_id
                AND task.status IN ('idle', 'pending', 'running', 'waiting')
                AND parent.deleted_at IS NULL
            )
        `.pipe(NodeSqliteClient.readOnly);
      }

      const rows = yield* sql<{
        readonly thread_id: string;
        readonly has_definitely_dirty: number;
        readonly needs_js_check: number;
      }>`
        WITH candidate AS (
          SELECT
            thread.thread_id,
            (
              ${sql.or([
                sql`thread.title <> ${DELETED_THREAD_TITLE}`,
                sql`CASE WHEN json_valid(thread.payload_json)
                  THEN json_extract(thread.payload_json, '$.title') IS NOT ${DELETED_THREAD_TITLE}
                    OR json_extract(thread.payload_json, '$.deletedAt') IS NOT thread.deleted_at
                    OR json_type(thread.payload_json, '$.guestShare') IS NOT NULL
                  ELSE 0 END`,
                // A thread renamed to the placeholder still has its first title in thread.created.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_events
                    INDEXED BY idx_orchestration_events_agent_stream_sequence
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = thread.thread_id
                    AND event_type IN ('thread.created', 'thread.deleted')
                    AND CASE WHEN ${isThreadEventObject}
                      THEN json_extract(payload_json, '$.title') IS NOT ${DELETED_THREAD_TITLE}
                        OR json_type(payload_json, '$.guestShare') IS NOT NULL
                      ELSE 0 END
                )`,
                // An interrupted pass leaves events the purge does not keep.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_events
                    INDEXED BY idx_orchestration_events_agent_stream_sequence
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = thread.thread_id
                    AND event_type NOT IN ('thread.created', 'thread.deleted')
                    AND NOT (
                      event_type = 'run.updated'
                      AND CASE WHEN json_valid(payload_json)
                        THEN json_extract(payload_json, '$.status') = 'running'
                        ELSE 1 END
                    )
                )`,
                // The purge deletes settled requests and clears a failed one's error/text.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_v2_effect_outbox AS effect
                  WHERE effect.thread_id = thread.thread_id
                    AND effect.effect_type <> 'thread-content.purge'
                    AND (
                      effect.status IN ('succeeded', 'cancelled')
                      OR (
                        effect.status = 'failed'
                        AND (
                          effect.last_error IS NOT NULL
                          OR CASE WHEN json_valid(effect.payload_json)
                            THEN (
                              json_type(effect.payload_json) <> 'object'
                              OR (json_type(effect.payload_json, '$.title') = 'text'
                                AND json_extract(effect.payload_json, '$.title') <> ${DELETED_THREAD_TITLE})
                              OR json_type(effect.payload_json, '$.feedback') IS NOT NULL
                              OR json_type(effect.payload_json, '$.answers') IS NOT NULL
                            )
                            ELSE 0 END
                        )
                      )
                    )
                )`,
                ...DELETED_THREAD_CONTENT_TABLES.map(
                  (table) =>
                    sql`EXISTS (SELECT 1 FROM ${sql(table)} WHERE thread_id = thread.thread_id)`,
                ),
              ])}
            ) AS has_definitely_dirty,
            (
              NOT json_valid(thread.payload_json)
              OR EXISTS (
                SELECT 1 FROM orchestration_events
                  INDEXED BY idx_orchestration_events_agent_stream_sequence
                WHERE application_event_version = 2
                  AND aggregate_kind = 'thread'
                  AND stream_id = thread.thread_id
                  AND event_type IN ('thread.created', 'thread.deleted')
                  AND NOT ${isThreadEventObject}
              )
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_effect_outbox AS effect
                WHERE effect.thread_id = thread.thread_id
                  AND effect.effect_type <> 'thread-content.purge'
                  AND effect.status = 'failed'
                  AND NOT json_valid(effect.payload_json)
              )
            ) AS needs_js_check
          FROM orchestration_v2_projection_threads AS thread
          WHERE thread.deleted_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox AS effect
              WHERE effect.thread_id = thread.thread_id
                AND effect.status IN ('pending', 'running')
                AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents AS task
              JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
              WHERE task.child_thread_id = thread.thread_id
                AND task.status IN ('idle', 'pending', 'running', 'waiting')
                AND parent.deleted_at IS NULL
            )
        )
        SELECT thread_id, has_definitely_dirty, needs_js_check
        FROM candidate
        WHERE has_definitely_dirty = 1 OR needs_js_check = 1
      `.pipe(NodeSqliteClient.readOnly);

      const eligible: Array<{ readonly thread_id: string }> = [];
      for (const row of rows) {
        if (referenced.has(row.thread_id)) continue;
        if (row.has_definitely_dirty === 1) {
          eligible.push({ thread_id: row.thread_id });
          continue;
        }
        if (row.needs_js_check === 1) {
          const unredacted = yield* hasUnredactedUnparsedRepresentations(
            row.thread_id,
            maxBatchBytes,
          );
          if (unredacted) eligible.push({ thread_id: row.thread_id });
        }
      }
      return eligible;
    });

    const purgeThreads = Effect.fnUntraced(function* (
      deletedThreadId: ThreadId | undefined,
      betweenPages: Effect.Effect<void>,
    ) {
      const maxBatchBytes = yield* ToolOutputImageStripBatchMaxBytes;
      const threads = yield* purgeableThreads(deletedThreadId, maxBatchBytes);
      const now = DateTime.formatIso(yield* DateTime.now);
      let purged = 0;
      for (const { thread_id: threadId } of threads) {
        const guard = whilePurgeable(threadId);
        // Each statement commits inside `guard`, revalidating fork/merge-back/outbox/subagent
        // dependencies before deleting or mutating any batch.
        const drain = Effect.fnUntraced(function* (
          deleteBatch: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
        ) {
          for (;;) {
            const result = yield* guard(deleteBatch);
            if (Option.isNone(result)) return false;
            purged += result.value.length;
            yield* Effect.yieldNow;
            yield* betweenPages;
            if (result.value.length < PURGE_BATCH_SIZE) return true;
          }
        });

        const resolveTombstoneInTx = Effect.fnUntraced(function* () {
          const [threadRow] = yield* sql<
            ThreadTombstoneColumns & {
              readonly payload_json: string;
              readonly is_json_valid: number;
            }
          >`
            SELECT
              thread_id,
              project_id,
              default_provider,
              runtime_mode,
              interaction_mode,
              active_provider_thread_id,
              created_at,
              updated_at,
              archived_at,
              deleted_at,
              payload_json,
              json_valid(payload_json) AS is_json_valid
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `;
          if (threadRow === undefined) return { threadRow: undefined, tombstoneJson: null };
          let tombstoneJson = redactThreadPayloadJson(threadRow.payload_json, threadRow);
          if (tombstoneJson === null) {
            const eventRows = yield* sql<{ readonly payload_json: string }>`
              SELECT payload_json
              FROM orchestration_events
                INDEXED BY idx_orchestration_events_agent_stream_sequence
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
                AND event_type IN ('thread.deleted', 'thread.created')
              ORDER BY sequence DESC
              LIMIT 20
            `;
            for (const eventRow of eventRows) {
              tombstoneJson = redactThreadPayloadJson(eventRow.payload_json, threadRow);
              if (tombstoneJson !== null) break;
            }
          }
          if (tombstoneJson === null) {
            tombstoneJson = buildMinimalDeletedThreadTombstone(threadRow);
          }
          return { threadRow, tombstoneJson };
        });

        // A crash can erase messages but leave the cleanup effects, so the decision is saved
        // before the first deletion. Retries never promote it once usage or settled effects
        // have disappeared.
        const initialSetup = yield* guard(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO worktree_unused_side_chats (
                thread_id, command_id, purge_effect_id, deleted_at, project_id, worktree_path,
                branch, root_thread_id, parent_thread_id, state
              )
              SELECT t.thread_id, p.command_id, p.effect_id, t.deleted_at, t.project_id,
                CASE WHEN json_valid(t.payload_json) AND json_type(t.payload_json, '$.worktreePath') = 'text'
                  THEN json_extract(t.payload_json, '$.worktreePath') END,
                CASE WHEN json_valid(t.payload_json) AND json_type(t.payload_json, '$.branch') = 'text'
                  THEN json_extract(t.payload_json, '$.branch') END,
                CASE WHEN json_valid(t.payload_json) AND json_type(t.payload_json, '$.lineage.rootThreadId') = 'text'
                  THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END,
                CASE WHEN json_valid(t.payload_json) AND json_type(t.payload_json, '$.lineage.parentThreadId') = 'text'
                  THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END,
                CASE
                  WHEN (SELECT count(DISTINCT e.effect_type) FROM orchestration_v2_effect_outbox e
                    WHERE e.thread_id = t.thread_id AND e.command_id = p.command_id AND e.status = 'succeeded'
                      AND e.effect_type IN ('scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup')) = 3
                  THEN 'pending'
                  ELSE 'unproven'
                END
              FROM orchestration_v2_projection_threads t
              JOIN orchestration_v2_effect_outbox p ON p.thread_id = t.thread_id
              WHERE t.thread_id = ${threadId} AND t.deleted_at IS NOT NULL
                AND p.effect_type = 'thread-content.purge' AND p.status IN ('pending', 'running')
                AND CASE WHEN json_valid(p.payload_json)
                  THEN json_type(p.payload_json, '$.unusedSideChat') = 'true' ELSE 0 END
                AND CASE WHEN json_valid(t.payload_json) THEN (
                  json_type(t.payload_json, '$.lineage.sideChat') = 'true'
                  AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'fork'
                  AND json_type(t.payload_json, '$.lineage.rootThreadId') = 'text'
                  AND json_type(t.payload_json, '$.lineage.parentThreadId') = 'text'
                  AND json_type(t.payload_json, '$.worktreePath') = 'text'
                  AND json_type(t.payload_json, '$.branch') = 'text'
                ) ELSE 0 END
              ON CONFLICT(thread_id) DO NOTHING
            `;
            const { threadRow, tombstoneJson } = yield* resolveTombstoneInTx();
            if (threadRow !== undefined && threadRow.is_json_valid === 0) {
              const parsed = parseJsonObjectSafe(threadRow.payload_json);
              const lineage = readLineage(parsed);
              if (
                parsed !== null &&
                lineage !== null &&
                lineage.sideChat === true &&
                lineage.relationshipToParent === "fork" &&
                typeof lineage.rootThreadId === "string" &&
                typeof lineage.parentThreadId === "string" &&
                typeof parsed.worktreePath === "string" &&
                typeof parsed.branch === "string"
              ) {
                yield* sql`
                  INSERT INTO worktree_unused_side_chats (
                    thread_id, command_id, purge_effect_id, deleted_at, project_id, worktree_path,
                    branch, root_thread_id, parent_thread_id, state
                  )
                  SELECT t.thread_id, p.command_id, p.effect_id, t.deleted_at, t.project_id,
                    ${parsed.worktreePath},
                    ${parsed.branch},
                    ${lineage.rootThreadId},
                    ${lineage.parentThreadId},
                    CASE
                      WHEN (SELECT count(DISTINCT e.effect_type) FROM orchestration_v2_effect_outbox e
                        WHERE e.thread_id = t.thread_id AND e.command_id = p.command_id AND e.status = 'succeeded'
                          AND e.effect_type IN ('scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup')) = 3
                      THEN 'pending'
                      ELSE 'unproven'
                    END
                  FROM orchestration_v2_projection_threads t
                  JOIN orchestration_v2_effect_outbox p ON p.thread_id = t.thread_id
                  WHERE t.thread_id = ${threadId} AND t.deleted_at IS NOT NULL
                    AND p.effect_type = 'thread-content.purge' AND p.status IN ('pending', 'running')
                    AND CASE WHEN json_valid(p.payload_json)
                      THEN json_type(p.payload_json, '$.unusedSideChat') = 'true' ELSE 0 END
                  ON CONFLICT(thread_id) DO NOTHING
                `;
              }
            }
            // Usage found by any purge revokes the receipt, also one completed by an earlier purge.
            yield* sql`
              UPDATE worktree_unused_side_chats AS s SET state = 'refused'
              WHERE s.thread_id = ${threadId} AND s.state <> 'refused'
                AND (EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = s.thread_id)
                  OR EXISTS (SELECT 1 FROM orchestration_v2_projection_messages WHERE thread_id = s.thread_id)
                  OR EXISTS (SELECT 1 FROM command_runs WHERE thread_id = s.thread_id)
                  OR EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e
                    WHERE e.thread_id = s.thread_id AND e.effect_id <> s.purge_effect_id AND e.status <> 'succeeded'))
            `;
            yield* sql`
              UPDATE orchestration_events
              SET payload_json = json_remove(
                json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}),
                '$.guestShare'
              )
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
                AND event_type IN ('thread.created', 'thread.deleted')
                AND ${isThreadEventObject}
            `;
            // The head row only holds the stream's position, so any other head becomes the tombstone.
            // First, so the head never borrows a prompt from an anchor already deleted below.
            if (tombstoneJson !== null) {
              yield* sql`
                UPDATE orchestration_events
                SET event_type = 'thread.deleted', payload_json = ${tombstoneJson}, metadata_json = '{}'
                WHERE sequence = (
                    SELECT MAX(sequence) FROM orchestration_events
                    WHERE application_event_version = 2
                      AND aggregate_kind = 'thread'
                      AND stream_id = ${threadId}
                  )
                  AND event_type NOT IN ('thread.created', 'thread.deleted')
                  AND NOT (
                    event_type = 'run.updated'
                    AND CASE WHEN json_valid(payload_json)
                      THEN json_extract(payload_json, '$.status') = 'running'
                      ELSE 1 END
                  )
              `;
            }
            return tombstoneJson;
          }),
        );
        if (Option.isNone(initialSetup)) continue;
        const fallbackTombstone = initialSetup.value;

        // Redact any deep or malformed thread.created/thread.deleted events in bounded batches.
        let aborted = false;
        let unparsedEventCursor = 0;
        while (!aborted) {
          const unparsedEventRows = yield* sql<{
            readonly sequence: number;
            readonly payload_bytes: number;
          }>`
            SELECT sequence, octet_length(payload_json) AS payload_bytes
            FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
              AND event_type IN ('thread.created', 'thread.deleted')
              AND sequence > ${unparsedEventCursor}
              AND NOT ${isThreadEventObject}
            ORDER BY sequence ASC
            LIMIT ${PAGE_SIZE}
          `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
          if (unparsedEventRows.length === 0) break;
          const eventCursor = new CandidateCursor<number>(
            unparsedEventRows.map((row) => ({
              key: row.sequence,
              estimatedBytes: row.payload_bytes,
            })),
          );
          while (eventCursor.hasMore) {
            const batch = yield* fetchNextBoundedAnyEventBatchBySequences(
              sql,
              eventCursor,
              maxBatchBytes,
              false,
            );
            const eventUpdates: Array<{
              readonly sequence: number;
              readonly originalJson: string;
              readonly redactedJson: string;
            }> = [];
            for (const event of batch) {
              if (isThreadPayloadRedacted(event.payload_json)) continue;
              const redacted = redactThreadPayloadJson(event.payload_json) ?? fallbackTombstone;
              if (redacted !== null && redacted !== event.payload_json) {
                eventUpdates.push({
                  sequence: event.sequence,
                  originalJson: event.payload_json,
                  redactedJson: redacted,
                });
              }
            }
            if (eventUpdates.length > 0) {
              const applied = yield* guard(
                Effect.forEach(
                  eventUpdates,
                  ({ sequence, originalJson, redactedJson }) => sql`
                    UPDATE orchestration_events
                    SET payload_json = ${redactedJson}
                    WHERE sequence = ${sequence}
                      AND payload_json = ${originalJson}
                  `,
                ),
              );
              if (Option.isNone(applied)) {
                aborted = true;
                break;
              }
              yield* Effect.yieldNow;
            }
          }
          const last = unparsedEventRows.at(-1);
          if (last === undefined || unparsedEventRows.length < PAGE_SIZE) break;
          unparsedEventCursor = last.sequence;
          yield* betweenPages;
        }
        if (aborted) continue;

        for (const table of DELETED_THREAD_CONTENT_TABLES) {
          const ok = yield* drain(sql`
            DELETE FROM ${sql(table)}
            WHERE rowid IN (
              SELECT rowid FROM ${sql(table)} WHERE thread_id = ${threadId} LIMIT ${PURGE_BATCH_SIZE}
            )
            RETURNING 1 AS purged
          `);
          if (!ok) {
            aborted = true;
            break;
          }
        }
        if (aborted) continue;

        // Keep only what the pruner keeps for any stream: replay still delivers the deletion.
        const drainedEvents = yield* drain(sql`
          DELETE FROM orchestration_events
          WHERE sequence IN (
            SELECT sequence FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
              AND event_type NOT IN ('thread.created', 'thread.deleted')
              AND NOT (
                event_type = 'run.updated'
                AND CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.status') = 'running'
                  ELSE 1 END
              )
              AND sequence < (
                SELECT MAX(sequence) FROM orchestration_events
                WHERE application_event_version = 2
                  AND aggregate_kind = 'thread'
                  AND stream_id = ${threadId}
              )
            -- Newest first: a row borrowing its prompt goes before the anchor it borrows from.
            ORDER BY sequence DESC
            LIMIT ${PURGE_BATCH_SIZE}
          )
          RETURNING 1 AS purged
        `);
        if (!drainedEvents) continue;

        // Settled requests can hold answers, feedback, and titles. A failed one stays as the
        // marker that keeps a deleted thread's worktree, so only its text goes.
        const outboxStep = yield* guard(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${threadId} AND status IN ('succeeded', 'cancelled')
            `;
            yield* sql`
              UPDATE orchestration_v2_effect_outbox
              SET last_error = NULL,
                  payload_json = CASE
                    -- The bounded pass below distinguishes deep objects from damaged requests.
                    WHEN NOT json_valid(payload_json) THEN payload_json
                    WHEN json_type(payload_json) <> 'object' THEN '{}'
                    ELSE json_remove(
                      CASE
                        WHEN json_type(payload_json, '$.title') = 'text'
                        THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
                        ELSE payload_json
                      END,
                      '$.feedback',
                      '$.answers'
                    )
                  END
              WHERE thread_id = ${threadId}
                AND status = 'failed'
            `;
          }),
        );
        if (Option.isNone(outboxStep)) continue;

        let failedEffectCursor = "";
        while (!aborted) {
          const unparsedEffects = yield* sql<{
            readonly effect_id: string;
            readonly payload_json: string;
          }>`
            SELECT effect_id, payload_json
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status = 'failed'
              AND effect_id > ${failedEffectCursor}
              AND NOT json_valid(payload_json)
            ORDER BY effect_id ASC
            LIMIT ${PAGE_SIZE}
          `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
          if (unparsedEffects.length === 0) break;
          const effectUpdates: Array<{
            readonly effectId: string;
            readonly originalJson: string;
            readonly redactedJson: string;
          }> = [];
          for (const effect of unparsedEffects) {
            const redacted = redactFailedOutboxPayloadJson(effect.payload_json);
            if (redacted !== null) {
              effectUpdates.push({
                effectId: effect.effect_id,
                originalJson: effect.payload_json,
                redactedJson: redacted,
              });
            }
          }
          if (effectUpdates.length > 0) {
            const applied = yield* guard(
              Effect.forEach(
                effectUpdates,
                ({ effectId, originalJson, redactedJson }) => sql`
                  UPDATE orchestration_v2_effect_outbox
                  SET payload_json = ${redactedJson}, last_error = NULL
                  WHERE effect_id = ${effectId}
                    AND status = 'failed'
                    AND payload_json = ${originalJson}
                `,
              ),
            );
            if (Option.isNone(applied)) {
              aborted = true;
              break;
            }
          }
          const last = unparsedEffects.at(-1);
          if (last === undefined || unparsedEffects.length < PAGE_SIZE) break;
          failedEffectCursor = last.effect_id;
          yield* betweenPages;
        }
        if (aborted) continue;

        // Its v1 events then go with the imported-history prune, and no import refills it.
        // Last, because the new title and redacted tombstone are what mark the purge as done.
        yield* guard(
          Effect.gen(function* () {
            yield* sql`
              UPDATE orchestration_v2_legacy_imports
              SET transcript_imported_at = ${now}
              WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL
            `;
            const { tombstoneJson } = yield* resolveTombstoneInTx();
            if (tombstoneJson !== null) {
              yield* sql`
                UPDATE projection_threads SET title = ${DELETED_THREAD_TITLE} WHERE thread_id = ${threadId}
              `;
              yield* sql`
                UPDATE orchestration_v2_projection_threads
                SET title = ${DELETED_THREAD_TITLE}, payload_json = ${tombstoneJson}
                WHERE thread_id = ${threadId}
              `;
            }
          }),
        );
      }
      return purged;
    });

    const purgeDeletedThread: ProjectionMaintenanceV2Shape["purgeDeletedThread"] = (threadId) =>
      purgeThreads(threadId, Effect.void).pipe(
        reportDependencyHolds("purge deleted thread"),
        Effect.withSpan("ProjectionMaintenance.purgeDeletedThread"),
        Effect.mapError(
          (cause) => new ProjectionMaintenanceError({ operation: "purge deleted thread", cause }),
        ),
      );

    // A pass prunes through the mark the previous pass left once that mark is a day old, so
    // at least RETAINED_EVENT_HISTORY of events always remains. Receipts stay for idempotency.
    const pruneEventStore = Effect.fn("ProjectionMaintenance.pruneEventStore")(
      function* (betweenPages: Effect.Effect<void> = Effect.void) {
        const now = yield* DateTime.now;
        for (const statement of failureRetention)
          yield* sql.unsafe(statement).pipe(NodeSqliteClient.inBackground);
        const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            'thread-projections', ${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH}
          )
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const read = (name: string) => metadata.find((row) => row.projection_name === name);
        const projected = read("thread-projections")?.last_sequence ?? 0;
        const mark = read(EVENT_LOG_PRUNE_MARK);
        const prunedThrough = read(EVENT_LOG_PRUNED_THROUGH)?.last_sequence ?? 0;
        // Fixed bounds: foreground commits during the pass wait for the next one.
        const bounds = yield* sql<{ readonly sequence: number; readonly receipt_row_id: number }>`
          SELECT
            COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence,
            COALESCE((SELECT MAX(rowid) FROM orchestration_command_receipts), 0) AS receipt_row_id
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const head = bounds[0]?.sequence ?? 0;

        let deletedEventCount = 0;
        const markIsDue =
          mark !== undefined &&
          DateTime.toEpochMillis(now) - Date.parse(mark.updated_at) >=
            Duration.toMillis(RETAINED_EVENT_HISTORY);
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, projected), prunedThrough);
          if (throughSequence > prunedThrough) {
            // Publish the boundary first so resuming clients take a snapshot, never a partial replay.
            yield* writeMetadata(EVENT_LOG_PRUNED_THROUGH, throughSequence, now);
          }
          deletedEventCount += yield* pruneEvents(throughSequence, head, now, betweenPages);
        }
        if (mark === undefined || markIsDue) yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);

        // Catches threads deleted before purging existed, and any purge a crash interrupted.
        // It runs first so the legacy prune below takes the v1 events of threads it marks.
        const purgedRowCount = yield* purgeThreads(undefined, betweenPages);

        const legacy = yield* pruneImportedLegacyHistory(
          head,
          bounds[0]?.receipt_row_id ?? 0,
          betweenPages,
        );
        deletedEventCount += legacy.deletedEventCount;

        const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const reclaimableBytes =
          (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);

        return {
          deletedEventCount,
          deletedReceiptCount: legacy.deletedReceiptCount,
          purgedRowCount,
          reclaimableBytes,
        };
      },
      reportDependencyHolds("prune event store"),
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    const mapError =
      (operation: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.mapError((cause) => new ProjectionMaintenanceError({ operation, cause })),
        );

    // Untraced: runs once per item row and event. Undefined when unreadable/unencodable,
    // null when the item keeps its full output.
    const prunedItemPayload = Effect.fnUntraced(function* (payloadJson: string) {
      const decoded = yield* Effect.result(decodeTurnItemPayload(payloadJson));
      if (Result.isFailure(decoded)) return undefined;
      if (keepsFullOutput(decoded.success)) return null;
      const encoded = yield* encodeTurnItemPayloadSafe(projectTurnItemForWire(decoded.success));
      return encoded ?? undefined;
    });

    // Hydrates from one raw payload_json fetch plus indexed columns so retention never double-fetches.
    const prunedProjectionRow = Effect.fnUntraced(function* (row: TurnItemPayloadColumnRow) {
      const hydrated = hydrateTurnItemPayloadObject(row);
      if (hydrated === null) return undefined;
      const decoded = yield* Effect.result(decodeTurnItemUnknown(hydrated));
      if (Result.isFailure(decoded)) return undefined;
      if (keepsFullOutput(decoded.success)) return null;
      const stored = yield* encodeStrippedProjectionPayloadSafe(
        projectTurnItemForWire(decoded.success),
      );
      return stored ?? undefined;
    });

    // A fork reads inherited items from its source's rows, and side chats and subagents live in
    // their parent's view, so a chat is cold only when its whole family is: every listed chat
    // settled, archived or deleted, none pinned, and none active since idleBefore.
    const familyIsCold = Effect.fnUntraced(function* (
      threadId: string,
      rootThreadId: string,
      idleBefore: string,
    ) {
      const [row] = yield* sql<{ readonly root_exists: number; readonly cold: number }>`
        SELECT
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${rootThreadId}
          ) AS root_exists,
          NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_threads AS member
            -- Migration 89's root_thread_idx key: the same expression, or SQLite scans every chat.
            WHERE CASE WHEN json_valid(member.payload_json)
              THEN json_extract(member.payload_json, '$.lineage.rootThreadId') END = ${rootThreadId}
              AND (
                member.updated_at >= ${idleBefore}
                OR CASE WHEN json_valid(member.payload_json) THEN (
                  json_extract(member.payload_json, '$.pinnedAt') IS NOT NULL
                  OR (
                    json_extract(member.payload_json, '$.lineage.relationshipToParent')
                      IS NOT 'subagent'
                    AND json_extract(member.payload_json, '$.lineage.sideChat') IS NOT 1
                    AND member.archived_at IS NULL
                    AND member.deleted_at IS NULL
                    AND NOT (
                      json_extract(member.payload_json, '$.settledOverride') IS 'settled'
                      AND json_extract(member.payload_json, '$.settledAt') IS NOT NULL
                    )
                  )
                ) ELSE 1 END
              )
          ) AS cold
      `;
      if (row?.root_exists !== 1) {
        const holds = yield* DependencyHolds;
        holds.family++;
        return false;
      }
      if (row.cold !== 1) return false;
      const dep = yield* readUnparsedThreadDependencyState("family");
      const unparsedMembers = dep.membersByRoot.get(rootThreadId);
      // A creation event proves family membership but cannot establish current activity.
      if (
        dep.hasUnreadableAnyThread ||
        dep.hasUnknownFamilyThread ||
        unparsedMembers?.some((member) => member.forceWarm)
      ) {
        const holds = yield* DependencyHolds;
        holds.family++;
        return false;
      }
      if (unparsedMembers?.some((member) => isUnparsedMemberWarm(member, idleBefore))) {
        return false;
      }
      const refs = yield* resolveReferencedSources(dep);
      return !refs.blocked && !refs.referenced.has(threadId);
    });

    const resolveRootThreadId = Effect.fnUntraced(function* (
      threadId: string,
      sqlRootThreadId: string | null,
      unparsedJson: number,
    ) {
      if (isSourceId(sqlRootThreadId)) return sqlRootThreadId;
      const holds = yield* DependencyHolds;
      if (unparsedJson !== 1) {
        holds.family++;
        return null;
      }
      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      if (row === undefined) return null;
      const root = readLineage(parseJsonObjectSafe(row.payload_json))?.rootThreadId;
      if (isSourceId(root)) return root;
      holds.family++;
      return null;
    });

    // Pacing leaves time for the family to reopen, so every write checks it again inside its
    // transaction, which the single writer serializes with every other write.
    const whileFamilyCold =
      (threadId: string, rootThreadId: string, idleBefore: string) =>
      <A, E, R>(write: Effect.Effect<A, E, R>) =>
        sql.withTransaction(
          Effect.flatMap(familyIsCold(threadId, rootThreadId, idleBefore), (isCold) =>
            isCold ? Effect.asSome(write) : Effect.succeedNone,
          ),
        );

    const fetchNextBoundedRetentionProjectionBatch = (
      cursor: CandidateCursor<string>,
      idleBefore: string,
      maxBatchBytes: number,
    ) =>
      fetchNextBoundedBatch<string, TurnItemPayloadColumnRow>(
        sql,
        cursor,
        maxBatchBytes,
        (keys) =>
          sql<{ readonly turn_item_id: string; readonly payload_bytes: number }>`
            SELECT turn_item_id, octet_length(payload_json) AS payload_bytes
            FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id IN ${sql.in(keys)}
              AND type IN ('command_execution', 'dynamic_tool')
              AND status IN ${sql.in(SETTLED_ITEM_STATUSES)}
              AND updated_at < ${idleBefore}
            ORDER BY ordinal ASC, turn_item_id ASC
          `.pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ key: row.turn_item_id, payloadBytes: row.payload_bytes })),
            ),
          ),
        (keys) => sql<TurnItemPayloadColumnRow>`
          SELECT ${sql.literal(TURN_ITEM_PAYLOAD_COLUMN_SELECT)}
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id IN ${sql.in(keys)}
          ORDER BY ordinal ASC, turn_item_id ASC
        `,
      );

    // Projection rows first, then every event of those items, so a rebuild replays the pruned shape.
    // Each read scans one bounded page; writes run in their own short transaction between pages.
    // Untraced: runs once per chat inside the pass span.
    const pruneThreadToolOutput = Effect.fnUntraced(function* (input: {
      readonly threadId: string;
      readonly rootThreadId: string;
      readonly updatedAt: string;
      readonly idleBefore: string;
      readonly betweenPages: Effect.Effect<void>;
    }) {
      const maxBatchBytes = yield* ToolOutputImageStripBatchMaxBytes;
      let itemCount = 0;
      let eventCount = 0;
      let unreadableItemCount = 0;
      const done = (pruned: boolean) => ({ pruned, itemCount, eventCount, unreadableItemCount });
      const whileCold = whileFamilyCold(input.threadId, input.rootThreadId, input.idleBefore);
      if (
        !(yield* familyIsCold(input.threadId, input.rootThreadId, input.idleBefore).pipe(
          NodeSqliteClient.readOnly,
          NodeSqliteClient.inBackground,
        ))
      )
        return done(false);
      // Events appended after this read belong to new activity and stay as written.
      const [stream] = yield* sql<{ readonly last_sequence: number | null }>`
        SELECT MAX(sequence) AS last_sequence
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND stream_id = ${input.threadId}
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      const lastSequence = stream?.last_sequence ?? 0;

      // Track settled item IDs needing historical event reconciliation independently of whether
      // their current projection row is rewritten (e.g. replacement MCP App keeps its live output
      // while earlier ordinary tool events for the same ID are still evaluated and pruned).
      const reconcileEventItemIds = new Set<string>();
      let hadConflict = false;
      let ordinalCursor = Number.MIN_SAFE_INTEGER;
      let itemCursor = "";
      while (true) {
        const items = yield* sql<{
          readonly turn_item_id: string;
          readonly ordinal: number;
          readonly candidate: number;
          readonly payload_bytes: number;
        }>`
          SELECT
            turn_item_id,
            ordinal,
            CASE
              WHEN type IN ('command_execution', 'dynamic_tool')
                AND status IN ${sql.in(SETTLED_ITEM_STATUSES)}
                AND updated_at < ${input.idleBefore}
              THEN 1
              ELSE 0
            END AS candidate,
            CASE
              WHEN type IN ('command_execution', 'dynamic_tool')
                AND status IN ${sql.in(SETTLED_ITEM_STATUSES)}
                AND updated_at < ${input.idleBefore}
              THEN octet_length(payload_json)
              ELSE 0
            END AS payload_bytes
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${input.threadId}
            AND (ordinal, turn_item_id) > (${ordinalCursor}, ${itemCursor})
          ORDER BY ordinal, turn_item_id
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const candidateCursor = new CandidateCursor<string>(
          items
            .filter((row) => row.candidate === 1)
            .map((row) => ({ key: row.turn_item_id, estimatedBytes: row.payload_bytes })),
        );
        while (candidateCursor.hasMore) {
          const batch = yield* fetchNextBoundedRetentionProjectionBatch(
            candidateCursor,
            input.idleBefore,
            maxBatchBytes,
          );
          if (batch.length === 0) continue;
          const updates: Array<{
            readonly row: TurnItemPayloadColumnRow;
            readonly json: string;
          }> = [];
          for (const row of batch) {
            const pruned = yield* prunedProjectionRow(row);
            if (pruned === undefined) {
              unreadableItemCount += 1;
              reconcileEventItemIds.add(row.turn_item_id);
            } else if (pruned === null) {
              // Live projection keeps full output (e.g. MCP App); still inspect historical events
              // for this item ID independently so superseded ordinary tool events get pruned.
              reconcileEventItemIds.add(row.turn_item_id);
            } else if (pruned === row.payload_json) {
              reconcileEventItemIds.add(row.turn_item_id);
            } else {
              updates.push({ row, json: pruned });
            }
          }
          yield* Effect.yieldNow;
          if (updates.length > 0) {
            // Exact payload comparison guarantees a concurrent same-timestamp write is never overwritten.
            const updated = yield* whileCold(
              Effect.forEach(
                updates,
                ({ row, json }) => sql<{ readonly turn_item_id: string }>`
                  UPDATE orchestration_v2_projection_turn_items
                  SET payload_json = ${json}
                  WHERE turn_item_id = ${row.turn_item_id}
                    AND status = ${row.status}
                    AND updated_at = ${row.updated_at}
                    AND payload_json = ${row.payload_json}
                  RETURNING turn_item_id
                `,
              ),
            );
            if (Option.isNone(updated)) return done(false);
            const updatedIds = new Set(updated.value.flat().map((row) => row.turn_item_id));
            for (const id of updatedIds) {
              reconcileEventItemIds.add(id);
              itemCount += 1;
            }
            yield* Effect.yieldNow;
            const conflictedItemIds = updates
              .filter(({ row }) => !updatedIds.has(row.turn_item_id))
              .map(({ row }) => row.turn_item_id);
            if (conflictedItemIds.length > 0) {
              // Withhold the completion mark on any concurrent overwrite and still reconcile
              // pre-race events (<= lastSequence) so an output-less revision cannot leave them behind.
              hadConflict = true;
              for (const id of conflictedItemIds) reconcileEventItemIds.add(id);
            }
          }
        }
        const last = items.at(-1);
        if (last === undefined || items.length < PAGE_SIZE) break;
        ordinalCursor = last.ordinal;
        itemCursor = last.turn_item_id;
        yield* input.betweenPages;
      }

      let sequenceCursor = 0;
      while (reconcileEventItemIds.size > 0) {
        const events = yield* sql<{
          readonly sequence: number;
          readonly item_id: string | null;
          readonly unparsed_json: number;
          readonly payload_bytes: number;
        }>`
          SELECT
            sequence,
            CASE
              WHEN application_event_version = 2
                AND event_type = 'turn-item.updated'
                AND json_valid(payload_json)
                AND json_type(payload_json, '$.id') = 'text'
              THEN json_extract(payload_json, '$.id')
            END AS item_id,
            CASE
              WHEN application_event_version = 2
                AND event_type = 'turn-item.updated'
                AND NOT json_valid(payload_json)
              THEN 1
              ELSE 0
            END AS unparsed_json,
            CASE
              WHEN application_event_version = 2
                AND event_type = 'turn-item.updated'
              THEN octet_length(payload_json)
              ELSE 0
            END AS payload_bytes
          FROM orchestration_events
          WHERE aggregate_kind = 'thread'
            AND stream_id = ${input.threadId}
            AND sequence > ${sequenceCursor}
            AND sequence <= ${lastSequence}
          ORDER BY sequence
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const unparsedSequences = new Set(
          events.filter((event) => event.unparsed_json === 1).map((event) => event.sequence),
        );
        const matchedCursor = new CandidateCursor<number>(
          events
            .filter(
              (event) =>
                (typeof event.item_id === "string" && reconcileEventItemIds.has(event.item_id)) ||
                event.unparsed_json === 1,
            )
            .map((event) => ({ key: event.sequence, estimatedBytes: event.payload_bytes })),
        );
        while (matchedCursor.hasMore) {
          const batch = yield* fetchNextBoundedEventBatchBySequences(
            sql,
            matchedCursor,
            maxBatchBytes,
          );
          if (batch.length === 0) continue;
          const updates: Array<{
            readonly sequence: number;
            readonly originalJson: string;
            readonly json: string;
          }> = [];
          for (const event of batch) {
            if (unparsedSequences.has(event.sequence)) {
              const decoded = yield* Effect.result(decodeTurnItemPayload(event.payload_json));
              if (Result.isFailure(decoded)) {
                unreadableItemCount += 1;
                continue;
              }
              if (
                !reconcileEventItemIds.has(decoded.success.id) ||
                keepsFullOutput(decoded.success)
              ) {
                continue;
              }
              const pruned = yield* encodeTurnItemPayloadSafe(
                projectTurnItemForWire(decoded.success),
              );
              if (pruned === null) {
                unreadableItemCount += 1;
                continue;
              }
              if (pruned !== event.payload_json) {
                updates.push({
                  sequence: event.sequence,
                  originalJson: event.payload_json,
                  json: pruned,
                });
              }
              continue;
            }
            const pruned = yield* prunedItemPayload(event.payload_json);
            if (pruned === undefined) unreadableItemCount += 1;
            else if (pruned !== null && pruned !== event.payload_json) {
              updates.push({
                sequence: event.sequence,
                originalJson: event.payload_json,
                json: pruned,
              });
            }
          }
          yield* Effect.yieldNow;
          if (updates.length > 0) {
            // Revalidate event type, version, and original payload so concurrent purge tombstones stay intact.
            const written = yield* whileCold(
              Effect.forEach(
                updates,
                ({ sequence, originalJson, json }) => sql<{ readonly sequence: number }>`
                  UPDATE orchestration_events
                  SET payload_json = ${json}
                  WHERE sequence = ${sequence}
                    AND application_event_version = 2
                    AND event_type = 'turn-item.updated'
                    AND payload_json = ${originalJson}
                  RETURNING sequence
                `,
              ),
            );
            if (Option.isNone(written)) return done(false);
            const updatedSequences = new Set(written.value.flat().map((row) => row.sequence));
            eventCount += updatedSequences.size;
            yield* Effect.yieldNow;
            const missedCursor = new CandidateCursor<number>(
              updates
                .filter(({ sequence }) => !updatedSequences.has(sequence))
                .map(({ sequence }) => ({ key: sequence, estimatedBytes: null })),
            );
            while (missedCursor.hasMore) {
              const checkBatch = yield* fetchNextBoundedEventBatchBySequences(
                sql,
                missedCursor,
                maxBatchBytes,
              );
              if (checkBatch.length === 0) continue;
              for (const row of checkBatch) {
                const rechecked = yield* prunedItemPayload(row.payload_json);
                if (
                  rechecked === undefined ||
                  (rechecked !== null && rechecked !== row.payload_json)
                ) {
                  hadConflict = true;
                }
              }
            }
          }
        }
        const last = events.at(-1);
        if (last === undefined || events.length < PAGE_SIZE) break;
        sequenceCursor = last.sequence;
        yield* input.betweenPages;
      }

      if (hadConflict) return done(false);

      // Validate the captured stream boundary inside the serialized marking transaction so a late
      // same-timestamp write after page 1 can never hide raw output behind a completion mark.
      const marked = yield* whileCold(
        Effect.gen(function* () {
          const [boundary] = yield* sql<{
            readonly current_sequence: number;
            readonly current_updated_at: string | null;
          }>`
            SELECT
              COALESCE(
                (
                  SELECT MAX(sequence)
                  FROM orchestration_events
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = ${input.threadId}
                ),
                0
              ) AS current_sequence,
              (
                SELECT updated_at
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ${input.threadId}
              ) AS current_updated_at
          `;
          if (
            boundary === undefined ||
            boundary.current_sequence !== lastSequence ||
            boundary.current_updated_at !== input.updatedAt
          ) {
            return false;
          }
          yield* sql`
            INSERT INTO orchestration_v2_thread_output_retention (
              thread_id,
              pruned_through_updated_at
            )
            VALUES (${input.threadId}, ${input.updatedAt})
            ON CONFLICT(thread_id) DO UPDATE SET
              pruned_through_updated_at = excluded.pruned_through_updated_at
          `;
          return true;
        }),
      );
      return done(Option.isSome(marked) && marked.value);
    });

    const pruneColdThreadToolOutput = Effect.fn("ProjectionMaintenance.pruneColdThreadToolOutput")(
      function* (input: {
        readonly idleBefore: DateTime.Utc;
        readonly betweenPages?: Effect.Effect<void>;
      }) {
        const idleBefore = DateTime.formatIso(input.idleBefore);
        const betweenPages = input.betweenPages ?? Effect.void;
        let threadCount = 0;
        let itemCount = 0;
        let eventCount = 0;
        let unreadableItemCount = 0;
        let threadCursor = "";

        while (true) {
          // Every turn, item and message event moves the thread's updated_at.
          const threads = yield* sql<{
            readonly thread_id: string;
            readonly updated_at: string;
            readonly root_thread_id: string | null;
            readonly unparsed_json: number;
            readonly candidate: number;
          }>`
            WITH page AS (
              SELECT thread_id, updated_at, payload_json
              FROM orchestration_v2_projection_threads
              WHERE thread_id > ${threadCursor}
              ORDER BY thread_id
              LIMIT ${PAGE_SIZE}
            )
            SELECT
              page.thread_id,
              page.updated_at,
              CASE WHEN json_valid(page.payload_json)
                AND json_type(page.payload_json, '$.lineage.rootThreadId') = 'text'
                THEN json_extract(page.payload_json, '$.lineage.rootThreadId') END AS root_thread_id,
              CASE WHEN NOT json_valid(page.payload_json) THEN 1 ELSE 0 END AS unparsed_json,
              (
                page.updated_at < ${idleBefore}
                AND (
                  retention.pruned_through_updated_at IS NULL
                  OR retention.pruned_through_updated_at < page.updated_at
                )
              ) AS candidate
            FROM page
            LEFT JOIN orchestration_v2_thread_output_retention AS retention
              ON retention.thread_id = page.thread_id
            ORDER BY page.thread_id
          `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);

          for (const thread of threads) {
            if (thread.candidate !== 1) continue;
            const rootThreadId = yield* resolveRootThreadId(
              thread.thread_id,
              thread.root_thread_id,
              thread.unparsed_json,
            );
            if (rootThreadId === null) continue;
            const result = yield* pruneThreadToolOutput({
              threadId: thread.thread_id,
              rootThreadId,
              updatedAt: thread.updated_at,
              idleBefore,
              betweenPages,
            });
            if (result.pruned) threadCount += 1;
            itemCount += result.itemCount;
            eventCount += result.eventCount;
            unreadableItemCount += result.unreadableItemCount;
            yield* betweenPages;
          }

          const last = threads.at(-1);
          if (last === undefined || threads.length < PAGE_SIZE) break;
          threadCursor = last.thread_id;
          yield* betweenPages;
        }

        return { threadCount, itemCount, eventCount, unreadableItemCount };
      },
      reportDependencyHolds("prune cold thread tool output"),
      mapError("prune cold thread tool output"),
    );

    // Newest first, so the first event seen for an entity is the one its projection row holds.
    // Untraced: runs once per chat inside the pass span.
    const compactThreadHistory = Effect.fnUntraced(function* (input: {
      readonly threadId: string;
      readonly rootThreadId: string;
      readonly idleBefore: string;
      readonly betweenPages: Effect.Effect<void>;
    }) {
      let deletedEventCount = 0;
      const done = (compacted: boolean) => ({ compacted, deletedEventCount });
      const whileCold = whileFamilyCold(input.threadId, input.rootThreadId, input.idleBefore);
      if (
        !(yield* familyIsCold(input.threadId, input.rootThreadId, input.idleBefore).pipe(
          NodeSqliteClient.readOnly,
          NodeSqliteClient.inBackground,
        ))
      )
        return done(false);
      // Events appended after this read belong to new activity and stay as written.
      const [stream] = yield* sql<{ readonly last_sequence: number | null }>`
        SELECT MAX(sequence) AS last_sequence
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND stream_id = ${input.threadId}
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      const lastSequence = stream?.last_sequence ?? 0;
      // Commits with each delete, so a resume from a cursor before it gets a snapshot. Until the
      // pass finishes it covers only what was deleted, so a stopped chat stays a candidate.
      const mark = (throughSequence: number) => sql`
        INSERT INTO orchestration_v2_thread_history_compaction (
          thread_id,
          compacted_through_sequence
        )
        VALUES (${input.threadId}, ${throughSequence})
        ON CONFLICT(thread_id) DO UPDATE SET
          compacted_through_sequence = MAX(
            compacted_through_sequence,
            excluded.compacted_through_sequence
          )
      `;

      const maxBatchBytes = yield* ToolOutputImageStripBatchMaxBytes;
      const rewindCoordinator = makeRewindCoordinator(maxBatchBytes);
      const seen = new Set<string>();
      // Provider turns whose newest event has no token usage keep the newest one that has it.
      const missingTokenUsage = new Set<string>();
      let throughSequence = lastSequence;
      while (throughSequence > 0) {
        const rows = yield* sql<{
          readonly sequence: number;
          readonly event_type: string;
          readonly entity_id: unknown;
          readonly commanded: number;
          readonly has_token_usage: number;
        }>`
          SELECT
            sequence,
            event_type,
            CASE
              WHEN event_type IN ${sql.in(LATEST_ONLY_EVENT_TYPES)}
                AND json_valid(payload_json)
                AND (
                  event_type <> 'turn-item.updated'
                  OR json_extract(payload_json, '$.type') IS NOT 'subagent'
                )
                AND json_type(
                  payload_json,
                  CASE
                    WHEN event_type = 'provider-thread.pinned-instructions-set'
                    THEN '$.providerThreadId'
                    ELSE '$.id'
                  END
                ) = 'text'
              THEN json_extract(
                payload_json,
                CASE
                  WHEN event_type = 'provider-thread.pinned-instructions-set'
                  THEN '$.providerThreadId'
                  ELSE '$.id'
                END
              )
            END AS entity_id,
            command_id IS NOT NULL AS commanded,
            CASE
              WHEN event_type = 'provider-turn.updated' AND json_valid(payload_json)
              THEN json_type(payload_json, '$.tokenUsage') IS NOT NULL
              ELSE 0
            END AS has_token_usage
          FROM orchestration_events
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = ${input.threadId}
            AND sequence <= ${throughSequence}
          ORDER BY sequence DESC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const obsolete: number[] = [];
        for (const row of rows) {
          if (typeof row.entity_id !== "string") continue;
          const key = encodeEntityKey([row.event_type, input.threadId, row.entity_id]);
          if (!seen.has(key)) {
            seen.add(key);
            if (row.event_type === "provider-turn.updated" && row.has_token_usage !== 1) {
              missingTokenUsage.add(key);
            }
          } else if (row.has_token_usage === 1 && missingTokenUsage.has(key)) {
            missingTokenUsage.delete(key);
          } else if (row.commanded === 0) {
            // A duplicate command replays every event of its command, so commanded ones stay.
            obsolete.push(row.sequence);
          }
        }
        const rewindRowId =
          obsolete.length > 0 ? yield* rewindCoordinator.findMinRowIdForEvents(obsolete) : null;
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          const now = yield* DateTime.now;
          const deleted = yield* whileCold(
            (rewindRowId !== null
              ? rewindImageStripItemCursor(rewindRowId, now)
              : Effect.void
            ).pipe(
              Effect.andThen(
                sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`,
              ),
              Effect.andThen(mark(obsolete[0]!)),
            ),
          );
          if (Option.isNone(deleted)) return done(false);
          if (rewindRowId !== null) rewindCoordinator.noteRewind(rewindRowId);
          deletedEventCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        const last = rows.at(-1);
        if (last === undefined || rows.length < PAGE_SIZE) break;
        throughSequence = last.sequence - 1;
        yield* input.betweenPages;
      }

      return done(Option.isSome(yield* whileCold(mark(lastSequence))));
    });

    const compactColdThreadHistory = Effect.fn("ProjectionMaintenance.compactColdThreadHistory")(
      function* (input: {
        readonly idleBefore: DateTime.Utc;
        readonly betweenPages?: Effect.Effect<void>;
      }) {
        const idleBefore = DateTime.formatIso(input.idleBefore);
        const betweenPages = input.betweenPages ?? Effect.void;
        let threadCount = 0;
        let deletedEventCount = 0;
        let threadCursor = "";

        while (true) {
          // A compacted chat comes back once it has events past its mark.
          const threads = yield* sql<{
            readonly thread_id: string;
            readonly root_thread_id: string | null;
            readonly unparsed_json: number;
            readonly candidate: number;
          }>`
            WITH page AS (
              SELECT thread_id, updated_at, payload_json
              FROM orchestration_v2_projection_threads
              WHERE thread_id > ${threadCursor}
              ORDER BY thread_id
              LIMIT ${PAGE_SIZE}
            )
            SELECT
              page.thread_id,
              CASE WHEN json_valid(page.payload_json)
                AND json_type(page.payload_json, '$.lineage.rootThreadId') = 'text'
                THEN json_extract(page.payload_json, '$.lineage.rootThreadId') END AS root_thread_id,
              CASE WHEN NOT json_valid(page.payload_json) THEN 1 ELSE 0 END AS unparsed_json,
              (
                page.updated_at < ${idleBefore}
                AND COALESCE(history.compacted_through_sequence, 0) < (
                  SELECT COALESCE(MAX(event.sequence), 0)
                  FROM orchestration_events AS event
                  WHERE event.application_event_version = 2
                    AND event.aggregate_kind = 'thread'
                    AND event.stream_id = page.thread_id
                )
              ) AS candidate
            FROM page
            LEFT JOIN orchestration_v2_thread_history_compaction AS history
              ON history.thread_id = page.thread_id
            ORDER BY page.thread_id
          `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);

          for (const thread of threads) {
            if (thread.candidate !== 1) continue;
            const rootThreadId = yield* resolveRootThreadId(
              thread.thread_id,
              thread.root_thread_id,
              thread.unparsed_json,
            );
            if (rootThreadId === null) continue;
            const result = yield* compactThreadHistory({
              threadId: thread.thread_id,
              rootThreadId,
              idleBefore,
              betweenPages,
            });
            if (result.compacted) threadCount += 1;
            deletedEventCount += result.deletedEventCount;
            yield* betweenPages;
          }

          const last = threads.at(-1);
          if (last === undefined || threads.length < PAGE_SIZE) break;
          threadCursor = last.thread_id;
          yield* betweenPages;
        }

        return { threadCount, deletedEventCount };
      },
      reportDependencyHolds("compact cold thread history"),
      mapError("compact cold thread history"),
    );

    const applyProjectionRows = Effect.fnUntraced(function* (
      initialRows: ReadonlyArray<IndexedTurnItemPayloadRow>,
      maxBatchBytes: number,
    ) {
      let itemCount = 0;
      let unreadableItemCount = 0;
      let unresolvedConflict = false;
      let minConflictedRowId: number | null = null;
      const conflictedItemIds = new Set<string>();
      const strippedItemIds: Array<string> = [];

      const applyBatch = Effect.fnUntraced(function* (
        batchRows: ReadonlyArray<IndexedTurnItemPayloadRow>,
      ) {
        const updates: Array<{
          readonly row: IndexedTurnItemPayloadRow;
          readonly json: string;
        }> = [];
        for (const row of batchRows) {
          const stripped = yield* strippedProjectionRow(row);
          if (stripped === undefined) {
            unreadableItemCount += 1;
          } else if (stripped !== null) {
            updates.push({ row, json: stripped });
          }
        }
        yield* Effect.yieldNow;
        if (updates.length === 0) return [] as ReadonlyArray<string>;
        // Exact payload comparison guarantees a concurrent same-timestamp or equal-length write is never overwritten.
        const updated = yield* sql.withTransaction(
          Effect.forEach(
            updates,
            ({ row, json }) => sql<{ readonly turn_item_id: string }>`
              UPDATE orchestration_v2_projection_turn_items
              SET payload_json = ${json}
              WHERE turn_item_id = ${row.turn_item_id}
                AND status = ${row.status}
                AND updated_at = ${row.updated_at}
                AND payload_json = ${row.payload_json}
              RETURNING turn_item_id
            `,
          ),
        );
        const updatedSet = new Set(updated.flat().map((entry) => entry.turn_item_id));
        for (const id of updatedSet) strippedItemIds.push(id);
        itemCount += updatedSet.size;
        yield* Effect.yieldNow;
        return updates
          .filter(({ row }) => !updatedSet.has(row.turn_item_id))
          .map(({ row }) => row.turn_item_id);
      });

      const conflictedIds = yield* applyBatch(initialRows);
      if (conflictedIds.length > 0) {
        const stillConflictedIds: Array<string> = [];
        const retryCursor = new CandidateCursor<string>(
          conflictedIds.map((id) => ({ key: id, estimatedBytes: null })),
        );
        while (retryCursor.hasMore) {
          const batch = yield* fetchNextBoundedProjectionBatchByIds(
            sql,
            retryCursor,
            maxBatchBytes,
          );
          if (batch.length === 0) continue;
          const missed = yield* applyBatch(batch);
          for (const id of missed) stillConflictedIds.push(id);
        }
        const checkCursor = new CandidateCursor<string>(
          stillConflictedIds.map((id) => ({ key: id, estimatedBytes: null })),
        );
        while (checkCursor.hasMore) {
          const batch = yield* fetchNextBoundedProjectionBatchByIds(
            sql,
            checkCursor,
            maxBatchBytes,
          );
          if (batch.length === 0) continue;
          for (const row of batch) {
            const remaining = yield* strippedProjectionRow(row);
            if (remaining !== null && remaining !== undefined) {
              unresolvedConflict = true;
              conflictedItemIds.add(row.turn_item_id);
              minConflictedRowId =
                minConflictedRowId === null ? row.row_id : Math.min(minConflictedRowId, row.row_id);
            }
          }
        }
      }

      return {
        itemCount,
        unreadableItemCount,
        unresolvedConflict,
        conflictedItemIds,
        minConflictedRowId,
        strippedItemIds,
      };
    });

    const reconcileProjectionItemIds = Effect.fnUntraced(function* (
      itemIds: ReadonlyArray<string>,
      maxBatchBytes: number,
      betweenPages: Effect.Effect<void>,
    ) {
      let itemCount = 0;
      let unreadableItemCount = 0;
      let unresolvedConflict = false;
      let minConflictedRowId: number | null = null;
      const conflictedItemIds = new Set<string>();
      const cursor = new CandidateCursor<string>(
        itemIds.map((id) => ({ key: id, estimatedBytes: null })),
      );
      let batchIndex = 0;
      while (cursor.hasMore) {
        if (batchIndex > 0) yield* betweenPages;
        // Re-measure only the next prospective slice inside a fresh reader snapshot after each pause.
        const batch = yield* fetchNextBoundedProjectionBatchByIds(sql, cursor, maxBatchBytes);
        if (batch.length === 0) continue;
        const applied = yield* applyProjectionRows(batch, maxBatchBytes);
        itemCount += applied.itemCount;
        unreadableItemCount += applied.unreadableItemCount;
        if (applied.unresolvedConflict) unresolvedConflict = true;
        for (const id of applied.conflictedItemIds) conflictedItemIds.add(id);
        if (applied.minConflictedRowId !== null) {
          minConflictedRowId =
            minConflictedRowId === null
              ? applied.minConflictedRowId
              : Math.min(minConflictedRowId, applied.minConflictedRowId);
        }
        batchIndex += 1;
      }
      return {
        itemCount,
        unreadableItemCount,
        unresolvedConflict,
        conflictedItemIds,
        minConflictedRowId,
      };
    });

    const stripStoredToolOutputImageBytes = Effect.fn(
      "ProjectionMaintenance.stripStoredToolOutputImageBytes",
    )(function* (input?: {
      readonly betweenPages?: Effect.Effect<void>;
      readonly fullScan?: boolean;
    }) {
      const betweenPages = input?.betweenPages ?? Effect.void;
      const fullScan = input?.fullScan === true;
      const maxBatchBytes = yield* ToolOutputImageStripBatchMaxBytes;
      const now = yield* DateTime.now;
      const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            ${TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR},
            ${TOOL_OUTPUT_IMAGE_STRIP_EVENTS_CURSOR}
          )
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      const readCursor = (name: string) =>
        metadata.find((row) => row.projection_name === name)?.last_sequence;
      const [bounds] = yield* sql<{
        readonly max_item_row_id: number;
        readonly max_event_sequence: number;
      }>`
          SELECT
            COALESCE((SELECT MAX(rowid) FROM orchestration_v2_projection_turn_items), 0) AS max_item_row_id,
            COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS max_event_sequence
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      const maxItemRowId = bounds?.max_item_row_id ?? 0;
      const maxEventSequence = bounds?.max_event_sequence ?? 0;

      let itemCount = 0;
      let eventCount = 0;
      let unreadableItemCount = 0;
      const strippedItemIdsThisPass = new Set<string>();

      const savedItemCursor = readCursor(TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR);
      // Clamp rather than resetting to 0 when deletes or VACUUM lower MAX(rowid); reused rowids,
      // conflicts, and pruned events rewind this cursor durably or reconcile via the event scan.
      let itemCursor =
        fullScan || savedItemCursor === undefined ? 0 : Math.min(savedItemCursor, maxItemRowId);
      let itemWindowsSinceSave = 0;
      let itemConflictBlocked = false;
      while (itemCursor < maxItemRowId) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly candidate: number;
          readonly payload_bytes: number;
        }>`
            SELECT
              rowid AS row_id,
              CASE
                WHEN type = 'dynamic_tool' AND ${sql.literal(hasRawImageBodyCandidateSql())} THEN 1
                ELSE 0
              END AS candidate,
              CASE
                WHEN type = 'dynamic_tool' AND ${sql.literal(hasRawImageBodyCandidateSql())}
                THEN octet_length(payload_json)
                ELSE 0
              END AS payload_bytes
            FROM orchestration_v2_projection_turn_items
            WHERE rowid > ${itemCursor}
              AND rowid <= ${maxItemRowId}
            ORDER BY rowid ASC
            LIMIT ${IMAGE_STRIP_SCAN_WINDOW}
          `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const last = rows.at(-1);
        if (last === undefined) break;
        const itemCandidateCursor = new CandidateCursor<number>(
          rows
            .filter((row) => row.candidate === 1)
            .map((row) => ({ key: row.row_id, estimatedBytes: row.payload_bytes })),
        );
        const hadCandidates = itemCandidateCursor.hasMore;
        let windowUpdated = false;
        let windowConflict = false;
        let windowMinConflictedRowId: number | null = null;
        while (itemCandidateCursor.hasMore) {
          const batch = yield* fetchNextBoundedProjectionBatchByRowIds(
            sql,
            itemCandidateCursor,
            maxBatchBytes,
          );
          if (batch.length === 0) continue;
          const applied = yield* applyProjectionRows(batch, maxBatchBytes);
          itemCount += applied.itemCount;
          unreadableItemCount += applied.unreadableItemCount;
          for (const id of applied.strippedItemIds) strippedItemIdsThisPass.add(id);
          if (applied.itemCount > 0) windowUpdated = true;
          if (applied.unresolvedConflict) {
            windowConflict = true;
            if (applied.minConflictedRowId !== null) {
              windowMinConflictedRowId =
                windowMinConflictedRowId === null
                  ? applied.minConflictedRowId
                  : Math.min(windowMinConflictedRowId, applied.minConflictedRowId);
            }
          }
          yield* betweenPages;
        }
        if (windowConflict) {
          if (windowMinConflictedRowId !== null) {
            yield* rewindImageStripItemCursor(windowMinConflictedRowId, now);
          }
          itemConflictBlocked = true;
          break;
        }
        itemCursor = last.row_id;
        itemWindowsSinceSave += 1;
        if (windowUpdated || itemWindowsSinceSave >= IMAGE_STRIP_CURSOR_SAVE_WINDOWS) {
          yield* writeMetadata(TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR, itemCursor, now);
          itemWindowsSinceSave = 0;
        }
        if (!hadCandidates) yield* betweenPages;
        if (rows.length < IMAGE_STRIP_SCAN_WINDOW) break;
      }
      if (!itemConflictBlocked && (fullScan || savedItemCursor !== maxItemRowId)) {
        yield* writeMetadata(TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR, maxItemRowId, now);
      }

      const savedEventCursor = readCursor(TOOL_OUTPUT_IMAGE_STRIP_EVENTS_CURSOR);
      let eventCursor =
        fullScan || savedEventCursor === undefined
          ? 0
          : Math.min(savedEventCursor, maxEventSequence);
      let eventWindowsSinceSave = 0;
      let eventConflictBlocked = false;
      while (eventCursor < maxEventSequence) {
        const rows = yield* sql<{
          readonly sequence: number;
          readonly candidate: number;
          readonly payload_bytes: number;
        }>`
            SELECT
              sequence,
              CASE
                WHEN application_event_version = 2
                  AND event_type = 'turn-item.updated'
                  AND ${sql.literal(hasDynamicToolEventCandidateSql())}
                THEN 1
                ELSE 0
              END AS candidate,
              CASE
                WHEN application_event_version = 2
                  AND event_type = 'turn-item.updated'
                  AND ${sql.literal(hasDynamicToolEventCandidateSql())}
                THEN octet_length(payload_json)
                ELSE 0
              END AS payload_bytes
            FROM orchestration_events
            WHERE sequence > ${eventCursor}
              AND sequence <= ${maxEventSequence}
            ORDER BY sequence ASC
            LIMIT ${IMAGE_STRIP_SCAN_WINDOW}
          `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        const last = rows.at(-1);
        if (last === undefined) break;
        const eventCandidateCursor = new CandidateCursor<number>(
          rows
            .filter((row) => row.candidate === 1)
            .map((row) => ({ key: row.sequence, estimatedBytes: row.payload_bytes })),
        );
        const hadCandidates = eventCandidateCursor.hasMore;
        let windowUpdated = false;
        let windowConflict = false;
        while (eventCandidateCursor.hasMore) {
          const batch = yield* fetchNextBoundedEventBatchBySequences(
            sql,
            eventCandidateCursor,
            maxBatchBytes,
          );
          if (batch.length === 0) continue;
          const updates: Array<{
            readonly sequence: number;
            readonly itemId: string;
            readonly originalJson: string;
            readonly json: string;
          }> = [];
          const reconcileIds = new Set<string>();
          for (const event of batch) {
            const stripped = yield* strippedEventPayload(event.payload_json);
            if (stripped === undefined) {
              unreadableItemCount += 1;
            } else if (stripped.json !== null && stripped.json !== event.payload_json) {
              updates.push({
                sequence: event.sequence,
                itemId: stripped.itemId,
                originalJson: event.payload_json,
                json: stripped.json,
              });
              if (!strippedItemIdsThisPass.has(stripped.itemId)) {
                reconcileIds.add(stripped.itemId);
              }
            }
          }
          yield* Effect.yieldNow;

          // Reconcile projections BEFORE committing event rewrites so an interruption or
          // repeated projection conflict can never strip an event while leaving raw projection bytes.
          let conflictedProjectionIds: ReadonlySet<string> = new Set();
          if (reconcileIds.size > 0) {
            const reconciled = yield* reconcileProjectionItemIds(
              Array.from(reconcileIds),
              maxBatchBytes,
              betweenPages,
            );
            itemCount += reconciled.itemCount;
            unreadableItemCount += reconciled.unreadableItemCount;
            if (reconciled.itemCount > 0) windowUpdated = true;
            if (reconciled.unresolvedConflict) {
              windowConflict = true;
              conflictedProjectionIds = reconciled.conflictedItemIds;
              if (reconciled.minConflictedRowId !== null) {
                yield* rewindImageStripItemCursor(reconciled.minConflictedRowId, now);
              }
            }
            for (const id of reconcileIds) {
              if (!reconciled.conflictedItemIds.has(id)) {
                strippedItemIdsThisPass.add(id);
              }
            }
          }

          const readyUpdates =
            conflictedProjectionIds.size === 0
              ? updates
              : updates.filter((entry) => !conflictedProjectionIds.has(entry.itemId));
          if (readyUpdates.length > 0) {
            // Revalidate event type, version, and original payload so a concurrent purge tombstone is never corrupted.
            const updated = yield* sql.withTransaction(
              Effect.forEach(
                readyUpdates,
                ({ sequence, originalJson, json }) => sql<{ readonly sequence: number }>`
                    UPDATE orchestration_events
                    SET payload_json = ${json}
                    WHERE sequence = ${sequence}
                      AND application_event_version = 2
                      AND event_type = 'turn-item.updated'
                      AND payload_json = ${originalJson}
                    RETURNING sequence
                  `,
              ),
            );
            const updatedSet = new Set(updated.flat().map((entry) => entry.sequence));
            eventCount += updatedSet.size;
            if (updatedSet.size > 0) windowUpdated = true;
            yield* Effect.yieldNow;

            const missedEventCursor = new CandidateCursor<number>(
              readyUpdates
                .filter(({ sequence }) => !updatedSet.has(sequence))
                .map(({ sequence }) => ({ key: sequence, estimatedBytes: null })),
            );
            while (missedEventCursor.hasMore) {
              // Confirm missed rows were deleted or converted to tombstones rather than left unstripped.
              const checkBatch = yield* fetchNextBoundedEventBatchBySequences(
                sql,
                missedEventCursor,
                maxBatchBytes,
              );
              if (checkBatch.length === 0) continue;
              for (const row of checkBatch) {
                const rechecked = yield* strippedEventPayload(row.payload_json);
                if (rechecked !== undefined && rechecked.json !== null) {
                  windowConflict = true;
                }
              }
            }
          }
          // Guarantee background pacing after every event batch even when no projection rows matched.
          yield* betweenPages;
        }
        if (windowConflict) {
          eventConflictBlocked = true;
          break;
        }
        eventCursor = last.sequence;
        eventWindowsSinceSave += 1;
        if (windowUpdated || eventWindowsSinceSave >= IMAGE_STRIP_CURSOR_SAVE_WINDOWS) {
          yield* writeMetadata(TOOL_OUTPUT_IMAGE_STRIP_EVENTS_CURSOR, eventCursor, now);
          eventWindowsSinceSave = 0;
        }
        if (!hadCandidates) yield* betweenPages;
        if (rows.length < IMAGE_STRIP_SCAN_WINDOW) break;
      }
      if (!eventConflictBlocked && (fullScan || savedEventCursor !== maxEventSequence)) {
        yield* writeMetadata(TOOL_OUTPUT_IMAGE_STRIP_EVENTS_CURSOR, maxEventSequence, now);
      }

      return { itemCount, eventCount, unreadableItemCount };
    }, mapError("strip stored tool output image bytes"));

    return ProjectionMaintenanceV2.of({
      pruneColdThreadToolOutput,
      pruneEventStore,
      purgeDeletedThread,
      compactColdThreadHistory,
      stripStoredToolOutputImageBytes,
    });
  }),
);
