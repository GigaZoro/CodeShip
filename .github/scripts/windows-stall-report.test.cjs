const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

test("the report publishes bounded diagnostics from the default and outlier windows", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-report-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "windows-stall");
  fs.mkdirSync(directory);
  const summary = path.join(root, "summary.md");
  const started = Date.UTC(2026, 11, 11, 17);
  const minute = 60_000;
  const writeRecords = (file, rows) =>
    fs.writeFileSync(path.join(directory, file), rows.map((row) => JSON.stringify(row)).join("\n"));
  writeRecords(
    "outliers.jsonl",
    Array.from({ length: 122 }, (_, index) => ({
      file: "apps/server/src/Slow.test.ts",
      name: index === 0 ? "finished 100%\n::error::text" : `Test ${index}`,
      failed: index < 10,
      startTime: started + 15 * minute,
      durationMs: 20_000,
      recordedMs: 1000,
      minute: 15,
    })),
  );
  const sample = (at, wallGapMs, name, extra = {}) => ({
    at,
    wallGapMs,
    clockGapMs: wallGapMs,
    queryMs: 10,
    disk: 4,
    cpu: [name],
    io: [],
    started: [],
    startedCount: 0,
    ...extra,
  });
  const earliest = started + 3 * minute;
  writeRecords("samples.jsonl", [
    ...Array.from({ length: 120 }, (_, index) =>
      sample(earliest + index * 1000, 100 + index, `default-${index}`, {
        processCountersMissing: index === 2,
      }),
    ),
    sample(started + 15 * minute + 45_000, 50_000, "across-outlier"),
    sample(started + 25 * minute, 55_000, "outside-window"),
  ]);

  const output = execFileSync(
    process.execPath,
    [path.join(__dirname, "windows-stall-report.cjs")],
    {
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        GITHUB_STEP_SUMMARY: summary,
        T3_TEST_WINDOWS_JOB_START: String(started),
        T3_WINDOWS_DIAGNOSTICS_CLOCK: "GitHub job started_at",
      },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.equal(fs.readFileSync(path.join(directory, "stop"), "utf8"), "");
  const lines = output.trimEnd().split(/\r?\n/);
  const notice = lines.filter((line) =>
    line.startsWith("::notice title=Windows failed test outliers::"),
  );
  assert.equal(notice.length, 1);
  const failed = JSON.parse(notice[0].split("outliers::")[1]);
  assert.equal(failed.length, 8);
  assert.equal(failed[0].name, "finished 100%25 ::error::text");
  const warnings = lines.filter((line) =>
    line.startsWith("::warning title=Windows test duration outlier::"),
  );
  assert.equal(warnings.length, 8);
  assert.match(warnings[0], /100%25 ::error::text/);
  assert.match(output, /job minutes 3–10 and duration outlier windows · GitHub job started_at/);
  assert.match(output, /Showing 120 of 121 samples/);
  const rows = lines.filter((line) => /^2026-.*Z \| /.test(line));
  assert.equal(rows.length, 120);
  assert.match(rows[0], /default-1 \|/);
  assert.match(rows[1], /102\/102\/10 \| unavailable \| unavailable/);
  assert.match(rows.at(-1), /50000\/50000\/10 \| across-outlier/);
  assert.doesNotMatch(output, /default-0 \||outside-window/);
  const markdown = fs.readFileSync(summary, "utf8");
  assert.match(markdown, /### Windows test duration warnings/);
  assert.match(
    markdown,
    /Job minute 15.*finished 100% ::error::text.*20\.0 s \(recorded file duration 1\.0 s\)/,
  );
  assert.equal(markdown.match(/^- Job minute /gm).length, 120);
  assert.match(markdown, /- 2 additional outliers/);
});

test("the report prints only a known clock description and reads a blank job start as missing", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-report-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "windows-stall"));
  const started = String(Date.UTC(2026, 11, 11, 17));
  const firstLine = (env) =>
    execFileSync(process.execPath, [path.join(__dirname, "windows-stall-report.cjs")], {
      env: { ...process.env, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: "", ...env },
      encoding: "utf8",
      timeout: 15_000,
    }).split("\n")[0];

  assert.deepEqual(
    [
      { T3_TEST_WINDOWS_JOB_START: started, T3_WINDOWS_DIAGNOSTICS_CLOCK: "GitHub job started_at" },
      { T3_TEST_WINDOWS_JOB_START: started, T3_WINDOWS_DIAGNOSTICS_CLOCK: "Error: SECRET clock" },
      { T3_TEST_WINDOWS_JOB_START: " ", T3_WINDOWS_DIAGNOSTICS_CLOCK: "GitHub job started_at" },
    ].map(firstLine),
    [
      "Windows stall sampler · job minutes 3–10 · GitHub job started_at",
      "Windows stall sampler · job minutes 3–10 · approximate job start",
      "Windows diagnostics did not receive a job start timestamp.",
    ],
  );
});
