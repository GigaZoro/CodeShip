// Compares each test case's first attempt in the full Windows suite with the case's own history.
//   job                 in a Windows job, after its tests: summary, and stall windows for the report
//   run                 in the run's last job: the verdict over every Windows job, and the new history
//   locate <digest>     on a checkout: the tracked file a summary row names
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } = require("./git-history.cjs");
const {
  CASE_HISTORY_DIR,
  CASE_HISTORY_FILE,
  CASE_TIMINGS_ENV,
  EXACT_ORIGIN,
  JOB_FILE,
  JOB_NAME,
  MIN_HISTORY,
  assessTimings,
  caseOutlier,
  emptyHistory,
  fileDigest,
  formatAssessment,
  jobTimings,
  parseHistory,
  readJobRuns,
  runScopes,
  serializeHistory,
  updateHistory,
} = require("../../scripts/lib/windows-case-timings.ts");

const TITLE = "First-attempt test timings";

const historyFile = (env) =>
  path.resolve(env.GITHUB_WORKSPACE || process.cwd(), CASE_HISTORY_DIR, CASE_HISTORY_FILE);

function loadHistory(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { history: emptyHistory(), note: "No timing history was restored." };
  }
  const history = parseHistory(text);
  if (!history) {
    return {
      history: emptyHistory(),
      note: "The timing history could not be read, so no case has a median.",
    };
  }
  const medians = [...history.cases.values()].filter(
    ({ durations }) => durations.length >= MIN_HISTORY,
  ).length;
  return { history, note: `Timing history: ${history.runs} runs, ${medians} cases with a median.` };
}

function report(title, assessment, note, env) {
  const { verdict, counts, cases } = assessment;
  console.log(`${title}: ${verdict} · ${counts.flagged} of ${cases.length} first attempts flagged`);
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${formatAssessment(title, assessment)}\n${note}\n`);
  }
}

function job(env) {
  const directory = env[CASE_TIMINGS_ENV];
  if (!directory) throw new Error("records directory missing");
  const name = JOB_NAME.test(env.WINDOWS_CASE_TIMINGS_JOB ?? "")
    ? env.WINDOWS_CASE_TIMINGS_JOB
    : "unnamed job";
  const timings = jobTimings(
    name,
    runScopes(env.WINDOWS_CASE_TIMINGS_RUNS),
    env.T3_TEST_WINDOWS_JOB_START,
    env.T3_WINDOWS_DIAGNOSTICS_CLOCK,
    readJobRuns(directory),
  );
  // The artifact carries only validated values, never the variables' own text.
  const meta = {
    version: 1,
    job: name,
    expectedRuns: timings.expectedRuns,
    jobStart: timings.jobStart,
    clock: timings.origin === "exact" ? EXACT_ORIGIN : undefined,
  };
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, JOB_FILE), JSON.stringify(meta));
  const { history, note } = loadHistory(historyFile(env));
  const assessment = assessTimings([timings], [timings.job], history);
  // windows-stall-report.cjs then prints the stall samples around each flagged case.
  const outliers = assessment.flagged.filter(({ minute }) => minute !== undefined).map(caseOutlier);
  if (outliers.length && env.RUNNER_TEMP) {
    const stall = path.join(env.RUNNER_TEMP, "windows-stall");
    fs.mkdirSync(stall, { recursive: true });
    fs.appendFileSync(
      path.join(stall, "outliers.jsonl"),
      outliers.map((outlier) => JSON.stringify(outlier) + "\n").join(""),
    );
  }
  report(`${TITLE} · ${name}`, assessment, note, env);
}

function readMeta(folder) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(folder, JOB_FILE), "utf8"));
    return meta?.version === 1 && JOB_NAME.test(meta.job) ? meta : undefined;
  } catch {
    return undefined;
  }
}

function run(env) {
  const directory = env[CASE_TIMINGS_ENV];
  if (!directory) throw new Error("artifacts directory missing");
  let folders = [];
  try {
    folders = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => path.join(directory, name))
      .toSorted();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // A job whose comparison never ran still counts, with no expected runs, so it cannot pass.
  const jobs = folders.map((folder, index) => {
    const meta = readMeta(folder);
    const runs = readJobRuns(folder);
    return meta
      ? jobTimings(meta.job, meta.expectedRuns, meta.jobStart, meta.clock, runs)
      : jobTimings(`unlabeled timings ${index + 1}`, undefined, undefined, undefined, runs);
  });
  const file = historyFile(env);
  const { history, note } = loadHistory(file);
  const expectedJobs = (env.WINDOWS_CASE_TIMINGS_JOBS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const assessment = assessTimings(jobs, expectedJobs, history);
  report(TITLE, assessment, note, env);
  const { verdict, reasons, covered, counts, cases, runs } = assessment;
  console.log(
    `::notice title=${TITLE}::${verdict}: ${counts.flagged} flagged, ${counts.flagged + counts.within} of ${cases.length} first attempts compared with their own median, ${runs.complete} of ${runs.reported} test runs complete${reasons.length ? ` (${reasons.join("; ")})` : ""}`,
  );
  if (!covered || runs.complete === 0) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serializeHistory(updateHistory(history, assessment.cases)));
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, "history=updated\n");
}

function locate(digest) {
  const listed = childProcess.execFileSync(
    "git",
    ["-C", path.resolve(__dirname, "../.."), "ls-files", "-z"],
    { encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BYTES, ...GIT_CALL_LIMITS, windowsHide: true },
  );
  const matches = listed.split("\0").filter((file) => file && fileDigest(file) === digest);
  console.log(matches.length ? matches.join("\n") : "No tracked file has that digest.");
}

const [mode, ...args] = process.argv.slice(2);
const modes = {
  job: [0, () => job(process.env)],
  run: [0, () => run(process.env)],
  locate: [1, () => locate(args[0])],
};
const [arity, start] = Object.hasOwn(modes, mode) ? modes[mode] : [];
if (args.length !== arity || (mode === "locate" && !/^[0-9a-f]{16}$/.test(args[0]))) {
  console.log("Usage: windows-case-timings.cjs job | run | locate <file digest>");
  process.exitCode = 2;
} else {
  try {
    start();
  } catch {
    // Errors can quote paths, so none is printed.
    console.log(`${TITLE} could not be compared.`);
    process.exitCode = 1;
  }
}
