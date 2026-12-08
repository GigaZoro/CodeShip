import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { UsageReadError } from "@t3tools/contracts/usage";
import type { AccountSpend } from "../usage/UsageService.ts";
import * as ApiCreditBalance from "./ApiCreditBalance.ts";
import { layerNoSpend } from "./ApiCreditBalance.testkit.ts";

it.each([
  {
    driver: "claudeAgent",
    error: { error: "billing_error", message: "Credit balance is too low" },
    exhausted: true,
  },
  {
    driver: "claudeAgent",
    error: {
      status: 400,
      message:
        "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    },
    exhausted: true,
  },
  {
    driver: "claudeAgent",
    error: { status: 429, message: "Rate limit exceeded" },
    exhausted: false,
  },
  { driver: "codex", error: { code: "insufficient_quota" }, exhausted: false },
])(
  "classifies only Claude API credit exhaustion ($driver / $exhausted)",
  ({ driver, error, exhausted }) => {
    assert.equal(ApiCreditBalance.apiCreditExhaustion(driver, error) !== null, exhausted);
  },
);

it.each([
  {
    error: { error: "billing_error", message: "Auto-reload charged your payment method $50." },
    charged: true,
  },
  {
    error: new Error("billing_error", { cause: "Your payment was declined." }),
    charged: true,
  },
  {
    error: {
      message:
        "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    },
    charged: false,
  },
  { error: { status: 429, message: "Rate limit exceeded" }, charged: false },
  {
    error: {
      type: "result",
      is_error: true,
      result:
        'API Error: 402 {"type":"error","error":{"type":"invalid_request_error","message":"Your payment method was declined."}}',
    },
    charged: true,
  },
  {
    error: {
      type: "result",
      is_error: true,
      result: "Stopped after the turn limit while fixing the invoice payment charges.",
    },
    charged: false,
  },
])("reports Claude charges apart from an empty balance ($charged)", (row) => {
  assert.equal(ApiCreditBalance.apiCreditChargeReported(row.error), row.charged);
});

const grantInstance = ProviderInstanceId.make("claude_api");
const grantConfig = {
  linkedPlanInstanceId: ProviderInstanceId.make("claude_plan"),
  grantUsd: 10,
  cycleEnd: "2026-12-01T00:00:00.000Z",
};

const withMeteredSpend = <A, E>(
  spend: Ref.Ref<AccountSpend | "unreadable">,
  effect: Effect.Effect<A, E, ApiCreditBalance.ApiCreditBalance>,
) =>
  effect.pipe(
    Effect.provideServiceEffect(ApiCreditBalance.ApiCreditBalance, ApiCreditBalance.make),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(ApiCreditBalance.ApiCreditSpend, {
          readAccountSpend: (accounts) =>
            Ref.get(spend).pipe(
              Effect.flatMap((value) =>
                value === "unreadable"
                  ? Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "unreadable" }))
                  : Effect.succeed(new Map(accounts.map(({ instanceId }) => [instanceId, value]))),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        SqlitePersistence.layerMemory,
      ),
    ),
  );

it.effect.each([
  { name: "under the margin", spend: { spendUsd: 8.99, unpricedUsage: false }, stopped: false },
  { name: "at the margin", spend: { spendUsd: 9, unpricedUsage: false }, stopped: true },
  { name: "unpriced", spend: { spendUsd: 1, unpricedUsage: true }, stopped: true },
  { name: "unknown", spend: { spendUsd: null, unpricedUsage: false }, stopped: true },
  { name: "unreadable history", spend: "unreadable" as const, stopped: true },
])("stops an account at its grant less the safety margin: $name", ({ spend, stopped }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const metered = yield* Ref.make<AccountSpend | "unreadable">(spend);
    yield* withMeteredSpend(
      metered,
      Effect.gen(function* () {
        const balance = yield* ApiCreditBalance.ApiCreditBalance;
        yield* balance.configure(grantInstance, grantConfig);
        const result = yield* balance.assertAvailable(grantInstance).pipe(Effect.exit);
        assert.equal(result._tag === "Failure", stopped);
        const snapshot = yield* balance.snapshot(grantInstance);
        assert.equal(snapshot?.balanceState, stopped ? "exhausted" : "available");
        assert.equal(
          snapshot?.reason,
          stopped ? ApiCreditBalance.API_CREDIT_GRANT_USED_REASON : undefined,
        );
      }),
    );
  }),
);

it.effect("keeps the grant stop through successful calls until the cap or cycle allows more", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const metered = yield* Ref.make<AccountSpend | "unreadable">({
      spendUsd: 9.5,
      unpricedUsage: false,
    });
    yield* withMeteredSpend(
      metered,
      Effect.gen(function* () {
        const balance = yield* ApiCreditBalance.ApiCreditBalance;
        yield* balance.configure(grantInstance, grantConfig);
        assert.isTrue((yield* balance.meter).get(grantInstance)?.grantStopped);
        yield* balance.recordSuccess(grantInstance);
        assert.equal((yield* balance.snapshot(grantInstance))?.balanceState, "exhausted");
        yield* balance.configure(grantInstance, { ...grantConfig, grantUsd: 20 });
        yield* balance.assertAvailable(grantInstance);
        assert.equal((yield* balance.snapshot(grantInstance))?.grantStopped, undefined);
        yield* Ref.set(metered, { spendUsd: 19, unpricedUsage: false });
        yield* balance.assertAvailable(grantInstance).pipe(Effect.flip);
        yield* Ref.set(metered, { spendUsd: 0, unpricedUsage: false });
        yield* TestClock.setTime(Date.parse("2026-12-01T00:00:00.000Z"));
        assert.equal((yield* balance.snapshot(grantInstance))?.balanceState, "available");
      }),
    );
  }),
);

const unmetered = ProviderInstanceId.make("claude_unmetered");

it.effect("disables an account Anthropic reports charging and keeps it stopped", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const settings = yield* ServerSettings.ServerSettingsService;
    const balance = yield* ApiCreditBalance.make;
    yield* balance.configure(grantInstance, grantConfig);
    yield* balance.recordFailure(grantInstance, "claudeAgent", {
      type: "billing_error",
      message: "Auto-reload charged your card.",
    });
    assert.equal((yield* settings.getSettings).providerInstances[grantInstance]?.enabled, true);
    assert.equal(
      (
        (yield* settings.getSettings).providerInstances[grantInstance]?.config as
          | { apiCreditsEnabled?: boolean }
          | undefined
      )?.apiCreditsEnabled,
      false,
    );
    assert.equal(
      (yield* balance.snapshot(grantInstance))?.reason,
      ApiCreditBalance.API_CREDIT_CHARGE_REASON,
    );
    // A turn already running on the account succeeds afterwards, or the balance runs out.
    yield* balance.recordSuccess(grantInstance);
    yield* balance.recordFailure(grantInstance, "claudeAgent", {
      message: "Credit balance is too low",
    });
    yield* balance.recordSuccess(grantInstance);
    assert.equal(
      (yield* balance.assertAvailable(grantInstance).pipe(Effect.flip)).reason,
      ApiCreditBalance.API_CREDIT_CHARGE_REASON,
    );
    yield* balance.liftChargeStop(grantInstance);
    assert.equal((yield* balance.snapshot(grantInstance))?.balanceState, "available");
    yield* balance.recordFailure(unmetered, "claudeAgent", {
      type: "billing_error",
      message: "Auto-reload charged your card.",
    });
    assert.equal((yield* settings.getSettings).providerInstances[unmetered]?.enabled, true);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        layerNoSpend({
          providerInstances: {
            [grantInstance]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
            [unmetered]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
          },
        }),
        SqlitePersistence.layerMemory,
      ),
    ),
  ),
);

it.each([
  {
    now: "2028-02-28T12:00:00.000Z",
    start: "2028-01-31T12:00:00.000Z",
    end: "2028-02-29T12:00:00.000Z",
  },
  {
    now: "2028-02-29T12:00:00.000Z",
    start: "2028-02-29T12:00:00.000Z",
    end: "2028-03-31T12:00:00.000Z",
  },
  {
    now: "2029-02-28T12:00:00.000Z",
    start: "2029-02-28T12:00:00.000Z",
    end: "2029-03-31T12:00:00.000Z",
  },
])("advances monthly expiry without drifting after February: $now", ({ now, start, end }) => {
  assert.deepEqual(ApiCreditBalance.apiCreditCycle("2028-01-31T12:00:00.000Z", Date.parse(now)), {
    cycleStart: start,
    cycleEnd: end,
  });
});

it.effect(
  "persists refusal through restart and edits, clearing only on success or the next cycle",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claude_api");
      const config = {
        linkedPlanInstanceId: ProviderInstanceId.make("claude_plan"),
        grantUsd: 0.5,
        cycleEnd: "2026-11-30T12:00:00.000Z",
      };
      yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
      const first = yield* Effect.gen(function* () {
        const balance = yield* ApiCreditBalance.make;
        assert.equal(yield* balance.snapshot(instanceId), undefined);
        assert.equal(
          (yield* balance.assertAvailable(instanceId).pipe(Effect.flip))._tag,
          "ApiCreditExhausted",
        );
        yield* balance.configure(instanceId, config);
        yield* balance.recordFailure(
          instanceId,
          "claudeAgent",
          new Error("Credit balance is too low."),
        );
        yield* balance.recordCheckSpend(instanceId, 0.25);
        yield* balance.recordCheckSpend(instanceId, null);
        return yield* balance.snapshot(instanceId);
      }).pipe(Effect.scoped);
      yield* TestClock.adjust("5 days");
      yield* Effect.gen(function* () {
        const balance = yield* ApiCreditBalance.make;
        assert.deepEqual(yield* balance.snapshot(instanceId), first);
        yield* balance.configure(instanceId, { ...config, grantUsd: 1 });
        // Read without metering: the unpriced check would add CodeShip's own grant stop, which
        // its own tests cover; this one follows Anthropic's refusal alone.
        assert.equal((yield* balance.snapshot(instanceId))?.balanceState, "exhausted");
        yield* balance.recordFailure(instanceId, "claudeAgent", {
          status: 429,
          type: "rate_limit_error",
        });
        yield* balance.recordCheckSpend(instanceId, 1.5);
        assert.equal((yield* balance.snapshot(instanceId))?.balanceState, "exhausted");
        yield* balance.recordSuccess(instanceId);
        // Anthropic's refusal lifts; the unpriced check keeps CodeShip's own stop in its place.
        const succeeded = yield* balance.snapshot(instanceId);
        assert.equal(succeeded?.reason, ApiCreditBalance.API_CREDIT_GRANT_USED_REASON);
        assert.equal(succeeded?.grantStopped, true);
        assert.equal(succeeded?.spendUsd, 1.75);
        yield* balance.recordFailure(instanceId, "claudeAgent", "Credit balance is too low");
        yield* TestClock.setTime(Date.parse("2026-11-30T12:00:00.000Z"));
        yield* balance.assertAvailable(instanceId);
        const renewed = yield* balance.snapshot(instanceId);
        assert.equal(renewed?.spendUsd, 0);
        assert.equal(renewed?.unpricedUsage, false);
        assert.equal(renewed?.exhaustedAt, undefined);
        assert.equal(renewed?.cycleStart, "2026-11-30T12:00:00.000Z");
        assert.equal(renewed?.cycleEnd, "2026-12-30T12:00:00.000Z");
        assert.equal(renewed?.meteringStartedAt, first?.meteringStartedAt);
      }).pipe(Effect.scoped);
    }).pipe(Effect.provide(Layer.mergeAll(layerNoSpend(), SqlitePersistence.layerMemory))),
);

it.effect("migrates a legacy pay-per-use balance row onto its linked plan instance", () =>
  Effect.gen(function* () {
    const legacyId = ProviderInstanceId.make("claude_credits_work");
    const planId = ProviderInstanceId.make("claude_work");
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const balance = yield* ApiCreditBalance.make;
    yield* balance.configure(legacyId, {
      linkedPlanInstanceId: planId,
      grantUsd: 200,
      cycleEnd: "2026-12-01T00:00:00.000Z",
    });
    yield* balance.recordCheckSpend(legacyId, 12.5);
    yield* balance.recordFailure(legacyId, "claudeAgent", "Credit balance is too low.");
    yield* balance.configure(planId, {
      linkedPlanInstanceId: planId,
      grantUsd: 200,
      cycleEnd: "2026-12-01T00:00:00.000Z",
    });
    const migrated = yield* balance.snapshot(planId);
    assert.equal(migrated?.linkedPlanInstanceId, planId);
    assert.equal(migrated?.spendUsd, 12.5);
    assert.equal(migrated?.balanceState, "exhausted");
    assert.equal(yield* balance.snapshot(legacyId), undefined);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(layerNoSpend(), SqlitePersistence.layerMemory)),
  ),
);
