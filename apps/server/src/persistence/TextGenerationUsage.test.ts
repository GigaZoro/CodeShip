import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "./Sqlite.ts";
import * as TextGenerationUsage from "./TextGenerationUsage.ts";

it.effect("keeps unknown counts and an unattributed demand as null, not zero", () =>
  Effect.gen(function* () {
    const repository = yield* TextGenerationUsage.TextGenerationUsageRepository;
    yield* repository.record([
      {
        operation: "generateThreadTitle",
        providerInstanceId: "work",
        driver: "claudeAgent",
        model: "claude-haiku",
        threadId: "thread:usage",
        demandId: `demand:${"c".repeat(64)}`,
        inputTokens: 120,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        outputTokens: 8,
        occurredAt: "2026-11-25T23:59:59.000Z",
      },
      {
        operation: "generateCommitMessage",
        providerInstanceId: "work",
        driver: "codex",
        model: null,
        threadId: null,
        demandId: null,
        inputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        occurredAt: "2026-11-26T00:00:01.000Z",
      },
    ]);

    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly driver: string;
      readonly operation: string;
      readonly demand_id: string | null;
      readonly input_tokens: number | null;
      readonly cache_write_tokens: number | null;
    }>`SELECT driver, operation, demand_id, input_tokens, cache_write_tokens
       FROM text_generation_usage ORDER BY usage_id`;
    assert.deepStrictEqual(rows, [
      {
        operation: "generateThreadTitle",
        driver: "claudeAgent",
        demand_id: `demand:${"c".repeat(64)}`,
        input_tokens: 120,
        cache_write_tokens: 0,
      },
      {
        operation: "generateCommitMessage",
        driver: "codex",
        demand_id: null,
        input_tokens: null,
        cache_write_tokens: null,
      },
    ]);
  }).pipe(
    Effect.provide(
      TextGenerationUsage.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
  ),
);
