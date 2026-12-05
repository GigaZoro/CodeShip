// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off - a read-only report over a local database copy.
import * as NodeSqlite from "node:sqlite";
import { nonBlankPath, parseCommandLine, positiveInteger } from "./lib/command-line.ts";

const HELP = `Usage: node scripts/approval-metrics.ts <statev2.sqlite copy> [--days <n>] [--json]

Counts approval and question requests by the client that answered them (the server stamps
answeredVia when it accepts the answer): how many, the minutes each waited, how many ended
unanswered, and how many a phone answered while no web or desktop client was in use.
A waiting request holds its chat's run slot, so waited minutes are the slot-holding time.
Read a copy of the database, never the live one. It holds no thread, project or user names.`;

export interface RequestRow {
  readonly status: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly client: string | null;
  readonly awayFromDesk: boolean;
}

export interface ClientStats {
  readonly answered: number;
  readonly awayFromDesk: number;
  readonly waitedMinutes: number;
  readonly p50Minutes: number | null;
  readonly p90Minutes: number | null;
}

export interface ApprovalMetrics {
  readonly requests: number;
  readonly unanswered: number;
  readonly pending: number;
  readonly byClient: Readonly<Record<string, ClientStats>>;
}

const percentile = (sorted: ReadonlyArray<number>, share: number) =>
  sorted.length === 0
    ? null
    : sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!;
const round1 = (value: number) => Math.round(value * 10) / 10;

export function aggregateApprovals(rows: ReadonlyArray<RequestRow>): ApprovalMetrics {
  const waits = new Map<string, number[]>();
  const away = new Map<string, number>();
  let unanswered = 0;
  let pending = 0;
  for (const row of rows) {
    if (row.status === "pending") pending += 1;
    else if (row.status !== "resolved") unanswered += 1;
    else if (row.resolvedAt !== null) {
      const client = row.client ?? "unrecorded";
      const minutes = Math.max(
        0,
        (Date.parse(row.resolvedAt) - Date.parse(row.createdAt)) / 60_000,
      );
      waits.set(client, [...(waits.get(client) ?? []), minutes]);
      if (row.awayFromDesk) away.set(client, (away.get(client) ?? 0) + 1);
    }
  }
  const byClient: Record<string, ClientStats> = {};
  for (const [client, minutes] of waits) {
    const sorted = minutes.toSorted((a, b) => a - b);
    const p50 = percentile(sorted, 0.5);
    const p90 = percentile(sorted, 0.9);
    byClient[client] = {
      answered: sorted.length,
      awayFromDesk: away.get(client) ?? 0,
      waitedMinutes: round1(sorted.reduce((sum, value) => sum + value, 0)),
      p50Minutes: p50 === null ? null : round1(p50),
      p90Minutes: p90 === null ? null : round1(p90),
    };
  }
  return { requests: rows.length, unanswered, pending, byClient };
}

export function readRequestRows(db: NodeSqlite.DatabaseSync, sinceIso: string): RequestRow[] {
  return db
    .prepare(
      `SELECT status, created_at AS createdAt, resolved_at AS resolvedAt,
              json_extract(payload_json, '$.answeredVia.client') AS client,
              json_extract(payload_json, '$.answeredVia.awayFromDesk') AS awayFromDesk
       FROM orchestration_v2_projection_runtime_requests
       WHERE created_at >= ?
         AND json_extract(payload_json, '$.answeredByAgent') IS NULL
         AND kind NOT IN ('dynamic_tool_call', 'auth_refresh')`,
    )
    .all(sinceIso)
    .map((row) => ({
      status: String(row.status),
      createdAt: String(row.createdAt),
      resolvedAt: row.resolvedAt === null ? null : String(row.resolvedAt),
      client: row.client === null ? null : String(row.client),
      awayFromDesk: row.awayFromDesk === 1,
    }));
}

export function renderApprovalMetrics(metrics: ApprovalMetrics): string {
  const lines = [
    `${metrics.requests} requests: ${metrics.unanswered} unanswered, ${metrics.pending} still waiting.`,
    "",
    "| client | answered | away from desk | waited min | p50 min | p90 min |",
    "| :-- | --: | --: | --: | --: | --: |",
  ];
  for (const [client, stats] of Object.entries(metrics.byClient).toSorted()) {
    lines.push(
      `| ${client} | ${stats.answered} | ${stats.awayFromDesk} | ${stats.waitedMinutes} | ${stats.p50Minutes ?? "-"} | ${stats.p90Minutes ?? "-"} |`,
    );
  }
  return lines.join("\n");
}

export function reportApprovals(database: string, days = 14): ApprovalMetrics {
  using db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  return aggregateApprovals(readRequestRows(db, since));
}

export function parseApprovalMetricsArguments(argv: ReadonlyArray<string>) {
  const { values, positionals } = parseCommandLine({
    args: [...argv],
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      days: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    if (argv.length > 1) throw new Error("--help must be used alone.");
    return { command: "help" } as const;
  }
  const [database, ...extra] = positionals;
  if (database === undefined || extra.length > 0) {
    throw new Error("Pass exactly one database copy.");
  }
  return {
    command: "report",
    json: values.json,
    days: values.days === undefined ? undefined : positiveInteger(values.days, "--days"),
    database: nonBlankPath(database, "database"),
  } as const;
}

if (import.meta.main) {
  const options = parseApprovalMetricsArguments(process.argv.slice(2));
  if (options.command === "help") {
    console.log(HELP);
  } else {
    const metrics = reportApprovals(options.database, options.days);
    console.log(options.json ? JSON.stringify(metrics, null, 2) : renderApprovalMetrics(metrics));
  }
}
