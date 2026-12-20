import type * as EffectAcpSchema from "effect-acp/compat";

/**
 * Antigravity (agy) from 1.4.2 on creates or overwrites skills/system/run-workflow/SKILL.md in the
 * session workspace unless `run_workflow` is disabled, so every Antigravity session turns it off,
 * whichever adapter starts it.
 */
export function makeAntigravitySessionMeta(systemPromptAppend?: string) {
  return {
    antigravity: {
      disabledTools: ["run_workflow"],
      ...(systemPromptAppend !== undefined ? { systemPrompt: { append: systemPromptAppend } } : {}),
    },
  } satisfies EffectAcpSchema.NewSessionRequest["_meta"];
}
