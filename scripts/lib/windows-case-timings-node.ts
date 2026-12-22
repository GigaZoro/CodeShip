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

// Per file, the names of the open suites and tests, outermost first, and how many tests and suites
// with each list of names have started.
interface FileNames {
  readonly open: string[];
  readonly started: Map<string, number>;
}

// node --test reports no start times: a start is when the result arrived minus its duration.
// oxlint-disable-next-line require-yield -- node --test takes a generator; this one writes its own file.
export default async function* caseTimings(source: AsyncIterable<NodeTestReporters.TestEvent>) {
  const records = directory ? openCaseRecords(directory, "node") : undefined;
  const names = new Map<string, FileNames>();
  // A test or suite of a case's names can start after the case's result, so a file's records wait
  // for its summary, after every start, to tell whether they share their names.
  const pending = new Map<
    string,
    Array<[Omit<CaseRecord, "id" | "distinct">, ReadonlyArray<string>]>
  >();
  let recorded = 0;
  let fileTests = 0;
  let stopped = 0;
  const erroredFiles = new Set<string>();
  const files = new Set<string>();
  // A worker that exits mid-file reports neither its summary nor a result for the file.
  const endedFiles = new Set<string>();
  // Only a file's summary shows every test in it started: without it, a test that shares a case's
  // names may never have. node starts no test of a skipped suite or test, so a case has an identity
  // of its own only when each suite and test around it has one too.
  const flush = (file: string, summarized: boolean) => {
    const started = names.get(file)?.started;
    const once = (path: ReadonlyArray<string>) =>
      path.every((_, at) => started?.get(JSON.stringify(path.slice(0, at + 1))) === 1);
    for (const [record, path] of pending.get(file) ?? []) {
      records?.case({
        id: caseDigest("node", repoPath(file), path),
        ...record,
        distinct: summarized && once(path),
      });
    }
    pending.delete(file);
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
      const known: FileNames = names.get(file) ?? { open: [], started: new Map() };
      known.open.length = data.nesting;
      known.open.push(data.name);
      // Counted at the start, which node reports for a skipped test or suite too, though not for
      // the tests of a skipped suite.
      const key = JSON.stringify(known.open);
      known.started.set(key, (known.started.get(key) ?? 0) + 1);
      names.set(file, known);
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
        endedFiles.add(testPath);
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
      // Each suite or test around the test, then the test itself.
      const path = [...(names.get(testPath)?.open ?? []).slice(0, data.nesting), data.name];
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
      const record: Omit<CaseRecord, "id" | "distinct"> = {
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
      else {
        endedFiles.add(file);
        flush(file, true);
      }
    }
  }
  if (records === undefined) return;
  for (const file of pending.keys()) flush(file, false);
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
