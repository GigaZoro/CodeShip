import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ApiCreditBalance from "./ApiCreditBalance.ts";
import { layerWithSpend } from "./ApiCreditBalance.testkit.ts";
import * as ApiCreditRecovery from "./ApiCreditRecovery.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

it.effect("checks Claude credit in expiry order and recovers only on metered success", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00Z"));
    const instanceId = ProviderInstanceId.make("claude_api");
    const api: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      billingKind: "payPerUse",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", type: "apiKey" },
      checkedAt: "2026-11-19T12:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const plan: ServerProvider = {
      ...api,
      instanceId: ProviderInstanceId.make("claude_plan"),
      billingKind: "plan",
      auth: { status: "authenticated", type: "oauth" },
    };
    const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([plan, api]);
    const requests = yield* Ref.make(0);
    const credential = yield* Ref.make("reviewed-key");
    const response = yield* Ref.make({ status: 429, code: "rate_limit_exceeded" });
    const spend = yield* Ref.make(0);
    const balances = yield* ApiCreditBalance.make.pipe(
      Effect.provide(
        layerWithSpend(Ref.get(spend), undefined, (items) =>
          Effect.sync(() => {
            assert.deepStrictEqual(items, [
              {
                model: "claude-haiku-4-5-20251001",
                totals: {
                  uncachedInputTokens: 2,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 1,
                  reasoningTokens: 0,
                },
              },
            ]);
            return [0.00001];
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const recovery = yield* ApiCreditRecovery.ApiCreditRecovery;
      const missing = yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.include(missing.detail, "Configure");
      assert.equal(yield* Ref.get(requests), 0);
      yield* balances.configure(instanceId, {
        linkedPlanInstanceId: plan.instanceId,
        grantUsd: 200,
        cycleEnd: "2026-12-01T00:00:00Z",
      });
      yield* balances.recordFailure(instanceId, "claudeAgent", {
        message: "Credit balance is too low",
      });
      const blocked = yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.include(blocked.detail, "Plan capacity expires first");
      assert.equal(yield* Ref.get(requests), 0);
      const planWithReset = (resetsAt: string): ServerProvider => ({
        ...plan,
        usageLimits: {
          checkedAt: plan.checkedAt,
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 0, resetsAt },
          ],
        },
      });
      yield* Ref.set(providers, [planWithReset("2026-11-20T00:00:00.000Z"), api]);
      yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal(yield* Ref.get(requests), 0);
      yield* Ref.set(providers, [planWithReset("2026-12-10T00:00:00.000Z"), api]);
      const unsafe = yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.include(unsafe.detail, "Confirm");
      assert.equal(yield* Ref.get(requests), 0);
      const review = {
        instanceId,
        grantUsd: 200,
        cycleEnd: "2026-12-01T00:00:00.000Z",
      };
      const form = {
        instanceId,
        confirmedNoAutoReload: true as const,
        confirmedUntil: "2026-11-29T12:00:00.000Z",
      };
      const forged = { ...form, reviewId: "no-such-review" };
      assert.isTrue(
        yield* Effect.isFailure(recovery.confirmBilling(forged)),
        "Only a review of this credential can confirm it",
      );
      assert.isFalse(yield* balances.billingConfirmed(instanceId, "reviewed-key"));
      // A secret can change behind the same reference while the user is reading Console.
      const stale = yield* recovery.prepareBilling(review);
      yield* Ref.set(credential, "replacement-key");
      yield* recovery.confirmBilling({ ...form, reviewId: stale }).pipe(Effect.flip);
      assert.isFalse(yield* balances.billingConfirmed(instanceId, "replacement-key"));
      assert.equal(yield* Ref.get(requests), 0);
      const reviewId = yield* recovery.prepareBilling(review);
      yield* recovery.confirmBilling({ ...form, reviewId });
      yield* recovery.confirmBilling({ ...form, reviewId }).pipe(Effect.flip);
      const credit = (yield* balances.snapshot(instanceId))!;
      const late = planWithReset("2026-12-10T00:00:00.000Z");
      yield* Ref.set(providers, [
        late,
        { ...api, payPerUse: { ...credit, configurationError: "Duplicate API key" } },
      ]);
      yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal(
        yield* Ref.get(requests),
        0,
        "A stale balance cannot override a configuration error",
      );
      yield* Ref.set(providers, [late, api]);
      yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal((yield* balances.snapshot(instanceId))?.balanceState, "exhausted");
      yield* Ref.set(response, { status: 400, code: "invalid_request_error" });
      yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal((yield* balances.snapshot(instanceId))?.balanceState, "exhausted");
      yield* Ref.set(response, { status: 200, code: "" });
      yield* recovery.check(instanceId);
      const recovered = yield* balances.snapshot(instanceId);
      assert.equal(recovered?.balanceState, "available");
      assert.equal(recovered?.spendUsd, 0.00001);
      assert.equal(yield* Ref.get(requests), 3);
      yield* recovery.check(instanceId);
      assert.equal(yield* Ref.get(requests), 3);
      yield* Ref.set(spend, Number.NaN);
      const unreadable = yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.include(unreadable.detail, "Spending is unknown");
      assert.notInclude(unreadable.detail, "next cycle");
      assert.equal(yield* Ref.get(requests), 3);
      yield* Ref.set(spend, 190);
      yield* balances.meter;
      const stopped = yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal(stopped.detail, ApiCreditBalance.API_CREDIT_GRANT_USED_REASON);
      assert.equal(yield* Ref.get(requests), 3);
      // A stale enabled registry entry is not consent to retry a reported charge.
      yield* Ref.set(spend, 0);
      yield* balances.recordFailure(instanceId, "claudeAgent", {
        type: "billing_error",
        message: "Auto-reload charged your card.",
      });
      const charged = yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal(charged.detail, ApiCreditBalance.API_CREDIT_CHARGE_REASON);
      const chargeStoppedAt = (yield* balances.snapshot(instanceId))!.exhaustedAt!;
      const lifting = yield* recovery.prepareBilling({ ...review, chargeStoppedAt });
      yield* Ref.set(credential, "rotated-after-charge");
      yield* recovery
        .confirmBilling({ ...form, reviewId: lifting }, chargeStoppedAt)
        .pipe(Effect.flip);
      assert.isTrue((yield* balances.snapshot(instanceId))?.chargeStopped);
      assert.equal(yield* Ref.get(requests), 3);
      assert.equal((yield* balances.snapshot(instanceId))?.balanceState, "exhausted");
      const reviewed = yield* recovery.prepareBilling({ ...review, chargeStoppedAt });
      yield* recovery.confirmBilling({ ...form, reviewId: reviewed }, chargeStoppedAt);
      yield* balances.recordFailure(instanceId, "claudeAgent", {
        message: "Credit balance is too low",
      });
      yield* Ref.set(response, { status: 402, code: "payment_required" });
      yield* recovery.check(instanceId).pipe(Effect.flip);
      const rejected = (yield* balances.snapshot(instanceId))!;
      assert.equal(rejected.stopKind, "charge_reported");
      assert.isTrue(rejected.chargeStopped);
      yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal(yield* Ref.get(requests), 4);
      const lift = yield* recovery.prepareBilling({
        ...review,
        chargeStoppedAt: rejected.exhaustedAt!,
      });
      yield* recovery.confirmBilling({ ...form, reviewId: lift }, rejected.exhaustedAt!);
      const after = (yield* balances.snapshot(instanceId))!;
      assert.equal(after.stopKind, "provider_refused");
      assert.isFalse(after.unpricedUsage);
      assert.equal(after.spendUsd, 0.00001);
      assert.equal(yield* Ref.get(requests), 4);
      yield* Ref.set(response, { status: 500, code: "api_error" });
      yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal((yield* balances.snapshot(instanceId))?.stopKind, "missing_usage");
      yield* recovery.check(instanceId).pipe(Effect.flip);
      assert.equal(yield* Ref.get(requests), 5);
    }).pipe(
      Effect.provide(
        ApiCreditRecovery.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ApiCreditBalance.ApiCreditBalance, balances),
              Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Ref.get(providers) }),
              Layer.mock(SecretResolver.SecretResolver)({
                read: (_, options) => {
                  assert.equal(options?.mode, "refresh_all_keep_good");
                  return Ref.get(credential).pipe(Effect.map((key) => [key]));
                },
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [instanceId]: {
                    driver: "claudeAgent",
                    enabled: true,
                    config: {
                      billingKind: "payPerUse",
                      apiKey: { provider: "onepassword", reference: "op://Test/Claude/key" },
                      linkedPlanInstanceId: plan.instanceId,
                      apiCreditGrantUsd: 200,
                      apiCreditCycleEnd: "2026-12-01T00:00:00Z",
                    },
                  },
                },
              }),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.gen(function* () {
                    yield* Ref.update(requests, (count) => count + 1);
                    const current = yield* Ref.get(response);
                    return HttpClientResponse.fromWeb(
                      request,
                      Response.json(
                        current.status === 200
                          ? {
                              model: "claude-haiku-4-5-20251001",
                              usage: { input_tokens: 2, output_tokens: 1 },
                            }
                          : {
                              error: {
                                type: current.code,
                                message:
                                  current.status === 400
                                    ? "Credit balance is too low"
                                    : "upstream failure",
                              },
                            },
                        { status: current.status },
                      ),
                    );
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
