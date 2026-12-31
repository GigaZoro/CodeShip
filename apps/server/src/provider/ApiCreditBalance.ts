import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ProviderApiCreditBillingReview } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import {
  isValidApiCreditSpend,
  refusalScopeCoversModel,
  shouldUseClaudeApiCredits,
} from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Digest from "effect/crypto/Digest";
import * as ServerSettings from "../serverSettings.ts";
import type { AccountSpend, UsageService } from "../usage/UsageService.ts";
import { creditStopReport, type CreditStopReport } from "./ApiCreditStops.ts";
import { makeClaudeLaunchJournal } from "./claudeLaunchJournal.ts";
import {
  makeApiCreditCheckUsage,
  type AuxiliarySource,
  type AuxiliaryUsage,
} from "./apiCreditCheckUsage.ts";

type FinishCheck = (
  usage: AuxiliaryUsage | "not_sent",
  outcome?: "success" | "failure",
) => Effect.Effect<void>;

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

const cycleHasRolledOver = (cycle: ReturnType<typeof apiCreditCycle>, previousEnd: string) =>
  Date.parse(cycle.cycleStart) >= Date.parse(previousEnd);

/**
 * Share of the grant CodeShip leaves unspent. Spend is metered before and after each paid call, so
 * a turn that starts just under the stop runs past it; the margin absorbs that overrun, though one
 * turn costing more than the margin is not bounded by it.
 */
const API_CREDIT_GRANT_SAFETY_MARGIN = 0.1;

export const API_CREDIT_GRANT_USED_REASON = `CodeShip stopped API credit use because estimated spending reached the grant less a ${API_CREDIT_GRANT_SAFETY_MARGIN * 100}% safety margin. Review this account in Usage → API credits.`;
const API_CREDIT_UNPRICED_REASON =
  "Spending is unknown. CodeShip will check again when usage and prices are available.";

export const API_CREDIT_CHARGE_REASON =
  "Anthropic reported a payment or charge. CodeShip blocked these API credits. Review billing and automatic reload in Anthropic Console. A credit check cannot lift this stop.";

export const BILLING_CONFIRMATION_REQUIRED =
  "Confirm this account's promotional balance, zero purchased funds and disabled automatic reload in Usage before using API credits.";

function grantCapUsd(grantUsd: number): number {
  return grantUsd * (1 - API_CREDIT_GRANT_SAFETY_MARGIN);
}

function combinedSpend(checkUsd: number, historyUsd: number | null | undefined) {
  if (!isValidApiCreditSpend(checkUsd) || !isValidApiCreditSpend(historyUsd)) return null;
  const total = checkUsd + historyUsd;
  return isValidApiCreditSpend(total) ? total : null;
}

export function grantStopReason(
  balance: Pick<ServerProviderApiCredit, "chargeStopped" | "unpricedUsage">,
): string {
  if (balance.chargeStopped) return API_CREDIT_CHARGE_REASON;
  return balance.unpricedUsage ? API_CREDIT_UNPRICED_REASON : API_CREDIT_GRANT_USED_REASON;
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

/** Some upstream errors mention both a low balance and an attempted charge. The charge lock wins. */
export function apiCreditFailure(driver: string, error: unknown) {
  if (driver !== "claudeAgent") return null;
  if (apiCreditChargeReported(error))
    return { kind: "charge_reported", reason: API_CREDIT_CHARGE_REASON } as const;
  return someErrorText(error, (text) => CREDIT_TOO_LOW.test(text))
    ? ({
        kind: "provider_refused",
        reason: "Anthropic API credit is exhausted: Credit balance is too low.",
      } as const)
    : null;
}

const CHARGE_WORDS =
  /\b(?:payments?(?:_required)?|charges?|charged|charging|auto[-_ ]?reload\w*|invoices?|cards?|declined)\b/i;
const API_ERROR_TEXT = /\bAPI (?:Error|credit check failed)\b/i;

/**
 * A billing failure other than the empty balance means Anthropic is charging, or trying to charge,
 * a card. Only Anthropic's own error text counts: a failed turn also carries the agent's words,
 * and work on a payments feature must not disable the account.
 */
export function apiCreditChargeReported(error: unknown): boolean {
  return (
    someErrorText(
      error,
      (text) => /^payment_required$/i.test(text) || /\bAPI Error:\s*402\b/i.test(text),
    ) ||
    someErrorText(error, (text) => API_ERROR_TEXT.test(text) && CHARGE_WORDS.test(text)) ||
    (someErrorText(error, (text) => /^billing_error$/i.test(text)) &&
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
  grant_stop_history_usd: number | null;
  charge_stopped_at: string | null;
  billing_confirmed_at: string | null;
  billing_confirmed_until: string | null;
  billing_binding: string | null;
  probe_count_in_cycle: number | null;
  probe_spend_usd: number | null;
  charge_stop_reason: string | null;
  charge_lifted_at: string | null;
}

/**
 * UsageService's account metering under its own key. UsageService.ts loads the built-in drivers,
 * and the Claude driver loads this module, so importing UsageService here would be a cycle.
 */
export class ApiCreditSpend extends Context.Service<
  ApiCreditSpend,
  Pick<UsageService["Service"], "readAccountSpend" | "priceTokens"> & {
    readonly publishCreditStops?: (report: CreditStopReport) => Effect.Effect<void>;
  }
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
    readonly billingConfirmed: (
      instanceId: ProviderInstanceId,
      apiKey: string,
    ) => Effect.Effect<boolean>;
    readonly prepareBilling: (
      input: ProviderApiCreditBillingReview,
      apiKey: string,
    ) => Effect.Effect<string, ApiCreditExhausted>;
    readonly confirmBilling: (
      instanceId: ProviderInstanceId,
      apiKey: string,
      confirmedUntil: string,
      reviewId: string,
      chargeStoppedAt?: string,
    ) => Effect.Effect<void, ApiCreditExhausted>;
    readonly assertAvailable: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<void, ApiCreditExhausted>;
    readonly recordFailure: (
      instanceId: ProviderInstanceId,
      driver: string,
      error: unknown,
    ) => Effect.Effect<void>;
    readonly recordSuccess: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    /** Reserve a receipt immediately before a model dispatch or explicit credit check. */
    readonly beginCheck: (
      instanceId: ProviderInstanceId,
      source: AuxiliarySource,
      apiKey: string,
    ) => Effect.Effect<FinishCheck, ApiCreditExhausted, Scope.Scope>;
    /** Meters every configured account's spend this cycle and applies or lifts its grant stop. */
    readonly meter: Effect.Effect<ReadonlyMap<ProviderInstanceId, ServerProviderApiCredit>>;
    /** Every Claude launch, plan accounts included, so spend goes to the account that made it. */
    readonly launches: Effect.Success<typeof makeClaudeLaunchJournal>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/provider/ApiCreditBalance") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom.pipe(Effect.provide(SecureRandom.layerWebCrypto));
  const digest = yield* Digest.Digest.pipe(Effect.provide(Digest.layerWebCrypto));
  // Never store the credential or return its digest in the provider snapshot.
  const billingBinding = (instanceId: ProviderInstanceId, apiKey: string) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(`${instanceId}\0${apiKey.trim()}`));
  const usage = yield* ApiCreditSpend;
  const checks = yield* makeApiCreditCheckUsage;
  const settings = yield* ServerSettings.ServerSettingsService;
  const launches = yield* makeClaudeLaunchJournal.pipe(Effect.orDie);
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown);
  const meterLock = yield* Semaphore.make(1);
  // A reservation survives a crash. Only the process that owns the exact receipt can
  // distinguish a running request from one that ended without reporting its usage.
  const active = new Map<
    ProviderInstanceId,
    {
      readonly id: number;
      readonly cycleEnd: string;
      readonly done: Deferred.Deferred<void>;
    }
  >();
  type SnapshotRow = BalanceRow & {
    with_tokens: number;
    pending_id: number | null;
    pending_since: string | null;
  };
  const balanceSelect = sql`
        SELECT b.*, (SELECT COUNT(*) FROM api_credit_check_usage c
          WHERE c.instance_id=b.instance_id AND c.cycle_end=b.cycle_end AND c.tokens_json IS NOT NULL) AS with_tokens,
          (SELECT c.check_id FROM api_credit_check_usage c
           WHERE c.instance_id=b.instance_id AND c.cycle_end=b.cycle_end AND c.tokens_json IS NULL LIMIT 1) AS pending_id,
          CASE WHEN b.unpriced_checks > 0 THEN (SELECT MIN(c.started_at) FROM api_credit_check_usage c
           WHERE c.instance_id=b.instance_id AND c.cycle_end=b.cycle_end) END AS pending_since
        FROM api_credit_balances b`;
  const balanceRows = (instanceId?: ProviderInstanceId) =>
    sql<SnapshotRow>`${balanceSelect} WHERE ${
      instanceId === undefined
        ? sql`b.grant_stopped_at IS NOT NULL OR b.charge_stopped_at IS NOT NULL
                OR b.balance_state = 'exhausted' OR b.unpriced_checks > 0`
        : sql`b.instance_id = ${instanceId}`
    }
        ORDER BY b.instance_id`.pipe(Effect.orDie);
  const unpricedChecks = (row: SnapshotRow) => {
    const instanceId = ProviderInstanceId.make(row.instance_id);
    const count =
      row.unpriced_checks -
      (row.pending_id !== null && active.get(instanceId)?.id === row.pending_id ? 1 : 0);
    // Keep the first evidence of unresolved usage separate from the provider's
    // refusal time. A later meter read or successful call must not move it.
    const since = count > 0 ? (row.grant_stopped_at ?? row.pending_since ?? row.checked_at) : null;
    return { count, since };
  };
  const describeBalance = (row: SnapshotRow, now: string) => {
    const { count: unpriced, since: unpricedSince } = unpricedChecks(row);
    const stopped = row.grant_stopped_at !== null;
    const historyUsd = stopped ? row.grant_stop_history_usd : 0;
    const total = combinedSpend(row.check_spend_usd, historyUsd);
    const meterFault = stopped && (total === null || total < grantCapUsd(row.grant_usd));
    const unpricedUsage = unpriced > 0 || meterFault;
    const grantStopOnly = stopped && row.balance_state === "available";
    const charged = row.charge_stopped_at !== null;
    const exhausted = charged || stopped || unpriced > 0 || row.balance_state === "exhausted";
    const confirmed =
      !charged &&
      row.billing_binding !== null &&
      row.billing_confirmed_at !== null &&
      row.billing_confirmed_at <= now &&
      row.billing_confirmed_until !== null &&
      row.billing_confirmed_until > now;
    const [exhaustedAt, reason] = charged
      ? [row.charge_stopped_at, API_CREDIT_CHARGE_REASON]
      : grantStopOnly
        ? [row.grant_stopped_at, grantStopReason({ unpricedUsage })]
        : [row.exhausted_at ?? unpricedSince, row.reason];
    const balance: ServerProviderApiCredit = {
      linkedPlanInstanceId: ProviderInstanceId.make(row.linked_plan_instance_id),
      grantUsd: row.grant_usd,
      cycleStart: row.cycle_start,
      cycleEnd: row.cycle_end,
      balanceState: exhausted ? "exhausted" : "available",
      checkedAt: row.checked_at,
      ...(exhausted ? { exhaustedAt: exhaustedAt ?? row.checked_at } : {}),
      ...(reason ? { reason } : {}),
      spendUsd: total,
      estimatedRemainingUsd: null,
      spendSource: "metered",
      unpricedUsage,
      meteringStartedAt: row.metering_started_at,
      ...(stopped ? { grantStopped: true as const } : {}),
      ...(charged ? { chargeStopped: true as const } : {}),
      ...(confirmed
        ? { billingConfirmedUntil: row.billing_confirmed_until! }
        : { unattested: true as const }),
      ...(charged
        ? { stopKind: "charge_reported" as const }
        : unpriced > 0
          ? {
              stopKind:
                row.with_tokens < unpriced
                  ? ("missing_usage" as const)
                  : ("pricing_unavailable" as const),
            }
          : meterFault
            ? { stopKind: "meter_fault" as const }
            : row.balance_state === "exhausted"
              ? { stopKind: "provider_refused" as const }
              : grantStopOnly
                ? { stopKind: "grant_reached" as const }
                : {}),
    };
    // Re-meter from the check ledger alone. Feeding an old history total or fault back
    // into the next reading would count the same debit twice or prevent recovery.
    return {
      balance,
      checkUsd: row.check_spend_usd,
      unpricedSince,
      stoppedHistory: row.grant_stop_history_usd,
    };
  };
  const lastHistory = new Map<
    ProviderInstanceId,
    { cycleStart: string; cycleEnd: string; plan: ProviderInstanceId; spent: AccountSpend }
  >();
  // An interrupted producer must release its receipt even while a spend scan holds
  // meterLock. Serialize only the fresh stop read and enqueue, never the history scan.
  const reportLock = yield* Semaphore.make(1);
  const publishStops = Effect.fn("ApiCreditBalance.publishStops")(function* () {
    if (!usage.publishCreditStops) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    const balances = new Map<ProviderInstanceId, ServerProviderApiCredit>();
    const history = new Map<ProviderInstanceId, AccountSpend>();
    for (const row of yield* balanceRows()) {
      const id = ProviderInstanceId.make(row.instance_id);
      const { balance, checkUsd } = describeBalance(row, now);
      const last = lastHistory.get(id);
      if (
        last?.cycleStart === balance.cycleStart &&
        last.cycleEnd === balance.cycleEnd &&
        last.plan === balance.linkedPlanInstanceId
      ) {
        history.set(id, last.spent);
        // A provider refusal can happen below the grant cap. Its row then holds only
        // check receipts. Always combine history with those receipts exactly once.
        balances.set(id, { ...balance, spendUsd: combinedSpend(checkUsd, last.spent.spendUsd) });
      } else {
        // Only a grant stop has durable history. After restart the other rows
        // have just the check subtotal until a scan accounts for paid turns.
        balances.set(id, balance.grantStopped ? balance : { ...balance, spendUsd: null });
      }
    }
    yield* usage.publishCreditStops(creditStopReport(balances, history));
  }, reportLock.withPermit);
  const readCurrentRow = Effect.fn("ApiCreditBalance.readCurrentRow")(function* (
    instanceId: ProviderInstanceId,
  ): Effect.fn.Return<SnapshotRow | undefined> {
    const [row] = yield* balanceRows(instanceId);
    if (row === undefined) return undefined;
    const now = DateTime.formatIso(yield* DateTime.now);
    const cycle = apiCreditCycle(row.cycle_anchor, Date.parse(now));
    if (cycleHasRolledOver(cycle, row.cycle_end)) {
      reviews.delete(instanceId);
      yield* sql`UPDATE api_credit_balances SET cycle_start = ${cycle.cycleStart}, cycle_end = ${cycle.cycleEnd},
        balance_state = 'available', checked_at = ${now}, exhausted_at = NULL, reason = NULL,
        check_spend_usd = 0, unpriced_checks = 0, grant_stopped_at = NULL, grant_stop_history_usd = NULL,
        probe_count_in_cycle = 0, probe_spend_usd = 0,
        billing_confirmed_at = NULL, billing_confirmed_until = NULL, billing_binding = NULL
        WHERE instance_id = ${instanceId} AND cycle_end = ${row.cycle_end}`.pipe(Effect.orDie);
      yield* sql`DELETE FROM api_credit_check_usage WHERE instance_id = ${instanceId}
        AND cycle_end <= ${cycle.cycleStart}`.pipe(Effect.orDie);
      yield* publishStops();
      yield* PubSub.publish(changes, undefined);
      return yield* readCurrentRow(instanceId);
    }
    return row;
  });
  const snapshot = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
    const row = yield* readCurrentRow(instanceId);
    if (!row) return undefined;
    return describeBalance(row, DateTime.formatIso(yield* DateTime.now)).balance;
  });
  // meterLock serializes receipt changes, but a display read can observe the reservation
  // before active.set or the recorded tokens before pricing and grant-stop settlement.
  // Pin just this account's pre-change row, including its exact live-receipt mask.
  let receiptView: SnapshotRow | undefined;
  let receiptRevision = 0;
  const withReceiptView = Effect.fn("ApiCreditBalance.withReceiptView")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    change: Effect.Effect<A, E, R>,
  ) {
    const [row] = yield* balanceRows(instanceId);
    if (!row) return yield* change;
    receiptView = { ...row, unpriced_checks: unpricedChecks(row).count, pending_id: null };
    receiptRevision++;
    return yield* change.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          receiptView = undefined;
        }),
      ),
    );
  });
  const readSnapshot = Effect.fn("ApiCreditBalance.readSnapshot")(function* (
    instanceId: ProviderInstanceId,
  ) {
    for (;;) {
      const revision = receiptRevision;
      const row =
        receiptView?.instance_id === instanceId ? receiptView : (yield* balanceRows(instanceId))[0];
      const now = DateTime.formatIso(yield* DateTime.now);
      // A receipt change may have started and finished while SQLite was answering.
      if (revision !== receiptRevision) continue;
      if (!row) return undefined;
      if (cycleHasRolledOver(apiCreditCycle(row.cycle_anchor, Date.parse(now)), row.cycle_end)) {
        return yield* meterLock.withPermit(snapshot(instanceId));
      }
      return describeBalance(row, now).balance;
    }
  });
  const configureUnlocked = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    config: ApiCreditConfiguration,
  ) {
    let row = yield* readCurrentRow(instanceId);
    if (config.linkedPlanInstanceId === instanceId) {
      const [legacy] = yield* sql<{ instance_id: string }>`
        SELECT instance_id FROM api_credit_balances
        WHERE linked_plan_instance_id = ${instanceId} AND instance_id <> ${instanceId} LIMIT 1`.pipe(
        Effect.orDie,
      );
      if (legacy) {
        // Preserve the oldest charge lock and the first unresolved check. If all
        // checks are priced, keep the latest grant stop. Move receipts atomically.
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const related = yield* sql<SnapshotRow>`${balanceSelect}
            WHERE linked_plan_instance_id = ${instanceId} OR instance_id = ${instanceId}
            ORDER BY (instance_id = ${instanceId}) DESC, checked_at DESC, instance_id`;
              const target = related[0];
              if (!target) return;
              const refusal = related.find((entry) => entry.balance_state === "exhausted");
              // Never sum the histories of aliases. The same transcript can appear in both.
              const held = related.filter((entry) => entry.grant_stopped_at !== null);
              const carried =
                held.length === 1 &&
                held[0]?.cycle_start === target.cycle_start &&
                held[0].cycle_end === target.cycle_end
                  ? held[0].grant_stop_history_usd
                  : null;
              const [totals] = yield* sql<
                Pick<
                  BalanceRow,
                  | "grant_stopped_at"
                  | "charge_stopped_at"
                  | "check_spend_usd"
                  | "unpriced_checks"
                  | "metering_started_at"
                  | "probe_count_in_cycle"
                  | "probe_spend_usd"
                  | "charge_lifted_at"
                >
              >`
            SELECT MAX(grant_stopped_at) AS grant_stopped_at,
              MIN(charge_stopped_at) AS charge_stopped_at,
              SUM(check_spend_usd) AS check_spend_usd, SUM(unpriced_checks) AS unpriced_checks,
              SUM(probe_count_in_cycle) AS probe_count_in_cycle, SUM(probe_spend_usd) AS probe_spend_usd,
              MAX(charge_lifted_at) AS charge_lifted_at, MIN(metering_started_at) AS metering_started_at
            FROM api_credit_balances b WHERE linked_plan_instance_id = ${instanceId} OR instance_id = ${instanceId}`;
              if (!totals) return yield* Effect.die("Missing companion billing totals");
              const firstUnresolved = related
                .map((entry) => unpricedChecks(entry).since)
                .filter((since) => since !== null)
                .sort()[0];
              // Count only receipts from the same balances and cycles as the totals above.
              for (const entry of related) {
                reviews.delete(ProviderInstanceId.make(entry.instance_id));
                lastHistory.delete(ProviderInstanceId.make(entry.instance_id));
                yield* sql`UPDATE api_credit_check_usage
                  SET instance_id = ${instanceId}, cycle_end = ${target.cycle_end}
                  WHERE instance_id = ${entry.instance_id} AND cycle_end = ${entry.cycle_end}`;
              }
              reviews.delete(instanceId);
              yield* sql`DELETE FROM api_credit_balances
            WHERE linked_plan_instance_id = ${instanceId} AND instance_id <> ${target.instance_id}`;
              yield* sql`UPDATE api_credit_balances SET instance_id = ${instanceId},
            billing_confirmed_at = NULL, billing_confirmed_until = NULL, billing_binding = NULL,
            charge_stopped_at = ${totals.charge_stopped_at}, grant_stopped_at = ${firstUnresolved ?? totals.grant_stopped_at},
            grant_stop_history_usd = ${carried},
            unpriced_checks = ${totals.unpriced_checks}, check_spend_usd = ${totals.check_spend_usd},
            probe_count_in_cycle = ${totals.probe_count_in_cycle}, probe_spend_usd = ${totals.probe_spend_usd},
            charge_lifted_at = ${totals.charge_lifted_at},
            charge_stop_reason = ${totals.charge_stopped_at ? API_CREDIT_CHARGE_REASON : target.charge_stop_reason},
            metering_started_at = ${totals.metering_started_at},
            balance_state = ${refusal?.balance_state ?? target.balance_state},
            reason = ${refusal?.reason ?? null}, exhausted_at = ${refusal?.exhausted_at ?? null}
            WHERE instance_id = ${target.instance_id}`;
            }),
          )
          .pipe(Effect.orDie);
        [row] = yield* balanceRows(instanceId);
        yield* publishStops();
      }
    }
    if (
      row?.linked_plan_instance_id === config.linkedPlanInstanceId &&
      row.grant_usd === config.grantUsd &&
      row.cycle_anchor === config.cycleEnd
    )
      return;
    reviews.delete(instanceId);
    const now = DateTime.formatIso(yield* DateTime.now);
    const cycle = apiCreditCycle(config.cycleEnd, Date.parse(now));
    if (row === undefined) {
      yield* sql`INSERT INTO api_credit_balances
        (instance_id, linked_plan_instance_id, grant_usd, cycle_anchor, cycle_start, cycle_end, balance_state, checked_at, metering_started_at)
        VALUES (${instanceId}, ${config.linkedPlanInstanceId}, ${config.grantUsd}, ${config.cycleEnd}, ${cycle.cycleStart}, ${cycle.cycleEnd}, 'available', ${now}, ${now})
        ON CONFLICT(instance_id) DO NOTHING`.pipe(Effect.orDie);
    } else {
      const previousEnd = row.cycle_end;
      const advanced = cycleHasRolledOver(cycle, previousEnd);
      const uncertain =
        !advanced && cycle.cycleStart !== row.cycle_start && row.check_spend_usd > 0;
      const sameHistory =
        cycle.cycleStart === row.cycle_start &&
        cycle.cycleEnd === row.cycle_end &&
        config.linkedPlanInstanceId === row.linked_plan_instance_id;
      const total = combinedSpend(row.check_spend_usd, row.grant_stop_history_usd);
      // Only a priced cap stop can lift on a grant increase. The new grant
      // still needs confirmation and a fresh meter read before admission.
      const lifted =
        sameHistory &&
        row.grant_stopped_at !== null &&
        row.unpriced_checks === 0 &&
        total !== null &&
        total >= grantCapUsd(row.grant_usd) &&
        total < grantCapUsd(config.grantUsd);
      // The edit itself can create a stop even while a live receipt is masked.
      const grantStoppedAt =
        advanced || lifted
          ? null
          : (row.grant_stopped_at ?? (uncertain ? (unpricedChecks(row).since ?? now) : null));
      const updated =
        yield* sql`UPDATE api_credit_balances SET linked_plan_instance_id = ${config.linkedPlanInstanceId},
        grant_usd = ${config.grantUsd}, cycle_anchor = ${config.cycleEnd}, cycle_start = ${cycle.cycleStart}, cycle_end = ${cycle.cycleEnd},
        balance_state = ${advanced ? "available" : row.balance_state},
        exhausted_at = ${advanced ? null : row.exhausted_at}, reason = ${advanced ? null : row.reason},
        grant_stopped_at = ${grantStoppedAt},
        grant_stop_history_usd = ${sameHistory && !lifted ? row.grant_stop_history_usd : null},
        billing_confirmed_at = NULL, billing_confirmed_until = NULL, billing_binding = NULL,
        probe_count_in_cycle = CASE WHEN ${advanced ? 1 : 0} THEN 0 ELSE probe_count_in_cycle END,
        probe_spend_usd = CASE WHEN ${advanced ? 1 : 0} THEN 0 ELSE probe_spend_usd END,
        check_spend_usd = CASE WHEN ${advanced ? 1 : 0} THEN 0 ELSE check_spend_usd END,
        unpriced_checks = CASE WHEN ${advanced ? 1 : 0} THEN 0 ELSE unpriced_checks + ${uncertain ? 1 : 0} END
        WHERE instance_id = ${instanceId} AND cycle_end = ${previousEnd}
        RETURNING instance_id`.pipe(
          Effect.flatMap((changed) => {
            if (!changed.length || previousEnd === cycle.cycleEnd) return Effect.succeed(false);
            // An overlapping correction keeps the same spend and outstanding attempts.
            // A new cycle must never inherit those attempts or accept a late settlement.
            const receipts = advanced
              ? sql`DELETE FROM api_credit_check_usage
                  WHERE instance_id = ${instanceId} AND cycle_end <= ${cycle.cycleStart}`
              : sql`UPDATE api_credit_check_usage SET cycle_end = ${cycle.cycleEnd}
                  WHERE instance_id = ${instanceId} AND cycle_end = ${previousEnd}`;
            return receipts.pipe(Effect.as(!advanced));
          }),
          sql.withTransaction,
          Effect.orDie,
        );
      const pending = active.get(instanceId);
      if (updated && pending?.cycleEnd === previousEnd)
        active.set(instanceId, { ...pending, cycleEnd: cycle.cycleEnd });
      yield* publishStops();
    }
  });
  // Unchanged current-cycle rows with no legacy alias need no write, so provider billing reads
  // do not queue behind meterLock on every refresh or stream update.
  const configure = Effect.fn("ApiCreditBalance.configure")(function* (
    instanceId: ProviderInstanceId,
    config: ApiCreditConfiguration,
  ) {
    const [existing] = yield* balanceRows(instanceId);
    if (
      existing !== undefined &&
      existing.linked_plan_instance_id === config.linkedPlanInstanceId &&
      existing.grant_usd === config.grantUsd &&
      existing.cycle_anchor === config.cycleEnd
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const cycle = apiCreditCycle(existing.cycle_anchor, Date.parse(now));
      if (!cycleHasRolledOver(cycle, existing.cycle_end)) {
        if (config.linkedPlanInstanceId !== instanceId) return;
        const [legacy] = yield* sql<{ instance_id: string }>`
          SELECT instance_id FROM api_credit_balances
          WHERE linked_plan_instance_id = ${instanceId} AND instance_id <> ${instanceId} LIMIT 1`.pipe(
          Effect.orDie,
        );
        if (!legacy) return;
      }
    }
    yield* meterLock.withPermit(configureUnlocked(instanceId, config));
  });
  const record = Effect.fn("ApiCreditBalance.record")(function* (
    instanceId: ProviderInstanceId,
    state: "available" | "exhausted",
    reason: string | null,
  ) {
    const previous = yield* readCurrentRow(instanceId);
    if (!previous) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`UPDATE api_credit_balances SET balance_state = ${state}, checked_at = ${now},
      grant_stopped_at = COALESCE(grant_stopped_at, ${unpricedChecks(previous).since}),
      exhausted_at = ${state === "exhausted" ? now : null}, reason = ${reason} WHERE instance_id = ${instanceId}`.pipe(
      Effect.orDie,
    );
    yield* publishStops();
    yield* PubSub.publish(changes, undefined);
  });
  const billingConfirmed = Effect.fn("ApiCreditBalance.billingConfirmed")(function* (
    instanceId: ProviderInstanceId,
    apiKey: string,
  ) {
    if (!apiKey.trim()) return false;
    const now = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql`SELECT 1 FROM api_credit_balances
      WHERE instance_id = ${instanceId} AND charge_stopped_at IS NULL
        AND billing_binding = ${yield* billingBinding(instanceId, apiKey)} AND cycle_end > ${now}
        AND billing_confirmed_at <= ${now} AND billing_confirmed_until > ${now}`.pipe(Effect.orDie);
    return rows.length > 0;
  });
  // One outstanding review per account. Only an opaque, single-use ID leaves the
  // server. Reopening a dialog or restarting the server invalidates its predecessor.
  const reviews = new Map<
    ProviderInstanceId,
    {
      readonly id: string;
      readonly binding: string;
      readonly grantUsd: number;
      readonly cycleEnd: string;
      readonly linkedPlanInstanceId: ProviderInstanceId;
      readonly chargeStoppedAt: string | undefined;
      readonly expires: number;
    }
  >();
  const staleReview = (instanceId: ProviderInstanceId) =>
    new ApiCreditExhausted({
      instanceId,
      reason:
        "The billing review expired or the account changed. Close the form and review billing again.",
    });
  const prepareBilling = Effect.fn("ApiCreditBalance.prepareBilling")(function* (
    input: ProviderApiCreditBillingReview,
    apiKey: string,
  ) {
    const { instanceId } = input;
    const balance = yield* snapshot(instanceId);
    if (
      !balance ||
      !apiKey.trim() ||
      input.grantUsd !== balance.grantUsd ||
      Date.parse(input.cycleEnd) !== Date.parse(balance.cycleEnd) ||
      input.chargeStoppedAt !== (balance.chargeStopped ? balance.exhaustedAt : undefined)
    ) {
      return yield* staleReview(instanceId);
    }
    const id = yield* random.uuidV4();
    const binding = yield* billingBinding(instanceId, apiKey);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const [account, review] of reviews) if (review.expires <= now) reviews.delete(account);
    reviews.set(instanceId, {
      id,
      binding,
      grantUsd: balance.grantUsd,
      cycleEnd: balance.cycleEnd,
      linkedPlanInstanceId: balance.linkedPlanInstanceId,
      chargeStoppedAt: input.chargeStoppedAt,
      expires: now + 15 * 60_000,
    });
    return id;
  }, meterLock.withPermit);
  const confirmBilling = Effect.fn("ApiCreditBalance.confirmBilling")(function* (
    instanceId: ProviderInstanceId,
    apiKey: string,
    confirmedUntil: string,
    reviewId: string,
    chargeStoppedAt?: string,
  ) {
    const review = reviews.get(instanceId);
    if (!review || review.id !== reviewId) return yield* staleReview(instanceId);
    reviews.delete(instanceId);
    const binding = yield* billingBinding(instanceId, apiKey);
    const now = yield* DateTime.now;
    if (
      review.expires <= DateTime.toEpochMillis(now) ||
      binding !== review.binding ||
      chargeStoppedAt !== review.chargeStoppedAt
    )
      return yield* staleReview(instanceId);
    const timestamp = DateTime.formatIso(now);
    const end = Math.min(Date.parse(confirmedUntil), Date.parse(review.cycleEnd));
    if (!apiKey.trim() || !Number.isFinite(end) || end <= DateTime.toEpochMillis(now)) {
      return yield* new ApiCreditExhausted({
        instanceId,
        reason: "Confirm a valid key and a future promotional credit expiration.",
      });
    }
    // Only a separate, explicitly authorized lift can acknowledge a charge. Neither
    // operation resets grant use, unresolved spend, provider refusals or the settings switch.
    const updated = yield* sql`UPDATE api_credit_balances
      SET billing_binding = ${binding}, billing_confirmed_at = ${timestamp},
        billing_confirmed_until = ${DateTime.formatIso(DateTime.makeUnsafe(end))},
        charge_lifted_at = CASE WHEN charge_stopped_at IS NOT NULL THEN ${timestamp} ELSE charge_lifted_at END,
        charge_stopped_at = NULL
      WHERE instance_id = ${instanceId} AND cycle_end = ${review.cycleEnd} AND grant_usd = ${review.grantUsd}
        AND linked_plan_instance_id = ${review.linkedPlanInstanceId}
        AND charge_stopped_at IS ${chargeStoppedAt ?? null}
      RETURNING instance_id`.pipe(Effect.orDie);
    if (!updated.length)
      return yield* new ApiCreditExhausted({
        instanceId,
        reason: "The billing stop or grant changed. Review the current account before confirming.",
      });
    yield* Effect.logInfo("provider.api-credit-billing-confirmed", {
      instanceId,
      liftChargeStop: chargeStoppedAt !== undefined,
    });
    yield* publishStops();
    yield* PubSub.publish(changes, undefined);
  }, meterLock.withPermit);
  const meterUnlocked = Effect.fn("ApiCreditBalance.meter")(function* () {
    yield* checks.reprice(usage);
    const ids = yield* sql<{
      instance_id: string;
    }>`SELECT instance_id FROM api_credit_balances ORDER BY instance_id`.pipe(Effect.orDie);
    const balances = new Map<ProviderInstanceId, SnapshotRow>();
    for (const { instance_id } of ids) {
      const instanceId = ProviderInstanceId.make(instance_id);
      const row = yield* readCurrentRow(instanceId);
      if (row !== undefined) balances.set(instanceId, row);
    }
    const history = yield* launches.read.pipe(
      Effect.flatMap((journal) =>
        usage.readAccountSpend(
          [...balances].map(([instanceId, row]) => ({
            instanceId,
            linkedPlanInstanceId: ProviderInstanceId.make(row.linked_plan_instance_id),
            since: row.cycle_start,
          })),
          journal,
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not meter Claude API credit usage", {
          reason: Cause.hasDies(cause) ? "defect" : "spend_read_failed",
        }).pipe(Effect.as(new Map<ProviderInstanceId, AccountSpend>())),
      ),
    );
    const result = new Map<ProviderInstanceId, ServerProviderApiCredit>();
    let changed = false;
    lastHistory.clear();
    for (const [instanceId, row] of balances) {
      if (row.charge_stopped_at !== null) yield* disable(instanceId);
      // The meter lock protects the rows, but a request can lose its live
      // reservation during the scan. Resolve that mask only at the write.
      const now = DateTime.formatIso(yield* DateTime.now);
      const { balance, checkUsd, unpricedSince, stoppedHistory } = describeBalance(row, now);
      const spent = history.get(instanceId);
      if (spent)
        lastHistory.set(instanceId, {
          cycleStart: balance.cycleStart,
          cycleEnd: balance.cycleEnd,
          plan: balance.linkedPlanInstanceId,
          spent,
        });
      const spendUsd = combinedSpend(checkUsd, spent?.spendUsd);
      const unpricedUsage =
        unpricedSince !== null || spent?.unpricedUsage === true || spendUsd === null;
      const stop = apiCreditGrantStopReached({
        grantUsd: balance.grantUsd,
        spendUsd,
        unpricedUsage,
      });
      let current = balance;
      const pricedHistory =
        stop && spent && !spent.unpricedUsage && spendUsd !== null ? spent.spendUsd : null;
      if (stop !== (balance.grantStopped === true) || stoppedHistory !== pricedHistory) {
        yield* sql`UPDATE api_credit_balances SET
          grant_stopped_at = ${stop ? sql`COALESCE(grant_stopped_at, ${unpricedSince ?? now})` : null},
          grant_stop_history_usd = ${pricedHistory}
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
    yield* publishStops();
    return result as ReadonlyMap<ProviderInstanceId, ServerProviderApiCredit>;
  });
  const meter = meterLock.withPermit(meterUnlocked());
  const checkAdmission = Effect.fn("ApiCreditBalance.checkAdmission")(function* (
    instanceId: ProviderInstanceId,
  ) {
    // A producer can be interrupted as history is read. Capture its completion
    // signal first, so even a receipt abandoned during the read forces a recheck.
    const receipt = active.get(instanceId);
    yield* meterUnlocked();
    const balance = yield* snapshot(instanceId);
    if (balance === undefined || balance.balanceState !== "available")
      return yield* new ApiCreditExhausted({
        instanceId,
        reason: balance?.grantStopped
          ? grantStopReason(balance)
          : (balance?.reason ?? "API credit is not configured or is exhausted."),
      });
    return receipt?.cycleEnd === balance.cycleEnd ? receipt.done : undefined;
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
          // The lock is durable even if the local switch fails. Reconcile on the next meter.
          Effect.logError("Could not disable Claude API credits after a charge report", {
            instanceId,
            reason: Cause.hasDies(cause) ? "defect" : "settings_write_failed",
          }),
        ),
      );
  });
  // A crash after the durable write can leave the settings switch on.
  const locked = yield* sql<{ instance_id: string }>`SELECT instance_id FROM api_credit_balances
    WHERE charge_stopped_at IS NOT NULL`.pipe(Effect.orDie);
  for (const row of locked) yield* disable(ProviderInstanceId.make(row.instance_id));
  yield* publishStops();
  return ApiCreditBalance.of({
    configure,
    snapshot: readSnapshot,
    prepareBilling,
    confirmBilling,
    billingConfirmed,
    meter,
    launches,
    assertAvailable: Effect.fn("ApiCreditBalance.assertAvailable")(function* (instanceId) {
      // Never wait under the meter lock. A charge report or a second receipt can
      // change admission while we wait, so check the settled balance each time.
      for (;;) {
        const done = yield* checkAdmission(instanceId);
        if (!done) return;
        yield* Deferred.await(done);
      }
    }),
    recordFailure: Effect.fn("ApiCreditBalance.recordFailure")(
      function* (instanceId, driver, error) {
        const failure = apiCreditFailure(driver, error);
        if (!failure) return;
        if (failure.kind === "provider_refused")
          return yield* meterLock.withPermit(record(instanceId, "exhausted", failure.reason));
        // Preserve the original stop time, but invalidate a review on every report.
        // Serialize with confirmation so an earlier dialog cannot lift a later stop.
        const charged = yield* meterLock
          .withPermit(
            Effect.gen(function* () {
              if ((yield* snapshot(instanceId)) === undefined) return false;
              yield* Effect.logError("Anthropic reported a charge for a Claude API account", {
                instanceId,
              });
              reviews.delete(instanceId);
              const now = DateTime.formatIso(yield* DateTime.now);
              yield* sql`UPDATE api_credit_balances SET charge_stopped_at = ${now},
            charge_stop_reason = ${API_CREDIT_CHARGE_REASON}, billing_binding = NULL,
            billing_confirmed_at = NULL, billing_confirmed_until = NULL
            WHERE instance_id = ${instanceId} AND charge_stopped_at IS NULL`.pipe(Effect.orDie);
              yield* publishStops();
              yield* PubSub.publish(changes, undefined);
              return true;
            }),
          )
          .pipe(Effect.uninterruptible);
        if (charged) yield* disable(instanceId);
      },
    ),
    recordSuccess: Effect.fn("ApiCreditBalance.recordSuccess")(function* (instanceId) {
      yield* meterLock.withPermit(record(instanceId, "available", null));
      // Routing reads the stored stop, so a call that crossed the cap stops the account now.
      yield* meter;
    }),
    beginCheck: Effect.fn("ApiCreditBalance.beginCheck")(function* (instanceId, source, apiKey) {
      const balance = (yield* meterUnlocked()).get(instanceId);
      // Scope exit covers interruption, timeouts and defects. Only an explicit
      // pre-dispatch rejection may discard the durable receipt without tokens.
      const { slot, reservation, release } = yield* Effect.acquireRelease(
        withReceiptView(
          instanceId,
          Effect.gen(function* () {
            const reservation =
              balance && !balance.grantStopped && !balance.chargeStopped && apiKey.trim()
                ? yield* checks.reserve(
                    instanceId,
                    source,
                    balance.cycleEnd,
                    yield* billingBinding(instanceId, apiKey),
                  )
                : undefined;
            if (!reservation || !balance)
              return yield* new ApiCreditExhausted({
                instanceId,
                reason:
                  balance?.reason ??
                  (balance?.unattested
                    ? BILLING_CONFIRMATION_REQUIRED
                    : "API usage is pending or credit is unavailable."),
              });
            const slot = {
              id: reservation.id,
              cycleEnd: balance.cycleEnd,
              done: yield* Deferred.make<void>(),
            };
            active.set(instanceId, slot);
            const release = Effect.gen(function* () {
              const owned = active.get(instanceId)?.id === slot.id;
              if (owned) active.delete(instanceId);
              if (!(yield* Deferred.succeed(slot.done, undefined))) return;
              if (owned) yield* publishStops();
              yield* PubSub.publish(changes, undefined);
            });
            return { slot, reservation, release };
          }),
        ),
        (receipt) => receipt.release,
      );
      const finish: FinishCheck = (usage, outcome) =>
        meterLock
          .withPermit(
            withReceiptView(
              instanceId,
              Effect.gen(function* () {
                if (active.get(instanceId)?.id !== slot.id) return;
                yield* reservation.finish(usage);
                if (usage === "not_sent") return;
                // A failed call can still report billable tokens. Settle them before readers
                // see the finished receipt, and count missing tokens as unknown from now on.
                active.delete(instanceId);
                const settled = (yield* meterUnlocked()).get(instanceId);
                if (outcome === "success" && settled?.cycleEnd === slot.cycleEnd)
                  yield* record(instanceId, "available", null);
              }),
            ).pipe(Effect.ensuring(release)),
          )
          .pipe(Effect.uninterruptible);
      return finish;
    }, meterLock.withPermit),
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
  /** Session policy overrides both the credit expiry preference and a refusal of the plan. */
  readonly planOnly?: boolean;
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
    if (input.planOnly) return false;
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
    if (
      !(yield* input.apiCreditBalance.value.billingConfirmed(
        input.instanceId,
        settingsSecretLiteral(input.settings.apiKey),
      ))
    )
      return false;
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
