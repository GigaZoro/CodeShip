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
): {
  file: string;
  name: string;
  failed: boolean;
  startTime: number;
  durationMs: number;
  recordedMs: number;
  minute: number;
} | null;
