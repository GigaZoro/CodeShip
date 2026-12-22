// @effect-diagnostics nodeBuiltinImport:off - Test reporters and the CI consumer run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { isTimestamp, jobMinute, jobStartTime, OUTLIER_EXCESS_MS } from "./windows-stall.ts";

// The full Windows suite sets this on its test steps. Records carry digests and numbers only:
// test names, paths and errors can hold anything a test prints, so they never leave the runner.
export const CASE_TIMINGS_ENV = "T3_TEST_WINDOWS_CASE_TIMINGS";
// Relative to the workspace, so the Linux job that saves the history and the Windows jobs that
// restore it name the same cache path.
export const CASE_HISTORY_DIR = "../windows-case-history";
export const CASE_HISTORY_FILE = "history.json";
export const JOB_FILE = "job.json";
export const CASE_MEDIAN_BASELINE = "case median";

const HISTORY_SIZE = 9;
export const MIN_HISTORY = 3;
const HISTORY_RETENTION_RUNS = 30;
const MAX_HISTORY_CASES = 100_000;
const MAX_CASES_PER_RUN = 25_000;
export const EXACT_ORIGIN = "GitHub job started_at";
// The Windows jobs of windows-suite-fork.yml; a summary prints only these names.
export const JOB_NAME = /^(?:Server [1-9]|Web|Other packages)$/;
const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");
const DIGEST = /^[0-9a-f]{16}$/;

export type Runner = "vitest" | "node";
export type CaseClock = "exact" | "approximate";
export type CaseState = "passed" | "failed";

export interface CaseRecord {
  readonly id: string;
  readonly file: string;
  readonly state: CaseState;
  readonly startTime: number;
  readonly durationMs: number;
  readonly clock: CaseClock;
  readonly retried: boolean;
  readonly repeated: boolean;
  // False when another test or suite in the file has the same names, skipped ones included, or the
  // runner ended the file before it could tell.
  readonly distinct: boolean;
}

export interface EndRecord {
  readonly files: number;
  readonly executed: number;
  readonly missing: number;
  readonly unfinished: number;
  readonly moduleErrors: number;
  readonly errors: number;
  readonly dropped: number;
  readonly interrupted: boolean;
}

const digest = (parts: ReadonlyArray<string | number>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

export const repoPath = (file: string) => NodePath.relative(REPO_ROOT, file).replaceAll("\\", "/");
export const fileDigest = (file: string) => digest([file]);
// A case is named by each suite around it and its own name. Levels stay apart: a suite `X > Y`
// holding `Z` is not `X` holding `Y > Z`.
export const caseDigest = (project: string, file: string, names: ReadonlyArray<string>) =>
  digest([project, file, ...names]);
// A test run is named by its runner and the folder it ran from, so a job can list the runs it
// expects and a report from elsewhere cannot take the place of one that never came.
export const runScope = (runner: Runner, folder: string) =>
  digest([runner, NodePath.posix.normalize(folder.replaceAll("\\", "/"))]);

// `vitest:apps/web,node:.`, as a job's workflow step lists its test runs.
export function runScopes(list: unknown) {
  const entries = typeof list === "string" ? list.split(",") : [];
  const scopes = entries.map((entry) => /^(vitest|node):(.+)$/.exec(entry.trim()));
  return scopes.length > 0 && scopes.every((scope) => scope !== null)
    ? scopes.map(([, runner, folder]) => runScope(runner as Runner, folder!))
    : undefined;
}

export function openCaseRecords(
  directory: string,
  runner: Runner,
  folder = repoPath(process.cwd()),
) {
  let fd: number | undefined;
  let cases = 0;
  let dropped = 0;
  // Nothing is printed, so the tests' own output stays as it was: a run that stops recording has no
  // totals or too few cases, and the comparison reports it as incomplete.
  const fail = () => {
    fd = undefined;
  };
  try {
    NodeFS.mkdirSync(directory, { recursive: true });
    fd = NodeFS.openSync(
      NodePath.join(directory, `${runner}-${process.pid}-${NodeCrypto.randomUUID()}.jsonl`),
      "a",
    );
  } catch {
    fail();
  }
  const write = (record: object) => {
    if (fd === undefined) return;
    try {
      NodeFS.writeSync(fd, JSON.stringify(record) + "\n");
    } catch {
      fail();
    }
  };
  write({ type: "start", runner, scope: runScope(runner, folder) });
  return {
    case(record: CaseRecord) {
      if (cases >= MAX_CASES_PER_RUN) dropped++;
      else {
        cases++;
        write({ type: "case", ...record });
      }
    },
    end(record: Omit<EndRecord, "dropped">) {
      write({ type: "end", ...record, dropped });
      try {
        if (fd !== undefined) NodeFS.closeSync(fd);
      } catch {
        // writeSync has already handed every record to the system.
      }
      fd = undefined;
    },
  };
}

export interface CaseRun {
  readonly runner: Runner | undefined;
  readonly scope: string | undefined;
  readonly cases: ReadonlyArray<CaseRecord>;
  readonly end: EndRecord | undefined;
  readonly unreadable: number;
}

const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const time = (value: unknown) => typeof value === "number" && Number.isFinite(value);

function caseRecord(value: Record<string, unknown>): CaseRecord | undefined {
  const { id, file, state, startTime, durationMs, clock, retried, repeated, distinct } = value;
  if (
    typeof id !== "string" ||
    !DIGEST.test(id) ||
    typeof file !== "string" ||
    !DIGEST.test(file) ||
    (state !== "passed" && state !== "failed") ||
    (clock !== "exact" && clock !== "approximate") ||
    typeof retried !== "boolean" ||
    typeof repeated !== "boolean" ||
    typeof distinct !== "boolean"
  ) {
    return undefined;
  }
  // A record without a start or duration stays in the run, as an incomplete observation.
  return {
    id,
    file,
    state,
    startTime: isTimestamp(startTime) ? startTime : Number.NaN,
    durationMs:
      time(durationMs) && (durationMs as number) >= 0 ? (durationMs as number) : Number.NaN,
    clock,
    retried,
    repeated,
    distinct,
  };
}

function endRecord(value: Record<string, unknown>): EndRecord | undefined {
  const fields = [
    "files",
    "executed",
    "missing",
    "unfinished",
    "moduleErrors",
    "errors",
    "dropped",
  ] as const;
  if (!fields.every((field) => count(value[field])) || typeof value.interrupted !== "boolean") {
    return undefined;
  }
  return {
    files: value.files as number,
    executed: value.executed as number,
    missing: value.missing as number,
    unfinished: value.unfinished as number,
    moduleErrors: value.moduleErrors as number,
    errors: value.errors as number,
    dropped: value.dropped as number,
    interrupted: value.interrupted,
  };
}

export function readCaseRun(text: string): CaseRun {
  let runner: Runner | undefined;
  let scope: string | undefined;
  let end: EndRecord | undefined;
  let unreadable = 0;
  const cases: CaseRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    let record: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        record = value as Record<string, unknown>;
      }
    } catch {
      // A killed process can leave a partial last line; the run then counts as incomplete.
    }
    if (record.type === "start" && runner === undefined) {
      if (
        (record.runner === "vitest" || record.runner === "node") &&
        typeof record.scope === "string" &&
        DIGEST.test(record.scope)
      ) {
        runner = record.runner;
        scope = record.scope;
        continue;
      }
    } else if (record.type === "case" && end === undefined && cases.length < MAX_CASES_PER_RUN) {
      const parsed = caseRecord(record);
      if (parsed) {
        cases.push(parsed);
        continue;
      }
    } else if (record.type === "end" && end === undefined) {
      end = endRecord(record);
      if (end) continue;
    }
    unreadable++;
  }
  return { runner, scope, cases, end, unreadable };
}

export function runProblems({ runner, cases, end, unreadable }: CaseRun): string[] {
  if (runner === undefined) return ["no start record"];
  if (end === undefined) return ["ended before reporting its totals"];
  const problems = [
    end.interrupted && "interrupted",
    end.files === 0 && "found no test files",
    end.moduleErrors > 0 && `${end.moduleErrors} test files reported errors outside their tests`,
    end.unfinished > 0 && `${end.unfinished} cases or test files did not finish`,
    end.errors > 0 && `${end.errors} errors outside tests`,
    end.missing > 0 && `${end.missing} executed cases were not recorded`,
    end.dropped > 0 && `${end.dropped} cases over the record limit`,
    unreadable > 0 && `${unreadable} unreadable records`,
    end.executed !== cases.length + end.dropped &&
      `${cases.length} of ${end.executed} executed cases recorded`,
  ];
  return problems.filter((problem): problem is string => typeof problem === "string");
}

export type OriginClock = "exact" | "approximate" | "missing";

export interface JobTimings {
  readonly job: string;
  readonly expectedRuns: ReadonlyArray<string> | undefined;
  readonly jobStart: number | undefined;
  readonly origin: OriginClock;
  readonly runs: ReadonlyArray<CaseRun>;
}

export function jobTimings(
  job: string,
  expectedRuns: unknown,
  jobStart: unknown,
  clock: unknown,
  runs: ReadonlyArray<CaseRun>,
): JobTimings {
  const started = jobStartTime(jobStart);
  const scopes =
    Array.isArray(expectedRuns) &&
    expectedRuns.length > 0 &&
    expectedRuns.every((scope) => typeof scope === "string" && DIGEST.test(scope))
      ? (expectedRuns as string[])
      : undefined;
  return {
    job,
    expectedRuns: scopes,
    jobStart: started,
    origin: started === undefined ? "missing" : clock === EXACT_ORIGIN ? "exact" : "approximate",
    runs,
  };
}

export function readJobRuns(directory: string): CaseRun[] {
  let names: string[];
  try {
    names = NodeFS.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith(".jsonl"))
    .toSorted()
    .map((name) => readCaseRun(NodeFS.readFileSync(NodePath.join(directory, name), "utf8")));
}

export interface CaseHistory {
  readonly runs: number;
  readonly cases: ReadonlyMap<
    string,
    { readonly durations: ReadonlyArray<number>; readonly seen: number }
  >;
}

export const emptyHistory = (): CaseHistory => ({ runs: 0, cases: new Map() });

export function parseHistory(text: string): CaseHistory | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const { version, runs, cases } = value as Record<string, unknown>;
  if (version !== 1 || !count(runs) || !cases || typeof cases !== "object") return undefined;
  const entries = new Map<string, { durations: number[]; seen: number }>();
  for (const [id, entry] of Object.entries(cases)) {
    const { durations, seen } = (entry ?? {}) as Record<string, unknown>;
    if (
      DIGEST.test(id) &&
      count(seen) &&
      Array.isArray(durations) &&
      durations.length <= HISTORY_SIZE &&
      durations.every((each) => time(each) && each >= 0)
    ) {
      entries.set(id, { durations: durations as number[], seen: seen as number });
    }
  }
  return { runs: runs as number, cases: entries };
}

export function serializeHistory(history: CaseHistory) {
  return JSON.stringify({
    version: 1,
    runs: history.runs,
    cases: Object.fromEntries(history.cases),
  });
}

export function median(values: ReadonlyArray<number>) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export type CaseStatus = "flagged" | "within" | "unmeasured" | "unknown" | "ambiguous";

// A case with no valid start or duration has no job minute or excess, so neither the comparison
// nor the history uses it.
const observed = ({ startTime, durationMs }: CaseRecord) =>
  Number.isFinite(startTime) && Number.isFinite(durationMs);

export function classifyCase(record: CaseRecord, history: ReadonlyArray<number> | undefined) {
  if (!observed(record)) return { status: "unknown" as const };
  if (history === undefined || history.length < MIN_HISTORY)
    return { status: "unmeasured" as const };
  const medianMs = median(history);
  return {
    status:
      record.durationMs - medianMs > OUTLIER_EXCESS_MS ? ("flagged" as const) : ("within" as const),
    medianMs,
  };
}

export interface AssessedCase {
  readonly job: string;
  readonly record: CaseRecord;
  readonly status: CaseStatus;
  readonly shared: boolean;
  readonly medianMs: number | undefined;
  readonly minute: number | undefined;
  readonly exactMinute: boolean;
}

export type Verdict = "clean" | "stall" | "incomplete";

export function assessTimings(
  jobs: ReadonlyArray<JobTimings>,
  expectedJobs: ReadonlyArray<string>,
  history: CaseHistory,
) {
  const reasons: string[] = [];
  // Only a fully reconciled run can extend the history: every job reported each of its test runs
  // complete, and every case has a valid start and duration. A run can still extend it without being
  // clean, by measuring cases with no median yet, with no job start or with no identity of their own.
  let covered = true;
  const uncovered = (reason: string) => {
    covered = false;
    reasons.push(reason);
  };
  const names = new Set(jobs.map(({ job }) => job));
  // Named, so another job's timings cannot take the place of a job that reported none.
  const expected = new Set(expectedJobs);
  const reported = [...expected].filter((name) => names.has(name)).length;
  const unexpected = names.size - reported;
  if (expected.size === 0) uncovered("expected jobs missing");
  else if (reported !== expected.size) {
    uncovered(`${reported} of ${expected.size} jobs reported timings`);
  }
  if (unexpected > 0) uncovered(`${unexpected} unexpected jobs reported timings`);
  if (names.size !== jobs.length) uncovered("a job reported its timings twice");
  // A job reported twice repeats its own cases, which gives no two tests one name.
  const seen = new Map<string, number>();
  for (const { runs } of new Map(jobs.map((timings) => [timings.job, timings])).values())
    for (const { cases } of runs) for (const { id } of cases) seen.set(id, (seen.get(id) ?? 0) + 1);

  const cases: AssessedCase[] = [];
  let completeRuns = 0;
  let reportedRuns = 0;
  for (const { job, expectedRuns, jobStart, origin, runs } of jobs) {
    if (expectedRuns === undefined) uncovered(`${job}: expected test runs missing`);
    else {
      const awaited = [...expectedRuns];
      let unexpected = 0;
      for (const { scope } of runs) {
        const at = scope === undefined ? -1 : awaited.indexOf(scope);
        if (at === -1) unexpected++;
        else awaited.splice(at, 1);
      }
      if (awaited.length > 0) {
        uncovered(
          `${job}: ${expectedRuns.length - awaited.length} of ${expectedRuns.length} test runs reported`,
        );
      }
      if (unexpected > 0) uncovered(`${job}: ${unexpected} unexpected test runs reported`);
    }
    const problems = new Set<string>();
    const casesBefore = cases.length;
    for (const run of runs) {
      reportedRuns++;
      const runIssues = runProblems(run);
      for (const problem of runIssues) problems.add(problem);
      if (runIssues.length === 0) completeRuns++;
      for (const record of run.cases) {
        // A case cannot start before its job, so such a start is no time on the job's clock.
        const beforeJob = jobStart !== undefined && record.startTime < jobStart;
        const shared = !record.distinct || (seen.get(record.id) ?? 0) > 1;
        // A case without a valid time leaves the run uncovered whatever its identity.
        const result =
          beforeJob || !observed(record)
            ? { status: "unknown" as const }
            : shared
              ? { status: "ambiguous" as const }
              : classifyCase(record, history.cases.get(record.id)?.durations);
        const minute =
          jobStart !== undefined && record.startTime >= jobStart
            ? jobMinute(jobStart, record.startTime)
            : undefined;
        cases.push({
          job,
          record,
          status: result.status,
          shared,
          medianMs: "medianMs" in result ? result.medianMs : undefined,
          minute,
          exactMinute: minute !== undefined && origin === "exact" && record.clock === "exact",
        });
      }
    }
    if (problems.size) uncovered(`${job}: ${[...problems].join("; ")}`);
    // Every job runs tests that Windows does not skip, so one that timed none measured nothing.
    if (cases.length === casesBefore) uncovered(`${job}: no first attempts recorded`);
    // Without its job's start no case has a job minute, so a stall could not be placed.
    if (origin === "missing") reasons.push(`${job}: job start missing`);
  }

  const counts: Record<CaseStatus, number> = {
    flagged: 0,
    within: 0,
    unmeasured: 0,
    unknown: 0,
    ambiguous: 0,
  };
  for (const { status } of cases) counts[status]++;
  if (counts.unmeasured) reasons.push(`${counts.unmeasured} first attempts without a median yet`);
  // A failed attempt's time may be a hook's that failed before the test's body ran, so staying
  // within the median shows no stall-free run. Over it, the attempt still took that long.
  const failedWithin = cases.filter(
    ({ status, record }) => status === "within" && record.state !== "passed",
  ).length;
  if (failedWithin) reasons.push(`${failedWithin} first attempts failed within their median`);
  if (counts.unknown)
    uncovered(`${counts.unknown} first attempts without a valid start or duration`);
  if (counts.ambiguous) {
    reasons.push(`${counts.ambiguous} first attempts without an identity of their own`);
  }
  const verdict: Verdict = counts.flagged ? "stall" : reasons.length ? "incomplete" : "clean";
  return {
    verdict,
    reasons,
    covered,
    counts,
    cases,
    runs: { reported: reportedRuns, complete: completeRuns },
    exactMinutes: cases.filter(({ exactMinute }) => exactMinute).length,
    flagged: cases
      .filter(({ status }) => status === "flagged")
      .toSorted((a, b) => a.record.startTime - b.record.startTime),
  };
}

export type TimingAssessment = ReturnType<typeof assessTimings>;

// A stall stays out of its case's history, where it would move a short median toward the next
// stall; a case that stays slow adds nothing, so its history expires and its new times form one.
// Either of two cases of one name may be the one the history timed, so it goes, even when the run
// is too incomplete to add times. Durations are kept as measured, since a rounded median moves the
// 15 s boundary.
export function updateHistory(
  history: CaseHistory,
  { covered, cases }: Pick<TimingAssessment, "covered" | "cases">,
): CaseHistory | undefined {
  const next = new Map(history.cases);
  for (const { record, shared } of cases) if (shared) next.delete(record.id);
  if (!covered) {
    return next.size === history.cases.size ? undefined : { runs: history.runs, cases: next };
  }
  const runs = history.runs + 1;
  for (const { record, status } of cases) {
    if (status !== "within" && status !== "unmeasured") continue;
    if (record.state !== "passed" || !observed(record)) continue;
    const previous = next.get(record.id)?.durations ?? [];
    next.set(record.id, {
      durations: [...previous, record.durationMs].slice(-HISTORY_SIZE),
      seen: runs,
    });
  }
  const kept = [...next]
    .filter(([, { seen }]) => seen > runs - HISTORY_RETENTION_RUNS)
    .toSorted(([, a], [, b]) => b.seen - a.seen)
    .slice(0, MAX_HISTORY_CASES);
  return { runs, cases: new Map(kept) };
}

export function caseOutlier({ record, medianMs, minute, exactMinute }: AssessedCase) {
  return {
    approximate: !exactMinute,
    file: record.file,
    name: record.id,
    failed: record.state === "failed",
    startTime: record.startTime,
    durationMs: record.durationMs,
    recordedMs: medianMs,
    minute,
    baseline: CASE_MEDIAN_BASELINE,
  };
}

const seconds = (ms: number | undefined) =>
  ms === undefined ? "–" : `${(ms / 1000).toFixed(1)} s`;
const MAX_ROWS = 120;

export function formatAssessment(
  title: string,
  { verdict, reasons, counts, runs, cases, exactMinutes, flagged }: TimingAssessment,
) {
  const lines = [
    "",
    `### ${title}`,
    "",
    `Verdict: **${verdict}**${reasons.length ? ` (${reasons.join(" · ")})` : ""}`,
    "",
    "| First attempts | Cases |",
    "| --- | ---: |",
    `| More than 15 s over their own median | ${counts.flagged} |`,
    `| Within 15 s of their own median | ${counts.within} |`,
    `| No median yet | ${counts.unmeasured} |`,
    `| No valid start or duration | ${counts.unknown} |`,
    `| Without an identity of their own | ${counts.ambiguous} |`,
    "",
    `Test runs: ${runs.complete} of ${runs.reported} complete. Job minutes: ${exactMinutes} exact, ${cases.length - exactMinutes} approximate or missing. Cases are named by digest: \`node .github/scripts/windows-case-timings.cjs locate <file digest>\` finds the file.`,
  ];
  if (flagged.length) {
    lines.push(
      "",
      "| Job | Minute | File | Case | First attempt | Median | State |",
      "| --- | ---: | --- | --- | ---: | ---: | --- |",
    );
    for (const { job, record, medianMs, minute, exactMinute } of flagged.slice(0, MAX_ROWS)) {
      lines.push(
        `| ${job} | ${minute ?? "–"}${minute !== undefined && !exactMinute ? " (approx.)" : ""} | ${record.file} | ${record.id} | ${seconds(record.durationMs)} | ${seconds(medianMs)} | ${record.state}${record.retried ? ", retried" : ""} |`,
      );
    }
    if (flagged.length > MAX_ROWS)
      lines.push("", `${flagged.length - MAX_ROWS} more flagged cases.`);
  }
  return lines.join("\n") + "\n";
}
