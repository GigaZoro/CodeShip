// @effect-diagnostics nodeBuiltinImport:off globalDate:off - node --test loads this reporter outside the Effect runtime.
import * as NodePath from "node:path";
import type * as NodeTestReporters from "node:test/reporters";

import {
  CASE_TIMINGS_ENV,
  caseDigest,
  fileDigest,
  openCaseRecords,
  repoPath,
} from "./windows-case-timings.ts";

// Read before node --test starts the test files, so their own child runs add no records.
const directory = process.env[CASE_TIMINGS_ENV];
delete process.env[CASE_TIMINGS_ENV];

// A suite fails with these when its tests failed or a parent stopped it; the tests carry the cause.
const SUITE_RESULTS_OF_ITS_TESTS = new Set<unknown>(["subtestsFailed", "cancelledByParent"]);

// A test that a helper module registers names that module as its file and the test file as its
// entry; @types/node does not declare the entry yet.
const testFile = (data: { readonly file?: string | undefined }) =>
  (data as { readonly entryFile?: string }).entryFile ?? data.file;

// node --test reports no start times: a start is when the result arrived minus its duration.
// oxlint-disable-next-line require-yield -- node --test takes a generator; this one writes its own file.
export default async function* caseTimings(source: AsyncIterable<NodeTestReporters.TestEvent>) {
  const records = directory ? openCaseRecords(directory, "node") : undefined;
  const names = new Map<string, string[]>();
  const ordinals = new Map<string, number>();
  let recorded = 0;
  let fileTests = 0;
  const erroredFiles = new Set<string>();
  const files = new Set<string>();
  // A worker that exits mid-file reports neither its summary nor a result for the file.
  const endedFiles = new Set<string>();
  let totals:
    | {
        readonly tests: number;
        readonly skipped: number;
        readonly todo: number;
        readonly cancelled: number;
      }
    | undefined;
  for await (const { type, data } of source) {
    if (records === undefined) continue;
    if (type === "test:enqueue") {
      const file = testFile(data);
      if (file) files.add(file);
    } else if (type === "test:start") {
      const file = testFile(data);
      if (!file) continue;
      const stack = names.get(file) ?? [];
      stack.length = data.nesting;
      stack.push(data.name);
      names.set(file, stack);
    } else if (type === "test:pass" || type === "test:fail") {
      const testPath = testFile(data);
      if (!testPath) continue;
      // A file that fails outside its tests is reported as one test named after the file.
      if (NodePath.resolve(data.name) === NodePath.resolve(testPath)) {
        fileTests++;
        erroredFiles.add(testPath);
        endedFiles.add(testPath);
        continue;
      }
      const failureType =
        type === "test:fail"
          ? (data.details.error as { failureType?: unknown } | undefined)?.failureType
          : undefined;
      if (data.details.type === "suite") {
        // A failed before or after hook fails only its suite: the totals still count its tests as passed.
        if (type === "test:fail" && !SUITE_RESULTS_OF_ITS_TESTS.has(failureType)) {
          erroredFiles.add(testPath);
        }
        continue;
      }
      const file = repoPath(testPath);
      const fullName = [...(names.get(testPath) ?? []).slice(0, data.nesting), data.name].join(
        " > ",
      );
      // Counted before skips, so skipping one of two same-named tests leaves the other's identity.
      const key = JSON.stringify([file, fullName]);
      const ordinal = ordinals.get(key) ?? 0;
      ordinals.set(key, ordinal + 1);
      if (data.skip || data.todo) continue;
      if (failureType === "cancelledByParent") continue;
      // A failed before, beforeEach or afterEach hook fails the test outside its body, which may
      // never have run. The totals still count it, so it is recorded, without the hook's time, and
      // its file marked.
      const hookFailed = failureType === "hookFailed";
      if (hookFailed) erroredFiles.add(testPath);
      const durationMs = hookFailed ? Number.NaN : data.details.duration_ms;
      recorded++;
      records.case({
        id: caseDigest("node", file, fullName, ordinal),
        file: fileDigest(file),
        state: type === "test:pass" ? "passed" : "failed",
        startTime: Date.now() - durationMs,
        durationMs,
        clock: "approximate",
        retried: false,
        repeated: false,
      });
    } else if (type === "test:summary") {
      const file = testFile(data);
      if (file === undefined) totals = data.counts;
      else endedFiles.add(file);
    }
  }
  if (records === undefined) return;
  // Every test that ran passed or failed; a file that failed to load counts as one of them.
  const executed = totals
    ? totals.tests - totals.skipped - totals.todo - totals.cancelled - fileTests
    : recorded;
  records.end({
    files: files.size,
    executed,
    missing: Math.max(0, executed - recorded),
    unfinished:
      (totals?.cancelled ?? 0) + [...files].filter((each) => !endedFiles.has(each)).length,
    moduleErrors: erroredFiles.size,
    errors: 0,
    interrupted: totals === undefined,
  });
}
