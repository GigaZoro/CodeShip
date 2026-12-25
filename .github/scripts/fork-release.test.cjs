const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { delimiter, join } = require("node:path");
const { test } = require("node:test");
const { isWindowsHost } = require("../../packages/shared/src/testing/hostPlatform.ts");
const {
  GitHubApiError,
  MACOS_POOLS,
  buildMacos,
  cancelMacosBuilds,
  isPublished,
  macosFailureReason,
  macosFailureStreak,
  macosFeedToCarry,
  macosStagePlan,
  recoverLatestMacos,
  startMacos,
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
const artifactsPath = (id) => `actions/runs/${id}/artifacts?per_page=100&page=1`;
const buildRunsPath = `actions/workflows/release-fork-macos-build.yml/runs?event=workflow_dispatch&head_sha=${sha}&per_page=100&page=1`;
const recentBuildRunsPath =
  "actions/workflows/release-fork-macos-build.yml/runs?event=workflow_dispatch&per_page=100";
const page = (field, items) => ({ total_count: items.length, [field]: items });

/** Answers the GitHub API from `responses`, by path within the repository. */
const answering = (responses) => (endpoint) => {
  const prefix = `repos/${repository}/`;
  assert.ok(endpoint.startsWith(prefix), endpoint);
  const key = endpoint.slice(prefix.length);
  assert.ok(Object.hasOwn(responses, key), `Unexpected API request ${key}`);
  return responses[key];
};

/** The stage of a release without a macOS build yet, which names its publisher. */
const lookup = (responses) =>
  macosStagePlan(tag, sha, {
    repository,
    defaultBranch,
    now,
    api: answering({ [buildRunsPath]: page("workflow_runs", []), ...responses }),
  });

test("a marked release gets its available bundle from the specified publisher", () => {
  assert.deepEqual(
    lookup({
      [releasePath]: marked,
      "actions/runs/42": run,
      [artifactsPath(42)]: { total_count: 1, artifacts: [bundle] },
    }),
    { startStage: "build-verify", sourceRun: 42 },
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
    [artifactsPath(42)]: { total_count: 1, artifacts: [bundle] },
  };
}

test("legacy releases use the successful publication step across runs, attempts and pages", () => {
  assert.deepEqual(lookup(legacy()), { startStage: "build-verify", sourceRun: 42 });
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
        () => lookup({ ...source, [artifactsPath(42)]: unavailable }),
        /Publisher 42.*no available js-bundle/,
      );
    }
  }
});

const ok = (name) => ({ name, conclusion: "success" });
const artifact = (name) => ({ ...bundle, name });
const macJob = (name, conclusion, steps = [], extra = {}) => ({
  name: `Desktop macOS arm64 / ${name}`,
  conclusion,
  runner_id: 5,
  steps,
  labels: ["macos-26"],
  ...extra,
});
const noRunner = { conclusion: "cancelled", runner_id: 0, steps: [] };
const buildRun = (id, fields) => ({
  id,
  head_branch: tag,
  display_title: `Release (fork) macOS build ${tag} on macos-15`,
  status: "completed",
  ...fields,
});

test("a macOS build starts from the furthest stage an earlier build finished", () => {
  const stage = "desktop-stage-mac-arm64";
  const app = "desktop-mac-arm64";
  const waited = [ok("Upload staged build output"), ok("Wait for signing")];
  const built = macJob("Build and verify macOS arm64", "failure", [
    ok("Upload staged build output"),
    { name: "Wait for signing", conclusion: "failure" },
  ]);
  const launched = macJob("Build and verify macOS arm64", "success", waited);
  const crashed = macJob("Build and verify macOS arm64", "failure", waited);
  const signed = macJob("Sign macOS arm64", "success");
  const signMissed = macJob("Sign macOS arm64", "cancelled", [], noRunner);
  const signFailed = macJob("Sign macOS arm64", "failure");
  const verified = macJob("Verify", "success");
  const verifyMissed = macJob("Verify", "cancelled", [], noRunner);
  const verifyFailed = macJob("Verify", "failure");
  const fresh = { startStage: "build-verify", sourceRun: 42 };
  // Preflight gives every build of a round a copy of the same input. The builds that lose
  // the round, by a miss or by a cancel on their Mac, keep that copy and prove nothing.
  const stopped = { conclusion: "cancelled", steps: [] };
  const beside = (artifact, job) => [
    [{ conclusion: "cancelled" }, [artifact], [macJob(job, "cancelled", [], stopped)]],
    [{ conclusion: "failure" }, [artifact], [macJob(job, "cancelled", [], noRunner)]],
  ];

  // Each build is [run fields, artifacts, jobs], newest first.
  for (const [name, builds, expected] of [
    ["no build yet", [], fresh],
    [
      "Sign got no runner",
      [[{}, [stage], [built, signMissed]]],
      { startStage: "sign", sourceRun: 60 },
    ],
    ["Sign failed", [[{}, [stage], [built, signFailed]]], fresh],
    ["Sign failed after its upload", [[{}, [stage, app], [built, signFailed]]], fresh],
    [
      "launched while building",
      [[{}, [stage, app], [launched, signed]]],
      { startStage: "attach", sourceRun: 60 },
    ],
    [
      "launched by Verify",
      [[{}, [app], [signed, verified]]],
      { startStage: "attach", sourceRun: 60 },
    ],
    [
      "Verify got no runner",
      [[{}, [stage, app], [signed, verifyMissed]]],
      { startStage: "verify", sourceRun: 60 },
    ],
    [
      "Verify failed",
      [
        [{}, [stage, app], [signed, verifyFailed]],
        [{}, [stage], [built, signMissed]],
      ],
      { startStage: "sign", sourceRun: 59 },
    ],
    [
      "Verify failed beside builds that lost the round",
      [
        ...beside(app, "Verify"),
        [{}, [app], [verifyFailed]],
        [{}, [stage, app], [signed, verifyMissed]],
        [{}, [stage], [built, signMissed]],
      ],
      { startStage: "sign", sourceRun: 56 },
    ],
    [
      "Verify failed and its copy of the app expired first",
      [
        [{}, [], [verifyFailed]],
        [{}, [stage, app], [signed, verifyMissed]],
        [{}, [stage], [built, signMissed]],
      ],
      { startStage: "sign", sourceRun: 58 },
    ],
    [
      "Sign failed beside builds that lost the round",
      [
        ...beside(stage, "Sign macOS arm64"),
        [{}, [stage], [signFailed]],
        [{}, [stage], [built, signMissed]],
      ],
      fresh,
    ],
    [
      "launched beside builds that lost the round",
      [
        ...beside(app, "Verify"),
        [{}, [app], [verified]],
        [{}, [stage, app], [signed, verifyMissed]],
      ],
      { startStage: "attach", sourceRun: 58 },
    ],
    [
      "launched, but its copy of the app expired",
      [
        [{}, [], [verified]],
        [{}, [stage, app], [signed, verifyMissed]],
      ],
      { startStage: "verify", sourceRun: 59 },
    ],
    [
      "every build of a round lost it",
      [...beside(app, "Verify"), [{}, [stage, app], [signed, verifyMissed]]],
      { startStage: "verify", sourceRun: 58 },
    ],
    [
      "crashed on launch",
      [[{}, [stage, app], [crashed, signed]]],
      { startStage: "sign", sourceRun: 60 },
    ],
    [
      "Verify failed after an older build staged its app",
      [
        [{}, [app], [signed, verifyFailed]],
        [{}, [stage], [built, signMissed]],
      ],
      { startStage: "sign", sourceRun: 59 },
    ],
    [
      "Sign failed after an older build staged its app",
      [
        [{}, [stage], [signFailed]],
        [{}, [stage], [built, signMissed]],
      ],
      fresh,
    ],
    ["the artifacts expired", [[{}, [], []]], fresh],
    ["another tag of the commit", [[{ head_branch: "v2026.1124.2" }, [app], [launched]]], fresh],
    ["a run with another title", [[{ display_title: "Other" }, [app], [launched]]], fresh],
  ]) {
    const responses = {
      [releasePath]: marked,
      "actions/runs/42": run,
      [artifactsPath(42)]: page("artifacts", [bundle]),
      // GitHub lists runs newest first; the plan must not depend on it.
      [buildRunsPath]: page(
        "workflow_runs",
        builds.map(([fields], index) => buildRun(60 - index, fields)).toReversed(),
      ),
    };
    for (const [index, [, artifacts, jobs]] of builds.entries()) {
      responses[artifactsPath(60 - index)] = page("artifacts", artifacts.map(artifact));
      responses[`actions/runs/${60 - index}/jobs?per_page=100&page=1`] = page("jobs", jobs);
    }
    assert.deepEqual(lookup(responses), expected, name);
  }
});

const HOUR = 60 * 60_000;

/**
 * GitHub with a published release and no macOS build of it. Every wait of the coordinator
 * moves the clock by the time it asked for and runs the next of `events`.
 */
function fakeGitHub({ events = [], latest = () => tag } = {}) {
  const runs = new Map();
  const log = [];
  const requests = [];
  let elapsed = 0;
  let failing = 0;
  let answer;
  const release = {
    ...marked,
    published_at: time,
  };
  const macRun = (runner) => [...runs.values()].findLast((item) => item.runner === runner);
  const github = {
    log,
    runs,
    api(endpoint) {
      requests.push(elapsed);
      if (failing > 0) {
        failing -= 1;
        throw new GitHubApiError(answer);
      }
      const path = endpoint.replace(`repos/${repository}/`, "");
      const build = /^actions\/runs\/(6\d\d)(?:\/(jobs|artifacts))?/.exec(path);
      if (path === "releases/latest") return { tag_name: latest(elapsed) };
      if (path === releasePath) return release;
      if (path === "actions/runs/42") return run;
      if (path === artifactsPath(42)) return page("artifacts", [bundle]);
      if (path === buildRunsPath || path === recentBuildRunsPath)
        return page("workflow_runs", [...runs.values()]);
      assert.ok(build, `Unexpected API request ${path}`);
      const item = runs.get(Number(build[1]));
      if (build[2] === "jobs") return page("jobs", item.jobs);
      if (build[2] === "artifacts") return page("artifacts", item.artifacts.map(artifact));
      return item;
    },
    dispatchBuild(ref, { runner, signRunner }) {
      assert.equal(ref, tag);
      const id = 600 + runs.size;
      const queued = { conclusion: null, runner_id: null, steps: [] };
      const jobs = [
        { name: "Preflight", conclusion: "success", runner_id: 9, labels: ["ubuntu-24.04"] },
        macJob("Build and verify macOS arm64", null, [], { ...queued, labels: [runner] }),
      ];
      const display_title = `Release (fork) macOS build ${tag} on ${runner}`;
      const started = { status: "in_progress", conclusion: null, run_attempt: 1 };
      runs.set(
        id,
        buildRun(id, { ...started, runner, signRunner, display_title, jobs, artifacts: [] }),
      );
      log.push(`ask ${runner}`);
      return id;
    },
    rerunFailedJobs(id) {
      const item = runs.get(id);
      assert.equal(item.status, "completed");
      log.push(`ask ${item.runner} again`);
      item.rerun = true;
    },
    cancel(id) {
      const item = runs.get(id);
      log.push(`cancel ${item.runner}`);
      Object.assign(item, { status: "completed", conclusion: "cancelled" });
    },
  };
  /** What GitHub does between two polls. */
  const does = {
    fail: (calls, message = "HTTP 502") => {
      failing = calls;
      answer = message;
    },
    miss: (runner) => {
      const item = macRun(runner);
      Object.assign(item, { status: "completed", conclusion: "failure" });
      Object.assign(item.jobs[1], noRunner);
    },
    /** Shows the attempt that a rerun started. */
    restart: (runner) => {
      const item = macRun(runner);
      assert.ok(item.rerun, `${runner} was not asked again`);
      Object.assign(item, { status: "in_progress", conclusion: null, rerun: false });
      item.run_attempt += 1;
      Object.assign(item.jobs[1], { conclusion: null, runner_id: null });
    },
    serve: (runner, startedAt = time) =>
      Object.assign(macRun(runner).jobs[1], { runner_id: 7, started_at: startedAt }),
    finish: (runner, conclusion, { jobs, artifacts = [] } = {}) => {
      const item = macRun(runner);
      Object.assign(item, { status: "completed", conclusion, artifacts });
      if (jobs) item.jobs = jobs;
    },
  };
  return {
    github,
    log,
    runs,
    does,
    busiestHour: () =>
      Math.max(
        ...requests.map((from) => requests.filter((at) => at >= from && at < from + HOUR).length),
      ),
    build: () =>
      buildMacos(tag, sha, {
        repository,
        defaultBranch,
        now,
        github,
        clock: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms;
          assert.ok(elapsed < 6 * HOUR, "still waiting after six hours");
          events.shift()?.(does);
        },
      }),
  };
}
// GitHub allows GITHUB_TOKEN 1,000 requests an hour for all workflows of a repository, and each
// build's "Wait for Mac stage" job takes 60 of them while it waits.
const QUOTA_SHARE = 300;
const idle = (looks) => Array.from({ length: looks }, () => () => {});
const askAll = MACOS_POOLS.map(({ runner }) => `ask ${runner}`);
const [first, second, third] = MACOS_POOLS.map(({ runner }) => runner);
const signRunners = ({ runs }) => [...runs.values()].map(({ signRunner }) => signRunner);
const missAll = ({ miss }) => {
  for (const { runner } of MACOS_POOLS) miss(runner);
};

test("a macOS build asks every pool at once and keeps the first that gets a Mac", async () => {
  const fake = fakeGitHub({
    events: [
      () => {},
      ({ serve }) => {
        serve(first, "2026-11-24T08:30:05Z");
        serve(second, "2026-11-24T08:30:01Z");
      },
      ({ finish }) => finish(second, "success"),
    ],
  });
  const winner = await fake.build();
  assert.equal(fake.runs.get(winner).runner, second);
  assert.deepEqual(fake.log, [...askAll, `cancel ${first}`, `cancel ${third}`]);
});

test("a build whose request reported an error is stopped once another build has a Mac", async () => {
  const fake = fakeGitHub({
    events: [() => {}, ({ serve }) => serve(second), ({ finish }) => finish(second, "success")],
  });
  const { dispatchBuild } = fake.github;
  let answered = false;
  fake.github.dispatchBuild = (...args) => {
    const id = dispatchBuild(...args);
    if (answered) return id;
    answered = true;
    throw new GitHubApiError("HTTP 502");
  };
  const winner = await fake.build();
  assert.equal(fake.runs.get(winner).runner, second);
  assert.deepEqual(fake.log, [
    `ask ${first}`,
    ...askAll,
    `cancel ${first}`,
    `cancel ${first}`,
    `cancel ${third}`,
  ]);
});

test("a pool whose new attempt appears after another build has a Mac is stopped", async () => {
  const fake = fakeGitHub({
    events: [
      ({ miss }) => miss(second),
      ({ serve }) => serve(first),
      ({ restart }) => restart(second),
      ({ finish }) => finish(first, "success"),
    ],
  });
  const winner = await fake.build();
  assert.equal(fake.runs.get(winner).runner, first);
  assert.deepEqual(fake.log, [
    ...askAll,
    `ask ${second} again`,
    `cancel ${third}`,
    `cancel ${second}`,
  ]);
});

test("a build that GitHub refuses to stop does not cost the release its Mac app", async () => {
  const fake = fakeGitHub({
    events: [
      ({ serve }) => serve(second, "2026-11-24T08:30:05Z"),
      // A build that lost shows a Mac it got moments earlier.
      ({ serve }) => serve(first, "2026-11-24T08:30:01Z"),
      ...Array.from({ length: 20 }, () => () => {}),
      ({ finish }) => finish(second, "success"),
    ],
  });
  const { cancel } = fake.github;
  fake.github.cancel = (id) => {
    if (fake.runs.get(id).runner === third) throw new GitHubApiError("HTTP 500");
    cancel(id);
  };
  const winner = await fake.build();
  assert.equal(fake.runs.get(winner).runner, second);
  assert.deepEqual(fake.log, [...askAll, `cancel ${first}`]);
});

test("a pool that had no Mac is asked again, once per missed attempt", async () => {
  const fake = fakeGitHub({
    events: [
      ({ miss }) => miss(second),
      // GitHub still shows the missed attempt.
      () => {},
      ({ restart }) => restart(second),
      ({ serve }) => serve(second),
      ({ finish }) => finish(second, "success"),
    ],
  });
  const winner = await fake.build();
  assert.equal(fake.runs.get(winner).runner, second);
  assert.deepEqual(fake.log, [
    ...askAll,
    `ask ${second} again`,
    `cancel ${first}`,
    `cancel ${third}`,
  ]);
});

test("a release that is no longer the latest stops asking and names the pools without a Mac", async () => {
  const fake = fakeGitHub({ latest: () => "v2026.1124.4", events: [missAll] });
  await assert.rejects(fake.build(), {
    message: `${MACOS_POOLS.map(({ runner }) => runner).join(", ")}: no hosted runner was acquired`,
  });
  assert.deepEqual(fake.log, askAll);
});

test("asking for a Mac ends after three hours", async () => {
  const events = [];
  // GitHub gives up on a request after about 15 minutes, which is 10 polls. The twelfth
  // round ends inside the limit, and the thirteenth outside it.
  for (let round = 0; round < 24; round += 1) {
    events[round * 10 + 8] = missAll;
    events[round * 10 + 9] = ({ restart }) => {
      for (const { runner } of MACOS_POOLS) restart(runner);
    };
  }
  const fake = fakeGitHub({ events: Array.from(events, (event) => event ?? (() => {})) });
  await assert.rejects(fake.build(), /no hosted runner was acquired/);
  assert.equal(fake.log.filter((entry) => entry === `ask ${first} again`).length, 12);
  assert.ok(fake.busiestHour() <= QUOTA_SHARE, `${fake.busiestHour()} requests in an hour`);
});

test("a build that runs for hours stays within the coordinator's share of the quota", async () => {
  const fake = fakeGitHub({
    events: [({ serve }) => serve(first), ...idle(130), ({ finish }) => finish(first, "success")],
  });
  assert.equal(await fake.build(), 600);
  assert.ok(fake.busiestHour() <= QUOTA_SHARE, `${fake.busiestHour()} requests in an hour`);
});

test("a macOS build waits until GitHub renews a quota that other workflows used up", async () => {
  const usedUp = ({ fail }) => fail(Infinity, "HTTP 403: API rate limit exceeded");
  const renewed = ({ fail }) => fail(0);
  const fake = fakeGitHub({
    events: [
      usedUp,
      ...idle(40),
      renewed,
      ({ serve }) => serve(first),
      () => {},
      usedUp,
      ...idle(40),
      renewed,
      ({ finish }) => finish(first, "success"),
    ],
  });
  assert.equal(await fake.build(), 600);
});

test("a new app is signed on the same Intel image whichever image builds it", async () => {
  const fake = fakeGitHub({
    events: [({ serve }) => serve(second), ({ finish }) => finish(second, "success")],
  });
  await fake.build();
  assert.deepEqual(signRunners(fake), ["macos-26-intel", "macos-26-intel", "macos-26-intel"]);
});

test("a build whose Sign job had no Mac continues from its staged app on both Intel images", async () => {
  const labels = [MACOS_POOLS[0].signRunner];
  const fake = fakeGitHub({
    events: [
      ({ serve }) => serve(first),
      ({ finish }) =>
        finish(first, "failure", {
          jobs: [
            macJob("Build and verify macOS arm64", "failure", [ok("Upload staged build output")]),
            macJob("Sign macOS arm64", "cancelled", [], { ...noRunner, labels }),
          ],
          artifacts: ["desktop-stage-mac-arm64"],
        }),
      () => {},
      ({ serve }) => serve(third),
      ({ finish }) => finish(third, "success"),
    ],
  });
  const winner = await fake.build();
  assert.equal(fake.runs.get(winner).runner, third);
  assert.equal(fake.log.filter((entry) => entry === `ask ${third}`).length, 2);
  assert.deepEqual(signRunners(fake).slice(MACOS_POOLS.length), [
    "macos-26-intel",
    "macos-15-intel",
    "macos-26-intel",
  ]);
});

test("an app that an earlier build signed and launched is attached without a Mac", async () => {
  const fake = fakeGitHub();
  const jobs = [macJob("Verify", "success")];
  fake.runs.set(
    600,
    buildRun(600, { conclusion: "success", jobs, artifacts: ["desktop-mac-arm64"] }),
  );
  assert.equal(await fake.build(), 600);
  assert.deepEqual(fake.log, []);
});

test("a build that fails on its Mac fails the release run and names the job", async () => {
  const jobs = [macJob("Build and verify macOS arm64", "failure", [ok("Set up job")])];
  const fake = fakeGitHub({
    events: [({ serve }) => serve(first), ({ finish }) => finish(first, "failure", { jobs })],
  });
  await assert.rejects(
    fake.build(),
    /actions\/runs\/600 failed: Desktop macOS arm64 \/ Build and verify macOS arm64/,
  );
  assert.equal(fake.runs.size, MACOS_POOLS.length);
});

test("builds that fail before they reach a Mac are not asked again", async () => {
  const jobs = [
    { name: "Preflight", conclusion: "failure", labels: ["ubuntu-24.04"], runner_id: 9 },
  ];
  const fake = fakeGitHub({
    events: [
      ({ finish }) => {
        for (const { runner } of MACOS_POOLS) finish(runner, "failure", { jobs });
      },
    ],
  });
  await assert.rejects(fake.build(), /failed before reaching a Mac: .*runs\/600, .*runs\/602/);
  assert.deepEqual(fake.log, askAll);
});

test("a macOS build outlasts a short GitHub API outage but not a long one", async () => {
  const outage = (calls) =>
    fakeGitHub({
      events: [
        ({ fail }) => fail(calls),
        ...idle(calls),
        ({ serve }) => serve(first),
        ({ finish }) => finish(first, "success"),
      ],
    }).build();
  assert.equal(await outage(9), 600);
  await assert.rejects(outage(10), GitHubApiError);
});

test("a run that ends early cancels every unfinished build", () => {
  const cancelled = [];
  const github = {
    api: answering({
      [recentBuildRunsPath]: page("workflow_runs", [
        { id: 603, status: "queued" },
        { id: 602, status: "in_progress" },
        { id: 601, status: "completed" },
      ]),
    }),
    cancel: (id) => {
      cancelled.push(id);
      if (id === 603) throw new GitHubApiError("HTTP 409");
    },
  };
  assert.throws(() => cancelMacosBuilds({ repository, github }), /HTTP 409/);
  assert.deepEqual(cancelled, [603, 602]);
});

test(
  "a refused GitHub call reports GitHub's answer",
  { skip: isWindowsHost && "The stand-in for gh is a shell script." },
  () => {
    const bin = mkdtempSync(join(tmpdir(), "t3-fork-release-gh-"));
    try {
      const refusal = "gh: API rate limit exceeded for installation. (HTTP 403)";
      writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '${refusal}' >&2\nexit 1\n`, { mode: 0o755 });
      const result = spawnSync(
        process.execPath,
        [join(__dirname, "fork-release.cjs"), "cancel-macos-builds"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_REPOSITORY: repository,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
          },
        },
      );
      assert.equal(result.status, 1);
      const [error] = result.stderr.split("\n").filter((line) => line.startsWith("::error::"));
      assert.ok(error?.endsWith(` failed: ${refusal}`), result.stderr);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  },
);

test("the macOS commands accept only a run on the tag of their version", () => {
  const command = (name, version, ref) =>
    spawnSync(process.execPath, [join(__dirname, "fork-release.cjs"), name, version], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_REF: ref },
    });
  for (const name of ["build-macos", "macos-stage"]) {
    for (const [version, ref, error] of [
      ["2026.1124.3", "refs/heads/main", /Dispatch this workflow from the published tag v2026/],
      ["2026.1124.3", "refs/tags/v2026.1124.2", /Dispatch this workflow from the published tag/],
      ["main", "refs/tags/vmain", /Pass a published version/],
    ]) {
      const result = command(name, version, ref);
      assert.equal(result.status, 1);
      assert.match(result.stderr, error);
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
const asking = { ...firstMac, status: "in_progress", conclusion: null };
const macRunsPath = `actions/workflows/release-fork-macos.yml/runs?event=workflow_dispatch&head_sha=${sha}&per_page=100&page=1`;
/** Recovery as the schedule asks it, or as the failing run `currentRunId` asks it. */
const recovery = (runs, { currentRunId, elapsed = 600_001, assets = [], feed } = {}) =>
  recoverLatestMacos({
    repository,
    currentRunId,
    now: now + elapsed,
    readAsset: (id) => {
      assert.equal(id, 7);
      return feed;
    },
    api: answering({
      "releases/latest": { ...marked, assets },
      [macRunsPath]: page("workflow_runs", runs),
    }),
  });
const wait = { action: "wait", tag };
const dispatch = { action: "dispatch", tag };

test("a failed macOS run replaces itself twice and leaves the rest to the schedule", () => {
  for (const [attempts, fromRun] of [
    [1, dispatch],
    [2, dispatch],
    [3, wait],
    [23, wait],
  ]) {
    const older = { ...firstMac, id: 501, run_attempt: attempts - 1 };
    const others = attempts > 1 ? [older] : [];
    assert.deepEqual(recovery([asking, ...others], { currentRunId: "502" }), fromRun);
    assert.deepEqual(recovery([firstMac, ...others]), dispatch);
  }
});

test("every run and attempt of a release counts toward one limit", () => {
  const older = { ...firstMac, id: 501, run_attempt: 23 };
  assert.throws(() => recovery([firstMac, older]), /24-attempt limit/);
  assert.throws(() => recovery([asking, older], { currentRunId: "502" }), /24-attempt limit/);
});

test("recovery starts no second run beside one that is active, succeeded or about to start", () => {
  assert.deepEqual(recovery([{ ...firstMac, status: "queued", conclusion: null }]), wait);
  assert.deepEqual(recovery([firstMac, { ...firstMac, id: 501, conclusion: "success" }]), wait);
  const queued = { ...asking, id: 503, status: "queued" };
  assert.deepEqual(recovery([queued, asking], { currentRunId: "502" }), wait);
  // The run of an older release failed: the latest release starts its own.
  assert.deepEqual(recovery([], { currentRunId: "502" }), wait);
  assert.deepEqual(recovery([firstMac], { currentRunId: "400" }), wait);
  // The release dispatches its first run moments after it is published.
  assert.deepEqual(recovery([], { elapsed: 599_999 }), wait);
  assert.deepEqual(recovery([]), dispatch);
});

test("recovery of the latest release ends once it serves its own macOS feed", () => {
  const assets = [{ id: 7, name: "latest-mac.yml" }];
  const feed = (version) => `version: ${version}\r\npath: T3-Code-${version}-arm64.zip\r\n`;
  assert.deepEqual(recovery([], { assets, feed: feed("2026.1124.3") }), { action: "done", tag });
  // A release carries the previous release's feed until its own build attaches.
  assert.deepEqual(recovery([], { assets, feed: feed("2026.1124.2") }), dispatch);
});

const refused = new GitHubApiError("gh api failed: gh: Server Error (HTTP 500)");
const missing = new GitHubApiError("gh api failed: gh: Not Found (HTTP 404)");
/** Gives each answer in turn, then keeps giving the last one. */
const inTurn = (...answers) => {
  const ask = () => {
    const answer = answers[Math.min(ask.calls++, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  ask.calls = 0;
  return ask;
};
const waits = () => {
  const sleep = async (ms) => void sleep.waited.push(ms);
  sleep.waited = [];
  return sleep;
};

test("a release counts as published only when GitHub says so", async () => {
  const published = (api, sleep = waits()) => isPublished(tag, sha, { repository, api, sleep });
  assert.equal(await published(answering({ [releasePath]: release })), true);
  assert.equal(await published(inTurn(refused, refused, release)), true);
  const sleep = waits();
  assert.equal(await published(inTurn(missing), sleep), false);
  assert.deepEqual(sleep.waited, []);
  assert.equal(await published(inTurn({ ...release, draft: true })), false);
  // Without an answer, a second publish could take a live release apart.
  await assert.rejects(published(inTurn(refused)), /HTTP 500/);
  const other = { ...release, target_commitish: "c".repeat(40) };
  await assert.rejects(published(inTurn(other)), /already published from c{40}, not b{40}/);
});

test("a refused request is repeated for about two minutes", async () => {
  const [api, sleep] = [inTurn(refused), waits()];
  await assert.rejects(isPublished(tag, sha, { repository, api, sleep }), /HTTP 500/);
  assert.equal(api.calls, sleep.waited.length + 1);
  const total = sleep.waited.reduce((sum, ms) => sum + ms, 0);
  assert.ok(total >= 110_000 && total <= 150_000, String(total));
});

test("a release carries the latest release's macOS feed through refused requests", async () => {
  const carried = (api, readAsset = assert.fail) =>
    macosFeedToCarry({ repository, api, readAsset, sleep: waits() });
  const latest = { ...release, assets: [{ id: 7, name: "latest-mac.yml" }] };
  const feed = "version: 2026.1124.3\npath: T3-Code-2026.1124.3-arm64.zip\n";
  assert.deepEqual(await carried(inTurn(refused, latest), inTurn(refused, feed)), {
    tag,
    feed: feed.replace("path: ", `path: ../${tag}/`),
  });
  assert.deepEqual(await carried(inTurn({ ...release, assets: [] })), { tag });
  assert.deepEqual(await carried(inTurn(missing)), {});
  await assert.rejects(carried(inTurn(refused)), /HTTP 500/);
  await assert.rejects(carried(inTurn(latest), inTurn(refused)), /HTTP 500/);
});

test("a published release starts one macOS build, however GitHub answers", async () => {
  const start = async (runs, dispatchMacos) => {
    const api = () => page("workflow_runs", runs);
    const github = { api, dispatchMacos: (started) => dispatchMacos(started, runs) };
    return startMacos(tag, sha, { repository, github, sleep: waits() });
  };
  const queued = { ...firstMac, status: "queued", conclusion: null };
  const accepting = inTurn(undefined);
  assert.equal(await start([], accepting), true);
  assert.equal(accepting.calls, 1);

  const refusedOnce = inTurn(refused, undefined);
  assert.equal(await start([], refusedOnce), true);
  assert.equal(refusedOnce.calls, 2);

  let dispatched = 0;
  const startsButFails = (started, runs) => {
    assert.equal(started, tag);
    dispatched += 1;
    runs.push(queued);
    throw refused;
  };
  assert.equal(await start([], startsButFails), true);
  assert.equal(dispatched, 1);
  assert.equal(await start([queued], assert.fail), true);

  // The release is out, and the schedule starts a macOS build that is missing.
  assert.equal(await start([], inTurn(refused)), false);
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

test("the macOS alert quotes the error that a failed run reported", () => {
  const reasonOf = (jobs, annotations = []) =>
    macosFailureReason(
      { id: 502, run_attempt: 2 },
      {
        repository,
        api: answering({
          "actions/runs/502/attempts/2/jobs?per_page=100": page("jobs", jobs),
          "check-runs/9/annotations?per_page=100": annotations,
        }),
      },
    );
  const failed = { id: 9, conclusion: "failure" };
  const message = "macos-26, macos-15: no hosted runner was acquired";
  assert.equal(
    reasonOf(
      [{ id: 8, conclusion: "success" }, failed],
      [
        { annotation_level: "warning", message: "HTTP 502 Trying again." },
        { annotation_level: "failure", message: "Process completed with exit code 1." },
        { annotation_level: "failure", message },
      ],
    ),
    message,
  );
  assert.equal(reasonOf([failed]), undefined);
  assert.equal(reasonOf([{ id: 8, conclusion: "cancelled" }]), undefined);
});
