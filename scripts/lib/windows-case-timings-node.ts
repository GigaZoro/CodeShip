// @effect-diagnostics nodeBuiltinImport:off globalDate:off - node --test loads this reporter outside the Effect runtime.
import type * as NodeTestReporters from "node:test/reporters";

import {
  CASE_TIMINGS_ENV,
  caseDigest,
  fileDigest,
  openCaseRecords,
  repoPath,
  type CaseRecord,
} from "./windows-case-timings.ts";

// Read before node --test starts the test files, so their own child runs add no records.
const directory = process.env[CASE_TIMINGS_ENV];
delete process.env[CASE_TIMINGS_ENV];

// A suite fails with these when its tests failed or a parent stopped it; the tests carry the cause.
const SUITE_RESULTS_OF_ITS_TESTS = new Set<unknown>(["subtestsFailed", "cancelledByParent"]);
// node --test counts a result that failed with one of these as cancelled, neither passed nor
// failed, as its runner's kCanceledTests says.
const CANCELLED = new Set<unknown>(["cancelledByParent", "testAborted", "testTimeoutFailure"]);

// A test that a helper module registers names that module as its file and the test file as its
// entry; @types/node does not declare the entry yet.
const testFile = (data: { readonly file?: string | undefined }) =>
  (data as { readonly entryFile?: string }).entryFile ?? data.file;

// A test that started: its place among the tests and suites of its name started beside it, and
// how many tests and suites of each name it has had.
interface Level {
  readonly name: string;
  readonly place: number;
  readonly children: Map<string, number>;
}

// node --test reports no start times: a start is when the result arrived minus its duration.
// oxlint-disable-next-line require-yield -- node --test takes a generator; this one writes its own file.
export default async function* caseTimings(source: AsyncIterable<NodeTestReporters.TestEvent>) {
  const records = directory ? openCaseRecords(directory, "node") : undefined;
  // Per file, its root and then each open test, outermost first.
  const levels = new Map<string, Level[]>();
  // A test or suite beside a case can start after the case's result, so a file's records wait
  // for the file to end before they are named.
  const pending = new Map<string, Array<[Omit<CaseRecord, "id">, ReadonlyArray<Level>]>>();
  let recorded = 0;
  let fileTests = 0;
  let stopped = 0;
  const erroredFiles = new Set<string>();
  const files = new Set<string>();
  // A worker that exits mid-file reports neither its summary nor a result for the file.
  const endedFiles = new Set<string>();
  const flush = (file: string) => {
    for (const [record, path] of pending.get(file) ?? []) {
      const lineage = path
        .slice(1)
        .map(({ name, place }, at) => [name, place, path[at]!.children.get(name)!] as const);
      records?.case({ id: caseDigest("node", repoPath(file), lineage), ...record });
    }
    pending.delete(file);
  };
  const end = (file: string) => {
    endedFiles.add(file);
    flush(file);
  };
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
      const open = levels.get(file) ?? [{ name: "", place: 0, children: new Map() }];
      open.splice(data.nesting + 1);
      // Counted at the start, which node reports for a skipped test or suite too, though not for
      // the tests of a skipped suite.
      const siblings = open.at(-1)!.children;
      const place = siblings.get(data.name) ?? 0;
      siblings.set(data.name, place + 1);
      open.push({ name: data.name, place, children: new Map() });
      levels.set(file, open);
    } else if (type === "test:pass" || type === "test:fail") {
      const testPath = testFile(data);
      if (!testPath) continue;
      const failureType =
        type === "test:fail"
          ? (data.details.error as { failureType?: unknown } | undefined)?.failureType
          : undefined;
      // Results of the file rather than of a test. Node gives every result from a test file its
      // entry, but not the runner's own result for the file: a file that fails outside its tests or
      // reports none of them, as an empty file and a worker that exits in its first test both do. A
      // failed hook of the file itself, outside every suite, is a result that is neither.
      if (
        (data as { readonly entryFile?: string }).entryFile === undefined ||
        data.details.type === undefined
      ) {
        if (!CANCELLED.has(failureType)) fileTests++;
        erroredFiles.add(testPath);
        end(testPath);
        continue;
      }
      if (data.details.type === "suite") {
        // A failed before or after hook fails only its suite: the totals still count its tests as passed.
        if (type === "test:fail" && !SUITE_RESULTS_OF_ITS_TESTS.has(failureType)) {
          erroredFiles.add(testPath);
        }
        continue;
      }
      // node --test reports a directive as true or its label, which may be empty, and a directive
      // not given not at all. Its totals count a skipped or todo test as neither passed nor failed,
      // so its time is not compared, but a hook or its own body can still fail it.
      if (data.skip !== undefined || data.todo !== undefined) {
        if (type === "test:fail") erroredFiles.add(testPath);
        continue;
      }
      if (failureType === "cancelledByParent") continue;
      // A time limit or an abort stopped a test that ran, so it is a failed first attempt, though
      // the totals count it as cancelled.
      if (CANCELLED.has(failureType)) stopped++;
      const file = repoPath(testPath);
      // The file's root, then each suite or test around the test, then the test itself.
      const path = (levels.get(testPath) ?? []).slice(0, data.nesting + 2);
      // A failed before, beforeEach or afterEach hook fails the test outside its body, which may
      // never have run. The totals still count it, so it is recorded, without the hook's time, and
      // its file marked.
      const hookFailed = failureType === "hookFailed";
      if (hookFailed) erroredFiles.add(testPath);
      // A throwing hook passes an expected failure as its throwing body does, so its time may not be
      // the test's. node --test reports the option as true or its label, which may be empty;
      // @types/node does not declare it yet.
      const expectedFailure =
        (data as { readonly expectFailure?: unknown }).expectFailure !== undefined;
      const durationMs = hookFailed || expectedFailure ? Number.NaN : data.details.duration_ms;
      recorded++;
      const record: Omit<CaseRecord, "id"> = {
        file: fileDigest(file),
        state: type === "test:pass" ? "passed" : "failed",
        startTime: Date.now() - durationMs,
        durationMs,
        clock: "approximate",
        retried: false,
        repeated: false,
      };
      const waiting = pending.get(testPath) ?? [];
      waiting.push([record, path]);
      pending.set(testPath, waiting);
    } else if (type === "test:summary") {
      const file = testFile(data);
      if (file === undefined) totals = data.counts;
      else end(file);
    }
  }
  if (records === undefined) return;
  for (const file of pending.keys()) flush(file);
  // Every test that ran passed, failed or was stopped; the totals count each result of a file's
  // own as one.
  const executed = totals
    ? totals.tests - totals.skipped - totals.todo - totals.cancelled + stopped - fileTests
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
