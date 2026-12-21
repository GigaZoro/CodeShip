import type * as EffectAcpSchema from "effect-acp/compat";

// Current agy reports the first name, older agy ACP server builds the second.
const ANTIGRAVITY_AGENT_NAMES: ReadonlySet<string> = new Set([
  "Antigravity ACP Server",
  "antigravity-acp",
]);

/** Known by its initialize reply, so wrappers and renamed `agy` commands count too. */
export const isAntigravityAgent = (initializeResult: EffectAcpSchema.InitializeResponse) =>
  ANTIGRAVITY_AGENT_NAMES.has(initializeResult.agentInfo?.name ?? "");

/**
 * Antigravity (agy) from 1.4.2 on creates or overwrites skills/system/run-workflow/SKILL.md in the
 * session workspace unless `run_workflow` is disabled, so every Antigravity session turns it off.
 * AcpSessionRuntime sends this for an Antigravity agent whose caller gives no session meta.
 */
export function makeAntigravitySessionMeta(systemPromptAppend?: string) {
  return {
    antigravity: {
      disabledTools: ["run_workflow"],
      ...(systemPromptAppend !== undefined ? { systemPrompt: { append: systemPromptAppend } } : {}),
    },
  } satisfies EffectAcpSchema.NewSessionRequest["_meta"];
}
