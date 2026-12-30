import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const run = '{"id":"run","activeAttemptId":"attempt","userMessageId":"message"}';
const attempt = '{"id":"attempt","runId":"run"}';

// Damaged event text cannot be written through the event codec.
const event = (
  sql: SqlClient.SqlClient,
  sequence: number,
  command: string,
  type: string,
  payload: string,
) =>
  sql`INSERT INTO orchestration_events (
    sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
    occurred_at, command_id, actor_kind, payload_json, metadata_json, application_event_version
  ) VALUES (${sequence}, ${String(sequence)}, 'thread', 'thread', ${sequence}, ${type},
    '2026-12-30', ${command}, 'system', ${payload}, '{}', 2)`;

it.effect.each([
  ["malformed run.created", "{", attempt],
  ["malformed run-attempt.created", run, "{"],
  ["1,001 nested arrays", "[".repeat(1001) + "]".repeat(1001), attempt],
  ["malformed run.updated beside a valid run", run, attempt, "{"],
] as const)(
  "116 leaves only the damaged command unknown for %s",
  ([, runJson, attemptJson, update]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toCodeShipMigrationInclusive: 115 });
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES ('thread','project','title','codex','full-access','default','today','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (
        attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, provider_instance_id, status, payload_json
      ) VALUES ('attempt','thread','run',1,'node','codex','provider-thread','codex','completed','{}')`;
      yield* event(sql, 1, "bad", "run.created", runJson);
      yield* event(sql, 2, "bad", "run-attempt.created", attemptJson);
      if (update) yield* event(sql, 3, "bad", "run.updated", update);
      yield* event(sql, 4, "good", "run.updated", run);
      yield* event(sql, 5, "good", "run-attempt.created", attempt);
      yield* sql`INSERT INTO usage_stop_decisions (
        decision_key, source_key, occurrence_key, request_key, snapshot, observed_ms, outcome, attempt_sequence
      ) VALUES ('bad','bad','bad','bad','{}',1,'accepted',2), ('good','good','good','good','{}',2,'accepted',5)`;

      yield* runMigrations({ toCodeShipMigrationInclusive: 116 });

      assert.deepEqual(
        yield* sql`SELECT decision_key, attempt_id, initiating_message_id
          FROM usage_stop_decisions ORDER BY decision_key`,
        [
          { decision_key: "bad", attempt_id: null, initiating_message_id: null },
          { decision_key: "good", attempt_id: "attempt", initiating_message_id: "message" },
        ],
      );
      assert.deepEqual(
        yield* sql`SELECT source_key, classification FROM usage_stop_replay ORDER BY source_key`,
        [
          { source_key: "bad", classification: "unknown" },
          { source_key: "good", classification: "recovered" },
        ],
      );
    }).pipe(Effect.provide(database)),
);

it.effect("replaces unguarded 116 triggers with the definitions a new database gets", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 116 });
    yield* sql`INSERT INTO usage_stop_decisions (
      decision_key, source_key, snapshot, observed_ms, outcome, attempt_sequence, attempt_id, initiating_message_id
    ) VALUES ('pruned','source','{}',1,'accepted',42,'preserved',NULL)`;
    const triggers = sql<{ name: string; sql: string }>`SELECT name, sql FROM sqlite_schema
      WHERE type = 'trigger' AND name IN ('usage_stop_capture', 'usage_stop_prune_steer') ORDER BY name`;
    const fresh = yield* triggers;
    assert.lengthOf(fresh, 2);
    for (const { name, sql: definition } of fresh) {
      const released = definition
        .replace("NOT json_valid(r.payload_json) OR ", "")
        .replaceAll(
          /CASE WHEN json_valid\(\w+\.payload_json\) THEN (\w+\.payload_json ->> '\w+') END/g,
          "$1",
        );
      assert.notInclude(released, "json_valid");
      yield* sql.unsafe(`DROP TRIGGER ${name}`);
      yield* sql.unsafe(released);
    }

    yield* runMigrations();

    assert.deepEqual(yield* triggers, fresh);
    assert.deepEqual(
      yield* sql`SELECT attempt_id, initiating_message_id FROM usage_stop_decisions`,
      [{ attempt_id: "preserved", initiating_message_id: null }],
    );
    for (const { sql: definition } of fresh) assert.include(definition, "json_valid");
  }).pipe(Effect.provide(database)),
);

it.effect(
  "allows malformed commanded events to be written and pruned without losing the replay index",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* event(sql, 1, "damaged", "turn-item.updated", "{");
      yield* sql`DELETE FROM orchestration_events WHERE sequence = 1`;
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
        SELECT classification, COUNT(*) FROM usage_stop_replay GROUP BY classification`;
      assert.match(
        plan.map((row) => row.detail).join("\n"),
        /SEARCH steer USING (?:COVERING )?INDEX usage_stop_commanded_steer_idx \(<expr>=\? AND <expr>=\?\)/,
      );
    }).pipe(Effect.provide(database)),
);
