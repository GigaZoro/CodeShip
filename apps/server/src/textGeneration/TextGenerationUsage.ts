import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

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

/** Where a provider runner reports each call it made; `TextGeneration` records what it gets. */
export const TextGenerationUsageSink = Context.Reference<
  (usage: ReadonlyArray<TextGenerationCallUsage>) => Effect.Effect<void>
>("t3/textGeneration/TextGenerationUsage/Sink", { defaultValue: () => () => Effect.void });

/** The thread and demand a one-shot call serves. Left unset, its usage is unattributed. */
export const TextGenerationAttribution = Context.Reference<{
  readonly threadId: ThreadId | null;
  readonly demandId: string | null;
}>("t3/textGeneration/TextGenerationUsage/Attribution", {
  defaultValue: () => ({ threadId: null, demandId: null }),
});

export const nonNegativeCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
