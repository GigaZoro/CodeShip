// Read existing landing dispatches. The PC may replay only commits already on public main.
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES, REAL_HISTORY_ENV } = require("./git-history.cjs");

const repository = "GigaZoro/CodeShip";
const target = 20;
const sha = /^[a-f0-9]{40}$/;
const parts = ["checks", ...Array.from({ length: 8 }, (_, i) => `${i + 1}/8`)];
const limit = 20 * 60_000;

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

function collect() {
  const main = new Set(
    git("rev-list", "--first-parent", "--max-count=500", "origin/main").split("\n"),
  );
  const runs = api(
    "workflows/windows-check-fork.yml/runs?event=workflow_dispatch&per_page=100",
  ).workflow_runs;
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

function replay(file) {
  if (os.platform() !== "win32" || os.hostname().toLowerCase() !== "zoro-pc")
    throw new Error("Replay requires Zoro-PC.");
  const { samples } = JSON.parse(fs.readFileSync(file, "utf8"));
  report(samples);
  if (samples.length !== target) throw new Error("Expected 20 different trees.");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows-shadow-"));
  const cwd = path.join(root, "public");
  try {
    git(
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
      if (git("-C", cwd, "rev-parse", `${row.head}^{tree}`) !== row.tree)
        throw new Error("Invalid sample.");
      git("-C", cwd, "merge-base", "--is-ancestor", row.head, "origin/main");
      git("-C", cwd, "merge-base", "--is-ancestor", row.base, row.head);
      if (row.pc) continue;
      git("-C", cwd, "checkout", "--force", "--detach", row.head);
      const metrics = path.join(root, `${row.tree}.json`);
      const started = performance.now();
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          /^(path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|appdata|localappdata|programfiles|home|systemdrive|vp_home)$/i.test(
            key,
          ),
        ),
      );
      env.CHECK_CHANGED_METRICS_FILE = metrics;
      const options = { cwd, env, stdio: "inherit", timeout: 360 * 60_000 };
      execFileSync("vp", ["install", "--frozen-lockfile"], options);
      execFileSync("vp", ["run", "--filter", "@t3tools/desktop", "ensure:electron"], options);
      const check = spawnSync("vp", ["run", "check:changed", row.base], options);
      if (check.error) throw check.error;
      const { failedSteps } = JSON.parse(fs.readFileSync(metrics, "utf8"));
      if (check.status !== 0 && !failedSteps.some((step) => step.outcome === "FAIL"))
        throw new Error("PC check did not produce a verdict.");
      row.pc = {
        verdict: check.status === 0 ? "success" : "failure",
        durationMs: Math.round(performance.now() - started),
      };
      fs.writeFileSync(file + ".tmp", JSON.stringify(report(samples), null, 2), { flag: "wx" });
      fs.renameSync(file + ".tmp", file);
      git("-C", cwd, "clean", "-ffdx");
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
  else replay(path.resolve(file));
}

module.exports = { observation, report };
