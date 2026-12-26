import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";

const HOUR = 60 * 60_000;

export const ACCOUNT_ORDER_NOW = Date.parse("2026-11-03T12:00:00.000Z");
export const ACCOUNT_ORDER_MODEL = "claude-opus-5-5";
export const ACCOUNT_ORDER_DRIVER = ProviderDriverKind.make("claudeAgent");

const inHours = (hours: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(ACCOUNT_ORDER_NOW + hours * HOUR));

/** One Claude plan account that every automatic path may use. */
export const orderedAccount = (
  id: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ACCOUNT_ORDER_DRIVER,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", funding: "included" },
  checkedAt: inHours(0),
  models: [
    { slug: ACCOUNT_ORDER_MODEL, name: "Claude Opus 5.5", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const usageWindow = (
  kind: "session" | "weekly",
  percentLeft: number,
  resetsInHours: number,
): ServerProviderUsageWindow => ({
  id: kind === "weekly" ? "seven_day" : "five_hour",
  kind,
  label: kind,
  usedPercent: 100 - percentLeft,
  windowDurationMins: kind === "weekly" ? 7 * 24 * 60 : 5 * 60,
  resetsAt: inHours(resetsInHours),
});

/** An account whose weekly allowance has `percentLeft` and resets in `resetsInHours`. */
export const weeklyAccount = (
  id: string,
  percentLeft: number,
  resetsInHours: number,
  options: {
    readonly sessionResetsInHours?: number;
    readonly overrides?: Partial<ServerProvider>;
  } = {},
): ServerProvider =>
  orderedAccount(id, {
    usageLimits: {
      checkedAt: inHours(0),
      windows: [
        ...(options.sessionResetsInHours === undefined
          ? []
          : [usageWindow("session", 80, options.sessionResetsInHours)]),
        usageWindow("weekly", percentLeft, resetsInHours),
      ],
    },
    ...options.overrides,
  });

/** An API credit grant that a turn could spend until `endsInHours`. */
const apiCredit = (endsInHours: number): NonNullable<ServerProvider["payPerUse"]> => ({
  linkedPlanInstanceId: ProviderInstanceId.make("credited"),
  grantUsd: 50,
  meteringStartedAt: inHours(-24 * 30),
  unpricedUsage: false,
  cycleStart: inHours(-24 * 20),
  cycleEnd: inHours(endsInHours),
  billingConfirmedUntil: inHours(endsInHours),
  estimatedRemainingUsd: 48,
  balanceState: "available",
  checkedAt: inHours(0),
  spendUsd: 2,
  spendSource: "metered",
});

/** A pay-per-use account, which no automatic path moves work to. */
export const payPerUseAccount = (id: string, balanceState: "available" | "exhausted") =>
  orderedAccount(id, {
    billingKind: "payPerUse",
    auth: { status: "authenticated", type: "apiKey" },
    payPerUse: { ...apiCredit(72), balanceState },
  });

/** An account whose next turn spends API credit, since its grant ends before its week. */
export const creditedAccount = (id: string) =>
  weeklyAccount(id, 90, 30, { overrides: { payPerUse: apiCredit(12) } });

/** Settings that switch between `accounts` in the order given. */
export const accountOrderSettings = (
  accounts: ReadonlyArray<ServerProvider>,
  interactiveOnly: ReadonlyArray<string> = [],
): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: Object.fromEntries(
    accounts.map(({ instanceId, driver, enabled }) => [
      instanceId,
      { driver, enabled, allowBackground: !interactiveOnly.includes(instanceId) },
    ]),
  ),
  providerInstanceFailoverOrder: accounts.map(({ instanceId }) => instanceId),
  failoverLimitedThreads: true,
});

export interface AccountOrderCase {
  readonly name: string;
  /** Accounts of one provider in saved order. */
  readonly accounts: ReadonlyArray<ServerProvider>;
  /** Accounts kept for chats a person sends, which no automatic path uses. */
  readonly interactiveOnly?: ReadonlyArray<string>;
  /** The order in which work reaches them. */
  readonly expected: ReadonlyArray<string>;
}

/** What every path that picks between accounts of one provider, and the switch notice, must do. */
export const ACCOUNT_ORDER_CASES: ReadonlyArray<AccountOrderCase> = [
  {
    name: "a week that ends in 30 hours before a roomier one that ends in 6 days",
    accounts: [weeklyAccount("later", 61, 144), weeklyAccount("sooner", 60, 30)],
    expected: ["sooner", "later"],
  },
  {
    name: "a nearly spent week that ends in 100 hours before a full one that ends in 144",
    accounts: [weeklyAccount("later", 95, 144), weeklyAccount("sooner", 20, 100)],
    expected: ["sooner", "later"],
  },
  {
    name: "the week that ends first, whichever session ends first, beside a usable API account",
    accounts: [
      payPerUseAccount("api", "available"),
      weeklyAccount("later", 61, 144, { sessionResetsInHours: 1 }),
      weeklyAccount("sooner", 60, 30, { sessionResetsInHours: 4 }),
    ],
    expected: ["sooner", "later"],
  },
  {
    name: "an idle account whose streamed reading is four days old by the end of its week",
    accounts: [
      weeklyAccount("later", 95, 144),
      orderedAccount("idle", {
        usageLimits: {
          checkedAt: inHours(-96),
          streamOnly: true,
          windows: [{ ...usageWindow("weekly", 90, 48), observedAt: inHours(-96) }],
        },
      }),
    ],
    expected: ["idle", "later"],
  },
  {
    name: "a week near its limit last until its final day",
    accounts: [
      weeklyAccount("draining", 7, 30),
      weeklyAccount("later", 50, 144),
      weeklyAccount("finalDay", 7, 20),
    ],
    expected: ["finalDay", "later", "draining"],
  },
  {
    name: "an account without a reading after those with one and before one near its limit",
    accounts: [
      weeklyAccount("draining", 7, 30),
      orderedAccount("unread"),
      weeklyAccount("later", 50, 144),
    ],
    expected: ["later", "unread", "draining"],
  },
  {
    name: "an account whose next turn would spend API credit after plan usage",
    accounts: [creditedAccount("credited"), weeklyAccount("draining", 7, 144)],
    expected: ["draining", "credited"],
  },
  {
    name: "the roomier account when the weeks end together",
    accounts: [weeklyAccount("fuller", 40, 144), weeklyAccount("roomier", 70, 144)],
    expected: ["roomier", "fuller"],
  },
  {
    name: "the saved order when the weeks end together with equal room",
    accounts: [weeklyAccount("first", 50, 144), weeklyAccount("second", 50, 144)],
    expected: ["first", "second"],
  },
  {
    name: "no account whose login ended since it was last checked",
    accounts: [
      weeklyAccount("lapsed", 60, 30, {
        overrides: {
          auth: { status: "authenticated", funding: "included", loginExpiresAt: inHours(-0.1) },
        },
      }),
      weeklyAccount("later", 61, 144),
    ],
    expected: ["later"],
  },
  {
    name: "no account kept for chats a person sends",
    accounts: [weeklyAccount("reserved", 60, 30), weeklyAccount("later", 61, 144)],
    interactiveOnly: ["reserved"],
    expected: ["later"],
  },
  {
    name: "an account its provider reopened before the reset its full week gave",
    accounts: [
      weeklyAccount("draining", 7, 144),
      orderedAccount("reopened", {
        usageLimits: {
          checkedAt: inHours(0),
          usageAllowed: true,
          windows: [{ ...usageWindow("weekly", 0, 30), observedAt: inHours(-1) }],
        },
      }),
    ],
    expected: ["reopened", "draining"],
  },
];
