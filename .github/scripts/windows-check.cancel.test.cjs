const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  WindowsRunUnwanted,
  dispatchWindowsCheck,
  waitForWindowsCheck,
} = require("./windows-check.cjs");

const COMMIT = "a".repeat(40);
const BRANCH = "landing-win-check/current";
const RUN_URL = "https://github.com/example/app/actions/runs/7";
const RUNS_PATH = "/repos/example/app/actions/workflows/windows-check-fork.yml/runs";
const CANCEL_PATH = "/repos/example/app/actions/runs/7/cancel";
const MINUTE = 60 * 1000;
const RUNNING = {
  id: 7,
  head_sha: COMMIT,
  event: "workflow_dispatch",
  head_branch: BRANCH,
  html_url: RUN_URL,
  status: "in_progress",
  conclusion: null,
};

/**
 * A fake GitHub for one dispatched run: `listed(listing)` says whether the n-th filtered listing shows it, `recent`
 * whether the recent runs do, `polled` is the run as its own endpoint reads, and `cancel` answers the cancel request.
 */
function github({
  listed = () => true,
  recent = false,
  run = RUNNING,
  polled = run,
  cancel = () => Response.json({}, { status: 202 }),
} = {}) {
  let elapsed = 0;
  let listings = 0;
  const requests = [];
  const hooks = [];
  const fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    requests.push(`${method} ${pathname}`);
    for (const hook of hooks) hook(`${method} ${pathname}`);
    if (method === "POST" && pathname.endsWith("/dispatches"))
      return new Response(null, { status: 204 });
    if (pathname === RUNS_PATH) {
      const shown = searchParams.get("per_page") === "30" ? recent : listed(listings++);
      return Response.json({ workflow_runs: shown ? [run] : [] });
    }
    if (pathname === `/repos/example/app/actions/runs/${run.id}`) return Response.json(polled);
    if (method === "POST" && pathname === CANCEL_PATH) return cancel();
    throw new Error(`unexpected request: ${method} ${url}`);
  };
  return {
    options: {
      repository: "example/app",
      commit: COMMIT,
      event: "workflow_dispatch",
      branch: BRANCH,
      token: "test-token",
      fetch,
      clock: () => elapsed,
      now: () => elapsed,
      sleep: async (ms, signal) => {
        if (!signal?.aborted) elapsed += ms;
      },
    },
    requests,
    cancels: () => requests.filter((request) => request === `POST ${CANCEL_PATH}`).length,
    onRequest: (hook) => hooks.push(hook),
    elapsed: () => elapsed,
  };
}

/** Aborts `controller` for `reason` once the fake GitHub has answered `count` requests. */
function abortAfter(fake, controller, count, reason = new WindowsRunUnwanted()) {
  let seen = 0;
  fake.onRequest(() => {
    seen += 1;
    if (seen === count) queueMicrotask(() => controller.abort(reason));
  });
}

test("an abort after a failed local check cancels the dispatched Windows run once", async () => {
  const fake = github();
  const controller = new AbortController();
  const logs = [];
  abortAfter(fake, controller, 1);
  const result = await waitForWindowsCheck({
    ...fake.options,
    signal: controller.signal,
    log: (line) => logs.push(line),
  });
  assert.equal(result.status, "aborted");
  assert.equal(result.cancel, "cancelled");
  assert.equal(fake.cancels(), 1);
  assert.match(logs.join("\n"), /cancelled .*runs\/7: The local check failed\./);
});

test("a run GitHub lists only after the abort is looked for a bounded time, then cancelled or given up", async () => {
  for (const [shownFrom, outcome, cancels] of [
    [3, "cancelled", 1],
    [Infinity, "not-found", 0],
  ]) {
    const fake = github({ listed: (listing) => listing >= shownFrom });
    const controller = new AbortController();
    controller.abort(new WindowsRunUnwanted());
    const result = await waitForWindowsCheck({
      ...fake.options,
      signal: controller.signal,
      log: () => {},
    });
    assert.equal(result.status, "aborted");
    assert.equal(result.cancel, outcome);
    assert.equal(fake.cancels(), cancels);
    assert.ok(fake.elapsed() <= 2 * MINUTE, `looked for ${fake.elapsed()}ms`);
  }
});

test("a dispatch the local check fails during is looked up and cancelled", async () => {
  const fake = github({ listed: (listing) => listing >= 1 });
  const controller = new AbortController();
  const fetch = fake.options.fetch;
  const result = await dispatchWindowsCheck({
    ...fake.options,
    ref: `refs/heads/${BRANCH}`,
    base: "1".repeat(40),
    signal: controller.signal,
    log: () => {},
    fetch: async (url, init = {}) => {
      if (init.method === "POST" && url.endsWith("/dispatches")) {
        // GitHub took the dispatch, but the landing stopped waiting for its answer.
        await fetch(url, init);
        controller.abort(new WindowsRunUnwanted());
        throw new DOMException("This operation was aborted", "AbortError");
      }
      return fetch(url, init);
    },
  });
  assert.equal(result.status, "aborted");
  assert.equal(result.cancel, "cancelled");
  assert.equal(fake.cancels(), 1);
});

test("a dispatch GitHub answered with a server error has its run cancelled when the local check fails next", async () => {
  const fake = github();
  const controller = new AbortController();
  const { fetch, sleep } = fake.options;
  const result = await dispatchWindowsCheck({
    ...fake.options,
    ref: `refs/heads/${BRANCH}`,
    base: "1".repeat(40),
    signal: controller.signal,
    log: () => {},
    fetch: async (url, init = {}) => {
      const response = await fetch(url, init);
      return url.endsWith("/dispatches") ? new Response("{}", { status: 500 }) : response;
    },
    sleep: async (ms, signal) => {
      controller.abort(new WindowsRunUnwanted());
      await sleep(ms, signal);
    },
  });
  assert.equal(result.status, "aborted");
  assert.equal(result.cancel, "cancelled");
  assert.equal(fake.cancels(), 1);
});

test("a refused or failing cancel is logged and leaves the aborted result as it was", async () => {
  for (const cancel of [
    () => new Response('{"message":"Resource not accessible by integration"}', { status: 403 }),
    () =>
      new Response('{"message":"Cannot cancel a workflow run that is completed."}', {
        status: 409,
      }),
    () => {
      throw new TypeError("fetch failed");
    },
  ]) {
    const fake = github({ cancel });
    const controller = new AbortController();
    const logs = [];
    abortAfter(fake, controller, 1);
    const result = await waitForWindowsCheck({
      ...fake.options,
      signal: controller.signal,
      log: (line) => logs.push(line),
    });
    assert.equal(result.status, "aborted");
    assert.equal(result.reason, "Windows check aborted.");
    assert.notEqual(result.cancel, "cancelled");
    assert.equal(fake.cancels(), 1);
    assert.equal(logs.length, 1);
    assert.ok(fake.elapsed() <= 2 * MINUTE);
  }
});

test("a run another attempt can reuse is never cancelled", async () => {
  const cases = [
    // The landing stopped for another reason, such as a lost turn: its result may still serve the next try.
    { reason: new Error("turn lost") },
    // A push run belongs to the landed commit on main.
    { event: "push", branch: undefined },
    // Another lander's dispatch for the same commit.
    { run: { ...RUNNING, head_branch: "landing-win-check/other" } },
    // A finished run holds a result already.
    { run: { ...RUNNING, status: "completed", conclusion: "success" }, abortAt: 0 },
  ];
  for (const { reason, event, branch, run, abortAt = 1, ...rest } of cases) {
    const fake = github({ run: run ?? { ...RUNNING, ...(event ? { event } : {}) } });
    const controller = new AbortController();
    if (abortAt === 0) controller.abort(reason ?? new WindowsRunUnwanted());
    else abortAfter(fake, controller, abortAt, reason);
    const options = { ...fake.options, ...rest };
    if (event) options.event = event;
    if (event) options.branch = branch;
    const result = await waitForWindowsCheck({
      ...options,
      signal: controller.signal,
      log: () => {},
    });
    const label = JSON.stringify({ reason: reason?.message, event, run });
    assert.equal(result.status, "aborted", label);
    assert.equal(fake.cancels(), 0, label);
  }
});

test("an abort while the run is already known cancels it without looking it up again", async () => {
  const fake = github();
  const controller = new AbortController();
  // The first request lists the run; the abort lands while the second reads it.
  abortAfter(fake, controller, 2);
  const result = await waitForWindowsCheck({ ...fake.options, signal: controller.signal });
  assert.equal(result.cancel, "cancelled");
  assert.deepEqual(fake.requests, [
    `GET ${RUNS_PATH}`,
    "GET /repos/example/app/actions/runs/7",
    `POST ${CANCEL_PATH}`,
  ]);
});

test("a run that finished in the read the abort lands during is not cancelled", async () => {
  const fake = github({ polled: { ...RUNNING, status: "completed", conclusion: "failure" } });
  const controller = new AbortController();
  abortAfter(fake, controller, 2);
  const result = await waitForWindowsCheck({ ...fake.options, signal: controller.signal });
  assert.equal(result.status, "aborted");
  assert.equal(result.cancel, "finished");
  assert.equal(fake.cancels(), 0);
});

test("the cancel finds a new dispatch the filtered listing omits among the recent runs", async () => {
  const fake = github({ listed: () => false, recent: true });
  const controller = new AbortController();
  controller.abort(new WindowsRunUnwanted());
  const result = await waitForWindowsCheck({ ...fake.options, signal: controller.signal });
  assert.equal(result.cancel, "cancelled");
  assert.equal(fake.cancels(), 1);
  assert.equal(fake.elapsed(), 0, "found at once, without waiting for the lookup limit");
});

test("a cancel GitHub accepts with an empty body counts as cancelled", async () => {
  const fake = github({ cancel: () => new Response(null, { status: 202 }) });
  const controller = new AbortController();
  abortAfter(fake, controller, 1);
  const result = await waitForWindowsCheck({ ...fake.options, signal: controller.signal });
  assert.equal(result.cancel, "cancelled");
});

test("a dispatch GitHub accepts just as the local check fails still has its run cancelled", async () => {
  const fake = github();
  const controller = new AbortController();
  const fetch = fake.options.fetch;
  const result = await dispatchWindowsCheck({
    ...fake.options,
    ref: `refs/heads/${BRANCH}`,
    base: "1".repeat(40),
    signal: controller.signal,
    fetch: async (url, init = {}) => {
      const response = await fetch(url, init);
      if (init.method === "POST" && url.endsWith("/dispatches")) {
        controller.abort(new WindowsRunUnwanted());
      }
      return response;
    },
  });
  assert.equal(result.status, "aborted");
  assert.equal(result.cancel, "cancelled");
  assert.equal(fake.cancels(), 1);
});
