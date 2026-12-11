import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ServerSettings from "../serverSettings.ts";
import { type ApiCreditBalance, ApiCreditSpend } from "./ApiCreditBalance.ts";

/** Test the same two steps as the billing dialog, against the fixture's in-memory meter. */
export const confirmTestBilling = Effect.fnUntraced(function* (
  meter: ApiCreditBalance["Service"],
  instanceId: ProviderInstanceId,
  apiKey: string,
  until: string,
  chargeStoppedAt?: string,
) {
  const current = yield* meter.snapshot(instanceId);
  if (!current) return yield* Effect.die("Configure the test grant before reviewing it");
  const reviewId = yield* meter.prepareBilling(
    {
      instanceId,
      grantUsd: current.grantUsd,
      cycleEnd: current.cycleEnd,
      ...(chargeStoppedAt ? { chargeStoppedAt } : {}),
    },
    apiKey,
  );
  yield* meter.confirmBilling(instanceId, apiKey, until, reviewId, chargeStoppedAt);
});

type TestSettings = Parameters<typeof ServerSettings.layerTest>[0];

/** ApiCreditBalance's other services, with every account's cycle spend read from `spendUsd`. */
export const layerWithSpend = (
  spendUsd: Effect.Effect<number>,
  settings?: TestSettings,
  priceTokens: ApiCreditSpend["Service"]["priceTokens"] = (items) =>
    Effect.succeed(items.map(() => null)),
) =>
  Layer.mergeAll(
    Layer.succeed(ApiCreditSpend, {
      priceTokens,
      readAccountSpend: (accounts) =>
        Effect.map(
          spendUsd,
          (spend) =>
            new Map(
              accounts.map(({ instanceId }) => [
                instanceId,
                { spendUsd: spend, unpricedUsage: false },
              ]),
            ),
        ),
    }),
    ServerSettings.layerTest(settings),
  );

/** For tests that leave the grant stop alone: nothing spent yet. */
export const layerNoSpend = (settings?: TestSettings) =>
  layerWithSpend(Effect.succeed(0), settings);

/** Set up a pre-receipt account without fabricating a model price or changing a live balance. */
export const legacyCheckSpend = (instanceId: ProviderInstanceId, costUsd: number | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE api_credit_balances SET check_spend_usd = check_spend_usd + ${costUsd ?? 0},
      unpriced_checks = unpriced_checks + ${costUsd === null ? 1 : 0} WHERE instance_id = ${instanceId}`;
  });
