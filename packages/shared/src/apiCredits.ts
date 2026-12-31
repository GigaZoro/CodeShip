import type { ApiCreditUsageRow } from "@t3tools/contracts/apiCreditUsage";
import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApiCreditBillingConfirmation,
  ProviderApiCreditBillingReview,
} from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import { t } from "./i18n.ts";
import { formatUsd } from "./usageFormat.ts";
import {
  apiCreditExpiresAt,
  formatDuration,
  hasCurrentApiCreditConfirmation,
  hasKnownApiCreditSpend,
  isValidApiCreditSpend,
} from "./usageLimits.ts";

/**
 * `spent` and `expired` mirror `hasUsableApiCredit`. Routing stops on Anthropic's refusal, CodeShip's
 * grant stop or the cycle end. `unknown` is a balance not yet metered; `error` is a non-fatal
 * configuration or secret-read problem on attached API credits while the plan itself keeps running.
 */
export type ApiCreditAccountState =
  | "available"
  | "unknown"
  | "charge_stopped"
  | "unattested"
  | "unpriced"
  | "spent"
  | "expired"
  | "disabled"
  | "error";

export interface ApiCreditAccountView {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly planName: string;
  readonly state: ApiCreditAccountState;
  readonly grantUsd: number;
  readonly spendUsd: number | null;
  readonly remainingUsd: number | null;
  /** 0–100 and at least 1 while any credit is left; null when the remaining credit is unknown. */
  readonly remainingPercent: number | null;
  /** Billing reviews bind to the configured cycle even if a key expires sooner. */
  readonly cycleEnd: string;
  readonly expiresAt: string;
  readonly chargeStoppedAt?: string;
  readonly billingConfirmedUntil?: string;
  /** Why the numbers are incomplete or the account stopped, when there is a reason. */
  readonly note: string | null;
}

export type ApiCreditBillingAction =
  | { readonly kind: "confirm"; readonly input: ProviderApiCreditBillingConfirmation }
  | {
      readonly kind: "lift";
      readonly input: ProviderApiCreditBillingConfirmation & { readonly chargeStoppedAt: string };
    };

export type PrepareApiCreditBilling = (
  input: ProviderApiCreditBillingReview,
) => Promise<{ reviewId: string } | { error: string }>;
export const apiCreditBillingReview = (
  account: ApiCreditAccountView,
): ProviderApiCreditBillingReview => ({
  instanceId: account.instanceId,
  grantUsd: account.grantUsd,
  cycleEnd: account.cycleEnd,
  ...(account.state === "charge_stopped" && account.chargeStoppedAt
    ? { chargeStoppedAt: account.chargeStoppedAt }
    : {}),
});
export type SaveApiCreditBilling = (action: ApiCreditBillingAction) => Promise<string | null>;

/** UTC only. Reject dates JavaScript normalizes, including an extra day in a short month. */
export function apiCreditBillingAction(
  account: ApiCreditAccountView,
  form: {
    readonly reviewId: string | null;
    readonly confirmed: boolean;
    readonly expiresUtc: string;
    readonly accountName: string;
  },
  now: number,
): ApiCreditBillingAction | null {
  if (!form.reviewId || !form.confirmed || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(form.expiresUtc))
    return null;
  const confirmedUntil = form.expiresUtc.replace(" ", "T") + ":00.000Z";
  const end = Date.parse(confirmedUntil);
  if (
    !(end > now) ||
    DateTime.formatIso(DateTime.makeUnsafe(end)) !== confirmedUntil ||
    !(Date.parse(account.cycleEnd) > now)
  )
    return null;
  const input = {
    instanceId: account.instanceId,
    reviewId: form.reviewId,
    confirmedUntil,
    confirmedNoAutoReload: true as const,
  };
  if (account.state === "unattested") return { kind: "confirm", input };
  if (
    account.state !== "charge_stopped" ||
    !account.chargeStoppedAt ||
    form.accountName !== account.instanceId
  )
    return null;
  return { kind: "lift", input: { ...input, chargeStoppedAt: account.chargeStoppedAt } };
}

export function apiCreditBillingCopy(account: ApiCreditAccountView) {
  const lifting = account.state === "charge_stopped";
  return {
    lifting,
    title: lifting ? t("Lift charge stop") : t("Confirm billing"),
    review: t("Review billing for {account}", { account: account.displayName }),
    instructions: lifting
      ? t(
          "Resolve the reported charge in Anthropic Console first. Lifting this stop leaves other limits and the account switch unchanged.",
        )
      : t(
          "Check this key and its organization in Anthropic Console. This confirmation applies only on this machine and ends with the current cycle or the earlier expiration you enter.",
        ),
    expiry: t("Earlier of key and promotional credit expiration (UTC)"),
    pattern: t("Use YYYY-MM-DD HH:mm in UTC."),
    statement: t(
      "I verified this key and organization have promotional funds, zero purchased balance, automatic reload off and no paid fallback.",
    ),
    typeAccount: t("Type {id} to lift this charge stop.", { id: account.instanceId }),
  };
}

export interface ApiCreditSummary {
  /** In the order routing spends them: soonest expiry first, spent and expired accounts last. */
  readonly accounts: ReadonlyArray<ApiCreditAccountView>;
  readonly unlinkedPlans: ReadonlyArray<{
    readonly planInstanceId: ProviderInstanceId;
    readonly planName: string;
    readonly suggestedGrantUsd: number | null;
  }>;
  /** Over usable accounts only. */
  readonly usableGrantUsd: number;
  /** Known remaining credit over usable accounts; null when none of them could be priced. */
  readonly usableRemainingUsd: number | null;
  /** Some usable account could not be priced, so `usableRemainingUsd` is a lower bound. */
  readonly remainingIsLowerBound: boolean;
  /** The account routing spends next. */
  readonly next: ApiCreditAccountView | null;
}

const usable = (account: ApiCreditAccountView) =>
  account.state === "available" || account.state === "unknown";

const expiryMillis = (iso: string) => Date.parse(iso) || Infinity;

const displayedExpiry = (credit: ServerProviderApiCredit, now: number) =>
  hasCurrentApiCreditConfirmation(credit, now) ? apiCreditExpiresAt(credit) : credit.cycleEnd;

function accountState(credit: ServerProviderApiCredit, now: number): ApiCreditAccountState {
  if (credit.chargeStopped || credit.stopKind === "charge_reported") return "charge_stopped";
  if (
    credit.stopKind === "missing_usage" ||
    credit.stopKind === "pricing_unavailable" ||
    credit.stopKind === "meter_fault"
  )
    return "unpriced";
  if (credit.configurationError === undefined) {
    if (!hasKnownApiCreditSpend(credit)) return "unpriced";
    if (expiryMillis(credit.cycleEnd) <= now) return "expired";
    if (!hasCurrentApiCreditConfirmation(credit, now)) return "unattested";
  }
  if (credit.enabled === false) return "disabled";
  if (credit.configurationError !== undefined || credit.balanceState === "unknown") return "error";
  if (
    credit.grantStopped ||
    credit.balanceState === "exhausted" ||
    credit.stopKind === "grant_reached" ||
    credit.stopKind === "provider_refused"
  )
    return "spent";
  return credit.estimatedRemainingUsd === null ? "unknown" : "available";
}

// Provider snapshots include the recorded spend. Only Usage computes a remaining estimate.
function providerAccountState(credit: ServerProviderApiCredit, now: number) {
  const state = accountState(credit, now);
  return state === "unknown" ? "available" : state;
}

/** A credit check can itself spend money. Leave known stops for Usage to explain. */
export function apiCreditCheckBlocker(
  credit: ServerProviderApiCredit | undefined,
  now: number,
): string | null {
  const state = credit && providerAccountState(credit, now);
  if (state === "charge_stopped")
    return t("Anthropic reported a charge. Review billing in Usage → API credits.");
  if (credit && state === "unpriced") return billingWarning(credit, state);
  if (
    credit &&
    credit.grantUsd > 0 &&
    !credit.grantStopped &&
    credit.stopKind !== "grant_reached" &&
    Date.parse(credit.cycleEnd) > now &&
    (state === "spent" || state === "available")
  )
    return null;
  return t("Review this account in Usage → API credits before checking its balance.");
}

function billingWarning(
  credit: ServerProviderApiCredit,
  state: ApiCreditAccountState,
): string | null {
  if (state === "charge_stopped")
    return t(
      "Anthropic reported a charge. Review this account in Console before lifting the stop.",
    );
  if (state === "unattested")
    return t(
      "Verify the promotional balance, key expiration and payment settings in Anthropic Console.",
    );
  if (state === "unpriced") {
    return credit.stopKind === "missing_usage"
      ? t("Usage is missing for a previous request. The account stays blocked for this cycle.")
      : t("Spending is unknown. CodeShip will check again when usage and prices are available.");
  }
  return null;
}

export function summarizeApiCredits(
  rows: ReadonlyArray<ApiCreditUsageRow>,
  now: number,
): ApiCreditSummary {
  const accounts = rows
    .flatMap((row) =>
      row.apiAccounts.map(({ instanceId, displayName, credit }): ApiCreditAccountView => {
        const state = accountState(credit, now);
        const warning = billingWarning(credit, state);
        const remainingUsd =
          state === "spent" || state === "expired"
            ? 0
            : state === "error" || warning !== null || credit.estimatedRemainingUsd === null
              ? null
              : Math.max(0, credit.estimatedRemainingUsd);
        return {
          instanceId,
          displayName,
          planName: row.planName,
          state,
          grantUsd: credit.grantUsd,
          spendUsd: credit.spendUsd,
          remainingUsd,
          remainingPercent:
            remainingUsd === null || credit.grantUsd <= 0
              ? null
              : remainingUsd <= 0
                ? 0
                : Math.max(1, Math.round(Math.min(100, (remainingUsd / credit.grantUsd) * 100))),
          cycleEnd: credit.cycleEnd,
          expiresAt: displayedExpiry(credit, now),
          ...(state === "charge_stopped" && credit.exhaustedAt
            ? { chargeStoppedAt: credit.exhaustedAt }
            : {}),
          ...(credit.billingConfirmedUntil
            ? { billingConfirmedUntil: credit.billingConfirmedUntil }
            : {}),
          note:
            warning ??
            (state === "disabled"
              ? ((credit.configurationError === undefined ? credit.reason : undefined) ??
                t("Included API credits are turned off for this account."))
              : (credit.configurationError ??
                credit.reason ??
                (state !== "unknown"
                  ? null
                  : t("Some usage could not be priced; remaining credit is unknown.")))),
        };
      }),
    )
    // flatMap returns a fresh array, so sorting in place is safe.
    .sort(
      (a, b) =>
        Number(!usable(a)) - Number(!usable(b)) ||
        expiryMillis(a.expiresAt) - expiryMillis(b.expiresAt),
    );
  const usableAccounts = accounts.filter(usable);
  const priced = usableAccounts.filter((account) => account.remainingUsd !== null);
  return {
    accounts,
    unlinkedPlans: rows
      .filter((row) => row.apiAccounts.length === 0)
      .map(({ planInstanceId, planName, suggestedGrantUsd }) => ({
        planInstanceId,
        planName,
        suggestedGrantUsd,
      })),
    usableGrantUsd: usableAccounts.reduce((sum, account) => sum + account.grantUsd, 0),
    usableRemainingUsd:
      priced.length === 0 && usableAccounts.length > 0
        ? null
        : priced.reduce((sum, account) => sum + (account.remainingUsd ?? 0), 0),
    remainingIsLowerBound: priced.length > 0 && priced.length < usableAccounts.length,
    next: usableAccounts[0] ?? null,
  };
}

export function formatApiCreditTotal(summary: ApiCreditSummary): string {
  if (summary.usableGrantUsd === 0) {
    return summary.accounts.some(({ state }) => state !== "spent" && state !== "expired")
      ? t("No API credits available to use")
      : t("No API credit left this cycle");
  }
  const grant = formatUsd(summary.usableGrantUsd);
  if (summary.usableRemainingUsd === null)
    return t("{grant} in grants, remaining unknown", { grant });
  const values = { remaining: formatUsd(summary.usableRemainingUsd), grant };
  return summary.remainingIsLowerBound
    ? t("At least {remaining} left of {grant}", values)
    : t("{remaining} left of {grant}", values);
}

function unpricedAmount(spendUsd: number | null, grant: string): string {
  return isValidApiCreditSpend(spendUsd) && spendUsd > 0
    ? t("At least {spend} spent of {grant}", { spend: formatUsd(spendUsd), grant })
    : t("Unknown cost");
}

export function formatApiCreditAmount(account: ApiCreditAccountView): string {
  const grant = formatUsd(account.grantUsd);
  switch (account.state) {
    case "charge_stopped":
      return t("Charge reported");
    case "unattested":
      return t("Confirm billing");
    case "unpriced":
      return unpricedAmount(account.spendUsd, grant);
    case "disabled":
      return account.grantUsd > 0 ? t("Paused · {grant} grant", { grant }) : t("Paused");
    case "error":
      return account.grantUsd > 0 ? t("Unavailable · {grant} grant", { grant }) : t("Unavailable");
    case "spent":
      return t("Spent · {grant} grant", { grant });
    case "expired":
      return t("Expired · {grant} grant", { grant });
    case "unknown":
      return account.spendUsd === null
        ? t("{grant} grant · spend unknown", { grant })
        : t("At least {spend} spent of {grant}", { spend: formatUsd(account.spendUsd), grant });
    case "available":
      return t("{remaining} of {grant} left", {
        remaining: formatUsd(account.remainingUsd ?? 0),
        grant,
      });
  }
}

export function formatApiCreditExpiry(expiresAt: string, now: number): string {
  const ms = expiryMillis(expiresAt) - now;
  return ms <= 0 ? t("Expired") : t("Expires in {duration}", { duration: formatDuration(ms) });
}

export function formatApiCreditNext(summary: ApiCreditSummary, now: number): string | null {
  const next = summary.next;
  return next
    ? t("{account} is spent first, expires in {duration}", {
        account: next.displayName,
        duration: formatDuration(expiryMillis(next.expiresAt) - now),
      })
    : null;
}

export function formatUnlinkedApiCreditPlans(summary: ApiCreditSummary): string {
  return t("Not linked: {plans}", {
    plans: summary.unlinkedPlans
      .map((plan) =>
        plan.suggestedGrantUsd === null
          ? plan.planName
          : t("{plan} (up to {grant})", {
              plan: plan.planName,
              grant: formatUsd(plan.suggestedGrantUsd),
            }),
      )
      .join(", "),
  });
}

export interface ProviderApiCreditSummary {
  readonly state: ApiCreditAccountState;
  readonly listLabel: string;
  readonly headline: string;
  readonly expiryLabel: string | null;
  readonly detail: string | null;
  readonly tone: "neutral" | "warning" | "error";
}

export function summarizeProviderApiCredit(
  credit: ServerProviderApiCredit,
  now: number,
): ProviderApiCreditSummary {
  const expiresAt = displayedExpiry(credit, now);
  const expired = expiryMillis(expiresAt) <= now;
  const state = providerAccountState(credit, now);
  const grant = formatUsd(credit.grantUsd);
  const hasValidExpiry = Number.isFinite(Date.parse(expiresAt));
  const expiryLabel =
    !hasValidExpiry || (state === "error" && expired)
      ? null
      : formatApiCreditExpiry(expiresAt, now);
  switch (state) {
    case "charge_stopped":
    case "unattested":
    case "unpriced": {
      const headline =
        state === "charge_stopped"
          ? t("Charge reported")
          : state === "unattested"
            ? t("Confirm billing")
            : unpricedAmount(credit.spendUsd, grant);
      return {
        state,
        headline,
        expiryLabel,
        tone: state === "charge_stopped" ? "error" : "warning",
        listLabel: t("API credits · {detail}", { detail: headline }),
        detail: billingWarning(credit, state),
      };
    }
    case "disabled":
      return {
        state,
        tone: "neutral",
        listLabel: t("API credits · Paused"),
        headline: credit.grantUsd > 0 ? t("Paused · {grant} grant", { grant }) : t("Paused"),
        expiryLabel: expired ? null : expiryLabel,
        detail:
          (credit.configurationError === undefined ? credit.reason : undefined) ??
          t("Included API credits are turned off for this account."),
      };
    case "error": {
      const errorText = credit.configurationError ?? credit.reason ?? t("Unavailable");
      return {
        state,
        tone: "warning",
        listLabel: t("API credits · {detail}", { detail: errorText }),
        headline:
          credit.grantUsd > 0 ? t("Unavailable · {grant} grant", { grant }) : t("Unavailable"),
        expiryLabel,
        detail: errorText,
      };
    }
    case "expired":
      return {
        state,
        tone: "error",
        listLabel: t("API credits · Expired"),
        headline: t("Expired · {grant} grant", { grant }),
        expiryLabel: null,
        detail: credit.reason ?? null,
      };
    case "spent":
      return {
        state,
        tone: "error",
        listLabel: t("API credits · Spent"),
        headline: t("Spent · {grant} grant", { grant }),
        expiryLabel,
        detail: credit.reason ?? null,
      };
    case "available": {
      if (credit.estimatedRemainingUsd === null) {
        return {
          state,
          tone: "neutral",
          listLabel: t("API credits · {grant} grant", { grant }),
          headline: t("Available · {grant} grant", { grant }),
          expiryLabel,
          detail: credit.reason ?? null,
        };
      }
      const remaining = formatUsd(Math.max(0, credit.estimatedRemainingUsd));
      return {
        state,
        tone: "neutral",
        listLabel: t("API credits · {remaining} of {grant} left", { remaining, grant }),
        headline: t("{remaining} of {grant} left", { remaining, grant }),
        expiryLabel,
        detail: credit.reason ?? null,
      };
    }
  }
}

export function apiCreditClaimSteps(summary: ApiCreditSummary): ReadonlyArray<string> {
  return [
    t("Open claude.ai → Settings → Billing → API credits and claim the grant for this plan."),
    t("Link an Anthropic Console organization and turn off automatic reload in Console billing."),
    t(
      "Save the key, grant and cycle end under Settings → Providers & models. In Usage, confirm billing for this account on this machine before using credits.",
    ),
    ...(summary.unlinkedPlans.length > 0
      ? [
          t("Configure these accounts: {accounts}.", {
            accounts: summary.unlinkedPlans.map((plan) => plan.planName).join(", "),
          }),
        ]
      : []),
  ];
}
