const assert = require("node:assert/strict");
const { execFile, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");

test("the report waits for the sampler to flush and can stop it without the TypeScript helper", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-stop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "windows-stall");
  fs.mkdirSync(directory);
  const report = path.join(__dirname, "windows-stall-report.cjs");
  const options = {
    env: { ...process.env, RUNNER_TEMP: root, T3_CI_WINDOWS_JOB_START: "100000" },
    timeout: 15_000,
  };
  fs.writeFileSync(path.join(directory, "started"), "");
  const stop = path.join(directory, "stop");
  const watcher = fs.watch(directory, () => {
    if (!fs.existsSync(stop)) return;
    watcher.close();
    fs.writeFileSync(
      path.join(directory, "samples.jsonl"),
      JSON.stringify({ at: 100001, wallGapMs: 1, freePhysicalKiB: 1024 }),
    );
    fs.writeFileSync(path.join(directory, "done"), "");
  });
  t.after(() => watcher.close());
  const { stdout } = await promisify(execFile)(process.execPath, [report], options);
  assert.match(stdout, /Lowest free physical 1 MiB/);
  fs.rmSync(stop);
  const isolated = path.join(directory, "report.cjs");
  fs.copyFileSync(report, isolated);
  const missingHelper = await promisify(execFile)(process.execPath, [isolated], options);
  assert.match(missingHelper.stdout, /report could not be completed/);
  assert.equal(fs.existsSync(stop), true);
});

test("the Windows report keeps launch delays in the boot window and memory lows across the job", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-boot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "windows-stall");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "done"), "");
  const boot = Date.UTC(2026, 11, 11, 17);
  const sample = (minute, extra = {}) => ({
    at: boot + minute * 60_000,
    wallGapMs: 5000,
    clockGapMs: 5000,
    queryMs: 50,
    cpu: [],
    io: [],
    started: [],
    startedCount: 0,
    ...extra,
  });
  const rows = [
    { at: boot + 3 * 60_000, wallGapMs: 99_000, queryMs: 1, clockGapMs: 1 },
    sample(3, { wallGapMs: 2000, launchMs: 26000, cpu: ["launch-delay"] }),
    ...Array.from({ length: 120 }, (_, i) => sample(4 + i / 20)),
    sample(12, {
      cpu: ["late-stall"],
      wallGapMs: 30000,
      freePhysicalKiB: 102400,
      freeVirtualKiB: 204800,
    }),
    sample(14, {
      cpu: ["outside-job"],
      wallGapMs: 35000,
      freePhysicalKiB: 307200,
      freeVirtualKiB: 51200,
    }),
  ];
  fs.writeFileSync(
    path.join(directory, "samples.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n"),
  );
  const output = execFileSync(
    process.execPath,
    [path.join(__dirname, "windows-stall-report.cjs")],
    {
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        T3_CI_WINDOWS_JOB_START: String(boot + 120000),
        T3_CI_WINDOWS_BOOT: String(boot),
      },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.match(output, /late-stall/);
  assert.match(output, /boot minute 3 through job minute 10/);
  assert.match(output, /launch-delay.*26000/);
  assert.doesNotMatch(output, /outside-job/);
  assert.match(output, /physical 100 MiB at job minute 10/);
  assert.match(output, /commit 50 MiB at job minute 12/);
});

test("the sample cap keeps a late launch spike and spans tied rows in a late-starting job", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-cap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "windows-stall");
  fs.mkdirSync(directory);
  const boot = Date.UTC(2026, 11, 11, 17);
  const job = boot + 16.5 * 60_000;
  const rows = Array.from({ length: 133 }, (_, index) => ({
    at: job + (index + 1) * 5000,
    wallGapMs: 5000,
    clockGapMs: 5000,
    queryMs: 10,
    launchMs: index === 128 ? 21000 : 2,
    cpu: [],
    io: [],
    started: [],
  }));
  fs.writeFileSync(
    path.join(directory, "samples.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n"),
  );
  const output = execFileSync(
    process.execPath,
    [path.join(__dirname, "windows-stall-report.cjs")],
    {
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        T3_CI_WINDOWS_JOB_START: String(job),
        T3_CI_WINDOWS_BOOT: String(boot),
      },
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.match(output, /Showing 120 of 132 samples/);
  const times = output
    .split(/\r?\n/)
    .filter((line) => /^2026-/.test(line))
    .map((line) => Date.parse(line.split(" | ")[0]));
  assert.equal(times.length, 120);
  assert.deepEqual(
    times,
    times.toSorted((a, b) => a - b),
  );
  assert.equal(times[0], rows[0].at);
  assert.ok(times.includes(rows[128].at));
  assert.equal(times.at(-1), rows[131].at);
});

function coverageReport(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-coverage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "windows-stall");
  fs.mkdirSync(directory);
  return (misses, records) => {
    fs.writeFileSync(
      path.join(root, "check-metrics.json"),
      JSON.stringify({ testCache: { hits: 2, misses } }),
    );
    fs.writeFileSync(
      path.join(directory, "attempts.jsonl"),
      records.map((row) => JSON.stringify(row)).join("\n"),
    );
    return execFileSync(process.execPath, [path.join(__dirname, "windows-stall-report.cjs")], {
      env: { ...process.env, RUNNER_TEMP: root, T3_CI_WINDOWS_JOB_START: "100000" },
      encoding: "utf8",
      timeout: 15000,
    });
  };
}

const warning = /::warning.*Windows test coverage/;
const timed = {
  version: 1,
  group: "test-cache:" + "a".repeat(64),
  attempt: 1,
  selected: 3,
  discovered: 3,
  excluded: 0,
  observed: 3,
  unstarted: 0,
  outcome: "passed",
};

test("fully excluded groups need no timings but count as reported", (t) => {
  const run = coverageReport(t);
  const excluded = { ...timed, discovered: 0, excluded: 3, observed: 0 };
  assert.doesNotMatch(run(1, [excluded]), warning);
  const partial = run(2, [excluded]);
  assert.match(partial, /evidence for only 1 of 2 executed groups/);
  assert.doesNotMatch(partial, /No test timings/);
  assert.match(run(1, [{ ...excluded, excluded: 0, outcome: "failed" }]), warning);
});

test("duplicate attempts cannot cover a missing group or mask one without timings", (t) => {
  const run = coverageReport(t);
  const other = { ...timed, group: "test-cache:" + "b".repeat(64) };
  assert.match(run(2, [timed, timed]), /evidence for only 1 of 2 executed groups/);
  const warnings = run(2, [timed, { ...other, observed: 0 }])
    .split(/\r?\n/)
    .filter((line) => warning.test(line));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /No test timings were recorded/);
  assert.ok(warnings[0].includes(other.group));
  assert.ok(!warnings[0].includes(timed.group));
  assert.doesNotMatch(run(2, [timed, other]), warning);
  assert.doesNotMatch(
    run(1, [timed, { ...other, group: "private-data" }]),
    /private-data|::warning/,
  );
});

test("only executed Windows groups need evidence and a retry keeps the original startup failure", (t) => {
  const run = coverageReport(t);
  assert.doesNotMatch(run(0, []), warning);
  assert.match(run(1, []), warning);
  const attempt = {
    version: 1,
    group: timed.group,
    attempt: 1,
    selected: 3,
    discovered: 2,
    excluded: 1,
    observed: 0,
    unstarted: 2,
    outcome: "worker-start-failed",
  };
  assert.match(run(1, [attempt]), warning);
  const retry = {
    ...attempt,
    attempt: 2,
    selected: 2,
    excluded: 0,
    observed: 2,
    unstarted: 0,
    outcome: "passed",
  };
  const output = run(1, [
    null,
    { ...attempt, stderr: "private-data" },
    { ...attempt, version: 2 },
    { ...retry, outcome: "private-data" },
    retry,
  ]);
  assert.doesNotMatch(output, /private-data|could not be completed|::warning/);
  const attempts = output
    .split(/\r?\n/)
    .filter((line) => line.startsWith("Windows test attempt "))
    .map((line) => JSON.parse(line.slice("Windows test attempt ".length)));
  assert.deepEqual(attempts, [attempt, retry]);
  assert.match(run(2, [attempt, retry]), /evidence for only 1 of 2 executed groups/);
  assert.match(run(1, [retry]), warning);
});

test("the report shows slow exits and a stopped launch probe outside the visible window", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-launch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "windows-stall");
  fs.mkdirSync(directory);
  const sample = {
    at: 300000,
    wallGapMs: 5000,
    clockGapMs: 5000,
    queryMs: 1,
    started: [],
    cpu: [],
    io: [],
  };
  fs.writeFileSync(
    path.join(directory, "samples.jsonl"),
    [
      { ...sample, launchMs: 81, launchStatus: "timeout" },
      { ...sample, launchMs: 15, launchStatus: "nonzero" },
      { ...sample, launchMs: 4, launchStatus: "private-data" },
      { ...sample, at: 2000000, launchStatus: "disabled" },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  const output = execFileSync(
    process.execPath,
    [path.join(__dirname, "windows-stall-report.cjs")],
    {
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        T3_CI_WINDOWS_JOB_START: "100000",
        T3_CI_WINDOWS_BOOT: "",
      },
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.match(output, /81 \(exit timeout\)/);
  assert.match(output, /15 \(nonzero exit\)/);
  assert.match(output, /Launch probe stopped/);
  assert.doesNotMatch(output, /private-data/);
});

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
      durationMs: index === 1 ? 61_000 : 20_000,
      timeoutMs: index === 1 ? null : 60000,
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
        T3_CI_WINDOWS_BOOT: "",
        T3_CI_WINDOWS_JOB_START: String(started),
        T3_WINDOWS_DIAGNOSTICS_CLOCK: "fixture clock",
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
  assert.match(warnings[1], /61\.0 s \(60 s fallback\)/);
  assert.match(output, /job minutes 3–10 and duration outlier windows · fixture clock/);
  assert.match(output, /Showing 120 of 121 samples/);
  const rows = lines.filter((line) => /^2026-.*Z \| /.test(line));
  assert.equal(rows.length, 120);
  assert.match(rows[0], /default-1 \|/);
  assert.match(rows[1], /102\/102\/10 \| unavailable \| unavailable/);
  assert.match(rows.at(-1), /50000\/50000\/10 \| across-outlier/);
  assert.doesNotMatch(output, /default-0 \||outside-window/);
  const markdown = fs.readFileSync(summary, "utf8");
  assert.match(markdown, /### Windows test duration warnings/);
  assert.match(markdown, /Job minute 15.*finished 100% ::error::text.*20\.0 s \(timeout 60\.0 s\)/);
  assert.equal(markdown.match(/^- Job minute /gm).length, 120);
  assert.match(markdown, /- 2 additional outliers/);
});
