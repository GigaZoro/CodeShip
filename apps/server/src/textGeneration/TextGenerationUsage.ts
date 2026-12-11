import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";

/** One model's tokens in one provider call. Null is unknown, never zero; input includes cache. */
export interface TextGenerationCallUsage {
  readonly model: string | null;
  readonly inputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
}

export const unknownCallUsage = (model: string | null): TextGenerationCallUsage => ({
  model,
  inputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  outputTokens: null,
});

/**
 * Where a provider runner reports the measured usage of the calls it made. `TextGeneration` writes
 * what it collects once the generation ends. Must be synchronous and nonthrowing.
 */
export const TextGenerationUsageSink = Context.Reference<
  (usage: ReadonlyArray<TextGenerationCallUsage>) => void
>("t3/textGeneration/TextGenerationUsage/Sink", { defaultValue: () => () => {} });

/** A call admitted on API credit must stop if the grant disappears before launch. */
export const TextGenerationRequiresApiCredit = Context.Reference<boolean>(
  "t3/textGeneration/RequiresApiCredit",
  { defaultValue: () => false },
);

/** The thread and demand a one-shot call serves. Left unset, its usage is unattributed. */
export const TextGenerationAttribution = Context.Reference<{
  readonly threadId: ThreadId | null;
  readonly demandId: string | null;
}>("t3/textGeneration/TextGenerationUsage/Attribution", {
  defaultValue: () => ({ threadId: null, demandId: null }),
});

export const nonNegativeCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
