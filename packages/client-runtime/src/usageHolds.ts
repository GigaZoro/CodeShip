import type {
  ModelSelection,
  ProviderCreditGrant,
  ProviderLimitAlternative,
  ProviderRetryUsageLimitResult,
  ProviderThreadLimitStandResult,
  ProviderThreadLimitWaitReason,
  ProviderUsageHold,
  ServerProvider,
} from "@t3tools/contracts";
import { getFormattingLocale, msg, t } from "@t3tools/shared/i18n";

export interface HeldAccount {
  readonly provider: ServerProvider;
  readonly hold: ProviderUsageHold;
}

/** The holds of one driver's accounts; a hold of an account the server no longer lists is dropped. */
export function heldAccountsForDriver(
  providers: ReadonlyArray<ServerProvider>,
  holds: ReadonlyArray<ProviderUsageHold>,
  driver: ServerProvider["driver"],
): ReadonlyArray<HeldAccount> {
  return holds.flatMap((hold) => {
    const provider = providers.find(
      (candidate) => candidate.instanceId === hold.instanceId && candidate.driver === driver,
    );
    return provider ? [{ provider, hold }] : [];
  });
}

/** What a held account shows: the app cap by name, otherwise when the hold ends. */
export function describeUsageHold(
  hold: ProviderUsageHold,
  formatTime: (isoDate: string) => string,
): string {
  if (hold.chargeStopped)
    return t("Anthropic reported a charge. Review billing in Usage → API credits.");
  if (hold.apiCredit)
    return t("API credit spent; waits for the next billing cycle or a successful credit check");
  if (hold.appCap) return t("ChatGPT's app limit stopped it");
  if (hold.heldUntil === undefined) return t("Held until its next turn");
  const time = formatTime(hold.heldUntil);
  return hold.estimated ? t("Held until about {time}", { time }) : t("Held until {time}", { time });
}

/** What is left of the prepaid credits the user allowed an account, never more than is left. */
export function creditGrantLeftText(
  grant: Pick<ProviderCreditGrant, "capCredits" | "remainingCredits">,
): string {
  const format = new Intl.NumberFormat(getFormattingLocale());
  return t("Prepaid credits left: {remaining} of {cap}", {
    remaining: format.format(Math.floor(grant.remainingCredits)),
    cap: format.format(grant.capCredits),
  });
}

/**
 * What Try again reports: whether new work can start on the account now, as the server's admission
 * decides it. Lifting a hold does not help an account whose plan usage is still used up.
 */
export function describeRetryOutcome(
  result: ProviderRetryUsageLimitResult,
  resumes: boolean,
  formatTime: (isoDate: string) => string,
  apiCredit = false,
): { readonly limited: boolean; readonly title: string; readonly description: string } {
  if (result.limitedUntil === undefined) {
    if (apiCredit && result.apiCreditChecked !== true) {
      return {
        limited: true,
        title: t("Could not confirm API credit"),
        description: t("Review this account in Usage → API credits before checking its balance."),
      };
    }
    const onCredits = result.credits === "spending";
    const description = resumes
      ? onCredits
        ? t("The chat continues on it within a minute, on its prepaid credits.")
        : t("The chat continues on it within a minute.")
      : onCredits
        ? t("Send a message to try the account again. It runs on its prepaid credits.")
        : t("Send a message to try the account again.");
    return {
      limited: false,
      title: result.apiCreditChecked === true ? t("API credit available") : t("Account released"),
      description,
    };
  }
  if (result.limitedUntil === null)
    return {
      limited: true,
      title: t("Account still limited"),
      description: t("The account is waiting for available usage."),
    };
  const time = formatTime(result.limitedUntil);
  const held = result.estimated
    ? t("Its usage limit still holds it until about {time}.", { time })
    : t("Its usage limit still holds it until {time}.", { time });
  const credits =
    result.credits === "not_enabled"
      ? t(
          "Its prepaid credits are not used: Spend prepaid credits is off in Settings → Providers & models.",
        )
      : result.credits === "out_of_scope"
        ? t("Its prepaid credits are allowed only for other threads' work.")
        : result.credits === "cap_reached"
          ? t("The prepaid credits you allowed it are spent.")
          : result.credits === "used_up"
            ? t("Its prepaid credits are used up too.")
            : null;
  return {
    limited: true,
    title: t("Account still limited"),
    description: credits === null ? held : `${held} ${credits}`,
  };
}
export const apiCreditCheckDescription = (resolve: typeof t = t) =>
  resolve(
    msg(
      "Runs a tiny billable check when API credits are next in expiry order. The account stays blocked until the next cycle or the API confirms available credit.",
    ),
  );

/** The selection a one-click switch applies: the alternative's account and model. */
export function limitAlternativeSelection(alternative: ProviderLimitAlternative): ModelSelection {
  return { instanceId: alternative.instanceId, model: alternative.model };
}

/** Plain explanation of why automatic switching did not move a waiting chat to another account. */
export function describeLimitWaitReason(
  reason: ProviderThreadLimitWaitReason | undefined,
  providerName: string,
): string | null {
  switch (reason) {
    case "pinned_provider":
      return t("Pinned to {provider}, so automatic switching checks only {provider} accounts.", {
        provider: providerName,
      });
    case "switching_off":
      return t("Automatic account switching is off in Settings → Threads.");
    case "all_accounts_limited":
      return t("Every other account that could run this chat is also out of usage.");
    case "no_other_accounts":
      return t("No other signed-in subscription account is available.");
    case "funding_unverified":
      return t("CodeShip could not confirm that another account's plan covers this workspace.");
    case undefined:
      return null;
  }
}

/** What the composer says when every account of the chat's provider is out of usage. */
export function describeLimitStand(
  limited: NonNullable<ProviderThreadLimitStandResult["limited"]>,
  providerName: string,
  formatTime: (isoDate: string) => string,
): { readonly title: string; readonly description: string } {
  const time = formatTime(limited.until);
  const base =
    limited.alternatives.length > 0
      ? t("The first one has room again {time}. Another provider can run this chat now.", {
          time,
        })
      : t("This chat can run again {time}.", { time });
  const waitReason = describeLimitWaitReason(limited.reason, providerName);
  return {
    title: t("Every {provider} account is out of usage", { provider: providerName }),
    description: waitReason === null ? base : `${waitReason} ${base}`,
  };
}
