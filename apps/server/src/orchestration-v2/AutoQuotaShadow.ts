// @effect-diagnostics-next-line nodeBuiltinImport:off -- The offline reader hashes event IDs synchronously to join them to private, durable decision keys.
import * as NodeCrypto from "node:crypto";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { AutoRouteExclusion, type ModelSelection } from "@t3tools/contracts/modelSelection";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { recordQuotaReplay } from "./AutoDecisionRecord.ts";
import type { QuotaRanking } from "./autoQuotaRanking.ts";

export const quotaEvidenceKey = (domain: "request" | "project" | "route", value: string) =>
  NodeCrypto.createHash("sha256").update(domain).update("\0").update(value).digest("hex");

export function quotaRouteKey(selection: ModelSelection | null): string | null {
  if (!selection) return null;
  const options = (selection.options ?? [])
    .map(({ id, value }) => JSON.stringify([id, value]))
    .sort();
  return quotaEvidenceKey(
    "route",
    JSON.stringify([selection.instanceId, selection.model, options]),
  );
}

const encodeExclusions = Schema.encodeSync(Schema.fromJsonString(Schema.Array(AutoRouteExclusion)));

export const recordQuotaShadow = Effect.fn("AutoQuotaShadow.record")(function* (input: {
  readonly requestId: string;
  readonly retryOfRunId?: RunId;
  readonly projectId: string;
  readonly workClass: AutoRouteDecision["workClass"];
  readonly proposed: AutoRouteDecision | null;
  readonly rotation?: ModelSelection | null;
  readonly replay?: QuotaRanking;
  readonly atMs: number;
  readonly requestedAtMs: number;
  readonly fundingEvidence: "known" | "unknown";
  readonly exclusions?: readonly AutoRouteExclusion[];
  readonly requestedRounds?: number;
}) {
  // The run keeps its accepted pre-send replacements. Each fresh demand enters the trial once.
  if (input.retryOfRunId !== undefined) return;
  const sql = yield* SqlClient.SqlClient;
  const decision = input.proposed;
  const [inserted] = yield* sql<{ request_key: string }>`INSERT INTO auto_quota_shadow
    (request_key,project_key,work_class,mode,observed_ms,requested_ms,event_cursor,actual_route,proposed_route,
     rotation_route,reason,inventory,reset_ms,requested_rounds,funding_evidence,exclusions_json)
    VALUES (${quotaEvidenceKey("request", input.requestId)}, ${quotaEvidenceKey("project", input.projectId)},
      ${input.workClass}, 'canary', ${input.atMs}, ${input.requestedAtMs},
      (SELECT COALESCE(MAX(sequence),0) FROM orchestration_events),
      ${quotaRouteKey(decision?.selection ?? null)}, ${quotaRouteKey(decision?.selection ?? null)},
      ${quotaRouteKey(input.rotation ?? null)}, ${decision?.reason ?? null},
      ${decision?.inventory ?? null}, ${decision?.resetsAt ? Date.parse(decision.resetsAt) : null},
      ${input.requestedRounds ?? null}, ${input.fundingEvidence},
      ${input.exclusions === undefined ? null : encodeExclusions(input.exclusions)})
    ON CONFLICT(request_key) DO NOTHING RETURNING request_key`;
  if (inserted && input.replay)
    yield* recordQuotaReplay(inserted.request_key, input.atMs, input.replay);
});
