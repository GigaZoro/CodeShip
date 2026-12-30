export function alternateObjectDirectory(directory: string): string;
export function workingTree(cwd: string, objects: string): string;
/** Repo-relative POSIX paths of the test files a pass ran: `skipped` ones had no passing test on this host. */
export interface CheckedTests {
  readonly passed: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<string>;
}
/** The test files a pass ran, with the commit HEAD was at while they ran. */
export interface CheckedRun extends CheckedTests {
  readonly commit: string;
}
export function cleanHead(cwd: string, tree: string): boolean;
export function recordPass(cwd: string, tree: string, base: string, run?: CheckedRun): boolean;
export function requirePass(cwd: string, local: string, remote: string): CheckedTests | undefined;
export function sweepStaleTempDirs(options?: {
  readonly dir?: string;
  readonly maxAgeMs?: number;
  readonly now?: number;
}): number;
