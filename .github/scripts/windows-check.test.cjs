const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  dispatchWindowsCheck,
  githubRepository,
  main,
  prePushWindowsCheckPlan,
  waitForWindowsCheck,
} = require("./windows-check.cjs");

// A hook exports GIT_DIR and GIT_INDEX_FILE. Git for Windows opens /dev/null, not os.devNull (\\.\nul).
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

const COMMIT = "a".repeat(40);
const RUN_URL = "https://github.com/example/app/actions/runs/7";
const WORKFLOW_URL = "https://github.com/example/app/actions/workflows/windows-check-fork.yml";
const MINUTE = 60 * 1000;
const WALL_START = Date.UTC(2026, 10, 20, 12);
const OUT_OF_REQUESTS = "GitHub allows this address no more requests before the time limit.";

/**
 * GitHub's answer when it allows this address no more requests until `resetInMs` after it answers: `body` when this
 * request was the last one allowed, a 403 when none was.
 */
const rateLimited = (resetInMs, body) => (now) => {
  const headers = {
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(Math.ceil((now + resetInMs) / 1000)),
  };
  return body ? Response.json(body, { headers }) : new Response("{}", { status: 403, headers });
};

/**
 * GitHub's answers, each list in order with its last repeated: `runs` for the listing of `commit`'s push runs, `run`
 * for the run by its id. A run is an object, an HTTP status a number, a network failure an Error, and a function gets
 * the wall clock and returns the Response. Only `sleep` moves the clocks; `requests` lists the minute of each request.
 */
function github({ runs = [], run = [], jobs = [], annotations = {}, commit = COMMIT }) {
  let elapsed = 0;
  const requests = [];
  const next = (answers) => (answers.length > 1 ? answers.shift() : answers[0]);
  const answer = (value, body) => {
    if (value instanceof Error) throw value;
    if (typeof value === "function") return value(WALL_START + elapsed);
    if (typeof value === "number") return new Response("{}", { status: value });
    return Response.json(body(value));
  };
  const fetch = async (url) => {
    const { pathname, searchParams } = new URL(url);
    requests.push(elapsed / MINUTE);
    if (pathname === "/repos/example/app/actions/workflows/windows-check-fork.yml/runs") {
      const ofCommit =
        searchParams.get("head_sha") === commit && searchParams.get("event") === "push";
      if (!ofCommit) return Response.json({ workflow_runs: [] });
      return answer(next(runs), (found) => ({
        workflow_runs: found ? [{ id: 7, html_url: RUN_URL, ...found }] : [],
      }));
    }
    if (pathname === "/repos/example/app/actions/runs/7") {
      return answer(next(run), (found) => ({ id: 7, html_url: RUN_URL, ...found }));
    }
    if (pathname === "/repos/example/app/actions/runs/7/jobs") {
      return answer(jobs, (found) => ({ jobs: found }));
    }
    const job = /\/check-runs\/(\d+)\/annotations$/.exec(pathname);
    if (job) return answer(annotations[job[1]] ?? [], (found) => found);
    return new Response("{}", { status: 404 });
  };
  return {
    repository: "example/app",
    commit,
    fetch,
    clock: () => elapsed,
    now: () => WALL_START + elapsed,
    sleep: async (ms) => {
      elapsed += ms;
    },
    elapsed: () => elapsed,
    requests,
  };
}

const failedRun = {
  runs: [{ status: "queued" }],
  run: [{ status: "in_progress" }, { status: "completed", conclusion: "failure" }],
  jobs: [
    {
      id: 11,
      name: "check:changed on Windows",
      conclusion: "failure",
      steps: [
        { name: "Install", conclusion: "success" },
        { name: "Check the pushed commits", conclusion: "failure" },
      ],
    },
  ],
  annotations: {
    11: [
      {
        annotation_level: "failure",
        path: "apps/web/src/Preview.browser.test.tsx",
        start_line: 858,
        message: "AssertionError: expected 2 to be 1\n    at stack",
      },
      { annotation_level: "warning", path: "README.md", start_line: 1, message: "noise" },
      {
        annotation_level: "failure",
        path: "apps/server/src/Slow.test.ts",
        start_line: 12,
        message: null,
        title: "Test timed out in 5000ms",
      },
      {
        annotation_level: "failure",
        path: ".github",
        start_line: 1,
        message: "Process completed with exit code 1.",
      },
    ],
  },
};

test("a lander waits through a queued and running check and gets a failed run's failing steps and test lines", async () => {
  const result = await waitForWindowsCheck(github(structuredClone(failedRun)));

  assert.deepEqual(result, {
    status: "failed",
    url: RUN_URL,
    conclusion: "failure",
    failures: [
      'check:changed on Windows: step "Check the pushed commits" failed',
      "apps/web/src/Preview.browser.test.tsx:858 AssertionError: expected 2 to be 1",
      "apps/server/src/Slow.test.ts:12 Test timed out in 5000ms",
      "Process completed with exit code 1.",
    ],
  });
});

test("a passed edited run reports tests left to their own CI job", async () => {
  const message =
    "apps/server/integration/upgradeChaos.integration.test.ts not run here (test_upgrade_chaos)";
  const result = await waitForWindowsCheck(
    github({
      runs: [
        {
          status: "completed",
          conclusion: "success",
          display_title: "Windows edited tests " + COMMIT,
        },
      ],
      jobs: [{ id: 11, conclusion: "success" }],
      annotations: {
        11: [{ annotation_level: "notice", title: "Windows edited test excluded", message }],
      },
    }),
  );
  assert.deepEqual(result, { status: "passed", url: RUN_URL, excluded: [message] });
});

test("matrix fail-fast preserves the failing shard and structured check observations", async () => {
  const fixture = structuredClone(failedRun);
  fixture.jobs.unshift({ id: 12, conclusion: "cancelled" });
  fixture.annotations[12] = [{ annotation_level: "failure", message: "cancelled" }];
  const observation = { name: "test (4 files)", outcome: "FAIL", classification: "unquarantined" };
  fixture.annotations[11].push({
    annotation_level: "notice",
    title: "Windows landing observations",
    message: JSON.stringify([observation]),
  });
  const result = await waitForWindowsCheck(github(fixture));
  assert.deepEqual(result.observations, [observation]);
  assert.ok(result.failures.every((failure) => !failure.includes("cancelled")));
});

test("a failed Windows check includes the job minute of a failed duration outlier", async () => {
  const fixture = structuredClone(failedRun);
  fixture.annotations[11].unshift({
    annotation_level: "notice",
    title: "Windows failed test outliers",
    message: JSON.stringify([
      { file: "apps/server/src/Slow.test.ts", name: "creates a worktree", minute: 7 },
    ]),
  });
  const result = await waitForWindowsCheck(github(fixture));
  assert.deepEqual(result.failures, [
    'check:changed on Windows: step "Check the pushed commits" failed',
    "apps/web/src/Preview.browser.test.tsx:858 AssertionError: expected 2 to be 1",
    "apps/server/src/Slow.test.ts:12 Test timed out in 5000ms",
    "Process completed with exit code 1.",
    "check:changed on Windows: slow failed test at job minute 7: apps/server/src/Slow.test.ts :: creates a worktree",
  ]);
});

test("a failed run whose jobs or annotations GitHub does not answer reports what it could read", async () => {
  const failing = { status: "completed", conclusion: "failure" };
  const step = { name: "Check the pushed commits", conclusion: "failure" };
  for (const [answers, failures] of [
    [{ jobs: 500 }, ["GitHub answered 500 for the run's jobs."]],
    // A 403 that names no rate limit denies the request, so it is not asked again.
    [{ jobs: 403 }, ["GitHub answered 403 for the run's jobs."]],
    [
      {
        jobs: [{ id: 11, name: "Windows", conclusion: "failure", steps: [step] }],
        annotations: { 11: 500 },
      },
      [
        'Windows: step "Check the pushed commits" failed',
        "GitHub answered 500 for the annotations of Windows.",
      ],
    ],
  ]) {
    const result = await waitForWindowsCheck(github({ runs: [failing], ...answers }));
    assert.deepEqual(result.failures, failures);
  }
});

test("a failed run's jobs and annotations are read again after a server error, within one limit for them all", async () => {
  const failing = { status: "completed", conclusion: "failure" };
  const step = { name: "Check the pushed commits", conclusion: "failure" };
  const jobs = [11, 12].map((id) => ({
    id,
    name: `Windows ${id}`,
    conclusion: "failure",
    steps: [step],
  }));
  const stepsFailed = jobs.map(({ name }) => `${name}: step "${step.name}" failed`);
  const failsOnce = (failure, body) => {
    let failed = false;
    return () => {
      if (failed) return Response.json(body);
      failed = true;
      if (failure instanceof Error) throw failure;
      return new Response("{}", { status: failure });
    };
  };
  for (const failure of [502, new Error("ECONNRESET")]) {
    const fake = github({
      runs: [failing],
      jobs: failsOnce(failure, { jobs }),
      annotations: { 11: failsOnce(failure, []) },
    });
    const result = await waitForWindowsCheck(fake);
    assert.deepEqual(result.failures, stepsFailed);
    assert.equal(fake.elapsed(), 30 * 1000);
  }

  const down = github({ runs: [failing], jobs, annotations: { 11: 503, 12: 503 } });
  const result = await waitForWindowsCheck(down);
  assert.deepEqual(result.failures, [
    stepsFailed[0],
    "GitHub answered 503 for the annotations of Windows 11.",
    stepsFailed[1],
    "GitHub answered 503 for the annotations of Windows 12.",
  ]);
  assert.equal(down.elapsed(), 310 * 1000);
});

test("a run that passed, one GitHub skips and a workflow GitHub does not show end the wait at once", async () => {
  for (const [runs, status, url] of [
    [[{ status: "completed", conclusion: "success" }], "passed", RUN_URL],
    [[{ status: "completed", conclusion: "skipped" }], "none", RUN_URL],
    // A private repository answers 404 without a token, so its check is unread, not missing.
    [[404], "unreadable", WORKFLOW_URL],
  ]) {
    const fake = github({ runs });
    const result = await waitForWindowsCheck(fake);
    assert.deepEqual([result.status, result.url, fake.elapsed()], [status, url, 0]);
  }
});

test("no run is reported as not started only when GitHub answered, and a run that never ends as unfinished", async () => {
  const missing = github({ runs: [null] });
  assert.deepEqual(await waitForWindowsCheck(missing), {
    status: "not-started",
    url: WORKFLOW_URL,
    reason: `No windows-check-fork.yml run started for ${COMMIT}.`,
  });
  assert.equal(missing.elapsed(), 15 * MINUTE);

  // An address over GitHub's hourly limit, then an outage: neither means the run is missing.
  const unreachable = github({ runs: [403, new Error("ECONNRESET")] });
  const result = await waitForWindowsCheck(unreachable);
  assert.deepEqual([result.status, result.url], ["unfinished", WORKFLOW_URL]);
  assert.match(result.reason, /ECONNRESET/);
  assert.equal(unreachable.elapsed(), 400 * MINUTE);

  const running = github({ runs: [{ status: "in_progress" }], run: [{ status: "in_progress" }] });
  assert.deepEqual(await waitForWindowsCheck(running), {
    status: "unfinished",
    url: RUN_URL,
    reason: "It is still running.",
  });

  // A run GitHub listed and then stopped showing is not a workflow GitHub does not show.
  const vanished = github({ runs: [{ status: "in_progress" }], run: [404] });
  assert.deepEqual(await waitForWindowsCheck(vanished), {
    status: "unfinished",
    url: RUN_URL,
    reason: "GitHub answered 404.",
  });
});

test("an address out of requests asks again only after GitHub's reset, and not once it falls past the time limit", async () => {
  const limited = github({ runs: [rateLimited(120 * MINUTE)] });

  const result = await waitForWindowsCheck(limited);

  assert.deepEqual(limited.requests, [0, 120, 240, 360]);
  assert.deepEqual(result, { status: "unfinished", url: WORKFLOW_URL, reason: OUT_OF_REQUESTS });

  // A wait that ends past the time limit, as on a machine that slept, sends nothing after it.
  const slept = github({ runs: [rateLimited(400 * MINUTE)] });
  const late = await waitForWindowsCheck({
    ...slept,
    sleep: (ms) => slept.sleep(ms + 10 * MINUTE),
  });
  assert.deepEqual(slept.requests, [0]);
  assert.deepEqual(late, { status: "unfinished", url: WORKFLOW_URL, reason: OUT_OF_REQUESTS });
});

const DISPATCH_BRANCH = "landing-win-check/current";
const DISPATCH_RUN = {
  id: 7,
  head_sha: COMMIT,
  event: "workflow_dispatch",
  head_branch: DISPATCH_BRANCH,
  html_url: RUN_URL,
  status: "completed",
  conclusion: "success",
};
const FILTERED_DISPATCH = `?head_sha=${COMMIT}&event=workflow_dispatch&per_page=10`;
const RECENT_RUNS = "?per_page=30";

test("the recent workflow runs recover a dispatch missing from the filtered list", async () => {
  for (const filtered of [[], [{ ...DISPATCH_RUN, head_branch: "landing-win-check/older" }]]) {
    const fake = github({});
    const queries = [];
    const result = await waitForWindowsCheck({
      ...fake,
      event: DISPATCH_RUN.event,
      branch: DISPATCH_BRANCH,
      fetch: async (url) => {
        const { search } = new URL(url);
        queries.push(search);
        return Response.json({ workflow_runs: search === RECENT_RUNS ? [DISPATCH_RUN] : filtered });
      },
    });
    assert.deepEqual(result, { status: "passed", url: RUN_URL });
    assert.deepEqual(queries, [FILTERED_DISPATCH, RECENT_RUNS]);
  }
});

test("the recent workflow runs require the requested SHA, event and branch", async () => {
  const fake = github({});
  const queries = [];
  const result = await waitForWindowsCheck({
    ...fake,
    event: DISPATCH_RUN.event,
    branch: DISPATCH_BRANCH,
    pollMs: 15 * MINUTE,
    fetch: async (url) => {
      const { search } = new URL(url);
      queries.push(search);
      return Response.json({
        workflow_runs:
          search === RECENT_RUNS
            ? [
                { ...DISPATCH_RUN, head_sha: "b".repeat(40) },
                { ...DISPATCH_RUN, event: "push" },
                { ...DISPATCH_RUN, head_branch: "landing-win-check/older" },
              ]
            : [],
      });
    },
  });
  assert.equal(result.status, "not-started");
  assert.deepEqual(queries, [FILTERED_DISPATCH, RECENT_RUNS, FILTERED_DISPATCH, RECENT_RUNS]);
});

test("the recent workflow runs share the filtered request's backoff and deadline", async () => {
  for (const [resetIn, status, expected] of [
    [
      2,
      "passed",
      [
        [FILTERED_DISPATCH, 0],
        [RECENT_RUNS, 2],
      ],
    ],
    [500, "unfinished", [[FILTERED_DISPATCH, 0]]],
  ]) {
    const fake = github({});
    const requests = [];
    const result = await waitForWindowsCheck({
      ...fake,
      event: DISPATCH_RUN.event,
      branch: DISPATCH_BRANCH,
      fetch: async (url) => {
        const { search } = new URL(url);
        requests.push([search, fake.elapsed() / MINUTE]);
        return search === RECENT_RUNS
          ? Response.json({ workflow_runs: [DISPATCH_RUN] })
          : rateLimited(resetIn * MINUTE, { workflow_runs: [] })(fake.now());
      },
    });
    assert.equal(result.status, status);
    assert.deepEqual(requests, expected);
  }
});

test("an unsuccessful or aborted filtered request does not query recent workflow runs", async () => {
  for (const [httpStatus, status] of [
    [404, "unreadable"],
    [200, "aborted"],
  ]) {
    const controller = new AbortController();
    const queries = [];
    const result = await waitForWindowsCheck({
      ...github({}),
      event: DISPATCH_RUN.event,
      branch: DISPATCH_BRANCH,
      signal: controller.signal,
      fetch: async (url) => {
        queries.push(new URL(url).search);
        if (httpStatus === 200) controller.abort();
        return Response.json({ workflow_runs: [] }, { status: httpStatus });
      },
    });
    assert.equal(result.status, status);
    assert.deepEqual(queries, [FILTERED_DISPATCH]);
  }
});

test("a failed run's failures are read only after GitHub's reset, and again when GitHub refuses that request", async () => {
  const failed = {
    workflow_runs: [{ id: 7, html_url: RUN_URL, status: "completed", conclusion: "failure" }],
  };
  const jobs = [{ id: 11, name: "Windows", conclusion: "failure", steps: [] }];
  const failing = { status: "completed", conclusion: "failure" };
  const step = { name: "Check the pushed commits", conclusion: "failure" };
  const stepFailed = ['Windows: step "Check the pushed commits" failed'];
  const outOfRequests = [`${OUT_OF_REQUESTS} (the run's jobs)`];
  // Another lander on this address used the last request between the run and its jobs.
  const refusedOnce = (
    status,
    headers,
    body = { jobs: [{ ...jobs[0], steps: [step] }] },
    refusal = "{}",
  ) => {
    let refused = false;
    return (now) => {
      if (refused) return Response.json(body);
      refused = true;
      return new Response(refusal, { status, headers: headers(now) });
    };
  };
  for (const [runs, jobAnswers, requests, failures, annotations] of [
    [rateLimited(30 * MINUTE, failed), jobs, [0, 30, 30], []],
    [rateLimited(500 * MINUTE, failed), jobs, [0], outOfRequests],
    [failing, refusedOnce(403, () => ({ "retry-after": "60" })), [0, 0, 1, 1], stepFailed],
    // Both limits refused it, so it waits for the later one.
    [
      failing,
      refusedOnce(403, (now) => ({
        "retry-after": "60",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(now / 1000 + 30 * 60),
      })),
      [0, 0, 30, 30],
      stepFailed,
    ],
    // A secondary rate limit may say so only in its message.
    [
      failing,
      refusedOnce(
        403,
        () => ({}),
        undefined,
        JSON.stringify({ message: "You have exceeded a secondary rate limit." }),
      ),
      [0, 0, 1, 1],
      stepFailed,
    ],
    // A refusal that names no time to wait, or a reset already past on this clock, waits a minute.
    [failing, refusedOnce(429, () => ({ "retry-after": "0" })), [0, 0, 1, 1], stepFailed],
    [
      failing,
      refusedOnce(403, (now) => ({
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(now / 1000 - 60),
      })),
      [0, 0, 1, 1],
      stepFailed,
    ],
    // Each refusal in a row doubles the wait, until the next one falls past the time limit.
    [
      failing,
      () => new Response("{}", { status: 429 }),
      [0, 0, 1, 3, 7, 15, 31, 63, 127, 255],
      outOfRequests,
    ],
    // An answer ends the row: the next refusal waits a minute again.
    [
      failing,
      refusedOnce(429, () => ({})),
      [0, 0, 1, 1, 2],
      stepFailed,
      { 11: refusedOnce(429, () => ({}), []) },
    ],
  ]) {
    const fake = github({ runs: [runs], jobs: jobAnswers, annotations });
    const result = await waitForWindowsCheck(fake);
    assert.deepEqual(
      [result.status, result.failures, fake.requests],
      ["failed", failures, requests],
    );
  }
});

test("the command checks the run of the full commit on origin's GitHub push URL and exits 3 when it did not pass or could not check", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "windows-check-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "before the workflow");
  const before = git("rev-parse", "HEAD");
  fs.mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github/workflows/windows-check-fork.yml"), "on: push\n");
  git("add", ".");
  git("commit", "-q", "-m", "landed");
  const commit = git("rev-parse", "HEAD");
  // Fetches come from a mirror; a push goes to the mirror and to GitHub, whose name it spells in two cases.
  git("remote", "add", "origin", "https://git.cafe/example/app.git");
  git("remote", "set-url", "--add", "--push", "origin", "https://git.cafe/example/app.git");
  git("remote", "set-url", "--add", "--push", "origin", "git@github.com:example/app.git");
  git("remote", "set-url", "--add", "--push", "origin", "https://github.com/Example/App");
  // A lander may run it from any folder of its checkout.
  const cwd = path.join(root, ".github");
  let reason;
  const check = async (target, answers) => {
    const { fetch, sleep, clock, now } = github({ ...answers, commit });
    const lines = [];
    const options = { cwd, log: (line) => lines.push(line), fetch, sleep, clock, now };
    const code = await main([target], options);
    const [{ commit: checked, status, url, ...rest }] = lines.map((line) => JSON.parse(line));
    reason = rest.reason;
    return { code, commit: checked, status, url };
  };
  const unreadable = (checked) => ({ code: 3, commit: checked, status: "unreadable", url: null });

  assert.deepEqual(await check(commit.slice(0, 12), structuredClone(failedRun)), {
    code: 3,
    commit,
    status: "failed",
    url: RUN_URL,
  });
  assert.deepEqual(
    await check(commit, { runs: [{ status: "completed", conclusion: "success" }] }),
    {
      code: 0,
      commit,
      status: "passed",
      url: RUN_URL,
    },
  );
  // A commit from before the workflow has no Windows check, so GitHub is not asked.
  assert.deepEqual(await check(before, { runs: [new Error("asked GitHub")] }), {
    code: 0,
    commit: before,
    status: "none",
    url: null,
  });
  // GitHub runs the pushed commit, not the one a replace ref shows in this checkout.
  git("replace", commit, before);
  assert.equal((await check(commit, structuredClone(failedRun))).status, "failed");
  git("replace", "-d", commit);

  // A check that cannot run reports why on the result line its callers read.
  assert.deepEqual(await check("no-such-commit", {}), unreadable("no-such-commit"));
  assert.equal(reason, "unknown commit no-such-commit");
  git("remote", "set-url", "--add", "--push", "origin", "https://github.com/example/fork.git");
  assert.deepEqual(await check(commit, structuredClone(failedRun)), unreadable(commit));
  assert.match(reason, /several GitHub repositories \(example\/app, example\/fork\)/);

  // A commit whose tree git cannot read is unreadable, not a commit without the workflow.
  const tree = git("rev-parse", `${commit}^{tree}`);
  const object = path.join(root, ".git/objects", tree.slice(0, 2), tree.slice(2));
  fs.chmodSync(object, 0o666);
  fs.rmSync(object);
  assert.deepEqual(await check(commit, { runs: [new Error("asked GitHub")] }), unreadable(commit));
  assert.match(reason, /cannot read/);
});

test("only GitHub remotes name a repository, with or without credentials, a port or .git", () => {
  for (const [url, repository] of [
    ["https://github.com/GigaZoro/CodeShip.git", "GigaZoro/CodeShip"],
    ["https://x-access-token:secret@github.com/GigaZoro/CodeShip", "GigaZoro/CodeShip"],
    ["https://GitHub.com/GigaZoro/CodeShip/", "GigaZoro/CodeShip"],
    ["git@github.com:GigaZoro/CodeShip.git", "GigaZoro/CodeShip"],
    ["git@github.com:/GigaZoro/CodeShip.git", "GigaZoro/CodeShip"],
    ["github.com:GigaZoro/CodeShip.git", "GigaZoro/CodeShip"],
    ["ssh://git@github.com/GigaZoro/CodeShip.git", "GigaZoro/CodeShip"],
    ["ssh://git@github.com:22/GigaZoro/CodeShip.git", "GigaZoro/CodeShip"],
    ["ssh://git@ssh.github.com:443/GigaZoro/CodeShip.git", "GigaZoro/CodeShip"],
    ["https://ssh.github.com/GigaZoro/CodeShip.git", null],
    ["https://github.com.example.invalid/GigaZoro/CodeShip.git", null],
    ["https://github.com/GigaZoro/CodeShip/tree/main", null],
    ["https://git.cafe/GigaZoro/CodeShip.git", null],
    ["C:/Users/fixture/origin.git", null],
  ]) {
    assert.equal(githubRepository(url), repository, url);
  }
});

test("windows-check-fork.yml supports workflow_dispatch with ref and base while keeping push on main", () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "..", "workflows", "windows-check-fork.yml"),
    "utf8",
  );
  assert.match(workflow, /push:\s*\n\s*branches:\s*\[main\]/);
  assert.match(workflow, /workflow_dispatch:\s*\n\s*inputs:/);
  assert.match(workflow, /\n\s+ref:\s*\n/);
  assert.match(workflow, /\n\s+base:\s*\n/);
  assert.match(
    workflow,
    /ref:\s*\$\{\{\s*github\.event_name == 'workflow_dispatch' && inputs\.ref \|\| github\.sha\s*\}\}/,
  );
  assert.match(
    workflow,
    /BEFORE:\s*\$\{\{\s*github\.event_name == 'workflow_dispatch' && inputs\.base \|\| github\.event\.before\s*\}\}/,
  );
});

test("windows-check-fork.yml runs named tests in one job without a desktop package, else every part", () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "..", "workflows", "windows-check-fork.yml"),
    "utf8",
  );
  assert.match(workflow, /\n {6}tests:\n(?: {8}.*\n)* {8}default: ""\n/);
  assert.match(workflow, /\n {4}name: Desktop package\n {4}if: \$\{\{ !inputs\.tests \}\}\n/);
  const [, named, all] = /part: \$\{\{ fromJSON\(inputs\.tests && '(.*?)' \|\| '(.*?)'\) \}\}/.exec(
    workflow,
  );
  assert.deepEqual(JSON.parse(named), ["tests"]);
  assert.deepEqual(JSON.parse(all), ["checks", ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${n}/8`)]);
  // The names reach PowerShell as an environment variable: a file name can hold script.
  assert.deepEqual(workflow.match(/^.*\$\{\{[^}]*inputs\.tests[^}]*\}\}.*$/gm), [
    "run-name: Windows ${{ inputs.tests && 'edited tests' || 'landing shards' }} ${{ github.sha }}",
    "    if: ${{ !inputs.tests }}",
    `        part: \${{ fromJSON(inputs.tests && '${named}' || '${all}') }}`,
    "          T3_WINDOWS_CHECK_TESTS: ${{ inputs.tests }}",
  ]);
});

test("dispatchWindowsCheck posts workflow_dispatch inputs, waits for the matching branch run, and returns failure diagnostics", async () => {
  const base = "1".repeat(40);
  const branch = "landing-win-check/test-run";
  const requests = [];
  let runPolls = 0;
  const fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    requests.push({
      method: init.method ?? "GET",
      pathname,
      body: init.body ? JSON.parse(init.body) : null,
      auth: init.headers?.authorization,
    });
    if (
      init.method === "POST" &&
      pathname === "/repos/example/app/actions/workflows/windows-check-fork.yml/dispatches"
    ) {
      return new Response(null, { status: 204 });
    }
    if (pathname === "/repos/example/app/actions/workflows/windows-check-fork.yml/runs") {
      if (searchParams.get("per_page") === "30") return Response.json({ workflow_runs: [] });
      assert.equal(searchParams.get("event"), "workflow_dispatch");
      assert.equal(searchParams.get("head_sha"), COMMIT);
      runPolls += 1;
      const runs =
        runPolls === 1
          ? [
              {
                id: 99,
                head_branch: "landing-win-check/other",
                status: "completed",
                conclusion: "success",
                html_url: "https://example.invalid/other",
              },
            ]
          : [
              {
                id: 42,
                head_branch: branch,
                status: "in_progress",
                conclusion: null,
                html_url: RUN_URL,
              },
            ];
      return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
    }
    if (pathname === "/repos/example/app/actions/runs/42") {
      return new Response(
        JSON.stringify({ id: 42, status: "completed", conclusion: "failure", html_url: RUN_URL }),
        { status: 200 },
      );
    }
    if (pathname === "/repos/example/app/actions/runs/42/jobs") {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 7,
              name: "check:changed on Windows",
              conclusion: "failure",
              steps: [{ name: "Check the pushed commits", conclusion: "failure" }],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (pathname === "/repos/example/app/check-runs/7/annotations") {
      return new Response(
        JSON.stringify([
          {
            annotation_level: "failure",
            path: "scripts/foo.test.ts",
            start_line: 12,
            message: "EPERM on Windows",
          },
        ]),
        { status: 200 },
      );
    }
    throw new Error(`unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  let nowMs = 0;
  const tests = ["scripts/foo.test.ts", "scripts/bar.test.ts"];
  const result = await dispatchWindowsCheck({
    repository: "example/app",
    ref: `refs/heads/${branch}`,
    commit: COMMIT,
    base,
    tests,
    token: "test-token",
    fetch,
    sleep: async (ms) => {
      nowMs += ms;
    },
    clock: () => nowMs,
    now: () => nowMs,
  });
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].auth, "Bearer test-token");
  assert.deepEqual(requests[0].body, {
    ref: branch,
    inputs: { ref: COMMIT, base, tests: "scripts/foo.test.ts\nscripts/bar.test.ts" },
  });
  assert.deepEqual(result, {
    status: "failed",
    url: RUN_URL,
    conclusion: "failure",
    failures: [
      'check:changed on Windows: step "Check the pushed commits" failed',
      "scripts/foo.test.ts:12 EPERM on Windows",
    ],
  });
});

/**
 * A fake GitHub for one landing's dispatches: `dispatches` are its answers in order, the last one repeated. Each is a
 * status, or an Error for an answer that got lost, and `created` says after which dispatch GitHub has the run.
 * `listings` are the statuses of the run listings in order, 200 once they are used up. `seconds` lists when each
 * dispatch was sent, and `bodies` what it sent.
 */
function dispatching({ dispatches, created, listings = [] }) {
  let elapsed = 0;
  const seconds = [];
  const bodies = [];
  return {
    seconds,
    bodies,
    elapsed: () => elapsed / 1000,
    options: {
      repository: "example/app",
      ref: `refs/heads/${DISPATCH_BRANCH}`,
      commit: COMMIT,
      base: "1".repeat(40),
      token: "test-token",
      clock: () => elapsed,
      now: () => elapsed,
      sleep: async (ms) => {
        elapsed += ms;
      },
      fetch: async (url, init = {}) => {
        const { pathname } = new URL(url);
        if (init.method === "POST" && pathname.endsWith("/dispatches")) {
          seconds.push(elapsed / 1000);
          bodies.push(JSON.parse(init.body));
          const answer = dispatches[Math.min(seconds.length, dispatches.length) - 1];
          if (answer instanceof Error) throw answer;
          return answer === 204
            ? new Response(null, { status: 204 })
            : new Response('{"message":"Failed to run workflow dispatch"}', { status: answer });
        }
        if (pathname.endsWith("/windows-check-fork.yml/runs")) {
          const status = listings.shift() ?? 200;
          if (status !== 200) return new Response("{}", { status });
          return Response.json({ workflow_runs: seconds.length >= created ? [DISPATCH_RUN] : [] });
        }
        throw new Error(`unexpected request: ${init.method ?? "GET"} ${url}`);
      },
    },
  };
}

test("a dispatch GitHub fails to serve is sent again, but not while its run may exist", async () => {
  const lost = new TypeError("fetch failed");
  for (const [name, answers, seconds] of [
    ["a server error", { dispatches: [500, 204], created: 2 }, [0, 10]],
    ["two server errors", { dispatches: [502, 503, 204], created: 3 }, [0, 10, 30]],
    ["a lost answer", { dispatches: [lost, 204], created: 2 }, [0, 10]],
    ["a server error for a dispatch GitHub took", { dispatches: [500], created: 1 }, [0]],
    ["a lost answer for a dispatch GitHub took", { dispatches: [lost], created: 1 }, [0]],
    // Only a listing says that no run exists, so a failed one is asked for again first.
    [
      "a server error for the listing too",
      { dispatches: [500, 204], created: 2, listings: [502] },
      [0, 30],
    ],
  ]) {
    const fake = dispatching(answers);
    const result = await dispatchWindowsCheck(fake.options);
    assert.deepEqual(result, { status: "passed", url: RUN_URL }, name);
    assert.deepEqual(fake.seconds, seconds, name);
    // A landing names no test files. GitHub refuses an input the commit's workflow does not declare.
    const body = { ref: DISPATCH_BRANCH, inputs: { ref: COMMIT, base: "1".repeat(40) } };
    assert.deepEqual(
      fake.bodies,
      seconds.map(() => body),
      name,
    );
  }
});

test("a dispatch GitHub keeps failing ends unreadable after five retries, and a refused one at once", async () => {
  const failing = dispatching({ dispatches: [500], created: Infinity });
  assert.deepEqual(await dispatchWindowsCheck(failing.options), {
    status: "unreadable",
    url: WORKFLOW_URL,
    reason:
      'GitHub refused to dispatch windows-check-fork.yml for example/app: HTTP 500 ({"message":"Failed to run workflow dispatch"}).',
  });
  assert.deepEqual(failing.seconds, [0, 10, 30, 70, 150, 310]);

  const refused = dispatching({ dispatches: [422], created: Infinity });
  const result = await dispatchWindowsCheck(refused.options);
  assert.equal(result.status, "unreadable");
  assert.match(result.reason, /HTTP 422/);
  assert.deepEqual([refused.seconds, refused.elapsed()], [[0], 0]);
});

test("prePushWindowsCheckPlan checks platform, GitHub remote, and base workflow_dispatch support", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "windows-check-plan-")));
  const git = (...args) => {
    const r = require("node:child_process").spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("remote", "add", "origin", "https://github.com/example/app.git");
    fs.mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".github/workflows/windows-check-fork.yml"),
      "on:\n  push:\n    branches: [main]\n",
    );
    git("add", ".");
    git("commit", "-m", "push only");
    const pushOnly = git("rev-parse", "HEAD");

    fs.writeFileSync(
      path.join(root, ".github/workflows/windows-check-fork.yml"),
      "on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n    inputs:\n      ref: {}\n      base: {}\n",
    );
    git("add", ".");
    git("commit", "-m", "with dispatch");
    const withDispatch = git("rev-parse", "HEAD");

    // Bootstrap guard: base without workflow_dispatch returns status: "none".
    assert.equal(
      prePushWindowsCheckPlan({
        cwd: root,
        remote: "origin",
        commit: withDispatch,
        base: pushOnly,
        platform: "linux",
      }).run,
      false,
    );
    // Windows hosts already execute check:changed locally.
    assert.equal(
      prePushWindowsCheckPlan({
        cwd: root,
        remote: "origin",
        commit: withDispatch,
        base: withDispatch,
        platform: "win32",
      }).run,
      false,
    );
    // Linux/macOS against a base that declares workflow_dispatch must dispatch.
    assert.deepEqual(
      prePushWindowsCheckPlan({
        cwd: root,
        remote: "origin",
        commit: withDispatch,
        base: withDispatch,
        platform: "linux",
      }),
      { run: true, repository: "example/app" },
    );
    // Only GitHub packages the desktop app for Linux and Windows, so a Windows host dispatches for a packaging change.
    fs.mkdirSync(path.join(root, "scripts"));
    fs.writeFileSync(path.join(root, "scripts/build-desktop-artifact.ts"), "// packaging\n");
    git("add", ".");
    git("commit", "-m", "packaging");
    assert.deepEqual(
      prePushWindowsCheckPlan({
        cwd: root,
        remote: "origin",
        commit: git("rev-parse", "HEAD"),
        base: withDispatch,
        platform: "win32",
      }),
      { run: true, repository: "example/app" },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
