import { configDefaults } from "vite-plus";
import type {
  Reporter,
  TestCase,
  TestModule,
  TestRunEndReason,
  TestSpecification,
  TestSuite,
} from "vite-plus/test/node";

import {
  CASE_TIMINGS_ENV,
  caseDigest,
  fileDigest,
  openCaseRecords,
  repoPath,
} from "./windows-case-timings.ts";

// Each suite around a case or suite, outermost first, then its own name.
const names = (entity: TestCase | TestSuite): string[] =>
  entity.parent.type === "module" ? [entity.name] : [...names(entity.parent), entity.name];

const moduleKey = ({ project, moduleId }: TestModule | TestSpecification) =>
  JSON.stringify([project.name, moduleId]);

export class CaseTimingReporter implements Reporter {
  readonly #directory: string;
  #records: ReturnType<typeof openCaseRecords> | undefined;
  readonly #recorded = new Set<string>();
  // Per file, how many of its tests and suites have each list of names.
  readonly #named = new Map<string, Map<string, number>>();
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

  onTestCaseResult(test: TestCase) {
    const attempts = test.attempts();
    const first = attempts[0];
    if (!this.#records || !first || first.state === "skipped") return;
    // Anything else is not the first try; the case then counts as executed but not recorded.
    if (first.retryIndex !== 0 || first.repeatIndex !== 0) return;
    // A throwing hook passes an expected failure as its throwing body does, so its time may not be
    // the test's. Vitest's runtime reads the option as truthy, a label included.
    const expectedFailure = Boolean(test.options.fails);
    this.#recorded.add(test.id);
    const file = repoPath(test.module.moduleId);
    const path = names(test);
    this.#records.case({
      id: caseDigest(test.project.name, file, path),
      file: fileDigest(file),
      state: first.state,
      startTime: expectedFailure ? Number.NaN : first.startTime,
      durationMs: expectedFailure ? Number.NaN : first.duration,
      clock: "exact",
      retried: attempts.some(({ retryIndex }) => retryIndex > 0),
      repeated: attempts.some(({ repeatIndex }) => repeatIndex > 0),
      distinct: this.#namedIn(test.module).get(JSON.stringify(path)) === 1,
    });
  }

  // Vitest collects a file before it runs it, so skipped tests and suites count too.
  #namedIn(module: TestModule) {
    const key = moduleKey(module);
    let named = this.#named.get(key);
    if (!named) {
      named = new Map();
      for (const entity of [...module.children.allSuites(), ...module.children.allTests()]) {
        const path = JSON.stringify(names(entity));
        named.set(path, (named.get(path) ?? 0) + 1);
      }
      this.#named.set(key, named);
    }
    return named;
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
    const ended = new Set(modules.map(moduleKey));
    unfinished += this.#specifications.filter((each) => !ended.has(moduleKey(each))).length;
    this.#records?.end({
      files: this.#specifications.length,
      executed,
      missing,
      unfinished,
      // A failed beforeAll or afterAll is an error of its suite, outside every test.
      moduleErrors: modules.filter(
        (module) =>
          module.errors().length > 0 ||
          [...module.children.allSuites()].some((suite) => suite.errors().length > 0),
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
