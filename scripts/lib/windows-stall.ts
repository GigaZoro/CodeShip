export const MINUTE_MS = 60_000;
export const SLOW_TEST_TIMEOUT_RATIO = 0.25;
const WINDOW_PADDING_MS = 10_000;
export const FAILED_OUTLIERS_TITLE = "Windows failed test outliers";
export const WINDOWS_ATTEMPTS_FILE = "attempts.jsonl";

export function isWindowsTestGroup(value: unknown): value is string {
  return typeof value === "string" && /^test-cache:[0-9a-f]{64}$/.test(value);
}

export function jobMinute(started: number, at: number) {
  return Math.max(0, Math.floor((at - started) / MINUTE_MS));
}

export function testDurationOutlier(
  test: {
    file: string;
    name: string;
    startTime: number | undefined;
    durationMs: number | undefined;
    state: string;
  },
  timeoutMs: number | undefined,
  started: number,
) {
  const { file, name, startTime, durationMs, state } = test;
  const timeout =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : null;
  if (
    (state !== "passed" && state !== "failed") ||
    startTime === undefined ||
    !Number.isFinite(startTime) ||
    !Number.isFinite(started) ||
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs <= (timeout === null ? MINUTE_MS : timeout * SLOW_TEST_TIMEOUT_RATIO)
  ) {
    return null;
  }
  return {
    file,
    name,
    failed: state === "failed",
    startTime,
    durationMs,
    timeoutMs: timeout,
    minute: jobMinute(started, startTime),
  };
}

export function selectStallSamples<Sample extends { at: number; wallGapMs: number }>(
  samples: readonly Sample[],
  outliers: readonly { startTime: number; durationMs: number }[],
  boot: number,
  jobStart = boot,
) {
  // The runner can boot minutes before the job. The observed stalls extend into job minute ten.
  return samples.filter(
    ({ at, wallGapMs }) =>
      (at >= boot + 3 * MINUTE_MS && at - wallGapMs < jobStart + 11 * MINUTE_MS) ||
      outliers.some(
        ({ startTime, durationMs }) =>
          at >= startTime - WINDOW_PADDING_MS &&
          at - wallGapMs <= startTime + durationMs + WINDOW_PADDING_MS,
      ),
  );
}
