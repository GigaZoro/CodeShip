import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// SQLite's ltrim needs the characters matched by isAttachmentOnlyBootstrapPrompt's \s explicitly.
const BOOTSTRAP_PREFIX_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const ESCAPED_ATTACHMENT_BOOTSTRAP = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''");
const REBUILD_DEEP_PAGE_SIZE = 50;

export const nonPlaceholderMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(`
  CASE
    WHEN NOT json_valid(${row}.payload_json) THEN 0
    WHEN substr(json_extract(${row}.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(${row}.payload_json, '$.text'), 12), '${BOOTSTRAP_PREFIX_WHITESPACE}') COLLATE BINARY <> '${ESCAPED_ATTACHMENT_BOOTSTRAP}'
    ELSE json_extract(${row}.payload_json, '$.text') COLLATE BINARY <> '${ESCAPED_ATTACHMENT_BOOTSTRAP}'
  END
`);

/**
 * Exclude attachment placeholders, generated notices and subagent threads. ACP subagents
 * rewrite their finished answer while it streams.
 * Migration triggers, backfill, rebuild and scans share this predicate; `row` may be `new`.
 */
export const indexedMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql`
  ${sql.literal(`
  ${row}.streaming = 0
  AND (
    ${row}.role = 'assistant'
    OR (
      ${row}.role = 'user'
      AND CASE WHEN json_valid(${row}.payload_json)
        THEN COALESCE(json_extract(${row}.payload_json, '$.createdBy'), 'user') = 'user'
        ELSE 0 END
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS subagent_threads
    WHERE subagent_threads.thread_id = ${row}.thread_id
      AND CASE WHEN json_valid(subagent_threads.payload_json)
        THEN json_extract(subagent_threads.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        ELSE 1 END
  )
`)}
  AND ${nonPlaceholderMessageCondition(sql, row)}
`;

// Curly apostrophes straight, as search folds a query, since iOS keyboards
// type "’" and others type "'".
const foldApostrophes = (text: string) => `replace(replace(${text}, '’', ''''), '‘', '''')`;
const foldApostrophesJs = (text: string) => text.replaceAll("’", "'").replaceAll("‘", "'");

function parseThreadSubagentFlag(payloadJson: string): boolean | null {
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const lineage = (parsed as { readonly lineage?: unknown }).lineage;
    const relationship =
      typeof lineage === "object" && lineage !== null
        ? (lineage as { readonly relationshipToParent?: unknown }).relationshipToParent
        : undefined;
    return relationship === "subagent";
  } catch {
    return null;
  }
}

function parseMessageSearchFields(
  payloadJson: string,
): { readonly text: string; readonly createdBy: unknown } | null {
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as { readonly text?: unknown; readonly createdBy?: unknown };
    if (typeof record.text !== "string") return null;
    return { text: record.text, createdBy: record.createdBy };
  } catch {
    return null;
  }
}

const isNonPlaceholderMessageText = (text: string): boolean => {
  const normalized =
    text.slice(0, 11).toLowerCase() === "ultrathink:"
      ? text
          .slice(11)
          .replace(
            /^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/,
            "",
          )
      : text;
  return normalized !== ATTACHMENT_ONLY_BOOTSTRAP_PROMPT;
};

const readableText = (row: string) =>
  `COALESCE(${row}.search_text, CASE WHEN json_valid(${row}.payload_json) THEN json_extract(${row}.payload_json, '$.text') END)`;

// A file mention stores `__init__.py` as `[\_\_init\_\_.py](...)`; the index
// holds the label as it reads, so search can find the name as typed.
const LINK_LABEL = /(!?\[)([^\]\n]*)(\]\([^)\s]*\))/g;

/**
 * What search_text holds for a message: its text as it reads, a quote's
 * percent-encoded link replaced by its words and comment. NULL when that is
 * the stored text, so most messages store nothing extra.
 */
export const readableSearchText = (text: string) => {
  const readable = assistantCitationsToPlainText(text).replace(
    LINK_LABEL,
    (link, _open: string, label: string) => {
      const decoded = label.replace(
        /\\([\\*_~&])|&#9(1|3);/g,
        (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
      );
      return decoded === label ? link : decoded;
    },
  );
  return readable === text ? null : readable;
};

/** A message's text as it reads, for thread search. */
export const messageSearchText = (sql: SqlClient.SqlClient) =>
  sql.literal(readableText("messages"));

/** What the index stores for a message, so a scan matches the folded query as the index does. */
export const foldedMessageSearchText = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(foldApostrophes(readableText(row)));

/**
 * A message's stored text with apostrophes folded, what the index held before
 * migration 81. Migration 69's backfill uses it. `payload` is the message's
 * JSON column.
 */
export const indexedMessageText = (sql: SqlClient.SqlClient, payload: string) =>
  sql.literal(
    foldApostrophes(`CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.text') END`),
  );

// What the index stores: a message's readable text with apostrophes folded.
// Migrations 69 and 74 create the triggers before migration 81 adds
// search_text, and `t3 doctor` can rebuild a database that has not migrated,
// so those fall back to the stored text.
const indexedText = Effect.fn("MessageSearchIndex.indexedText")(function* (
  sql: SqlClient.SqlClient,
) {
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name = 'search_text'
  `;
  return {
    hasSearchText: column.length > 0,
    expr:
      column.length > 0
        ? (row: string) => foldedMessageSearchText(sql, row)
        : (row: string) => indexedMessageText(sql, `${row}.payload_json`),
  };
});

export const createMessageSearchTriggers = Effect.fn("MessageSearchIndex.createTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const { expr: text } = yield* indexedText(sql);
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN ${indexedMessageCondition(sql, "new")}
      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE CASE WHEN json_valid(new.payload_json)
          THEN json_extract(new.payload_json, '$.text') END IS NOT NULL;
      END
    `;
    // Streaming deltas rewrite the row many times a second; skip them until the
    // message settles. Upserts rewrite every column, so re-index only when what
    // the index stores changed; migration 81's backfill writes only search_text.
    // Deleting a rowid the index never held is a no-op.
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_update
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.streaming = 0 OR new.streaming = 0)
        AND (
          old.streaming IS NOT new.streaming
          OR old.role IS NOT new.role
          OR ${text("old")} IS NOT ${text("new")}
          OR (CASE WHEN json_valid(old.payload_json)
            THEN json_extract(old.payload_json, '$.createdBy') END)
            IS NOT (CASE WHEN json_valid(new.payload_json)
              THEN json_extract(new.payload_json, '$.createdBy') END)
        )
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid AND old.streaming = 0;
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE ${indexedMessageCondition(sql, "new")}
          AND CASE WHEN json_valid(new.payload_json)
            THEN json_extract(new.payload_json, '$.text') END IS NOT NULL;
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.streaming = 0
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
      END
    `;
  },
);

/** Replaces the search triggers with their current definition, where the index exists. */
export const recreateMessageSearchTriggers = Effect.fn("MessageSearchIndex.recreateTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const index = yield* sql`
      SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
    `;
    if (index.length === 0) return;
    yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
    yield* sql`DROP TRIGGER orchestration_v2_message_search_update`;
    yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
    yield* createMessageSearchTriggers(sql);
  },
);

/**
 * Refills the search index from the messages table. The index is keyed by
 * message rowid, so anything that may renumber or copy rows (VACUUM, a dev
 * database copy) rebuilds it instead of trusting it. Databases from before
 * migration 69, or on an SQLite without FTS5 trigrams, have no index.
 */
export const rebuildMessageSearch = Effect.fn("MessageSearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  const index = yield* sql`
    SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
  `;
  if (index.length === 0) return;
  const { hasSearchText, expr: text } = yield* indexedText(sql);
  // One transaction: an interrupt between clear and refill would leave an
  // empty index that nothing repairs, since search only checks the table exists.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
        VALUES ('delete-all')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, ${text("messages")}
        FROM orchestration_v2_projection_messages AS messages
        WHERE ${indexedMessageCondition(sql)}
          AND CASE WHEN json_valid(messages.payload_json)
            THEN json_extract(messages.payload_json, '$.text') END IS NOT NULL
      `;

      // Recover valid messages whose payload or parent thread exceeds SQLite's 1,000-level JSON limit.
      // null means genuinely malformed (exclude conservatively); boolean tracks subagent status.
      const deepThreadIsSubagent = new Map<string, boolean | null>();
      let deepThreadCursor = "";
      while (true) {
        const deepThreads = yield* sql<{
          readonly thread_id: string;
          readonly payload_json: string;
        }>`
          SELECT thread_id, payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id > ${deepThreadCursor}
            AND NOT json_valid(payload_json)
          ORDER BY thread_id ASC
          LIMIT ${REBUILD_DEEP_PAGE_SIZE}
        `;
        if (deepThreads.length === 0) break;
        for (const thread of deepThreads) {
          deepThreadIsSubagent.set(thread.thread_id, parseThreadSubagentFlag(thread.payload_json));
        }
        const lastThread = deepThreads.at(-1);
        if (lastThread === undefined || deepThreads.length < REBUILD_DEEP_PAGE_SIZE) break;
        deepThreadCursor = lastThread.thread_id;
      }

      const searchTextColumn = hasSearchText ? "messages.search_text" : "NULL";
      let rowIdCursor = 0;
      while (true) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly thread_id: string;
          readonly role: string;
          readonly search_text: string | null;
          readonly payload_json: string;
        }>`
          SELECT
            messages.rowid AS row_id,
            messages.thread_id,
            messages.role,
            ${sql.literal(searchTextColumn)} AS search_text,
            messages.payload_json
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.rowid > ${rowIdCursor}
            AND messages.streaming = 0
            AND (
              NOT json_valid(messages.payload_json)
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_threads AS t
                WHERE t.thread_id = messages.thread_id
                  AND NOT json_valid(t.payload_json)
              )
            )
          ORDER BY messages.rowid ASC
          LIMIT ${REBUILD_DEEP_PAGE_SIZE}
        `;
        if (rows.length === 0) break;
        for (const row of rows) {
          if (deepThreadIsSubagent.has(row.thread_id)) {
            const subagent = deepThreadIsSubagent.get(row.thread_id);
            if (subagent !== false) continue;
          } else {
            const [subagentRow] = yield* sql<{ readonly is_subagent: number }>`
              SELECT CASE
                WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
                ELSE 1
              END AS is_subagent
              FROM orchestration_v2_projection_threads
              WHERE thread_id = ${row.thread_id}
            `;
            if (subagentRow?.is_subagent === 1) continue;
          }

          const fields = parseMessageSearchFields(row.payload_json);
          if (fields === null) continue;
          const createdBy = fields.createdBy ?? "user";
          if (row.role !== "assistant" && !(row.role === "user" && createdBy === "user")) {
            continue;
          }
          if (!isNonPlaceholderMessageText(fields.text)) continue;
          const indexed = foldApostrophesJs(row.search_text ?? fields.text);
          yield* sql`
            INSERT INTO orchestration_v2_message_search (rowid, text)
            VALUES (${row.row_id}, ${indexed})
          `;
        }
        const last = rows.at(-1);
        if (last === undefined || rows.length < REBUILD_DEEP_PAGE_SIZE) break;
        rowIdCursor = last.row_id;
      }
    }),
  );
});
