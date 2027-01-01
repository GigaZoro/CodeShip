const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  dispatchWindowsCheck,
  resolveGitHubAuth,
  waitForWindowsCheck,
} = require("./windows-check.cjs");
const { RUN_URL, MINUTE, github, dispatching } = require("./windows-check.testkit.cjs");

test("Windows dispatch keeps an explicit environment choice even when invalid or refused", async () => {
  let cliCalls = 0;
  for (const [env, expected] of [
    [{ GH_TOKEN: " first ", GITHUB_TOKEN: "second" }, "first"],
    [{ GH_TOKEN: " ", GITHUB_TOKEN: "second" }, "second"],
    [{ GH_TOKEN: "bad\nvalue", GITHUB_TOKEN: "second" }, null],
  ]) {
    const auth = await resolveGitHubAuth({
      env,
      run: () => {
        cliCalls++;
        return { stdout: "cli" };
      },
    });
    assert.deepEqual(auth, { token: expected });
    const fake = dispatching({ dispatches: [401], created: Infinity });
    const result = await dispatchWindowsCheck({ ...fake.options, ...auth });
    assert.equal(result.status, "unreadable");
    assert.deepEqual(fake.seconds, expected ? [0] : []);
  }
  assert.equal(cliCalls, 0);
});

test("a refusal while reading jobs or annotations cannot silently drop required evidence", async () => {
  for (const conclusion of ["success", "failure"]) {
    for (const inJobs of [true, false]) {
      const fake = github({
        runs: [{ status: "completed", conclusion, display_title: "Windows edited tests check" }],
        jobs: inJobs
          ? 401
          : [
              { id: 11, conclusion },
              { id: 12, conclusion },
            ],
        annotations: { 11: 401 },
      });
      const result = await waitForWindowsCheck({ ...fake, token: "fixed" });
      assert.equal(result.status, "unreadable");
      assert.equal(result.url, RUN_URL);
      assert.match(result.reason, /401/);
      assert.equal(fake.requests.length, inJobs ? 2 : 3);
      assert.equal(fake.elapsed(), 0);
    }
  }
});

test("re-reading a sign-in cannot outlive the dispatch deadline or send after an abort", async () => {
  for (const abort of [true, false]) {
    const fake = dispatching({ dispatches: [401, 204], created: 2 });
    const controller = new AbortController();
    let remaining;
    const result = await dispatchWindowsCheck({
      ...fake.options,
      signal: controller.signal,
      refreshToken: async ({ signal }) => {
        remaining = signal;
        if (abort) {
          queueMicrotask(() => controller.abort());
          return new Promise(() => {});
        }
        await fake.options.sleep(15 * MINUTE);
        return "second";
      },
    });
    assert.equal(result.status, abort ? "aborted" : "unfinished");
    assert.equal(remaining.aborted, abort);
    assert.deepEqual(fake.seconds, [0]);
  }
});

test("a refused dispatch retries the same body once and the listing uses the renewed sign-in", async () => {
  const fake = dispatching({ dispatches: [401, 204], created: 2 });
  const auth = [];
  const result = await dispatchWindowsCheck({
    ...fake.options,
    refreshToken: () => "second",
    fetch: (url, init) => {
      auth.push(init.headers.authorization);
      return fake.options.fetch(url, init);
    },
  });
  assert.equal(result.status, "passed");
  assert.deepEqual(auth, ["Bearer test-token", "Bearer second", "Bearer second"]);
  assert.deepEqual(fake.bodies[0], fake.bodies[1]);
  assert.deepEqual(fake.seconds, [0, 0]);
});

test("a persistent refusal looking for a lost dispatch ends reconciliation without starting another run", async () => {
  const fake = dispatching({ dispatches: [502], created: 1, listings: [401, 401] });
  const result = await dispatchWindowsCheck({ ...fake.options, refreshToken: () => "second" });
  assert.equal(result.status, "unreadable");
  assert.match(result.reason, /401/);
  assert.equal(fake.elapsed(), 10);
  assert.deepEqual(fake.seconds, [0]);
});
