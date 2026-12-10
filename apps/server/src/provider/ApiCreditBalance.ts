import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import { refusalScopeCoversModel, shouldUseClaudeApiCredits } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSettings from "../serverSettings.ts";
import type { AccountSpend, UsageService } from "../usage/UsageService.ts";
import { makeClaudeLaunchJournal } from "./claudeLaunchJournal.ts";

export class ApiCreditExhausted extends Schema.TaggedError<ApiCreditExhausted>()(
  "ApiCreditExhausted",
  { instanceId: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface ApiCreditConfiguration {
  readonly linkedPlanInstanceId: ProviderInstanceId;
  readonly grantUsd: number;
  readonly cycleEnd: string;
}

export function apiCreditCycle(anchor: string, nowMs: number) {
  const date = DateTime.makeUnsafe(anchor);
  const start = DateTime.toPartsUtc(date);
  const now = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs));
  const boundary = (months: number) => DateTime.add(date, { months });
  let offset = (now.year - start.year) * 12 + now.month - start.month;
  if (DateTime.toEpochMillis(boundary(offset)) <= nowMs) offset++;
  return {
    cycleStart: DateTime.formatIso(boundary(offset - 1)),
    cycleEnd: DateTime.formatIso(boundary(offset)),
  };
}

/**
 * Share of the grant CodeShip leaves unspent. Spend is metered before and after each paid call, so
 * a turn that starts just under the stop runs past it; the margin absorbs that overrun, though one
 * turn costing more than the margin is not bounded by it.
 */
const API_CREDIT_GRANT_SAFETY_MARGIN = 0.1;

export const API_CREDIT_GRANT_USED_REASON = `Grant used: stopped by CodeShip. Estimated spend this cycle reached the grant less a ${API_CREDIT_GRANT_SAFETY_MARGIN * 100}% safety margin, or could not be fully priced. It resumes next cycle.`;

export const API_CREDIT_CHARGE_REASON =
  "Anthropic reported a payment or charge for this account's API credits, so CodeShip turned off Use included API credits. Turn off automatic reload in Anthropic Console billing, turn Use included API credits back on, then use Check API credit.";

function grantCapUsd(grantUsd: number): number {
  return grantUsd * (1 - API_CREDIT_GRANT_SAFETY_MARGIN);
}

/** Unknown spend counts as spent: the grant is the only money agents may use. */
function apiCreditGrantStopReached(
  credit: Pick<ServerProviderApiCredit, "grantUsd" | "spendUsd" | "unpricedUsage">,
): boolean {
  return (
    credit.unpricedUsage ||
    credit.spendUsd === null ||
    credit.spendUsd >= grantCapUsd(credit.grantUsd)
  );
}

function someErrorText(error: unknown, test: (text: string) => boolean): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let index = 0; index < pending.length && index < 100; index++) {
    const value = pending[index];
    if (typeof value === "string" && test(value)) return true;
    if (value !== null && typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      if (value instanceof Error) pending.push(value.message, value.cause);
      pending.push(...Object.values(value));
    }
  }
  return false;
}

const CREDIT_TOO_LOW = /\bcredit balance is too low\b/i;

/** Claude translates the upstream HTTP 400 into this billing-error text. */
export function apiCreditExhaustion(driver: string, error: unknown): string | null {
  return driver === "claudeAgent" && someErrorText(error, (text) => CREDIT_TOO_LOW.test(text))
    ? "Anthropic API credit is exhausted: Credit balance is too low."
    : null;
}

const CHARGE_WORDS = /\b(?:payments?|charges?|charged|charging|auto[- ]?reload\w*|invoices?)\b/i;
const API_ERROR_TEXT = /\bAPI (?:Error|credit check failed)\b/;

/**
 * A billing failure other than the empty balance means Anthropic is charging, or trying to charge,
 * a card. Only Anthropic's own error text counts: a failed turn also carries the agent's words,
 * and work on a payments feature must not disable the account.
 */
export function apiCreditChargeReported(error: unknown): boolean {
  if (someErrorText(error, (text) => CREDIT_TOO_LOW.test(text))) return false;
  return (
    someErrorText(error, (text) => API_ERROR_TEXT.test(text) && CHARGE_WORDS.test(text)) ||
    (someErrorText(error, (text) => text === "billing_error") &&
      someErrorText(error, (text) => CHARGE_WORDS.test(text)))
  );
}

interface BalanceRow {
  instance_id: string;
  linked_plan_instance_id: string;
  grant_usd: number;
  cycle_anchor: string;
  cycle_start: string;
  cycle_end: string;
  balance_state: "available" | "exhausted";
  checked_at: string;
  metering_started_at: string;
  exhausted_at: string | null;
  reason: string | null;
  check_spend_usd: number;
  unpriced_checks: number;
  grant_stopped_at: string | null;
  charge_stopped_at: string | null;
}

/**
 * UsageService's account metering under its own key. UsageService.ts loads the built-in drivers,
 * and the Claude driver loads this module, so importing UsageService here would be a cycle.
 */
export class ApiCreditSpend extends Context.Service<
  ApiCreditSpend,
  Pick<UsageService["Service"], "readAccountSpend">
>()("t3/provider/ApiCreditBalance/ApiCreditSpend") {}

export class ApiCreditBalance extends Context.Service<
  ApiCreditBalance,
  {
    readonly configure: (
      instanceId: ProviderInstanceId,
      config: ApiCreditConfiguration,
    ) => Effect.Effect<void>;
    readonly snapshot: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ServerProviderApiCredit | undefined>;
    readonly assertAvailable: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<void, ApiCreditExhausted>;
    readonly recordFailure: (
      instanceId: ProviderInstanceId,
      driver: string,
      error: unknown,
    ) => Effect.Effect<void>;
    readonly recordSuccess: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    /** Lifts a charge stop; only a credit check the user enabled the account for may call it. */
    readonly liftChargeStop: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly recordCheckSpend: (
      instanceId: ProviderInstanceId,
      costUsd: number | null,
    ) => Effect.Effect<void>;
    /** Meters every configured account's spend this cycle and applies or lifts its grant stop. */
    readonly meter: Effect.Effect<ReadonlyMap<ProviderInstanceId, ServerProviderApiCredit>>;
    /** Every Claude launch, plan accounts included, so spend goes to the account that made it. */
    readonly launches: Effect.Success<typeof makeClaudeLaunchJournal>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/provider/ApiCreditBalance") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const usage = yield* ApiCreditSpend;
  const settings = yield* ServerSettings.ServerSettingsService;
  const launches = yield* makeClaudeLaunchJournal.pipe(Effect.orDie);
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown);
  const snapshot = Effect.fn("ApiCreditBalance.snapshot")(function* (
    instanceId: ProviderInstanceId,
  ): Effect.fn.Return<ServerProviderApiCredit | undefined> {
    const rows =
      yield* sql<BalanceRow>`SELECT * FROM api_credit_balances WHERE instance_id = ${instanceId}`.pipe(
        Effect.orDie,
      );
    const row = rows[0];
    if (row === undefined) return undefined;
    const now = DateTime.formatIso(yield* DateTime.now);
    const cycle = apiCreditCycle(row.cycle_anchor, Date.parse(now));
    if (Date.parse(cycle.cycleStart) >= Date.parse(row.cycle_end)) {
      yield* sql`UPDATE api_credit_balances SET cycle_start = ${cycle.cycleStart}, cycle_end = ${cycle.cycleEnd},
        balance_state = 'available', checked_at = ${now}, exhausted_at = NULL, reason = NULL,
        check_spend_usd = 0, unpriced_checks = 0, grant_stopped_at = NULL
        WHERE instance_id = ${instanceId} AND cycle_end = ${row.cycle_end}`.pipe(Effect.orDie);
      yield* PubSub.publish(changes, undefined);
      return yield* snapshot(instanceId);
    }
    const grantStopOnly = row.grant_stopped_at !== null && row.balance_state === "available";
    const charged = row.charge_stopped_at !== null;
    const [exhaustedAt, reason] = charged
      ? [row.charge_stopped_at, API_CREDIT_CHARGE_REASON]
      : grantStopOnly
        ? [row.grant_stopped_at, API_CREDIT_GRANT_USED_REASON]
        : [row.exhausted_at, row.reason];
    return {
      linkedPlanInstanceId: ProviderInstanceId.make(row.linked_plan_instance_id),
      grantUsd: row.grant_usd,
      cycleStart: row.cycle_start,
      cycleEnd: row.cycle_end,
      balanceState: row.grant_stopped_at === null && !charged ? row.balance_state : "exhausted",
      checkedAt: row.checked_at,
      ...(exhaustedAt ? { exhaustedAt } : {}),
      ...(reason ? { reason } : {}),
      spendUsd: row.check_spend_usd,
      estimatedRemainingUsd: null,
      spendSource: "metered",
      unpricedUsage: row.unpriced_checks > 0,
      meteringStartedAt: row.metering_started_at,
      ...(row.grant_stopped_at === null ? {} : { grantStopped: true as const }),
    };
  });
  const configure = Effect.fn("ApiCreditBalance.configure")(function* (
    instanceId: ProviderInstanceId,
    config: ApiCreditConfiguration,
  ) {
    yield* snapshot(instanceId);
    let rows =
      yield* sql<BalanceRow>`SELECT * FROM api_credit_balances WHERE instance_id = ${instanceId}`.pipe(
        Effect.orDie,
      );
    let row = rows[0];
    if (row === undefined && config.linkedPlanInstanceId === instanceId) {
      const legacyRows =
        yield* sql<BalanceRow>`SELECT * FROM api_credit_balances WHERE linked_plan_instance_id = ${instanceId} AND instance_id != ${instanceId} ORDER BY checked_at DESC`.pipe(
          Effect.orDie,
        );
      const legacy = legacyRows[0];
      if (legacy !== undefined) {
        yield* sql`UPDATE api_credit_balances SET instance_id = ${instanceId}
          WHERE instance_id = ${legacy.instance_id}`.pipe(Effect.orDie);
        yield* sql`DELETE FROM api_credit_balances
          WHERE linked_plan_instance_id = ${instanceId} AND instance_id != ${instanceId}`.pipe(
          Effect.orDie,
        );
        rows =
          yield* sql<BalanceRow>`SELECT * FROM api_credit_balances WHERE instance_id = ${instanceId}`.pipe(
            Effect.orDie,
          );
        row = rows[0];
      }
    }
    if (
      row?.linked_plan_instance_id === config.linkedPlanInstanceId &&
      row.grant_usd === config.grantUsd &&
      row.cycle_anchor === config.cycleEnd
    )
      return;
    const now = DateTime.formatIso(yield* DateTime.now);
    const cycle = apiCreditCycle(config.cycleEnd, Date.parse(now));
    if (row === undefined) {
      yield* sql`INSERT INTO api_credit_balances
        (instance_id, linked_plan_instance_id, grant_usd, cycle_anchor, cycle_start, cycle_end, balance_state, checked_at, metering_started_at)
        VALUES (${instanceId}, ${config.linkedPlanInstanceId}, ${config.grantUsd}, ${config.cycleEnd}, ${cycle.cycleStart}, ${cycle.cycleEnd}, 'available', ${now}, ${now})
        ON CONFLICT(instance_id) DO NOTHING`.pipe(Effect.orDie);
    } else {
      const advanced = Date.parse(cycle.cycleStart) >= Date.parse(row.cycle_end);
      const uncertain =
        !advanced && cycle.cycleStart !== row.cycle_start && row.check_spend_usd > 0;
      yield* sql`UPDATE api_credit_balances SET linked_plan_instance_id = ${config.linkedPlanInstanceId},
        grant_usd = ${config.grantUsd}, cycle_anchor = ${config.cycleEnd}, cycle_start = ${cycle.cycleStart}, cycle_end = ${cycle.cycleEnd},
        balance_state = ${advanced ? "available" : row.balance_state},
        exhausted_at = ${advanced ? null : row.exhausted_at}, reason = ${advanced ? null : row.reason},
        grant_stopped_at = CASE WHEN ${advanced ? 1 : 0} = 1 THEN NULL ELSE grant_stopped_at END,
        check_spend_usd = ${advanced ? 0 : row.check_spend_usd},
        unpriced_checks = ${advanced ? 0 : row.unpriced_checks + (uncertain ? 1 : 0)}
        WHERE instance_id = ${instanceId}`.pipe(Effect.orDie);
    }
  });
  const record = Effect.fn("ApiCreditBalance.record")(function* (
    instanceId: ProviderInstanceId,
    state: "available" | "exhausted",
    reason: string | null,
  ) {
    if ((yield* snapshot(instanceId)) === undefined) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`UPDATE api_credit_balances SET balance_state = ${state}, checked_at = ${now},
      exhausted_at = ${state === "exhausted" ? now : null}, reason = ${reason} WHERE instance_id = ${instanceId}`.pipe(
      Effect.orDie,
    );
    yield* PubSub.publish(changes, undefined);
  });
  const meterLock = yield* Semaphore.make(1);
  const meter = Effect.fn("ApiCreditBalance.meter")(function* () {
    const ids = yield* sql<{
      instance_id: string;
    }>`SELECT instance_id FROM api_credit_balances ORDER BY instance_id`.pipe(Effect.orDie);
    const balances = new Map<ProviderInstanceId, ServerProviderApiCredit>();
    for (const { instance_id } of ids) {
      const instanceId = ProviderInstanceId.make(instance_id);
      const balance = yield* snapshot(instanceId);
      if (balance !== undefined) balances.set(instanceId, balance);
    }
    const history = yield* launches.read.pipe(
      Effect.flatMap((journal) =>
        usage.readAccountSpend(
          [...balances].map(([instanceId, balance]) => ({
            instanceId,
            linkedPlanInstanceId: balance.linkedPlanInstanceId,
            since: balance.cycleStart,
          })),
          journal,
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not meter Claude API credit usage", { cause }).pipe(
          Effect.as(new Map<ProviderInstanceId, AccountSpend>()),
        ),
      ),
    );
    const result = new Map<ProviderInstanceId, ServerProviderApiCredit>();
    let changed = false;
    for (const [instanceId, balance] of balances) {
      const spent = history.get(instanceId);
      const unpricedUsage =
        balance.unpricedUsage ||
        spent === undefined ||
        spent.unpricedUsage ||
        spent.spendUsd === null;
      const spendUsd =
        balance.spendUsd === null && spent?.spendUsd == null
          ? null
          : (balance.spendUsd ?? 0) + (spent?.spendUsd ?? 0);
      const stop = apiCreditGrantStopReached({
        grantUsd: balance.grantUsd,
        spendUsd,
        unpricedUsage,
      });
      let current = balance;
      if (stop !== (balance.grantStopped === true)) {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE api_credit_balances SET grant_stopped_at = ${stop ? now : null}
          WHERE instance_id = ${instanceId} AND cycle_end = ${balance.cycleEnd}`.pipe(Effect.orDie);
        changed = true;
        current = (yield* snapshot(instanceId)) ?? balance;
      }
      result.set(instanceId, {
        ...current,
        spendUsd,
        unpricedUsage,
        estimatedRemainingUsd:
          unpricedUsage || spendUsd === null
            ? null
            : Math.max(0, grantCapUsd(balance.grantUsd) - spendUsd),
      });
    }
    if (changed) yield* PubSub.publish(changes, undefined);
    return result as ReadonlyMap<ProviderInstanceId, ServerProviderApiCredit>;
  }, meterLock.withPermit);
  const disable = Effect.fn("ApiCreditBalance.disable")(function* (instanceId: ProviderInstanceId) {
    yield* settings
      .updateProviderInstance((current) => {
        const instance = current.providerInstances[instanceId];
        if (instance === undefined) return undefined;
        const config =
          instance.config !== null &&
          typeof instance.config === "object" &&
          !Array.isArray(instance.config)
            ? (instance.config as Record<string, unknown>)
            : {};
        if (config.billingKind === "payPerUse") {
          return instance.enabled === false
            ? undefined
            : { operation: "upsert", instanceId, instance: { ...instance, enabled: false } };
        }
        return config.apiCreditsEnabled === false
          ? undefined
          : {
              operation: "upsert",
              instanceId,
              instance: {
                ...instance,
                config: { ...config, apiCreditsEnabled: false },
              },
            };
      })
      .pipe(
        Effect.catchCause((cause) =>
          // The balance below still stops routing; only the settings switch failed.
          Effect.logError("Could not disable Claude API credits Anthropic reported charging", {
            instanceId,
            cause,
          }),
        ),
      );
  });
  return ApiCreditBalance.of({
    configure,
    snapshot,
    meter: meter(),
    launches,
    assertAvailable: Effect.fn("ApiCreditBalance.assertAvailable")(function* (instanceId) {
      yield* meter();
      const balance = yield* snapshot(instanceId);
      if (balance === undefined || balance.balanceState === "exhausted")
        return yield* new ApiCreditExhausted({
          instanceId,
          reason: balance?.reason ?? "API credit is not configured or is exhausted.",
        });
    }),
    recordFailure: Effect.fn("ApiCreditBalance.recordFailure")(
      function* (instanceId, driver, error) {
        const reason = apiCreditExhaustion(driver, error);
        if (reason !== null) return yield* record(instanceId, "exhausted", reason);
        // Only metered accounts have a balance, and only Claude accounts are metered.
        if ((yield* snapshot(instanceId)) === undefined || !apiCreditChargeReported(error)) return;
        yield* Effect.logError("Anthropic reported a charge for a Claude API account", {
          instanceId,
        });
        yield* disable(instanceId);
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE api_credit_balances SET charge_stopped_at = ${now}
          WHERE instance_id = ${instanceId} AND charge_stopped_at IS NULL`.pipe(Effect.orDie);
        yield* PubSub.publish(changes, undefined);
      },
    ),
    recordSuccess: Effect.fn("ApiCreditBalance.recordSuccess")(function* (instanceId) {
      yield* record(instanceId, "available", null);
      // Routing reads the stored stop, so a call that crossed the cap stops the account now.
      yield* meter();
    }),
    liftChargeStop: Effect.fn("ApiCreditBalance.liftChargeStop")(function* (instanceId) {
      yield* sql`UPDATE api_credit_balances SET charge_stopped_at = NULL
        WHERE instance_id = ${instanceId}`.pipe(Effect.orDie);
      yield* PubSub.publish(changes, undefined);
    }),
    recordCheckSpend: Effect.fn("ApiCreditBalance.recordCheckSpend")(
      function* (instanceId, costUsd) {
        if ((yield* snapshot(instanceId)) === undefined) return;
        yield* sql`UPDATE api_credit_balances SET check_spend_usd = check_spend_usd + ${costUsd ?? 0},
        unpriced_checks = unpriced_checks + ${costUsd === null ? 1 : 0} WHERE instance_id = ${instanceId}`.pipe(
          Effect.orDie,
        );
        yield* PubSub.publish(changes, undefined);
      },
    ),
    changes: Stream.fromPubSub(changes),
  });
});
export const layer = Layer.effect(ApiCreditBalance, make);

export interface ResolveClaudeUseApiCreditsInput {
  readonly instanceId: ProviderInstanceId;
  readonly settings: Pick<
    ClaudeSettings,
    "billingKind" | "apiCreditsEnabled" | "apiKey" | "apiCreditGrantUsd" | "apiCreditCycleEnd"
  >;
  readonly model: string | null;
  readonly apiCreditBalance: Option.Option<ApiCreditBalance["Service"]>;
  readonly getProviderSnapshot?: Effect.Effect<ServerProvider>;
  readonly planRefused?: boolean;
  readonly readRefusals?: (
    now: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<{ readonly apiCredit?: true; readonly modelScope?: string }>>;
}

/**
 * Decides whether a Claude run on `instanceId` should authenticate with its included API credits
 * key instead of its subscription OAuth login.
 */
export const resolveClaudeUseApiCredits = Effect.fn("ApiCreditBalance.resolveUseApiCredits")(
  function* (input: ResolveClaudeUseApiCreditsInput): Effect.fn.Return<boolean> {
    if (input.settings.billingKind === "payPerUse") return true;
    if (!input.settings.apiCreditsEnabled) return false;
    if (
      !settingsSecretLiteral(input.settings.apiKey).trim() ||
      !(input.settings.apiCreditGrantUsd > 0) ||
      !/^\d{4}-\d{2}-\d{2}T/.test(input.settings.apiCreditCycleEnd) ||
      !Number.isFinite(Date.parse(input.settings.apiCreditCycleEnd))
    ) {
      return false;
    }
    if (Option.isNone(input.apiCreditBalance)) return false;
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    let credit = yield* input.apiCreditBalance.value.snapshot(input.instanceId);
    if (credit === undefined) {
      yield* input.apiCreditBalance.value.configure(input.instanceId, {
        linkedPlanInstanceId: input.instanceId,
        grantUsd: input.settings.apiCreditGrantUsd,
        cycleEnd: input.settings.apiCreditCycleEnd,
      });
      credit = yield* input.apiCreditBalance.value.snapshot(input.instanceId);
    }
    if (!credit || credit.balanceState !== "available" || !(Date.parse(credit.cycleEnd) > nowMs)) {
      return false;
    }
    if (input.getProviderSnapshot === undefined) return false;
    const provider = yield* input.getProviderSnapshot;
    const refusals = input.readRefusals ? yield* input.readRefusals(now) : [];
    const planRefused = refusals.some(
      (refusal) =>
        refusal.apiCredit !== true &&
        (refusal.modelScope === undefined ||
          refusalScopeCoversModel(provider, refusal.modelScope, input.model)),
    );
    return shouldUseClaudeApiCredits(
      { ...provider, payPerUse: { ...credit, enabled: true } },
      nowMs,
      input.model,
      input.planRefused ?? planRefused,
    );
  },
);
