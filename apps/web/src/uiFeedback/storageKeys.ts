export const BLOCKED_MINUTES_STORAGE_KEY = "t3code:ui-feedback:blocked-minutes:v1";
export const USAGE_COUNTERS_STORAGE_KEY = "t3code:ui-feedback:counters:v2";
export const LEGACY_USAGE_COUNTERS_STORAGE_KEY = "t3code:ui-feedback:counters:v1";
export const REMINDER_STORAGE_KEY = "t3code:ui-feedback:reminder:v1";

export const UI_FEEDBACK_STORAGE_KEYS = [
  BLOCKED_MINUTES_STORAGE_KEY,
  USAGE_COUNTERS_STORAGE_KEY,
  LEGACY_USAGE_COUNTERS_STORAGE_KEY,
  REMINDER_STORAGE_KEY,
] as const;
