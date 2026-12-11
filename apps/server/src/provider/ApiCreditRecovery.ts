import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { isSecretReference, settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { planCapacityExpiresBeforeApiCredit } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";
import * as ApiCreditBalance from "./ApiCreditBalance.ts";
import { ApiCreditCheckError, checkApiCredit } from "./ApiCreditCheck.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const isCreditCheckError = Schema.is(ApiCreditCheckError);
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

export class ApiCreditRecoveryError extends Schema.TaggedError<ApiCreditRecoveryError>()(
  "ApiCreditRecoveryError",
  { instanceId: ProviderInstanceId, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ApiCreditRecovery extends Context.Service<
  ApiCreditRecovery,
  {
    readonly check: (instanceId: ProviderInstanceId) => Effect.Effect<void, ApiCreditRecoveryError>;
    readonly confirmBilling: (
      input: { readonly instanceId: ProviderInstanceId; readonly confirmedNoAutoReload: true; readonly confirmedUntil: string },
      liftChargeStop?: boolean,
    ) => Effect.Effect<void, ApiCreditRecoveryError>;
  }
>()("t3/provider/ApiCreditRecovery") {}

export const layer = Layer.effect(
  ApiCreditRecovery,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const settings = yield* ServerSettings.ServerSettingsService;
    const secrets = yield* SecretResolver.SecretResolver;
    const balances = yield* ApiCreditBalance.ApiCreditBalance;
    // The check captures its HTTP/process services when the service is built.
    const context = yield* Effect.context<Effect.Services<ReturnType<typeof checkApiCredit>>>();
    const readKey = Effect.fn("ApiCreditRecovery.readKey")(function* (instanceId:ProviderInstanceId, config:ClaudeSettings) {
      const key = isSecretReference(config.apiKey)
        ? (yield* secrets.read([config.apiKey]))[0]
        : settingsSecretLiteral(config.apiKey);
      if (!key?.trim()) return yield* new ApiCreditRecoveryError({
        instanceId, detail: "Could not read the API key from its secret provider.",
      });
      return key;
    });
    const publicFailure = (instanceId:ProviderInstanceId) => (error:unknown) =>
      Schema.is(ApiCreditRecoveryError)(error) ? error : new ApiCreditRecoveryError({
        instanceId,
        detail: Schema.is(ApiCreditBalance.ApiCreditExhausted)(error) ? error.reason
          : isCreditCheckError(error) ? `The credit check failed (HTTP ${error.status}). Review this account in Anthropic Console.`
          : "Could not verify this account's billing. Check its settings and secret provider.",
      });
    return ApiCreditRecovery.of({
      confirmBilling: Effect.fn("ApiCreditRecovery.confirmBilling")(function (input, liftChargeStop = false) {
        const { instanceId } = input;
        return Effect.gen(function* () {
          const entry = (yield* settings.getSettings).providerInstances[instanceId];
          const config = yield* decodeClaudeSettings(entry?.config ?? {});
          const balance = yield* balances.snapshot(instanceId);
          if (!input.confirmedNoAutoReload || entry?.driver !== "claudeAgent" || !balance ||
              config.apiCreditGrantUsd !== balance.grantUsd || !Number.isFinite(Date.parse(config.apiCreditCycleEnd)) ||
              balance.linkedPlanInstanceId !== (config.billingKind === "payPerUse" ? config.linkedPlanInstanceId : instanceId)) {
            return yield* new ApiCreditRecoveryError({instanceId,detail:"Review the linked account, grant and expiration in Providers before confirming billing."});
          }
          const key = yield* readKey(instanceId, config);
          yield* balances.confirmBilling(instanceId, key, input.confirmedUntil, liftChargeStop);
        }).pipe(Effect.mapError(publicFailure(instanceId)));
      }),
      check: Effect.fn("ApiCreditRecovery.check")(function (instanceId) {
        return Effect.gen(function* () {
          const providers = yield* registry.getProviders;
          const provider = providers.find((entry) => entry.instanceId === instanceId);
          const isLegacyPayPerUse = provider?.billingKind === "payPerUse";
          if (
            provider?.driver !== "claudeAgent" ||
            (!isLegacyPayPerUse && provider.payPerUse === undefined)
          )
            return yield* new ApiCreditRecoveryError({ instanceId, detail: "Configure this Claude account before checking credit." });
          // Spend may have crossed the cap since the last meter, and this check is a paid call.
          yield* balances.meter;
          const balance = yield* balances.snapshot(instanceId);
          if (balance === undefined)
            return yield* new ApiCreditRecoveryError({
              instanceId,
              detail: "Configure this account's linked plan, grant and cycle end first.",
            });
          // A credit check is itself a paid call, and Anthropic accepting it would not lift the cap.
          if (balance.stopKind === "charge_reported")
            return yield* new ApiCreditRecoveryError({
              instanceId,
              detail: ApiCreditBalance.API_CREDIT_CHARGE_REASON,
            });
          if (balance.grantStopped || balance.unpricedUsage)
            return yield* new ApiCreditRecoveryError({
              instanceId,
              detail: ApiCreditBalance.API_CREDIT_GRANT_USED_REASON,
            });
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const linkedPlan = providers.find(
            (entry) => entry.instanceId === balance.linkedPlanInstanceId,
          );
          const entry = (yield* settings.getSettings).providerInstances[instanceId];
          const config = yield* decodeClaudeSettings(entry?.config ?? {});
          if (
            !provider.enabled ||
            (!isLegacyPayPerUse && !config.apiCreditsEnabled) ||
            !provider.installed ||
            provider.auth.status !== "authenticated" ||
            linkedPlan?.driver !== "claudeAgent" ||
            !linkedPlan.enabled ||
            linkedPlan.billingKind === "payPerUse" ||
            (isLegacyPayPerUse && linkedPlan.instanceId === instanceId) ||
            !(balance.grantUsd > 0) ||
            !Number.isFinite(Date.parse(balance.cycleEnd)) ||
            Date.parse(balance.cycleEnd) <= now
          )
            return yield* new ApiCreditRecoveryError({
              instanceId,
              detail:
                "Configure a valid Claude API credits key, monthly grant, and cycle end before checking credit.",
            });
          if (
            planCapacityExpiresBeforeApiCredit(
              providers,
              provider.driver,
              Date.parse(balance.cycleEnd),
              now,
            )
          )
            return yield* new ApiCreditRecoveryError({
              instanceId,
              detail: "Plan capacity expires first. API credit checks wait until it is used.",
            });
          const apiKey = yield* readKey(instanceId, config);
          if (!(yield* balances.billingConfirmed(instanceId, apiKey)))
            return yield* new ApiCreditRecoveryError({instanceId, detail: ApiCreditBalance.BILLING_CONFIRMATION_REQUIRED});
          if (balance.balanceState === "available") return;
          const finish = yield* balances.beginCheck(instanceId, "credit_check", apiKey);
          const result = yield* checkApiCredit({ apiKey }).pipe(
            Effect.tapError((error) => Effect.gen(function* () {
              yield* balances.recordFailure(instanceId, provider.driver, error);
              // An explicit request rejection produced no message. A timeout, invalid response
              // or 2xx without usage could have spent money, so keep its receipt open.
              if (isCreditCheckError(error) && [400, 401, 403, 429].includes(error.status)) {
                yield* finish("not_sent");
              }
            })),
          );
          yield* finish([{
            model: result.model,
            totals: {
              uncachedInputTokens: result.inputTokens,
              cachedInputTokens: result.cachedInputTokens,
              cacheCreationTokens: result.cacheWriteInputTokens,
              outputTokens: result.outputTokens,
              reasoningTokens: 0,
            },
          }]);
          yield* balances.recordSuccess(instanceId);
          yield* balances.assertAvailable(instanceId);
        }).pipe(
          Effect.provide(context),
          Effect.mapError(publicFailure(instanceId)),
        );
      }),
    });
  }),
);
