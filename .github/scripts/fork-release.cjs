#!/usr/bin/env node
// Steps shared by the fork's release workflows, release-fork.yml, release-fork-macos.yml,
// release-fork-macos-build.yml and release-fork-retry.yml. Plain CommonJS: their jobs
// run it without installing.
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { setTimeout: sleepFor } = require("node:timers/promises");

const PUBLIC_CONFIG = [
  ["clerk_publishable_key", "T3CODE_CLERK_PUBLISHABLE_KEY"],
  ["clerk_jwt_template", "T3CODE_CLERK_JWT_TEMPLATE"],
  ["clerk_cli_oauth_client_id", "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID"],
  ["relay_url", "T3CODE_RELAY_URL"],
];
const SAFE_CONFIG_VALUE = /^[A-Za-z0-9._:/-]+$/;
const SAFE_TAG = /^[A-Za-z0-9._-]+$/;
const CARRIED_PREFIX = "../";
const FEED_FILE_LINE = /^(\s*(?:-\s+)?(?:url|path):\s*)(['"]?)([^'"\s]+)\2[ \t]*$/gm;
const FULL_SHA = /^[0-9a-f]{40}$/;
// The runs of the latest release's macOS workflow share these attempts. A failing run
// replaces itself up to MACOS_IMMEDIATE_ATTEMPTS; the schedule does the rest.
const MACOS_IMMEDIATE_ATTEMPTS = 3;
const MACOS_MAX_ATTEMPTS = 24;
const MACOS_WORKFLOW = "release-fork-macos.yml";
const MACOS_BUILD_WORKFLOW = "release-fork-macos-build.yml";
// Each hosted ARM64 image is a pool of its own, and one can run dry while another has
// runners. Sign runs on Intel because the ARM64 job holds its runner through signing.
// A round that starts at Sign asks each pool's signRunner, so it reaches both Intel images.
const MACOS_POOLS = [
  { runner: "macos-26", signRunner: "macos-26-intel" },
  { runner: "macos-15", signRunner: "macos-15-intel" },
  { runner: "xcode-27", signRunner: "macos-26-intel" },
];
// Only one build of a round reaches Sign, so a new app gets one signing request, and it must go to
// the image that has Macs: in December 2026 this one served 10 of 10 and macos-15-intel 2 of 6.
const MACOS_FIRST_SIGN_RUNNER = "macos-26-intel";
const MACOS_LABELS = MACOS_POOLS.flatMap(({ runner, signRunner }) => [runner, signRunner]);
// All workflows share the 1,000 requests an hour that GitHub allows GITHUB_TOKEN. Waiting for a
// Mac takes under half of them: 6 a look here, and 60 an hour in each build's "Wait for Mac stage".
const MACOS_POLL_MS = 90_000;
const MACOS_API_FAILURES = 10;
// Leaves a job that GitHub ends after six hours enough time to finish a build that starts last.
const MACOS_ASK_MS = 3 * 60 * 60_000;
const SIGN_JOB_NAME = "Desktop macOS arm64 / Sign macOS arm64";
const VERIFY_JOB_NAME = "Desktop macOS arm64 / Verify";
const BUILD_VERIFY_JOB_NAME = "Desktop macOS arm64 / Build and verify macOS arm64";
const WAIT_FOR_SIGNING_STEP = "Wait for signing";
const MACOS_ALERT_THRESHOLD = 3;
const MACOS_FEED = "latest-mac.yml";
// Two minutes in all, as long as the wait between the two tries to publish.
const REQUEST_WAITS_MS = [10_000, 30_000, 80_000];
const RELEASE_TAG = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
const macosTitle = (tag) => `Release (fork) macOS ${tag}`;
const macosBuildTitle = (tag, runner) => `Release (fork) macOS build ${tag} on ${runner}`;
/** What each start stage of release-desktop.yml reads from its own run. */
const MACOS_STAGE_ARTIFACTS = {
  "build-verify": "js-bundle",
  sign: "desktop-stage-mac-arm64",
  verify: "desktop-mac-arm64",
};

/**
 * The public T3 Connect identifiers that development builds read, as
 * `output=value` lines for GITHUB_OUTPUT. A missing one is empty: the build
 * then has no T3 Connect.
 */
function publicConfig(envExample) {
  return PUBLIC_CONFIG.map(([output, name]) => {
    const line = envExample.split("\n").find((entry) => entry.startsWith(`${name}=`));
    const value = line === undefined ? "" : line.slice(name.length + 1).trim();
    if (value !== "" && !SAFE_CONFIG_VALUE.test(value)) {
      throw new Error(`${name} is malformed in .env.example.`);
    }
    return `${output}=${value}`;
  });
}

/**
 * Rewrites a release's latest-mac.yml so another release can serve it.
 * electron-updater's GitHub provider resolves each file against
 * `releases/download/<the latest tag>/`, so `../<tag>/<file>` reaches the
 * release that holds the file. A feed carried before already points there.
 */
function carryMacosFeed(feed, tag) {
  if (!SAFE_TAG.test(tag)) {
    throw new Error(`Release tag '${tag}' is not a plain tag name.`);
  }
  let files = 0;
  const carried = feed.replace(FEED_FILE_LINE, (line, key, quote, file) => {
    files += 1;
    return file.startsWith(CARRIED_PREFIX)
      ? line
      : `${key}${quote}${CARRIED_PREFIX}${tag}/${file}${quote}`;
  });
  if (files === 0) {
    throw new Error(`The latest-mac.yml of ${tag} names no files.`);
  }
  return carried;
}

/** A GitHub API call that failed or answered in part. A later call can succeed. */
class GitHubApiError extends Error {
  get notFound() {
    return this.message.includes("(HTTP 404)");
  }
}

function gh(args) {
  try {
    return execFileSync("gh", ["api", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (cause) {
    const answer = (cause.stderr || cause.message).trim().replace(/\s+/g, " ");
    throw new GitHubApiError(`gh api ${args.join(" ")} failed: ${answer}`, { cause });
  }
}

function githubApi(endpoint) {
  return JSON.parse(gh([endpoint]));
}

/** Repeats `request` while GitHub fails to answer it. "Not found" is an answer. */
async function persist(request, sleep = sleepFor) {
  for (const wait of REQUEST_WAITS_MS) {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof GitHubApiError) || error.notFound) throw error;
      console.error(`::warning::${error.message} Trying again in ${wait / 1000} seconds.`);
    }
    await sleep(wait);
  }
  return request();
}

/** What `request` answers, or undefined when GitHub says that it does not exist. */
async function persistIfFound(request, sleep) {
  try {
    return await persist(request, sleep);
  } catch (error) {
    if (error instanceof GitHubApiError && error.notFound) return undefined;
    throw error;
  }
}

/**
 * Whether `tag` is published. The publishing action checks every file before it publishes, so a
 * published release is complete, and publishing again would delete files that people download.
 */
async function isPublished(tag, sha, { repository, api = githubApi, sleep }) {
  const release = await persistIfFound(
    () => api(`repos/${repository}/releases/tags/${tag}`),
    sleep,
  );
  if (release === undefined || release.draft) return false;
  if (release.target_commitish !== sha)
    throw new Error(`${tag} is already published from ${release.target_commitish}, not ${sha}.`);
  return true;
}

function listPages(api, path, field) {
  const result = [];
  for (let page = 1; ; page++) {
    const batch = api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const members = batch[field];
    result.push(...members);
    if (result.length >= batch.total_count) return result;
    if (members.length === 0) throw new GitHubApiError(`Incomplete GitHub ${field} listing.`);
  }
}

/** The names of a run's artifacts that can still be downloaded. */
function availableArtifacts(repo, runId, api, now) {
  const artifacts = listPages(api, `${repo}/actions/runs/${runId}/artifacts`, "artifacts");
  return artifacts
    .filter((a) => a.expired === false && Date.parse(a.expires_at) > now)
    .map((a) => a.name);
}

function macosPublisherRun(tag, sha, { repository, defaultBranch, api = githubApi }) {
  if (!repository || !defaultBranch || !SAFE_TAG.test(tag) || !FULL_SHA.test(sha)) {
    throw new Error(
      "A repository, default branch, plain release tag and full release SHA are required.",
    );
  }
  const repo = `repos/${repository}`;
  const release = api(`${repo}/releases/tags/${tag}`);
  if (release.draft || release.tag_name !== tag || release.target_commitish !== sha) {
    throw new Error(`The published release ${tag} does not target ${sha}.`);
  }
  const publishedAt = Date.parse(release.published_at);
  if (!Number.isFinite(publishedAt)) throw new Error(`Release ${tag} has no publication time.`);

  function isReleaseRun(run) {
    return (
      run.repository?.full_name === repository &&
      run.head_repository?.full_name === repository &&
      run.path === ".github/workflows/release-fork.yml" &&
      run.head_branch === defaultBranch &&
      run.head_sha === sha &&
      (run.event === "push" || run.event === "workflow_dispatch")
    );
  }

  const lastLine = (release.body ?? "").trimEnd().split(/\r?\n/).at(-1);
  let runId;
  if (lastLine.startsWith("<!-- codeship-publisher-run:")) {
    const marker = /^<!-- codeship-publisher-run: ([1-9]\d*) -->$/.exec(lastLine);
    if (!marker) throw new Error(`Release ${tag} has an invalid publisher marker.`);
    const run = api(`${repo}/actions/runs/${marker[1]}`);
    if (!isReleaseRun(run) || String(run.id) !== marker[1]) {
      throw new Error(
        `Marked publisher ${marker[1]} is not the release workflow on ${defaultBranch} at ${sha}.`,
      );
    }
    runId = run.id;
  } else {
    // A distinct release of the same SHA can have its own bundle and version.
    const runs = listPages(
      api,
      `${repo}/actions/workflows/release-fork.yml/runs?branch=${encodeURIComponent(defaultBranch)}&head_sha=${sha}`,
      "workflow_runs",
    );
    const publishers = runs.filter(
      (run) =>
        isReleaseRun(run) &&
        listPages(api, `${repo}/actions/runs/${run.id}/jobs?filter=all`, "jobs").some(
          (job) =>
            job.name === "Publish GitHub Release" &&
            job.steps?.some(
              (step) =>
                step.name === "Publish release" &&
                step.conclusion === "success" &&
                Date.parse(step.started_at) <= publishedAt &&
                publishedAt <= Date.parse(step.completed_at),
            ),
        ),
    );
    if (publishers.length !== 1) {
      throw new Error(
        `Found ${publishers.length} publisher runs for ${tag} at ${release.published_at}; expected exactly one.`,
      );
    }
    runId = publishers[0].id;
  }

  return runId;
}

// GitHub cancels a job it finds no runner for after about 15 minutes, before any step ran.
function gotNoRunner(job) {
  return (
    ["failure", "cancelled", "timed_out"].includes(job.conclusion) &&
    !job.runner_id &&
    (job.steps ?? []).length === 0
  );
}

function macosLabel(job) {
  return MACOS_LABELS.find((label) => job.labels?.includes(label));
}

function unservedMacosLabels(jobs) {
  return jobs.filter((job) => macosLabel(job) && gotNoRunner(job)).map(macosLabel);
}

function failedOnRunner(job) {
  return job.conclusion === "failure" && Boolean(job.runner_id);
}

/**
 * The apps a build run made itself. The builds of one round also hold copies of the same input,
 * and a copy does not show that the app failed in the build that got the Mac.
 */
function madeHere(jobs) {
  return {
    unsigned: jobs.some((job) => job.name === BUILD_VERIFY_JOB_NAME && Boolean(job.runner_id)),
    signed: jobs.some((job) => job.name === SIGN_JOB_NAME && job.conclusion === "success"),
  };
}

function launchesTheApp(job) {
  return (
    job.name === VERIFY_JOB_NAME ||
    (job.name === BUILD_VERIFY_JOB_NAME &&
      job.steps?.some(
        (step) => step.name === WAIT_FOR_SIGNING_STEP && step.conclusion === "success",
      ))
  );
}

/**
 * The furthest stage a macOS build of `tag` can start from, and the run holding its input:
 * `attach` needs no Mac, `verify` reuses a signed app, `sign` an unsigned one, and
 * `build-verify` the publisher's JS bundle. An app that failed its launch check is signed
 * again, and one that failed to sign is built again.
 */
function macosStagePlan(
  tag,
  sha,
  { repository, defaultBranch, api = githubApi, now = Date.now() },
) {
  const publisher = macosPublisherRun(tag, sha, { repository, defaultBranch, api });
  const repo = `repos/${repository}`;
  const titles = MACOS_POOLS.map(({ runner }) => macosBuildTitle(tag, runner));
  const builds = listPages(
    api,
    `${repo}/actions/workflows/${MACOS_BUILD_WORKFLOW}/runs?event=workflow_dispatch&head_sha=${sha}`,
    "workflow_runs",
  )
    .filter((run) => run.head_branch === tag && titles.includes(run.display_title))
    .sort((a, b) => b.id - a.id);
  const startFrom = (startStage, sourceRun) => ({ startStage, sourceRun });

  let launchFailed = false;
  let signFailed = false;
  let unsignedRun;
  for (const { id } of builds) {
    const artifacts = availableArtifacts(repo, id, api, now);
    const hasSigned = artifacts.includes(MACOS_STAGE_ARTIFACTS.verify);
    const hasUnsigned = artifacts.includes(MACOS_STAGE_ARTIFACTS.sign);
    const jobs = listPages(api, `${repo}/actions/runs/${id}/jobs`, "jobs");
    const launches = jobs.filter(launchesTheApp);
    if (hasSigned && launches.some((job) => job.conclusion === "success"))
      return startFrom("attach", id);
    launchFailed ||= launches.some(failedOnRunner);
    signFailed ||= jobs.some((job) => job.name === SIGN_JOB_NAME && failedOnRunner(job));
    const made = madeHere(jobs);
    if (hasSigned && made.signed && !launchFailed) return startFrom("verify", id);
    if (hasUnsigned && made.unsigned && !signFailed) unsignedRun ??= id;
  }
  if (unsignedRun) return startFrom("sign", unsignedRun);
  if (
    !availableArtifacts(repo, publisher, api, now).includes(MACOS_STAGE_ARTIFACTS["build-verify"])
  ) {
    throw new Error(`Publisher ${publisher} for ${tag} has no available js-bundle artifact.`);
  }
  return startFrom("build-verify", publisher);
}

/**
 * The run holding the signed and launched macOS app of `tag`. One build run per pool asks for
 * a Mac, because GitHub cancels a request it finds none for, and fails that request's whole run.
 */
async function buildMacos(tag, sha, options) {
  const {
    repository,
    defaultBranch,
    github,
    sleep = sleepFor,
    clock = () => performance.now(),
  } = options;
  const { api } = github;
  const repo = `repos/${repository}`;
  const runUrl = (id) => `https://github.com/${repository}/actions/runs/${id}`;
  const deadline = clock() + MACOS_ASK_MS;
  const missed = new Set();
  const noRunner = () => `${[...missed].join(", ")}: no hosted runner was acquired`;
  // Macs update only to the latest release, so an older one asks each pool once.
  const mayAskAgain = () => clock() < deadline && api(`${repo}/releases/latest`).tag_name === tag;

  /** Repeats `read` until it answers. Hours of polling outlast short GitHub API failures. */
  async function poll(read) {
    for (let failures = 0; ;) {
      try {
        const answer = read();
        if (answer !== undefined) return answer;
        failures = 0;
      } catch (error) {
        if (!(error instanceof GitHubApiError)) throw error;
        // GitHub renews the hourly quota, so a refusal for it ends by itself.
        if (!/rate limit/i.test(error.message)) failures += 1;
        if (failures === MACOS_API_FAILURES) throw error;
        console.error(`::warning::${error.message} Trying again.`);
      }
      await sleep(MACOS_POLL_MS);
    }
  }

  function readBuild(id) {
    const { status, conclusion, run_attempt: attempt } = api(`${repo}/actions/runs/${id}`);
    return {
      status,
      conclusion,
      attempt,
      jobs: listPages(api, `${repo}/actions/runs/${id}/jobs`, "jobs"),
    };
  }

  /** The build that got the first Mac, once one did. */
  function firstServedBuild(startStage) {
    const pools =
      startStage === "sign"
        ? MACOS_POOLS
        : MACOS_POOLS.map(({ runner }) => ({ runner, signRunner: MACOS_FIRST_SIGN_RUNNER }));
    const requests = new Set(pools.map((pool) => ({ pool, run: undefined, attempt: 1 })));
    const broken = [];
    return poll(() => {
      for (const request of requests) {
        if (request.run !== undefined) continue;
        request.run = github.dispatchBuild(tag, request.pool);
        console.error(`Asking for ${request.pool.runner}: ${runUrl(request.run)}`);
      }
      const asked = [...requests].map((request) => ({ request, build: readBuild(request.run) }));

      const [first] = asked
        .flatMap(({ request: { run }, build }) =>
          build.jobs
            .filter((job) => macosLabel(job) && job.runner_id)
            .map((job) => ({ run, label: macosLabel(job), at: Date.parse(job.started_at) })),
        )
        .sort((a, b) => a.at - b.at || a.run - b.run);
      if (first) {
        console.error(`::notice::${first.label} serves the build: ${runUrl(first.run)}`);
        return first.run;
      }

      for (const { request, build } of asked) {
        // Until GitHub shows the attempt a rerun started, it still shows the one before.
        if (build.status !== "completed" || build.attempt < request.attempt) continue;
        const labels = unservedMacosLabels(build.jobs);
        for (const label of labels) missed.add(label);
        if (labels.length > 0 && mayAskAgain()) {
          github.rerunFailedJobs(request.run);
          request.attempt = build.attempt + 1;
          console.error(`${labels.join(", ")} had no runner; asking again: ${runUrl(request.run)}`);
          continue;
        }
        if (labels.length === 0) broken.push(runUrl(request.run));
        requests.delete(request);
      }
      if (requests.size > 0) return undefined;
      const reasons = [];
      if (missed.size > 0) reasons.push(noRunner());
      if (broken.length > 0) reasons.push(`failed before reaching a Mac: ${broken.join(", ")}`);
      throw new Error(reasons.join("; "));
    });
  }

  /**
   * Stops the builds that lost. GitHub can report an error for a request it accepted, or show a
   * new attempt late, so this repeats. A build that it cannot stop must not end the one kept.
   */
  function stopOthers(keep) {
    try {
      cancelMacosBuilds({ repository, github, keep });
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      console.error(`::warning::${error.message}`);
    }
  }

  for (;;) {
    const plan = await poll(() =>
      macosStagePlan(tag, sha, { repository, defaultBranch, api, now: options.now }),
    );
    if (plan.startStage === "attach") return plan.sourceRun;
    const id = await firstServedBuild(plan.startStage);
    const build = await poll(() => {
      stopOthers(id);
      const current = readBuild(id);
      return current.status === "completed" ? current : undefined;
    });
    if (build.conclusion === "success") return id;
    const labels = unservedMacosLabels(build.jobs);
    if (labels.length === 0) {
      const failed = build.jobs.filter((job) => !["success", "skipped"].includes(job.conclusion));
      throw new Error(`${runUrl(id)} failed: ${failed.map((job) => job.name).join(", ")}`);
    }
    // Sign or Verify got no runner. The next build starts from what this one finished.
    for (const label of labels) missed.add(label);
    if (!(await poll(mayAskAgain))) throw new Error(noRunner());
  }
}

/** Only one release run builds at a time, so every unfinished build but `keep` is its own to stop. */
function cancelMacosBuilds({ repository, github, keep }) {
  const { workflow_runs: runs } = github.api(
    `repos/${repository}/actions/workflows/${MACOS_BUILD_WORKFLOW}/runs?event=workflow_dispatch&per_page=100`,
  );
  const failures = [];
  for (const run of runs) {
    if (run.status === "completed" || run.id === keep) continue;
    try {
      github.cancel(run.id);
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new GitHubApiError(failures.map((error) => error.message).join(" "), { cause: failures });
  }
}

function githubActions(repository) {
  const post = (path, ...fields) =>
    gh(["--method", "POST", `repos/${repository}/${path}`, ...fields]);
  return {
    api: githubApi,
    dispatchBuild(tag, { runner, signRunner }) {
      const fields = {
        ref: tag,
        "inputs[version]": tag.slice(1),
        "inputs[runner]": runner,
        "inputs[sign_runner]": signRunner,
      };
      const answer = post(
        `actions/workflows/${MACOS_BUILD_WORKFLOW}/dispatches`,
        "-F",
        "return_run_details=true",
        ...Object.entries(fields).flatMap(([name, value]) => ["-f", `${name}=${value}`]),
      );
      return JSON.parse(answer).workflow_run_id;
    },
    dispatchMacos: (tag) =>
      post(
        `actions/workflows/${MACOS_WORKFLOW}/dispatches`,
        "-f",
        `ref=${tag}`,
        "-f",
        `inputs[version]=${tag.slice(1)}`,
      ),
    rerunFailedJobs: (id) => post(`actions/runs/${id}/rerun-failed-jobs`),
    cancel: (id) => post(`actions/runs/${id}/cancel`),
  };
}

function isTaggedMacosRun(run, repository) {
  return (
    run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository &&
    RELEASE_TAG.test(run.head_branch) &&
    run.display_title === macosTitle(run.head_branch)
  );
}

function macosFailureStreak({ repository, api = githubApi }) {
  const { workflow_runs: runs } = api(
    `repos/${repository}/actions/workflows/${MACOS_WORKFLOW}/runs?event=workflow_dispatch&per_page=100`,
  );
  const versions = new Map();
  for (const run of runs) {
    const tag = run.head_branch;
    if (
      run.status !== "completed" ||
      !isTaggedMacosRun(run, repository) ||
      !["success", "failure", "timed_out"].includes(run.conclusion)
    )
      continue;
    if (!versions.has(tag) || run.conclusion === "success") versions.set(tag, run);
  }
  const streak = [];
  for (const run of versions.values()) {
    if (run.conclusion === "success") break;
    streak.push(run);
    if (streak.length === MACOS_ALERT_THRESHOLD) return streak;
  }
  return [];
}

/** The error a failed run reported, or undefined when its job ended without one. */
function macosFailureReason({ id, run_attempt: attempt }, { repository, api = githubApi }) {
  const repo = `repos/${repository}`;
  const { jobs } = api(`${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`);
  const failed = jobs.find((job) => job.conclusion === "failure");
  if (!failed) return undefined;
  return api(`${repo}/check-runs/${failed.id}/annotations?per_page=100`).find(
    ({ annotation_level: level, message }) =>
      level === "failure" && !message.startsWith("Process completed with exit code"),
  )?.message;
}

function macosRuns(tag, sha, { repository, api }) {
  return listPages(
    api,
    `repos/${repository}/actions/workflows/${MACOS_WORKFLOW}/runs?event=workflow_dispatch&head_sha=${sha}`,
    "workflow_runs",
  ).filter((run) => isTaggedMacosRun(run, repository) && run.head_branch === tag);
}

/**
 * Whether the macOS build of the release just published has a run. GitHub can report an error for
 * a run it started, so each try looks for one first. The release is out by then, so a build that
 * did not start is left to the schedule and does not fail it.
 */
async function startMacos(tag, sha, { repository, github, sleep }) {
  try {
    await persist(() => {
      if (macosRuns(tag, sha, { repository, api: github.api }).length === 0)
        github.dispatchMacos(tag);
    }, sleep);
    return true;
  } catch (error) {
    if (!(error instanceof GitHubApiError)) throw error;
    console.error(
      `::warning::${error.message} The schedule of release-fork-retry.yml starts the macOS build.`,
    );
    return false;
  }
}

/**
 * Whether the macOS app of `tag` needs another run. `currentRunId` names the failing run that
 * asks, which is still in progress. Without it, the scheduled catch-up asks.
 */
function recoverMacosRun(tag, sha, options) {
  const { repository, api = githubApi, now = Date.now(), currentRunId, publishedAt } = options;
  const runs = macosRuns(tag, sha, { repository, api });
  const others = runs.filter((run) => String(run.id) !== currentRunId);
  if (others.some((run) => run.status !== "completed" || run.conclusion === "success"))
    return { action: "wait" };
  // The run of an older release asks: the newer release starts its own.
  if (currentRunId !== undefined && others.length === runs.length) return { action: "wait" };

  const attempts = runs.reduce((sum, run) => sum + run.run_attempt, 0);
  if (attempts >= MACOS_MAX_ATTEMPTS)
    throw new Error(`${tag} reached its ${MACOS_MAX_ATTEMPTS}-attempt limit across macOS runs.`);
  if (currentRunId !== undefined)
    return { action: attempts < MACOS_IMMEDIATE_ATTEMPTS ? "dispatch" : "wait" };

  if (!Number.isFinite(publishedAt)) throw new Error(`Release ${tag} has no publication time.`);
  // The release dispatches its own first build; give that dispatch time to appear.
  return { action: now - publishedAt < 600_000 ? "wait" : "dispatch" };
}

function readReleaseAsset(repository, id) {
  return gh([
    "-H",
    "Accept: application/octet-stream",
    `repos/${repository}/releases/assets/${id}`,
  ]);
}

function macosFeedAsset(release) {
  return (release.assets ?? []).find((asset) => asset.name === MACOS_FEED);
}

/** The latest release's tag, and its macOS feed for the next release. Each is absent if there is none. */
async function macosFeedToCarry({
  repository,
  api = githubApi,
  readAsset = (id) => readReleaseAsset(repository, id),
  sleep,
}) {
  const latest = await persistIfFound(() => api(`repos/${repository}/releases/latest`), sleep);
  if (latest === undefined) return {};
  const tag = latest.tag_name;
  const asset = macosFeedAsset(latest);
  if (!asset) return { tag };
  return { tag, feed: carryMacosFeed(await persist(() => readAsset(asset.id), sleep), tag) };
}

/**
 * The macOS recovery of the latest release, with its tag: done once the release serves its
 * own latest-mac.yml (until then it carries the previous release's), else recoverMacosRun's
 * plan. Macs update only to the latest release, so older ones are left alone.
 */
function recoverLatestMacos(options) {
  const { repository, api = githubApi } = options;
  const readAsset = options.readAsset ?? ((id) => readReleaseAsset(repository, id));
  const release = api(`repos/${repository}/releases/latest`);
  const tag = release.tag_name;
  const sha = release.target_commitish;
  if (typeof tag !== "string" || !RELEASE_TAG.test(tag) || !FULL_SHA.test(sha)) {
    throw new Error(`The latest release ${tag} at ${sha} is not a fork release.`);
  }
  const feed = macosFeedAsset(release);
  if (
    feed &&
    readAsset(feed.id)
      .split(/\r?\n/)
      .includes(`version: ${tag.slice(1)}`)
  ) {
    return { action: "done", tag };
  }
  const plan = recoverMacosRun(tag, sha, {
    ...options,
    api,
    publishedAt: Date.parse(release.published_at),
  });
  return { ...plan, tag };
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function releaseTag(version) {
  const tag = `v${version}`;
  if (!RELEASE_TAG.test(tag)) throw new Error("Pass a published version such as 2026.1113.13.");
  return tag;
}

/** The release a macOS workflow was dispatched for, from the tag it runs on. */
function dispatchedRelease(version) {
  const tag = releaseTag(version);
  if (process.env.GITHUB_REF !== `refs/tags/${tag}`)
    throw new Error(`Dispatch this workflow from the published tag ${tag}.`);
  return {
    tag,
    sha: requiredEnv("GITHUB_SHA"),
    repository: requiredEnv("GITHUB_REPOSITORY"),
    defaultBranch: requiredEnv("DEFAULT_BRANCH"),
  };
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === "public-config" && args.length <= 1) {
    const [file = ".env.example"] = args;
    process.stdout.write(`${publicConfig(fs.readFileSync(file, "utf8")).join("\n")}\n`);
    return;
  }
  if (command === "read" && args.length === 1) {
    process.stdout.write(await persist(() => gh(args)));
    return;
  }
  if (command === "published" && args.length === 1) {
    const repository = requiredEnv("GITHUB_REPOSITORY");
    const published = await isPublished(releaseTag(args[0]), requiredEnv("GITHUB_SHA"), {
      repository,
    });
    process.stdout.write(`published=${published}\n`);
    return;
  }
  if (command === "carry-macos-feed" && args.length === 1) {
    const [file] = args;
    const { tag, feed } = await macosFeedToCarry({ repository: requiredEnv("GITHUB_REPOSITORY") });
    if (feed !== undefined) {
      fs.writeFileSync(file, feed);
      process.stdout.write(feed);
    } else if (tag === undefined) {
      console.log("The first release has no macOS update feed to carry.");
    } else {
      console.log(
        `::warning::${tag} has no ${MACOS_FEED}, so Macs fail their update check until this release's macOS build is attached.`,
      );
    }
    return;
  }
  if (command === "start-macos" && args.length === 1) {
    const repository = requiredEnv("GITHUB_REPOSITORY");
    const github = githubActions(repository);
    await startMacos(releaseTag(args[0]), requiredEnv("GITHUB_SHA"), { repository, github });
    return;
  }
  if (command === "build-macos" && args.length === 1) {
    const { tag, sha, repository, defaultBranch } = dispatchedRelease(args[0]);
    const github = githubActions(repository);
    const run = await buildMacos(tag, sha, { repository, defaultBranch, github });
    process.stdout.write(`build_run=${run}\n`);
    return;
  }
  if (command === "macos-stage" && args.length === 1) {
    const { tag, sha, repository, defaultBranch } = dispatchedRelease(args[0]);
    const { startStage, sourceRun } = macosStagePlan(tag, sha, { repository, defaultBranch });
    if (startStage === "attach")
      throw new Error(`Run ${sourceRun} already built ${tag}. ${MACOS_WORKFLOW} attaches it.`);
    process.stdout.write(
      `start_stage=${startStage}\nsource_run=${sourceRun}\nartifact=${MACOS_STAGE_ARTIFACTS[startStage]}\n`,
    );
    return;
  }
  if (command === "cancel-macos-builds" && args.length === 0) {
    const repository = requiredEnv("GITHUB_REPOSITORY");
    cancelMacosBuilds({ repository, github: githubActions(repository) });
    return;
  }
  if (command === "recover-macos" && args.length === 0) {
    const repository = requiredEnv("GITHUB_REPOSITORY");
    const { action, tag } = recoverLatestMacos({
      repository,
      currentRunId: process.env.RUN_ID || undefined,
    });
    process.stdout.write(`${tag}: ${action}\n`);
    if (action === "dispatch") githubActions(repository).dispatchMacos(tag);
    return;
  }
  if (command === "alert-macos-failures" && args.length === 0) {
    const repository = requiredEnv("GITHUB_REPOSITORY");
    const streak = macosFailureStreak({ repository });
    if (streak.length === 0) return;
    const failures = streak.map((run) => {
      const reason = macosFailureReason(run, { repository });
      return `${run.head_branch} (https://github.com/${repository}/actions/runs/${run.id})${reason ? ` — ${reason}` : ""}`;
    });
    throw new Error(`${streak.length} consecutive macOS releases failed: ${failures.join(", ")}`);
  }
  throw new Error(
    "Usage: fork-release.cjs public-config [.env.example] | read <endpoint> | published <version> | carry-macos-feed <latest-mac.yml> | start-macos <version> | build-macos <version> | macos-stage <version> | cancel-macos-builds | recover-macos | alert-macos-failures",
  );
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

module.exports = {
  GitHubApiError,
  MACOS_POOLS,
  MACOS_STAGE_ARTIFACTS,
  buildMacos,
  cancelMacosBuilds,
  carryMacosFeed,
  isPublished,
  macosFailureReason,
  macosFailureStreak,
  macosFeedToCarry,
  macosStagePlan,
  publicConfig,
  recoverLatestMacos,
  startMacos,
};
