// The repositories and checkouts the landing-turn tests build.

const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ACTIVE_TOKEN_ENV } = require("./worktree-lock.cjs");
const { EMPTY_TREE, QUEUE_PREFIX } = require("./landing-turn.env.testkit.cjs");
const {
  REPO_ROOT,
  discoverScriptGraph,
  resolveLanderEntryScript,
  resolveLanderEntryScripts,
} = require("./landing-scripts.testkit.cjs");

function loadLandingTurnTesting() {
  const entry = resolveLanderEntryScript("landing-turn", REPO_ROOT);
  return require(path.join(REPO_ROOT, entry)).testing;
}

/** Git as anyone but the lander runs it: without a landing's token. */
function foreignGit(cwd, args, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === ACTIVE_TOKEN_ENV) delete env[key];
  }
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...env, ...extraEnv } });
}

function setup() {
  // `.native` also writes out a Windows short name (RUNNER~1), as git does in the paths it prints.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "landing-turn-")));
  const git = (cwd, ...args) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const origin = path.join(root, "origin.git");
  git(root, "init", "--bare", "-b", "main", origin);
  const clone = (name, { partial = false } = {}) => {
    const dir = path.join(root, name);
    if (partial) {
      git(origin, "config", "uploadpack.allowFilter", "true");
      git(root, "clone", "-q", "--filter=blob:none", pathToFileURL(origin).href, dir);
    } else {
      git(root, "clone", "-q", origin, dir);
    }
    return dir;
  };
  const seed = clone("seed");
  fs.copyFileSync(path.join(__dirname, "../../.gitattributes"), path.join(seed, ".gitattributes"));
  fs.writeFileSync(path.join(seed, "base.txt"), "base\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "base");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const commit = (dir, file) => {
    fs.writeFileSync(path.join(dir, file), `${file}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", file);
  };
  const entryMessage = (runId, waitingSince) =>
    JSON.stringify({
      kind: "land",
      host: "fixture",
      run_id: runId,
      waiting_since: new Date(waitingSince).toISOString(),
    });
  // A queue entry's commit as another lander writes it.
  const entryCommit = (dir, runId, waitingSince) =>
    git(dir, "commit-tree", EMPTY_TREE, "-m", entryMessage(runId, waitingSince));
  const updateRefs = (lines) =>
    execFileSync("git", ["-C", origin, "update-ref", "--stdin"], { input: lines.join("") });
  // The entries of many other landers, `[runId, waitingSince]` each, put on origin in a few git calls.
  const seedEntries = (entries) => {
    const folder = fs.mkdtempSync(path.join(root, "entries-"));
    const files = entries.map(([runId, waitingSince], index) => {
      const file = path.join(folder, String(index));
      const author = "Fixture <fixture@example.invalid> 1767225600 +0000";
      fs.writeFileSync(
        file,
        `tree ${EMPTY_TREE}\nauthor ${author}\ncommitter ${author}\n\n${entryMessage(runId, waitingSince)}\n`,
      );
      return file;
    });
    execFileSync("git", ["-C", origin, "hash-object", "-t", "tree", "-w", "--stdin"], {
      input: "",
    });
    const shas = execFileSync(
      "git",
      ["-C", origin, "hash-object", "-t", "commit", "-w", "--stdin-paths"],
      { input: `${files.join("\n")}\n`, encoding: "utf8" },
    )
      .trim()
      .split("\n");
    fs.rmSync(folder, { recursive: true });
    updateRefs(
      entries.map(([runId], index) => `create ${QUEUE_PREFIX}${runId}.1 ${shas[index]}\n`),
    );
    return shas;
  };
  const dropEntries = (runIds) =>
    updateRefs(runIds.map((runId) => `delete ${QUEUE_PREFIX}${runId}.1\n`));
  // The tickets of the queue entries on origin whose names `own` picks.
  const ticketsOn = (own) =>
    git(origin, "for-each-ref", "--format=%(refname) %(objectname)", QUEUE_PREFIX)
      .split("\n")
      .filter(Boolean)
      .map((row) => row.split(" "))
      .filter(([ref]) => own(ref.slice(QUEUE_PREFIX.length)))
      .map(([, sha]) =>
        Date.parse(
          JSON.parse(git(origin, "show", "-s", "--format=%B", sha).split("\n")[0]).waiting_since,
        ),
      );
  return { root, origin, git, clone, commit, entryCommit, seedEntries, dropEntries, ticketsOn };
}

/**
 * Copies the lander's scripts into `repo` at their own paths, with every file they reach by a relative
 * `require`, `require.resolve`, `import(...)`, or `import`/`export ... from`, resolved the way Node
 * resolves it, so a dependency loaded on one platform only (process-tree.cjs needs
 * packages/shared/src/windowsProcessTreeScript.ts on Windows) comes too. Returns the copied paths.
 */
function copyLanderScripts(repo, sourceRoot = REPO_ROOT) {
  const { allFiles } = discoverScriptGraph(resolveLanderEntryScripts(sourceRoot), sourceRoot);
  for (const file of allFiles) {
    const source = path.join(sourceRoot, file);
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.copyFileSync(source, path.join(repo, file));
  }
  return allFiles;
}

const RECORD_PASS =
  `require(${JSON.stringify(path.join(__dirname, "check-changed-receipt.cjs"))})` +
  ".recordPass(process.cwd(), process.env.TREE, process.env.BASE, { epoch: null })";

/** A `vp` whose check:changed passes and records that, as a landing needs before it pushes. */
function passingVp() {
  const { shellQuote } = loadLandingTurnTesting();
  return `#!/bin/sh
if [ "$1 $2" = "run check:changed" ]; then
  TREE=$(git rev-parse HEAD^{tree}) BASE=$3 exec ${shellQuote(process.execPath)} -e ${shellQuote(RECORD_PASS)}
fi
`;
}

/**
 * A landing host simulated by a shell with its own HOME and TMPDIR. Origin gets the lander's scripts and the host a
 * clone of origin where a remote landing looks for one; its `vp` is reachable only through ~/.config/vite-plus/env,
 * which proves the remote run sources that file.
 */
function simulatedRemoteHost({ root, git, clone, cloneGated }, extraEnv = {}) {
  if (!cloneGated) {
    const seed = clone("seed-scripts");
    copyLanderScripts(seed);
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "add landing scripts");
    git(seed, "push", "-q", "origin", "HEAD:main");
  }
  const home = path.join(root, "remote-home");
  const bin = path.join(root, "remote-bin");
  const tmp = path.join(root, "remote-tmp");
  for (const dir of [path.join(home, ".config", "vite-plus"), bin, tmp]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const checkout = (cloneGated ?? clone)(path.join("remote-home", "CodeShip"));
  fs.writeFileSync(path.join(bin, "vp"), passingVp(), { mode: 0o755 });
  fs.writeFileSync(
    path.join(home, ".config", "vite-plus", "env"),
    `export PATH=${loadLandingTurnTesting().shellQuote(`${bin}:${path.dirname(process.execPath)}`)}:"$PATH"\n`,
  );
  return { checkout, tmp, env: { ...process.env, HOME: home, TMPDIR: tmp, ...extraEnv } };
}

function reviewHome(home, verifier, id) {
  const { DatabaseSync } = require("node:sqlite");
  const env = {
    HOME: home,
    USERPROFILE: home,
    T3CODE_HOME: path.join(home, ".t3"),
    REVIEW_DISPATCH_STATE_DIR: path.join(home, "dispatch"),
    REVIEW_RECEIPT_STATE_DIR: path.join(home, "receipts"),
  };
  const tools = path.join(home, ".agents", "tools");
  const data = path.join(env.T3CODE_HOME, "userdata");
  for (const dir of [tools, data, env.REVIEW_DISPATCH_STATE_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.symlinkSync(verifier, path.join(tools, "review-receipt.mjs"));
  fs.writeFileSync(path.join(data, "environment-id"), id);
  const database = path.join(data, "statev2.sqlite");
  const reviews = new DatabaseSync(database);
  reviews.exec(`CREATE TABLE orchestration_v2_projection_subagents (
    subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, status TEXT,
    driver TEXT, provider_instance_id TEXT, completed_at TEXT, payload_json TEXT)`);
  reviews.close();
  const ledger = path.join(env.REVIEW_DISPATCH_STATE_DIR, "rounds.sqlite");
  const dispatch = new DatabaseSync(ledger);
  dispatch.exec(`CREATE TABLE rounds (item INTEGER, head TEXT, reviewed TEXT, cause TEXT,
      round INTEGER, tier INTEGER, started_at TEXT);
    CREATE TABLE review_seats (item INTEGER, head TEXT, reviewer TEXT, chat TEXT,
      restarts INTEGER, restart_reason TEXT, started_at TEXT)`);
  dispatch.close();
  return { env, database, ledger };
}

function seedReview(home, { base, head, tree, untagged }) {
  const { DatabaseSync } = require("node:sqlite");
  const taskId = "task:whole";
  const reviewer = "codex";
  const now = "2026-12-30T09:00:00.000Z";
  if (!untagged) {
    const dispatch = new DatabaseSync(home.ledger);
    dispatch
      .prepare("INSERT INTO rounds VALUES (?, ?, NULL, 'whole', 1, 2, ?)")
      .run(23400, head, now);
    dispatch
      .prepare("INSERT INTO review_seats VALUES (?, ?, ?, ?, 0, NULL, ?)")
      .run(23400, head, reviewer, "author", now);
    dispatch.close();
  }
  const reviews = new DatabaseSync(home.database);
  reviews
    .prepare(
      "INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, 'completed', ?, ?, ?, ?)",
    )
    .run(
      taskId,
      "author",
      "reviewer",
      reviewer,
      reviewer,
      now,
      JSON.stringify({
        review: {
          part: 1,
          round: 2,
          subject: { head, base, tree },
          outcome: {
            verdict: "approved",
            reviewer: { driver: reviewer, providerInstanceId: reviewer, executedModel: "fixture" },
          },
        },
      }),
    );
  reviews.close();
  return { taskId, reviewer };
}

async function setupReviewedStack(t, scenario) {
  const verifier = path.join(os.homedir(), ".agents", "tools", "review-receipt.mjs");
  const service = await import(pathToFileURL(verifier).href);
  const machines = {
    source: { codeship_environment_id: "workstation" },
    host: { codeship_environment_id: "publisher" },
  };
  const repo = setupGatedRepo({ manifest: { project: "CodeShip", machines } });
  const { root, git, origin, cloneGated, commitChange } = repo;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = reviewHome(path.join(root, "source-home"), verifier, "workstation");
  const host = reviewHome(path.join(root, "remote-home"), verifier, "publisher");
  const remote = simulatedRemoteHost(repo, host.env);
  const previous = new Map(Object.keys(source.env).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, source.env);
  const cwd = cloneGated("workstation", { partial: scenario === "partial clone" });
  const base = git(origin, "rev-parse", "main");
  git(cwd, "switch", "-qc", "cs/workstation");
  const untagged = scenario === "untagged";
  commitChange(cwd, "first.txt", untagged ? "First change" : "First change AB#23400");
  commitChange(cwd, "last.txt", "Finish the stack");
  const head = git(cwd, "rev-parse", "HEAD");
  const tree = git(cwd, "rev-parse", "HEAD^{tree}");
  const holder = scenario === "host only" ? host : source;
  const { taskId, reviewer } = seedReview(holder, { base, head, tree, untagged });
  const item = untagged ? `commit:${head.slice(0, 12)}` : "AB#23400";
  const recorded = service.recordApprovalReceipt(
    { item, reviewed_commit: head, base, reviewer, round: 1, tier: 2, verdict: "approved" },
    { worktree: cwd, taskId, env: holder.env },
  );
  assert.equal(recorded.ok, true, recorded.reason);
  assert.equal(
    service.findCoveringApproval(cwd, { base, head, item, env: source.env }).covered,
    holder === source,
  );
  assert.equal(
    service.findCoveringApproval(cwd, { base, head, item, env: host.env }).covered,
    holder === host,
  );
  if (scenario === "prior veto") {
    service.recordApprovalReceipt(
      { item, reviewed_commit: head, base, reviewer, round: 1, tier: 2, verdict: "blocked" },
      { worktree: cwd },
    );
  }
  return { ...repo, remote, cwd, base, head, host, source };
}

/** Sets up an origin + gated clone fixture with tracked landing scripts, real pre-push hook, and push log. */
function setupGatedRepo({ extraHooks = [], manifest } = {}) {
  const env = setup();
  const { root, origin, git, clone } = env;
  const pushLog = path.join(root, "main-pushes.log");

  const seed = clone("gated-seed");
  copyLanderScripts(seed);
  if (manifest) fs.writeFileSync(path.join(seed, "machine-config.json"), JSON.stringify(manifest));
  const viteHooksTarget = path.join(seed, ".vite-hooks");
  fs.mkdirSync(viteHooksTarget, { recursive: true });
  // The lock hooks run their check through check-landing-lock.
  for (const hook of [
    "pre-push",
    ...extraHooks,
    ...(extraHooks.length > 0 ? ["check-landing-lock"] : []),
  ]) {
    const src = path.join(__dirname, "../../.vite-hooks", hook);
    const dst = path.join(viteHooksTarget, hook);
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o755);
  }
  fs.mkdirSync(path.join(seed, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(seed, "docs", "release-notes.md"),
    "## 2026-11-27 — Seed release\n\n- Initial gated fixture.\n",
  );
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "seed gated landing scripts and hooks");
  git(seed, "push", "-q", "origin", "HEAD:main");

  // Install after seed push so pushLog tracks only test-initiated main push attempts.
  const hooksDir = path.join(origin, "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(
    path.join(hooksDir, "pre-receive"),
    `#!/bin/sh
while IFS=' ' read -r old_sha new_sha ref_name; do
  if [ "$ref_name" = "refs/heads/main" ]; then
    printf '%s %s\\n' "$old_sha" "$new_sha" >> ${JSON.stringify(pushLog)}
  fi
done
`,
    { mode: 0o755 },
  );

  const cloneGated = (name, options) => {
    const dir = clone(name, options);
    git(dir, "config", "core.hooksPath", ".vite-hooks");
    return dir;
  };
  const commitChange = (dir, file, noteTitle) => {
    fs.writeFileSync(path.join(dir, file), `${file}\n`);
    const slug = noteTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const fragments = path.join(dir, "docs", "release-notes.d");
    fs.mkdirSync(fragments, { recursive: true });
    fs.writeFileSync(
      path.join(fragments, `2026-11-27-${slug}.md`),
      `## 2026-11-27 — ${noteTitle}\n\n- Added ${file}.\n`,
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", noteTitle);
  };
  const readMainPushes = () =>
    fs.existsSync(pushLog)
      ? fs
          .readFileSync(pushLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [oldSha, newSha] = line.split(" ");
            return { oldSha, newSha };
          })
      : [];
  return { ...env, cloneGated, commitChange, readMainPushes };
}

let symrefUpdatesReported;

/**
 * Whether this git passes symbolic-ref updates (HEAD moving to another branch) to the reference-transaction hook.
 * Git 2.43 passes only the new branch's ref, so no hook can refuse `git checkout -b` there.
 */
function gitReportsSymrefUpdates() {
  if (symrefUpdatesReported !== undefined) return symrefUpdatesReported;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "landing-turn-symref-"));
  try {
    const run = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
    run("init", "-q", "-b", "main");
    run(
      "-c",
      "user.name=probe",
      "-c",
      "user.email=probe@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    );
    const seen = path.join(repo, "seen.txt");
    const hook = path.join(repo, ".git", "hooks", "reference-transaction");
    fs.writeFileSync(hook, `#!/bin/sh\ncat >> "${seen.replaceAll("\\", "/")}"\n`, { mode: 0o755 });
    run("checkout", "-q", "-b", "probe");
    symrefUpdatesReported = / HEAD$/m.test(fs.readFileSync(seen, "utf8"));
    return symrefUpdatesReported;
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/** A lander clone whose second commit removes the `gone` package, for tests of kept warm checkouts. */
function checkoutFixture() {
  const { root, origin, git, clone, commit } = setup();
  const dir = clone("lander");
  const write = (file, text = "") => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  write(".gitignore", "node_modules\n*.tsbuildinfo\n");
  write("package.json", "{}\n");
  write("kept/package.json", "{}\n");
  write("gone/package.json", "{}\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "packages");
  const first = git(dir, "rev-parse", "HEAD");
  git(dir, "rm", "-q", "gone/package.json");
  git(dir, "commit", "-qm", "drop gone");
  const second = git(dir, "rev-parse", "HEAD");
  // Normalize worktree paths with path.resolve so assertions match on Windows (C:/ vs C:\) and POSIX.
  const listed = () =>
    git(dir, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => path.resolve(line.slice("worktree ".length)));
  const poolFolder = () =>
    loadLandingTurnTesting().checkoutsFolder(
      fs.realpathSync.native(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")),
    );
  return { root, origin, git, clone, commit, dir, first, second, listed, poolFolder };
}

const EXTRA_BASENAME = /^extra-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

module.exports = {
  foreignGit,
  setup,
  copyLanderScripts,
  passingVp,
  simulatedRemoteHost,
  setupReviewedStack,
  setupGatedRepo,
  gitReportsSymrefUpdates,
  checkoutFixture,
  EXTRA_BASENAME,
};
