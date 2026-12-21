// @effect-diagnostics nodeBuiltinImport:off -- The synchronous SQLite receipt projection hashes aliases before returning them.
import * as DateTime from "effect/DateTime";
import * as NodeCrypto from "node:crypto";
import { stringifyRedacted } from "@t3tools/shared/redaction";
import {
  identifyFailureCause,
  resolveFailureCause,
  type FailureAliases,
  type FailureCauseInput,
  type FailureCauseKey,
} from "./causeKey.ts";

const COMPONENTS = [
  "delegation",
  "provider",
  "orchestration",
  "command",
  "server",
  "automation",
] as const;
const OPERATIONS = [
  "delegate_task",
  "turn_start",
  "open_session",
  "resume_thread",
  "event_stream",
  "command_run",
  "startup",
  "scheduled_task",
] as const;
const PRODUCERS = ["server", "provider", "mcp", "cli", "agent-config", "automation"] as const;
const PROVIDERS = [
  "codex",
  "claude",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "kiro",
  "pi",
  "muse",
  "fx",
  "acp-registry",
] as const;
const EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
] as const;

const SUMMARIES = {
  effort_catalog_mismatch: "Codex refused a reasoning effort advertised by the model catalog.",
  effort_catalog_bypass: "Codex refused a reasoning effort absent from the model catalog.",
  effort_catalog_unverified: "Codex refused a reasoning effort and the catalog result is unknown.",
  turn_start_failed: "The provider could not start the turn.",
  event_stream_closed: "The provider event stream closed.",
  open_session_failed: "The provider session could not be opened.",
  resume_thread_failed: "The provider conversation could not be resumed.",
  context_handoff_delivery_uncertain: "The provider handoff delivery is uncertain.",
  workspace_preparation_failed: "Workspace preparation failed.",
  prompt_not_sent: "The prompt did not reach the provider.",
  authentication_failed: "Provider authentication failed.",
  auth_refresh_failed: "Provider authentication could not be refreshed.",
  model_not_supported: "The provider refused the selected model.",
  option_not_supported: "The provider refused a selected model option.",
} as const;

type ExportCode = keyof typeof SUMMARIES;
const EFFORT_CODES = new Set<ExportCode>([
  "effort_catalog_mismatch",
  "effort_catalog_bypass",
  "effort_catalog_unverified",
]);
const MAX_LOCAL_ID_CHARS = 512;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const UNSAFE_EXPORT =
  /\b(?:https?|file):\/\/|(?:\/home\/|\/Users\/|[a-z]:\\)|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\bbearer\s+\S|\\u00(?:0[0-9a-f]|1[0-9a-f])|\\[nrt]/iu;

export interface LocalFailure extends FailureCauseInput {
  readonly producer: string;
  readonly machine?: string | null;
  readonly variant?: {
    readonly provider?: string | null;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly account?: string | null;
    readonly build?: string | null;
  } | null;
  readonly time: string | number;
  readonly evidence?: string | null;
}

function allowlisted<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
): Values[number] | null {
  return typeof value === "string" && values.includes(value) ? value : null;
}

function localId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_LOCAL_ID_CHARS;
}

function opaqueId<const Domain extends string>(
  domain: Domain,
  value: unknown,
  namespace?: string,
): `${Domain}1:${string}` | null {
  if (!localId(value)) return null;
  const hash = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([domain, 1, namespace ?? null, value]))
    .digest("hex");
  return `${domain}1:${hash}`;
}

export function isoTime(value: LocalFailure["time"]): string | null {
  const ms = typeof value === "string" && UTC_TIME.test(value) ? Date.parse(value) : value;
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || Math.abs(ms) > 8.64e15) return null;
  const iso = DateTime.formatIso(DateTime.makeUnsafe(ms));
  if (!UTC_TIME.test(iso)) return null;
  return typeof value === "number" || iso === value || iso.replace(".000Z", "Z") === value
    ? iso
    : null;
}

function stableCode(value: unknown): ExportCode | null {
  if (typeof value !== "string" || !Object.hasOwn(SUMMARIES, value)) return null;
  const code = value as ExportCode;
  return EFFORT_CODES.has(code) ? null : code;
}

/**
 * The evidence handle must be indexed alongside its local reference when the ledger records it.
 * The same reference on different machines addresses different evidence.
 */
export function exportFailure(
  input: LocalFailure,
  aliases?: FailureAliases,
  captured?: FailureCauseKey,
) {
  const cause = captured ? { key: captured, effortRefusal: null } : identifyFailureCause(input);
  const time = isoTime(input.time);
  if (cause === null || time === null) return null;
  const resolved = resolveFailureCause(cause.key, aliases);
  if (resolved === null) return null;
  const code = cause.effortRefusal ?? stableCode(input.code);
  const machineAlias = opaqueId("machine", input.machine);
  const evidenceHandle =
    machineAlias === null ? null : opaqueId("ev", input.evidence, machineAlias);
  const exported = {
    version: 1 as const,
    causeKey: cause.key,
    canonicalCauseKey: resolved.key,
    fingerprintTag: `fp:${resolved.key.slice(resolved.key.indexOf(":") + 1)}`,
    adoptedItemId: resolved.itemId,
    code,
    component: allowlisted(input.component, COMPONENTS),
    operation: allowlisted(input.operation, OPERATIONS),
    producer: allowlisted(input.producer, PRODUCERS),
    machineAlias,
    variant: {
      provider: allowlisted(input.variant?.provider, PROVIDERS),
      effort: allowlisted(input.variant?.effort, EFFORTS),
      model: opaqueId("model", input.variant?.model),
      account: opaqueId("account", input.variant?.account),
      build: opaqueId("build", input.variant?.build),
    },
    count: 1 as const,
    firstSeen: time,
    lastSeen: time,
    evidenceHandle,
    summary: code === null ? "A local failure was recorded." : SUMMARIES[code],
  };
  const projected = JSON.stringify(exported);
  const redacted = stringifyRedacted(exported);
  return redacted !== projected || UNSAFE_EXPORT.test(redacted) ? null : exported;
}

export type FailureExport = NonNullable<ReturnType<typeof exportFailure>>;
