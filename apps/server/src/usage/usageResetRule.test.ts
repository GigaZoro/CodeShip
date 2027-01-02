import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderResetCredit,
  ServerProviderUsageLimits,
  ServerProviderUsageScope,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  decideUsageReset,
  isRateLimit,
  providerResetDecisions,
  type UsageResetDecision,
} from "./usageResetRule.ts";

const HOUR = 3_600_000;
const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-15T12:00:00.000Z"));
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const at = (hours: number) => iso(NOW + hours * HOUR);
const OPTIONS = { nowMs: NOW, maxWaitHours: 48, accountLimitId: "claude" };

const weekly = (
  resetsInHours: number | undefined,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow => ({
  id: "weekly",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 100,
  ...(resetsInHours === undefined ? {} : { resetsAt: at(resetsInHours) }),
  windowDurationMins: 10_080,
  ...extra,
});
const session = (resetsInHours: number, usedPercent = 100): ServerProviderUsageWindow => ({
  id: "session",
  kind: "session",
  label: "Session",
  usedPercent,
  resetsAt: at(resetsInHours),
  windowDurationMins: 300,
});
const fable = (
  resetsInHours: number,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow => ({
  id: "fable",
  kind: "weekly",
  label: "Fable",
  usedPercent: 100,
  resetsAt: at(resetsInHours),
  windowDurationMins: 10_080,
  model: "Fable",
  ...extra,
});
const grant = (
  kind: NonNullable<ServerProviderResetCredit["kind"]>,
  expiresInHours: number | undefined,
  extra: Partial<ServerProviderResetCredit> = {},
): ServerProviderResetCredit => ({
  program: "granted",
  kind,
  usableNow: true,
  ...(expiresInHours === undefined ? {} : { expiresAt: at(expiresInHours) }),
  ...extra,
});
const limits = (
  windows: ServerProviderUsageWindow[],
  credits: ServerProviderResetCredit[],
  extra: Partial<ServerProviderUsageLimits> = {},
): ServerProviderUsageLimits => ({
  checkedAt: iso(NOW),
  windows,
  resetCredits: { availableCount: credits.length, credits },
  ...extra,
});

const claim = (
  kind: string,
  limitId: string,
  boundaryHours: number,
  reason: string,
  model: string | null = null,
): UsageResetDecision =>
  ({
    model,
    action: "claim",
    kind,
    limitId,
    boundaryMs: NOW + boundaryHours * HOUR,
    reason,
  }) as UsageResetDecision;
const wait = (
  reason: string,
  boundaryHours: number | null,
  model: string | null = null,
  scope?: ServerProviderUsageScope,
): UsageResetDecision =>
  ({
    model,
    ...(scope === undefined ? {} : { scope }),
    action: "wait",
    reason,
    boundaryMs: boundaryHours === null ? null : NOW + boundaryHours * HOUR,
  }) as UsageResetDecision;
const run = (reason: string, scope?: ServerProviderUsageScope): UsageResetDecision =>
  ({
    model: null,
    ...(scope === undefined ? {} : { scope }),
    action: "run",
    reason,
  }) as UsageResetDecision;

const provider = (driver: string, usageLimits?: ServerProviderUsageLimits): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: iso(NOW),
  models: [],
  slashCommands: [],
  skills: [],
  ...(usageLimits === undefined ? {} : { usageLimits }),
});

const liveAntigravityPooledLimits = (
  extra: Partial<ServerProviderUsageLimits> = {},
): ServerProviderUsageLimits => ({
  checkedAt: iso(NOW),
  source: "antigravity-acp",
  usageAllowed: true,
  windows: [
    {
      id: "3p-5h",
      kind: "session",
      scope: "third-party",
      label: "Claude and GPT models · 5-hour",
      usedPercent: 0,
      windowDurationMins: 300,
    },
    {
      id: "gemini-5h",
      kind: "session",
      scope: "gemini-default",
      label: "Gemini Models · 5-hour",
      usedPercent: 5.6,
      resetsAt: at(3),
      windowDurationMins: 300,
    },
    {
      id: "3p-weekly",
      kind: "weekly",
      scope: "third-party",
      label: "Claude and GPT models · Weekly",
      usedPercent: 100,
      resetsAt: at(6),
      windowDurationMins: 10_080,
    },
    {
      id: "gemini-weekly",
      kind: "weekly",
      scope: "gemini-default",
      label: "Gemini Models · Weekly",
      usedPercent: 2.1,
      resetsAt: at(24),
      windowDurationMins: 10_080,
    },
  ],
  ...extra,
});

interface Row {
  readonly name: string;
  readonly limits: ServerProviderUsageLimits;
  /** The account's own decision first, then one per model-scoped meter at 100%. */
  readonly expected: ReadonlyArray<UsageResetDecision>;
  readonly options?: Partial<typeof OPTIONS>;
}

const rows: ReadonlyArray<Row> = [
  {
    name: "waits when the plan reset is 47 hours away with a 48 hour limit",
    limits: limits([weekly(47)], [grant("weekly", 400)]),
    expected: [wait("plan-resets-soon", 47)],
  },
  {
    name: "waits at exactly the limit",
    limits: limits([weekly(48)], [grant("weekly", 400)]),
    expected: [wait("plan-resets-soon", 48)],
  },
  {
    name: "claims when the plan reset is 49 hours away",
    limits: limits([weekly(49)], [grant("weekly", 400)]),
    expected: [claim("weekly", "claude", 49, "reset-too-far")],
  },
  {
    name: "waits for a near plan reset even when the banked reset expires first",
    limits: limits([weekly(47)], [grant("weekly", 1), grant("full", 46)]),
    expected: [wait("plan-resets-soon", 47)],
  },
  {
    name: "waits for Codex's near plan reset even when its credit expires first",
    limits: limits(
      [weekly(47)],
      [{ program: "codexRateLimits", kind: "full", status: "available", expiresAt: at(1) }],
      { usageAllowed: false },
    ),
    expected: [wait("plan-resets-soon", 47)],
    options: { accountLimitId: "codex" },
  },
  {
    name: "never claims while usage is allowed, whatever a window shows",
    limits: limits([weekly(100)], [grant("full", 1)], { usageAllowed: true }),
    expected: [run("usage-allowed")],
  },
  {
    name: "runs when no window is full",
    limits: limits([weekly(100, { usedPercent: 60 })], [grant("full", 1)]),
    expected: [run("plan-available")],
  },
  {
    name: "treats the fullest windows as blocking when the provider refuses usage",
    limits: limits([weekly(100, { usedPercent: 97 })], [grant("full", 400)], {
      usageAllowed: false,
    }),
    expected: [claim("full", "claude", 100, "reset-too-far")],
  },
  {
    name: "takes the reset that expires first",
    limits: limits(
      [weekly(100)],
      [grant("full", 300), grant("weekly", 200), grant("full", undefined)],
    ),
    expected: [claim("weekly", "claude", 100, "reset-too-far")],
  },
  {
    name: "sorts a reset without an expiry last",
    limits: limits([weekly(100)], [grant("weekly", undefined), grant("full", 500)]),
    expected: [claim("full", "claude", 100, "reset-too-far")],
  },
  {
    name: "leaves a 5-hour reset out when the plan reset is far",
    limits: limits([weekly(100)], [grant("five_hour", 10), grant("full", 500)]),
    expected: [claim("full", "claude", 100, "reset-too-far")],
  },
  {
    name: "a 5-hour reset alone never clears the weekly limit",
    limits: limits([weekly(100)], [grant("five_hour", 10)]),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "waits out a session limit even when its 5-hour reset expires first",
    limits: limits([session(4)], [grant("five_hour", 3)]),
    expected: [wait("plan-resets-soon", 4)],
  },
  {
    name: "needs every blocking meter cleared: a weekly reset does not clear a full session",
    limits: limits([weekly(100), session(4)], [grant("weekly", 400)]),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "a full reset clears every blocking meter, boundary the latest",
    limits: limits([weekly(100), session(4)], [grant("full", 400)]),
    expected: [claim("full", "claude", 100, "reset-too-far")],
  },
  {
    name: "waits when a blocking window has no reset time",
    limits: limits([weekly(undefined)], [grant("full", 1)]),
    expected: [wait("unknown-plan-reset", null)],
  },
  {
    name: "waits when the plan reset has already passed",
    limits: limits([weekly(-1)], [grant("full", 1)]),
    expected: [wait("stale-reading", null)],
  },
  {
    name: "waits when the provider's limits are unreadable",
    limits: limits([weekly(100)], [grant("full", 1)], {
      unavailable: { reason: "probeFailed" },
    }),
    expected: [wait("unmeasured", null)],
  },
  {
    name: "waits on a spent Fable meter too when the provider's limits are unreadable",
    limits: limits([weekly(100), fable(2)], [grant("fable", 1)], {
      unavailable: { reason: "probeFailed" },
    }),
    expected: [wait("unmeasured", null), wait("unmeasured", null, "Fable")],
  },
  {
    name: "never claims a paused grant",
    limits: limits([weekly(100)], [grant("full", 1, { paused: true })]),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "never claims a grant that is not usable now",
    limits: limits([weekly(100)], [grant("full", 1, { usableNow: false })]),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "claims a held grant read before the account reached the limit its kind clears",
    limits: limits(
      [weekly(100)],
      [grant("weekly", undefined, { usableNow: false, requiresLimit: true })],
    ),
    expected: [claim("weekly", "claude", 100, "reset-too-far")],
  },
  {
    name: "claims a grant Claude offers now before a held one that expires no sooner",
    limits: limits(
      [weekly(100)],
      [
        grant("weekly", undefined, { usableNow: false, requiresLimit: true }),
        grant("full", undefined),
      ],
    ),
    expected: [claim("full", "claude", 100, "reset-too-far")],
  },
  {
    name: "keeps a held grant whose kind does not clear the limit reached",
    limits: limits(
      [weekly(100)],
      [grant("five_hour", undefined, { usableNow: false, requiresLimit: true })],
    ),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "never claims a held grant whose kind Claude did not name",
    limits: limits(
      [weekly(100)],
      [
        {
          program: "granted",
          kindUnknownReason: "totalOnly",
          resetsLeft: 2,
          expiresAt: at(400),
          usableNow: false,
          requiresLimit: true,
        },
      ],
    ),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "never claims an expired reset",
    limits: limits([weekly(100)], [grant("full", -1)]),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "claims a grant that requires a limit, since the account is at one",
    limits: limits([weekly(100)], [grant("full", 400, { requiresLimit: true })]),
    expected: [claim("full", "claude", 100, "reset-too-far")],
  },
  {
    name: "never claims a grant that requires a limit while no limit is out",
    limits: limits([weekly(100, { usedPercent: 40 })], [grant("full", 1, { requiresLimit: true })]),
    expected: [run("plan-available")],
  },
  {
    name: "reads a Codex credit by its status",
    limits: limits(
      [weekly(100)],
      [{ program: "codexRateLimits", kind: "full", status: "available", expiresAt: at(500) }],
    ),
    expected: [claim("full", "claude", 100, "reset-too-far")],
  },
  {
    name: "ignores a Codex credit that is not available",
    limits: limits(
      [weekly(100)],
      [{ program: "codexRateLimits", kind: "full", status: "redeemed", expiresAt: at(500) }],
    ),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "does not count Codex's monthly credit window as a limit",
    limits: limits(
      [
        {
          id: "individual",
          kind: "monthly",
          label: "Monthly credit limit",
          usedPercent: 100,
          resetsAt: at(100),
        },
      ],
      [grant("full", 500)],
    ),
    expected: [run("plan-available")],
  },
  {
    name: "does not count Claude's monthly spend as a limit",
    limits: limits(
      [
        session(2, 40),
        { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 100 },
      ],
      [grant("full", 500)],
    ),
    expected: [run("plan-available")],
  },
  {
    name: "counts a monthly rate limit that states its length",
    limits: limits(
      [weekly(200, { id: "primary", kind: "monthly", windowDurationMins: 43_200 })],
      [grant("full", 500)],
    ),
    expected: [claim("full", "codex", 200, "reset-too-far")],
    options: { accountLimitId: "codex" },
  },
  {
    name: "a Fable reset clears only Fable's own meter",
    limits: limits(
      [weekly(100, { usedPercent: 50 }), fable(100)],
      [grant("fable", 400), grant("weekly", 300)],
    ),
    expected: [
      run("plan-available"),
      claim("fable", "weekly_scoped:fable", 100, "reset-too-far", "Fable"),
    ],
  },
  {
    name: "a weekly reset does not clear Fable's meter",
    limits: limits([weekly(100, { usedPercent: 50 }), fable(100)], [grant("weekly", 300)]),
    expected: [run("plan-available"), wait("no-reset", 100, "Fable")],
  },
  {
    name: "a full reset clears Fable's meter",
    limits: limits([weekly(100, { usedPercent: 50 }), fable(100)], [grant("full", 300)]),
    expected: [
      run("plan-available"),
      claim("full", "weekly_scoped:fable", 100, "reset-too-far", "Fable"),
    ],
  },
  {
    name: "waits on Fable's meter by the same wait rule",
    limits: limits([weekly(100, { usedPercent: 50 }), fable(47)], [grant("fable", 400)]),
    expected: [run("plan-available"), wait("plan-resets-soon", 47, "Fable")],
  },
  {
    name: "a Fable reset never clears an unscoped meter",
    limits: limits([weekly(100)], [grant("fable", 400)]),
    expected: [wait("no-reset", 100)],
  },
  {
    name: "keeps a Fable reset while the account's own week holds Fable too",
    limits: limits([weekly(100), fable(100)], [grant("fable", 1)]),
    expected: [wait("no-reset", 100), wait("no-reset", 100, "Fable")],
  },
  {
    name: "the account's own limit comes before a scoped one",
    limits: limits([weekly(100), fable(100)], [grant("fable", 100), grant("full", 400)]),
    expected: [
      claim("full", "claude", 100, "reset-too-far"),
      claim("full", "weekly_scoped:fable", 100, "reset-too-far", "Fable"),
    ],
  },
  {
    name: "claims a 5-hour reset for a session limit past a shorter wait",
    limits: limits([session(4)], [grant("five_hour", 1), grant("full", 400)]),
    expected: [claim("five_hour", "claude", 4, "reset-too-far")],
    options: { maxWaitHours: 3 },
  },
  {
    name: "waits on a Fable meter whose own reset is unknown",
    limits: limits(
      [
        session(1),
        weekly(100, { usedPercent: 50 }),
        weekly(undefined, { id: "fable", label: "Fable", model: "Fable" }),
      ],
      [grant("full", 0.5)],
    ),
    expected: [wait("plan-resets-soon", 1), wait("unknown-plan-reset", null, "Fable")],
  },
  {
    name: "waits on Fable's near plan reset even when a full reset expires first",
    limits: limits([weekly(100, { usedPercent: 50 }), fable(30)], [grant("full", 20)]),
    expected: [run("plan-available"), wait("plan-resets-soon", 30, "Fable")],
  },
];

describe("decideUsageReset", () => {
  it.each(rows)("$name", ({ limits: reading, expected, options }) => {
    assert.deepEqual(decideUsageReset(reading, { ...OPTIONS, ...options }), expected);
  });

  it("applies the limit given, not 48 hours", () => {
    const reading = limits([weekly(30)], [grant("full", 400)]);
    assert.equal(decideUsageReset(reading, { ...OPTIONS, maxWaitHours: 24 })[0]?.action, "claim");
    assert.equal(decideUsageReset(reading, { ...OPTIONS, maxWaitHours: 30 })[0]?.action, "wait");
  });

  it("emits per-pool run/wait decisions without fabricating banked claims", () => {
    const reading = liveAntigravityPooledLimits({
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          scope: "gemini-default",
          label: "Gemini · 5-hour",
          usedPercent: 5.6,
          resetsAt: at(3),
          windowDurationMins: 300,
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          scope: "gemini-default",
          label: "Gemini · Weekly",
          usedPercent: 2.1,
          resetsAt: at(24),
          windowDurationMins: 10_080,
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          scope: "third-party",
          label: "Claude & GPT · Weekly",
          usedPercent: 100,
          resetsAt: at(72),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: { availableCount: 1, credits: [grant("full", 400)] },
    });
    assert.deepEqual(decideUsageReset(reading, OPTIONS), [
      run("plan-available", "gemini-default"),
      wait("no-reset", 72, null, "third-party"),
    ]);
  });

  it("emits wait only when all quota pools are exhausted or usage is refused", () => {
    const exhausted: ServerProviderUsageLimits = {
      checkedAt: iso(NOW),
      source: "antigravity-acp",
      windows: [
        {
          id: "gemini-weekly",
          kind: "weekly",
          scope: "gemini-default",
          label: "Gemini · Weekly",
          usedPercent: 100,
          resetsAt: at(72),
          windowDurationMins: 10_080,
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          scope: "third-party",
          label: "Claude & GPT · Weekly",
          usedPercent: 100,
          resetsAt: at(12),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: { availableCount: 1, credits: [grant("full", 400)] },
    };
    assert.deepEqual(decideUsageReset(exhausted, OPTIONS), [
      wait("no-reset", 72, null, "gemini-default"),
      wait("plan-resets-soon", 12, null, "third-party"),
    ]);

    const refused = liveAntigravityPooledLimits({ usageAllowed: false });
    assert.deepEqual(decideUsageReset(refused, OPTIONS), [
      wait("plan-resets-soon", 6, null, "third-party"),
      wait("plan-resets-soon", 3, null, "gemini-default"),
    ]);

    const unmeasured = liveAntigravityPooledLimits({ unavailable: { reason: "probeFailed" } });
    assert.deepEqual(decideUsageReset(unmeasured, OPTIONS), [
      wait("unmeasured", null, null, "third-party"),
      wait("unmeasured", null, null, "gemini-default"),
    ]);
  });
});

describe("providerResetDecisions", () => {
  it("emits deterministic pool decisions for Antigravity and any synthetic pooled driver identically", () => {
    const reading = liveAntigravityPooledLimits();
    const expected = [
      wait("plan-resets-soon", 6, null, "third-party"),
      run("plan-available", "gemini-default"),
    ];
    const antigravity = providerResetDecisions(provider("antigravity", reading), {
      nowMs: NOW,
      maxWaitHours: 48,
    });
    const synthetic = providerResetDecisions(provider("synthetic-pooled-driver", reading), {
      nowMs: NOW,
      maxWaitHours: 48,
    });
    assert.deepEqual(antigravity, expected);
    assert.deepEqual(synthetic, antigravity);
    assert.equal(
      antigravity.some((decision) => decision.action === "claim"),
      false,
    );
  });

  it("handles custom object pool scopes on a synthetic driver with wait-only exhaustion", () => {
    const fastPool = { models: ["acme/fast-a", "acme/fast-b"] } as const;
    const proPool = { models: ["acme/pro-a"] } as const;
    const reading: ServerProviderUsageLimits = {
      checkedAt: iso(NOW),
      windows: [
        {
          id: "fast-weekly",
          kind: "weekly",
          scope: fastPool,
          label: "Fast · Weekly",
          usedPercent: 100,
          resetsAt: at(10),
          windowDurationMins: 10_080,
        },
        {
          id: "pro-weekly",
          kind: "weekly",
          scope: proPool,
          label: "Pro · Weekly",
          usedPercent: 100,
          resetsAt: at(60),
          windowDurationMins: 10_080,
        },
      ],
    };
    assert.deepEqual(
      providerResetDecisions(provider("acme-pool-provider", reading), {
        nowMs: NOW,
        maxWaitHours: 48,
      }),
      [wait("plan-resets-soon", 10, null, fastPool), wait("no-reset", 60, null, proPool)],
    );
  });

  it("preserves Claude and Codex account limit ids and derives synthetic account limit ids without a driver allowlist", () => {
    const exhausted = limits([weekly(72)], [grant("full", 400)]);
    assert.deepEqual(
      providerResetDecisions(provider("claudeAgent", exhausted), { nowMs: NOW, maxWaitHours: 48 }),
      [claim("full", "claude", 72, "reset-too-far")],
    );
    assert.deepEqual(
      providerResetDecisions(provider("codex", exhausted), { nowMs: NOW, maxWaitHours: 48 }),
      [claim("full", "codex", 72, "reset-too-far")],
    );
    assert.deepEqual(
      providerResetDecisions(provider("synthetic-account-driver", exhausted), {
        nowMs: NOW,
        maxWaitHours: 48,
      }),
      [claim("full", "synthetic-account-driver", 72, "reset-too-far")],
    );
  });

  it("counts durationless monthly pools and unfamiliar-period pools in agreement with routing blockers", () => {
    const cursor = provider("cursor", {
      checkedAt: iso(NOW),
      windows: [
        {
          id: "totalPercentUsed",
          kind: "monthly",
          label: "Overall",
          usedPercent: 100,
          resetsAt: at(24),
        },
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Auto",
          usedPercent: 40,
          resetsAt: at(24),
        },
        {
          id: "apiPercentUsed",
          kind: "monthly",
          label: "API",
          usedPercent: 100,
          resetsAt: at(24),
        },
      ],
    });
    assert.equal(exhaustedUsageWindow(cursor, NOW, "claude-opus-5-5")?.id, "apiPercentUsed");
    assert.equal(exhaustedUsageWindow(cursor, NOW, "auto"), undefined);
    assert.deepEqual(providerResetDecisions(cursor, { nowMs: NOW, maxWaitHours: 48 }), [
      run("plan-available", "cursor-auto"),
      wait("plan-resets-soon", 24, null, "cursor-api"),
    ]);

    const opencode = provider("opencode", {
      checkedAt: iso(NOW),
      windows: [
        {
          id: "go_rolling",
          kind: "session",
          label: "Go · Session",
          usedPercent: 10,
          windowDurationMins: 300,
          resetsAt: at(2),
        },
        {
          id: "go_weekly",
          kind: "weekly",
          label: "Go · Weekly",
          usedPercent: 20,
          windowDurationMins: 10_080,
          resetsAt: at(72),
        },
        {
          id: "go_monthly",
          kind: "monthly",
          label: "Go · Monthly",
          usedPercent: 100,
          resetsAt: at(120),
        },
      ],
    });
    assert.equal(exhaustedUsageWindow(opencode, NOW, "opencode-go/model")?.id, "go_monthly");
    assert.deepEqual(providerResetDecisions(opencode, { nowMs: NOW, maxWaitHours: 48 }), [
      wait("no-reset", 120, null, "opencode-go"),
    ]);

    const antigravityOtherPeriod = provider("antigravity", {
      checkedAt: iso(NOW),
      source: "antigravity-acp",
      windows: [
        {
          id: "gemini-custom",
          kind: "other",
          scope: "gemini-default",
          label: "Gemini Models · Custom",
          usedPercent: 100,
          resetsAt: at(10),
        },
      ],
    });
    assert.equal(
      exhaustedUsageWindow(antigravityOtherPeriod, NOW, "gemini-4-neon")?.id,
      "gemini-custom",
    );
    assert.deepEqual(
      providerResetDecisions(antigravityOtherPeriod, { nowMs: NOW, maxWaitHours: 48 }),
      [wait("plan-resets-soon", 10, null, "gemini-default")],
    );

    const syntheticPool = { models: ["acme/alpha"] } as const;
    assert.equal(
      isRateLimit(
        { id: "pool-other", kind: "other", label: "Pool", usedPercent: 100, scope: syntheticPool },
        syntheticPool,
      ),
      true,
    );
    assert.equal(
      isRateLimit(
        { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 100 },
        "spending-cap",
      ),
      false,
    );
    assert.equal(
      isRateLimit(
        {
          id: "unknown-group",
          kind: "weekly",
          label: "Unknown",
          usedPercent: 100,
          windowDurationMins: 10_080,
          scope: "unknown",
        },
        "unknown",
      ),
      false,
    );
  });

  it("returns unmeasured wait rather than plan-available when only unknown quota windows exist", () => {
    const unknownOnly: ServerProviderUsageLimits = {
      checkedAt: iso(NOW),
      source: "antigravity-acp",
      windows: [
        {
          id: "mystery-weekly",
          kind: "weekly",
          scope: "unknown",
          label: "Mystery · Weekly",
          usedPercent: 100,
          resetsAt: at(10),
          windowDurationMins: 10_080,
        },
      ],
    };
    assert.deepEqual(
      providerResetDecisions(provider("antigravity", unknownOnly), {
        nowMs: NOW,
        maxWaitHours: 48,
      }),
      [wait("unmeasured", null)],
    );
    assert.deepEqual(
      providerResetDecisions(provider("antigravity", { ...unknownOnly, usageAllowed: true }), {
        nowMs: NOW,
        maxWaitHours: 48,
      }),
      [run("usage-allowed")],
    );
    assert.deepEqual(
      providerResetDecisions(provider("antigravity", { ...unknownOnly, usageAllowed: false }), {
        nowMs: NOW,
        maxWaitHours: 48,
      }),
      [wait("unknown-plan-reset", null)],
    );
  });
});
