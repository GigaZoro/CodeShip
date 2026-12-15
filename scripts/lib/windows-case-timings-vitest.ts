import { configDefaults } from "vite-plus";
import type {
  ReportedHookContext,
  Reporter,
  TestCase,
  TestModule,
  TestRunEndReason,
  TestSpecification,
} from "vite-plus/test/node";

import {
  CASE_TIMINGS_ENV,
  caseDigest,
  fileDigest,
  openCaseRecords,
  repoPath,
} from "./windows-case-timings.ts";

export class CaseTimingReporter implements Reporter {
  readonly #directory: string;
  #records: ReturnType<typeof openCaseRecords> | undefined;
  readonly #recorded = new Set<string>();
  readonly #ordinals = new Map<string, Map<string, number>>();
  // Vitest reports no end for a beforeEach or afterEach that threw, so a test's hook that starts
  // while another is open, or is open when the test ends, failed.
  readonly #openHooks = new Set<string>();
  readonly #failedHooks = new Set<string>();
  readonly #hookFailedModules = new Set<string>();
  #specifications: ReadonlyArray<TestSpecification> = [];

  constructor(directory: string) {
    this.#directory = directory;
  }

  onInit() {
    // Test runs that tests start themselves would otherwise add records to this job.
    delete process.env[CASE_TIMINGS_ENV];
    this.#records = openCaseRecords(this.#directory, "vitest");
  }

  onTestRunStart(specifications: ReadonlyArray<TestSpecification>) {
    this.#specifications = specifications;
  }

  #ordinal(test: TestCase) {
    let ordinals = this.#ordinals.get(test.module.id);
    if (!ordinals?.has(test.id)) {
      ordinals = new Map();
      const names = new Map<string, number>();
      for (const each of test.module.children.allTests()) {
        const index = names.get(each.fullName) ?? 0;
        names.set(each.fullName, index + 1);
        ordinals.set(each.id, index);
      }
      this.#ordinals.set(test.module.id, ordinals);
    }
    return ordinals.get(test.id) ?? 0;
  }

  onHookStart({ entity }: ReportedHookContext) {
    if (entity.type !== "test") return;
    if (this.#openHooks.has(entity.id)) this.#failedHooks.add(entity.id);
    this.#openHooks.add(entity.id);
  }

  onHookEnd({ entity }: ReportedHookContext) {
    if (entity.type === "test") this.#openHooks.delete(entity.id);
  }

  onTestCaseResult(test: TestCase) {
    const open = this.#openHooks.delete(test.id);
    const hooksFailed = this.#failedHooks.delete(test.id) || open;
    const attempts = test.attempts();
    const first = attempts[0];
    if (!this.#records || !first || first.state === "skipped") return;
    // Anything else is not the first try; the case then counts as executed but not recorded.
    if (first.retryIndex !== 0 || first.repeatIndex !== 0) return;
    // Only a failed attempt can hold a failed hook; of several, the first is taken to hold it. Its
    // time is then the hook's, so it is recorded without one, and its file marked.
    const hookFailed = hooksFailed && first.state === "failed";
    if (hookFailed) this.#hookFailedModules.add(test.module.id);
    this.#recorded.add(test.id);
    const file = repoPath(test.module.moduleId);
    this.#records.case({
      id: caseDigest(test.project.name, file, test.fullName, this.#ordinal(test)),
      file: fileDigest(file),
      state: first.state,
      startTime: hookFailed ? Number.NaN : first.startTime,
      durationMs: hookFailed ? Number.NaN : first.duration,
      clock: "exact",
      retried: attempts.some(({ retryIndex }) => retryIndex > 0),
      repeated: attempts.some(({ repeatIndex }) => repeatIndex > 0),
    });
  }

  onTestRunEnd(
    modules: ReadonlyArray<TestModule>,
    errors: ReadonlyArray<unknown>,
    reason: TestRunEndReason,
  ) {
    let executed = 0;
    let missing = 0;
    let unfinished = 0;
    for (const module of modules) {
      if (module.state() === "queued" || module.state() === "pending") unfinished++;
      // Counted from each case's result, apart from the attempts that recorded it.
      for (const test of module.children.allTests()) {
        const { state } = test.result();
        // A retry can skip itself after a first attempt that ran, and that attempt is recorded.
        const ran = state !== "skipped" || (test.attempts()[0]?.state ?? "skipped") !== "skipped";
        if (state === "pending") unfinished++;
        else if (ran) {
          executed++;
          if (!this.#recorded.has(test.id)) missing++;
        }
      }
    }
    // A file the run started with but that never reported has no module at the end.
    const key = ({ project, moduleId }: TestModule | TestSpecification) =>
      JSON.stringify([project.name, moduleId]);
    const ended = new Set(modules.map(key));
    unfinished += this.#specifications.filter((each) => !ended.has(key(each))).length;
    this.#records?.end({
      files: this.#specifications.length,
      executed,
      missing,
      unfinished,
      // A failed beforeAll or afterAll is an error of its suite, outside every test, and a failed
      // beforeEach or afterEach one of its test, outside the test's body.
      moduleErrors: modules.filter(
        (module) =>
          module.errors().length > 0 ||
          [...module.children.allSuites()].some((suite) => suite.errors().length > 0) ||
          this.#hookFailedModules.has(module.id),
      ).length,
      errors: errors.length,
      interrupted: reason === "interrupted",
    });
  }
}

// Spread into a config's top-level `test`. Vitest's defaults stay first, so its usual output and
// GitHub annotations are unchanged.
export const caseTimingReporters = () => {
  const directory = process.env[CASE_TIMINGS_ENV];
  return directory
    ? { reporters: [...configDefaults.reporters, new CaseTimingReporter(directory)] }
    : {};
};
