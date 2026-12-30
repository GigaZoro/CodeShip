import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect(
  "replays mixed rounds by item without losing a veto or charging for a failed start twice",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toCodeShipMigrationInclusive: 117 });
      const rows = [
        ["a1", 23315, 6, 1, "approved"],
        ["a2", 23315, 6, 2, "approved"],
        ["b0", 23527, 6, 3, null],
        ["b1", 23527, 6, 3, "changes_required"],
        ["c1", 23462, 7, 1, "approved"],
        ["b2", 23527, 7, 1, "approved"],
        ["a3", 23315, 1, 1, "changes_required"],
        ["retry1", 100, 1, 1, null],
        ["retry2", 100, 1, 1, null],
        ["retry3", 100, 1, 1, null],
        ["after", 100, 1, 2, "approved"],
      ] as const;
      for (const [index, [id, item, part, round, verdict]] of rows.entries()) {
        const thread = id === "a3" ? "second" : "first";
        const payload = JSON.stringify({
          id,
          title: id === "a2" ? "Review the follow-up" : `Review AB#${item}`,
          prompt:
            id === "a2"
              ? "Independent rebase review AB#23315 round 2. Check the upstream change from AB#23328."
              : "Review the change",
          review: {
            part,
            round,
            subject: { head: id },
            ...(id === "c1" ? { newPartReason: "Separate task." } : {}),
            ...(verdict ? { outcome: { verdict } } : {}),
            ...(id.startsWith("retry") ? { unrecorded: { cause: "server" } } : {}),
          },
        });
        const stamp = String(index).padStart(2, "0");
        yield* sql`INSERT INTO orchestration_v2_projection_subagents (
        subagent_id,thread_id,parent_node_id,provider,child_thread_id,origin,status,started_at,completed_at,updated_at,payload_json
      ) VALUES (${id},${thread},'node','codex',${id},'app_owned',${verdict ? "completed" : "failed"},
        ${stamp},${stamp},${stamp},${payload})`;
        yield* sql`INSERT INTO orchestration_events (
        event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json,application_event_version
      ) VALUES (${id},'thread',${thread},${index + 1},'subagent.updated',${stamp},${id},'system',${payload},'{}',2)`;
      }
      yield* runMigrations({ toCodeShipMigrationInclusive: 118 });
      const history = yield* sql`SELECT
      a.payload_json ->> 'workKey' AS item,
      a.payload_json ->> '$.review.part' AS part,
      a.payload_json ->> '$.review.round' AS round,
      a.payload_json ->> '$.review.subject.head' AS head,
      a.payload_json ->> '$.review.outcome.verdict' AS verdict,
      e.payload_json = a.payload_json AS replay
      FROM orchestration_v2_projection_subagents a JOIN orchestration_events e ON a.subagent_id = e.event_id
      ORDER BY a.rowid`;
      assert.deepEqual(
        history,
        rows.map(([head, item, , , verdict], index) => ({
          item: `AB#${item}`,
          part: 1,
          round: [1, 2, 1, 1, 1, 2, 3, 1, 1, 1, 2][index],
          head,
          verdict,
          replay: 1,
        })),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
