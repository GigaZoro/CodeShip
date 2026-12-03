export const FAILURE_MARKER: string;
export function parseTestFailures(value: unknown): Array<{ file: string; name: string }>;
