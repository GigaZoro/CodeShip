import { failureRetention } from "../failures/ledger.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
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

// Slices only the next prospective batch (1..IMAGE_STRIP_BATCH_SIZE) from window estimates so
// dense batches re-measure only their next slice in linear O(N) time instead of rescanning all remaining rows.
function takeProspectivePrefix<K>(
  candidates: ReadonlyArray<CandidateEstimate<K>>,
  maxCount: number,
  maxBytes: number,
): {
  readonly prospective: Array<CandidateEstimate<K>>;
  readonly tail: Array<CandidateEstimate<K>>;
} {
  const prospective: Array<CandidateEstimate<K>> = [];
  let currentBytes = 0;
  let index = 0;
  for (; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const estimated = candidate.estimatedBytes ?? 0;
    if (
      prospective.length > 0 &&
      (prospective.length >= maxCount || currentBytes + estimated > maxBytes)
    ) {
      break;
    }
    prospective.push(candidate);
    currentBytes += estimated;
  }
  return { prospective, tail: candidates.slice(index) };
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
const encodeTurnItemPayload = Schema.encodeEffect(TurnItemPayload);

// Untraced: runs once per candidate event. Undefined when unreadable, json: null when unchanged.
const strippedEventPayload = Effect.fnUntraced(function* (payloadJson: string) {
  const decoded = yield* Effect.result(decodeTurnItemPayload(payloadJson));
  if (Result.isFailure(decoded)) return undefined;
  const stripped = stripUnservedToolOutputImageBytes(decoded.success);
  if (stripped === decoded.success) return { itemId: decoded.success.id, json: null };
  return {
    itemId: decoded.success.id,
    json: yield* encodeTurnItemPayload(stripped),
  };
});

// Untraced: runs once per candidate projection row. Undefined when unreadable, null when unchanged.
const strippedProjectionRow = Effect.fnUntraced(function* (row: TurnItemPayloadColumnRow) {
  const hydrated = hydrateTurnItemPayloadObject(row);
  if (hydrated === null) return undefined;
  const decoded = yield* Effect.result(decodeTurnItemUnknown(hydrated));
  if (Result.isFailure(decoded)) return undefined;
  const stripped = stripUnservedToolOutputImageBytes(decoded.success);
  if (stripped === decoded.success) return null;
  const encoded = yield* encodeTurnItemPayload(stripped);
  const stored = stripTurnItemPayloadColumns(encoded);
  return stored === row.payload_json ? null : stored;
});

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

// Shared short-snapshot bounded readers: re-measure only the next prospective slice via lightweight
// `octet_length(payload_json)` (no repeated `LIKE`/`json_valid`) and fetch payloads inside one snapshot.
const fetchNextBoundedProjectionBatchByRowIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  candidates: ReadonlyArray<CandidateEstimate<number>>,
  maxBatchBytes: number,
) {
  if (candidates.length === 0) {
    return {
      rows: [] as ReadonlyArray<IndexedTurnItemPayloadRow>,
      remaining: [] as Array<CandidateEstimate<number>>,
    };
  }
  const { prospective, tail } = takeProspectivePrefix(
    candidates,
    IMAGE_STRIP_BATCH_SIZE,
    maxBatchBytes,
  );
  const prospectiveRowIds = prospective.map((entry) => entry.key);
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const sizes = yield* sql<{
          readonly row_id: number;
          readonly payload_bytes: number;
        }>`
          SELECT rowid AS row_id, octet_length(payload_json) AS payload_bytes
          FROM orchestration_v2_projection_turn_items
          WHERE rowid IN ${sql.in(prospectiveRowIds)}
            AND type = 'dynamic_tool'
          ORDER BY rowid ASC
        `;
        if (sizes.length === 0) {
          return {
            rows: [] as ReadonlyArray<IndexedTurnItemPayloadRow>,
            remaining: tail,
          };
        }
        const { batch, remaining: deferred } = takeNextBoundedBatch(
          sizes.map((row) => ({ key: row.row_id, payloadBytes: row.payload_bytes })),
          IMAGE_STRIP_BATCH_SIZE,
          maxBatchBytes,
        );
        const rows = yield* sql<IndexedTurnItemPayloadRow>`
          SELECT
            rowid AS row_id,
            ${sql.literal(TURN_ITEM_PAYLOAD_COLUMN_SELECT)}
          FROM orchestration_v2_projection_turn_items
          WHERE rowid IN ${sql.in(batch.map((entry) => entry.key))}
          ORDER BY rowid ASC
        `;
        return {
          rows,
          remaining: [
            ...deferred.map((entry) => ({ key: entry.key, estimatedBytes: entry.payloadBytes })),
            ...tail,
          ],
        };
      }),
    )
    .pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
});

const fetchNextBoundedProjectionBatchByIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  candidates: ReadonlyArray<CandidateEstimate<string>>,
  maxBatchBytes: number,
) {
  if (candidates.length === 0) {
    return {
      rows: [] as ReadonlyArray<IndexedTurnItemPayloadRow>,
      remaining: [] as Array<CandidateEstimate<string>>,
    };
  }
  const { prospective, tail } = takeProspectivePrefix(
    candidates,
    IMAGE_STRIP_BATCH_SIZE,
    maxBatchBytes,
  );
  const prospectiveIds = prospective.map((entry) => entry.key);
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const sizes = yield* sql<{
          readonly turn_item_id: string;
          readonly payload_bytes: number;
        }>`
          SELECT turn_item_id, octet_length(payload_json) AS payload_bytes
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id IN ${sql.in(prospectiveIds)}
            AND type = 'dynamic_tool'
          ORDER BY rowid ASC
        `;
        if (sizes.length === 0) {
          return {
            rows: [] as ReadonlyArray<IndexedTurnItemPayloadRow>,
            remaining: tail,
          };
        }
        const { batch, remaining: deferred } = takeNextBoundedBatch(
          sizes.map((row) => ({ key: row.turn_item_id, payloadBytes: row.payload_bytes })),
          IMAGE_STRIP_BATCH_SIZE,
          maxBatchBytes,
        );
        const rows = yield* sql<IndexedTurnItemPayloadRow>`
          SELECT
            rowid AS row_id,
            ${sql.literal(TURN_ITEM_PAYLOAD_COLUMN_SELECT)}
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id IN ${sql.in(batch.map((entry) => entry.key))}
          ORDER BY rowid ASC
        `;
        return {
          rows,
          remaining: [
            ...deferred.map((entry) => ({ key: entry.key, estimatedBytes: entry.payloadBytes })),
            ...tail,
          ],
        };
      }),
    )
    .pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
});

const fetchNextBoundedEventBatchBySequences = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  candidates: ReadonlyArray<CandidateEstimate<number>>,
  maxBatchBytes: number,
) {
  if (candidates.length === 0) {
    return {
      rows: [] as ReadonlyArray<{ readonly sequence: number; readonly payload_json: string }>,
      remaining: [] as Array<CandidateEstimate<number>>,
    };
  }
  const { prospective, tail } = takeProspectivePrefix(
    candidates,
    IMAGE_STRIP_BATCH_SIZE,
    maxBatchBytes,
  );
  const prospectiveSequences = prospective.map((entry) => entry.key);
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const sizes = yield* sql<{
          readonly sequence: number;
          readonly payload_bytes: number;
        }>`
          SELECT sequence, octet_length(payload_json) AS payload_bytes
          FROM orchestration_events
          WHERE sequence IN ${sql.in(prospectiveSequences)}
            AND application_event_version = 2
            AND event_type = 'turn-item.updated'
          ORDER BY sequence ASC
        `;
        if (sizes.length === 0) {
          return {
            rows: [] as ReadonlyArray<{
              readonly sequence: number;
              readonly payload_json: string;
            }>,
            remaining: tail,
          };
        }
        const { batch, remaining: deferred } = takeNextBoundedBatch(
          sizes.map((row) => ({ key: row.sequence, payloadBytes: row.payload_bytes })),
          IMAGE_STRIP_BATCH_SIZE,
          maxBatchBytes,
        );
        const rows = yield* sql<{
          readonly sequence: number;
          readonly payload_json: string;
        }>`
          SELECT sequence, payload_json
          FROM orchestration_events
          WHERE sequence IN ${sql.in(batch.map((entry) => entry.key))}
            AND application_event_version = 2
            AND event_type = 'turn-item.updated'
          ORDER BY sequence ASC
        `;
        return {
          rows,
          remaining: [
            ...deferred.map((entry) => ({ key: entry.key, estimatedBytes: entry.payloadBytes })),
            ...tail,
          ],
        };
      }),
    )
    .pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
});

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
    let remaining: ReadonlyArray<CandidateEstimate<number>> = rows
      .filter((row) => row.candidate === 1)
      .map((row) => ({ key: row.row_id, estimatedBytes: row.payload_bytes }));
    while (remaining.length > 0) {
      const next = yield* fetchNextBoundedProjectionBatchByRowIds(sql, remaining, maxBatchBytes);
      remaining = next.remaining;
      if (next.rows.length === 0) continue;
      for (const row of next.rows) {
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
    let remaining: ReadonlyArray<CandidateEstimate<number>> = rows
      .filter((row) => row.candidate === 1)
      .map((row) => ({ key: row.sequence, estimatedBytes: row.payload_bytes }));
    while (remaining.length > 0) {
      const next = yield* fetchNextBoundedEventBatchBySequences(sql, remaining, maxBatchBytes);
      remaining = next.remaining;
      if (next.rows.length === 0) continue;
      for (const event of next.rows) {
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

    const findMinImageStripItemRowIdForEvents = Effect.fnUntraced(function* (
      sequences: ReadonlyArray<number>,
      maxBatchBytes: number,
    ) {
      if (sequences.length === 0) return null;
      const [cursorRow] = yield* sql<{ readonly last_sequence: number }>`
        SELECT last_sequence
        FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${TOOL_OUTPUT_IMAGE_STRIP_ITEMS_CURSOR}
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      const savedCursor = cursorRow?.last_sequence;
      if (savedCursor === undefined || savedCursor <= 0) return null;

      const candidates = yield* sql<{
        readonly row_id: number;
        readonly payload_bytes: number;
      }>`
        SELECT DISTINCT row_id, payload_bytes
        FROM (
          SELECT p.rowid AS row_id, octet_length(p.payload_json) AS payload_bytes
          FROM orchestration_events AS e
          JOIN orchestration_v2_projection_turn_items AS p
            ON p.turn_item_id = CASE
              WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json, '$.id')
            END
          WHERE e.sequence IN ${sql.in(sequences)}
            AND e.application_event_version = 2
            AND e.event_type = 'turn-item.updated'
            AND json_valid(e.payload_json)
            AND p.rowid <= ${savedCursor}
            AND p.type = 'dynamic_tool'
            AND ${sql.literal(hasRawImageBodyCandidateSql("p"))}
          UNION ALL
          SELECT p.rowid AS row_id, octet_length(p.payload_json) AS payload_bytes
          FROM orchestration_events AS e
          JOIN orchestration_v2_projection_turn_items AS p
            ON p.thread_id = e.stream_id
          WHERE e.sequence IN ${sql.in(sequences)}
            AND e.application_event_version = 2
            AND e.event_type = 'turn-item.updated'
            AND NOT json_valid(e.payload_json)
            AND p.rowid <= ${savedCursor}
            AND p.type = 'dynamic_tool'
            AND ${sql.literal(hasRawImageBodyCandidateSql("p"))}
        )
        ORDER BY row_id ASC
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      if (candidates.length === 0) return null;

      let remaining: ReadonlyArray<CandidateEstimate<number>> = candidates.map((entry) => ({
        key: entry.row_id,
        estimatedBytes: entry.payload_bytes,
      }));
      // Confirm actual strippable image content via JS before durably rewinding the cursor so
      // clean rows with unrelated matching keys (e.g. metadata.data) never trigger false rewinds.
      while (remaining.length > 0) {
        const next = yield* fetchNextBoundedProjectionBatchByRowIds(sql, remaining, maxBatchBytes);
        remaining = next.remaining;
        if (next.rows.length === 0) continue;
        for (const row of next.rows) {
          const stripped = yield* strippedProjectionRow(row);
          if (stripped !== undefined && stripped !== null) {
            return row.row_id;
          }
        }
      }
      return null;
    });

    // Collects anchors whose prompt later rows borrow through promptSequence.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{ readonly prompt_sequence: number }>`
          SELECT CASE
            WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.promptSequence')
          END AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND CASE
              WHEN json_valid(payload_json) THEN json_type(payload_json, '$.promptSequence')
            END = 'integer'
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
        for (const row of rows) referenced.add(row.prompt_sequence);
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      now: DateTime.Utc,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = yield* readPromptReferences(throughSequence, head, betweenPages);
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      const keptHeadReferences = yield* sql<{ readonly prompt_sequence: number }>`
        SELECT CASE
          WHEN json_valid(event.payload_json)
          THEN json_extract(event.payload_json, '$.promptSequence')
        END AS prompt_sequence
        FROM (
          SELECT MAX(sequence) AS sequence FROM orchestration_events
          GROUP BY aggregate_kind, stream_id
        ) AS heads
        JOIN orchestration_events AS event ON event.sequence = heads.sequence
        WHERE heads.sequence <= ${throughSequence}
          AND event.event_type IN ('subagent.updated', 'turn-item.updated')
          AND CASE
            WHEN json_valid(event.payload_json)
            THEN json_type(event.payload_json, '$.promptSequence')
          END = 'integer'
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      for (const row of keptHeadReferences) referenced.add(row.prompt_sequence);
      yield* betweenPages;
      let referencesThrough = head;
      let deleted = 0;
      let cursor = 0;
      const maxBatchBytes = yield* ToolOutputImageStripBatchMaxBytes;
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
          candidates.length > 0
            ? yield* findMinImageStripItemRowIdForEvents(candidates, maxBatchBytes)
            : null;
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              const appended = yield* sql<{
                readonly sequence: number;
                readonly prompt_sequence: number | null;
              }>`
                SELECT
                  sequence,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                      AND json_valid(payload_json)
                    THEN CASE
                      WHEN json_type(payload_json, '$.promptSequence') = 'integer'
                      THEN json_extract(payload_json, '$.promptSequence')
                    END
                  END AS prompt_sequence
                FROM orchestration_events
                WHERE sequence > ${referencesThrough}
              `;
              for (const row of appended) {
                if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                referencesThrough = Math.max(referencesThrough, row.sequence);
              }
              const obsolete = candidates.filter((sequence) => !referenced.has(sequence));
              if (obsolete.length === 0) return 0;
              if (rewindRowId !== null) {
                yield* rewindImageStripItemCursor(rewindRowId, now);
              }
              yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
              return obsolete.length;
            }),
          );
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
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

    // Sources read by live run forks or pending merge-backs, including their ancestors.
    const referencedSources = sql`referenced_sources(thread_id) AS (
        SELECT CASE WHEN json_valid(fork.payload_json)
          THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
        FROM orchestration_v2_projection_threads AS fork
        WHERE fork.deleted_at IS NULL
          AND CASE WHEN json_valid(fork.payload_json)
            THEN json_extract(fork.payload_json, '$.forkedFrom.type') END = 'run'
        UNION
        SELECT transfer.source_thread_id
        FROM orchestration_v2_projection_context_transfers AS transfer
        JOIN orchestration_v2_projection_threads AS target
          ON target.thread_id = transfer.target_thread_id
        WHERE transfer.type = 'merge_back' AND transfer.status = 'pending'
          AND target.deleted_at IS NULL
        UNION
        SELECT CASE WHEN json_valid(fork.payload_json)
          THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
        FROM referenced_sources
        JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = referenced_sources.thread_id
        WHERE CASE WHEN json_valid(fork.payload_json)
          THEN json_extract(fork.payload_json, '$.forkedFrom.type') END = 'run'
      )`;

    // A run fork shows its source's history without copying it, through any chain of forks, and a
    // pending merge-back still reads its source. Such a deleted thread keeps its content until
    // every live thread that shows it is deleted too.
    const purgeableThreads = (deletedThreadId: ThreadId | undefined) =>
      sql<{
        readonly thread_id: string;
      }>`
      WITH RECURSIVE ${referencedSources},
      candidate(thread_id) AS (${
        deletedThreadId === undefined
          ? sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL`
          : // Deleting a fork can release the deleted sources it was the last to show.
            sql`
              SELECT ${deletedThreadId}
              UNION
              SELECT CASE WHEN json_valid(fork.payload_json)
                THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
              FROM candidate
              JOIN orchestration_v2_projection_threads AS fork
                ON fork.thread_id = candidate.thread_id
              WHERE CASE WHEN json_valid(fork.payload_json)
                THEN json_extract(fork.payload_json, '$.forkedFrom.type') END = 'run'
            `
      })
      SELECT thread.thread_id
      FROM candidate
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = candidate.thread_id
      WHERE thread.deleted_at IS NOT NULL
        AND thread.thread_id NOT IN (SELECT thread_id FROM referenced_sources WHERE thread_id IS NOT NULL)
        -- Earlier effects still read the thread; a later purge or sweep takes it.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id
            AND effect.status IN ('pending', 'running')
            -- Title generation has its own lane and needs nothing the purge removes.
            AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
        )
        -- A live parent settles its delegated task from this child's runs.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = thread.thread_id
            AND task.status IN ('idle', 'pending', 'running', 'waiting')
            AND parent.deleted_at IS NULL
        )
        -- The delete's own purge always runs; the sweep only takes threads with something left.
        AND ${
          deletedThreadId !== undefined
            ? sql`1 = 1`
            : sql.or([
                sql`thread.title <> ${DELETED_THREAD_TITLE}`,
                // A thread renamed to the placeholder still has its first title in thread.created.
                sql`EXISTS (
            SELECT 1 FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = thread.thread_id
              AND event_type IN ('thread.created', 'thread.deleted')
              AND CASE WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.title') IS NOT ${DELETED_THREAD_TITLE}
                ELSE 0 END
          )`,
                sql`CASE WHEN json_valid(thread.payload_json)
                  THEN json_type(thread.payload_json, '$.guestShare') IS NOT NULL
                  ELSE 0 END`,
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
                // The purge deletes settled requests and clears a failed one's error.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_v2_effect_outbox AS effect
                  WHERE effect.thread_id = thread.thread_id
                    AND effect.effect_type <> 'thread-content.purge'
                    AND (
                      effect.status IN ('succeeded', 'cancelled')
                      OR (effect.status = 'failed' AND effect.last_error IS NOT NULL)
                    )
                )`,
                ...DELETED_THREAD_CONTENT_TABLES.map(
                  (table) =>
                    sql`EXISTS (SELECT 1 FROM ${sql(table)} WHERE thread_id = thread.thread_id)`,
                ),
              ])
        }
    `.pipe(NodeSqliteClient.readOnly);

    const purgeThreads = Effect.fnUntraced(function* (
      deletedThreadId: ThreadId | undefined,
      betweenPages: Effect.Effect<void>,
    ) {
      const threads = yield* purgeableThreads(deletedThreadId);
      const now = DateTime.formatIso(yield* DateTime.now);
      let purged = 0;
      // Each statement commits on its own, so a huge thread never holds the writer for long.
      const drain = Effect.fnUntraced(function* (
        deleteBatch: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
      ) {
        for (;;) {
          const rows = yield* deleteBatch;
          purged += rows.length;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (rows.length < PURGE_BATCH_SIZE) return;
        }
      });
      for (const { thread_id: threadId } of threads) {
        // A crash can erase messages but leave the cleanup effects, so the decision is saved
        // before the first deletion. Retries never promote it once usage or settled effects
        // have disappeared.
        yield* sql`
          INSERT INTO worktree_unused_side_chats (
            thread_id, command_id, purge_effect_id, deleted_at, project_id, worktree_path,
            branch, root_thread_id, parent_thread_id, state
          )
          SELECT t.thread_id, p.command_id, p.effect_id, t.deleted_at, t.project_id,
            CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.worktreePath') END,
            CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.branch') END,
            CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END,
            CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END,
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
              AND json_extract(t.payload_json, '$.lineage.rootThreadId') IS NOT NULL
              AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
              AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
              AND json_extract(t.payload_json, '$.branch') IS NOT NULL
            ) ELSE 0 END
          ON CONFLICT(thread_id) DO NOTHING
        `;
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
        const tombstone = sql`(
          SELECT CASE WHEN json_valid(payload_json)
            THEN json_remove(json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}), '$.guestShare')
            ELSE payload_json
          END
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        )`;
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = CASE WHEN json_valid(payload_json)
            THEN json_remove(
              json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}),
              '$.guestShare'
            )
            ELSE payload_json
          END
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = ${threadId}
            AND event_type IN ('thread.created', 'thread.deleted')
        `;
        // The head row only holds the stream's position, so any other head becomes the tombstone.
        // First, so the head never borrows a prompt from an anchor already deleted below.
        yield* sql`
          UPDATE orchestration_events
          SET event_type = 'thread.deleted', payload_json = ${tombstone}, metadata_json = '{}'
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
        for (const table of DELETED_THREAD_CONTENT_TABLES) {
          yield* drain(sql`
            DELETE FROM ${sql(table)}
            WHERE rowid IN (
              SELECT rowid FROM ${sql(table)} WHERE thread_id = ${threadId} LIMIT ${PURGE_BATCH_SIZE}
            )
            RETURNING 1 AS purged
          `);
        }
        // Keep only what the pruner keeps for any stream: replay still delivers the deletion.
        yield* drain(sql`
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
        // Settled requests can hold answers, feedback, and titles. A failed one stays as the
        // marker that keeps a deleted thread's worktree, so only its text goes.
        yield* sql`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND status IN ('succeeded', 'cancelled')
        `;
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET payload_json = CASE
            WHEN NOT json_valid(payload_json) THEN payload_json
            WHEN json_type(payload_json, '$.title') = 'text'
              THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
            ELSE json_remove(payload_json, '$.feedback', '$.answers')
          END,
            last_error = NULL
          WHERE thread_id = ${threadId} AND status = 'failed'
        `;
        // Its v1 events then go with the imported-history prune, and no import refills it.
        yield* sql`
          UPDATE orchestration_v2_legacy_imports
          SET transcript_imported_at = ${now}
          WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL
        `;
        // Last, because the new title is what marks the purge as done.
        yield* sql`
          UPDATE projection_threads SET title = ${DELETED_THREAD_TITLE} WHERE thread_id = ${threadId}
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET title = ${DELETED_THREAD_TITLE}, payload_json = ${tombstone}
          WHERE thread_id = ${threadId}
        `;
      }
      return purged;
    });

    const purgeDeletedThread: ProjectionMaintenanceV2Shape["purgeDeletedThread"] = (threadId) =>
      purgeThreads(threadId, Effect.void).pipe(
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

    // Untraced: runs once per item row and event. Undefined when the payload does not decode,
    // null when the item keeps its full output.
    const prunedItemPayload = Effect.fnUntraced(function* (payloadJson: string) {
      const decoded = yield* Effect.result(decodeTurnItemPayload(payloadJson));
      if (Result.isFailure(decoded)) return undefined;
      if (keepsFullOutput(decoded.success)) return null;
      return yield* encodeTurnItemPayload(projectTurnItemForWire(decoded.success));
    });

    // Hydrates from one raw payload_json fetch plus indexed columns so retention never double-fetches.
    const prunedProjectionRow = Effect.fnUntraced(function* (row: TurnItemPayloadColumnRow) {
      const hydrated = hydrateTurnItemPayloadObject(row);
      if (hydrated === null) return undefined;
      const decoded = yield* Effect.result(decodeTurnItemUnknown(hydrated));
      if (Result.isFailure(decoded)) return undefined;
      if (keepsFullOutput(decoded.success)) return null;
      const encoded = yield* encodeTurnItemPayload(projectTurnItemForWire(decoded.success));
      return stripTurnItemPayloadColumns(encoded);
    });

    // A fork reads inherited items from its source's rows, and side chats and subagents live in
    // their parent's view, so a chat is cold only when its whole family is: every listed chat
    // settled, archived or deleted, none pinned, and none active since idleBefore.
    const familyIsCold = (threadId: string, rootThreadId: string, idleBefore: string) =>
      sql<{ readonly cold: number }>`
        WITH RECURSIVE ${referencedSources}
        SELECT (
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${rootThreadId}
          )
          AND NOT EXISTS (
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
          )
          AND NOT EXISTS (SELECT 1 FROM referenced_sources WHERE thread_id = ${threadId})
        ) AS cold
      `.pipe(Effect.map((rows) => rows[0]?.cold === 1));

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

    const fetchNextBoundedRetentionProjectionBatch = Effect.fnUntraced(function* (
      candidates: ReadonlyArray<CandidateEstimate<string>>,
      idleBefore: string,
      maxBatchBytes: number,
    ) {
      if (candidates.length === 0) {
        return {
          rows: [] as ReadonlyArray<TurnItemPayloadColumnRow>,
          remaining: [] as Array<CandidateEstimate<string>>,
        };
      }
      const { prospective, tail } = takeProspectivePrefix(
        candidates,
        IMAGE_STRIP_BATCH_SIZE,
        maxBatchBytes,
      );
      const prospectiveIds = prospective.map((entry) => entry.key);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const sizes = yield* sql<{
              readonly turn_item_id: string;
              readonly payload_bytes: number;
            }>`
              SELECT turn_item_id, octet_length(payload_json) AS payload_bytes
              FROM orchestration_v2_projection_turn_items
              WHERE turn_item_id IN ${sql.in(prospectiveIds)}
                AND type IN ('command_execution', 'dynamic_tool')
                AND status IN ${sql.in(SETTLED_ITEM_STATUSES)}
                AND updated_at < ${idleBefore}
              ORDER BY ordinal ASC, turn_item_id ASC
            `;
            if (sizes.length === 0) {
              return {
                rows: [] as ReadonlyArray<TurnItemPayloadColumnRow>,
                remaining: tail,
              };
            }
            const { batch, remaining: deferred } = takeNextBoundedBatch(
              sizes.map((row) => ({ key: row.turn_item_id, payloadBytes: row.payload_bytes })),
              IMAGE_STRIP_BATCH_SIZE,
              maxBatchBytes,
            );
            const rows = yield* sql<TurnItemPayloadColumnRow>`
              SELECT ${sql.literal(TURN_ITEM_PAYLOAD_COLUMN_SELECT)}
              FROM orchestration_v2_projection_turn_items
              WHERE turn_item_id IN ${sql.in(batch.map((entry) => entry.key))}
              ORDER BY ordinal ASC, turn_item_id ASC
            `;
            return {
              rows,
              remaining: [
                ...deferred.map((entry) => ({
                  key: entry.key,
                  estimatedBytes: entry.payloadBytes,
                })),
                ...tail,
              ],
            };
          }),
        )
        .pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
    });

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

      const prunedItemIds = new Set<string>();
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
        let remainingCandidates: ReadonlyArray<CandidateEstimate<string>> = items
          .filter((row) => row.candidate === 1)
          .map((row) => ({ key: row.turn_item_id, estimatedBytes: row.payload_bytes }));
        while (remainingCandidates.length > 0) {
          const next = yield* fetchNextBoundedRetentionProjectionBatch(
            remainingCandidates,
            input.idleBefore,
            maxBatchBytes,
          );
          remainingCandidates = next.remaining;
          if (next.rows.length === 0) continue;
          const updates: Array<{
            readonly row: TurnItemPayloadColumnRow;
            readonly json: string;
          }> = [];
          for (const row of next.rows) {
            const pruned = yield* prunedProjectionRow(row);
            if (pruned === undefined) unreadableItemCount += 1;
            // A pass that stopped before rewriting the events left this row pruned.
            else if (pruned === null) continue;
            else if (pruned === row.payload_json) prunedItemIds.add(row.turn_item_id);
            else updates.push({ row, json: pruned });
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
              prunedItemIds.add(id);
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
              for (const id of conflictedItemIds) prunedItemIds.add(id);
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
      while (prunedItemIds.size > 0) {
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
        let remainingMatched: ReadonlyArray<CandidateEstimate<number>> = events
          .filter(
            (event) =>
              (event.item_id !== null && prunedItemIds.has(event.item_id)) ||
              event.unparsed_json === 1,
          )
          .map((event) => ({ key: event.sequence, estimatedBytes: event.payload_bytes }));
        while (remainingMatched.length > 0) {
          const next = yield* fetchNextBoundedEventBatchBySequences(
            sql,
            remainingMatched,
            maxBatchBytes,
          );
          remainingMatched = next.remaining;
          if (next.rows.length === 0) continue;
          const updates: Array<{
            readonly sequence: number;
            readonly originalJson: string;
            readonly json: string;
          }> = [];
          for (const event of next.rows) {
            if (unparsedSequences.has(event.sequence)) {
              const decoded = yield* Effect.result(decodeTurnItemPayload(event.payload_json));
              if (Result.isFailure(decoded)) {
                unreadableItemCount += 1;
                continue;
              }
              if (!prunedItemIds.has(decoded.success.id) || keepsFullOutput(decoded.success)) {
                continue;
              }
              const pruned = yield* encodeTurnItemPayload(projectTurnItemForWire(decoded.success));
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
            let remainingMissed: ReadonlyArray<CandidateEstimate<number>> = updates
              .filter(({ sequence }) => !updatedSequences.has(sequence))
              .map(({ sequence }) => ({ key: sequence, estimatedBytes: null }));
            while (remainingMissed.length > 0) {
              const check = yield* fetchNextBoundedEventBatchBySequences(
                sql,
                remainingMissed,
                maxBatchBytes,
              );
              remainingMissed = check.remaining;
              if (check.rows.length === 0) continue;
              for (const row of check.rows) {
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
                THEN json_extract(page.payload_json, '$.lineage.rootThreadId') END AS root_thread_id,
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
            if (thread.candidate !== 1 || thread.root_thread_id === null) continue;
            const result = yield* pruneThreadToolOutput({
              threadId: thread.thread_id,
              rootThreadId: thread.root_thread_id,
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
      const seen = new Set<string>();
      // Provider turns whose newest event has no token usage keep the newest one that has it.
      const missingTokenUsage = new Set<string>();
      let throughSequence = lastSequence;
      while (throughSequence > 0) {
        const rows = yield* sql<{
          readonly sequence: number;
          readonly event_type: string;
          readonly entity_id: string | null;
          readonly commanded: number;
          readonly has_token_usage: number;
        }>`
          SELECT
            sequence,
            event_type,
            CASE
              WHEN event_type IN ${sql.in(LATEST_ONLY_EVENT_TYPES)}
                AND json_valid(payload_json)
              THEN CASE
                WHEN event_type <> 'turn-item.updated'
                  OR json_extract(payload_json, '$.type') IS NOT 'subagent'
                THEN json_extract(
                  payload_json,
                  CASE
                    WHEN event_type = 'provider-thread.pinned-instructions-set'
                    THEN '$.providerThreadId'
                    ELSE '$.id'
                  END
                )
              END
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
          if (row.entity_id === null) continue;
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
          obsolete.length > 0
            ? yield* findMinImageStripItemRowIdForEvents(obsolete, maxBatchBytes)
            : null;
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
                THEN json_extract(page.payload_json, '$.lineage.rootThreadId') END AS root_thread_id,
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
            if (thread.candidate !== 1 || thread.root_thread_id === null) continue;
            const result = yield* compactThreadHistory({
              threadId: thread.thread_id,
              rootThreadId: thread.root_thread_id,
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
        let remainingRetry: ReadonlyArray<CandidateEstimate<string>> = conflictedIds.map((id) => ({
          key: id,
          estimatedBytes: null,
        }));
        while (remainingRetry.length > 0) {
          const next = yield* fetchNextBoundedProjectionBatchByIds(
            sql,
            remainingRetry,
            maxBatchBytes,
          );
          remainingRetry = next.remaining;
          if (next.rows.length === 0) continue;
          const missed = yield* applyBatch(next.rows);
          for (const id of missed) stillConflictedIds.push(id);
        }
        let remainingCheck: ReadonlyArray<CandidateEstimate<string>> = stillConflictedIds.map(
          (id) => ({ key: id, estimatedBytes: null }),
        );
        while (remainingCheck.length > 0) {
          const next = yield* fetchNextBoundedProjectionBatchByIds(
            sql,
            remainingCheck,
            maxBatchBytes,
          );
          remainingCheck = next.remaining;
          if (next.rows.length === 0) continue;
          for (const row of next.rows) {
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
      let remaining: ReadonlyArray<CandidateEstimate<string>> = itemIds.map((id) => ({
        key: id,
        estimatedBytes: null,
      }));
      let batchIndex = 0;
      while (remaining.length > 0) {
        if (batchIndex > 0) yield* betweenPages;
        // Re-measure only the next prospective slice inside a fresh reader snapshot after each pause.
        const next = yield* fetchNextBoundedProjectionBatchByIds(sql, remaining, maxBatchBytes);
        remaining = next.remaining;
        if (next.rows.length === 0) continue;
        const applied = yield* applyProjectionRows(next.rows, maxBatchBytes);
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
        let remaining: ReadonlyArray<CandidateEstimate<number>> = rows
          .filter((row) => row.candidate === 1)
          .map((row) => ({ key: row.row_id, estimatedBytes: row.payload_bytes }));
        const hadCandidates = remaining.length > 0;
        let windowUpdated = false;
        let windowConflict = false;
        let windowMinConflictedRowId: number | null = null;
        while (remaining.length > 0) {
          const next = yield* fetchNextBoundedProjectionBatchByRowIds(
            sql,
            remaining,
            maxBatchBytes,
          );
          remaining = next.remaining;
          if (next.rows.length === 0) continue;
          const applied = yield* applyProjectionRows(next.rows, maxBatchBytes);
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
        let remaining: ReadonlyArray<CandidateEstimate<number>> = rows
          .filter((row) => row.candidate === 1)
          .map((row) => ({ key: row.sequence, estimatedBytes: row.payload_bytes }));
        const hadCandidates = remaining.length > 0;
        let windowUpdated = false;
        let windowConflict = false;
        while (remaining.length > 0) {
          const next = yield* fetchNextBoundedEventBatchBySequences(sql, remaining, maxBatchBytes);
          remaining = next.remaining;
          if (next.rows.length === 0) continue;
          const updates: Array<{
            readonly sequence: number;
            readonly itemId: string;
            readonly originalJson: string;
            readonly json: string;
          }> = [];
          const reconcileIds = new Set<string>();
          for (const event of next.rows) {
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

            let remainingMissed: ReadonlyArray<CandidateEstimate<number>> = readyUpdates
              .filter(({ sequence }) => !updatedSet.has(sequence))
              .map(({ sequence }) => ({ key: sequence, estimatedBytes: null }));
            while (remainingMissed.length > 0) {
              // Confirm missed rows were deleted or converted to tombstones rather than left unstripped.
              const check = yield* fetchNextBoundedEventBatchBySequences(
                sql,
                remainingMissed,
                maxBatchBytes,
              );
              remainingMissed = check.remaining;
              if (check.rows.length === 0) continue;
              for (const row of check.rows) {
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
