import { stripTerminalEscapes } from "@t3tools/shared/redaction";

export const effortRefusals = {
  mismatch: "effort_catalog_mismatch",
  bypass: "effort_catalog_bypass",
  unverified: "effort_catalog_unverified",
} as const;

type EffortRefusal = (typeof effortRefusals)[keyof typeof effortRefusals];

const EFFORT_REFUSAL =
  /^(?:(?:the )?model\s+["'`]?(?:<MODEL>|[\w.-]{1,128})["'`]?\s+)?does not support\s+["'`]?reasoning[_ -]?effort\s*=\s*(?:<EFFORT>|[\w-]{1,32})["'`]?[.!]?$/iu;

export function classifyEffortRefusal(input: {
  readonly code?: string | null;
  readonly maskedTemplate?: string | null;
  readonly message?: string | null;
  readonly catalogAdvertised?: boolean | null;
  readonly variant?: { readonly provider?: string | null } | null;
}): EffortRefusal | null {
  if (input.variant?.provider !== "codex") return null;
  if (
    input.code !== "reasoning_effort_refused" &&
    ((input.code != null && input.code !== "option_not_supported") ||
      ![input.maskedTemplate, input.message].some(
        (value) =>
          typeof value === "string" &&
          value.length <= 4_096 &&
          EFFORT_REFUSAL.test(stripTerminalEscapes(value).trim()),
      ))
  ) {
    return null;
  }
  if (input.catalogAdvertised === true) return effortRefusals.mismatch;
  if (input.catalogAdvertised === false) return effortRefusals.bypass;
  return effortRefusals.unverified;
}
