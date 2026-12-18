const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  LEASE_REF,
  testing: { acquireCheckoutSlot, watchStarter },
} = require("./landing-turn.cjs");
const { bindLanding, land, tryAcquire } = require("./landing-turn.api.testkit.cjs");
const { ELSEWHERE, POSIX_ONLY, QUEUE_PREFIX } = require("./landing-turn.env.testkit.cjs");
const { copyLanderScripts, setup } = require("./landing-turn.repo.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");
const { probeProcess } = require("../../packages/shared/src/processProbe.ts");

const ORPHANED = { status: "orphaned" };
// Far past the next look a lander takes for its starter; only a lander that never leaves meets it.
const LEAVE_BOUND_MS = 30_000;

/** A lander with a commit to land, and a holder elsewhere whose turn it waits for. */
function queuedBehindHolder() {
  const fixture = setup();
  const { origin, git, clone, commit } = fixture;
  const lander = clone("lander");
  commit(lander, "mine.txt");
  const held = tryAcquire({
    cwd: clone("holder"),
    remote: origin,
    runId: "holder",
    machine: ELSEWHERE,
  });
  assert.ok(held);
  const entries = () =>
    git(origin, "for-each-ref", "--format=%(refname)", QUEUE_PREFIX).split("\n").filter(Boolean);
  return { ...fixture, lander, held, entries };
}

test("the starter of a process is gone once the process has another parent", () => {
  let parent = 41;
  const orphaned = watchStarter(() => parent);
  assert.equal(orphaned(), false);
  parent = 1;
  assert.equal(orphaned(), true);
});

test("a lander queued for main's turn leaves the queue once the process that started it ended", async () => {
  const { root, origin, git, lander, held, entries } = queuedBehindHolder();
  try {
    let starterEnded = false;
    let queuedWhenEnded = null;
    const result = await land({
      cwd: lander,
      remote: origin,
      check: () => true,
      pollMs: 20,
      orphaned: () => starterEnded,
      sleep: async () => {
        assert.equal(starterEnded, false, "kept waiting after its starter ended");
        // A lander joins the queue in the poll before its first pause.
        queuedWhenEnded = entries();
        starterEnded = true;
      },
    });
    assert.deepEqual(result, ORPHANED);
    assert.equal(queuedWhenEnded.length, 1);
    assert.deepEqual(entries(), []);
    assert.equal(git(origin, "rev-parse", LEASE_REF), held);
    assert.deepEqual(
      recordsOf(lander).map(({ status, failedStep }) => ({ status, failedStep })),
      [{ status: "orphaned", failedStep: "guard" }],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander waiting for a checkout slot leaves that wait once the process that started it ended", async () => {
  const { root, origin, lander, entries } = queuedBehindHolder();
  try {
    const slot = await acquireCheckoutSlot({ cwd: lander, role: "preWait", warmLimit: 1 });
    let starterEnded = false;
    try {
      const result = await land({
        cwd: lander,
        remote: origin,
        warmLimit: 1,
        check: () => assert.fail("checked after its starter ended"),
        orphaned: () => starterEnded,
        waitSlot: () => {
          assert.equal(starterEnded, false, "kept waiting after its starter ended");
          starterEnded = true;
        },
      });
      assert.deepEqual(result, ORPHANED);
    } finally {
      slot.release();
    }
    const next = await acquireCheckoutSlot({
      cwd: lander,
      role: "preWait",
      warmLimit: 1,
      waitSlot: () => assert.fail("waited behind a lander that left"),
    });
    next.release();
    assert.deepEqual(entries(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander stops its check before the wait once the process that started it ended", async () => {
  const { root, origin, lander, entries } = queuedBehindHolder();
  try {
    let starterEnded = false;
    let stopped = false;
    const result = await land({
      cwd: lander,
      remote: origin,
      starterPollMs: 10,
      orphaned: () => starterEnded,
      check: (_turn, _base, _budget, _directory, signal) => {
        starterEnded = true;
        return new Promise((resolve) => {
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a watchdog for a check nobody stops, not a wait for a milestone; it must never fire.
          const passed = setTimeout(resolve, LEAVE_BOUND_MS, true);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(passed);
              stopped = true;
              resolve(false);
            },
            { once: true },
          );
        });
      },
      sleep: () => assert.fail("queued after its starter ended"),
    });
    assert.deepEqual(result, ORPHANED);
    assert.equal(stopped, true);
    assert.deepEqual(entries(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander stops its Windows check before the wait once the process that started it ended", async () => {
  const { root, origin, lander, entries } = queuedBehindHolder();
  try {
    let starterEnded = false;
    let stopped = false;
    const localPassed = Promise.withResolvers();
    const result = await land({
      cwd: lander,
      remote: origin,
      starterPollMs: 10,
      orphaned: () => starterEnded,
      check: () => {
        localPassed.resolve();
        return true;
      },
      // The starter ends once only the Windows check is left to wait for.
      windowsCheck: async ({ signal }) => {
        await localPassed.promise;
        starterEnded = true;
        return new Promise((resolve) => {
          const stop = () => {
            clearTimeout(passed);
            stopped = true;
            resolve({ status: "aborted", url: null, reason: "Windows check aborted." });
          };
          // Past it, a stop is the landing's cleanup, not the lander giving up.
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a watchdog for a check nobody stops, not a wait for a milestone; it must never fire.
          const passed = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve({ status: "passed", url: null });
          }, LEAVE_BOUND_MS);
          signal.addEventListener("abort", stop, { once: true });
        });
      },
      sleep: () => assert.fail("queued after its starter ended"),
    });
    assert.deepEqual(result, ORPHANED);
    assert.equal(stopped, true);
    assert.deepEqual(entries(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A lander in a process whose shell the test kills. It writes its pid on fd 3 at each pause of its wait.
const ORPHAN_SCRIPT = `
const fs = require("node:fs");
const { land } = require(process.env.LANDING_API);
const { testing: { watchStarter } } = require(process.env.LANDING_TURN);
land({
  cwd: process.env.LANDER,
  remote: process.env.ORIGIN,
  check: () => true,
  pollMs: 50,
  orphaned: watchStarter(),
  sleep: (ms) => {
    fs.writeSync(3, process.pid + "\\n");
    return new Promise((resolve) => setTimeout(resolve, ms));
  },
}).then((result) => process.stdout.write(JSON.stringify(result)));
`;

test(
  "a lander whose starting shell is killed leaves main's queue and lands nothing",
  POSIX_ONLY,
  async () => {
    const { root, origin, git, lander, held, entries } = queuedBehindHolder();
    let landerPid = null;
    let ended = false;
    try {
      const script = path.join(root, "orphan.cjs");
      fs.writeFileSync(script, ORPHAN_SCRIPT);
      // The `:` keeps the shell from replacing itself with node, so node's parent is the shell.
      const shell = spawn("sh", ["-c", 'node "$1"; :', "sh", script], {
        env: {
          ...process.env,
          LANDING_API: require.resolve("./landing-turn.api.testkit.cjs"),
          LANDING_TURN: require.resolve("./landing-turn.cjs"),
          LANDER: lander,
          ORIGIN: origin,
        },
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      shell.stdout.on("data", (chunk) => (stdout += chunk));
      shell.stderr.on("data", (chunk) => (stderr += chunk));
      // The lander holds the pipes past the shell, so they close when the lander ends.
      const closed = new Promise((resolve) => shell.on("close", resolve)).then(() => {
        ended = true;
      });
      const queued = new Promise((resolve) =>
        shell.stdio[3].once("data", (chunk) => resolve(Number.parseInt(String(chunk), 10))),
      );
      landerPid = await Promise.race([queued, closed.then(() => null)]);
      assert.ok(landerPid, `the lander ended before it queued: ${stderr}`);
      assert.equal(entries().length, 1);

      shell.kill("SIGKILL");
      let timer;
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a watchdog for a lander that never leaves, not a wait for a milestone; it must never fire.
      const bound = new Promise((resolve) => (timer = setTimeout(resolve, LEAVE_BOUND_MS)));
      await Promise.race([closed, bound]);
      clearTimeout(timer);
      assert.ok(ended, "the lander went on waiting after its shell was killed");
      assert.deepEqual(JSON.parse(stdout), ORPHANED, stderr);
      assert.match(stderr, /the process that started this landing ended/);
      assert.deepEqual(entries(), []);
      assert.equal(git(origin, "rev-parse", LEASE_REF), held);
    } finally {
      if (landerPid && !ended) process.kill(landerPid, "SIGKILL");
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

/**
 * A lander whose landing rebases onto a main whose copy of the script, the one the relaunch runs, starts with what
 * `relaunched` gives for the fixture's root and then waits.
 */
function rebasingLander(relaunched) {
  const fixture = setup();
  const { root, git, clone, commit } = fixture;
  const seed = path.join(root, "seed");
  copyLanderScripts(seed);
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "scripts");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const lander = clone("lander");
  commit(lander, "change.txt");
  fs.writeFileSync(
    path.join(seed, ".github/scripts/landing-turn.cjs"),
    `${relaunched(root)}\nsetTimeout(() => {}, ${2 * LEAVE_BOUND_MS});\n`,
  );
  git(seed, "commit", "-qam", "main's script");
  git(seed, "push", "-q", "origin", "HEAD:main");
  return { ...fixture, lander };
}

test("a landing whose starter ended stops following its relaunch, which goes on alone", async () => {
  let relaunchedPid = null;
  const pidFileIn = (root) => path.join(root, "relaunched.pid");
  // Renamed into place, so the file holds the whole pid once it exists.
  const { root, lander } = rebasingLander(
    (fixtureRoot) =>
      `const fs = require("node:fs");\n` +
      `fs.writeFileSync(${JSON.stringify(`${pidFileIn(fixtureRoot)}.tmp`)}, String(process.pid));\n` +
      `fs.renameSync(${JSON.stringify(`${pidFileIn(fixtureRoot)}.tmp`)}, ${JSON.stringify(pidFileIn(fixtureRoot))});`,
  );
  const pidFile = pidFileIn(root);
  try {
    const outcomes = [];
    let refreshed = false;
    const script = bindLanding(require(path.join(lander, ".github/scripts/landing-turn.cjs")));
    const code = await script.main(["land", "--local"], {
      cwd: lander,
      terminalOutcome: (status) => outcomes.push(status),
      starterPollMs: 10,
      orphaned: () => fs.existsSync(pidFile),
      refreshDependencies: async () => {
        refreshed = true;
        return { refreshed: false };
      },
    });
    assert.equal(code, 1);
    assert.deepEqual(outcomes, ["orphaned"]);
    // The relaunched landing still runs in this worktree, so an install here would change it under that landing.
    assert.equal(refreshed, false);
    // Left running: it gives up before its turn on its own, and a stop could reach it mid-push.
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(probeProcess(pid).state, "alive");
    relaunchedPid = pid;
  } finally {
    if (relaunchedPid) process.kill(relaunchedPid, "SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A first landing process whose shell the test kills. It writes its pid on fd 3 before it lands.
const FIRST_PROCESS_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const { bindLanding } = require(process.env.LANDING_API);
fs.writeSync(3, process.pid + "\\n");
bindLanding(require(path.join(process.env.LANDER, ".github/scripts/landing-turn.cjs")))
  .main(["land", "--local"], { cwd: process.env.LANDER, starterPollMs: 10 })
  .then((code) => {
    process.exitCode = code;
  });
`;

test(
  "a first landing process whose shell is killed ends while its relaunched landing goes on",
  POSIX_ONLY,
  async () => {
    // It lets go of the pipe it inherited, so the pipe closes once the first process ends.
    const { root, lander } = rebasingLander(
      () =>
        `try { require("node:fs").closeSync(3); } catch {}\n` +
        `process.stdout.write("relaunched " + process.pid + "\\n");`,
    );
    let firstPid = null;
    let relaunchedPid = null;
    let firstEnded = false;
    try {
      const script = path.join(root, "first.cjs");
      fs.writeFileSync(script, FIRST_PROCESS_SCRIPT);
      // The `:` keeps the shell from replacing itself with node, so node's parent is the shell.
      const shell = spawn("sh", ["-c", 'node "$1"; :', "sh", script], {
        env: {
          ...process.env,
          LANDING_API: require.resolve("./landing-turn.api.testkit.cjs"),
          LANDER: lander,
        },
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      let stderr = "";
      shell.stderr.on("data", (chunk) => (stderr += chunk));
      const firstClosed = new Promise((resolve) => shell.stdio[3].on("close", resolve)).then(() => {
        firstEnded = true;
      });
      shell.stdio[3].once("data", (chunk) => (firstPid = Number.parseInt(String(chunk), 10)));
      let stdout = "";
      relaunchedPid = await new Promise((resolve) => {
        shell.stdout.on("data", (chunk) => {
          stdout += chunk;
          const match = /relaunched (\d+)/.exec(stdout);
          if (match) resolve(Number(match[1]));
        });
        shell.stdout.on("close", () => resolve(null));
      });
      assert.ok(relaunchedPid, `the landing never relaunched: ${stderr}`);

      shell.kill("SIGKILL");
      let timer;
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a watchdog for a first process that never ends, not a wait for a milestone; it must never fire.
      const bound = new Promise((resolve) => (timer = setTimeout(resolve, LEAVE_BOUND_MS)));
      await Promise.race([firstClosed, bound]);
      clearTimeout(timer);
      assert.ok(firstEnded, `the first process went on following its relaunch: ${stderr}`);
      assert.match(stderr, /stops following the relaunched landing/);
      assert.equal(probeProcess(relaunchedPid).state, "alive");
    } finally {
      if (firstPid && !firstEnded) process.kill(firstPid, "SIGKILL");
      if (relaunchedPid && probeProcess(relaunchedPid).state === "alive") {
        process.kill(relaunchedPid, "SIGKILL");
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
