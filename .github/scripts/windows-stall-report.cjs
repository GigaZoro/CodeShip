const fs = require("node:fs");
const path = require("node:path");

const MAX_NOTICES = 8;
const MAX_ROWS = 120;

function readRecords(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .flatMap((line) => {
        if (!line) return [];
        try {
          const row = JSON.parse(line);
          return row && typeof row === "object" && !Array.isArray(row) ? [row] : [];
        } catch {
          // A cancelled worker or the live sampler can leave a partial record.
          console.log("Windows diagnostics skipped an incomplete record.");
          return [];
        }
      });
  } catch (error) {
    if (error.code !== "ENOENT") console.log("Windows diagnostics could not read its records.");
    return [];
  }
}

const escapeCommand = (text) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const label = (text) => text.replace(/\s+/g, " ").slice(0, 300);
const count = (value) => Number.isSafeInteger(value) && value >= 0;

function publishCoverage(directory, metricsPath) {
  const {
    WINDOWS_ATTEMPTS_FILE,
    isWindowsTestGroup,
  } = require("../../scripts/lib/windows-stall.ts");
  const attempts = readRecords(path.join(directory, WINDOWS_ATTEMPTS_FILE));
  let misses;
  try {
    const metrics = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
    if (count(metrics?.testCache?.misses)) misses = metrics.testCache.misses;
  } catch (error) {
    if (error.code !== "ENOENT")
      console.log("Windows diagnostics could not read test cache counts.");
  }
  const initialGroups = new Set();
  const expected = new Set();
  const timed = new Set();
  for (const {
    version,
    group,
    attempt,
    selected,
    discovered,
    excluded,
    observed,
    unstarted,
    outcome,
  } of attempts) {
    if (
      version !== 1 ||
      (attempt !== 1 && attempt !== 2) ||
      !isWindowsTestGroup(group) ||
      ![selected, discovered, excluded, observed, unstarted].every(count) ||
      selected === 0 ||
      discovered + excluded > selected ||
      observed > discovered ||
      unstarted > discovered ||
      !["passed", "failed", "worker-start-failed"].includes(outcome)
    )
      continue;
    // Test processes can write arbitrary fields here. Only publish validated attempt fields.
    console.log(
      "Windows test attempt " +
        JSON.stringify({
          version,
          group,
          attempt,
          selected,
          discovered,
          excluded,
          observed,
          unstarted,
          outcome,
        }),
    );
    if (attempt === 1) initialGroups.add(group);
    if (selected > excluded) expected.add(group);
    if (observed > 0) timed.add(group);
  }
  // Cache hits replay old console output. A whole-group rerun can write another first attempt.
  if (misses > initialGroups.size) {
    console.log(
      `::warning title=Windows test coverage::Received evidence for only ${initialGroups.size} of ${misses} executed groups.`,
    );
  }
  const missing = [...expected].filter((group) => !timed.has(group));
  if (missing.length) {
    console.log(
      `::warning title=Windows test coverage::No test timings were recorded for ${missing.length} ${missing.length === 1 ? "group" : "groups"}. ${missing.slice(0, MAX_NOTICES).join(", ")}`,
    );
  }
}

function publishOutliers(outliers, summary) {
  if (!outliers.length) return;
  const lines = ["", "### Windows test duration warnings", ""];
  for (const { file, name, minute, durationMs, timeoutMs } of outliers.slice(0, MAX_ROWS)) {
    const limit =
      timeoutMs == null ? "60 s fallback" : `timeout ${(timeoutMs / 1000).toFixed(1)} s`;
    const line = `Job minute ${minute} · ${label(file)} :: ${label(name)} · ${(durationMs / 1000).toFixed(1)} s (${limit})`;
    if (lines.length < 3 + MAX_NOTICES) {
      console.log(`::warning title=Windows test duration outlier::${escapeCommand(line)}`);
    }
    lines.push(`- ${line.replace(/[<>&]/g, "")}`);
  }
  if (outliers.length > MAX_ROWS) lines.push(`- ${outliers.length - MAX_ROWS} additional outliers`);
  if (summary) fs.appendFileSync(summary, lines.join("\n") + "\n");
}

async function stopSampler(directory) {
  if (!fs.existsSync(directory)) return;
  fs.writeFileSync(path.join(directory, "stop"), "");
  const done = path.join(directory, "done");
  if (!fs.existsSync(path.join(directory, "started")) || fs.existsSync(done)) return;
  const complete = await new Promise((resolve) => {
    let watcher;
    const timer = setTimeout(() => finish(false), 10_000);
    function finish(ok) {
      clearTimeout(timer);
      watcher?.close();
      resolve(ok);
    }
    try {
      watcher = fs.watch(directory, () => {
        if (fs.existsSync(done)) finish(true);
      });
      watcher.on("error", () => finish(false));
      if (fs.existsSync(done)) finish(true);
    } catch {
      finish(false);
    }
  });
  if (!complete)
    console.log("Windows sampler did not confirm shutdown. Samples may be incomplete.");
}

function delay(row) {
  return Math.max(
    row.wallGapMs,
    row.clockGapMs,
    row.queryMs,
    count(row.launchMs) ? row.launchMs : 0,
    count(row.launchPendingMs) ? row.launchPendingMs : 0,
  );
}

function launchTiming(row) {
  if (row.launchStatus === "failed") return "start failed";
  if (row.launchStatus === "disabled") return "disabled";
  if (!count(row.launchMs))
    return count(row.launchPendingMs) ? `pending ${row.launchPendingMs}` : "–";
  if (row.launchStatus === "timeout") return `${row.launchMs} (exit timeout)`;
  if (row.launchStatus === "nonzero") return `${row.launchMs} (nonzero exit)`;
  if (row.launchStatus === "unconfirmed") return `${row.launchMs} (exit unconfirmed)`;
  return row.launchMs;
}

function boundedSamples(rows) {
  if (rows.length <= MAX_ROWS) return rows;
  // Keep the longest delays, spreading ties across the window so late stalls remain visible.
  const ranked = rows.toSorted((a, b) => delay(b) - delay(a));
  const cutoff = delay(ranked[MAX_ROWS - 1]);
  const selected = ranked.filter((row) => delay(row) > cutoff);
  const tied = ranked.filter((row) => delay(row) === cutoff);
  const slots = MAX_ROWS - selected.length;
  for (let i = 0; i < slots; i++) {
    selected.push(tied[Math.round((i * (tied.length - 1)) / Math.max(1, slots - 1))]);
  }
  return selected.sort((a, b) => a.at - b.at);
}

async function main(env) {
  const directory = path.join(env.RUNNER_TEMP, "windows-stall");
  await stopSampler(directory);
  const {
    FAILED_OUTLIERS_TITLE,
    jobMinute,
    selectStallSamples,
  } = require("../../scripts/lib/windows-stall.ts");
  publishCoverage(directory, path.join(env.RUNNER_TEMP, "check-metrics.json"));
  const started = Number(env.T3_CI_WINDOWS_JOB_START);
  if (!Number.isFinite(started)) {
    console.log("Windows diagnostics did not receive a job start timestamp.");
    return;
  }

  const outliers = readRecords(path.join(directory, "outliers.jsonl"))
    .filter(
      (row) =>
        typeof row.file === "string" &&
        typeof row.name === "string" &&
        count(row.minute) &&
        Number.isFinite(row.startTime) &&
        Number.isFinite(row.durationMs) &&
        (row.timeoutMs === null || Number.isFinite(row.timeoutMs)) &&
        typeof row.failed === "boolean",
    )
    .sort((a, b) => Number(b.failed) - Number(a.failed) || a.startTime - b.startTime);
  const failed = outliers
    .filter((entry) => entry.failed)
    .slice(0, MAX_NOTICES)
    .map(({ file, name, minute }) => ({ file: label(file), name: label(name), minute }));
  if (failed.length) {
    console.log(
      `::notice title=${FAILED_OUTLIERS_TITLE}::${escapeCommand(JSON.stringify(failed))}`,
    );
  }
  publishOutliers(outliers, env.GITHUB_STEP_SUMMARY);
  const samples = readRecords(path.join(directory, "samples.jsonl")).filter(
    (row) => count(row.at) && Number.isFinite(new Date(row.at).getTime()),
  );
  const boot = Number(env.T3_CI_WINDOWS_BOOT);
  const useBoot = Number.isSafeInteger(boot) && boot > 0 && boot <= started;
  // An incomplete process sample can still hold a usable memory reading.
  const window = selectStallSamples(samples, outliers, useBoot ? boot : started, started).filter(
    (row) =>
      [row.wallGapMs, row.clockGapMs, row.queryMs].every(Number.isFinite) &&
      [row.started, row.cpu, row.io].every(
        (values) => Array.isArray(values) && values.every((value) => typeof value === "string"),
      ),
  );
  console.log(
    `Windows stall sampler · ${useBoot ? "boot minute 3 through job minute 10" : "job minutes 3–10"}${outliers.length ? " and duration outlier windows" : ""} · ${env.T3_WINDOWS_DIAGNOSTICS_CLOCK}`,
  );
  for (const [field, kind] of [
    ["freePhysicalKiB", "physical"],
    ["freeVirtualKiB", "commit"],
  ]) {
    let low;
    for (const sample of samples) {
      const value = sample[field];
      if (Number.isFinite(value) && value >= 0 && (!low || value < low[field])) low = sample;
    }
    if (low)
      console.log(
        `Lowest free ${kind} ${Math.round(low[field] / 1024)} MiB at job minute ${jobMinute(started, low.at)}`,
      );
  }
  if (fs.existsSync(path.join(directory, "sampler-error.txt"))) {
    console.log("Process sampling stopped after a Windows counter or file error.");
  }
  if (samples.some((row) => row.launchStatus === "disabled")) {
    console.log("Launch probe stopped after three consecutive start failures.");
  } else if (samples.some((row) => row.launchStatus === "unconfirmed")) {
    console.log("Launch probe stopped because the previous child's exit could not be confirmed.");
  }
  if (!window.length) {
    console.log(`No samples in the window (${samples.length} collected).`);
    return;
  }
  const selected = boundedSamples(window);
  if (window.length > selected.length)
    console.log(`Showing ${selected.length} of ${window.length} samples.`);
  console.log(
    "UTC | job min | wall/monotonic/query ms | CPU (per core) | process read/write KiB/s | physical disk KiB/s | new processes | launch ms",
  );
  for (const row of selected) {
    const extra =
      row.startedCount > row.started.length ? ` +${row.startedCount - row.started.length}` : "";
    console.log(
      [
        new Date(row.at).toISOString(),
        jobMinute(started, row.at),
        `${row.wallGapMs}/${row.clockGapMs}/${row.queryMs}`,
        row.processCountersMissing ? "unavailable" : row.cpu.join(", ") || "–",
        row.processCountersMissing ? "unavailable" : row.io.join(", ") || "–",
        row.disk ?? "–",
        row.started.join(", ") + extra || "–",
        launchTiming(row),
      ].join(" | "),
    );
  }
}

main(process.env).catch(() => {
  console.log("Windows diagnostics report could not be completed.");
});
