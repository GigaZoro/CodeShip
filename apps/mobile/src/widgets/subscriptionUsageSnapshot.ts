import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { msg, getFormattingLocale, t } from "../lib/i18n";
import {
  collectLimitAccounts,
  collectLimitPools,
  remainingPercent,
  type LimitAccount,
  type LimitPoolWindow,
  type LimitPresentations,
  type UsageLimitTone,
  usageLimitTone,
} from "@t3tools/shared/usageLimits";

import { providerColors } from "../features/usage/providerColors";
import type { WidgetTheme } from "./widgetTheme";

/**
 * Copy for the widget, which runs without the app's catalogs. `{name}` tokens are filled in by the
 * widget; `moreInApp` is keyed by count.
 */
export interface SubscriptionUsageText {
  refresh: string;
  noSessionLimit: string;
  noWeeklyLimit: string;
  subscriptionRemaining: string;
  percentLeft: string;
  windowPercentLeft: string;
  left: string;
  notApplicable: string;
  openApp: string;
  noLimits: string;
  asOf: string;
  tapToConnect: string;
  providerAccessibility: string;
  windowAccessibility: string;
  moreInApp: Record<string, string>;
}

export interface WidgetLimitAccount {
  name: string;
  color?: string;
  /** Absent when this account does not report the window. */
  remaining?: number;
  tone?: UsageLimitTone;
  refill?: number;
  resetsAt?: number;
  reset?: string;
  durationMs?: number;
}

export interface SubscriptionUsageSnapshot {
  theme?: WidgetTheme;
  url?: string;
  text?: SubscriptionUsageText;
  formattingLocale?: string | undefined;
  checkedAt: number;
  providers: Array<{
    name: string;
    colors?: { light: string; dark: string };
    detail: string;
    windows: Array<{
      kind?: string;
      label: string;
      remaining: number;
      /** Computed here because the widget runtime cannot import the shared threshold. */
      tone: UsageLimitTone;
      reset: string;
      accounts?: WidgetLimitAccount[];
    }>;
    expiresAt: number;
    totalWindows: number;
  }>;
}

// Snapshots expire after 15 minutes; suspended refresh requires a separate authenticated transport.
const SNAPSHOT_MAX_AGE = 15 * 60_000;
export const WIDGET_REFRESH_INTERVAL = 5 * 60_000;

export function createWidgetRefresher<Id>(refresh: (id: Id) => Promise<unknown>) {
  const attempted = new Map<Id, number>();
  const pending = new Set<Id>();
  return async (connected: readonly Id[], now: number) => {
    await Promise.allSettled(
      connected.map(async (id) => {
        if (pending.has(id) || now - (attempted.get(id) ?? -Infinity) < WIDGET_REFRESH_INTERVAL)
          return;
        attempted.set(id, now);
        pending.add(id);
        try {
          await refresh(id);
        } finally {
          pending.delete(id);
        }
      }),
    );
  };
}

// Widget snapshots must not persist account emails.
function accountName(account: LimitAccount, resolve: typeof t) {
  if (account.displayName && !account.displayName.includes("@")) return account.displayName;
  const email = account.email ?? account.displayName;
  if (!email?.includes("@")) return resolve(msg("Account"));
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

function clockLabel(at: number, from: number) {
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (new Date(at).toDateString() === new Date(from).toDateString())
    return new Date(at).toLocaleTimeString(getFormattingLocale(), time);
  return new Date(at).toLocaleString(
    getFormattingLocale(),
    at - from < 6 * 86_400_000 ? { weekday: "short", ...time } : { month: "short", day: "numeric" },
  );
}

function widgetAccounts(window: LimitPoolWindow, resolve: typeof t): WidgetLimitAccount[] {
  const bases = window.columns.map((column) => accountName(column.account, resolve));
  // Redacted initials can collide, and the widget keys segments by name.
  const taken = new Set(bases);
  const used = new Set<string>();
  return window.columns.map((column, index) => {
    const base = bases[index] ?? "";
    let name = base;
    if (used.has(name)) {
      let count = 2;
      while (taken.has(`${base}${count}`)) count += 1;
      name = `${base}${count}`;
      taken.add(name);
    }
    used.add(name);
    const color = normalizeProviderAccentColor(column.account.accentColor);
    // expo-widgets cannot convert an explicit undefined into a Kotlin value.
    const account = { name, ...(color && { color }) };
    if (column.window === null) return account;
    const checkedAt = Date.parse(column.account.limits.checkedAt);
    const resetsAt = column.window.resetsAt ? Date.parse(column.window.resetsAt) : NaN;
    // A reset at or before the observation already happened.
    const reset = resetsAt > checkedAt;
    const rem = remainingPercent(column.window);
    const tone = usageLimitTone(rem);
    return {
      ...account,
      remaining: rem,
      ...(tone !== null && { tone }),
      refill: reset ? column.refillPercent : 0,
      ...(reset && {
        resetsAt,
        reset: clockLabel(resetsAt, checkedAt),
      }),
      ...(column.window.windowDurationMins && {
        durationMs: column.window.windowDurationMins * 60_000,
      }),
    };
  });
}

// A reset at or before its account's observation already happened, so it cannot expire the snapshot.
const isUpcoming = (reset: LimitPoolWindow["resets"][number]) =>
  reset.at > Date.parse(reset.member.account.limits.checkedAt);

const resetTime = (at: number) =>
  new Date(at).toLocaleString(getFormattingLocale(), {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

function subscriptionUsageText(resolve: typeof t, maxHiddenWindows: number): SubscriptionUsageText {
  return {
    refresh: resolve(msg("Open {app} to refresh"), { app: "T3.CodeShip" }),
    noSessionLimit: resolve(msg("No session limit reported")),
    noWeeklyLimit: resolve(msg("No weekly limit reported")),
    subscriptionRemaining: resolve(msg("Subscription remaining")),
    percentLeft: resolve(msg("{remaining}% left"), { remaining: "{remaining}" }),
    windowPercentLeft: resolve(msg("{window} · {remaining}% left"), {
      window: "{window}",
      remaining: "{remaining}",
    }),
    left: resolve(msg("left")),
    notApplicable: resolve(msg("N/A")),
    openApp: resolve(msg("Open {app}"), { app: "T3.CodeShip" }),
    noLimits: resolve(msg("No subscription limits available.")),
    asOf: resolve(msg("As of {time}"), { time: "{time}" }),
    tapToConnect: resolve(msg("Tap to connect in {app}"), { app: "T3.CodeShip" }),
    providerAccessibility: resolve(msg("{provider}. {detail}."), {
      provider: "{provider}",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- the widget substitutes this placeholder after serialization
      detail: "{detail}",
    }),
    windowAccessibility: resolve(
      msg("{provider}, {window}, {remaining} percent remaining. {reset}. {detail}."),
      {
        provider: "{provider}",
        window: "{window}",
        remaining: "{remaining}",
        reset: "{reset}",
        // oxlint-disable-next-line t3code/no-untranslated-copy -- the widget substitutes this placeholder after serialization
        detail: "{detail}",
      },
    ),
    moreInApp: Object.fromEntries(
      Array.from({ length: maxHiddenWindows }, (_, index) => [
        String(index + 1),
        resolve(msg("{count} more in {app}"), { count: index + 1, app: "T3.CodeShip" }),
      ]),
    ),
  };
}

const PREFERRED_WIDGET_DRIVER_ORDER: ReadonlyArray<string> = ["codex", "claudeAgent"];

function orderWidgetDrivers(drivers: ReadonlySet<ProviderDriverKind>): Array<ProviderDriverKind> {
  const rank = (driver: ProviderDriverKind) => {
    const index = PREFERRED_WIDGET_DRIVER_ORDER.indexOf(driver);
    return index === -1 ? PREFERRED_WIDGET_DRIVER_ORDER.length : index;
  };
  return [...drivers].sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));
}

function subscriptionUsageProps(
  accounts: readonly LimitAccount[],
  now: number,
  configuredDrivers: ReadonlySet<ProviderDriverKind>,
  maxWindowsPerProvider: number,
  resolve: typeof t,
): SubscriptionUsageSnapshot {
  const pools = collectLimitPools(accounts, now);
  const drivers = orderWidgetDrivers(
    new Set([...configuredDrivers, ...accounts.map((account) => account.driver)]),
  );
  const checked = accounts.map((account) => Date.parse(account.limits.checkedAt));
  return {
    checkedAt: checked.length > 0 && checked.every(Number.isFinite) ? Math.min(...checked) : 0,
    providers: drivers.map((driver) => {
      const pool = pools.find((candidate) => candidate.driver === driver);
      const name = PROVIDER_DISPLAY_NAMES[driver] ?? driver;
      const kind = (driver === "claudeAgent" ? "claude" : driver) as UsageProviderKind;
      const lightColors = providerColors("light");
      const darkColors = providerColors("dark");
      const colors = {
        light: lightColors[kind] ?? lightColors.codex,
        dark: darkColors[kind] ?? darkColors.codex,
      };
      if (!pool)
        return {
          name,
          colors,
          detail: resolve(msg("No limits available")),
          windows: [],
          expiresAt: 0,
          totalWindows: 0,
        };
      const checkedAt = Math.min(...pool.accounts.map((a) => Date.parse(a.limits.checkedAt)));
      const expiresAt = Math.min(
        checkedAt + SNAPSHOT_MAX_AGE,
        ...pool.windows.flatMap((window) =>
          window.resets.filter(isUpcoming).map((reset) => reset.at),
        ),
      );
      const fresh = Number.isFinite(expiresAt) && expiresAt > now;
      const sortedWindows = [...pool.windows].sort(
        (a, b) => a.remainingPercent - b.remainingPercent,
      );
      const selectedWindows = [
        ...new Set([
          sortedWindows.find((window) => window.kind === "session"),
          sortedWindows.find((window) => window.kind === "weekly"),
          ...sortedWindows,
        ]),
      ]
        .filter((window) => window !== undefined)
        .slice(0, maxWindowsPerProvider)
        .sort((a, b) => a.remainingPercent - b.remainingPercent);
      return {
        name,
        colors,
        detail: !fresh
          ? resolve(msg("Open {app} to refresh"), { app: "T3.CodeShip" })
          : pool.accounts.length > 1
            ? resolve(msg("{count} accounts · pooled"), { count: pool.accounts.length })
            : resolve(msg("Subscription remaining")),
        expiresAt: fresh ? expiresAt : 0,
        totalWindows: fresh ? pool.windows.length : 0,
        windows: fresh
          ? selectedWindows.map((window) => ({
              kind: window.kind,
              label: window.label,
              remaining: Math.round(window.remainingPercent),
              tone: usageLimitTone(Math.round(window.remainingPercent)),
              reset: window.resets[0]
                ? isUpcoming(window.resets[0])
                  ? resolve(msg("Next reset {time}"), { time: resetTime(window.resets[0].at) })
                  : resolve(msg("Reset {time}"), { time: resetTime(window.resets[0].at) })
                : resolve(msg("Reset time unavailable")),
              accounts: widgetAccounts(window, resolve),
            }))
          : [],
      };
    }),
  };
}

export function buildSubscriptionUsageSnapshot(
  presentations: LimitPresentations,
  url: string,
  maxWindowsPerProvider = 6,
  resolve: typeof t = t,
): SubscriptionUsageSnapshot {
  const configuredDrivers = new Set(
    [...presentations.values()].flatMap((presentation) =>
      (presentation.serverConfig?.providers ?? [])
        // Servers report default-enabled drivers even when their CLI is missing.
        .filter(
          (provider) =>
            provider.enabled &&
            provider.installed &&
            provider.usageLimits !== undefined &&
            provider.usageLimits.unavailable?.reason !== "unsupported",
        )
        .map((provider) => provider.driver),
    ),
  );
  const props = subscriptionUsageProps(
    collectLimitAccounts(presentations),
    0,
    configuredDrivers,
    maxWindowsPerProvider,
    resolve,
  );
  return {
    ...props,
    formattingLocale: getFormattingLocale(),
    url,
    // The Android widget counts hidden rows across providers, a note row included.
    text: subscriptionUsageText(
      resolve,
      props.providers.reduce((sum, provider) => sum + Math.max(1, provider.totalWindows), 0),
    ),
  };
}

export function subscriptionUsageTimeline(snapshot: SubscriptionUsageSnapshot, now: number) {
  const deadlines = [...new Set(snapshot.providers.map((p) => p.expiresAt))]
    .filter((deadline) => deadline > now)
    .sort((a, b) => a - b);
  return [now, ...deadlines].map((date) => ({
    date: new Date(date),
    props: {
      ...snapshot,
      providers: snapshot.providers.map((provider) =>
        provider.windows.length > 0 && provider.expiresAt <= date
          ? {
              ...provider,
              detail: snapshot.text?.refresh ?? t("Open {app} to refresh", { app: "T3.CodeShip" }),
              windows: [],
              totalWindows: 0,
            }
          : provider,
      ),
    },
  }));
}
