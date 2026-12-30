// @test-input ../workflows/windows-check-fork.yml
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];

const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");
const SCRIPT = path.join(__dirname, "align-windows-check-refs.cjs");
const CHECK_BRANCH = "landing-win-check/3f243164";
/** The short-lived branches of the landings that may run beside the check. */
const LANDING_BRANCHES = [
  "landing-lease/main",
  "landing-lease/candidate",
  "landing-lease/queue/3f243164",
  "landing-lease/sync",
  "landing-staging/3f243164",
];

/** An origin with a candidate two commits ahead of main on a check branch, and `runner`, which fetches as actions/checkout does. */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "t3-align-refs-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: path.join(root, "none"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      ...GIT_CALL_LIMITS,
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
    }).trim();
  const origin = path.join(root, "origin");
  git(root, "init", "--quiet", "-b", "main", origin);
  const commit = (message) => {
    const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
    git(origin, ...author, "commit", "--quiet", "--allow-empty", "-m", message);
    return git(origin, "rev-parse", "HEAD");
  };
  const base = commit("base");
  git(origin, "checkout", "--quiet", "-b", CHECK_BRANCH);
  commit("first change");
  const candidate = commit("second change");
  for (const ref of [...LANDING_BRANCHES, "landing-win-check/other", "feature"]) {
    git(origin, "branch", ref, candidate);
  }
  /** The checkout of a run on `candidate`: every branch fetched, HEAD detached at the commit. */
  const runner = (name) => {
    const cwd = path.join(root, name);
    git(root, "init", "--quiet", cwd);
    git(cwd, "remote", "add", "origin", origin);
    git(cwd, "fetch", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*");
    git(cwd, "checkout", "--quiet", "--detach", candidate);
    return cwd;
  };
  const refs = (cwd) => ({
    head: git(cwd, "rev-parse", "--symbolic-full-name", "HEAD"),
    all: git(cwd, "for-each-ref", "--format=%(refname) %(objectname)").split("\n"),
    ahead: git(cwd, "rev-list", "--count", "refs/remotes/origin/main..HEAD"),
    changed: git(cwd, "rev-list", "--count", `${base}..HEAD`),
  });
  const align = (cwd, from) =>
    spawnSync(process.execPath, [SCRIPT, from ?? "push"], { cwd, env, encoding: "utf8" });
  return { origin, base, candidate, git, runner, refs, align };
}

test("AB#14490: a check before the push finds the refs the run on the push finds", (t) => {
  const { origin, base, candidate, git, runner, refs, align } = fixture(t);
  const beforePush = runner("before-push");
  git(beforePush, "checkout", "-q", CHECK_BRANCH);
  assert.equal(refs(beforePush).ahead, "2");
  const { status, stderr } = align(beforePush, base);
  assert.equal(status, 0, stderr);

  // The landing pushes the commit to main and removes the check branch; then the push starts its own run.
  git(origin, "branch", "-f", "main", candidate);
  git(origin, "checkout", "--quiet", "main");
  git(origin, "branch", "-D", CHECK_BRANCH, "--quiet");
  git(origin, "branch", "-D", ...LANDING_BRANCHES, "--quiet");
  const after = runner("on-the-push");
  assert.equal(align(after).status, 0);
  assert.deepEqual(refs(beforePush), refs(after));
  assert.equal(refs(after).head, "HEAD");
  assert.deepEqual(
    refs(after).all,
    ["feature", "main"].map((name) => `refs/remotes/origin/${name} ${candidate}`),
  );
  assert.equal(refs(beforePush).changed, "2", "check:changed still compares with the base");
});

test("a base the candidate does not hold stops the check", (t) => {
  const { base, git, runner, refs, align } = fixture(t);
  const cwd = runner("before-push");
  const before = refs(cwd);
  assert.notEqual(align(cwd, "f".repeat(40)).status, 0);
  assert.notEqual(align(cwd, "main").status, 0);
  assert.deepEqual(refs(cwd), before);
  assert.equal(git(cwd, "rev-parse", "refs/remotes/origin/main"), base);
});

test("the Windows check aligns the refs on both triggers, ahead of the check", () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "../workflows/windows-check-fork.yml"),
    "utf8",
  );
  const step = workflow.indexOf(
    "run: node .github/scripts/align-windows-check-refs.cjs $env:BEFORE",
  );
  assert.ok(step > workflow.indexOf("uses: actions/checkout@"));
  assert.ok(step < workflow.indexOf("vp run check:changed $env:BEFORE"));
  const start = workflow.lastIndexOf("- name:", step);
  assert.doesNotMatch(workflow.slice(start, step), /if:/);
});
