// Read existing landing dispatches. The PC may replay only commits already on public main.
const { execFileSync, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { REAL_HISTORY_ENV } = require("./git-history.cjs");
const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");

const repository = "GigaZoro/CodeShip";
const target = 20;
const sha = /^[a-f0-9]{40}$/;
const parts = ["checks", ...Array.from({ length: 8 }, (_, i) => `${i + 1}/8`)];
const limit = 20 * 60_000;
const landingWindow = 100;
// GitHub lists at most 1,000 runs for a filter.
const maxPages = 10;

function git(...args) {
  return execFileSync("git", args, {
    ...GIT_CALL_LIMITS,
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    env: { ...process.env, ...REAL_HISTORY_ENV },
    encoding: "utf8",
  }).trim();
}

function api(route, log = false) {
  const output = execFileSync(
    "gh",
    [
      "api",
      "--hostname",
      "github.com",
      `repos/${repository}/actions/${route}`,
      ...(log ? ["--allow-escape-sequences"] : []),
    ],
    {
      timeout: 60_000,
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      encoding: "utf8",
    },
  );
  return log ? output : JSON.parse(output);
}

function observation(run, jobs, log) {
  const shards = parts.map((part) => jobs.find((job) => job.name === `Windows ${part}`));
  if (
    !shards.every(
      (job) =>
        job?.labels?.join() === "windows-2025" && job.runner_name?.startsWith("GitHub Actions "),
    )
  )
    return null;
  const outcomes = shards.map(
    (job) => job.steps.find((step) => step.name === "Check the pushed commits")?.conclusion,
  );
  const verdict = outcomes.includes("failure")
    ? "failure"
    : outcomes.every((value) => value === "success")
      ? "success"
      : null;
  if (!verdict) return null;
  const durationMs =
    Math.max(...shards.map((job) => Date.parse(job.completed_at))) - Date.parse(run.created_at);
  if (!(durationMs > 0)) return null;
  const source = shards[outcomes.indexOf(verdict)];
  const lines = log(source.id);
  if (
    verdict === "failure" &&
    !lines
      .split(/\r?\n/)
      .some(
        (line) =>
          /^\S+ ##\[notice\]\[/.test(line) &&
          line.includes('"classification":"unquarantined"') &&
          line.includes('"outcome":"FAIL"'),
      )
  )
    return null;
  const head = lines.match(/^\S+ +ref: ([0-9a-f]{40})\s*$/m)?.[1];
  const base = lines.match(/^\S+ +BEFORE: ([0-9a-f]{40})\s*$/m)?.[1];
  if (!base || head !== run.head_sha) return null;
  return { runId: run.id, head, base, verdict, durationMs };
}

/** The newest landing dispatches, newest first: a run of a commit's edited tests shares their workflow and event. */
function landingRuns(readPage) {
  const runs = [];
  for (let page = 1; page <= maxPages && runs.length < landingWindow; page += 1) {
    const listed = readPage(page);
    runs.push(...listed.filter((run) => run.display_title?.startsWith("Windows landing shards ")));
    if (listed.length < 100) break;
  }
  return runs.slice(0, landingWindow);
}

function collect() {
  const main = new Set(
    git("rev-list", "--first-parent", "--max-count=500", "origin/main").split("\n"),
  );
  const runs = landingRuns(
    (page) =>
      api(`workflows/windows-check-fork.yml/runs?event=workflow_dispatch&per_page=100&page=${page}`)
        .workflow_runs,
  );
  const trees = new Map();
  for (const run of runs.reverse()) {
    if (
      run.run_attempt !== 1 ||
      run.status !== "completed" ||
      !run.head_branch?.startsWith("landing-win-check/") ||
      !main.has(run.head_sha)
    )
      continue;
    const tree = git("rev-parse", `${run.head_sha}^{tree}`);
    if (trees.has(tree)) continue;
    const { jobs } = api(`runs/${run.id}/jobs?per_page=100`);
    const hosted = observation(run, jobs, (id) => api(`jobs/${id}/logs`, true));
    if (!hosted || !main.has(hosted.base) || hosted.head === hosted.base) continue;
    git("merge-base", "--is-ancestor", hosted.base, hosted.head);
    trees.set(tree, { tree, ...hosted });
    if (trees.size === target) break;
  }
  return [...trees.values()];
}

function report(samples) {
  const valid = (value) =>
    ["success", "failure"].includes(value?.verdict) &&
    Number.isSafeInteger(value.durationMs) &&
    value.durationMs > 0;
  if (
    samples.length > target ||
    new Set(samples.map((row) => row.tree)).size !== samples.length ||
    new Set(samples.map((row) => row.runId)).size !== samples.length ||
    samples.some(
      (row) =>
        !Number.isSafeInteger(row.runId) ||
        row.runId <= 0 ||
        ![row.head, row.base, row.tree].every((id) => typeof id === "string" && sha.test(id)) ||
        row.head === row.base ||
        !valid(row) ||
        (row.pc !== undefined && !valid(row.pc)),
    )
  )
    throw new Error("Invalid or duplicate sample.");
  const median = (values) => {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    return (
      (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2
    );
  };
  const pairs = samples.filter((row) => row.pc);
  const mismatches = pairs.filter((row) => row.verdict !== row.pc.verdict).map((row) => row.runId);
  const hostedP50Ms = median(pairs.map((row) => row.durationMs));
  return {
    paired: pairs.length,
    mismatches,
    hostedP50Ms,
    allHostedP50Ms: median(samples.map((row) => row.durationMs)),
    pcP50Ms: median(pairs.map((row) => row.pc.durationMs)),
    decision:
      pairs.length === target && !mismatches.length && hostedP50Ms <= limit ? "go" : "no-go",
    samples,
  };
}

function checkOnPc(cwd, base, metrics, { install = execFileSync, run = spawnSync } = {}) {
  const { localVitePlusCommand } = require("../../scripts/check-changed-command.ts");
  const started = performance.now();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|appdata|localappdata|programfiles(\(x86\))?|programdata|programw6432|processor_architecture|number_of_processors|home|systemdrive|vp_home)$/i.test(
        key,
      ),
    ),
  );
  const options = { cwd, env, stdio: "inherit", timeout: 360 * 60_000 };
  install(...localVitePlusCommand(["install", "--frozen-lockfile"]), options);
  install(
    ...localVitePlusCommand(["run", "--filter", "@t3tools/desktop", "ensure:electron"]),
    options,
  );
  env.CHECK_CHANGED_METRICS_FILE = metrics;
  env.T3_CI_WINDOWS_RECEIPT = path.join(path.dirname(metrics), randomUUID() + ".receipt");
  env.CHECK_CHANGED_TIMEOUT = "20400";
  const check = run(...localVitePlusCommand(["run", "check:changed", base]), options);
  if (check.error) throw check.error;
  const { failedSteps } = JSON.parse(fs.readFileSync(metrics, "utf8"));
  return {
    verdict: pcVerdict(check.status, failedSteps),
    receiptPolicy: true,
    durationMs: Math.round(performance.now() - started),
  };
}

function pcVerdict(status, steps) {
  if (status === 0 && steps.length === 0) return "success";
  if (status > 0 && steps.some((step) => step.outcome === "FAIL")) return "failure";
  throw new Error("PC check did not produce a verdict.");
}

function replay(file, gitCommand, check) {
  const { samples } = JSON.parse(fs.readFileSync(file, "utf8"));
  report(samples);
  if (samples.some((row) => row.pc && !row.pc.receiptPolicy))
    throw new Error("This replay predates Windows receipts. Collect a new sample.");
  if (samples.length !== target) throw new Error("Expected 20 different trees.");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows-shadow-"));
  const cwd = path.join(root, "public");
  try {
    gitCommand(
      "clone",
      "--no-checkout",
      "--single-branch",
      "--branch",
      "main",
      "--filter=blob:none",
      `https://github.com/${repository}.git`,
      cwd,
    );
    for (const row of samples) {
      if (gitCommand("-C", cwd, "rev-parse", `${row.head}^{tree}`) !== row.tree)
        throw new Error("Invalid sample.");
      gitCommand("-C", cwd, "merge-base", "--is-ancestor", row.head, "origin/main");
      gitCommand("-C", cwd, "merge-base", "--is-ancestor", row.base, row.head);
      if (row.pc) continue;
      gitCommand("-C", cwd, "checkout", "--force", "--detach", row.head);
      const metrics = path.join(root, `${row.tree}.json`);
      row.pc = check(cwd, row.base, metrics);
      const temporary = file + "." + randomUUID() + ".tmp";
      fs.writeFileSync(temporary, JSON.stringify(report(samples), null, 2), { flag: "wx" });
      fs.renameSync(temporary, file);
      gitCommand("-C", cwd, "clean", "-ffdx");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (require.main === module) {
  const [mode, file] = process.argv.slice(2);
  if (
    process.argv.length !== 4 ||
    !file ||
    file.startsWith("-") ||
    !["collect", "replay"].includes(mode)
  ) {
    console.error("usage: windows-shadow.cjs collect|replay <file>");
    process.exitCode = 2;
  } else if (mode === "collect")
    fs.writeFileSync(file, JSON.stringify(report(collect()), null, 2), { flag: "wx" });
  else {
    if (os.platform() !== "win32" || os.hostname().toLowerCase() !== "zoro-pc")
      throw new Error("Replay requires Zoro-PC.");
    replay(path.resolve(file), git, checkOnPc);
  }
}

module.exports = { landingRuns, observation, report, replay, pcVerdict, checkOnPc };
