// Dispatches and checks .github/workflows/windows-check-fork.yml (Windows check:changed).
// landing-turn.cjs runs this before pushing to main; CLI mode `windows-check.cjs <commit>` waits for a landed run (exit 0 pass/none, 3 otherwise).
const { execFile, spawnSync } = require("node:child_process");
const os = require("node:os");
const { aborted: whenAborted, promisify } = require("node:util");
const { FAILED_OUTLIERS_TITLE, MINUTE_MS } = require("../../scripts/lib/windows-stall.ts");
const { desktopPackagingChange } = require("./desktop-package-changes.cjs");
const { REAL_HISTORY_ENV } = require("./git-history.cjs");
const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");

const WORKFLOW = "windows-check-fork.yml";
const WORKFLOW_PATH = `.github/workflows/${WORKFLOW}`;
const API = "https://api.github.com";
// Without a token GitHub allows 60 requests an hour per address, which every lander on the machine shares.
const POLL_MS = 3 * 60 * 1000;
// Authenticated workflow_dispatch polling has a 5,000/hr budget, so poll every 30s to avoid holding a landing turn.
const AUTH_POLL_MS = 30 * 1000;
// GitHub creates a push's run within seconds, even while it waits for a runner.
const START_LIMIT_MS = 15 * 60 * 1000;
// The job may run for the workflow's 360 minutes after it waits for a runner.
const FINISH_LIMIT_MS = 400 * 60 * 1000;
// Room to read a run that ends at the finish limit, and its failures; callers allow 420 minutes in all.
const REPORT_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
// GitHub asks a client it refuses to wait at least a minute when it names no time, and longer after each refusal.
const RETRY_MS = 60 * 1000;
// A server error or a lost answer is usually over within minutes. The pauses double from the first, about five minutes
// in all, while the landing's local check runs anyway.
const SERVER_ERROR_RETRY_MS = 10 * 1000;
const SERVER_ERROR_RETRIES = 5;
const MAX_FAILURES = 20;
const NOT_PASSED_EXIT = 3;
// Bounds cancelling a run after the landing stopped waiting, so teardown never waits long on GitHub.
const CANCEL_LIMIT_MS = 2 * 60 * 1000;
// GitHub lists a dispatched run within seconds of the dispatch.
const CANCEL_LOOKUP_MS = 10 * 1000;
const GH_READ_TIMEOUT_MS = 10 * 1000;
const AUTH_REFUSED = Object.freeze({ status: 401, body: null });
const authFailure = (url) => ({
  status: "unreadable",
  url,
  reason:
    "GitHub refused authentication (HTTP 401). Check the configured GitHub token or CLI sign-in.",
});

/** The GitHub owner and repository a remote URL points at, or null for any other host. */
function githubRepository(url) {
  const scp = /^(?:[^@/:]+@)?(?:ssh\.)?github\.com:\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
  if (scp) return `${scp[1]}/${scp[2]}`;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
  const host = parsed.hostname.toLowerCase();
  // GitHub serves SSH on port 443 at ssh.github.com for networks that block port 22.
  if (host !== "github.com" && !(host === "ssh.github.com" && parsed.protocol === "ssh:")) {
    return null;
  }
  const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(parsed.pathname);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * How long GitHub asks this address to wait before its next request, the longer of its two limits; `now` is the wall
 * clock its reset time is on.
 */
function backoffMs(headers, now) {
  const retryAfter = Number(headers.get("retry-after")) * 1000 || 0;
  const reset = Number(headers.get("x-ratelimit-reset"));
  const untilReset =
    headers.get("x-ratelimit-remaining") === "0" && reset > 0 ? reset * 1000 - now() : 0;
  return Math.max(0, retryAfter, untilReset);
}

// A secondary rate limit can refuse with a 403 that only its message tells from a denied request.
const refusedForRateLimit = ({ status, headers }, text) =>
  status === 429 ||
  (status === 403 &&
    (headers.has("retry-after") ||
      headers.get("x-ratelimit-remaining") === "0" ||
      /rate limit/i.test(text)));

function sleepWithSignal(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function requestSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(Math.floor(timeoutMs));
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

function bearerToken(value) {
  const token = typeof value === "string" ? value.trim() : "";
  return /^[a-zA-Z0-9._~+/-]+=*$/.test(token) ? token : null;
}

// Another CLI invocation may have rotated the sign-in while the runner was busy.
// Compare with the value actually sent, and never retry with an empty or unchanged value.
async function renewSignIn(auth, sent, signal) {
  if (!sent || !auth.refreshToken || signal.aborted) return false;
  try {
    const read = auth.refreshToken({ signal });
    const replacement = bearerToken(await Promise.race([read, whenAborted(signal, auth)]));
    if (!replacement || replacement === sent || signal.aborted) return false;
    auth.token = replacement;
    return true;
  } catch {
    // Neither the CLI error nor the rejected response body belongs in a landing log.
    return false;
  }
}

/**
 * GitHub's API as one address sees it: each request first waits until GitHub allows it, on the monotonic `clock`, and
 * one GitHub refuses for its rate limit is sent again then. Resolves to null when GitHub allows none before `deadline`.
 */
function githubApi({ fetch, sleep, clock, now, deadline, auth, signal }) {
  let notBefore = -Infinity;
  let refusals = 0;
  return async (path, { method = "GET", body } = {}) => {
    let retriedAuth = false;
    for (;;) {
      if (signal?.aborted) return { status: 0, body: null, aborted: true };
      if (notBefore > deadline) return null;
      const wait = notBefore - clock();
      if (wait > 0) await sleep(wait, signal);
      if (signal?.aborted) return { status: 0, body: null, aborted: true };
      // A wait can end late, as on a machine that slept.
      const left = deadline - clock();
      if (left <= 0) return null;
      const { token } = auth;
      const headers = {
        accept: "application/vnd.github+json",
        "user-agent": "t3-landing-turn",
        "x-github-api-version": "2022-11-28",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      };
      const init = {
        headers,
        signal: requestSignal(Math.min(REQUEST_TIMEOUT_MS, left), signal),
        ...(method !== "GET" ? { method } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      };
      const response = await fetch(`${API}${path}`, init);
      if (response.status === 401) {
        response.body?.cancel().catch(() => {});
        const remaining = deadline - clock();
        if (retriedAuth || remaining <= 0) return AUTH_REFUSED;
        const readSignal = requestSignal(Math.min(GH_READ_TIMEOUT_MS, remaining), signal);
        if (!(await renewSignIn(auth, token, readSignal))) return AUTH_REFUSED;
        retriedAuth = true;
        continue;
      }
      const text = response.ok ? "" : await response.text();
      const refused = refusedForRateLimit(response, text);
      refusals = refused ? refusals + 1 : 0;
      const backoff = backoffMs(response.headers, now);
      notBefore = clock() + (refused ? Math.max(backoff, RETRY_MS * 2 ** (refusals - 1)) : backoff);
      if (response.ok) {
        // GitHub answers an accepted cancel with 202, whose body may be empty.
        const raw = response.status === 204 ? "" : await response.text();
        return { status: response.status, body: raw ? JSON.parse(raw) : null };
      }
      if (!refused) return { status: response.status, body: null, text };
    }
  };
}

/**
 * The pauses before asking GitHub again after it failed to serve a request. Each call waits for the next one and
 * resolves to true, or to false once they are used up or `signal` aborts.
 */
function serverErrorPauses(sleep, signal) {
  let used = 0;
  return async () => {
    if (used >= SERVER_ERROR_RETRIES || signal?.aborted) return false;
    await sleep(SERVER_ERROR_RETRY_MS * 2 ** used, signal);
    used += 1;
    return !signal?.aborted;
  };
}

const OUT_OF_REQUESTS = "GitHub allows this address no more requests before the time limit.";

async function failuresOf(get, { repository, run, observations, excluded, sleep, signal }) {
  const failures = [];
  const failedOutliers = [];
  // Every read of one report shares these pauses, so an outage cannot multiply them by the number of jobs.
  const pause = serverErrorPauses(sleep, signal);
  const read = async (path, what) => {
    for (;;) {
      let problem;
      let serverFailed;
      try {
        const answer = await get(path);
        if (answer === AUTH_REFUSED) return answer;
        if (answer?.body) return answer.body;
        serverFailed = answer?.status >= 500;
        problem = answer
          ? `GitHub answered ${answer.status} for ${what}.`
          : `${OUT_OF_REQUESTS} (${what})`;
      } catch (error) {
        serverFailed = true;
        problem = `GitHub could not be reached for ${what}: ${error.message}`;
      }
      if (serverFailed && (await pause())) continue;
      failures.push(problem);
      return null;
    }
  };
  const jobs = await read(
    `/repos/${repository}/actions/runs/${run.id}/jobs?per_page=30`,
    "the run's jobs",
  );
  if (jobs === AUTH_REFUSED) return jobs;
  const allJobs = jobs?.jobs ?? [];
  const failed = allJobs.some((job) => job.conclusion === "failure");
  for (const job of allJobs) {
    if (failed && job.conclusion === "cancelled") continue;
    const published = job.steps?.some(
      (step) => step.name === "Publish Windows observations" && step.conclusion === "success",
    );
    if (
      !published &&
      !run.display_title?.startsWith("Windows edited tests ") &&
      (job.conclusion === "success" || job.conclusion === "skipped")
    )
      continue;
    for (const step of job.steps ?? []) {
      if (step.conclusion === "failure") failures.push(`${job.name}: step "${step.name}" failed`);
    }
    const annotations = await read(
      `/repos/${repository}/check-runs/${job.id}/annotations?per_page=50`,
      `the annotations of ${job.name}`,
    );
    if (annotations === AUTH_REFUSED) return annotations;
    const before = observations.length;
    for (const annotation of annotations ?? []) {
      if (
        annotation.title === "Windows edited test excluded" &&
        annotation.annotation_level === "notice"
      ) {
        excluded.add(annotation.message);
      }
      if (
        annotation.title === "Windows landing observations" &&
        annotation.annotation_level === "notice"
      ) {
        try {
          const entries = JSON.parse(annotation.message);
          if (Array.isArray(entries))
            observations.push(
              ...entries.filter(
                (entry) =>
                  typeof entry?.name === "string" &&
                  ["unquarantined", "quarantined", "passed-on-retry"].includes(
                    entry.classification,
                  ),
              ),
            );
        } catch {
          failures.push("Could not read the Windows landing observations.");
        }
      }
      if (
        annotation.title === FAILED_OUTLIERS_TITLE &&
        annotation.annotation_level === "notice" &&
        job.conclusion === "failure"
      ) {
        try {
          const entries = JSON.parse(annotation.message);
          if (Array.isArray(entries)) {
            for (const { file, name, minute } of entries.filter((entry) => entry != null)) {
              if (
                typeof file === "string" &&
                typeof name === "string" &&
                Number.isInteger(minute) &&
                minute >= 0 &&
                minute <= FINISH_LIMIT_MS / MINUTE_MS
              ) {
                failedOutliers.push(
                  `${job.name}: slow failed test at job minute ${minute}: ${file} :: ${name}`,
                );
              }
            }
          }
        } catch {
          failures.push("Could not read the Windows failed test outliers.");
        }
      }
      if (annotation.annotation_level !== "failure") continue;
      // GitHub files a job-level message, such as an exceeded time limit, under the path ".github".
      const where =
        annotation.path === ".github" ? "" : `${annotation.path}:${annotation.start_line} `;
      const text = (annotation.message ?? annotation.title ?? "").split("\n")[0] || "(no message)";
      failures.push(`${where}${text}`);
    }
    if (
      before === observations.length &&
      run.display_title?.startsWith("Windows landing shards ")
    ) {
      for (const step of job.steps ?? []) {
        if (step.conclusion === "failure")
          observations.push({ name: step.name, classification: "unknown" });
      }
    }
  }
  return failures.concat(failedOutliers).slice(0, MAX_FAILURES);
}

/**
 * The abort reason that asks a Windows check to cancel its dispatched run, because nobody can use its result: the local
 * check of the same commit failed, so no attempt can land it, or the command that asked for the run was stopped.
 */
class WindowsRunUnwanted extends Error {
  constructor(message = "The local check failed.") {
    super(message);
    this.name = "WindowsRunUnwanted";
  }
}

const cancelRequested = (signal) =>
  signal?.aborted === true && signal.reason instanceof WindowsRunUnwanted;

/**
 * Cancels the still-running `workflow_dispatch` run on this landing's own `branch`, looking for it for a bounded time
 * when `run` is not known yet, and logs `why`. Never throws: the outcome is logged and returned, and leaves the landing's result as it is.
 */
async function cancelDispatchedRun({
  repository,
  commit,
  branch,
  run,
  why,
  auth,
  fetch,
  sleep,
  clock,
  now,
  log,
}) {
  const deadline = clock() + CANCEL_LIMIT_MS;
  const api = githubApi({ fetch, sleep, clock, now, deadline, auth });
  const finish = (outcome, line) => {
    log(`landing: Windows check: ${line}`);
    return outcome;
  };
  let target = run;
  try {
    while (!target) {
      const found = await findRun(api, { repository, commit, event: "workflow_dispatch", branch });
      target = found.run;
      if (target) break;
      const { answer } = found;
      if (answer === AUTH_REFUSED)
        return finish("refused", "GitHub refused the cancellation lookup (HTTP 401).");
      if (!answer || clock() + CANCEL_LOOKUP_MS >= deadline) {
        return finish("not-found", `found no run of ${branch} to cancel.`);
      }
      await sleep(CANCEL_LOOKUP_MS);
    }
    if (target.status === "completed") return "finished";
    const url = target.html_url ?? `https://github.com/${repository}/actions/runs/${target.id}`;
    const answer = await api(`/repos/${repository}/actions/runs/${target.id}/cancel`, {
      method: "POST",
    });
    if (answer && answer.status >= 200 && answer.status < 300) {
      return finish("cancelled", `cancelled ${url}: ${why}`);
    }
    const detail = answer
      ? `HTTP ${answer.status}${answer.text ? ` (${answer.text.slice(0, 200).trim()})` : ""}`
      : OUT_OF_REQUESTS;
    return finish("refused", `GitHub did not cancel ${url}: ${detail}`);
  } catch (error) {
    return finish("unreachable", `could not cancel the run of ${branch}: ${error.message}`);
  }
}

function selectWorkflowRun(runs, branch) {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  if (!branch) return runs[0] ?? null;
  return runs.find((candidate) => candidate?.head_branch === branch) ?? null;
}

/**
 * The `event` run of `commit` (on `branch`, when given) from the filtered listing, else from the recent runs: GitHub's
 * filtered index can omit a new dispatch even when the recent runs list contains it. `usedRecent` says the second
 * request was made, and `answer` is the last one GitHub gave.
 */
async function findRun(get, { repository, commit, event, branch, signal }) {
  const runsPath = `/repos/${repository}/actions/workflows/${WORKFLOW}/runs`;
  const perPage = branch ? 10 : 1;
  let answer = await get(`${runsPath}?head_sha=${commit}&event=${event}&per_page=${perPage}`);
  let run = selectWorkflowRun(answer?.body?.workflow_runs, branch);
  const usedRecent = Boolean(answer?.body) && !run && !signal?.aborted;
  if (usedRecent) {
    answer = await get(`${runsPath}?per_page=30`);
    const recent = answer?.body?.workflow_runs;
    if (Array.isArray(recent)) {
      run =
        recent.find(
          (entry) =>
            entry?.head_sha === commit &&
            entry.event === event &&
            (!branch || entry.head_branch === branch),
        ) ?? null;
    }
  }
  return { answer, run, usedRecent };
}

/**
 * Waits for the Windows check of `commit` (a full SHA whose tree has the workflow) on `repository` ("owner/name").
 * `unreadable` means GitHub does not show the workflow, never that it passed. Waits on the monotonic `clock`; `now` is
 * the wall clock, read only against GitHub's rate-limit reset time.
 */
async function waitForWindowsCheck({
  repository,
  commit,
  event = "push",
  branch,
  token,
  refreshToken,
  signal,
  pollMs = token ? AUTH_POLL_MS : POLL_MS,
  fetch = globalThis.fetch,
  sleep = sleepWithSignal,
  clock = () => performance.now(),
  now = () => Date.now(),
  log = () => {},
}) {
  const started = clock();
  const auth = { token, refreshToken };
  const get = githubApi({
    fetch,
    sleep,
    clock,
    now,
    deadline: started + FINISH_LIMIT_MS + REPORT_MS,
    auth,
    signal,
  });
  const workflowUrl = `https://github.com/${repository}/actions/workflows/${WORKFLOW}`;
  let run = null;
  let problem = null;
  // Only this landing's own dispatch is cancelled: a push run serves the landed commit, and another branch's run serves
  // another lander.
  const aborted = async () => {
    const result = {
      status: "aborted",
      url: run?.html_url ?? workflowUrl,
      reason: "Windows check aborted.",
    };
    if (!cancelRequested(signal) || event !== "workflow_dispatch" || !branch) return result;
    const cancel = await cancelDispatchedRun({
      repository,
      commit,
      branch,
      run,
      why: signal.reason.message,
      auth,
      fetch,
      sleep,
      clock,
      now,
      log,
    });
    return { ...result, cancel };
  };
  for (;;) {
    if (signal?.aborted) {
      return aborted();
    }
    try {
      let answer;
      let useRecentRuns = false;
      if (run) {
        answer = await get(`/repos/${repository}/actions/runs/${run.id}`);
        if (answer?.body) run = answer.body;
      } else {
        let found;
        ({
          answer,
          run: found,
          usedRecent: useRecentRuns,
        } = await findRun(get, {
          repository,
          commit,
          event,
          branch,
          signal,
        }));
        if (answer?.body) run = found;
      }
      if (answer?.aborted || signal?.aborted) {
        return aborted();
      }
      if (!answer) {
        return { status: "unfinished", url: run?.html_url ?? workflowUrl, reason: OUT_OF_REQUESTS };
      }
      if (answer === AUTH_REFUSED) return authFailure(run?.html_url ?? workflowUrl);
      if (answer.body) {
        problem = null;
      } else if (answer.status === 404 && !run && !useRecentRuns) {
        // GitHub answers 404 for a private repository to a request without a token.
        return {
          status: "unreadable",
          url: workflowUrl,
          reason: `GitHub shows no ${WORKFLOW} for ${repository}, though the commit has it: the repository is private, or GitHub does not know the workflow.`,
        };
      } else {
        problem = `GitHub answered ${answer.status}.`;
      }
    } catch (error) {
      if (signal?.aborted) {
        return aborted();
      }
      problem = `GitHub could not be reached: ${error.message}`;
    }
    if (run?.status === "completed") {
      const url = run.html_url ?? workflowUrl;
      const observations = [];
      const excluded = new Set();
      const report = { repository, run, observations, excluded, sleep, signal };
      const details = () => ({
        ...(observations.length ? { observations } : {}),
        ...(excluded.size ? { excluded: [...excluded] } : {}),
      });
      if (run.conclusion === "skipped") {
        return {
          status: "none",
          url,
          reason: "GitHub skips the Windows check in this repository.",
        };
      }
      const passed = run.conclusion === "success";
      const needsReport =
        !passed || /^Windows (landing shards|edited tests) /.test(run.display_title);
      const failures = needsReport ? await failuresOf(get, report) : [];
      if (signal?.aborted) return aborted();
      if (failures === AUTH_REFUSED) return authFailure(url);
      if (passed) return { status: "passed", url, ...details() };
      return {
        status: "failed",
        url,
        conclusion: run.conclusion,
        failures,
        ...details(),
      };
    }
    const elapsed = clock() - started;
    if (!run && !problem && elapsed >= START_LIMIT_MS) {
      return {
        status: "not-started",
        url: workflowUrl,
        reason: `No ${WORKFLOW} run started for ${commit}.`,
      };
    }
    if (elapsed >= FINISH_LIMIT_MS) {
      return {
        status: "unfinished",
        url: run?.html_url ?? workflowUrl,
        reason: problem ?? "It is still running.",
      };
    }
    await sleep(Math.min(pollMs, FINISH_LIMIT_MS - elapsed), signal);
  }
}

/**
 * Asks GitHub once to start the Windows check. `taken` is null when only GitHub's run list can tell: it can take a
 * dispatch and still answer with a server error, and its answer can be lost.
 */
async function sendDispatch(api, { repository, commit, branch, base, tests }) {
  let answer;
  try {
    answer = await api(`/repos/${repository}/actions/workflows/${WORKFLOW}/dispatches`, {
      method: "POST",
      body: {
        ref: branch,
        inputs: { ref: commit, base, ...(tests && { tests: tests.join("\n") }) },
      },
    });
  } catch (error) {
    return {
      taken: null,
      reason: `GitHub could not be reached to dispatch ${WORKFLOW}: ${error.message}`,
    };
  }
  if (!answer) return { taken: false, status: "unfinished", reason: OUT_OF_REQUESTS };
  if (answer.status >= 200 && answer.status < 300) return { taken: true };
  const detail = answer.text ? ` (${answer.text.slice(0, 200).trim()})` : "";
  return {
    taken: answer.status >= 500 ? null : false,
    status: "unreadable",
    reason: `GitHub refused to dispatch ${WORKFLOW} for ${repository}: HTTP ${answer.status}${detail}.`,
  };
}

/** A refused sign-in is terminal. Only an inconclusive listing (null) can be retried. */
async function listsDispatchedRun(api, { repository, commit, branch, signal, log }) {
  try {
    const { answer, run } = await findRun(api, {
      repository,
      commit,
      event: "workflow_dispatch",
      branch,
      signal,
    });
    if (answer === AUTH_REFUSED) return answer;
    if (run) return true;
    return answer?.body ? false : null;
  } catch (error) {
    log(`landing: Windows check: GitHub could not be reached for its runs: ${error.message}`);
    return null;
  }
}

/**
 * Dispatches `windows-check-fork.yml` for a temporary ref holding `commit` against `base` and waits for its result.
 * With `tests` the run holds one job, which runs those test files and nothing else.
 */
async function dispatchWindowsCheck({
  repository,
  ref,
  commit,
  base,
  tests,
  token,
  refreshToken,
  signal,
  pollMs = token ? AUTH_POLL_MS : POLL_MS,
  fetch = globalThis.fetch,
  sleep = sleepWithSignal,
  clock = () => performance.now(),
  now = () => Date.now(),
  log = () => {},
}) {
  const workflowUrl = `https://github.com/${repository}/actions/workflows/${WORKFLOW}`;
  if (!token) {
    return {
      status: "unreadable",
      url: workflowUrl,
      reason: `Cannot dispatch ${WORKFLOW} for ${repository}: no GitHub token (GH_TOKEN, GITHUB_TOKEN, or \`gh auth login\`).`,
    };
  }
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
  const auth = { token, refreshToken };
  const started = clock();
  const api = githubApi({
    fetch,
    sleep,
    clock,
    now,
    deadline: started + START_LIMIT_MS,
    auth,
    signal,
  });
  // The wait finds the run of a dispatch GitHub took, and cancels it when the abort asks for that.
  const waitForRun = () =>
    waitForWindowsCheck({
      repository,
      commit,
      event: "workflow_dispatch",
      branch,
      ...auth,
      signal,
      pollMs,
      fetch,
      sleep,
      clock,
      now,
      log,
    });
  const pause = serverErrorPauses(sleep, signal);
  for (;;) {
    const sent = await sendDispatch(api, { repository, commit, branch, base, tests });
    if (sent.taken) return waitForRun();
    if (sent.taken === false) {
      return signal?.aborted
        ? { status: "aborted", url: workflowUrl, reason: "Windows check aborted." }
        : { status: sent.status, url: workflowUrl, reason: sent.reason };
    }
    // A second dispatch would start a second run, so it is sent only once GitHub lists no run of this branch.
    let listed = null;
    while (listed === null) {
      if (!(await pause())) {
        return signal?.aborted
          ? waitForRun()
          : { status: "unreadable", url: workflowUrl, reason: sent.reason };
      }
      log(`landing: Windows check: asking GitHub again after: ${sent.reason}`);
      listed = await listsDispatchedRun(api, { repository, commit, branch, signal, log });
      if (listed === AUTH_REFUSED && !signal?.aborted) return authFailure(workflowUrl);
    }
    if (listed || signal?.aborted) return waitForRun();
  }
}

async function resolveGitHubAuth({ env = process.env, run = promisify(execFile) } = {}) {
  const explicit = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (explicit) return { token: bearerToken(explicit) };
  const cliEnv = { ...env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" };
  delete cliEnv.GH_TOKEN;
  delete cliEnv.GITHUB_TOKEN;
  const read = async (args, signal) => {
    const result = await run("gh", ["auth", "token", "--hostname", "github.com", ...args], {
      env: cliEnv,
      encoding: "utf8",
      windowsHide: true,
      signal,
    });
    return bearerToken(result.stdout);
  };
  // The initial CLI read can rotate an expiring sign-in. Only the local, non-rotating
  // re-read after a 401 is safe to interrupt on the request's short deadline.
  const token = await read([], AbortSignal.timeout(90_000)).catch(() => null);
  return { token, refreshToken: ({ signal }) => read(["--no-refresh"], signal) };
}

// GitHub runs the pushed commit, which a replace ref or graft in this checkout can hide.
const git = (cwd, ...args) =>
  spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...REAL_HISTORY_ENV },
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    ...GIT_CALL_LIMITS,
    windowsHide: true,
  });
const failureOf = (result) => result.error?.message ?? result.stderr.trim();

function resolveGitHubRemote(cwd, remote, { allowDirectUrl = false } = {}) {
  const pushUrls = git(cwd, "remote", "get-url", "--push", "--all", remote);
  if (pushUrls.status !== 0) {
    if (allowDirectUrl) {
      const direct = githubRepository(String(remote ?? "").trim())?.toLowerCase() ?? null;
      return { repository: direct };
    }
    throw new Error(`no push URL for ${remote}: ${failureOf(pushUrls)}`);
  }
  // GitHub's owner and repository names ignore case.
  const repositories = [
    ...new Set(
      pushUrls.stdout.split("\n").map((url) => githubRepository(url.trim())?.toLowerCase()),
    ),
  ].filter(Boolean);
  if (repositories.length === 0) return { repository: null };
  if (repositories.length > 1) {
    throw new Error(
      `${remote} pushes to several GitHub repositories (${repositories.join(", ")}), so the commit has a Windows check in each.`,
    );
  }
  return { repository: repositories[0] };
}

/**
 * Decides whether a pre-push landing from `cwd` to `remote` must dispatch `windows-check-fork.yml` for `commit`
 * against `base`. Local Windows hosts already execute `check:changed` on Windows, so they dispatch only for a desktop
 * packaging change; non-GitHub remotes and default
 * branches that do not yet register `workflow_dispatch` return `{ run: false, result: { status: "none", ... } }`.
 */
function prePushWindowsCheckPlan({
  cwd,
  remote = "origin",
  commit,
  base,
  platform = os.platform(),
}) {
  // A Windows host checks everything but the Linux and Windows desktop package run, which only GitHub has.
  if (platform === "win32" && !desktopPackagingChange({ cwd, base, commit }).run) {
    return {
      run: false,
      result: { status: "none", url: null, reason: "Local check:changed already runs on Windows." },
    };
  }
  let repository;
  try {
    ({ repository } = resolveGitHubRemote(cwd, remote, { allowDirectUrl: true }));
  } catch (error) {
    return { run: false, result: { status: "unreadable", url: null, reason: error.message } };
  }
  if (!repository) {
    return {
      run: false,
      result: { status: "none", url: null, reason: `${remote} does not push to GitHub.` },
    };
  }
  const commitWorkflow = git(
    cwd,
    "ls-tree",
    "--full-tree",
    "--name-only",
    commit,
    "--",
    WORKFLOW_PATH,
  );
  if (commitWorkflow.status !== 0) {
    return {
      run: false,
      result: {
        status: "unreadable",
        url: null,
        reason: `cannot read ${commit}: ${failureOf(commitWorkflow)}`,
      },
    };
  }
  if (commitWorkflow.stdout.trim() === "") {
    return {
      run: false,
      result: { status: "none", url: null, reason: `The commit has no ${WORKFLOW_PATH}.` },
    };
  }
  // GitHub validates workflow_dispatch against the default branch (base). If base does not yet declare
  // workflow_dispatch, dispatching would fail with HTTP 422 before the workflow update itself can land.
  const baseWorkflow = git(cwd, "show", `${base}:${WORKFLOW_PATH}`);
  if (baseWorkflow.status !== 0 || !/^\s*workflow_dispatch\s*:/m.test(baseWorkflow.stdout)) {
    return {
      run: false,
      result: {
        status: "none",
        url: null,
        reason: `${WORKFLOW_PATH} on ${base} does not declare workflow_dispatch yet.`,
      },
    };
  }
  return { run: true, repository };
}

/**
 * Waits for the Windows check of `commit` pushed to `remote`. A commit without the workflow, or a push off GitHub, has
 * none.
 */
async function windowsCheck({ cwd, remote, commit, ...options }) {
  const workflow = git(cwd, "ls-tree", "--full-tree", "--name-only", commit, "--", WORKFLOW_PATH);
  if (workflow.status !== 0) throw new Error(`cannot read ${commit}: ${failureOf(workflow)}`);
  if (workflow.stdout.trim() === "") {
    return { status: "none", url: null, reason: `The commit has no ${WORKFLOW_PATH}.` };
  }
  const { repository } = resolveGitHubRemote(cwd, remote);
  if (!repository) {
    return { status: "none", url: null, reason: `${remote} does not push to GitHub.` };
  }
  return waitForWindowsCheck({ ...options, repository, commit });
}

const passed = (result) => result.status === "passed" || result.status === "none";

async function main(argv, { cwd = process.cwd(), log = console.log, ...options } = {}) {
  const [commit] = argv;
  if (argv.length !== 1 || !commit || commit.startsWith("-")) {
    console.error("usage: windows-check.cjs <commit>");
    return 2;
  }
  let full = commit;
  let result;
  // Callers read the result line, so a check that cannot run reports there too.
  try {
    const resolved = git(cwd, "rev-parse", "--verify", `${commit}^{commit}`);
    if (resolved.status !== 0) throw new Error(`unknown commit ${commit}`);
    full = resolved.stdout.trim();
    result = await windowsCheck({ ...options, cwd, remote: "origin", commit: full });
  } catch (error) {
    result = { status: "unreadable", url: null, reason: error.message };
  }
  log(JSON.stringify({ commit: full, ...result }));
  return passed(result) ? 0 : NOT_PASSED_EXIT;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    },
  );
}

module.exports = {
  WindowsRunUnwanted,
  NOT_PASSED_EXIT,
  WORKFLOW_PATH,
  dispatchWindowsCheck,
  git,
  githubRepository,
  main,
  prePushWindowsCheckPlan,
  resolveGitHubAuth,
  waitForWindowsCheck,
  windowsCheckPassed: passed,
};
