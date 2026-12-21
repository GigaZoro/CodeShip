import { it, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { confirmTestBilling, layerNoSpend } from "./ApiCreditBalance.testkit.ts";
import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ApiCreditUsage from "./ApiCreditUsage.ts";
import * as ApiCreditBalance from "./ApiCreditBalance.ts";

it.effect("keeps an older registry view without a billing review out of usable credit", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("work");
    const now = "2026-12-11T10:00:00.000Z";
    const until = "2026-12-26T00:00:00.000Z";
    yield* TestClock.setTime(Date.parse(now));
    const balances = yield* ApiCreditBalance.make.pipe(Effect.provide(layerNoSpend()));
    yield* balances.configure(instanceId, {
      linkedPlanInstanceId: instanceId,
      grantUsd: 200,
      cycleEnd: "2027-01-01T00:00:00Z",
    });
    yield* confirmTestBilling(balances, instanceId, "synthetic-test-key", until);
    const usage = yield* ApiCreditUsage.ApiCreditUsage.pipe(
      Effect.provide(ApiCreditUsage.layer),
      Effect.provideService(ApiCreditBalance.ApiCreditBalance, balances),
    );
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: now,
      models: [],
      slashCommands: [],
      skills: [],
    };
    const fresh = (yield* balances.snapshot(instanceId))!;
    const { billingConfirmedUntil: _expiry, ...stale } = fresh;
    const read = (payPerUse: ServerProviderApiCredit) =>
      usage.read([{ ...provider, payPerUse }]).pipe(Effect.map((rows) => rows.get(instanceId)));
    expect((yield* read(fresh))?.billingConfirmedUntil).toBe(until);
    for (const changed of [stale, { ...fresh, grantUsd: 100 }, { ...fresh, cycleEnd: until }]) {
      const projected = yield* read(changed);
      expect(projected?.billingConfirmedUntil).toBeUndefined();
      expect(projected?.unattested).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "reports a newer durable charge over a stale configuration error or a missing credit slot",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("work");
      const now = "2026-12-11T10:00:00.000Z";
      const provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: now,
        models: [],
        slashCommands: [],
        skills: [],
      };
      yield* TestClock.setTime(Date.parse(now));
      const balances = yield* ApiCreditBalance.make.pipe(Effect.provide(layerNoSpend()));
      yield* balances.configure(instanceId, {
        linkedPlanInstanceId: instanceId,
        grantUsd: 200,
        cycleEnd: "2027-01-01T00:00:00Z",
      });
      const stale = (yield* balances.snapshot(instanceId))!;
      yield* balances.recordFailure(instanceId, "claudeAgent", {
        type: "billing_error",
        message: "Card declined.",
      });
      const usage = yield* ApiCreditUsage.ApiCreditUsage.pipe(
        Effect.provide(ApiCreditUsage.layer),
        Effect.provideService(ApiCreditBalance.ApiCreditBalance, balances),
      );
      for (const row of [
        provider,
        { ...provider, payPerUse: { ...stale, enabled: true, configurationError: "Missing key" } },
      ]) {
        const [result] = yield* usage.listRows([row]);
        expect(result?.apiAccounts[0]?.credit).toMatchObject({
          chargeStopped: true,
          enabled: false,
          exhaustedAt: now,
        });
      }
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it("joins API accounts by plan identity and retains unlinked plans with known grants", () => {
  const provider = (id: string, plan?: string): ServerProvider => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-19T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...(plan ? { usageLimits: { checkedAt: "2026-11-19T00:00:00.000Z", plan, windows: [] } } : {}),
  });
  const plans = [
    provider("one", "max"),
    provider("two", "claude_max_20x_subscription"),
    provider("team", "team"),
  ];
  const api = { ...provider("api"), billingKind: "payPerUse" as const };
  const credit: ServerProviderApiCredit = {
    linkedPlanInstanceId: plans[1]!.instanceId,
    grantUsd: 200,
    cycleStart: "2026-11-01T00:00:00.000Z",
    cycleEnd: "2026-12-01T00:00:00.000Z",
    balanceState: "available",
    checkedAt: api.checkedAt,
    meteringStartedAt: api.checkedAt,
    spendUsd: 2,
    estimatedRemainingUsd: 198,
    spendSource: "metered",
    unpricedUsage: false,
  };
  const rows = ApiCreditUsage.apiCreditUsageRows(
    [...plans, api],
    new Map([[api.instanceId, credit]]),
  );
  expect(
    rows.map((row) => [row.planInstanceId, row.suggestedGrantUsd, row.apiAccounts.length]),
  ).toEqual([
    ["one", 100, 0],
    ["two", 200, 1],
    ["team", null, 0],
  ]);
  expect(rows[1]?.apiAccounts[0]?.credit).toEqual(credit);
});
