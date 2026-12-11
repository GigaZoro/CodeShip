export const FAILED_STEPS: readonly string[];

export function startLandingRecord(options: { now: () => number; clock: () => number }): {
  note(fields: { branch: string; head: string }): void;
  measure(name: string, ms: number): void;
  write(gitDir: () => string, status: string): void;
};
