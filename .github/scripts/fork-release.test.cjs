const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  macosBundleRun,
  macosFailureStreak,
  macosRecoveryCommand,
  macosStagePlan,
  selectMacosRunner,
  macosRunnerFailure,
  recoverLatestMacos,
  recoverMacosRun,
} = require("./fork-release.cjs");

const repository = "Example/Fork";
const defaultBranch = "main";
const tag = "v2026.1124.3";
const sha = "b".repeat(40);
const time = "2026-11-24T08:23:12Z";
const now = Date.parse(time);
const release = { tag_name: tag, target_commitish: sha, published_at: time, body: "Notes" };
const marked = { ...release, body: "Notes\r\n\r\n<!-- codeship-publisher-run: 42 -->\r\n" };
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
const publication = {
  name: "Publish GitHub Release",
  steps: [
    {
      name: "Publish release",
      conclusion: "success",
      started_at: "2026-11-24T08:22:48Z",
      completed_at: time,
    },
  ],
};
const releasePath = `releases/tags/${tag}`;
const runPath = `actions/workflows/release-fork.yml/runs?branch=main&head_sha=${sha}&per_page=100&page=`;
const jobsPath = (id) => `actions/runs/${id}/jobs?filter=all&per_page=100&page=`;
const artifactsPath = (id) => `actions/runs/${id}/artifacts?name=js-bundle&per_page=100&page=`;

function lookup(responses) {
  return macosBundleRun(tag, sha, {
    repository,
    defaultBranch,
    now,
    api: (endpoint) => {
      const prefix = `repos/${repository}/`;
      assert.ok(endpoint.startsWith(prefix), endpoint);
      const key = endpoint.slice(prefix.length);
      assert.ok(Object.hasOwn(responses, key), `Unexpected API request ${key}`);
      return responses[key];
    },
  });
}

test("a marked release gets its available bundle from the specified publisher", () => {
  assert.equal(
    lookup({
      [releasePath]: marked,
      "actions/runs/42": run,
      [artifactsPath(42) + "1"]: { total_count: 1, artifacts: [bundle] },
    }),
    42,
  );
});

test("a bad publisher marker or mismatched release source fails without selecting a substitute", () => {
  assert.throws(
    () => lookup({ [releasePath]: { ...marked, target_commitish: "a".repeat(40) } }),
    /does not target/,
  );
  assert.throws(
    () => lookup({ [releasePath]: { ...release, body: "<!-- codeship-publisher-run: 4a2 -->" } }),
    /invalid publisher marker/,
  );
  for (const change of [
    { id: 43 },
    { path: ".github/workflows/other.yml" },
    { head_branch: "other" },
    { head_sha: "a".repeat(40) },
    { repository: { full_name: "Other/Fork" } },
    { head_repository: { full_name: "Other/Fork" } },
    { event: "pull_request" },
  ]) {
    assert.throws(
      () => lookup({ [releasePath]: marked, "actions/runs/42": { ...run, ...change } }),
      /Marked publisher 42 is not the release workflow/,
    );
  }
});

function legacy() {
  return {
    [releasePath]: release,
    [runPath + "1"]: { total_count: 2, workflow_runs: [{ ...run, id: 41 }] },
    [runPath + "2"]: { total_count: 2, workflow_runs: [run] },
    [jobsPath(41) + "1"]: {
      total_count: 1,
      jobs: [
        {
          ...publication,
          steps: [{ ...publication.steps[0], completed_at: "2026-11-24T08:23:11Z" }],
        },
      ],
    },
    [jobsPath(42) + "1"]: { total_count: 2, jobs: [{ name: "Preflight" }] },
    [jobsPath(42) + "2"]: { total_count: 2, jobs: [publication] },
    [artifactsPath(42) + "1"]: { total_count: 1, artifacts: [bundle] },
  };
}

test("legacy releases use the successful publication step across runs, attempts and pages", () => {
  assert.equal(lookup(legacy()), 42);
});

test("an absent or ambiguous successful publication never selects a same-commit bundle", () => {
  const fixtures = legacy();
  fixtures[jobsPath(41) + "1"].jobs = [publication];
  assert.throws(() => lookup(fixtures), /Found 2 publisher runs/);
  const failedStep = {
    ...publication,
    steps: [{ ...publication.steps[0], conclusion: "failure" }],
  };
  fixtures[jobsPath(41) + "1"].jobs = [failedStep];
  fixtures[jobsPath(42) + "2"].jobs = [failedStep];
  assert.throws(() => lookup(fixtures), /Found 0 publisher runs/);
});

test("a missing or expired publisher artifact never falls back to a different producer", () => {
  for (const contents of [[], [{ ...bundle, expired: true }], [{ ...bundle, expires_at: time }]]) {
    const unavailable = { total_count: contents.length, artifacts: contents };
    for (const source of [legacy(), { [releasePath]: marked, "actions/runs/42": run }]) {
      assert.throws(
        () => lookup({ ...source, [artifactsPath(42) + "1"]: unavailable }),
        /Publisher 42.*no unique available js-bundle/,
      );
    }
  }
});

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
const macRunsPath = `actions/workflows/release-fork-macos.yml/runs?event=workflow_dispatch&head_sha=${sha}&per_page=100&page=1`;
const publisherDownload = "Download JS bundle from publisher 42";
const oldDownload = "Download the release's JS bundle";
const ok = (name) => ({ name, conclusion: "success" });
const preflight = (download) => ({
  id: 101,
  run_attempt: 1,
  name: "Preflight",
  conclusion: "success",
  steps: [ok(download), ok("Upload JS bundle")],
});
const failedBuild = { id: 102, name: "Desktop macOS arm64 / Build", conclusion: "failure" };
const failedAttach = { id: 103, name: "Attach to the release", conclusion: "failure" };
const page = (field, items) => ({ total_count: items.length, [field]: items });
const artifact = (id, name) => `actions/runs/${id}/artifacts?name=${name}&per_page=100&page=1`;
const noRunner = {
  id: 104,
  name: "metadata_mac / build",
  conclusion: "cancelled",
  runner_id: 0,
  steps: [],
};

test("a newly published version inherits the fallback after an older tag misses its runner", () => {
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
  assert.equal(select([{ ...job, runner_id: 3, steps: [ok("Build")] }]), "macos-26");
  assert.equal(select([{ ...job, runner_id: 3, labels: ["macos-15"] }]), "macos-15");
  assert.equal(selectMacosRunner("macos-26", { repository, api: () => assert.fail() }), "macos-26");
});

test("a recovery attempt reports the unavailable ARM64 image even if another job failed", () => {
  const missed = { ...noRunner, labels: ["macos-26"] };
  assert.match(
    macosRunnerFailure([missed, { ...failedBuild, runner_id: 38 }]),
    /macos-26.*no hosted runner/i,
  );
  assert.equal(macosRunnerFailure([{ ...missed, conclusion: "skipped" }]), undefined);
  assert.equal(macosRunnerFailure([{ ...missed, runner_id: 3 }]), undefined);
});
const asking = { ...firstMac, status: "in_progress", conclusion: null };
/** Recovery as the scheduled catch-up asks it, or as the failing run asks it with `fromRun`. */
const recovery = ({
  runs = [firstMac],
  jobs = [preflight(publisherDownload), failedBuild],
  responses,
  readLog = () => "",
  fromRun = false,
  currentAttempt = runs[0]?.run_attempt,
  currentRunId = String(runs[0]?.id),
  currentJobs = [
    preflight(publisherDownload),
    { ...failedBuild, runner_id: 7, steps: [ok("Build")] },
  ],
  elapsed = 600_001,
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
    readLog,
    publishedAt: now - elapsed,
    ...(fromRun ? { currentRunId, currentAttempt } : {}),
    api: (endpoint) => {
      const path = endpoint.replace(`repos/${repository}/`, "");
      assert.ok(Object.hasOwn(apiInputs, path), `Unexpected API request ${path}`);
      return apiInputs[path];
    },
  });
};
const ready = (id, name) => ({ [artifact(id, name)]: page("artifacts", [{ ...bundle, name }]) });
const missing = (id, name) => ({ [artifact(id, name)]: page("artifacts", []) });
const legacyLog = (source, changes = {}) => {
  const prefix = "Preflight\t" + (changes.step ?? oldDownload) + "\t";
  return (
    [
      "##[group]Run actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
      "with:",
      "  name: js-bundle",
      "  path: js-bundle",
      `  run-id: ${source}`,
      "  github-token: ***",
      "  repository: " + (changes.repo ?? repository),
      "##[endgroup]",
    ]
      // gh keeps the byte-order mark from the first line of a per-step log after its step label.
      .map(
        (line, index) =>
          prefix +
          (index === 0 && changes.bom !== false ? "\uFEFF" : "") +
          "2026-11-08T09:31:51.8214420Z " +
          line,
      )
      .join("\n")
  );
};

test("a legacy packaging failure reuses its bundle only when the actual download identifies the publisher", () => {
  const jobs = [preflight(oldDownload), failedBuild];
  for (const log of [
    "",
    legacyLog(41),
    legacyLog(42, { step: "other" }),
    legacyLog(42, { step: "UNKNOWN STEP" }),
    legacyLog(42, { repo: "Other/Fork" }),
  ]) {
    assert.deepEqual(
      recovery({
        jobs,
        readLog: () => log,
        responses: { ...ready(502, "js-bundle"), ...ready(42, "js-bundle") },
      }),
      {
        action: "dispatch",
        id: 42,
      },
    );
  }
  for (const bom of [true, false]) {
    assert.deepEqual(
      recovery({ jobs, readLog: () => legacyLog(42, { bom }), responses: ready(502, "js-bundle") }),
      { action: "rerun", id: 502 },
    );
  }
});

test("an attach-only rerun requires the signed artifact and a verified preflight and survives expiry of both JS bundles", () => {
  const jobs = [
    preflight(oldDownload),
    { ...failedBuild, conclusion: "success", steps: [ok("Upload build artifacts")] },
    failedAttach,
    { id: 105, name: "Recover the macOS build", conclusion: "failure" },
  ];
  assert.deepEqual(
    recovery({ jobs, readLog: () => legacyLog(42), responses: ready(502, "desktop-mac-arm64") }),
    { action: "rerun", id: 502 },
  );
  assert.throws(
    () =>
      recovery({
        jobs,
        readLog: () => legacyLog(41),
        responses: { ...ready(502, "desktop-mac-arm64"), ...missing(42, "js-bundle") },
      }),
    /No recoverable macOS artifact/,
  );
  assert.deepEqual(
    recovery({
      jobs,
      readLog: () => legacyLog(42),
      responses: { ...missing(502, "desktop-mac-arm64"), ...ready(42, "js-bundle") },
    }),
    { action: "dispatch", id: 42 },
  );
  assert.deepEqual(
    recovery({
      jobs: [...jobs, { ...preflight(publisherDownload), id: 111, conclusion: "failure" }],
      readLog: () => legacyLog(42),
      responses: ready(42, "js-bundle"),
    }),
    { action: "dispatch", id: 42 },
  );
});

test("the final scheduled attempt attaches a signed build before retrying packaging", () => {
  const runs = [firstMac, { ...firstMac, id: 501, run_attempt: 22 }];
  const olderJobs = [
    preflight(publisherDownload),
    {
      ...failedBuild,
      conclusion: "success",
      steps: [ok("Upload build artifacts")],
    },
    failedAttach,
  ];
  const responses = {
    [jobsPath(501) + "1"]: page("jobs", olderJobs),
    ...ready(502, "js-bundle"),
  };
  assert.deepEqual(
    recovery({
      runs,
      responses: { ...responses, ...ready(501, "desktop-mac-arm64") },
    }),
    { action: "rerun", id: 501 },
  );
  assert.deepEqual(
    recovery({
      runs,
      responses: { ...responses, ...missing(501, "desktop-mac-arm64") },
    }),
    { action: "rerun", id: 502 },
  );
});

test("recovery reads only the qualifying legacy log when 23 runs have finished", () => {
  const runs = Array.from({ length: 23 }, (_, i) => ({ ...firstMac, id: firstMac.id - i }));
  for (const signed of [false, true]) {
    const chosen = signed ? runs.at(-1).id : firstMac.id;
    const responses = {};
    for (const { id } of runs) {
      const jobs = [{ ...preflight(oldDownload), id }];
      if (signed && id === chosen) {
        jobs.push(
          { ...failedBuild, conclusion: "success", steps: [ok("Upload build artifacts")] },
          failedAttach,
        );
        Object.assign(responses, ready(id, "desktop-mac-arm64"));
      } else {
        jobs.push(failedBuild);
        Object.assign(responses, ready(id, "js-bundle"));
      }
      responses[jobsPath(id) + "1"] = page("jobs", jobs);
    }
    const logs = [];
    const decision = recovery({
      runs,
      responses,
      readLog: (_, job) => {
        assert.equal(job.id, chosen, "read a legacy log for a run that cannot be selected");
        logs.push(job.id);
        return legacyLog(42);
      },
    });
    assert.deepEqual(decision, { action: "rerun", id: chosen });
    assert.deepEqual(logs, [chosen]);
  }
});

test("an expired artifact never requires a legacy log download", () => {
  for (const attach of [false, true]) {
    const jobs = attach
      ? [
          preflight(oldDownload),
          { ...failedBuild, conclusion: "success", steps: [ok("Upload build artifacts")] },
          failedAttach,
        ]
      : [preflight(oldDownload), failedBuild];
    const responses = {
      ...missing(502, attach ? "desktop-mac-arm64" : "js-bundle"),
      ...ready(42, "js-bundle"),
    };
    const result = recovery({
      jobs,
      responses,
      readLog: () => assert.fail("read a log without an available artifact"),
    });
    assert.deepEqual(result, { action: "dispatch", id: 42 });
  }
});

test("immediate and scheduled recovery count every attempt and replacement for the release at both limits", () => {
  assert.throws(
    () => recovery({ runs: [{ ...firstMac, run_attempt: undefined }] }),
    /Invalid macOS recovery attempt budget/,
  );
  for (const legacySource of [false, true]) {
    const jobs = [preflight(legacySource ? oldDownload : publisherDownload), failedBuild];
    for (const count of [2, 3, 23, 24]) {
      const runs = [
        firstMac,
        {
          ...firstMac,
          id: 501,
          head_branch: "main",
          display_title: firstMac.display_title + " (branch dispatch)",
          run_attempt: count - 1,
        },
      ];
      const opts = {
        runs,
        jobs,
        responses: { ...ready(42, "js-bundle"), ...ready(502, "js-bundle") },
      };
      const scheduled = legacySource
        ? { action: "dispatch", id: 42 }
        : { action: "rerun", id: 502 };
      if (count >= 24) assert.throws(() => recovery(opts), /24-attempt limit/);
      else assert.deepEqual(recovery(opts), scheduled);
      // A run that asks is still in progress, so it cannot rerun itself: it is replaced.
      const fromRun = { ...opts, runs: [asking, runs[1]], fromRun: true };
      if (count >= 24) assert.throws(() => recovery(fromRun), /24-attempt limit/);
      else
        assert.deepEqual(
          recovery(fromRun),
          count >= 3 ? { action: "wait" } : { action: "dispatch", id: 42 },
        );
    }
  }
  const rejections = [asking, { ...firstMac, id: 501 }, { ...firstMac, id: 500 }];
  assert.deepEqual(recovery({ runs: rejections, fromRun: true }), { action: "wait" });
});

test("a pending build, superseded run or newly published release does not create another build", () => {
  assert.deepEqual(recovery({ runs: [{ ...firstMac, status: "queued" }] }), { action: "wait" });
  const pendingOther = [asking, { ...firstMac, id: 501, status: "queued" }];
  assert.deepEqual(recovery({ runs: pendingOther, fromRun: true }), { action: "wait" });
  const runs = [asking];
  assert.deepEqual(recovery({ runs, fromRun: true, currentRunId: "501" }), { action: "wait" });
  assert.deepEqual(recovery({ runs, fromRun: true, currentAttempt: 2 }), { action: "wait" });
  assert.deepEqual(recovery({ runs: [], elapsed: 599_999 }), { action: "wait" });
  assert.deepEqual(recovery({ runs: [], responses: ready(42, "js-bundle") }), {
    action: "dispatch",
    id: 42,
  });
});

test("a run GitHub gave no runner replaces itself at once, up to the attempt limit", () => {
  // GitHub starts no workflow_run run for a run GITHUB_TOKEN dispatched, so nothing else
  // hears of this failure until the schedule fires, hours later under load.
  for (const count of [1, 3, 23, 24]) {
    const runs = [{ ...asking, run_attempt: count }];
    const call = () =>
      recovery({
        runs,
        fromRun: true,
        currentJobs: [
          preflight(publisherDownload),
          noRunner,
          { name: "Recover", conclusion: null },
        ],
        responses: ready(42, "js-bundle"),
        elapsed: 0,
      });
    if (count >= 24) assert.throws(call, /24-attempt limit/);
    else assert.deepEqual(call(), { action: "dispatch", id: 42 });
  }
  // Rerunning failed jobs keeps the original run ID, even after a replacement has failed.
  assert.deepEqual(
    recovery({
      runs: [firstMac, { ...asking, id: 501, run_attempt: 2 }],
      fromRun: true,
      currentRunId: "501",
      currentAttempt: 2,
      currentJobs: [noRunner],
      responses: ready(502, "js-bundle"),
    }),
    { action: "rerun", id: 502 },
  );
  // A cancellation after acquiring a runner (for example a manual cancel) must not respawn itself.
  assert.deepEqual(
    recovery({
      runs: [asking],
      fromRun: true,
      currentJobs: [
        preflight(publisherDownload),
        { ...failedBuild, conclusion: "cancelled", runner_id: 7, steps: [ok("Build")] },
      ],
      responses: ready(42, "js-bundle"),
    }),
    { action: "wait" },
  );
});

test("runner-acquisition recovery tries the other ARM64 image instead of rerunning the same one", () => {
  for (const [runner, alternate] of [
    ["macos-26", "macos-15"],
    ["macos-15", "macos-26"],
  ]) {
    const cancelled = {
      ...noRunner,
      name: "Desktop macOS arm64 / Build macOS arm64",
      labels: [runner],
    };
    const plan = recovery({
      fromRun: true,
      runs: [asking, { ...firstMac, id: 501 }],
      currentJobs: [preflight(publisherDownload), cancelled],
      responses: {
        [jobsPath(501) + "1"]: page("jobs", [preflight(publisherDownload), cancelled]),
        ...ready(501, "js-bundle"),
        ...ready(42, "js-bundle"),
      },
    });
    assert.deepEqual(plan, { action: "dispatch", id: 42, runner: alternate });
    assert.deepEqual(macosRecoveryCommand({ ...plan, tag }, repository).slice(-2), [
      "-f",
      `runner=${alternate}`,
    ]);
  }
});

test("recovery gives each blocked downstream job one retry with its existing macOS artifact", () => {
  for (const [jobName, uploadStep, artifactNames] of [
    ["Sign macOS arm64", "Upload staged build output", ["desktop-stage-mac-arm64"]],
    ["Verify", "Upload build artifacts", ["desktop-mac-arm64"]],
  ]) {
    const copiedBundle = preflight(publisherDownload);
    const prepared = {
      ...copiedBundle,
      steps: [...copiedBundle.steps, ok("Identify the published tag and runner")],
    };
    const upstream = {
      ...failedBuild,
      conclusion: "success",
      steps: [ok(uploadStep)],
      labels: ["macos-26"],
    };
    const missed = {
      ...noRunner,
      name: `Desktop macOS arm64 / ${jobName}`,
      labels: ["macos-26"],
    };
    const jobs = [prepared, upstream, missed];
    const responses = Object.assign(
      ready(42, "js-bundle"),
      ...artifactNames.map((name) => ready(502, name)),
    );
    assert.deepEqual(recovery({ runs: [asking], fromRun: true, currentJobs: jobs, responses }), {
      action: "handoff",
      id: 502,
    });
    assert.deepEqual(recovery({ jobs, responses }), { action: "rerun", id: 502 });
    const dispatch = { action: "dispatch", id: 42, runner: "macos-15" };
    assert.deepEqual(
      recovery({ jobs, responses: { ...responses, ...missing(502, artifactNames.at(-1)) } }),
      dispatch,
    );
    // On reruns GitHub mints new higher job IDs for carried-forward upstream jobs (run 47840038434).
    const carriedUpstream = { ...upstream, id: missed.id + 20, run_attempt: 2 };
    const retriedMissed = { ...missed, id: missed.id + 10, run_attempt: 2 };
    const rerunJobs = [...jobs, carriedUpstream, retriedMissed];
    assert.deepEqual(
      recovery({
        runs: [{ ...firstMac, run_attempt: 2 }],
        jobs: rerunJobs,
        responses,
      }),
      dispatch,
    );
    assert.deepEqual(
      recovery({
        runs: [{ ...asking, run_attempt: 2 }],
        fromRun: true,
        currentAttempt: 2,
        currentJobs: [prepared, carriedUpstream, retriedMissed],
        jobs: rerunJobs,
        responses,
      }),
      dispatch,
    );
  }
});

test("tags with stage resume switch runner images immediately without discarding completed stages", () => {
  const stagePreflight = {
    ...preflight(publisherDownload),
    steps: [
      ...preflight(publisherDownload).steps,
      ok("Identify the published tag and runner"),
      ok("Select build stage"),
    ],
  };
  const built = {
    ...failedBuild,
    name: "Desktop macOS arm64 / Build macOS arm64",
    conclusion: "success",
    steps: [ok("Upload staged build output")],
    labels: ["macos-26"],
  };
  const missedSign = {
    ...noRunner,
    name: "Desktop macOS arm64 / Sign macOS arm64",
    labels: ["macos-26"],
  };
  const jobs = [stagePreflight, built, missedSign];
  const responses = { ...missing(42, "js-bundle"), ...ready(502, "desktop-stage-mac-arm64") };
  const dispatch = { action: "dispatch", id: 42, runner: "macos-15" };
  assert.deepEqual(
    recovery({ runs: [asking], fromRun: true, currentJobs: jobs, responses }),
    dispatch,
  );
  assert.deepEqual(recovery({ jobs, responses }), dispatch);

  // If a resumed verify run passes Verify and fails only Attach, recovery still reruns Attach.
  const resumedVerifyPreflight = {
    id: 101,
    run_attempt: 1,
    name: "Preflight",
    conclusion: "success",
    steps: [
      ok("Identify the published tag and runner"),
      ok("Select build stage"),
      ok("Download signed macOS build for publisher 42"),
      ok("Upload signed macOS build"),
    ],
  };
  const passedVerify = {
    id: 102,
    name: "Desktop macOS arm64 / Verify",
    conclusion: "success",
    runner_id: 9,
    steps: [ok("Launch check")],
    labels: ["macos-15"],
  };
  assert.deepEqual(
    recovery({
      jobs: [resumedVerifyPreflight, passedVerify, failedAttach],
      responses: { ...missing(42, "js-bundle"), ...ready(502, "desktop-mac-arm64") },
    }),
    { action: "rerun", id: 502 },
  );
});

test("macosStagePlan resumes the furthest verified macOS stage across runner switches", () => {
  const planFor = ({
    runs = [],
    responses = {},
    currentRunId = "999",
    readLog = () => "",
  } = {}) => {
    const apiInputs = {
      [releasePath]: marked,
      "actions/runs/42": run,
      [macRunsPath]: page("workflow_runs", runs),
      ...responses,
    };
    return macosStagePlan(tag, sha, {
      repository,
      defaultBranch,
      now,
      currentRunId,
      readLog,
      api: (endpoint) => {
        const path = endpoint.replace(`repos/${repository}/`, "");
        assert.ok(Object.hasOwn(apiInputs, path), `Unexpected API request ${path}`);
        return apiInputs[path];
      },
    });
  };
  const stagePlan = (startStage, sourceRun, artifact) => ({
    startStage,
    publisher: 42,
    sourceRun,
    artifact,
  });
  const macJob = (id, name, conclusion, step, extra = {}) => ({
    id,
    name: `Desktop macOS arm64 / ${name}`,
    conclusion,
    runner_id: 5,
    steps: step ? [{ name: step, conclusion }] : [],
    labels: ["macos-26"],
    ...extra,
  });

  assert.deepEqual(
    planFor({ responses: ready(42, "js-bundle") }),
    stagePlan("build", 42, "js-bundle"),
  );

  const run502Jobs = [
    preflight(publisherDownload),
    macJob(201, "Build macOS arm64", "success", "Upload staged build output", {
      labels: ["macos-15"],
    }),
    { ...noRunner, id: 202, name: "Desktop macOS arm64 / Sign macOS arm64", labels: ["macos-15"] },
  ];
  assert.deepEqual(
    planFor({
      runs: [firstMac],
      responses: {
        [jobsPath(502) + "1"]: page("jobs", run502Jobs),
        ...ready(502, "desktop-stage-mac-arm64"),
      },
    }),
    stagePlan("sign", 502, "desktop-stage-mac-arm64"),
  );

  // A resumed sign run that succeeded before Verify missed its runner hands off to Verify
  // even if the original js-bundle has already expired.
  const run503 = { ...firstMac, id: 503 };
  const resumedSignPreflight = {
    id: 300,
    run_attempt: 1,
    name: "Preflight",
    conclusion: "success",
    steps: [ok("Download staged macOS build for publisher 42"), ok("Upload staged macOS build")],
  };
  const signed503 = macJob(302, "Sign macOS arm64", "success", "Upload build artifacts");
  const run503Jobs = [
    resumedSignPreflight,
    { id: 301, name: "Desktop macOS arm64 / Build macOS arm64", conclusion: "skipped", steps: [] },
    signed503,
    { ...noRunner, id: 303, name: "Desktop macOS arm64 / Verify", labels: ["macos-26"] },
  ];
  assert.deepEqual(
    planFor({
      runs: [run503, firstMac],
      responses: {
        [jobsPath(503) + "1"]: page("jobs", run503Jobs),
        ...ready(503, "desktop-mac-arm64"),
      },
    }),
    stagePlan("verify", 503, "desktop-mac-arm64"),
  );

  // A real-runner Sign failure disqualifies reusing an older desktop-stage-mac-arm64.
  const failedSignOnRunner = macJob(304, "Sign macOS arm64", "failure", "Package desktop artifact");
  assert.deepEqual(
    planFor({
      runs: [run503, firstMac],
      responses: {
        [jobsPath(503) + "1"]: page("jobs", [resumedSignPreflight, failedSignOnRunner]),
        [jobsPath(502) + "1"]: page("jobs", run502Jobs),
        ...ready(42, "js-bundle"),
      },
    }),
    stagePlan("build", 42, "js-bundle"),
  );

  // A real-runner Verify failure disqualifies reusing desktop-mac-arm64, falling back to Sign
  // (reusing the newest available staged build, or falling back to an older run if expired).
  const failedVerifyOnRunner = macJob(305, "Verify", "failure", "Launch check");
  const failedVerifyJobs = page("jobs", [resumedSignPreflight, signed503, failedVerifyOnRunner]);
  assert.deepEqual(
    planFor({
      runs: [run503, firstMac],
      responses: {
        [jobsPath(503) + "1"]: failedVerifyJobs,
        ...ready(503, "desktop-stage-mac-arm64"),
      },
    }),
    stagePlan("sign", 503, "desktop-stage-mac-arm64"),
  );
  assert.deepEqual(
    planFor({
      runs: [run503, firstMac],
      responses: {
        [jobsPath(503) + "1"]: failedVerifyJobs,
        ...missing(503, "desktop-stage-mac-arm64"),
        [jobsPath(502) + "1"]: page("jobs", run502Jobs),
        ...ready(502, "desktop-stage-mac-arm64"),
      },
    }),
    stagePlan("sign", 502, "desktop-stage-mac-arm64"),
  );

  // A run whose Preflight cannot be verified against the publisher is never reused.
  assert.deepEqual(
    planFor({
      runs: [firstMac],
      responses: {
        [jobsPath(502) + "1"]: page("jobs", [preflight(oldDownload), run502Jobs[1], run502Jobs[2]]),
        ...ready(502, "desktop-stage-mac-arm64"),
        ...ready(42, "js-bundle"),
      },
    }),
    stagePlan("build", 42, "js-bundle"),
  );
});

test("scheduled recovery tries the other ARM64 image only on tags that accept the input", () => {
  const cancelled = { ...noRunner, labels: ["macos-26"] };
  const legacy = preflight(publisherDownload);
  const failover = {
    ...legacy,
    steps: [...legacy.steps, ok("Identify the published tag and runner")],
  };
  const responses = { ...ready(502, "js-bundle"), ...ready(42, "js-bundle") };
  assert.deepEqual(recovery({ jobs: [failover, cancelled], responses }), {
    action: "dispatch",
    id: 42,
    runner: "macos-15",
  });
  assert.deepEqual(recovery({ jobs: [legacy, cancelled], responses }), {
    action: "rerun",
    id: 502,
  });
  assert.deepEqual(
    recovery({
      jobs: [failover, cancelled],
      responses: { ...responses, ...missing(42, "js-bundle") },
    }),
    { action: "rerun", id: 502 },
  );
});

test("the macOS alert counts failed versions once and stops at a version that succeeded", () => {
  const build = (patch, id, fields) => {
    const version = `v2026.1124.${patch}`;
    return {
      ...firstMac,
      id,
      head_branch: version,
      display_title: `Release (fork) macOS ${version}`,
      ...fields,
    };
  };
  const runs = [
    build(9, 509, { status: "queued", conclusion: null }),
    build(8, 508, { conclusion: "cancelled" }),
    build(7, 507, {}),
    build(7, 506, { run_attempt: 3 }),
    build(6, 505, {}),
    build(5, 504, {}),
    build(4, 503, { conclusion: "success" }),
    build(3, 502, {}),
  ];
  const streak = (items) =>
    macosFailureStreak({
      repository,
      api: (url) => {
        assert.equal(
          url,
          `repos/${repository}/actions/workflows/release-fork-macos.yml/runs?event=workflow_dispatch&per_page=100`,
        );
        return page("workflow_runs", items);
      },
    });
  assert.deepEqual(
    streak(runs).map(({ id }) => id),
    [507, 505, 504],
  );
  assert.deepEqual(streak([...runs, build(7, 501, { conclusion: "success" })]), []);
  assert.deepEqual(streak(runs.filter(({ id }) => id !== 504)), []);
});

test("recovery of the latest release ends once it serves its own macOS feed", () => {
  const feed = (version) => `version: ${version}\r\npath: T3-Code-${version}-arm64.zip\r\n`;
  const latest = (assets) => ({ ...marked, assets });
  const recoverWith = (assets, asset) =>
    recoverLatestMacos({
      repository,
      defaultBranch,
      now: now + 600_001,
      readAsset: (id) => {
        assert.equal(id, 7);
        return asset;
      },
      api: (endpoint) => {
        const path = endpoint.replace(`repos/${repository}/`, "");
        if (path === "releases/latest") return latest(assets);
        if (path === macRunsPath) return page("workflow_runs", []);
        if (path === releasePath) return marked;
        if (path === "actions/runs/42") return run;
        if (path === artifact(42, "js-bundle")) return page("artifacts", [bundle]);
        assert.fail(`Unexpected API request ${path}`);
      },
    });
  const macFeed = [{ id: 7, name: "latest-mac.yml" }];
  assert.deepEqual(recoverWith(macFeed, feed("2026.1124.3")), { action: "done", tag });
  // A release carries the previous release's feed until its own build attaches.
  const replacement = { action: "dispatch", id: 42, tag };
  assert.deepEqual(recoverWith(macFeed, feed("2026.1124.2")), replacement);
  assert.deepEqual(recoverWith([]), replacement);
});

test("a recovery plan dispatches the macOS build from the release tag or reruns failed jobs", () => {
  assert.deepEqual(macosRecoveryCommand({ action: "dispatch", id: 42, tag }, repository), [
    "workflow",
    "run",
    "release-fork-macos.yml",
    "--repo",
    repository,
    "--ref",
    tag,
    "-f",
    "version=2026.1124.3",
    "-f",
    "bundle_run=42",
  ]);
  assert.deepEqual(macosRecoveryCommand({ action: "rerun", id: 502, tag }, repository), [
    "run",
    "rerun",
    "502",
    "--failed",
    "--repo",
    repository,
  ]);
  assert.deepEqual(macosRecoveryCommand({ action: "handoff", id: 502, tag }, repository, "main"), [
    "workflow",
    "run",
    "release-fork-retry.yml",
    "--repo",
    repository,
    "--ref",
    "main",
    "-f",
    "macos_run=502",
  ]);
  assert.equal(macosRecoveryCommand({ action: "wait", tag }, repository), null);
  assert.equal(macosRecoveryCommand({ action: "done", tag }, repository), null);
  assert.throws(() => macosRecoveryCommand({ action: "other", tag }, repository), /Unexpected/);
});
