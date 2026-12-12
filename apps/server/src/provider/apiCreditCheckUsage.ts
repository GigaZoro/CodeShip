import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UsageTokenTotals } from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { UsageService } from "../usage/UsageService.ts";

const Tokens = Schema.Array(Schema.Struct({ model: Schema.String, totals: UsageTokenTotals }));
const encode = Schema.encodeSync(Schema.fromJsonString(Tokens));
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Tokens));
const valid = Schema.is(Tokens);

export type AuxiliarySource = "text_generation" | "credit_check";
export type AuxiliaryUsage = typeof Tokens.Type;
export type FinishCheck = (usage: AuxiliaryUsage | "not_sent") => Effect.Effect<void>;

function complete(usage: AuxiliaryUsage): boolean {
  return (
    valid(usage) &&
    usage.length > 0 &&
    usage.every(
      ({ model, totals }) =>
        model.trim().length > 0 &&
        totals.uncachedInputTokens +
          totals.cachedInputTokens +
          totals.cacheCreationTokens +
          totals.outputTokens >
          0,
    )
  );
}

/**
 * Only unresolved, API-funded attempts live here. Reserve an unknown charge before dispatch so
 * a crash, interruption or stale binary still sees unpriced_checks. A known price transfers once
 * to the existing cycle total. Missing counts can never be priced from a later subscription call.
 */
export const makeApiCreditCheckUsage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settle = Effect.fn("ApiCreditCheckUsage.settle")(
    function* (id: number, cost: number) {
      const [receipt] = yield* sql<{
        instance_id: string;
        cycle_end: string;
        source: AuxiliarySource;
      }>`
      DELETE FROM api_credit_check_usage
        WHERE check_id = ${id} AND (${cost} > 0 OR tokens_json IS NULL)
        RETURNING instance_id, cycle_end, source`;
      if (!receipt) return;
      yield* sql`UPDATE api_credit_balances SET unpriced_checks = unpriced_checks - 1,
      check_spend_usd = check_spend_usd + ${cost},
      probe_spend_usd = CASE WHEN ${receipt.source} = 'credit_check'
        THEN COALESCE(probe_spend_usd, 0) + ${cost} ELSE probe_spend_usd END
      WHERE instance_id = ${receipt.instance_id} AND cycle_end = ${receipt.cycle_end}
        AND unpriced_checks > 0`;
    },
    sql.withTransaction,
    Effect.orDie,
  );

  const reserve = Effect.fn("ApiCreditCheckUsage.reserve")(
    function* (
      instanceId: ProviderInstanceId,
      source: AuxiliarySource,
      cycleEnd: string,
      binding: string,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const reserved = yield* sql`UPDATE api_credit_balances
      SET unpriced_checks = unpriced_checks + 1,
        probe_count_in_cycle = CASE WHEN ${source} = 'credit_check'
          THEN COALESCE(probe_count_in_cycle, 0) + 1 ELSE probe_count_in_cycle END
      WHERE instance_id = ${instanceId} AND cycle_end = ${cycleEnd} AND cycle_end > ${now}
        AND grant_stopped_at IS NULL AND charge_stopped_at IS NULL AND unpriced_checks = 0
        AND billing_binding = ${binding} AND billing_confirmed_at <= ${now} AND billing_confirmed_until > ${now}
        AND (balance_state = 'available' OR ${source} = 'credit_check')
      RETURNING instance_id`;
      if (reserved.length === 0) return undefined;
      const [row] = yield* sql<{ check_id: number }>`
      INSERT INTO api_credit_check_usage (instance_id, cycle_end, source, started_at)
      VALUES (${instanceId}, ${cycleEnd}, ${source}, ${now}) RETURNING check_id`;
      if (!row) return yield* Effect.die("Missing API credit check receipt");
      const finish: FinishCheck = (usage) =>
        usage === "not_sent"
          ? settle(row.check_id, 0)
          : !complete(usage)
            ? Effect.void
            : sql`UPDATE api_credit_check_usage SET tokens_json = ${encode(usage)}
          WHERE check_id = ${row.check_id} AND tokens_json IS NULL`.pipe(
                Effect.asVoid,
                Effect.orDie,
              );
      return { id: row.check_id, finish };
    },
    sql.withTransaction,
    Effect.orDie,
  );

  const reprice = Effect.fn("ApiCreditCheckUsage.reprice")(function* (
    pricing: Pick<UsageService["Service"], "priceTokens">,
  ) {
    const pending = yield* sql<{ check_id: number; tokens_json: string }>`
      SELECT c.check_id, c.tokens_json FROM api_credit_check_usage c
      JOIN api_credit_balances b ON b.instance_id = c.instance_id AND b.cycle_end = c.cycle_end
      WHERE c.tokens_json IS NOT NULL AND b.unpriced_checks > 0`.pipe(Effect.orDie);
    for (const row of pending) {
      const usage = Option.getOrUndefined(decode(row.tokens_json));
      if (!usage || !complete(usage)) continue;
      const prices = yield* pricing.priceTokens(usage).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not price pending Claude API usage", {
            reason: error.reason,
          }).pipe(Effect.as([] as ReadonlyArray<number | null>)),
        ),
      );
      if (
        prices.length !== usage.length ||
        !prices.every((p) => p !== null && Number.isFinite(p) && p > 0)
      )
        continue;
      const cost = prices.reduce<number>((sum, price) => sum + (price ?? 0), 0);
      if (Number.isFinite(cost)) yield* settle(row.check_id, cost);
    }
  });

  return { reserve, reprice };
});
