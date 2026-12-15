export const MINUTE_MS = 60_000;
export const OUTLIER_EXCESS_MS = 15_000;
const WINDOW_PADDING_MS = 10_000;
export const FAILED_OUTLIERS_TITLE = "Windows failed test outliers";

// Epoch milliseconds: zero or less is an unset or broken clock reading, not a time.
export const isTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

// The sampler hands the job start over as an environment variable, which Number() reads as 0 when
// it is blank.
export function jobStartTime(value: unknown) {
  const at = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return isTimestamp(at) ? at : undefined;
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
  recordedMs: number | undefined,
  started: number,
) {
  const { file, name, startTime, durationMs, state } = test;
  if (
    (state !== "passed" && state !== "failed") ||
    recordedMs === undefined ||
    !Number.isFinite(recordedMs) ||
    recordedMs <= 0 ||
    startTime === undefined ||
    !Number.isFinite(startTime) ||
    !Number.isFinite(started) ||
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs - recordedMs <= OUTLIER_EXCESS_MS
  ) {
    return null;
  }
  return {
    file,
    name,
    failed: state === "failed",
    startTime,
    durationMs,
    recordedMs,
    minute: jobMinute(started, startTime),
  };
}

export function selectStallSamples<Sample extends { at: number; wallGapMs: number }>(
  samples: readonly Sample[],
  outliers: readonly { startTime: number; durationMs: number }[],
  started: number,
) {
  return samples.filter(
    ({ at, wallGapMs }) =>
      (at >= started + 3 * MINUTE_MS && at < started + 11 * MINUTE_MS) ||
      outliers.some(
        ({ startTime, durationMs }) =>
          at >= startTime - WINDOW_PADDING_MS &&
          at - wallGapMs <= startTime + durationMs + WINDOW_PADDING_MS,
      ),
  );
}
