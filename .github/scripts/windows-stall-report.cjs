const fs = require("node:fs");
const path = require("node:path");
const {
  FAILED_OUTLIERS_TITLE,
  jobMinute,
  jobStartTime,
  selectStallSamples,
} = require("../../scripts/lib/windows-stall.ts");
const { CASE_MEDIAN_BASELINE, EXACT_ORIGIN } = require("../../scripts/lib/windows-case-timings.ts");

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
          return [JSON.parse(line)];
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

function publishOutliers(outliers, summary) {
  if (!outliers.length) return;
  const lines = ["", "### Windows test duration warnings", ""];
  for (const {
    file,
    name,
    minute,
    approximate,
    durationMs,
    recordedMs,
    baseline,
  } of outliers.slice(0, MAX_ROWS)) {
    const line = `Job minute ${minute}${approximate === true ? " (approx.)" : ""} · ${label(file)} :: ${label(name)} · ${(durationMs / 1000).toFixed(1)} s (${baseline === CASE_MEDIAN_BASELINE ? baseline : "recorded file duration"} ${(recordedMs / 1000).toFixed(1)} s)`;
    if (lines.length < 3 + MAX_NOTICES) {
      console.log(`::warning title=Windows test duration outlier::${escapeCommand(line)}`);
    }
    lines.push(`- ${line.replace(/[<>&]/g, "")}`);
  }
  if (outliers.length > MAX_ROWS) lines.push(`- ${outliers.length - MAX_ROWS} additional outliers`);
  if (summary) fs.appendFileSync(summary, lines.join("\n") + "\n");
}

function main(env) {
  const directory = path.join(env.RUNNER_TEMP, "windows-stall");
  if (fs.existsSync(directory)) fs.writeFileSync(path.join(directory, "stop"), "");
  const started = jobStartTime(env.T3_TEST_WINDOWS_JOB_START);
  if (started === undefined) {
    console.log("Windows diagnostics did not receive a job start timestamp.");
    return;
  }

  const outliers = readRecords(path.join(directory, "outliers.jsonl")).sort(
    (a, b) => Number(b.failed) - Number(a.failed) || a.startTime - b.startTime,
  );
  const failed = outliers
    .filter((entry) => entry.failed)
    .slice(0, MAX_NOTICES)
    .map(({ file, name, minute, approximate }) => ({
      file: label(file),
      name: label(name),
      minute,
      ...(approximate === true ? { approximate } : {}),
    }));
  if (failed.length) {
    console.log(
      `::notice title=${FAILED_OUTLIERS_TITLE}::${escapeCommand(JSON.stringify(failed))}`,
    );
  }
  publishOutliers(outliers, env.GITHUB_STEP_SUMMARY);
  const samples = readRecords(path.join(directory, "samples.jsonl"));
  const window = selectStallSamples(samples, outliers, started);
  // The variable's own text never reaches the log: any start but GitHub's is approximate.
  const clock =
    env.T3_WINDOWS_DIAGNOSTICS_CLOCK === EXACT_ORIGIN ? EXACT_ORIGIN : "approximate job start";
  console.log(
    `Windows stall sampler · ${outliers.length ? "job minutes 3–10 and duration outlier windows" : "job minutes 3–10"} · ${clock}`,
  );
  if (fs.existsSync(path.join(directory, "sampler-error.txt"))) {
    console.log("Process sampling stopped after a Windows counter or file error.");
  }
  if (!window.length) {
    console.log(`No samples in the window (${samples.length} collected).`);
    return;
  }
  // Favor the biggest clock jumps while limiting the HTML/log footprint of unusually long tests.
  const selected =
    window.length <= MAX_ROWS
      ? window
      : window
          .toSorted((a, b) => b.wallGapMs - a.wallGapMs)
          .slice(0, MAX_ROWS)
          .sort((a, b) => a.at - b.at);
  if (window.length > selected.length)
    console.log(`Showing ${selected.length} of ${window.length} samples.`);
  console.log(
    "UTC | min | wall/monotonic/query ms | CPU (per core) | process read/write KiB/s | physical disk KiB/s | new processes",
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
      ].join(" | "),
    );
  }
}

try {
  main(process.env);
} catch {
  console.log("Windows diagnostics report could not be completed.");
}
