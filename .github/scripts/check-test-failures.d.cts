export const FAILURE_MARKER: string;
export function formatTestFailureMarker(failure: { file: string; name: string }): string;
export function parseTestFailures(value: unknown): Array<{ file: string; name: string }>;
