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
/** The cache audit's epoch whose cached passes a check may have replayed, or null when it replayed none. */
export interface PassEpoch {
  readonly epoch: string | null;
}
export function recordPass(
  cwd: string,
  tree: string,
  base: string,
  run: PassEpoch | (PassEpoch & CheckedRun),
): void;
/** A recorded pass that counts, the commit it was compared with and the checkout that ran it. */
export interface StandingPass extends PassEpoch, Partial<CheckedRun> {
  readonly base: string;
  readonly checkout: string;
  readonly recordedAt: number;
}
export function standingPasses(cwd: string, tree: string): ReadonlyArray<StandingPass>;
/** What failed on a kept tree: the commit HEAD was at, and each failed step with the tests it names. */
export interface FailedCheck {
  readonly commit: string;
  readonly platform: string;
  readonly mode: string;
  readonly steps: ReadonlyArray<{
    readonly name: string;
    readonly outcome: string;
    readonly failedTests?:
      | ReadonlyArray<{ readonly file: string; readonly name: string }>
      | undefined;
  }>;
}
/** Answers the ref that keeps the tree. */
export function retainFailedTree(
  cwd: string,
  objects: string,
  tree: string,
  base: string,
  failure: FailedCheck,
  now?: number,
): string;
/** Removes the refs of failed trees past their age or number. */
export function expireFailedTrees(cwd: string, now?: number): void;
export function checkedTests(cwd: string, commit: string, base: string): CheckedTests | undefined;
export function requirePass(cwd: string, localSha: string, remoteSha: string): void;
export function sweepStaleTempDirs(options?: {
  readonly dir?: string;
  readonly maxAgeMs?: number;
  readonly now?: number;
}): number;
