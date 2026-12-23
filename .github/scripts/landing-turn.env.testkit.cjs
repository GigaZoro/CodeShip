// The environment and constants the landing-turn.*.test.cjs files share. Requiring it clears git's environment,
// so every testkit module that makes git fixtures requires it first.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// `land` runs git itself, so its rebase needs an identity on a runner without one. A hook exports GIT_DIR
// and GIT_INDEX_FILE.
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
delete process.env.T3_LANDING_REMOTE_HOST;
delete process.env.T3_LANDING_REMOTE_DIR;
delete process.env.T3_LANDING_REMOTE_WORKER;
delete process.env.T3_LANDING_REMOTE_RUN_DIR;
delete process.env.T3CODE_COMMAND_ATTEMPT;
delete process.env.T3CODE_GATE_REPORT;
delete process.env.T3CODE_CLI_PATH;

// A landing keeps its checkouts in the user's cache folder; the tests' go to one of their own, gone with the process.
const cache = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "landing-turn-cache-")));

process.on("exit", () => {
  try {
    fs.rmSync(cache, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Best-effort temp cache cleanup at process exit.
  }
});

// What git's automatic maintenance does depends on its version (2.56 also prunes worktree registrations), and it runs
// detached, so with it on a fixture can lose what its test set up.
const gitConfig = path.join(cache, "gitconfig");
fs.writeFileSync(gitConfig, "[maintenance]\n\tauto = false\n");

Object.assign(process.env, {
  XDG_CACHE_HOME: cache,
  T3CODE_HOME: path.join(cache, "test-t3-home"),
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  // The fixtures' landings are small, so the host's free space decides nothing about them.
  T3_LANDING_MIN_FREE_BYTES: "0",
});

const QUEUE_PREFIX = "refs/heads/landing-lease/queue/";

// What a lease names a machine other than the one the tests run on. A holder there sleeps when the waiter does not.
const ELSEWHERE = "another machine";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// What the pre-push hook hears of a push `land` makes: main moves, and the lease is deleted.
const ZERO = "0".repeat(40);

// oxlint-disable-next-line t3code/no-global-process-runtime -- a plain node test, with no Effect runtime
const POSIX_ONLY = { skip: process.platform === "win32" };
// oxlint-disable-next-line t3code/no-global-process-runtime -- a plain node test, with no Effect runtime
const WINDOWS_ONLY = { skip: process.platform !== "win32" };

module.exports = {
  QUEUE_PREFIX,
  ELSEWHERE,
  EMPTY_TREE,
  ZERO,
  POSIX_ONLY,
  WINDOWS_ONLY,
};
