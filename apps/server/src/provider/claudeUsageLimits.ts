import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const WINDOWS: Readonly<
  Record<string, Pick<ServerProviderUsageWindow, "kind" | "label" | "windowDurationMins">>
> = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
};

/** Reuse probed display names for streamed bucket types so mid-turn updates target the same row. */
const OVERAGE_INCLUDED_EVENT_TYPE = "seven_day_overage_included";

// The SDK does not yet type the spend budget returned by `get_usage`.
const SpendMoney = Schema.Struct({
  amount_minor: Schema.Natural,
  currency: Schema.NonEmptyString,
  exponent: Schema.Natural,
});
const decodeSpendBudget = Schema.decodeUnknownOption(
  Schema.Struct({ enabled: Schema.Boolean, used: SpendMoney, limit: SpendMoney }),
);

export interface ClaudeScopedLimitNames {
  readonly overageIncluded: string | undefined;
}

export const makeClaudeScopedLimitNames = Ref.make<ClaudeScopedLimitNames>({
  overageIncluded: undefined,
});

const SCOPED_WINDOW_PREFIX = "seven_day_";
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

function scopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`;
}

/** A model-scoped weekly allowance blocks only its own model; an unknown model is not blocked. */
export function windowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string | null,
): boolean {
  if (!window.id.startsWith(SCOPED_WINDOW_PREFIX)) return true;
  return model !== null && scopeToken(model).includes(window.id.slice(SCOPED_WINDOW_PREFIX.length));
}

/** The usage window a streamed rate-limit type refers to, under the id probes give it. */
export function claudeRateLimitWindowId(
  type: string,
  names: ClaudeScopedLimitNames,
): string | undefined {
  if (type !== OVERAGE_INCLUDED_EVENT_TYPE) return type;
  return names.overageIncluded === undefined ? undefined : scopedWindowId(names.overageIncluded);
}

function scopedWindow(
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  return {
    id: scopedWindowId(displayName),
    kind: "weekly",
    label: `Weekly · ${displayName}`,
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
    model: displayName,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** A non-negative amount in minor units, written in major units with `exponent` decimals. */
function formatMinorUnits(amountMinor: number, exponent: number): string {
  return (Math.max(0, amountMinor) / 10 ** exponent).toFixed(exponent);
}

const ISO_CURRENCY = /^[A-Z]{3}$/;

/** Intl accepts any well-formed ISO 4217 code and gives an unknown one two decimals. */
function currencyExponent(currency: string): number {
  return (
    new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/** What extra usage has left this billing period: the spend budget, else the extra-usage limit. */
function readClaudeCredits(
  rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>,
): ServerProviderUsageCredits | undefined {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  const spendCurrency = spend?.limit.currency.trim();
  if (
    spend?.enabled &&
    spendCurrency &&
    spendCurrency === spend.used.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
  ) {
    return {
      balance: formatMinorUnits(
        spend.limit.amount_minor - spend.used.amount_minor,
        spend.limit.exponent,
      ),
      currency: spendCurrency,
      unlimited: false,
    };
  }
  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  // Extra-usage amounts are minor units of `currency`, which the CLI takes as USD when absent.
  const currency = extra.currency?.trim().toUpperCase() || "USD";
  if (!ISO_CURRENCY.test(currency)) return { unlimited: extra.monthly_limit === null };
  if (extra.monthly_limit === null) return { currency, unlimited: true };
  if (typeof extra.used_credits !== "number" || !Number.isFinite(extra.monthly_limit)) {
    return { currency, unlimited: false };
  }
  // The endpoint states the scale as `decimal_places`, which the pinned SDK does not type yet.
  const decimalPlaces = (extra as { readonly decimal_places?: unknown }).decimal_places;
  const exponent =
    typeof decimalPlaces === "number" && Number.isInteger(decimalPlaces) && decimalPlaces >= 0
      ? Math.min(decimalPlaces, 6)
      : currencyExponent(currency);
  return {
    balance: formatMinorUnits(extra.monthly_limit - extra.used_credits, exponent),
    currency,
    unlimited: false,
  };
}

function percentFromAmounts(used: number | null | undefined, limit: number | null | undefined) {
  if (
    typeof used !== "number" ||
    typeof limit !== "number" ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined;
  }
  const percent = (used / limit) * 100;
  return Number.isFinite(percent) ? clampPercent(percent) : undefined;
}

function readSpendPercent(rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>) {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  // Minor-unit ratios require matching currency and scale; spend.percent is rounded.
  if (
    spend?.enabled &&
    spend.used.currency.trim().length > 0 &&
    spend.used.currency.trim() === spend.limit.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
  ) {
    const percent = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor);
    if (percent !== undefined) return percent;
  }

  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization;
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0
    ? clampPercent(percent)
    : undefined;
}

/**
 * `model_scoped` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up.
 */
interface ModelScopedWindow {
  readonly display_name: string;
  readonly utilization: number | null;
  readonly resets_at: string | null;
}

function readModelScoped(rateLimits: object): ReadonlyArray<ModelScopedWindow> {
  const raw = (rateLimits as { readonly model_scoped?: unknown }).model_scoped;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is ModelScopedWindow =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as ModelScopedWindow).display_name === "string",
  );
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function makeWindow(
  id: keyof typeof WINDOWS & string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window = WINDOWS[id]!;
  return {
    id,
    ...window,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** Stream utilization is 0-1. Drop unnamed overage buckets until probed to avoid unreconcilable rows. */
export function claudeRateLimitEventToUpdate(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ProviderUsageLimitsUpdate | undefined {
  // Recent CLIs report all subscription windows even when get_usage is unavailable
  // for setup-token authentication. The pinned SDK does not type this field yet.
  const unified = (info as { readonly unifiedWindows?: unknown }).unifiedWindows;
  const windows: ServerProviderUsageWindow[] = [];
  if (typeof unified === "object" && unified !== null && !Array.isArray(unified)) {
    for (const id of Object.keys(WINDOWS)) {
      const window = (unified as Record<string, unknown>)[id];
      if (typeof window !== "object" || window === null || !("utilization" in window)) continue;
      const used = window.utilization;
      if (typeof used !== "number" || !Number.isFinite(used) || used < 0) continue;
      const reset =
        "resetsAt" in window && typeof window.resetsAt === "number" ? window.resetsAt : undefined;
      windows.push(makeWindow(id, used * 100, isoFromEpochSeconds(reset)));
    }
  }
  const type: string | undefined = info.rateLimitType;
  if (
    type &&
    typeof info.utilization === "number" &&
    Number.isFinite(info.utilization) &&
    info.utilization >= 0
  ) {
    const usedPercent = info.utilization * 100;
    const resetsAt = isoFromEpochSeconds(info.resetsAt);
    if (type in WINDOWS) {
      // The top-level window describes this event; unifiedWindows can be an older snapshot.
      const index = windows.findIndex((window) => window.id === type);
      const unifiedReset = index === -1 ? undefined : windows[index]?.resetsAt;
      if (index !== -1) windows.splice(index, 1);
      windows.push(makeWindow(type, usedPercent, resetsAt ?? unifiedReset));
    } else if (type === OVERAGE_INCLUDED_EVENT_TYPE && names.overageIncluded) {
      windows.push(scopedWindow(names.overageIncluded, usedPercent, resetsAt));
    }
  }
  return windows.length > 0 ? { windows, available: true } : undefined;
}

/** get_usage percentages are already 0-100. */
export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly checkedAt: string;
  readonly allowStreamedLimits?: boolean;
}): { readonly limits: ServerProviderUsageLimits; readonly names: ClaudeScopedLimitNames } {
  const { response, checkedAt } = input;
  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason:
          response.rate_limits_available || input.allowStreamedLimits
            ? "probeFailed"
            : "unsupported",
        ...(!response.rate_limits_available && input.allowStreamedLimits
          ? {
              message:
                "This Claude login cannot probe limits. Limits will appear when a turn reports them.",
            }
          : {}),
      }),
      names: { overageIncluded: undefined },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const id of Object.keys(WINDOWS)) {
    const window = response.rate_limits[id as "five_hour" | "seven_day"];
    if (!window || typeof window.utilization !== "number") continue;
    windows.push(makeWindow(id, window.utilization, isoFromString(window.resets_at)));
  }
  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined;
  for (const entry of readModelScoped(response.rate_limits)) {
    if (typeof entry.utilization !== "number") continue;
    windows.push(
      scopedWindow(entry.display_name, entry.utilization, isoFromString(entry.resets_at)),
    );
    overageIncluded ??= entry.display_name;
  }
  const spendPercent = readSpendPercent(response.rate_limits);
  const extra = response.rate_limits.extra_usage;
  if (spendPercent !== undefined) {
    windows.push({
      id: "monthly_spend",
      scope: "spending-cap",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: spendPercent,
    });
  }
  const credits = readClaudeCredits(response.rate_limits);
  return {
    limits: {
      ...makeUsageLimits({ checkedAt, windows }),
      ...(extra?.is_enabled && extra.monthly_limit === 0 ? { zeroSpendCap: true } : {}),
      ...(credits ? { credits } : {}),
    },
    names: { overageIncluded },
  };
}

export const recordClaudeUsageResponse = (
  namesRef: Ref.Ref<ClaudeScopedLimitNames>,
  input: Parameters<typeof claudeUsageResponseToLimits>[0],
): Effect.Effect<ServerProviderUsageLimits> => {
  const { limits, names } = claudeUsageResponseToLimits(input);
  return Ref.set(namesRef, names).pipe(Effect.as(limits));
};
