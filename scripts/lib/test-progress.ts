// @effect-diagnostics nodeBuiltinImport:off - standalone Vitest reporter runs outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Reporter } from "vite-plus/test/node";
import { TEST_PROGRESS_ENV } from "./cached-tests.ts";

/** Path passed to `vitest --reporter=` so `--suites` runs record test progress for the hang guard. */
export const VITEST_PROGRESS_REPORTER = NodePath.resolve(import.meta.filename);

/**
 * Returns a callback that appends a progress marker to `progressPath` as tests finish, throttling
 * per-test writes to once per monotonic second while allowing forced writes at test-file completion.
 */
export function createProgressRecorder(progressPath: string | undefined) {
  let writeFailed = false;
  let lastWrite = -Infinity;
  return (force: boolean) => {
    if (!progressPath || writeFailed) return;
    const now = performance.now();
    if (!force && now - lastWrite < 1000) return;
    lastWrite = now;
    try {
      NodeFS.appendFileSync(progressPath, "\n");
    } catch {
      writeFailed = true;
      process.stderr.write(
        "check:changed could not record test progress; its hang guard counts from the last progress recorded.\n",
      );
    }
  };
}

/** Vitest reporter for `check:changed --suites`, unsetting the progress env var so tests cannot spoof it. */
export default class VitestProgressReporter implements Reporter {
  private readonly record: (force: boolean) => void;

  constructor() {
    const progressPath = process.env[TEST_PROGRESS_ENV];
    delete process.env[TEST_PROGRESS_ENV];
    this.record = createProgressRecorder(progressPath);
  }

  onTestCaseResult() {
    this.record(false);
  }

  onTestModuleEnd() {
    this.record(true);
  }
}
