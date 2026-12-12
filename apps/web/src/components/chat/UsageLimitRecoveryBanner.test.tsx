import { ProviderDriverKind, ProviderInstanceId, RunId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  CHATGPT_APP_CAP_CODE,
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  isActiveUsageLimitRecoveryState,
  usageLimitRecoveryBannerItem,
  usageLimitRecoveryHandlesStand,
} from "./UsageLimitRecoveryBanner";

const stoppedAt = new Date(2026, 9, 20, 12, 0);

function bannerItem(resetAt: Date, timestampFormat: TimestampFormat = "24-hour") {
  return usageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    errorCode: null,
    resetAt: resetAt.toISOString(),
    stoppedAt: stoppedAt.toISOString(),
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat,
    onChange: async () => {},
  });
}

describe("isActiveUsageLimitRecoveryState", () => {
  it("is true only while the latest run is still failed with usage_limit", () => {
    expect(
      isActiveUsageLimitRecoveryState({
        runtimeStatus: "failed",
        lastErrorClass: "usage_limit",
        latestRun: { status: "failed" },
      }),
    ).toBe(true);

    for (const status of ["starting", "running", "waiting", "completed", "cancelled"] as const) {
      expect(
        isActiveUsageLimitRecoveryState({
          runtimeStatus: "failed",
          lastErrorClass: "usage_limit",
          latestRun: { status },
        }),
      ).toBe(false);
    }

    expect(
      isActiveUsageLimitRecoveryState({
        runtimeStatus: "failed",
        lastErrorClass: "provider_error",
        latestRun: { status: "failed" },
      }),
    ).toBe(false);
    expect(
      isActiveUsageLimitRecoveryState({
        runtimeStatus: "running",
        lastErrorClass: "usage_limit",
        latestRun: { status: "failed" },
      }),
    ).toBe(false);
    expect(
      isActiveUsageLimitRecoveryState({
        runtimeStatus: "failed",
        lastErrorClass: "usage_limit",
        latestRun: null,
      }),
    ).toBe(false);
  });
});

describe("usageLimitRecoveryBannerItem", () => {
  it("groups an API credit hold with other environment limits and resolves its explanation", () => {
    const item = usageLimitRecoveryBannerItem(
      {
        runId: RunId.make("credit"),
        errorCode: "api_credit_exhausted",
        resetAt: null,
        stoppedAt: stoppedAt.toISOString(),
        settled: false,
        requestPending: false,
        snoozedUntil: null,
        recovery: null,
        timestampFormat: "24-hour",
        onChange: async () => {},
        credit: {
          linkedPlanInstanceId: ProviderInstanceId.make("claude_test"),
          grantUsd: 10,
          cycleStart: "2026-10-01T00:00:00Z",
          cycleEnd: "2026-11-01T00:00:00Z",
          billingConfirmedUntil: "2026-10-31T00:00:00Z",
          balanceState: "exhausted",
          checkedAt: stoppedAt.toISOString(),
          meteringStartedAt: "2026-10-01T00:00:00Z",
          spendUsd: 1,
          estimatedRemainingUsd: 9,
          spendSource: "metered",
          unpricedUsage: false,
          stopKind: "provider_refused",
        },
        creditNow: stoppedAt.getTime(),
      },
      () => "translated",
    );
    expect(item.group).toBe("environment");
    expect(item.description).toBe("translated");
  });

  it.each([
    ["12-hour", "Resets 5:30 PM"],
    ["24-hour", "Resets 17:30"],
  ] as const)("formats a same-day reset with the %s setting", (timestampFormat, expected) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 20, 17, 30), timestampFormat).description).toBe(expected);
  });

  it("names the day when the reset is tomorrow", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 21, 17, 30)).description).toBe("Resets tomorrow at 17:30");
  });

  it("uses past-tense copy after the reset time has passed", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    {
      using _before = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 14, 57).getTime());
      expect(bannerItem(resetAt).description).toBe("Resets 15:00");
    }
    {
      using _after = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(bannerItem(resetAt).description).toBe("Reset 15:00");
    }
  });

  it("keeps Resumes copy until a later snooze wake time, then falls back to Reset", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    const snoozedUntil = new Date(2026, 9, 20, 16, 0);
    const runId = RunId.make("run-1");
    const makeScheduled = () =>
      usageLimitRecoveryBannerItem({
        runId,
        errorCode: null,
        resetAt: resetAt.toISOString(),
        stoppedAt: stoppedAt.toISOString(),
        settled: false,
        requestPending: false,
        snoozedUntil: snoozedUntil.toISOString(),
        recovery: {
          runId,
          resetAt: resetAt.toISOString(),
          autoResume: true,
        },
        timestampFormat: "24-hour",
        onChange: async () => {},
      });
    {
      using _between = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(makeScheduled().description).toBe("Resumes 16:00");
    }
    {
      using _afterSnooze = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 16, 5).getTime());
      expect(makeScheduled().description).toBe("Reset 15:00");
    }
  });

  it("includes wait reason and Continue on actions when limitStand is provided", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    const resetAt = new Date(2026, 9, 20, 17, 30);
    const runId = RunId.make("run-1");
    const item = usageLimitRecoveryBannerItem({
      runId,
      errorCode: "chatgpt_usage_limit",
      resetAt: resetAt.toISOString(),
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: { runId, resetAt: resetAt.toISOString(), autoResume: true },
      timestampFormat: "24-hour",
      onChange: async () => {},
      limitStand: {
        driver: ProviderDriverKind.make("codex"),
        until: resetAt.toISOString() as never,
        alternatives: [
          {
            instanceId: ProviderInstanceId.make("claudeAgent_school_acc"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-5-6",
          },
        ],
        reason: "pinned_provider",
      },
      onContinueOn: async () => {},
    });
    expect(item.description).toBe(
      "Resumes 17:30. Pinned to Codex, so automatic switching checks only Codex accounts. Another provider can run this chat now.",
    );
    expect(item.actions).not.toBeNull();
    expect(usageLimitRecoveryHandlesStand(CHATGPT_USAGE_LIMIT_CODE)).toBe(true);
    expect(usageLimitRecoveryHandlesStand("api_credit_exhausted")).toBe(false);
    expect(usageLimitRecoveryHandlesStand(CHATGPT_APP_CAP_CODE)).toBe(false);
    expect(usageLimitRecoveryHandlesStand(CHATGPT_WORKSPACE_USAGE_LIMIT_CODE)).toBe(false);
  });
});
