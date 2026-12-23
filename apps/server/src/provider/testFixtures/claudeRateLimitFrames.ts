const weeklyReset = 1_792_760_400;
const planOnly = {
  resetsAt: weeklyReset,
  rateLimitType: "seven_day",
  overageStatus: "rejected",
  overageDisabledReason: "org_level_disabled",
  isUsingOverage: false,
} as const;

/** Anonymized `rate_limit_info` of setup-token logins, one for each shape the CLI has sent.
 * The parser test and Auto's account choice both read this table, so add a new shape here:
 * one that the parser reads can still leave Auto without a complete reading. */
export const CLAUDE_RATE_LIMIT_FRAMES = {
  weekly: {
    ...planOnly,
    status: "allowed",
    unifiedWindows: { seven_day: { utilization: 0.41, resetsAt: weeklyReset, status: "allowed" } },
  },
  "weekly with a top-level reading": {
    ...planOnly,
    status: "allowed_warning",
    utilization: 0.57,
    unifiedWindows: { seven_day: { utilization: 0.57, resetsAt: weeklyReset, status: "allowed" } },
    overageEnabled: false,
  },
  "weekly past a warning threshold": {
    ...planOnly,
    status: "allowed_warning",
    utilization: 0.86,
    surpassedThreshold: 0.75,
    unifiedWindows: {
      seven_day: {
        utilization: 0.86,
        resetsAt: weeklyReset,
        status: "allowed_warning",
        surpassedThreshold: 0.75,
      },
    },
  },
  "weekly with a model's included allowance": {
    ...planOnly,
    status: "allowed",
    unifiedWindows: {
      seven_day: { utilization: 0.38, resetsAt: weeklyReset, status: "allowed" },
      seven_day_overage_included: { utilization: 0, resetsAt: weeklyReset, status: "allowed" },
    },
  },
  "session and weekly": {
    status: "allowed",
    rateLimitType: "five_hour",
    unifiedWindows: {
      five_hour: { utilization: 0.2, resetsAt: 1_792_759_800 },
      seven_day: { utilization: 0.59, resetsAt: weeklyReset },
    },
  },
} as const;
