import type { ApiCreditUsageRow } from "@t3tools/contracts/apiCreditUsage";
import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { t } from "./i18n.ts";
import { formatUsd } from "./usageFormat.ts";
import { formatDuration } from "./usageLimits.ts";

/**
 * `spent` and `expired` mirror `accountUsageTier`: routing stops on Anthropic's refusal, CodeShip's
 * grant stop or the cycle end. `unknown` is a balance not yet metered; `error` is a non-fatal
 * configuration or secret-read problem on attached API credits while the plan itself keeps running.
 */
export type ApiCreditAccountState =
  | "available"
  | "unknown"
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
  readonly expiresAt: string;
  /** Why the numbers are incomplete or the account stopped, when there is a reason. */
  readonly note: string | null;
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

export function summarizeApiCredits(
  rows: ReadonlyArray<ApiCreditUsageRow>,
  now: number,
): ApiCreditSummary {
  const accounts = rows
    .flatMap((row) =>
      row.apiAccounts.map(({ instanceId, displayName, credit }): ApiCreditAccountView => {
        const state: ApiCreditAccountState =
          credit.enabled === false
            ? "disabled"
            : credit.configurationError !== undefined
              ? "error"
              : expiryMillis(credit.cycleEnd) <= now
                ? "expired"
                : credit.balanceState === "exhausted"
                  ? "spent"
                  : credit.estimatedRemainingUsd === null
                    ? "unknown"
                    : "available";
        const remainingUsd =
          state === "spent" || state === "expired"
            ? 0
            : state === "error" || credit.estimatedRemainingUsd === null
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
          expiresAt: credit.cycleEnd,
          note:
            state === "disabled"
              ? ((credit.configurationError === undefined ? credit.reason : undefined) ??
                t("Included API credits are turned off for this account."))
              : (credit.configurationError ??
                credit.reason ??
                (state !== "unknown"
                  ? null
                  : t("Some usage could not be priced; remaining credit is unknown."))),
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
    return summary.accounts.some(({ state }) => state === "error" || state === "disabled")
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

export function formatApiCreditAmount(account: ApiCreditAccountView): string {
  const grant = formatUsd(account.grantUsd);
  switch (account.state) {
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
  const expired = expiryMillis(credit.cycleEnd) <= now;
  const state: ApiCreditAccountState =
    credit.enabled === false
      ? "disabled"
      : credit.configurationError !== undefined
        ? "error"
        : expired
          ? "expired"
          : credit.balanceState === "exhausted"
            ? "spent"
            : credit.estimatedRemainingUsd === null && credit.unpricedUsage
              ? "unknown"
              : "available";
  const grant = formatUsd(credit.grantUsd);
  const hasValidExpiry = Number.isFinite(Date.parse(credit.cycleEnd));
  const expiryLabel =
    !hasValidExpiry || (state === "error" && expired)
      ? null
      : formatApiCreditExpiry(credit.cycleEnd, now);
  switch (state) {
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
    case "unknown":
      return {
        state,
        tone: "neutral",
        listLabel: t("API credits · {grant} grant", { grant }),
        headline:
          credit.spendUsd === null || credit.spendUsd === 0
            ? t("{grant} grant · spend unknown", { grant })
            : t("At least {spend} spent of {grant}", {
                spend: formatUsd(credit.spendUsd),
                grant,
              }),
        expiryLabel,
        detail: credit.reason ?? t("Some usage could not be priced; remaining credit is unknown."),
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
      "Create an API key in that organization. In Settings → Providers & models, open the Claude account, save the API credits key, and enter the monthly grant and cycle end shown in Billing. Included API credits are enabled by default.",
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
