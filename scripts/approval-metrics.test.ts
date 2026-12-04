import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";

import { aggregateApprovals, readRequestRows, renderApprovalMetrics } from "./approval-metrics.ts";

const at = (minute: number) =>
  `2026-12-04T${String(12 + Math.floor(minute / 60)).padStart(2, "0")}:${String(((minute % 60) + 60) % 60).padStart(2, "0")}:00.000Z`;

describe("aggregateApprovals", () => {
  it("groups answered requests by client and counts unanswered and away-from-desk ones", () => {
    const metrics = aggregateApprovals([
      {
        status: "resolved",
        createdAt: at(0),
        resolvedAt: at(2),
        client: "mobile",
        awayFromDesk: true,
      },
      {
        status: "resolved",
        createdAt: at(0),
        resolvedAt: at(4),
        client: "mobile",
        awayFromDesk: false,
      },
      {
        status: "resolved",
        createdAt: at(0),
        resolvedAt: at(30),
        client: "desktop-renderer",
        awayFromDesk: false,
      },
      {
        status: "resolved",
        createdAt: at(0),
        resolvedAt: at(1),
        client: null,
        awayFromDesk: false,
      },
      { status: "expired", createdAt: at(0), resolvedAt: null, client: null, awayFromDesk: false },
      { status: "pending", createdAt: at(0), resolvedAt: null, client: null, awayFromDesk: false },
    ]);
    expect(metrics).toMatchObject({ requests: 6, unanswered: 1, pending: 1 });
    expect(metrics.byClient.mobile).toEqual({
      answered: 2,
      awayFromDesk: 1,
      waitedMinutes: 6,
      p50Minutes: 4,
      p90Minutes: 4,
    });
    expect(metrics.byClient.unrecorded?.answered).toBe(1);
    expect(renderApprovalMetrics(metrics)).toContain("| mobile | 2 | 1 | 6 | 4 | 4 |");
  });
});

describe("readRequestRows", () => {
  it("reads the stamped client from the projection and skips agent answers and tool calls", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY, thread_id TEXT, node_id TEXT, provider_turn_id TEXT,
      kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT)`);
    const insert = db.prepare(
      "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 't', 'n', NULL, ?, 'resolved', ?, ?, ?)",
    );
    insert.run(
      "a",
      "command",
      at(0),
      at(3),
      JSON.stringify({ answeredVia: { client: "mobile", awayFromDesk: true } }),
    );
    insert.run("b", "user_input", at(0), at(3), JSON.stringify({ answeredByAgent: true }));
    insert.run("c", "dynamic_tool_call", at(0), at(3), "{}");
    expect(readRequestRows(db, at(-1))).toEqual([
      {
        status: "resolved",
        createdAt: at(0),
        resolvedAt: at(3),
        client: "mobile",
        awayFromDesk: true,
      },
    ]);
  });
});
