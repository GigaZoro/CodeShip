import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../serverSettings.ts";
import { ApiCreditSpend } from "./ApiCreditBalance.ts";

type TestSettings = Parameters<typeof ServerSettings.layerTest>[0];

/** ApiCreditBalance's other services, with every account's cycle spend read from `spendUsd`. */
export const layerWithSpend = (spendUsd: Effect.Effect<number>, settings?: TestSettings) =>
  Layer.mergeAll(
    Layer.succeed(ApiCreditSpend, {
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
