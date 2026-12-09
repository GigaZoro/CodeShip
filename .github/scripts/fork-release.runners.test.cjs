const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  macosRecoveryCommand,
  macosRunnerFailure,
  recoverMacosRun,
  selectMacosRunner,
  selectMacosRunners,
  selectMacosSignRunner,
} = require("./fork-release.cjs");

const repository = "Example/Fork";
const defaultBranch = "main";
const tag = "v2026.1124.3";
const sha = "b".repeat(40);
const time = "2026-11-24T08:23:12Z";
const now = Date.parse(time);
const marked = {
  tag_name: tag,
  target_commitish: sha,
  published_at: time,
  body: "Notes\r\n\r\n<!-- codeship-publisher-run: 42 -->\r\n",
};
const run = {
  id: 42,
  event: "push",
  path: ".github/workflows/release-fork.yml",
  head_branch: defaultBranch,
  head_sha: sha,
  repository: { full_name: repository },
  head_repository: { full_name: repository },
};
const bundle = { name: "js-bundle", expired: false, expires_at: "2026-11-27T12:00:00Z" };
const firstMac = {
  ...run,
  id: 502,
  event: "workflow_dispatch",
  path: ".github/workflows/release-fork-macos.yml",
  head_branch: tag,
  display_title: `Release (fork) macOS ${tag}`,
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
};
const asking = { ...firstMac, status: "in_progress", conclusion: null };
const releasePath = `releases/tags/${tag}`;
const macRunsPath = `actions/workflows/release-fork-macos.yml/runs?event=workflow_dispatch&head_sha=${sha}&per_page=100&page=1`;
const jobsPath = (id) => `actions/runs/${id}/jobs?filter=all&per_page=100&page=`;
const artifact = (id, name) => `actions/runs/${id}/artifacts?name=${name}&per_page=100&page=1`;
const page = (field, items) => ({ total_count: items.length, [field]: items });
const ready = (id, name) => ({ [artifact(id, name)]: page("artifacts", [{ ...bundle, name }]) });
const missing = (id, name) => ({ [artifact(id, name)]: page("artifacts", []) });
const ok = (name) => ({ name, conclusion: "success" });
const publisherDownload = "Download JS bundle from publisher 42";
const preflight = (steps = []) => ({
  id: 101,
  run_attempt: 1,
  name: "Preflight",
  conclusion: "success",
  steps: [ok(publisherDownload), ok("Upload JS bundle"), ...steps],
});
const noRunner = {
  id: 104,
  name: "metadata_mac / build",
  conclusion: "cancelled",
  runner_id: 0,
  steps: [],
};
const failedBuild = { id: 102, name: "Desktop macOS arm64 / Build", conclusion: "failure" };

const recovery = ({
  runs = [firstMac],
  jobs = [preflight(), failedBuild],
  responses,
  fromRun = false,
  currentAttempt = runs[0]?.run_attempt,
  currentRunId = String(runs[0]?.id),
  currentJobs = jobs,
} = {}) => {
  const apiInputs = {
    [releasePath]: marked,
    "actions/runs/42": run,
    [macRunsPath]: page("workflow_runs", runs),
    [jobsPath(502) + "1"]: page("jobs", jobs),
    [`actions/runs/${currentRunId}/attempts/${currentAttempt}/jobs?per_page=100`]: {
      jobs: currentJobs,
    },
    ...responses,
  };
  return recoverMacosRun(tag, sha, {
    repository,
    defaultBranch,
    now,
    readLog: () => "",
    publishedAt: now - 600_001,
    ...(fromRun ? { currentRunId, currentAttempt } : {}),
    api: (endpoint) => {
      const path = endpoint.replace(`repos/${repository}/`, "");
      assert.ok(Object.hasOwn(apiInputs, path), `Unexpected API request ${path}`);
      return apiInputs[path];
    },
  });
};

test("a newly published version rotates through all three ARM64 pools after an older tag misses its runner", () => {
  const older = {
    ...firstMac,
    head_branch: "v2026.1124.2",
    display_title: "Release (fork) macOS v2026.1124.2",
  };
  const ignored = { ...older, id: 503, conclusion: "cancelled" };
  const job = { ...noRunner, labels: ["macos-26"] };
  const select = (jobs) =>
    selectMacosRunner("auto", {
      repository,
      api: (url) => {
        if (url.includes("/workflows/")) return page("workflow_runs", [ignored, older]);
        if (url.includes("/503/")) return page("jobs", []);
        assert.match(url, /\/502\/attempts\/1\/jobs/);
        return page("jobs", jobs);
      },
    });
  assert.equal(select([job]), "macos-15");
  assert.equal(select([{ ...job, labels: ["macos-15"] }]), "xcode-27");
  assert.equal(select([{ ...job, labels: ["xcode-27"] }]), "macos-26");
  assert.equal(select([{ ...job, runner_id: 3, steps: [ok("Build")] }]), "macos-26");
  assert.equal(select([{ ...job, runner_id: 3, labels: ["macos-15"] }]), "macos-15");
  assert.equal(select([{ ...job, runner_id: 3, labels: ["xcode-27"] }]), "xcode-27");
  assert.equal(selectMacosRunner("macos-26", { repository, api: () => assert.fail() }), "macos-26");
  assert.equal(selectMacosRunner("xcode-27", { repository, api: () => assert.fail() }), "xcode-27");
});

test("macOS signing runner selection stays Intel-first off the ARM64 pool and rotates across failures", () => {
  const older = {
    ...firstMac,
    head_branch: "v2026.1124.2",
    display_title: "Release (fork) macOS v2026.1124.2",
  };
  const newPreflight = preflight([
    ok("Identify the published tag and runner"),
    ok("Select hosted macOS runners"),
    ok("Select build stage"),
  ]);
  const signJob = (fields) => ({
    ...noRunner,
    name: "Desktop macOS arm64 / Sign macOS arm64",
    labels: ["macos-26-intel"],
    ...fields,
  });
  const buildJob = (fields) => ({
    ...noRunner,
    name: "Desktop macOS arm64 / Build macOS arm64",
    labels: ["macos-15"],
    runner_id: 3,
    conclusion: "success",
    steps: [ok("Upload staged build output")],
    ...fields,
  });
  const selectBoth = (runsWithJobs, requestedRunner = "auto", requestedSignRunner = "auto") =>
    selectMacosRunners(requestedRunner, requestedSignRunner, {
      repository,
      api: (url) => {
        if (url.includes("/workflows/")) {
          return page(
            "workflow_runs",
            runsWithJobs.map(([r]) => r),
          );
        }
        for (const [r, jobs] of runsWithJobs) {
          if (url.includes(`/${r.id}/attempts/${r.run_attempt}/jobs`)) return page("jobs", jobs);
        }
        assert.fail(`Unexpected API request ${url}`);
      },
    });

  assert.deepEqual(selectBoth([]), { runner: "macos-26", signRunner: "macos-26-intel" });

  for (const [missedLabel, expectedSign] of [
    ["macos-26-intel", "macos-15-intel"],
    ["macos-15-intel", "macos-26"],
    ["macos-26", "macos-15"],
    ["macos-15", "xcode-27"],
    ["xcode-27", "macos-26-intel"],
  ]) {
    assert.equal(
      selectBoth([[older, [newPreflight, buildJob(), signJob({ labels: [missedLabel] })]]])
        .signRunner,
      expectedSign,
      missedLabel,
    );
  }

  // An Intel signing miss keeps the working ARM64 runner unchanged.
  assert.deepEqual(
    selectBoth([[older, [newPreflight, buildJob({ labels: ["macos-15"] }), signJob()]]]),
    { runner: "macos-15", signRunner: "macos-15-intel" },
  );

  // A working Intel signing runner stays sticky; a temporary ARM64 fallback returns to Intel next release.
  assert.equal(
    selectBoth([
      [
        older,
        [
          newPreflight,
          buildJob(),
          signJob({
            labels: ["macos-15-intel"],
            runner_id: 9,
            conclusion: "success",
            steps: [ok("Sign")],
          }),
        ],
      ],
    ]).signRunner,
    "macos-15-intel",
  );
  assert.equal(
    selectBoth([
      [
        older,
        [
          newPreflight,
          buildJob(),
          signJob({
            labels: ["macos-26"],
            runner_id: 9,
            conclusion: "success",
            steps: [ok("Sign")],
          }),
        ],
      ],
    ]).signRunner,
    "macos-26-intel",
  );

  // A pre-sign_runner legacy run whose Sign missed an ARM64 runner never pushes new tags off Intel.
  assert.deepEqual(
    selectBoth([[older, [preflight(), buildJob(), signJob({ labels: ["macos-15"] })]]]),
    { runner: "xcode-27", signRunner: "macos-26-intel" },
  );

  // When the latest run missed Build (Sign skipped), signRunner inherits the previous run's Intel pool.
  const newest = {
    ...older,
    id: 503,
    head_branch: "v2026.1124.3",
    display_title: "Release (fork) macOS v2026.1124.3",
  };
  assert.deepEqual(
    selectBoth([
      [
        newest,
        [
          newPreflight,
          buildJob({ labels: ["macos-15"], runner_id: 0, conclusion: "cancelled", steps: [] }),
          signJob({ labels: ["macos-26-intel"], conclusion: "skipped", steps: [] }),
        ],
      ],
      [
        older,
        [
          newPreflight,
          buildJob(),
          signJob({
            labels: ["macos-15-intel"],
            runner_id: 9,
            conclusion: "success",
            steps: [ok("Sign")],
          }),
        ],
      ],
    ]),
    { runner: "xcode-27", signRunner: "macos-15-intel" },
  );

  assert.equal(
    selectMacosSignRunner("macos-15-intel", { repository, api: () => assert.fail() }),
    "macos-15-intel",
  );
});

test("a missed ARM64 pool falls back to the pool that recently served a job before rotating on", () => {
  const job = (label, served) => ({
    ...noRunner,
    name: "Desktop macOS arm64 / Build macOS arm64",
    labels: [label],
    ...(served ? { runner_id: 7, conclusion: "success", steps: [ok("Build")] } : {}),
  });
  const tagRun = (id, name) => ({
    ...firstMac,
    id,
    head_branch: name,
    display_title: `Release (fork) macOS ${name}`,
  });
  const latest = tagRun(504, "v2026.1124.4");
  const older = tagRun(503, "v2026.1124.3");
  const selected = selectMacosRunners("auto", "macos-26-intel", {
    repository,
    api: (url) => {
      if (url.includes("/workflows/")) return page("workflow_runs", [latest, older]);
      if (url.includes("/504/")) return page("jobs", [job("macos-26", false)]);
      if (url.includes("/503/")) return page("jobs", [job("xcode-27", true)]);
      assert.fail(`Unexpected API request ${url}`);
    },
  });
  assert.equal(selected.runner, "xcode-27");
});

test("a missed ARM64 pool rotates to the pool never seen missing, not to one that just missed", () => {
  const job = (label, served) => ({
    ...noRunner,
    name: "Desktop macOS arm64 / Build macOS arm64",
    labels: [label],
    ...(served ? { runner_id: 7, conclusion: "success", steps: [ok("Build")] } : {}),
  });
  const tagRun = (id, name) => ({
    ...firstMac,
    id,
    head_branch: name,
    display_title: `Release (fork) macOS ${name}`,
  });
  const jobsByRun = {
    504: [job("xcode-27", false)],
    503: [job("macos-26", false)],
    502: [job("xcode-27", true)],
  };
  const select = (ids) =>
    selectMacosRunners("auto", "macos-26-intel", {
      repository,
      api: (url) => {
        if (url.includes("/workflows/")) {
          return page(
            "workflow_runs",
            ids.map((id) => tagRun(id, `v2026.1124.${id - 500}`)),
          );
        }
        const id = /\/runs\/(\d+)\//.exec(url)?.[1];
        if (jobsByRun[id]) return page("jobs", jobsByRun[id]);
        assert.fail(`Unexpected API request ${url}`);
      },
    }).runner;
  // xcode-27 served two hours ago but missed since; macos-15 was never seen missing.
  assert.equal(select([504, 503, 502]), "macos-15");
  // With every other pool seen missing, the one that missed longest ago is tried.
  jobsByRun[502] = [job("macos-15", false)];
  assert.equal(select([504, 503, 502]), "macos-15");
  jobsByRun[501] = [job("macos-15", false)];
  jobsByRun[502] = [job("macos-15", false)];
  jobsByRun[504] = [job("xcode-27", false)];
  jobsByRun[503] = [job("macos-26", false)];
  assert.equal(select([504, 503, 502]), "macos-15");
});

test("macosRunnerFailure reports unavailable ARM64 and Intel runner images", () => {
  for (const label of ["macos-26", "macos-15", "xcode-27", "macos-26-intel", "macos-15-intel"]) {
    assert.match(
      macosRunnerFailure([
        { ...noRunner, labels: [label] },
        { ...failedBuild, runner_id: 38 },
      ]),
      new RegExp(`${label}.*no hosted runner`, "i"),
    );
  }
  assert.equal(
    macosRunnerFailure([{ ...noRunner, labels: ["macos-26-intel"], conclusion: "skipped" }]),
    undefined,
  );
  assert.equal(
    macosRunnerFailure([{ ...noRunner, labels: ["xcode-27"], runner_id: 3 }]),
    undefined,
  );
});

test("tags with independent signing runners rotate sign_runner on Sign misses and 3-pool ARM64 on Build/Verify misses", () => {
  const splitPreflight = preflight([
    ok("Identify the published tag and runner"),
    ok("Select hosted macOS runners"),
    ok("Select build stage"),
  ]);
  const built = {
    ...failedBuild,
    name: "Desktop macOS arm64 / Build macOS arm64",
    conclusion: "success",
    steps: [ok("Upload staged build output")],
    labels: ["macos-15"],
  };
  const missedSignIntel = {
    ...noRunner,
    name: "Desktop macOS arm64 / Sign macOS arm64",
    labels: ["macos-26-intel"],
  };
  const stageResponses = {
    ...missing(42, "js-bundle"),
    ...ready(502, "desktop-stage-mac-arm64"),
  };

  // 2026-12-08 recurrence: Build succeeds on ARM64, Sign misses -> switch sign_runner only.
  assert.deepEqual(
    recovery({
      runs: [asking],
      fromRun: true,
      currentJobs: [splitPreflight, built, missedSignIntel],
      responses: stageResponses,
    }),
    { action: "dispatch", id: 42, signRunner: "macos-15-intel" },
  );
  assert.deepEqual(
    recovery({ jobs: [splitPreflight, built, missedSignIntel], responses: stageResponses }),
    { action: "dispatch", id: 42, signRunner: "macos-15-intel" },
  );

  // If both Intel pools miss, Sign falls back to ARM64 while still resuming at Sign.
  assert.deepEqual(
    recovery({
      runs: [asking],
      fromRun: true,
      currentJobs: [splitPreflight, built, { ...missedSignIntel, labels: ["macos-15-intel"] }],
      responses: stageResponses,
    }),
    { action: "dispatch", id: 42, signRunner: "macos-26" },
  );

  // Verify missing macos-15 rotates ARM64 to xcode-27 without overriding sign_runner.
  const missedVerify = { ...noRunner, name: "Desktop macOS arm64 / Verify", labels: ["macos-15"] };
  const signed = {
    ...failedBuild,
    name: "Desktop macOS arm64 / Sign macOS arm64",
    conclusion: "success",
    steps: [ok("Upload build artifacts")],
    labels: ["macos-26-intel"],
  };
  const verifyResponses = { ...missing(42, "js-bundle"), ...ready(502, "desktop-mac-arm64") };
  assert.deepEqual(
    recovery({
      runs: [asking],
      fromRun: true,
      currentJobs: [splitPreflight, built, signed, missedVerify],
      responses: verifyResponses,
    }),
    { action: "dispatch", id: 42, runner: "xcode-27" },
  );
  assert.deepEqual(
    recovery({
      jobs: [splitPreflight, built, signed, missedVerify],
      responses: verifyResponses,
    }),
    { action: "dispatch", id: 42, runner: "xcode-27" },
  );

  // Older tags without Select hosted macOS runners never receive xcode-27 or sign_runner.
  const preSplitPreflight = preflight([
    ok("Identify the published tag and runner"),
    ok("Select build stage"),
  ]);
  assert.deepEqual(
    recovery({
      jobs: [
        preSplitPreflight,
        { ...noRunner, name: "Desktop macOS arm64 / Build macOS arm64", labels: ["macos-15"] },
      ],
      responses: ready(42, "js-bundle"),
    }),
    { action: "dispatch", id: 42, runner: "macos-26" },
  );

  assert.deepEqual(
    macosRecoveryCommand(
      { action: "dispatch", id: 42, tag, signRunner: "macos-15-intel" },
      repository,
    ).slice(-2),
    ["-f", "sign_runner=macos-15-intel"],
  );
});
