const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  TURN_MAX_MS,
  testing: {
    KEPT_CHECKOUTS,
    acquireCheckoutSlot,
    removeCheckout,
    runInCheckoutSlot,
    stopDirtyGroup,
    withPrivateCheckout,
  },
} = require("./landing-turn.cjs");
const { release, tryAcquire } = require("./landing-turn.api.testkit.cjs");
const { dirtyMarkerHost, readProcessStarted } = require("./worktree-lock.cjs");
const { endGroup } = require("./process-tree.cjs");
const { checkoutFixture, EXTRA_BASENAME } = require("./landing-turn.repo.testkit.cjs");
const { running, holdInChild, signalServer } = require("./landing-turn.signals.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");

// Holds an extra checkout while running a tracked child process inside it, printing directory and child pid.
const EXTRA_WITH_CHILD = `
const { withPrivateCheckout, runCheck } = require(process.env.LANDING_TURN).testing;
const warmLimit = Number(process.env.WARM_LIMIT);
withPrivateCheckout(
  { cwd: process.env.LANDER, commit: process.env.COMMIT, role: "underTurn", warmLimit },
  async (directory, context) => {
    const command = \`"\${process.execPath}" -e "console.log('CHILD ' + process.pid); setInterval(() => {}, 60 * 60 * 1000)"\`;
    console.log("DIR " + directory);
    await runCheck(directory, "turn", process.env.COMMIT, 60, undefined, {
      ...context,
      command,
      stdio: "inherit",
    });
  },
);
`;

/** Runs `run` while `count` warm checkouts are held, and returns the held directories. */
async function withKeptHeld(cwd, commit, run, count = KEPT_CHECKOUTS) {
  const held = [];
  const hold = (left) =>
    withPrivateCheckout({ cwd, commit, warmLimit: count }, async (directory) => {
      held.push(directory);
      if (left > 1) return hold(left - 1);
      return run(held);
    });
  await hold(count);
  return held;
}

// Runs land() in a child process where origin advances before the turn so underTurnCheck uses an extra slot,
// then waits inside a tracked child until SIGTERM arrives.
const LAND_EXTRA_SIGTERM = `
const { land } = require(process.env.LANDING_API);
const { runCheck } = require(process.env.LANDING_TURN).testing;
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
(async () => {
  let announcedWait = false;
  await land({
    cwd: process.env.LANDER,
    remote: process.env.ORIGIN,
    warmLimit: 1,
    pollMs: 25,
    sleep: (ms) => {
      if (!announcedWait) {
        announcedWait = true;
        console.log("WAITING_TURN");
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
    check: async (turn, base, budget, directory, signal, checkoutContext) => {
      if (turn === null) {
        // Advance origin before the turn so underTurnCheck runs in an extra slot while slot 0 is held.
        fs.writeFileSync(path.join(process.env.MOVER, "advance.txt"), "moved\\n");
        spawnSync("git", ["-C", process.env.MOVER, "add", "advance.txt"], { stdio: "ignore" });
        spawnSync("git", ["-C", process.env.MOVER, "commit", "-qm", "advance"], { stdio: "ignore" });
        spawnSync("git", ["-C", process.env.MOVER, "push", "-q", "origin", "HEAD:main"], { stdio: "ignore" });
        return true;
      }
      console.log("EXTRA_DIR " + directory);
      const command = \`"\${process.execPath}" -e "console.log('EXTRA_CHILD ' + process.pid); setInterval(() => {}, 60 * 60 * 1000)"\`;
      return runCheck(directory, turn, base, budget, signal, {
        ...checkoutContext,
        command,
        stdio: "inherit",
      });
    },
  });
})();
`;

test(
  "dirty-slot recovery verifies boot-scoped host and process start time before killing, and still rebuilds when skipped",
  POSIX_ONLY,
  async () => {
    const { root, dir, second, poolFolder } = checkoutFixture();
    const stray = spawn(process.execPath, ["-e", "setInterval(() => {}, 60 * 60 * 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const strayExited = new Promise((resolve) => stray.on("exit", resolve));
    try {
      assert.equal(running(stray.pid), true);
      const here = dirtyMarkerHost();
      const started = readProcessStarted(stray.pid);
      assert.equal(typeof here, "string");
      assert.equal(typeof started, "string");
      assert.ok(started.length > 0);

      // Seed warm slot 0, then verify markers with missing host, wrong host, bare hostname, wrong started, or legacy pgid
      // rebuild cleanly WITHOUT killing the unrelated live process group.
      await withPrivateCheckout({ cwd: dir, commit: second, warmLimit: 1 }, () => {});
      const dirtyPath = path.join(poolFolder(), "0.dirty");
      const unsafeMarkers = [
        { pid: stray.pid, childGroups: [{ group: stray.pid, started }] },
        {
          pid: stray.pid,
          host: "other-host other-boot",
          childGroups: [{ group: stray.pid, started }],
        },
        { pid: stray.pid, host: os.hostname(), childGroups: [{ group: stray.pid, started }] },
        { pid: stray.pid, host: here, childGroups: [{ group: stray.pid, started: "0" }] },
        { pid: stray.pid, host: here, childGroups: [{ group: stray.pid, started: "" }] },
        { pid: stray.pid, host: here, pgid: stray.pid },
      ];
      for (const marker of unsafeMarkers) {
        fs.writeFileSync(dirtyPath, JSON.stringify(marker));
        await withPrivateCheckout(
          { cwd: dir, commit: second, warmLimit: 1 },
          (_directory, context) => {
            assert.equal(context.reused, false);
          },
        );
        assert.equal(
          running(stray.pid),
          true,
          `unsafe marker must not kill: ${JSON.stringify(marker)}`,
        );
      }

      // Matching boot-scoped host + group + exact start time DOES stop the lingering process group.
      fs.writeFileSync(
        dirtyPath,
        JSON.stringify({
          pid: stray.pid,
          host: here,
          childGroups: [{ group: stray.pid, started }],
        }),
      );
      await withPrivateCheckout(
        { cwd: dir, commit: second, warmLimit: 1 },
        (_directory, context) => {
          assert.equal(context.reused, false);
        },
      );
      await strayExited;
      assert.equal(running(stray.pid), false);
    } finally {
      if (stray.exitCode === null && stray.signalCode === null) {
        try {
          // oxlint-disable-next-line t3code/no-raw-process-group-signal -- standalone CommonJS test cleanup while detached leader has not exited
          process.kill(-stray.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      await strayExited;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "dirty marker tracks all active child groups atomically, and EPERM in stopDirtyGroup/endGroup does not hang",
  POSIX_ONLY,
  async (t) => {
    const { root, dir, second, poolFolder } = checkoutFixture();
    const childA = Promise.withResolvers();
    const childB = Promise.withResolvers();
    try {
      await withPrivateCheckout(
        { cwd: dir, commit: second, warmLimit: 1 },
        async (_directory, context) => {
          let procA;
          let procB;
          let untrackA;
          let untrackB;
          const waitExit = (proc) =>
            !proc || proc.exitCode !== null || proc.signalCode !== null
              ? Promise.resolve()
              : new Promise((resolve) => proc.once("exit", resolve));
          try {
            procA = spawn(process.execPath, ["-e", "setInterval(() => {}, 60 * 60 * 1000)"], {
              detached: true,
              stdio: "ignore",
            });
            procB = spawn(process.execPath, ["-e", "setInterval(() => {}, 60 * 60 * 1000)"], {
              detached: true,
              stdio: "ignore",
            });
            untrackA = context.trackChild({
              group: procA.pid,
              stop: () => procA.kill("SIGKILL"),
              done: childA.promise,
            });
            untrackB = context.trackChild({
              group: procB.pid,
              stop: () => procB.kill("SIGKILL"),
              done: childB.promise,
            });
            const dirtyPath = path.join(poolFolder(), "0.dirty");
            assert.equal(fs.existsSync(`${dirtyPath}.tmp`), false);
            const marker = JSON.parse(fs.readFileSync(dirtyPath, "utf8"));
            assert.equal(marker.pid, process.pid);
            assert.equal(marker.host, dirtyMarkerHost());
            assert.equal("pgid" in marker, false);
            assert.equal(Array.isArray(marker.childGroups), true);
            assert.deepEqual(
              marker.childGroups.map((entry) => entry.group).sort((a, b) => a - b),
              [procA.pid, procB.pid].sort((a, b) => a - b),
            );
            for (const entry of marker.childGroups) {
              assert.equal(entry.started, readProcessStarted(entry.group));
            }
          } finally {
            untrackA?.();
            untrackB?.();
            const exited = Promise.all([waitExit(procA), waitExit(procB)]);
            if (procA && procA.exitCode === null && procA.signalCode === null)
              procA.kill("SIGKILL");
            if (procB && procB.exitCode === null && procB.signalCode === null)
              procB.kill("SIGKILL");
            await exited;
            childA.resolve();
            childB.resolve();
          }
        },
      );

      // stopDirtyGroup skips EPERM groups immediately without invoking endGroup.
      const dirtyPath = path.join(poolFolder(), "0.dirty");
      fs.writeFileSync(
        dirtyPath,
        JSON.stringify({
          pid: 999999,
          host: "linux-boot",
          childGroups: [{ group: 424242, started: "12345" }],
        }),
      );
      let ended = false;
      const wasDirty = await stopDirtyGroup(dirtyPath, {
        platform: "linux",
        currentHost: () => "linux-boot",
        readStarted: () => "12345",
        probe: () => "eperm",
        getOwnPgid: () => 100,
        end: () => {
          ended = true;
          throw new Error("should not call endGroup on EPERM");
        },
      });
      assert.equal(wasDirty, true);
      assert.equal(ended, false);

      // endGroup rejects immediately on EPERM instead of looping 30s on groupAlive.
      const eperm = Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
      t.mock.method(process, "kill", () => {
        throw eperm;
      });
      await assert.rejects(() => endGroup(424242), { code: "EPERM" });
    } finally {
      childA.resolve();
      childB.resolve();
      t.mock.restoreAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "SIGTERM on an extra checkout stops its active child process before removing the checkout",
  POSIX_ONLY,
  async () => {
    const { root, dir, second, listed } = checkoutFixture();
    try {
      await withKeptHeld(
        dir,
        second,
        async () => {
          const stopped = spawn(process.execPath, ["-e", EXTRA_WITH_CHILD], {
            env: {
              ...process.env,
              LANDING_TURN: require.resolve("./landing-turn.cjs"),
              LANDER: dir,
              COMMIT: second,
              WARM_LIMIT: "1",
            },
            stdio: ["ignore", "pipe", "inherit"],
          });
          const exited = new Promise((resolve) =>
            stopped.on("exit", (code, signal) => resolve({ code, signal })),
          );
          let own;
          let innerPid;
          let exit = null;
          try {
            ({ own, innerPid } = await new Promise((resolve, reject) => {
              let out = "";
              stopped.stdout.on("data", (chunk) => {
                out += chunk;
                const dirMatch = /^DIR (.+)$/m.exec(out);
                const childMatch = /^CHILD (\d+)$/m.exec(out);
                if (dirMatch && childMatch) {
                  resolve({ own: dirMatch[1].trim(), innerPid: Number(childMatch[1]) });
                }
              });
              stopped.on("exit", () => reject(new Error(`extra holder exited early: ${out}`)));
            }));
            assert.match(path.basename(own), EXTRA_BASENAME);
            assert.ok(fs.existsSync(own));
            assert.equal(running(innerPid), true);

            stopped.kill("SIGTERM");
            exit = await exited;
          } finally {
            if (exit === null) {
              stopped.kill("SIGKILL");
              await exited;
            }
          }

          assert.deepEqual(exit, { code: null, signal: "SIGTERM" });
          assert.equal(running(innerPid), false);
          assert.equal(fs.existsSync(own), false);
          assert.equal(fs.existsSync(`${own}.lock`), false);
          assert.equal(fs.existsSync(`${own}.dirty`), false);
          assert.equal(listed().includes(path.resolve(own)), false);
        },
        1,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "SIGTERM during an under-turn extra checkout run tears down once without recording a bogus check-failed",
  POSIX_ONLY,
  async () => {
    const { root, origin, git, clone, commit, dir, listed } = checkoutFixture();
    let holder = null;
    let parentLease = null;
    try {
      git(dir, "push", "-q", "origin", "HEAD:main");
      commit(dir, "mine.txt");
      const mover = clone("mover");

      // Hold the remote lease so the child finishes preWait (releasing slot 0) and pauses waiting for the turn.
      parentLease = tryAcquire({ cwd: mover, remote: origin, runId: "parent-gate" });
      assert.ok(parentLease);

      const child = spawn(process.execPath, ["-e", LAND_EXTRA_SIGTERM], {
        env: {
          ...process.env,
          LANDING_TURN: require.resolve("./landing-turn.cjs"),
          LANDING_API: require.resolve("./landing-turn.api.testkit.cjs"),
          LANDER: dir,
          ORIGIN: origin,
          MOVER: mover,
        },
        stdio: ["ignore", "pipe", "inherit"],
      });
      const exited = new Promise((resolve) =>
        child.on("exit", (code, signal) => resolve({ code, signal })),
      );
      let extraDir;
      let innerPid;
      let exit = null;
      try {
        await new Promise((resolve, reject) => {
          let out = "";
          const onData = (chunk) => {
            out += chunk;
            if (out.includes("WAITING_TURN")) {
              child.stdout.off("data", onData);
              resolve();
            }
          };
          child.stdout.on("data", onData);
          child.on("exit", () =>
            reject(new Error(`land child exited before WAITING_TURN: ${out}`)),
          );
        });

        // Child has released warm slot 0 and is waiting for the turn; hold slot 0, then release the turn.
        const extraReady = new Promise((resolve, reject) => {
          let out = "";
          child.stdout.on("data", (chunk) => {
            out += chunk;
            const dirMatch = /^EXTRA_DIR (.+)$/m.exec(out);
            const childMatch = /^EXTRA_CHILD (\d+)$/m.exec(out);
            if (dirMatch && childMatch) {
              resolve({ extraDir: dirMatch[1].trim(), innerPid: Number(childMatch[1]) });
            }
          });
          child.on("exit", () => reject(new Error(`land child exited before EXTRA_CHILD: ${out}`)));
        });
        holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
        release({ cwd: mover, remote: origin }, parentLease);
        parentLease = null;
        ({ extraDir, innerPid } = await extraReady);

        assert.match(path.basename(extraDir), EXTRA_BASENAME);
        assert.equal(running(innerPid), true);

        child.kill("SIGTERM");
        exit = await exited;
      } finally {
        if (exit === null) {
          child.kill("SIGKILL");
          await exited;
        }
        if (parentLease) {
          release({ cwd: mover, remote: origin }, parentLease);
          parentLease = null;
        }
        holder?.release();
      }

      assert.deepEqual(exit, { code: null, signal: "SIGTERM" });
      assert.equal(running(innerPid), false);
      assert.equal(fs.existsSync(extraDir), false);
      assert.equal(fs.existsSync(`${extraDir}.lock`), false);
      assert.equal(fs.existsSync(`${extraDir}.dirty`), false);
      assert.equal(listed().includes(path.resolve(extraDir)), false);
      // Must NOT have resumed runLanding to write a bogus check-failed/error record.
      assert.deepEqual(recordsOf(dir), []);
    } finally {
      holder?.release();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a killed extra checkout is skipped by under-turn runs and swept (with its lock and legacy overflow) by the next pre-turn landing", async () => {
  const { root, dir, second, listed, poolFolder } = checkoutFixture();
  try {
    let killed;
    await withKeptHeld(
      dir,
      second,
      async () => {
        const dead = holdInChild(dir, second, { role: "underTurn", warmLimit: 1 });
        try {
          killed = await dead.directory;
        } finally {
          dead.child.kill("SIGKILL");
          await dead.exited;
        }
        assert.match(path.basename(killed), EXTRA_BASENAME);
        assert.ok(fs.existsSync(killed));
      },
      1,
    );

    // Also plant a legacy numeric overflow directory (>= warmLimit) and an orphan extra dirty marker.
    const legacyDir = path.join(poolFolder(), "2");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(`${legacyDir}.dirty`, JSON.stringify({ pid: 1, host: null, childGroups: [] }));
    const orphanDirty = path.join(poolFolder(), `extra-${randomUUID()}.dirty`);
    fs.writeFileSync(orphanDirty, JSON.stringify({ pid: 1, host: null, childGroups: [] }));

    // An under-turn checkout skips sweepCheckouts so it never stalls on sweep work under the main lease.
    await withPrivateCheckout(
      { cwd: dir, commit: second, role: "underTurn", warmLimit: 1 },
      () => {},
    );
    assert.ok(fs.existsSync(killed));
    assert.ok(fs.existsSync(legacyDir));

    // The next pre-turn landing sweeps the abandoned extra checkout, orphan extra dirty marker, and legacy numeric overflow.
    await withPrivateCheckout(
      { cwd: dir, commit: second, role: "preWait", warmLimit: 1 },
      () => {},
    );
    assert.equal(fs.existsSync(killed), false);
    assert.equal(fs.existsSync(`${killed}.lock`), false);
    assert.equal(fs.existsSync(`${killed}.dirty`), false);
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(fs.existsSync(`${legacyDir}.lock`), false);
    assert.equal(fs.existsSync(`${legacyDir}.dirty`), false);
    assert.equal(fs.existsSync(orphanDirty), false);
    assert.equal(listed().includes(path.resolve(killed)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing removes the temp-folder checkouts older landings left, once no turn can still use them", async () => {
  const { root, git, dir, second, listed } = checkoutFixture();
  const old = path.join(os.tmpdir(), `t3-landing-${randomUUID()}`);
  const recent = path.join(os.tmpdir(), `t3-landing-${randomUUID()}`);
  try {
    for (const directory of [old, recent]) git(dir, "worktree", "add", "-q", "--detach", directory);
    const now = Date.parse("2026-01-01T00:00:00Z");
    const oldAdded = new Date(now - TURN_MAX_MS - 60 * 1000);
    fs.utimesSync(path.join(old, ".git"), oldAdded, oldAdded);
    fs.utimesSync(path.join(recent, ".git"), new Date(now), new Date(now));

    await withPrivateCheckout({ cwd: dir, commit: second, now: () => now }, () => {});

    assert.equal(fs.existsSync(old), false);
    assert.equal(listed().includes(path.resolve(old)), false);
    assert.ok(fs.existsSync(recent));
  } finally {
    for (const directory of [old, recent]) fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "a landing cancelled while git initializes its overflow checkout removes the directory and its locked registration",
  POSIX_ONLY,
  async () => {
    const { root, dir, first, second, git, listed, poolFolder } = checkoutFixture();
    try {
      const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
      const human = path.join(root, "human");
      const plain = path.join(root, "plain");
      git(dir, "worktree", "add", "-q", "--detach", human, first);
      git(dir, "worktree", "add", "-q", "--detach", plain, first);
      git(dir, "worktree", "lock", "--reason", "initializing", human);
      const controller = new AbortController();
      const signals = await signalServer(root, (name) => {
        if (name === "smudging") controller.abort();
      });
      try {
        await withKeptHeld(
          dir,
          first,
          async () => {
            // A smudge filter that never ends holds `git worktree add` in initialization, its admin entry locked.
            fs.mkdirSync(path.join(common, "info"), { recursive: true });
            fs.writeFileSync(path.join(common, "info", "attributes"), "base.txt filter=hang\n");
            git(
              dir,
              "config",
              "filter.hang.smudge",
              `${signals.notifyCommand("smudging")}; exec sleep 600`,
            );
            const ran = await withPrivateCheckout(
              {
                cwd: dir,
                commit: second,
                role: "underTurn",
                warmLimit: 1,
                signal: controller.signal,
              },
              () => assert.fail("the cancelled landing must not run its check"),
            );
            assert.equal(ran, undefined);
          },
          1,
        );
      } finally {
        await signals.close();
        git(dir, "config", "--unset", "filter.hang.smudge");
      }
      assert.equal(controller.signal.aborted, true);
      const worktrees = listed();
      assert.deepEqual(
        worktrees.filter((worktree) => EXTRA_BASENAME.test(path.basename(worktree))),
        [],
      );
      assert.deepEqual(
        fs.readdirSync(poolFolder()).filter((name) => EXTRA_BASENAME.test(name)),
        [],
      );
      assert.ok(worktrees.includes(path.resolve(human)));
      assert.ok(worktrees.includes(path.resolve(plain)));
      assert.deepEqual(
        adminEntries(common).filter((entry) => /extra-/.test(`${entry.name} ${entry.gitdir}`)),
        [],
      );
      assert.equal(lockOf(git, dir, human), "initializing");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

/** Each Git admin entry of the clone, with its lock reason and recorded gitdir when present. */
function adminEntries(common) {
  const admin = path.join(common, "worktrees");
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null);
  return (fs.existsSync(admin) ? fs.readdirSync(admin) : []).map((name) => ({
    name,
    locked: read(path.join(admin, name, "locked")),
    gitdir: read(path.join(admin, name, "gitdir")),
  }));
}

/** The lock reason Git lists for `worktree`, or null when it is unlocked or not registered. */
function lockOf(git, dir, worktree) {
  for (const block of git(dir, "worktree", "list", "--porcelain").split("\n\n")) {
    const listed = block.match(/^worktree (.+)$/m)?.[1];
    if (listed && path.resolve(listed) === path.resolve(worktree)) {
      return block.match(/^locked ?(.*)$/m)?.[1] ?? null;
    }
  }
  return null;
}

test(
  "removing an overflow checkout deletes its registration however far Git got, and keeps every other",
  POSIX_ONLY,
  async () => {
    const { root, dir, first, git, listed } = checkoutFixture();
    try {
      const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
      const add = (worktree) => git(dir, "worktree", "add", "-q", "--detach", worktree, first);
      // The pool is reached through a symlink, so the path Git records differs from the slot's spelling.
      const pool = path.join(root, "real-pool");
      fs.mkdirSync(pool);
      const alias = path.join(root, "pool");
      fs.symlinkSync(pool, alias);
      const slot = () => path.join(alias, `extra-${randomUUID()}`);
      const entryOf = (worktree) => path.join(common, "worktrees", path.basename(worktree));
      /** A checkout whose add was cut off once Git had written `locked` as `lock` and `gitdir` as `gitdir`. */
      const interrupted = (lock, gitdir) => {
        const worktree = slot();
        add(worktree);
        const entry = entryOf(worktree);
        // Git writes `locked`, then `gitdir`, then the rest, so a cut-off add left nothing else.
        fs.rmSync(entry, { recursive: true, force: true });
        fs.mkdirSync(entry);
        fs.writeFileSync(path.join(entry, "locked"), lock);
        if (gitdir !== null) fs.writeFileSync(path.join(entry, "gitdir"), gitdir);
        fs.rmSync(path.join(worktree, ".git"));
        return worktree;
      };
      // Cancelled after the checkout was deleted, so the retry finds no checkout at all.
      const retried = slot();
      add(retried);
      git(dir, "worktree", "lock", "--reason", "initializing", retried);
      fs.rmSync(retried, { recursive: true, force: true });
      const human = path.join(root, "human");
      add(human);
      git(dir, "worktree", "lock", "--reason", "initializing", human);
      // Recorded relative to the admin entry where Git honours worktree.useRelativePaths (2.48 and later).
      const relative = slot();
      git(
        dir,
        "-c",
        "worktree.useRelativePaths=true",
        "worktree",
        "add",
        "-q",
        "--detach",
        relative,
        first,
      );
      git(dir, "worktree", "lock", "--reason", "initializing", relative);
      /** A slot whose earlier cleanup or prune was cut off once it had deleted all but `kept` of its entry. */
      const halfDeleted = (...kept) => {
        const worktree = slot();
        add(worktree);
        git(dir, "worktree", "lock", "--reason", "initializing", worktree);
        const entry = entryOf(worktree);
        for (const file of kept)
          assert.ok(fs.existsSync(path.join(entry, file)), `Git wrote no ${file}`);
        for (const file of fs.readdirSync(entry)) {
          if (!kept.includes(file)) fs.rmSync(path.join(entry, file), { recursive: true });
        }
        fs.rmSync(worktree, { recursive: true, force: true });
        return worktree;
      };
      const owned = [
        // A `git worktree prune` cut off after deleting the gitdir; first, as each removal prunes the rest.
        halfDeleted("index", "logs"),
        halfDeleted("gitdir"),
        halfDeleted("gitdir", "locked", "HEAD"),
        halfDeleted(),
        retried,
        relative,
        interrupted("initializing\n", null),
        interrupted("", null),
        interrupted("initializ", null),
        interrupted("initializing\n", ""),
        interrupted("initializing\n", `${root}/half`),
      ];

      for (const worktree of owned) await removeCheckout(dir, worktree);

      const names = adminEntries(common).map((entry) => entry.name);
      for (const gone of owned) {
        assert.equal(fs.existsSync(gone), false);
        assert.ok(!names.includes(path.basename(gone)), `${gone} left its registration`);
      }
      assert.ok(listed().includes(path.resolve(human)));
      assert.equal(lockOf(git, dir, human), "initializing");
      assert.ok(fs.existsSync(path.join(human, "base.txt")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("removing an overflow checkout someone moved away leaves the moved checkout registered", async () => {
  const { root, dir, first, git, listed } = checkoutFixture();
  try {
    const slot = path.join(root, `extra-${randomUUID()}`);
    const moved = path.join(root, "moved");
    git(dir, "worktree", "add", "-q", "--detach", slot, first);
    git(dir, "worktree", "move", slot, moved);
    git(dir, "worktree", "lock", "--reason", "initializing", moved);
    await removeCheckout(dir, slot);
    assert.ok(listed().includes(path.resolve(moved)));
    assert.equal(lockOf(git, dir, moved), "initializing");
    assert.ok(fs.existsSync(path.join(moved, "base.txt")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("removing an overflow checkout fails, rather than reporting it removed, when Git cannot be asked", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "landing-no-repo-"));
  try {
    await assert.rejects(
      removeCheckout(outside, path.join(outside, `extra-${randomUUID()}`)),
      /git rev-parse failed/,
    );
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("removing an overflow checkout moved next to the clone, recorded relatively, leaves it registered", async (t) => {
  const { root, dir, first, git, listed } = checkoutFixture();
  try {
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const name = `extra-${randomUUID()}`;
    // Resolved from the worktrees folder instead of the entry, the moved checkout's gitdir would name this pool's slot.
    const pool = path.join(path.dirname(path.dirname(common)), "pool");
    const slot = path.join(pool, name);
    const moved = path.join(path.dirname(common), "pool", name);
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    git(
      dir,
      "-c",
      "worktree.useRelativePaths=true",
      "worktree",
      "add",
      "-q",
      "--detach",
      slot,
      first,
    );
    git(dir, "-c", "worktree.useRelativePaths=true", "worktree", "move", slot, moved);
    const recorded = fs.readFileSync(path.join(common, "worktrees", name, "gitdir"), "utf8").trim();
    if (path.isAbsolute(recorded)) {
      t.skip("this Git ignores worktree.useRelativePaths (before 2.48)");
      return;
    }
    git(dir, "worktree", "lock", "--reason", "initializing", moved);
    await removeCheckout(dir, slot);
    assert.ok(listed().includes(path.resolve(moved)));
    assert.equal(git(moved, "rev-parse", "HEAD"), first);
    assert.equal(lockOf(git, dir, moved), "initializing");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("checkout removal preserves unrelated stale registrations", async (t) => {
  const { root, dir, git, first, listed } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "0");
  const stale = path.join(root, "unrelated");
  for (const checkout of [target, stale]) {
    git(dir, "worktree", "add", "-q", "--detach", checkout, first);
    fs.rmSync(checkout, { recursive: true });
  }
  await removeCheckout(dir, target);
  assert.ok(listed().includes(stale));
  assert.ok(!listed().includes(target));
});

test("warm rebuild preserves a registration locked after slot acquisition", async (t) => {
  const { root, dir, git, first, poolFolder, listed } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const slot = await acquireCheckoutSlot({ cwd: dir, warmLimit: 1 });
  try {
    git(dir, "worktree", "add", "-q", "--detach", slot.directory, first);
    git(dir, "worktree", "lock", "--reason", "offline", slot.directory);
    fs.rmSync(slot.directory, { recursive: true });
    await assert.rejects(
      runInCheckoutSlot(slot, first, () => {}),
      /locked/i,
    );
    assert.ok(listed().includes(path.join(poolFolder(), "0")));
    assert.equal(lockOf(git, dir, slot.directory), "offline");
    assert.equal(fs.existsSync(slot.directory), false);
  } finally {
    slot.release();
  }
});

test("both slot roles skip a locked warm checkout and the sweep preserves locked legacy files", async (t) => {
  const { root, dir, git, first, poolFolder } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const zero = path.join(poolFolder(), "0");
  const legacy = path.join(root, `t3-landing-${randomUUID()}`);
  for (const target of [zero, legacy]) {
    git(dir, "worktree", "add", "-q", "--detach", target, first);
    git(dir, "worktree", "lock", target);
  }
  for (const role of ["preWait", "underTurn"]) {
    const slot = await acquireCheckoutSlot({
      cwd: dir,
      role,
      warmLimit: 2,
      preferredIndex: 0,
      now: () => fs.statSync(path.join(legacy, ".git")).mtimeMs + TURN_MAX_MS * 2,
    });
    try {
      assert.ok(fs.existsSync(path.join(legacy, "base.txt")));
      assert.equal(slot.index, 1);
    } finally {
      slot.release();
    }
  }
});

test("preWait reports a fully Git-locked pool before queueing", async (t) => {
  const { root, dir, git, first, poolFolder } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const zero = path.join(poolFolder(), "0");
  git(dir, "worktree", "add", "-q", "--detach", zero, first);
  git(dir, "worktree", "lock", "--reason", "offline", zero);
  await assert.rejects(
    acquireCheckoutSlot({
      cwd: dir,
      warmLimit: 1,
      onWaitStart: () => assert.fail("joined the queue"),
    }),
    /Git-locked: .*0 \(locked offline\).*git worktree unlock/,
  );
});

test("warm rebuild and legacy sweep recover folders left without .git", async (t) => {
  const { root, dir, git, first, poolFolder } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const zero = path.join(poolFolder(), "0");
  const legacy = path.join(root, `t3-landing-${randomUUID()}`);
  for (const checkout of [zero, legacy]) {
    git(dir, "worktree", "add", "-q", "--detach", checkout, first);
    fs.rmSync(path.join(checkout, ".git"));
  }
  await withPrivateCheckout({ cwd: dir, commit: first, warmLimit: 1 }, (directory) => {
    assert.equal(directory, zero);
    assert.ok(fs.existsSync(path.join(directory, "base.txt")));
    assert.equal(fs.existsSync(legacy), false);
  });
});

/** Leaves warm slot 0 dirty, as a landing whose check was stopped does, after `prepare` filled its checkout. */
async function stoppedWarmCheckout(cwd, commit, prepare = () => {}) {
  const controller = new AbortController();
  let stopped;
  await withPrivateCheckout(
    { cwd, commit, warmLimit: 1, signal: controller.signal },
    (directory) => {
      prepare(directory);
      stopped = directory;
      controller.abort();
    },
  );
  assert.ok(fs.existsSync(path.join(stopped, ".git")));
  assert.ok(fs.existsSync(`${stopped}.dirty`));
  return stopped;
}

test("a stopped warm checkout is rebuilt past the folder links in it, and what they point at outside is kept", async (t) => {
  const { root, dir, first } = checkoutFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "kept.txt"), "kept");
  const stopped = await stoppedWarmCheckout(dir, first, (directory) => {
    const modules = path.join(directory, "node_modules");
    fs.mkdirSync(path.join(modules, "a"), { recursive: true });
    fs.writeFileSync(path.join(modules, "a", "index.js"), "");
    fs.mkdirSync(path.join(modules, "b"));
    // Deleting in name order removes the first link's target before the link, as in every pnpm install.
    fs.symlinkSync(path.join(modules, "a"), path.join(modules, "b", "inside"), "junction");
    fs.symlinkSync(outside, path.join(modules, "b", "outside"), "junction");
  });
  await withPrivateCheckout({ cwd: dir, commit: first, warmLimit: 1 }, (directory, { reused }) => {
    assert.equal(directory, stopped);
    assert.equal(reused, false);
    assert.equal(fs.existsSync(path.join(directory, "node_modules")), false);
    assert.ok(fs.existsSync(path.join(directory, "base.txt")));
  });
  assert.equal(fs.readFileSync(path.join(outside, "kept.txt"), "utf8"), "kept");
});

for (const [call, step] of [
  [1, "lists the registrations"],
  [2, "drops the registration"],
]) {
  test(`a rebuild cancelled while Git ${step} ends without an error, and the next landing rebuilds`, async (t) => {
    const { root, dir, first } = checkoutFixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stopped = await stoppedWarmCheckout(dir, first);
    const controller = new AbortController();
    const { signal } = controller;
    // Each Git call listens for the abort once it runs, so this cancels the rebuild in its chosen call.
    let calls = 0;
    signal.addEventListener = (...listener) => {
      EventTarget.prototype.addEventListener.apply(signal, listener);
      calls += 1;
      if (calls === call) controller.abort();
    };
    await withPrivateCheckout({ cwd: dir, commit: first, warmLimit: 1, signal }, () =>
      assert.fail("a cancelled rebuild ran its check"),
    );
    assert.equal(calls, call);
    await withPrivateCheckout({ cwd: dir, commit: first, warmLimit: 1 }, (directory) => {
      assert.equal(directory, stopped);
      assert.ok(fs.existsSync(path.join(directory, "base.txt")));
    });
  });
}

test(
  "a cancelled warm checkout releases the slot without a Git initialization lock",
  POSIX_ONLY,
  async (t) => {
    const { root, dir, first, git, poolFolder } = checkoutFixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const controller = new AbortController();
    const signals = await signalServer(root, (name) => {
      if (name === "smudging") controller.abort();
    });
    const attributes = path.join(common, "info", "attributes");
    try {
      fs.mkdirSync(path.dirname(attributes), { recursive: true });
      fs.writeFileSync(attributes, "base.txt filter=hang\n");
      git(
        dir,
        "config",
        "filter.hang.smudge",
        `${signals.notifyCommand("smudging")}; exec sleep 600`,
      );
      await withPrivateCheckout(
        { cwd: dir, commit: first, warmLimit: 1, signal: controller.signal },
        () => assert.fail("cancelled checkout ran"),
      );
    } finally {
      await signals.close();
      fs.rmSync(attributes, { force: true });
    }
    assert.ok(controller.signal.aborted);
    assert.equal(lockOf(git, dir, path.join(poolFolder(), "0")), null);
    await withPrivateCheckout({ cwd: dir, commit: first, warmLimit: 1 }, (directory) => {
      assert.ok(fs.existsSync(path.join(directory, "base.txt")));
    });
  },
);
