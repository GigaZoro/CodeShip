// What the landing-turn.*.test.cjs files share. Requiring it also clears git's environment.
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const {
  LEASE_REF,
  testing: { checkoutsFolder },
} = require("./landing-turn.cjs");
const { ACTIVE_TOKEN_ENV } = require("./worktree-lock.cjs");

// `land` runs git itself, so its rebase needs an identity on a runner without one. A hook exports GIT_DIR
// and GIT_INDEX_FILE. Git for Windows opens /dev/null, not os.devNull (\\.\nul).
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
delete process.env.T3_LANDING_REMOTE_HOST;
delete process.env.T3_LANDING_REMOTE_DIR;
// A landing keeps its checkouts in the user's cache folder; the tests' go to one of their own, gone with the process.
const cache = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "landing-turn-cache-")));
process.on("exit", () => {
  try {
    fs.rmSync(cache, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Best-effort temp cache cleanup at process exit.
  }
});
Object.assign(process.env, {
  XDG_CACHE_HOME: cache,
  GIT_CONFIG_GLOBAL: "/dev/null",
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
const LANDING_UPDATES = [
  { localSha: "1".repeat(40), remoteRef: "refs/heads/main" },
  { localSha: ZERO, remoteRef: LEASE_REF },
];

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
  const clone = (name) => {
    const dir = path.join(root, name);
    git(root, "clone", "-q", origin, dir);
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

/** Apply one real lease push before reporting transport failure, optionally making the next read fail too. */
function loseNextAnswer(lander, origin, git, disconnect = false) {
  const marker = path.join(origin, "drop-ack");
  fs.writeFileSync(marker, "");
  const wrapper = path.join(origin, "lose-next-answer.cjs");
  // Drop git-receive-pack's post-advertisement status report on the first lease push so git push fails
  // consistently (including --atomic on Apple Git 2.39, which ignores a non-zero exit after report-status).
  fs.writeFileSync(
    wrapper,
    [
      'const { spawn, spawnSync } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const [disconnectFlag, repo] = process.argv.slice(2);",
      "const disconnect = disconnectFlag === '1';",
      'const marker = path.join(repo, "drop-ack");',
      'const child = spawn("git-receive-pack", [repo], { stdio: ["pipe", "pipe", "inherit"] });',
      "let sawLeaseRef = false;",
      "let stdinText = '';",
      "process.stdin.on('data', (chunk) => {",
      "  if (!sawLeaseRef && stdinText.length < 65536) {",
      "    stdinText += chunk.toString('latin1');",
      "    if (stdinText.includes('refs/heads/landing-lease/main')) sawLeaseRef = true;",
      "  }",
      "  child.stdin.write(chunk);",
      "});",
      "process.stdin.on('end', () => child.stdin.end());",
      "let advertised = false;",
      "let stdoutTail = Buffer.alloc(0);",
      "const buffered = [];",
      "child.stdout.on('data', (chunk) => {",
      "  if (!advertised) {",
      "    const combined = Buffer.concat([stdoutTail, chunk]);",
      "    const flushIndex = combined.indexOf(Buffer.from('0000'));",
      "    if (flushIndex === -1) {",
      "      process.stdout.write(chunk);",
      "      stdoutTail = combined.subarray(Math.max(0, combined.length - 3));",
      "      return;",
      "    }",
      "    const endOfAd = flushIndex + 4;",
      "    const adChunkLen = endOfAd - stdoutTail.length;",
      "    if (adChunkLen > 0) process.stdout.write(chunk.subarray(0, adChunkLen));",
      "    advertised = true;",
      "    if (adChunkLen < chunk.length) buffered.push(chunk.subarray(adChunkLen));",
      "    return;",
      "  }",
      "  buffered.push(chunk);",
      "});",
      "child.on('close', (code) => {",
      "  if (code !== 0) process.exit(code ?? 1);",
      "  if (sawLeaseRef && fs.existsSync(marker)) {",
      "    const hasLease = spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/landing-lease/main']).status === 0;",
      "    if (hasLease) {",
      "      fs.rmSync(marker);",
      "      if (disconnect) fs.renameSync(path.join(repo, 'HEAD'), path.join(repo, 'HEAD-away'));",
      "      process.exit(1);",
      "    }",
      "  }",
      "  for (const part of buffered) process.stdout.write(part);",
      "  process.exit(0);",
      "});",
    ].join("\n"),
  );
  const execPath = process.execPath.replaceAll("\\", "/");
  const wrapperPath = wrapper.replaceAll("\\", "/");
  git(
    lander,
    "config",
    "remote.origin.receivepack",
    `"${execPath}" "${wrapperPath}" ${disconnect ? "1" : "0"}`,
  );
  return {
    marker,
    reconnect: () => fs.renameSync(path.join(origin, "HEAD-away"), path.join(origin, "HEAD")),
  };
}

/**
 * A local socket the fixture's git hooks and wrappers report to. `command(name)` is a shell command that says `name`
 * and waits for an answer: it exits 0 once answered, 1 when the socket closes or after 20 s. `onSignal(name, answer)`
 * hears each, so a test acts at that moment and answers when the waiting git call may go on.
 */
async function signalServer(root, onSignal) {
  const sockets = new Set();
  const failures = [];
  const idleWaiters = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      if (sockets.size === 0) for (const resolve of idleWaiters.splice(0)) resolve();
    });
    // Windows resets the connection of a waiting process whose tree a landing ends; that wait is simply over.
    socket.on("error", (error) => {
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") failures.push(error);
    });
    socket.once("data", (data) => onSignal(String(data).trim(), () => socket.end("go\n")));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const script = path.join(root, "signal.js");
  fs.writeFileSync(
    script,
    [
      'const net = require("node:net");',
      "const [port, name, mode] = process.argv.slice(2);",
      'const socket = net.connect(Number(port), "127.0.0.1", () => {',
      '  if (mode === "notify") socket.end(name + "\\n", () => process.exit(0));',
      '  else socket.write(name + "\\n");',
      "});",
      "setTimeout(() => process.exit(1), 20000).unref();",
      'socket.on("data", () => process.exit(0));',
      'socket.on("close", () => process.exit(mode === "notify" ? 0 : 1));',
      'socket.on("error", () => process.exit(1));',
    ].join("\n"),
  );
  const { port } = server.address();
  return {
    port,
    /** Resolves once the server has closed every connection it accepted. */
    idle: () =>
      sockets.size === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve)),
    command: (name) => `"${process.execPath}" "${script}" ${port} ${name}`,
    notifyCommand: (name) => `"${process.execPath}" "${script}" ${port} ${name} notify`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      if (failures.length > 0) throw new AggregateError(failures, "a signal's connection failed");
    },
  };
}

/** Logs each ref transaction origin commits; the function it returns reads them, as `{ oldSha, newSha, ref }` lists. */
function logTransactions(origin) {
  const log = path.join(origin, "transactions.log").replaceAll("\\", "/");
  fs.writeFileSync(
    path.join(origin, "hooks", "reference-transaction"),
    `#!/bin/sh\n[ "$1" = committed ] || exit 0\n{ cat; echo; } >> "${log}"\n`,
    { mode: 0o755 },
  );
  return () =>
    (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "")
      .split("\n\n")
      .map((block) =>
        block
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [oldSha, newSha, ref] = line.split(" ");
            return { oldSha, newSha, ref };
          }),
      )
      .filter((updates) => updates.length > 0);
}

/** The transaction that moved origin's main, as `logTransactions` read it. */
function landingTransaction(transactions) {
  const landing = transactions().find((updates) =>
    updates.some(({ ref }) => ref === "refs/heads/main"),
  );
  // HEAD names main in origin, so it appears beside main for its reflog alone.
  return landing?.filter(({ ref }) => ref !== "HEAD");
}

/** Collects what the lander writes to stderr while `run` runs. */
function stderrOf(run) {
  const written = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => written.push(String(chunk)) > 0;
  try {
    return { result: run(), written };
  } finally {
    process.stderr.write = write;
  }
}

/** Whether `pid` still runs; a POSIX process that ended but is not yet reaped does not. */
function running(pid) {
  try {
    // oxlint-disable-next-line t3code/no-raw-process-probe -- a CommonJS test that loads no package
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // EPERM: a process of another user runs there. Anything else, such as a pid that is no number, fails the test
    // rather than pass it as a process that ended.
    if (error.code !== "EPERM") throw error;
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- a plain node test, with no Effect runtime
  if (process.platform === "win32") return true;
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout;
  // macOS flags a killed process that left its group but is still exiting with E.
  return !/^\s*(Z|$)|E/.test(state);
}

/** Copies the lander's record when origin receives its push to main, which is what a waiter reads then. */
function watchPushRecord(git, origin, lander) {
  const hooks = path.join(origin, "hooks");
  const seen = path.join(origin, "seen-record");
  const records = path.join(lander, ".git", "landing-turn");
  fs.mkdirSync(hooks, { recursive: true });
  git(origin, "config", "core.hooksPath", hooks);
  fs.writeFileSync(
    path.join(hooks, "pre-receive"),
    "#!/bin/sh\nwhile read old new ref; do\n" +
      `  [ "$ref" = refs/heads/main ] && cat "${records.replaceAll("\\", "/")}"/* > "${seen.replaceAll("\\", "/")}"\n` +
      "done\nexit 0\n",
    { mode: 0o755 },
  );
  return () => JSON.parse(fs.readFileSync(seen, "utf8"));
}

/** The landing records in the lander's common Git folder, oldest first. */
function readLandings(dir, git) {
  const commonDir = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const file = path.join(commonDir, "t3-landing", "landings.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const REPO_ROOT = path.resolve(__dirname, "../..");
// What the lander and the pre-push hook run with `node`; whatever those require comes with them.
const LANDER_ENTRY_SCRIPTS = [
  ".github/scripts/landing-turn.cjs",
  ".github/scripts/bounded-git.cjs",
  ".github/scripts/release-notes.cjs",
  ".github/scripts/check-changed-receipt.cjs",
];

const RELATIVE_SPECIFIER = /(?:require(?:\.resolve)?\(\s*|\bfrom\s+)["'`](\.\.?\/[^"'`]+)["'`]/g;

/**
 * Copies the lander's scripts into `repo` at their own paths, with every file they reach by a relative
 * `require`, `require.resolve` or `import`/`export ... from`, resolved the way Node resolves it, so a dependency
 * loaded on one platform only (process-tree.cjs needs packages/shared/src/windowsProcessTreeScript.ts on Windows)
 * comes too. Returns the copied paths.
 */
function copyLanderScripts(repo) {
  const pending = [...LANDER_ENTRY_SCRIPTS];
  const copied = new Set();
  while (pending.length > 0) {
    const file = pending.pop();
    if (copied.has(file)) continue;
    copied.add(file);
    const source = path.join(REPO_ROOT, file);
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.copyFileSync(source, path.join(repo, file));
    for (const [, request] of fs.readFileSync(source, "utf8").matchAll(RELATIVE_SPECIFIER)) {
      const resolved = require.resolve(request, { paths: [path.dirname(source)] });
      pending.push(path.relative(REPO_ROOT, resolved).replaceAll("\\", "/"));
    }
  }
  return [...copied].sort();
}

/** Sets up an origin + gated clone fixture with tracked landing scripts, real pre-push hook, and push log. */
function setupGatedRepo({ extraHooks = [] } = {}) {
  const env = setup();
  const { root, origin, git, clone } = env;
  const pushLog = path.join(root, "main-pushes.log");

  const seed = clone("gated-seed");
  copyLanderScripts(seed);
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

  const cloneGated = (name) => {
    const dir = clone(name);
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
    checkoutsFolder(
      fs.realpathSync.native(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")),
    );
  return { root, origin, git, clone, commit, dir, first, second, listed, poolFolder };
}

// Runs a remote command the way execSsh would, with the host's shell standing in for SSH.
function runShell(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) =>
      resolve({
        code,
        signal,
        stopped: false,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stdoutBytes: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
  });
}

module.exports = {
  runShell,
  checkoutFixture,
  foreignGit,
  gitReportsSymrefUpdates,
  QUEUE_PREFIX,
  ELSEWHERE,
  ZERO,
  LANDING_UPDATES,
  setup,
  copyLanderScripts,
  setupGatedRepo,
  watchPushRecord,
  readLandings,
  loseNextAnswer,
  signalServer,
  logTransactions,
  landingTransaction,
  stderrOf,
  running,
};
