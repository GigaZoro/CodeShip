import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import type {
  ProviderApiCreditBillingConfirmation,
  ProviderApiCreditBillingReview,
} from "@t3tools/contracts/providerUsageLimits";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { isSecretReference, settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  apiCreditExpiresAt,
  planCapacityExpiresBeforeApiCredit,
} from "@t3tools/shared/usageLimits";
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

const isRecoveryError = Schema.is(ApiCreditRecoveryError);
const isCreditExhausted = Schema.is(ApiCreditBalance.ApiCreditExhausted);

export class ApiCreditRecovery extends Context.Service<
  ApiCreditRecovery,
  {
    readonly check: (instanceId: ProviderInstanceId) => Effect.Effect<void, ApiCreditRecoveryError>;
    readonly prepareBilling: (
      input: ProviderApiCreditBillingReview,
    ) => Effect.Effect<string, ApiCreditRecoveryError>;
    readonly confirmBilling: (
      input: ProviderApiCreditBillingConfirmation,
      chargeStoppedAt?: string,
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
    // Registry snapshots may predate a settings edit. A charge lift must work while
    // the switch is off, but a check may never spend against that disabled account.
    const readConfiguration = Effect.fn("ApiCreditRecovery.readConfiguration")(function* (
      instanceId: ProviderInstanceId,
      balance: ServerProviderApiCredit | undefined,
      now: number,
    ) {
      const entry = (yield* settings.getSettings).providerInstances[instanceId];
      const config = yield* decodeClaudeSettings(entry?.config ?? {});
      const legacy = config.billingKind === "payPerUse";
      if (
        entry?.driver !== "claudeAgent" ||
        !balance ||
        !(balance.grantUsd > 0) ||
        config.apiCreditGrantUsd !== balance.grantUsd ||
        !/^\d{4}-\d{2}-\d{2}T/.test(config.apiCreditCycleEnd) ||
        !Number.isFinite(Date.parse(config.apiCreditCycleEnd)) ||
        ApiCreditBalance.apiCreditCycle(config.apiCreditCycleEnd, now).cycleEnd !==
          balance.cycleEnd ||
        balance.linkedPlanInstanceId !== (legacy ? config.linkedPlanInstanceId : instanceId)
      )
        return yield* new ApiCreditRecoveryError({
          instanceId,
          detail:
            "Review the linked account, grant and expiration in Providers before confirming billing.",
        });
      return {
        config,
        legacy,
        enabled: entry.enabled !== false && (legacy || config.apiCreditsEnabled),
      };
    });
    const readKey = Effect.fn("ApiCreditRecovery.readKey")(function* (
      instanceId: ProviderInstanceId,
      config: ClaudeSettings,
    ) {
      const key = isSecretReference(config.apiKey)
        ? (yield* secrets.read([config.apiKey], { fresh: true }))[0]
        : settingsSecretLiteral(config.apiKey);
      if (!key?.trim())
        return yield* new ApiCreditRecoveryError({
          instanceId,
          detail: "Could not read the API key from its secret provider.",
        });
      return key;
    });
    const publicFailure = (instanceId: ProviderInstanceId) => (error: unknown) =>
      isRecoveryError(error)
        ? error
        : new ApiCreditRecoveryError({
            instanceId,
            detail: isCreditExhausted(error)
              ? error.reason
              : isCreditCheckError(error)
                ? `The credit check failed (HTTP ${error.status}). Review this account in Anthropic Console.`
                : "Could not verify this account's billing. Check its settings and secret provider.",
          });
    return ApiCreditRecovery.of({
      prepareBilling: Effect.fn("ApiCreditRecovery.prepareBilling")(function (input) {
        const { instanceId } = input;
        return Effect.gen(function* () {
          const balance = yield* balances.snapshot(instanceId);
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const { config } = yield* readConfiguration(instanceId, balance, now);
          return yield* balances.prepareBilling(input, yield* readKey(instanceId, config));
        }).pipe(Effect.mapError(publicFailure(instanceId)));
      }),
      confirmBilling: Effect.fn("ApiCreditRecovery.confirmBilling")(
        function (input, chargeStoppedAt) {
          const { instanceId } = input;
          return Effect.gen(function* () {
            const balance = yield* balances.snapshot(instanceId);
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            const { config } = yield* readConfiguration(instanceId, balance, now);
            if (!input.confirmedNoAutoReload) {
              return yield* new ApiCreditRecoveryError({
                instanceId,
                detail: ApiCreditBalance.BILLING_CONFIRMATION_REQUIRED,
              });
            }
            const key = yield* readKey(instanceId, config);
            yield* balances.confirmBilling(
              instanceId,
              key,
              input.confirmedUntil,
              input.reviewId,
              chargeStoppedAt,
            );
          }).pipe(Effect.mapError(publicFailure(instanceId)));
        },
      ),
      check: Effect.fn("ApiCreditRecovery.check")(function (instanceId) {
        return Effect.gen(function* () {
          const providers = yield* registry.getProviders;
          const provider = providers.find((entry) => entry.instanceId === instanceId);
          const isLegacyPayPerUse = provider?.billingKind === "payPerUse";
          if (
            provider?.driver !== "claudeAgent" ||
            (!isLegacyPayPerUse && provider.payPerUse === undefined)
          )
            return yield* new ApiCreditRecoveryError({
              instanceId,
              detail: "Configure this Claude account before checking credit.",
            });
          // Spend may have crossed the cap since the last meter, and this check is a paid call.
          const reading = (yield* balances.meter).get(instanceId);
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
              detail: ApiCreditBalance.grantStopReason(balance, reading),
            });
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const linkedPlan = providers.find(
            (entry) => entry.instanceId === balance.linkedPlanInstanceId,
          );
          const { config, enabled, legacy } = yield* readConfiguration(instanceId, balance, now);
          if (
            !enabled ||
            legacy !== isLegacyPayPerUse ||
            provider.availability === "unavailable" ||
            provider.payPerUse?.configurationError !== undefined ||
            provider.payPerUse?.enabled === false ||
            !provider.enabled ||
            !provider.installed ||
            provider.auth.status !== "authenticated" ||
            linkedPlan?.driver !== provider.driver ||
            !linkedPlan.enabled ||
            linkedPlan.billingKind === "payPerUse" ||
            (isLegacyPayPerUse && linkedPlan.instanceId === instanceId) ||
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
              Date.parse(apiCreditExpiresAt(balance)),
              now,
            )
          )
            return yield* new ApiCreditRecoveryError({
              instanceId,
              detail: "Plan capacity expires first. API credit checks wait until it is used.",
            });
          const apiKey = yield* readKey(instanceId, config);
          if (!(yield* balances.billingConfirmed(instanceId, apiKey)))
            return yield* new ApiCreditRecoveryError({
              instanceId,
              detail: ApiCreditBalance.BILLING_CONFIRMATION_REQUIRED,
            });
          if (balance.balanceState === "available") return;
          const finish = yield* balances.beginCheck(instanceId, "credit_check", apiKey);
          const result = yield* checkApiCredit({ apiKey }).pipe(
            Effect.tapError((error) =>
              Effect.gen(function* () {
                yield* balances.recordFailure(instanceId, provider.driver, error);
                // An explicit request rejection produced no message. A timeout, invalid response
                // or 2xx without usage could have spent money, so keep its receipt open.
                if (isCreditCheckError(error) && [400, 401, 402, 403, 429].includes(error.status)) {
                  yield* finish("not_sent");
                }
              }),
            ),
          );
          yield* finish(
            [
              {
                model: result.model,
                totals: {
                  uncachedInputTokens: result.inputTokens,
                  cachedInputTokens: result.cachedInputTokens,
                  cacheCreationTokens: result.cacheWriteInputTokens,
                  outputTokens: result.outputTokens,
                  reasoningTokens: 0,
                },
              },
            ],
            "success",
          );
          yield* balances.assertAvailable(instanceId);
        }).pipe(Effect.scoped, Effect.provide(context), Effect.mapError(publicFailure(instanceId)));
      }),
    });
  }),
);
