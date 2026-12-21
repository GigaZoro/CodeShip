import { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { quotaEvidenceKey, quotaRouteKey } from "./AutoQuotaShadow.ts";

const tuple = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
export const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

export const subjectKey = (kind: "run" | "task", thread: string, subject: string) =>
  quotaEvidenceKey(kind, tuple([thread, subject]));

export const boundRoute = (run: string, route: string | null) =>
  route === null ? null : quotaEvidenceKey("bound-route", tuple([run, route]));

export const rebindKey = (
  thread: string,
  run: string,
  prior: string,
  account: string,
  next: string,
  replacement: string,
) => quotaEvidenceKey("rebind", tuple([thread, run, prior, account, next, replacement]));

export interface QuotaLinkEvent {
  readonly sequence: number;
  readonly stream_id: string;
  readonly command_id: string;
  readonly event_type: "run.created" | "subagent.updated" | "run.updated";
  readonly subject: string | null;
  readonly next_attempt: string | null;
  readonly refused: string | null;
  readonly replacement: string | null;
}

// Use the very same event identities in the live report and when the pruner retires a page.
export const quotaLinkEvents = (sql: SqlClient.SqlClient) => sql`
  SELECT sequence, stream_id, command_id, event_type,
    COALESCE(CASE WHEN json_valid(metadata_json) THEN CASE event_type
      WHEN 'run.created' THEN json_extract(metadata_json,'$.runId')
      WHEN 'subagent.updated' THEN json_extract(metadata_json,'$.nodeId')
    END END, json_extract(payload_json,'$.id')) AS subject,
    CASE WHEN event_type='run.updated' THEN json_extract(payload_json,'$.activeAttemptId') END AS next_attempt,
    CASE WHEN event_type='run.updated' THEN json_extract(payload_json,'$.autoRouteRefusals[#-1].selection') END AS refused,
    CASE WHEN event_type='run.updated' THEN json_extract(payload_json,'$.autoRoute.selection') END AS replacement
  FROM orchestration_events
  WHERE application_event_version=2 AND aggregate_kind='thread' AND command_id IS NOT NULL
    AND (event_type IN ('run.created','subagent.updated')
      OR (event_type='run.updated' AND command_id GLOB 'auto-refusal:*'))
    AND CASE WHEN json_valid(payload_json) THEN
      event_type <> 'subagent.updated' OR json_extract(payload_json,'$.replacedByTaskId') IS NULL
    END`;

export interface Rebind {
  readonly subject_key: string;
  readonly refused_key: string | null;
  readonly replacement_key: string | null;
}

export function rebindEvidence(event: QuotaLinkEvent): Rebind | undefined {
  const run = event.subject;
  const refused = Option.getOrNull(decodeSelection(event.refused));
  const replacement = Option.getOrNull(decodeSelection(event.replacement));
  if (
    typeof run !== "string" ||
    !run ||
    typeof event.next_attempt !== "string" ||
    !event.next_attempt ||
    !refused ||
    !replacement
  )
    return;
  return {
    subject_key: rebindKey(
      event.stream_id,
      run,
      event.command_id.slice("auto-refusal:".length),
      refused.instanceId,
      event.next_attempt,
      replacement.instanceId,
    ),
    refused_key: boundRoute(run, quotaRouteKey(refused)),
    replacement_key: boundRoute(run, quotaRouteKey(replacement)),
  };
}

// Called inside the page deletion transaction. The first run link can be in an earlier
// page or an earlier day's pass, so a replacement attaches to it by run, never by timing.
export const retainQuotaLinks = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  sequences: readonly number[],
) {
  const events = yield* sql<QuotaLinkEvent>`${quotaLinkEvents(sql)}
    AND sequence IN ${sql.in(sequences)} ORDER BY sequence`;
  for (const event of events) {
    if (typeof event.subject !== "string" || !event.subject) continue;
    const thread = quotaEvidenceKey("thread", event.stream_id);
    if (event.event_type === "run.updated") {
      const proof = rebindEvidence(event);
      if (!proof) continue;
      yield* sql`INSERT INTO auto_quota_links
        (request_key, thread_key, kind, subject_key, refused_key, replacement_key)
        SELECT request_key, thread_key, 'rebind', ${proof.subject_key}, ${proof.refused_key}, ${proof.replacement_key}
        FROM auto_quota_links WHERE thread_key=${thread} AND kind='run'
          AND subject_key=${subjectKey("run", event.stream_id, event.subject)}
        ON CONFLICT(request_key,kind,subject_key) DO UPDATE SET refused_key=NULL, replacement_key=NULL
          WHERE refused_key IS NOT excluded.refused_key OR replacement_key IS NOT excluded.replacement_key`;
    } else {
      const kind = event.event_type === "run.created" ? "run" : "task";
      yield* sql`INSERT INTO auto_quota_links(request_key, thread_key, kind, subject_key)
        SELECT request_key, ${thread}, ${kind}, ${subjectKey(kind, event.stream_id, event.subject)}
        FROM auto_quota_shadow WHERE request_key=${quotaEvidenceKey("request", event.command_id)}
          AND event_cursor < ${event.sequence} AND mode='canary'
        ON CONFLICT DO NOTHING`;
    }
  }
});
