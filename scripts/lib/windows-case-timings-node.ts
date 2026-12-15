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

// node --test reports no start times: a start is when the result arrived minus its duration.
// oxlint-disable-next-line require-yield -- node --test takes a generator; this one writes its own file.
export default async function* caseTimings(source: AsyncIterable<NodeTestReporters.TestEvent>) {
  const records = directory ? openCaseRecords(directory, "node") : undefined;
  const names = new Map<string, string[]>();
  const ordinals = new Map<string, number>();
  let recorded = 0;
  let moduleErrors = 0;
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
    if (type === "test:start" && data.file) {
      const stack = names.get(data.file) ?? [];
      stack.length = data.nesting;
      stack.push(data.name);
      names.set(data.file, stack);
    } else if ((type === "test:pass" || type === "test:fail") && data.file) {
      // A file that fails outside its tests is reported as one test named after the file.
      if (NodePath.resolve(data.name) === NodePath.resolve(data.file)) {
        moduleErrors++;
        continue;
      }
      if (data.details.type === "suite") continue;
      const file = repoPath(data.file);
      const fullName = [...(names.get(data.file) ?? []).slice(0, data.nesting), data.name].join(
        " > ",
      );
      // Counted before skips, so skipping one of two same-named tests leaves the other's identity.
      const key = JSON.stringify([file, fullName]);
      const ordinal = ordinals.get(key) ?? 0;
      ordinals.set(key, ordinal + 1);
      if (data.skip || data.todo) continue;
      const failure = type === "test:fail" ? data.details.error : undefined;
      if ((failure as { failureType?: unknown } | undefined)?.failureType === "cancelledByParent") {
        continue;
      }
      const durationMs = data.details.duration_ms;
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
    } else if (type === "test:summary" && data.file === undefined) {
      totals = data.counts;
    }
  }
  if (records === undefined) return;
  // Every test that ran passed or failed; a file that failed to load counts as one of them.
  const executed = totals
    ? totals.tests - totals.skipped - totals.todo - totals.cancelled - moduleErrors
    : recorded;
  records.end({
    executed,
    missing: Math.max(0, executed - recorded),
    unfinished: totals?.cancelled ?? 0,
    moduleErrors,
    errors: 0,
    interrupted: totals === undefined,
  });
}
