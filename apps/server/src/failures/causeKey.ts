// @effect-diagnostics nodeBuiltinImport:off -- Stable keys are computed synchronously for local SQLite records.
import * as NodeCrypto from "node:crypto";
import { classifyEffortRefusal, effortRefusals } from "../provider/CodexEffortRefusal.ts";
import { redactSensitiveText, stripTerminalEscapes } from "@t3tools/shared/redaction";

export type FailureCauseKey = `fpv${number}:${string}`;

const KEY_VERSION = "fpv1";
const MAX_TEMPLATE_CHARS = 4_096;
const MAX_DIMENSION_CHARS = 128;
const MAX_ALIAS_HOPS = 32;

export interface FailureCauseInput {
  readonly component: string;
  readonly operation: string;
  readonly code?: string | null;
  readonly maskedTemplate?: string | null;
  readonly message?: string | null;
  readonly catalogAdvertised?: boolean | null;
  readonly variant?: { readonly provider?: string | null } | null;
}

// These masks define fpv1. Changing them requires a new key version and a migration for affected keys.
const MASKS_V1: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:https?|file):\/\/[^\s"'`<>]+/giu, "<PATH>"],
  [/["'`](?:[a-z]:[\\/]|\\\\|[.~]{1,2}[\\/]|\/)[^"'`<>\r\n]+["'`]/giu, "<PATH>"],
  [/(^|[\s("'=:])(?:[a-z]:[\\/]|\\\\|[.~]{1,2}[\\/]|\/)[^\s"'`<>),;]+/gimu, "$1<PATH>"],
  [/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/giu, "<UUID>"],
  [/\b(?=[\da-f]{7,64}\b)(?=[\da-f]*\d)(?=[\da-f]*[a-f])[\da-f]+\b/giu, "<SHA>"],
  [/\b(?:gpt|claude|gemini|grok|o[134])(?:-[a-z\d][a-z\d.-]*[a-z\d])?\b/giu, "<MODEL>"],
  [
    /(\b(?:reasoning[_ -]?)?effort\s*[=:]\s*["'`]?)(?:none|minimal|low|medium|high|xhigh|max|ultra)\b/giu,
    "$1<EFFORT>",
  ],
];

const NUMBER_MASK_V1 =
  /((?:\b(?:http(?:\/[12](?:\.\d)?)?(?:\s+(?:status(?:\s+code)?|error))?|status(?:[\s_]*code)?|json[ -]?rpc(?:\s+(?:error|code)){0,2}|exit(?:ed)?(?:\s+(?:with|status|code)){0,3})|"(?:code|status(?:Code)?)")[\s:=]+-?\d+\b)|-?\b\d+(?:\.\d+)?\b/giu;

function maskedTemplate(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_TEMPLATE_CHARS) return null;
  let template = redactSensitiveText(stripTerminalEscapes(value));
  for (const [pattern, replacement] of MASKS_V1) {
    template = template.replace(pattern, replacement);
  }
  template = template.replace(NUMBER_MASK_V1, (_, status: string | undefined) => status ?? "<NUM>");
  template = template.toLowerCase().replace(/\s+/gu, " ").trim();
  return /[a-z]/u.test(template.replace(/<[a-z]+>|\[redacted\]/gu, "")) ? template : null;
}

function keyFor(
  component: string,
  operation: string,
  source: "effort" | "option" | "code" | "template",
  identity: string,
): FailureCauseKey {
  const hash = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([KEY_VERSION, component, operation, source, identity]))
    .digest("hex");
  return `${KEY_VERSION}:${hash}`;
}

function dimension(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= MAX_DIMENSION_CHARS && value.trim().length > 0
  );
}

export function identifyFailureCause(input: FailureCauseInput) {
  const { component, operation, code } = input;
  if (!dimension(component) || !dimension(operation)) return null;
  const effortRefusal = classifyEffortRefusal(input);
  if (effortRefusal !== null) {
    return { key: keyFor(component, operation, "effort", effortRefusal), effortRefusal };
  }
  // Only the specific effort classifier can adopt an existing Codex item.
  // Unknown verdicts keep their existing fpv1 code key.
  if (code === "option_not_supported" && typeof input.catalogAdvertised === "boolean") {
    const identity = input.catalogAdvertised ? "advertised" : "unadvertised";
    return { key: keyFor(component, operation, "option", identity), effortRefusal };
  }
  if (dimension(code)) {
    return { key: keyFor(component, operation, "code", code), effortRefusal };
  }
  const template = maskedTemplate(input.maskedTemplate) ?? maskedTemplate(input.message);
  return template === null
    ? null
    : { key: keyFor(component, operation, "template", template), effortRefusal };
}

export interface FailureAliases {
  readonly version: 1;
  readonly links?: ReadonlyMap<FailureCauseKey, FailureCauseKey>;
  readonly items?: ReadonlyMap<FailureCauseKey, number | null>;
}

const ADOPTED_ITEMS_V1 = new Map([
  [keyFor("delegation", "delegate_task", "effort", effortRefusals.mismatch), 9409],
]);
const CAUSE_KEY = /^fpv[1-9]\d{0,2}:[a-f0-9]{64}$/u;

export function resolveFailureCause(key: FailureCauseKey, aliases?: FailureAliases) {
  if (aliases !== undefined && aliases.version !== 1) return null;
  const visited = new Set<FailureCauseKey>();
  while (CAUSE_KEY.test(key) && !visited.has(key) && visited.size <= MAX_ALIAS_HOPS) {
    visited.add(key);
    const target = aliases?.links?.get(key);
    if (target === undefined) {
      const itemId = aliases?.items?.has(key) ? aliases.items.get(key) : ADOPTED_ITEMS_V1.get(key);
      if (itemId != null && (!Number.isSafeInteger(itemId) || itemId <= 0)) return null;
      return { key, itemId: itemId ?? null };
    }
    key = target;
  }
  return null;
}
