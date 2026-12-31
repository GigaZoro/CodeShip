import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { UsageReadError } from "@t3tools/contracts/usage";
import type { AccountSpend } from "../usage/UsageService.ts";
import * as ApiCreditBalance from "./ApiCreditBalance.ts";
import type { CreditStopReport } from "./ApiCreditStops.ts";
import {
  confirmTestBilling,
  layerNoSpend,
  layerWithSpend,
  legacyCheckSpend,
} from "./ApiCreditBalance.testkit.ts";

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
    assert.equal(
      ApiCreditBalance.apiCreditFailure(driver, error)?.kind === "provider_refused",
      exhausted,
    );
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
  { error: "api error: 402 payment_required", charged: true },
  { error: "API Error: 402", charged: true },
  { error: "API Error: 4020", charged: false },
  { error: "API Error: credit balance is too low. Auto-reload was declined.", charged: true },
  { error: { type: "billing_error", message: "Card declined." }, charged: true },
  { error: { type: "payment_required" }, charged: true },
  { error: "API Error: Credit balance is too low. Please purchase credits.", charged: false },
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
const checkTokens = [
  {
    model: "example",
    totals: {
      uncachedInputTokens: 1,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 1,
      reasoningTokens: 0,
    },
  },
] as const;
const grantConfig = {
  linkedPlanInstanceId: ProviderInstanceId.make("claude_plan"),
  grantUsd: 10,
  cycleEnd: "2026-12-01T00:00:00.000Z",
};

const withMeteredSpend = <A, E>(
  spend: Ref.Ref<AccountSpend | "unreadable">,
  effect: Effect.Effect<A, E, ApiCreditBalance.ApiCreditBalance>,
  publishCreditStops?: (report: CreditStopReport) => Effect.Effect<void>,
) =>
  effect.pipe(
    Effect.provideServiceEffect(ApiCreditBalance.ApiCreditBalance, ApiCreditBalance.make),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(ApiCreditBalance.ApiCreditSpend, {
          ...(publishCreditStops ? { publishCreditStops } : {}),
          priceTokens: (items) => Effect.succeed(items.map(() => null)),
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
        if (stopped && (spend === "unreadable" || spend.unpricedUsage || spend.spendUsd === null)) {
          assert.equal(snapshot?.stopKind, "meter_fault");
          assert.isNull(snapshot?.spendUsd);
          assert.include(snapshot!.reason!, "Spending is unknown");
          yield* balance.configure(grantInstance, { ...grantConfig, grantUsd: 20 });
          assert.equal((yield* balance.snapshot(grantInstance))?.stopKind, "meter_fault");
        } else {
          assert.equal(
            snapshot?.reason,
            stopped ? ApiCreditBalance.API_CREDIT_GRANT_USED_REASON : undefined,
          );
        }
      }),
    );
  }),
);

it.effect("keeps a refused plan on OAuth when credits become available mid-session", () =>
  Effect.gen(function* () {
    const checkedAt = "2026-11-19T12:00:00.000Z";
    yield* TestClock.setTime(Date.parse(checkedAt));
    const spend = yield* Ref.make<AccountSpend | "unreadable">({
      spendUsd: 0,
      unpricedUsage: false,
    });
    yield* withMeteredSpend(
      spend,
      Effect.gen(function* () {
        const meter = yield* ApiCreditBalance.ApiCreditBalance;
        const instanceId = grantConfig.linkedPlanInstanceId;
        const choose = (planOnly: boolean) =>
          ApiCreditBalance.resolveClaudeUseApiCredits({
            instanceId,
            settings: {
              billingKind: "plan",
              apiCreditsEnabled: true,
              apiKey: "fixture",
              apiCreditGrantUsd: grantConfig.grantUsd,
              apiCreditCycleEnd: grantConfig.cycleEnd,
            },
            model: "claude-opus",
            planRefused: true,
            planOnly,
            apiCreditBalance: Option.some(meter),
            getProviderSnapshot: Effect.succeed({
              instanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              installed: true,
              status: "ready" as const,
              version: "2.1.0",
              checkedAt,
              auth: { status: "authenticated" as const, funding: "included" as const },
              models: [],
              slashCommands: [],
              skills: [],
            }),
          });
        assert.isFalse(yield* choose(true));
        yield* meter.configure(instanceId, grantConfig);
        yield* meter.meter;
        yield* confirmTestBilling(meter, instanceId, "fixture", grantConfig.cycleEnd);
        assert.isTrue(yield* choose(false));
        assert.isFalse(yield* choose(true));
      }),
    );
  }),
);

it.effect("publishes provider stops, billing lifts and rollover without another meter scan", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const spend = yield* Ref.make<AccountSpend | "unreadable">({
      spendUsd: 1,
      unpricedUsage: false,
    });
    const reports: CreditStopReport[] = [];
    const last = () => reports.at(-1)?.accounts.map(({ stopKind }) => stopKind);
    yield* withMeteredSpend(
      spend,
      Effect.gen(function* () {
        const meter = yield* ApiCreditBalance.ApiCreditBalance;
        yield* meter.configure(grantInstance, grantConfig);
        yield* meter.meter;
        yield* meter.recordFailure(grantInstance, "claudeAgent", "API Error: 402");
        assert.deepEqual(last(), ["charge_reported"]);
        const charged = yield* meter.snapshot(grantInstance);
        yield* confirmTestBilling(
          meter,
          grantInstance,
          "fixture",
          grantConfig.cycleEnd,
          charged?.exhaustedAt,
        );
        assert.deepEqual(last(), []);
        yield* meter.recordFailure(grantInstance, "claudeAgent", "Credit balance is too low");
        assert.deepEqual(last(), ["provider_refused"]);
        assert.equal(reports.at(-1)?.accounts[0]?.spendUsd, 1);
        // A timed-out credit check leaves an open receipt on the refused account.
        yield* Effect.scoped(meter.beginCheck(grantInstance, "credit_check", "fixture"));
        assert.equal((yield* meter.snapshot(grantInstance))?.stopKind, "missing_usage");
        assert.deepEqual(last(), ["missing_usage"]);
        assert.isTrue(reports.at(-1)?.accounts[0]?.unpricedUsage);
        yield* TestClock.setTime(Date.parse(grantConfig.cycleEnd));
        yield* meter.snapshot(grantInstance);
        assert.deepEqual(last(), []);
      }),
      (report) =>
        Effect.sync(() => {
          reports.push(report);
        }),
    );
  }),
);

it.effect("rebuilds the stop report on restart without reading history or adding it twice", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const reports: CreditStopReport[] = [];
    let scans = 0;
    yield* Effect.gen(function* () {
      const meter = yield* ApiCreditBalance.make;
      yield* meter.configure(grantInstance, grantConfig);
      yield* legacyCheckSpend(grantInstance, 1);
      yield* meter.meter;
      reports.length = 0;
      const restarted = yield* ApiCreditBalance.make;
      assert.equal(scans, 1);
      assert.deepEqual(
        reports.at(-1)?.accounts.map(({ stopKind, spendUsd }) => [stopKind, spendUsd]),
        [["grant_reached", 9]],
      );
      assert.equal((yield* restarted.meter).get(grantInstance)?.spendUsd, 9);
    }).pipe(
      Effect.provideService(ApiCreditBalance.ApiCreditSpend, {
        priceTokens: () => Effect.succeed([]),
        readAccountSpend: () =>
          Effect.sync(() => {
            scans++;
            return new Map([[grantInstance, { spendUsd: 8, unpricedUsage: false }]]);
          }),
        publishCreditStops: (report) =>
          Effect.sync(() => {
            reports.push(report);
          }),
      }),
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(ServerSettings.layerTest(), SqlitePersistence.layerMemory)),
  ),
);

it.effect.each([
  { error: "API Error: 402", kind: "charge_reported" },
  { error: "Credit balance is too low", kind: "provider_refused" },
] as const)(
  "never publishes check spend alone as total spend after restart for $kind",
  ({ error, kind }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
      const reports: CreditStopReport[] = [];
      const make = ApiCreditBalance.make.pipe(
        Effect.provideService(ApiCreditBalance.ApiCreditSpend, {
          priceTokens: () => Effect.succeed([]),
          readAccountSpend: () =>
            Effect.succeed(new Map([[grantInstance, { spendUsd: 2, unpricedUsage: false }]])),
          publishCreditStops: (report) =>
            Effect.sync(() => {
              reports.push(report);
            }),
        }),
      );
      const meter = yield* make;
      yield* meter.configure(grantInstance, grantConfig);
      yield* legacyCheckSpend(grantInstance, 0.25);
      yield* meter.meter;
      yield* meter.recordFailure(grantInstance, "claudeAgent", error);
      assert.equal(reports.at(-1)?.accounts[0]?.spendUsd, 2.25);
      const restarted = yield* make;
      assert.equal(reports.at(-1)?.accounts[0]?.stopKind, kind);
      assert.isNull(reports.at(-1)?.accounts[0]?.spendUsd);
      yield* restarted.meter;
      assert.equal(reports.at(-1)?.accounts[0]?.spendUsd, 2.25);
      yield* restarted.configure(grantInstance, { ...grantConfig, grantUsd: 20 });
      assert.equal((yield* restarted.snapshot(grantInstance))?.stopKind, kind);
      assert.equal(reports.at(-1)?.accounts[0]?.stopKind, kind);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(ServerSettings.layerTest(), SqlitePersistence.layerMemory)),
    ),
);

it.effect.each([
  "cycle correction",
  "legacy balance",
  "correction during a live request",
  "correction before a late success",
] as const)("reports a stop without a receipt through restart and merge after a %s", (source) =>
  Effect.gen(function* () {
    const observed = "2026-11-19T12:00:00.000Z";
    const corrected = "2026-11-19T12:05:00.000Z";
    const reports: CreditStopReport[] = [];
    let scans = 0;
    const make = ApiCreditBalance.make.pipe(
      Effect.provideService(ApiCreditBalance.ApiCreditSpend, {
        priceTokens: () => Effect.succeed([0.25]),
        readAccountSpend: (accounts) =>
          Effect.sync(() => {
            scans++;
            return new Map(
              accounts.map(({ instanceId }) => [instanceId, { spendUsd: 0, unpricedUsage: false }]),
            );
          }),
        publishCreditStops: (report) =>
          Effect.sync(() => {
            reports.push(report);
          }),
      }),
    );
    yield* TestClock.setTime(Date.parse(observed));
    const meter = yield* make;
    yield* meter.configure(grantInstance, grantConfig);
    const legacy = source === "legacy balance";
    const config = !legacy ? { ...grantConfig, cycleEnd: "2026-12-02T00:00:00.000Z" } : grantConfig;
    if (!legacy) {
      yield* confirmTestBilling(meter, grantInstance, "fixture", grantConfig.cycleEnd);
      const finish = yield* meter.beginCheck(grantInstance, "text_generation", "fixture");
      yield* finish(checkTokens);
      assert.equal((yield* meter.snapshot(grantInstance))?.spendUsd, 0.25);
      const cancel =
        source === "correction during a live request"
          ? yield* meter.beginCheck(grantInstance, "text_generation", "fixture")
          : undefined;
      yield* TestClock.setTime(Date.parse(corrected));
      yield* meter.configure(grantInstance, config);
      if (cancel) yield* cancel("not_sent");
      if (source === "correction before a late success") {
        yield* TestClock.adjust("1 minute");
        yield* meter.recordSuccess(grantInstance);
      }
    } else {
      yield* legacyCheckSpend(grantInstance, null);
    }
    const previousScans = scans;
    const checkReport = (instanceId: ProviderInstanceId) => {
      const accounts = reports.at(-1)!.accounts;
      assert.lengthOf(accounts, 1);
      assert.include(accounts[0]!, {
        instanceId,
        stopKind: "missing_usage",
        unpricedUsage: true,
        exhaustedAt: legacy ? observed : corrected,
      });
    };
    if (!legacy) checkReport(grantInstance);
    yield* TestClock.adjust("1 minute");
    reports.length = 0;
    const restarted = yield* make;
    checkReport(grantInstance);
    const plan = config.linkedPlanInstanceId;
    // The newer companion has no unresolved spend of its own.
    yield* restarted.configure(ProviderInstanceId.make("newer"), config);
    yield* restarted.configure(plan, config);
    checkReport(plan);
    const held = yield* restarted.snapshot(plan);
    assert.equal(held?.balanceState, "exhausted");
    assert.equal(held?.stopKind, "missing_usage");
    assert.equal(held?.exhaustedAt, reports.at(-1)?.accounts[0]?.exhaustedAt);
    assert.equal(scans, previousScans);
    yield* TestClock.adjust("1 hour");
    yield* restarted.meter;
    checkReport(plan);
    yield* TestClock.adjust("1 hour");
    yield* restarted.assertAvailable(plan).pipe(Effect.flip);
    assert.equal((yield* restarted.snapshot(plan))?.exhaustedAt, held?.exhaustedAt);
    checkReport(plan);
    yield* TestClock.setTime(Date.parse(config.cycleEnd));
    assert.equal((yield* restarted.snapshot(plan))?.balanceState, "available");
    assert.deepEqual(reports.at(-1)?.accounts, []);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(ServerSettings.layerTest(), SqlitePersistence.layerMemory)),
  ),
);

it.effect("keeps a meter fault distinct from a spent grant and rejects invalid debits", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const metered = yield* Ref.make<AccountSpend | "unreadable">("unreadable");
    yield* withMeteredSpend(
      metered,
      Effect.gen(function* () {
        const balance = yield* ApiCreditBalance.ApiCreditBalance;
        yield* balance.configure(grantInstance, grantConfig);
        for (const spendUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
          yield* Ref.set(metered, { spendUsd, unpricedUsage: false });
          const held = (yield* balance.meter).get(grantInstance)!;
          assert.equal(held.stopKind, "meter_fault");
          assert.equal(held.spendUsd, null);
          assert.equal(held.estimatedRemainingUsd, null);
          assert.include(held.reason!, "Spending is unknown");
          const blocked = yield* balance.assertAvailable(grantInstance).pipe(Effect.flip);
          assert.equal(blocked.reason, held.reason);
        }
        yield* Ref.set(metered, { spendUsd: 0, unpricedUsage: false });
        yield* balance.assertAvailable(grantInstance);
      }),
    );
  }),
);

it.effect.each([grantConfig.cycleEnd, "2026-11-01T00:00:00.000Z"])(
  "keeps the grant stop through successful calls until the cap or cycle allows more (anchor %s)",
  (anchor) =>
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
          yield* balance.configure(grantInstance, { ...grantConfig, cycleEnd: anchor });
          assert.isTrue((yield* balance.meter).get(grantInstance)?.grantStopped);
          yield* balance.recordSuccess(grantInstance);
          assert.equal((yield* balance.snapshot(grantInstance))?.balanceState, "exhausted");
          yield* balance.configure(grantInstance, { ...grantConfig, grantUsd: 20 });
          const raised = yield* balance.snapshot(grantInstance);
          assert.isUndefined(raised?.stopKind);
          assert.isFalse(raised?.unpricedUsage);
          assert.isTrue(raised?.unattested);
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

it.effect.each([
  { source: "text_generation", price: 0.125, allowed: true },
  { source: "credit_check", price: 9, allowed: false },
] as const)(
  "waits for a live $source receipt and checks the settled cost before admission",
  ({ source, price, allowed }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
      const balance = yield* ApiCreditBalance.make.pipe(
        Effect.provide(layerWithSpend(Effect.succeed(0), undefined, () => Effect.succeed([price]))),
      );
      yield* balance.configure(grantInstance, grantConfig);
      yield* confirmTestBilling(balance, grantInstance, "receipt-key", grantConfig.cycleEnd);
      const finish = yield* balance.beginCheck(grantInstance, source, "receipt-key");
      const live = (yield* balance.meter).get(grantInstance);
      assert.equal(live?.balanceState, "available");
      assert.isFalse(live?.unpricedUsage);
      assert.isUndefined(live?.grantStopped);
      assert.isUndefined(live?.stopKind);
      const restarted = yield* ApiCreditBalance.make.pipe(Effect.provide(layerNoSpend()));
      assert.equal((yield* restarted.snapshot(grantInstance))?.stopKind, "missing_usage");
      yield* balance.beginCheck(grantInstance, source, "receipt-key").pipe(Effect.flip);
      const waiting = yield* balance
        .assertAvailable(grantInstance)
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      yield* balance.meter;
      assert.isUndefined(waiting.pollUnsafe(), "Do not spend against an unsettled receipt");
      yield* finish(checkTokens);
      assert.equal((yield* Fiber.join(waiting))._tag, allowed ? "Success" : "Failure");
      const settled = (yield* balance.meter).get(grantInstance);
      assert.equal(settled?.spendUsd, price);
      assert.equal(settled?.stopKind, allowed ? undefined : "grant_reached");
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { source: "text_generation", price: 0.25, stopped: false },
  { source: "credit_check", price: 9, stopped: true },
] as const)(
  "settles $source before a snapshot without another admission or meter read",
  ({ source, price, stopped }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
      const balance = yield* ApiCreditBalance.make.pipe(
        Effect.provide(layerWithSpend(Effect.succeed(0), undefined, () => Effect.succeed([price]))),
      );
      yield* balance.configure(grantInstance, grantConfig);
      yield* confirmTestBilling(balance, grantInstance, "receipt-key", grantConfig.cycleEnd);
      const finish = yield* balance.beginCheck(grantInstance, source, "receipt-key");
      yield* finish(checkTokens);
      const snapshot = yield* balance.snapshot(grantInstance);
      assert.equal(snapshot?.spendUsd, price);
      assert.isFalse(snapshot?.unpricedUsage);
      assert.equal(snapshot?.grantStopped === true, stopped);
      assert.equal(snapshot?.balanceState, stopped ? "exhausted" : "available");
      assert.equal(snapshot?.stopKind, stopped ? "grant_reached" : undefined);
      assert.equal((yield* balance.meter).get(grantInstance)?.spendUsd, price);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["correction", "merge"] as const)(
  "keeps a failed request repriceable after a cycle %s",
  (mode) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
      const price = yield* Ref.make<number | null>(null);
      const balance = yield* ApiCreditBalance.make.pipe(
        Effect.provide(
          layerWithSpend(Effect.succeed(0), undefined, () =>
            Ref.get(price).pipe(Effect.map((p) => [p])),
          ),
        ),
      );
      yield* balance.configure(grantInstance, grantConfig);
      yield* confirmTestBilling(balance, grantInstance, "receipt-key", grantConfig.cycleEnd);
      const finish = yield* balance.beginCheck(grantInstance, "text_generation", "receipt-key");
      const waiting = yield* balance
        .assertAvailable(grantInstance)
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      yield* balance.meter;
      assert.isUndefined(waiting.pollUnsafe());
      yield* finish(checkTokens, "failure");
      assert.equal((yield* Fiber.join(waiting))._tag, "Failure");
      assert.equal((yield* balance.snapshot(grantInstance))?.stopKind, "pricing_unavailable");
      const corrected = { ...grantConfig, cycleEnd: "2026-12-02T00:00:00.000Z" };
      const account = mode === "merge" ? grantConfig.linkedPlanInstanceId : grantInstance;
      if (mode === "merge") {
        yield* TestClock.adjust("1 minute");
        yield* balance.configure(ProviderInstanceId.make("more_recent"), corrected);
      }
      yield* balance.configure(account, corrected);
      assert.equal((yield* balance.snapshot(account))?.stopKind, "pricing_unavailable");
      yield* Ref.set(price, 0.125);
      const settled = (yield* balance.meter).get(account);
      assert.equal(settled?.spendUsd, 0.125);
      assert.isFalse(settled?.unpricedUsage);
      assert.isTrue(settled?.unattested);
      assert.equal((yield* balance.meter).get(account)?.spendUsd, 0.125);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("waits for a live receipt across an overlapping cycle correction", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const balance = yield* ApiCreditBalance.make.pipe(
      Effect.provide(layerWithSpend(Effect.succeed(0), undefined, () => Effect.succeed([9]))),
    );
    yield* balance.configure(grantInstance, grantConfig);
    yield* confirmTestBilling(balance, grantInstance, "receipt-key", grantConfig.cycleEnd);
    const finish = yield* balance.beginCheck(grantInstance, "text_generation", "receipt-key");
    yield* balance.configure(grantInstance, {
      ...grantConfig,
      cycleEnd: "2026-12-02T00:00:00.000Z",
    });
    const waiting = yield* balance
      .assertAvailable(grantInstance)
      .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
    yield* balance.meter;
    assert.isUndefined(waiting.pollUnsafe());
    yield* finish(checkTokens);
    assert.equal((yield* Fiber.join(waiting))._tag, "Failure");
    const settled = yield* balance.snapshot(grantInstance);
    assert.equal(settled?.stopKind, "grant_reached");
    assert.equal(settled?.spendUsd, 9);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("rechecks an interrupted receipt when it is abandoned during the spend read", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const started = yield* Deferred.make<void>();
    const reading = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const spend = Effect.gen(function* () {
      if (yield* Deferred.isDone(started)) {
        yield* Deferred.succeed(reading, undefined);
        yield* Deferred.await(resume);
      }
      return 0;
    });
    const balance = yield* ApiCreditBalance.make.pipe(Effect.provide(layerWithSpend(spend)));
    yield* balance.configure(grantInstance, grantConfig);
    yield* confirmTestBilling(balance, grantInstance, "receipt-key", grantConfig.cycleEnd);
    const request = yield* Effect.gen(function* () {
      yield* balance.beginCheck(grantInstance, "text_generation", "receipt-key");
      yield* Deferred.succeed(started, undefined);
      return yield* Effect.never;
    }).pipe(Effect.scoped, Effect.forkScoped);
    yield* Deferred.await(started);
    const admission = yield* balance
      .assertAvailable(grantInstance)
      .pipe(Effect.exit, Effect.forkScoped);
    yield* Deferred.await(reading);
    yield* Fiber.interrupt(request);
    yield* Deferred.succeed(resume, undefined);
    assert.equal((yield* Fiber.join(admission))._tag, "Failure");
    assert.equal((yield* balance.snapshot(grantInstance))?.stopKind, "missing_usage");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([{ spendUsd: 1 }, { spendUsd: 9 }, { spendUsd: null }])(
  "never overwrites an abandoned receipt report with an earlier history read (spend $spendUsd)",
  ({ spendUsd }) =>
    Effect.gen(function* () {
      const now = "2026-11-19T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now));
      const started = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const reports: CreditStopReport[] = [];
      const meter = yield* ApiCreditBalance.make.pipe(
        Effect.provideService(ApiCreditBalance.ApiCreditSpend, {
          priceTokens: () => Effect.succeed([]),
          readAccountSpend: () =>
            Effect.gen(function* () {
              if (yield* Deferred.isDone(started)) {
                yield* Deferred.succeed(reading, undefined);
                yield* Deferred.await(resume);
                return new Map([[grantInstance, { spendUsd, unpricedUsage: false }]]);
              }
              return new Map([[grantInstance, { spendUsd: 1, unpricedUsage: false }]]);
            }),
          publishCreditStops: (report) =>
            Effect.sync(() => {
              reports.push(report);
            }),
        }),
      );
      yield* meter.configure(grantInstance, grantConfig);
      yield* confirmTestBilling(meter, grantInstance, "fixture", grantConfig.cycleEnd);
      const producer = yield* Effect.gen(function* () {
        yield* meter.beginCheck(grantInstance, "text_generation", "fixture");
        yield* Deferred.succeed(started, undefined);
        return yield* Effect.never;
      }).pipe(Effect.scoped, Effect.forkScoped);
      yield* Deferred.await(started);
      const scan = yield* meter.meter.pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      yield* Fiber.interrupt(producer);
      const abandoned = reports.at(-1)?.accounts;
      yield* TestClock.adjust("1 minute");
      yield* Deferred.succeed(resume, undefined);
      const scanned = (yield* Fiber.join(scan)).get(grantInstance);
      assert.equal(abandoned?.[0]?.stopKind, "missing_usage");
      assert.equal(abandoned?.[0]?.exhaustedAt, now);
      assert.deepEqual(
        reports.at(-1)?.accounts,
        abandoned?.map((row) => ({ ...row, spendUsd })),
      );
      assert.equal(scanned?.exhaustedAt, now);
      assert.equal(scanned?.stopKind, "missing_usage");
      assert.isTrue(scanned?.unpricedUsage);
      yield* TestClock.adjust("1 hour");
      yield* meter.meter;
      assert.equal((yield* meter.snapshot(grantInstance))?.exhaustedAt, now);
      assert.equal(reports.at(-1)?.accounts[0]?.exhaustedAt, now);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(ServerSettings.layerTest(), SqlitePersistence.layerMemory)),
    ),
);

it.effect(
  "prices only complete receipts once across concurrent checks, restarts and cycle rollover",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
      const cold = yield* ApiCreditBalance.make.pipe(Effect.provide(layerNoSpend()));
      yield* cold.configure(grantInstance, grantConfig);
      yield* confirmTestBilling(cold, grantInstance, "receipt-key", grantConfig.cycleEnd);
      const attempts = yield* Effect.all(
        [
          cold.beginCheck(grantInstance, "text_generation", "receipt-key").pipe(Effect.exit),
          cold.beginCheck(grantInstance, "credit_check", "receipt-key").pipe(Effect.exit),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(attempts.filter((exit) => exit._tag === "Success").length, 1);
      const winner = attempts.find((exit) => exit._tag === "Success");
      if (!winner || winner._tag !== "Success") return yield* Effect.die("Missing reservation");
      const receipt = [
        {
          model: "example",
          totals: {
            uncachedInputTokens: 3,
            cachedInputTokens: 1,
            cacheCreationTokens: 0,
            outputTokens: 1,
            reasoningTokens: 0,
          },
        },
      ];
      yield* winner.value(receipt);
      yield* winner.value("not_sent");
      assert.equal((yield* cold.meter).get(grantInstance)?.stopKind, "pricing_unavailable");
      const warm = yield* ApiCreditBalance.make.pipe(
        Effect.provide(layerWithSpend(Effect.succeed(0), undefined, () => Effect.succeed([0.125]))),
      );
      yield* Effect.all([warm.meter, warm.meter], { concurrency: "unbounded" });
      yield* winner.value(receipt);
      yield* warm.assertAvailable(grantInstance);
      assert.equal((yield* warm.meter).get(grantInstance)?.spendUsd, 0.125);
      const late = yield* warm.beginCheck(grantInstance, "text_generation", "receipt-key");
      yield* TestClock.setTime(Date.parse(grantConfig.cycleEnd));
      yield* warm.assertAvailable(grantInstance);
      yield* warm.recordFailure(
        grantInstance,
        "claudeAgent",
        new Error("Credit balance is too low."),
      );
      yield* late(receipt, "success");
      assert.equal((yield* warm.snapshot(grantInstance))?.stopKind, "provider_refused");
      assert.equal((yield* warm.meter).get(grantInstance)?.spendUsd, 0);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

const unmetered = ProviderInstanceId.make("claude_unmetered");

it.effect("binds local billing confirmation to this key, grant, and earlier expiration", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00Z"));
    const meter = yield* ApiCreditBalance.make;
    yield* meter.configure(grantInstance, grantConfig);
    assert.isTrue((yield* meter.snapshot(grantInstance))?.unattested);
    const authorized = (key: string) => meter.billingConfirmed(grantInstance, key);
    assert.isFalse(yield* authorized("fixture-one"));
    const expires = "2026-11-20T12:00:00.000Z";
    const review = {
      instanceId: grantInstance,
      grantUsd: grantConfig.grantUsd,
      cycleEnd: grantConfig.cycleEnd,
    };
    const prepare = () => meter.prepareBilling(review, "fixture-one");
    const submit = (id: string) => meter.confirmBilling(grantInstance, "fixture-one", expires, id);
    const unchanged = yield* prepare();
    yield* meter.configure(grantInstance, grantConfig);
    yield* submit(unchanged);
    const stale = yield* prepare();
    yield* meter.configure(grantInstance, { ...grantConfig, grantUsd: 11 });
    yield* meter.configure(grantInstance, grantConfig);
    yield* submit(stale).pipe(Effect.flip);
    const replaced = yield* prepare();
    const pending = yield* prepare();
    yield* submit(replaced).pipe(Effect.flip);
    yield* TestClock.adjust("15 minutes");
    yield* submit(pending).pipe(Effect.flip);
    assert.isFalse(yield* authorized("fixture-one"));
    const confirm = (until: string) =>
      confirmTestBilling(meter, grantInstance, "fixture-one", until);
    yield* confirm("2026-11-18T12:00:00.000Z").pipe(Effect.flip);
    yield* confirm(expires);
    assert.isTrue(yield* authorized("fixture-one"));
    assert.isFalse(yield* authorized("fixture-two"));
    yield* TestClock.setTime(Date.parse(expires));
    assert.isFalse(yield* authorized("fixture-one"));
    yield* confirm("2099-01-01T00:00:00.000Z");
    assert.equal(
      (yield* meter.snapshot(grantInstance))?.billingConfirmedUntil,
      grantConfig.cycleEnd,
    );
    const oldGrant = yield* prepare();
    yield* meter.configure(grantInstance, { ...grantConfig, grantUsd: 11 });
    yield* meter
      .confirmBilling(grantInstance, "fixture-one", grantConfig.cycleEnd, oldGrant)
      .pipe(Effect.flip);
    yield* prepare().pipe(Effect.flip);
    assert.isFalse(yield* authorized("fixture-one"));
    yield* confirm(grantConfig.cycleEnd);
    yield* meter.recordFailure(grantInstance, "claudeAgent", {
      type: "billing_error",
      message: "Payment declined",
    });
    assert.isFalse(yield* authorized("fixture-one"));
    yield* confirm(grantConfig.cycleEnd).pipe(Effect.flip);
    assert.equal((yield* meter.snapshot(grantInstance))?.stopKind, "charge_reported");
    yield* confirmTestBilling(
      meter,
      grantInstance,
      "fixture-one",
      grantConfig.cycleEnd,
      "2026-11-18T12:00:00.000Z",
    ).pipe(Effect.flip);
    assert.isFalse(yield* authorized("fixture-one"));
    const reviewingFirstCharge = yield* meter.prepareBilling(
      { ...review, grantUsd: 11, chargeStoppedAt: expires },
      "fixture-one",
    );
    yield* meter.recordFailure(grantInstance, "claudeAgent", {
      type: "billing_error",
      message: "Second payment declined",
    });
    assert.isTrue(
      yield* Effect.isFailure(
        meter.confirmBilling(
          grantInstance,
          "fixture-one",
          grantConfig.cycleEnd,
          reviewingFirstCharge,
          expires,
        ),
      ),
      "A later report invalidates an open charge review even in the same millisecond",
    );
    yield* confirmTestBilling(meter, grantInstance, "fixture-one", grantConfig.cycleEnd, expires);
    assert.isTrue(yield* authorized("fixture-one"));
    yield* TestClock.setTime(Date.parse(grantConfig.cycleEnd));
    assert.isFalse(yield* authorized("fixture-one"));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(layerNoSpend(), SqlitePersistence.layerMemory)),
  ),
);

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
    yield* TestClock.setTime(Date.parse("2026-12-03T12:00:00.000Z"));
    assert.equal((yield* balance.snapshot(grantInstance))?.stopKind, "charge_reported");
    yield* balance.beginCheck(grantInstance, "credit_check", "receipt-key").pipe(Effect.flip);
    assert.equal((yield* balance.snapshot(grantInstance))?.balanceState, "exhausted");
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
        yield* legacyCheckSpend(instanceId, 0.25);
        yield* legacyCheckSpend(instanceId, null);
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
        yield* legacyCheckSpend(instanceId, 1.5);
        assert.equal((yield* balance.snapshot(instanceId))?.balanceState, "exhausted");
        yield* balance.recordSuccess(instanceId);
        // Anthropic's refusal lifts; the unpriced check keeps CodeShip's own stop in its place.
        const succeeded = yield* balance.snapshot(instanceId);
        assert.include(succeeded!.reason!, "Spending is unknown");
        assert.equal(succeeded?.exhaustedAt, first?.checkedAt);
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

it.effect.each(["cycle edit", "later legacy stop", "later corrected stop"] as const)(
  "keeps the first unresolved receipt when merging with a %s",
  (source) =>
    Effect.gen(function* () {
      const started = "2026-11-19T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(started));
      const reports: CreditStopReport[] = [];
      const make = ApiCreditBalance.make.pipe(
        Effect.provideService(ApiCreditBalance.ApiCreditSpend, {
          priceTokens: () => Effect.succeed([]),
          readAccountSpend: (accounts) =>
            Effect.succeed(
              new Map(
                accounts.map(({ instanceId }) => [
                  instanceId,
                  { spendUsd: 0, unpricedUsage: false },
                ]),
              ),
            ),
          publishCreditStops: (report) =>
            Effect.sync(() => {
              reports.push(report);
            }),
        }),
      );
      const balance = yield* make;
      yield* balance.configure(grantInstance, grantConfig);
      yield* legacyCheckSpend(grantInstance, 0.25);
      yield* confirmTestBilling(balance, grantInstance, "fixture", grantConfig.cycleEnd);
      yield* Effect.scoped(balance.beginCheck(grantInstance, "text_generation", "fixture"));
      assert.equal((yield* balance.snapshot(grantInstance))?.exhaustedAt, started);
      yield* TestClock.adjust("5 minutes");
      const corrected = { ...grantConfig, cycleEnd: "2026-12-02T00:00:00.000Z" };
      if (source !== "cycle edit") {
        const newer = ProviderInstanceId.make("newer");
        yield* balance.configure(newer, grantConfig);
        if (source === "later legacy stop") yield* legacyCheckSpend(newer, null);
        else {
          yield* legacyCheckSpend(newer, 0.5);
          yield* balance.configure(newer, corrected);
        }
      }
      const plan = grantConfig.linkedPlanInstanceId;
      yield* balance.configure(plan, source === "later legacy stop" ? grantConfig : corrected);
      assert.equal((yield* balance.snapshot(plan))?.exhaustedAt, started);
      assert.equal(reports.at(-1)?.accounts[0]?.exhaustedAt, started);
      yield* TestClock.adjust("1 hour");
      const restarted = yield* make;
      const held = (yield* restarted.meter).get(plan);
      assert.equal(held?.stopKind, "missing_usage");
      assert.equal(held?.exhaustedAt, started);
      assert.equal(reports.at(-1)?.accounts[0]?.exhaustedAt, started);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(ServerSettings.layerTest(), SqlitePersistence.layerMemory)),
    ),
);

it.effect("keeps every companion's spend and lock when a newer account looks available", () =>
  Effect.gen(function* () {
    const planId = ProviderInstanceId.make("claude_plan");
    const first = ProviderInstanceId.make("claude_first_credits");
    const last = ProviderInstanceId.make("claude_last_credits");
    const config = { ...grantConfig, linkedPlanInstanceId: planId };
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00Z"));
    const balance = yield* ApiCreditBalance.make;
    yield* balance.configure(first, config);
    yield* legacyCheckSpend(first, 1.25);
    yield* legacyCheckSpend(first, null);
    yield* balance.meter;
    yield* balance.recordFailure(first, "claudeAgent", {
      type: "billing_error",
      message: "Credit balance is too low. Auto-reload was declined.",
    });
    assert.equal((yield* balance.snapshot(first))?.stopKind, "charge_reported");
    yield* TestClock.adjust("1 minute");
    yield* balance.configure(last, config);
    yield* legacyCheckSpend(last, 2.5);
    yield* balance.configure(planId, config);
    yield* balance.configure(planId, config);
    const merged = yield* balance.snapshot(planId);
    assert.equal(merged?.spendUsd, 3.75);
    assert.isTrue(merged?.unpricedUsage);
    assert.isTrue(merged?.grantStopped);
    assert.equal(merged?.stopKind, "charge_reported");
    assert.isUndefined(yield* balance.snapshot(first));
    assert.isUndefined(yield* balance.snapshot(last));
    yield* balance.beginCheck(planId, "credit_check", "receipt-key").pipe(Effect.flip);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(layerNoSpend(), SqlitePersistence.layerMemory)),
  ),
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
    yield* legacyCheckSpend(legacyId, 12.5);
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

it.effect.each([0.125, 9])(
  "keeps the settled balance visible while pricing a live receipt costing %s",
  (price) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
      const pricing = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const balance = yield* ApiCreditBalance.make.pipe(
        Effect.provide(
          layerWithSpend(Effect.succeed(0), undefined, () =>
            Deferred.succeed(pricing, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.as([price]),
            ),
          ),
        ),
      );
      yield* balance.configure(grantInstance, grantConfig);
      yield* confirmTestBilling(balance, grantInstance, "receipt-key", grantConfig.cycleEnd);
      const before = yield* balance.snapshot(grantInstance);
      const finish = yield* balance.beginCheck(grantInstance, "text_generation", "receipt-key");
      const live = yield* balance.snapshot(grantInstance);
      const settling = yield* finish(checkTokens).pipe(Effect.forkScoped);
      yield* Deferred.await(pricing);
      const reading = yield* balance
        .snapshot(grantInstance)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.yieldNow;
      const during = reading.pollUnsafe();
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(settling);
      const after = yield* balance.snapshot(grantInstance);
      assert.deepEqual(live, before);
      assert.equal(during?._tag, "Success", "snapshot must not wait for pricing");
      assert.equal(
        during?._tag === "Success" && during.value?.balanceState,
        "available",
        "the live receipt must stay masked through pricing",
      );
      assert.deepEqual(yield* Fiber.join(reading), before);
      assert.equal(after?.spendUsd, price);
      assert.equal(after?.stopKind, price === 9 ? "grant_reached" : undefined);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("reads a current balance snapshot without waiting behind the meter permit", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-19T12:00:00.000Z"));
    const reading = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const spend = Deferred.succeed(reading, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.as(0),
    );
    const balance = yield* ApiCreditBalance.make.pipe(Effect.provide(layerWithSpend(spend)));
    yield* balance.configure(grantInstance, grantConfig);
    const metering = yield* balance.meter.pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(reading);
    const reconfigured = yield* balance
      .configure(grantInstance, grantConfig)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const snapshot = yield* balance
      .snapshot(grantInstance)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Effect.yieldNow;
    const reconfiguredSettled = reconfigured.pollUnsafe();
    const settled = snapshot.pollUnsafe();
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(metering);
    assert.isDefined(
      reconfiguredSettled,
      "unchanged configure must complete while meter holds meterLock",
    );
    assert.equal(reconfiguredSettled?._tag, "Success");
    assert.isDefined(settled, "snapshot must complete while meter holds meterLock");
    assert.equal(settled?._tag, "Success");
    if (settled?._tag === "Success") {
      assert.equal(settled.value?.balanceState, "available");
      assert.equal(settled.value?.grantUsd, grantConfig.grantUsd);
    }
    // Concurrent snapshots across a cycle boundary must still serialize the rollover so it runs once.
    let changeEvents = 0;
    const changeCounter = yield* balance.changes.pipe(
      Stream.runForEach(() =>
        Effect.sync(() => {
          changeEvents += 1;
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.setTime(Date.parse(grantConfig.cycleEnd));
    const rolled = yield* Effect.all(
      [
        balance.snapshot(grantInstance),
        balance.snapshot(grantInstance),
        balance.snapshot(grantInstance),
      ],
      { concurrency: "unbounded" },
    );
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(changeCounter);
    for (const item of rolled) {
      assert.equal(item?.cycleStart, grantConfig.cycleEnd);
    }
    assert.equal(changeEvents, 1, "concurrent cycle rollover must publish exactly once");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);
