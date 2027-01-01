const COMMIT = "a".repeat(40);
const RUN_URL = "https://github.com/example/app/actions/runs/7";
const MINUTE = 60 * 1000;
const WALL_START = Date.UTC(2026, 10, 20, 12);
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

module.exports = { COMMIT, RUN_URL, MINUTE, DISPATCH_BRANCH, DISPATCH_RUN, github, dispatching };
