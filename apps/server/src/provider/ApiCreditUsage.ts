import type { ApiCreditUsageRow } from "@t3tools/contracts/apiCreditUsage";
import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ApiCreditBalance } from "./ApiCreditBalance.ts";

export function apiCreditUsageRows(
  providers: ReadonlyArray<ServerProvider>,
  credits: ReadonlyMap<ProviderInstanceId, ServerProviderApiCredit>,
): ReadonlyArray<ApiCreditUsageRow> {
  return providers
    .filter((provider) => provider.driver === "claudeAgent" && provider.billingKind !== "payPerUse")
    .map((plan) => ({
      planInstanceId: plan.instanceId,
      planName: plan.displayName ?? plan.instanceId,
      suggestedGrantUsd: (() => {
        const tier = plan.usageLimits?.plan?.toLowerCase().replace(/[\s_-]+/g, "");
        return [
          "max",
          "maxplan",
          "max5",
          "claudemaxsubscription",
          "claudemax5xsubscription",
        ].includes(tier ?? "")
          ? 100
          : ["ultra", "max20", "claudemax20xsubscription"].includes(tier ?? "")
            ? 200
            : null;
      })(),
      apiAccounts: providers.flatMap((provider) => {
        const credit = credits.get(provider.instanceId);
        return credit?.linkedPlanInstanceId === plan.instanceId
          ? [
              {
                instanceId: provider.instanceId,
                displayName: provider.displayName ?? provider.instanceId,
                credit,
              },
            ]
          : [];
      }),
    }));
}

export class ApiCreditUsage extends Context.Service<
  ApiCreditUsage,
  {
    readonly listRows: (
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<ReadonlyArray<ApiCreditUsageRow>>;
    readonly read: (
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<ReadonlyMap<ProviderInstanceId, ServerProviderApiCredit>>;
  }
>()("t3/provider/ApiCreditUsage") {}

const make = Effect.gen(function* () {
  const balances = yield* ApiCreditBalance;
  const read = Effect.fn("ApiCreditUsage.read")(function* (
    providers: ReadonlyArray<ServerProvider>,
  ) {
    const metered = yield* balances.meter;
    const result = new Map<ProviderInstanceId, ServerProviderApiCredit>();
    for (const provider of providers) {
      if (provider.driver !== "claudeAgent") continue;
      const credit = metered.get(provider.instanceId);
      // A charge may arrive between the registry snapshot and the meter read.
      // Always show its durable lock, even if the key was removed in the meantime.
      if (credit?.chargeStopped) {
        result.set(provider.instanceId, { ...credit, enabled: false });
        continue;
      }
      if (!provider.payPerUse) continue;
      if (provider.payPerUse.configurationError !== undefined) {
        result.set(provider.instanceId, provider.payPerUse);
        continue;
      }
      if (credit !== undefined) {
        // Metering has no access to the live credential. Keep the registry's stricter
        // decision after a key change, even if the previous key has time remaining.
        const { billingConfirmedUntil, ...measured } = credit;
        const registered = provider.payPerUse;
        const sameReview =
          !registered.unattested &&
          billingConfirmedUntil !== undefined &&
          registered.billingConfirmedUntil === billingConfirmedUntil &&
          registered.linkedPlanInstanceId === credit.linkedPlanInstanceId &&
          registered.grantUsd === credit.grantUsd &&
          registered.cycleEnd === credit.cycleEnd;
        result.set(provider.instanceId, {
          ...measured,
          ...(sameReview ? { billingConfirmedUntil } : { unattested: true as const }),
          ...(registered.enabled === undefined ? {} : { enabled: registered.enabled }),
        });
      }
    }
    return result;
  });
  return ApiCreditUsage.of({
    read,
    listRows: Effect.fn("ApiCreditUsage.listRows")(function* (
      providers: ReadonlyArray<ServerProvider>,
    ) {
      return apiCreditUsageRows(providers, yield* read(providers));
    }),
  });
});
export const layer = Layer.effect(ApiCreditUsage, make);
