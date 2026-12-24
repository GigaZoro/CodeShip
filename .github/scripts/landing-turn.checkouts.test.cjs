const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  testing: {
    acquireCheckoutSlot,
    isSqliteBusy,
    landingCheckout,
    lockFile,
    machineBudgetSlots,
    resolveWarmLimit,
    withPrivateCheckout,
  },
} = require("./landing-turn.cjs");
const { land } = require("./landing-turn.api.testkit.cjs");
const { dirtyMarkerHost, readProcessStarted } = require("./worktree-lock.cjs");
const {
  checkNicePrefix,
  countBusyLandingCheckouts,
  landingCheckSlots,
  readMachineCheckPolicy,
} = require("../../packages/shared/src/machineCheckPolicy.ts");
const { checkoutFixture, EXTRA_BASENAME } = require("./landing-turn.repo.testkit.cjs");
const { holdInChild } = require("./landing-turn.signals.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");

// Enters the local pre-turn FIFO queue in a child process and prints QUEUED once its ticket is held.
const QUEUED_WAITER = `
const { acquireCheckoutSlot } = require(process.env.LANDING_TURN).testing;
const warmLimit = Number(process.env.WARM_LIMIT);
(async () => {
  let announced = false;
  const slot = await acquireCheckoutSlot({
    cwd: process.env.LANDER,
    role: "preWait",
    warmLimit,
    waitSlot: () => {
      if (!announced) {
        announced = true;
        console.log("QUEUED");
      }
      return new Promise(() => setInterval(() => {}, 60 * 60 * 1000));
    },
  });
  slot.release();
})();
`;

test("pre-turn checkouts wait in FIFO order without overflowing, while a turn holder takes bounded overflow", async () => {
  const { root, dir, second, listed, poolFolder } = checkoutFixture();
  let holder = null;
  let waiterBSlot = null;
  let waiterCSlot = null;
  const bNext = Promise.withResolvers();
  const cFirstWake = Promise.withResolvers();
  const cSecondWake = Promise.withResolvers();
  let waiterB = null;
  let waiterC = null;
  try {
    holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    const order = [];
    const bQueued = Promise.withResolvers();
    const cQueued = Promise.withResolvers();
    const cSecondWait = Promise.withResolvers();

    let bWaits = 0;
    waiterB = acquireCheckoutSlot({
      cwd: dir,
      role: "preWait",
      warmLimit: 1,
      waitSlot: async () => {
        bWaits += 1;
        if (bWaits === 1) bQueued.resolve();
        await bNext.promise;
      },
    }).then((slot) => {
      waiterBSlot = slot;
      order.push("B");
      return slot;
    });

    await bQueued.promise;

    let cWaits = 0;
    waiterC = acquireCheckoutSlot({
      cwd: dir,
      role: "preWait",
      warmLimit: 1,
      waitSlot: async () => {
        cWaits += 1;
        if (cWaits === 1) {
          cQueued.resolve();
          await cFirstWake.promise;
          return;
        }
        if (cWaits === 2) cSecondWait.resolve();
        await cSecondWake.promise;
      },
    }).then((slot) => {
      waiterCSlot = slot;
      order.push("C");
      return slot;
    });

    await cQueued.promise;

    // While pre-turn waiters B and C wait in the FIFO queue, an under-turn run takes bounded overflow without stalling.
    let extra;
    await withPrivateCheckout(
      { cwd: dir, commit: second, role: "underTurn", warmLimit: 1 },
      (directory) => {
        extra = directory;
        assert.match(path.basename(extra), EXTRA_BASENAME);
      },
    );
    assert.equal(fs.existsSync(extra), false);
    assert.equal(fs.existsSync(`${extra}.lock`), false);
    assert.equal(listed().includes(path.resolve(extra)), false);

    // Release warm slot 0, then wake C BEFORE B: C must stay behind B in FIFO order!
    holder.release();
    holder = null;
    cFirstWake.resolve();
    await cSecondWait.promise;
    assert.deepEqual(order, []);
    assert.equal(waiterCSlot, null);

    // Now wake B: B takes warm slot 0 (no overflow directory created).
    bNext.resolve();
    await waiterB;
    assert.equal(waiterBSlot.index, 0);
    assert.equal(waiterBSlot.waited, true);
    assert.deepEqual(order, ["B"]);

    // Release B and wake C: C now takes warm slot 0.
    waiterBSlot.release();
    waiterBSlot = null;
    cSecondWake.resolve();
    await waiterC;
    assert.equal(waiterCSlot.index, 0);
    assert.equal(waiterCSlot.waited, true);
    assert.deepEqual(order, ["B", "C"]);
    waiterCSlot.release();
    waiterCSlot = null;

    // No overflow directories or leftover locks remain in the pool folder.
    const names = fs
      .readdirSync(poolFolder())
      .filter((name) => /^(?:\d+|extra-[0-9a-f-]+)(?:\.(?:lock|dirty))?$/.test(name));
    assert.deepEqual(names, ["0.lock"]);
  } finally {
    holder?.release();
    bNext.resolve();
    cFirstWake.resolve();
    cSecondWake.resolve();
    await Promise.allSettled([
      waiterB?.then((slot) => slot.release()),
      waiterC?.then((slot) => slot.release()),
    ]);
    waiterBSlot?.release();
    waiterCSlot?.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a killed waiter in the local FIFO queue releases its ticket immediately so the next waiter proceeds", async () => {
  const { root, dir } = checkoutFixture();
  const holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
  const deadWaiter = spawn(process.execPath, ["-e", QUEUED_WAITER], {
    env: {
      ...process.env,
      LANDING_TURN: require.resolve("./landing-turn.cjs"),
      LANDER: dir,
      WARM_LIMIT: "1",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise((resolve) =>
    deadWaiter.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const bWake = Promise.withResolvers();
  let waiterB = null;
  let slotB = null;
  try {
    await new Promise((resolve, reject) => {
      let out = "";
      deadWaiter.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("QUEUED")) resolve();
      });
      deadWaiter.on("exit", () => reject(new Error(`waiter exited early: ${out}`)));
    });

    const bQueued = Promise.withResolvers();
    waiterB = acquireCheckoutSlot({
      cwd: dir,
      role: "preWait",
      warmLimit: 1,
      waitSlot: async () => {
        bQueued.resolve();
        await bWake.promise;
      },
    });
    await bQueued.promise;

    // Kill the first waiter and release slot 0: waiter B sweeps the dead ticket and takes slot 0 immediately.
    deadWaiter.kill("SIGKILL");
    await exited;
    holder.release();
    bWake.resolve();

    slotB = await waiterB;
    assert.equal(slotB.index, 0);
    assert.equal(slotB.waited, true);
  } finally {
    deadWaiter.kill("SIGKILL");
    await exited;
    holder.release();
    bWake.resolve();
    if (!slotB && waiterB) {
      await waiterB.then(
        (slot) => slot.release(),
        () => {},
      );
    }
    slotB?.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("waiting for a precheck slot records localSlotWait separately and rebases onto fresh main before checking", async () => {
  const { root, origin, git, clone, commit, dir } = checkoutFixture();
  let holder = null;
  try {
    git(dir, "push", "-q", "origin", "HEAD:main");
    commit(dir, "mine.txt");
    const mover = clone("mover");

    holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    let elapsed = 0;
    const seenChecks = [];
    const result = await land({
      cwd: dir,
      remote: origin,
      warmLimit: 1,
      now: () => Date.UTC(2026, 0, 1),
      recordClock: () => elapsed,
      waitSlot: async () => {
        elapsed += 4000;
        // Origin advances while we wait in the local warm-slot queue.
        commit(mover, "moved-while-waiting.txt");
        git(mover, "push", "-q", "origin", "HEAD:main");
        holder.release();
        holder = null;
      },
      check: (turn, base, _budget, directory) => {
        elapsed += 1500;
        seenChecks.push({
          turn,
          base,
          head: git(directory, "rev-parse", "HEAD"),
          hasMovedFile: fs.existsSync(path.join(directory, "moved-while-waiting.txt")),
        });
        return true;
      },
    });

    const latestMain = git(mover, "rev-parse", "HEAD");
    assert.equal(result.status, "landed");
    // Only ONE check ran (pre-wait), on the freshly rebased commit containing mover's file!
    assert.equal(seenChecks.length, 1);
    assert.equal(seenChecks[0].turn, null);
    assert.equal(seenChecks[0].base, latestMain);
    assert.equal(seenChecks[0].hasMovedFile, true);
    assert.equal(seenChecks[0].head, result.commit);

    const [record] = recordsOf(dir);
    assert.equal(record.status, "landed");
    assert.equal(record.phases.localSlotWait, 4000);
    assert.equal(record.phases.preWaitCheck, 1500);
    assert.equal(typeof record.phases.rebase, "number");
    assert.equal(record.phases.underTurnCheck, undefined);
    assert.equal(record.head, result.commit);
    assert.equal(record.base, latestMain);
  } finally {
    holder?.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rebase-after-wait relaunches when .github/scripts/ changed, and records latestBase on conflict", async () => {
  const { root, origin, git, clone, commit, dir } = checkoutFixture();
  let holder = null;
  let verifyFree = null;
  try {
    git(dir, "push", "-q", "origin", "HEAD:main");
    commit(dir, "mine.txt");
    const mover = clone("mover");

    // Case 1: origin changes .github/scripts/ while we wait -> release slot and return status "rebased" carrying localSlotWait.
    holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    let elapsed = 0;
    let carriedState = null;
    const rebasedResult = await land({
      cwd: dir,
      remote: origin,
      warmLimit: 1,
      now: () => Date.UTC(2026, 0, 1),
      recordClock: () => elapsed,
      onRebased: (state) => {
        carriedState = JSON.parse(state);
      },
      waitSlot: async () => {
        elapsed += 3000;
        fs.mkdirSync(path.join(mover, ".github", "scripts"), { recursive: true });
        commit(mover, ".github/scripts/updated-helper.cjs");
        git(mover, "push", "-q", "origin", "HEAD:main");
        holder.release();
        holder = null;
      },
      check: () =>
        assert.fail("should relaunch instead of checking in place when .github/scripts/ changed"),
    });

    const scriptBase = git(mover, "rev-parse", "HEAD");
    assert.equal(rebasedResult.status, "rebased");
    assert.equal(rebasedResult.base, scriptBase);
    assert.equal(rebasedResult.head, git(dir, "rev-parse", "HEAD"));
    assert.equal(carriedState.phases.localSlotWait, 3000);
    assert.equal(typeof carriedState.phases.rebase, "number");
    assert.deepEqual(recordsOf(dir), []);

    // Warm slot 0 was released before returning "rebased".
    verifyFree = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    verifyFree.release();
    verifyFree = null;

    // Case 2: origin edits mine.txt while we wait -> rebase conflicts and landings.jsonl records latestBase.
    const conflictMover = clone("conflict-mover");
    holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    await assert.rejects(
      () =>
        land({
          cwd: dir,
          remote: origin,
          warmLimit: 1,
          waitSlot: async () => {
            fs.writeFileSync(path.join(conflictMover, "mine.txt"), "conflict-from-main\n");
            git(conflictMover, "add", "mine.txt");
            git(conflictMover, "commit", "-qm", "conflict on mine.txt");
            git(conflictMover, "push", "-q", "origin", "HEAD:main");
            holder.release();
            holder = null;
          },
          check: () => assert.fail("should conflict before checking"),
        }),
      /rebase/i,
    );
    const conflictBase = git(conflictMover, "rev-parse", "HEAD");
    const lastRecord = recordsOf(dir).at(-1);
    assert.equal(lastRecord.status, "conflict");
    assert.equal(lastRecord.base, conflictBase);
  } finally {
    holder?.release();
    verifyFree?.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("waiting for a precheck slot releases cleanly if HEAD moves or uncommitted edits appear while waiting", async () => {
  const { root, origin, git, commit, dir } = checkoutFixture();
  let holder = null;
  let verifyFree = null;
  try {
    git(dir, "push", "-q", "origin", "HEAD:main");
    commit(dir, "mine.txt");

    // Case 1: uncommitted edit appears while waiting.
    holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    const dirtyResult = await land({
      cwd: dir,
      remote: origin,
      warmLimit: 1,
      waitSlot: async () => {
        fs.writeFileSync(path.join(dir, "stray.txt"), "dirty\n");
        holder.release();
        holder = null;
      },
      check: () => assert.fail("should not check dirty worktree"),
    });
    assert.equal(dirtyResult.status, "uncommitted");
    fs.rmSync(path.join(dir, "stray.txt"));

    // Warm slot 0 must be free again after early return.
    holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    const movedResult = await land({
      cwd: dir,
      remote: origin,
      warmLimit: 1,
      waitSlot: async () => {
        commit(dir, "another.txt");
        holder.release();
        holder = null;
      },
      check: () => assert.fail("should not check moved HEAD"),
    });
    assert.equal(movedResult.status, "head-moved");

    verifyFree = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });
    verifyFree.release();
    verifyFree = null;
  } finally {
    holder?.release();
    verifyFree?.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a kept checkout left dirty by a SIGKILLed holder rebuilds cleanly instead of reusing potentially poisoned node_modules", async () => {
  const { root, git, dir, first, second, listed } = checkoutFixture();
  try {
    const holder = holdInChild(dir, first, { warmLimit: 1 });
    let used;
    try {
      used = await holder.directory;
      assert.equal(await countBusyLandingCheckouts(path.dirname(path.dirname(used))), 1);
      // The holder died in a checkout: index half-updated, file half-written, git lock left, node_modules potentially poisoned.
      fs.mkdirSync(path.join(used, "node_modules"));
      fs.writeFileSync(path.join(used, "node_modules/marker"), "");
      git(used, "read-tree", second);
      fs.writeFileSync(path.join(used, "base.txt"), "half\n");
      const lock = git(used, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
      fs.writeFileSync(lock, "");
    } finally {
      holder.child.kill("SIGKILL");
      await holder.exited;
    }
    assert.equal(await countBusyLandingCheckouts(path.dirname(path.dirname(used))), 0);

    const check = () =>
      withPrivateCheckout({ cwd: dir, commit: second, warmLimit: 1 }, (directory, context) => {
        assert.equal(directory, used);
        assert.equal(git(directory, "rev-parse", "HEAD"), second);
        assert.equal(git(directory, "status", "--porcelain"), "");
        return {
          reused: context.reused,
          hasMarker: fs.existsSync(path.join(directory, "node_modules/marker")),
        };
      });

    // First run after SIGKILL sees the dirty marker and forces a clean rebuild, wiping node_modules.
    assert.deepEqual(await check(), { reused: false, hasMarker: false });

    // A subsequent clean run reuses the rebuilt warm checkout.
    assert.deepEqual(await check(), { reused: true, hasMarker: false });

    // Its worktree entry pruned while the directory stays.
    const admin = git(used, "rev-parse", "--path-format=absolute", "--git-dir");
    fs.rmSync(admin, { recursive: true });
    assert.deepEqual(await check(), { reused: false, hasMarker: false });

    // The directory deleted, with its entry left behind.
    fs.rmSync(used, { recursive: true });
    assert.deepEqual(await check(), { reused: false, hasMarker: false });
    assert.equal(listed().filter((entry) => entry === path.resolve(used)).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SQLITE_BUSY/win32 SQLITE_CANTOPEN, boot host & process start parsing, machine budget sizing, and landingCheckout validation", () => {
  // Primary and extended SQLite busy codes (5, SQLITE_BUSY_RECOVERY=261, SNAPSHOT=517, TIMEOUT=773).
  for (const errcode of [5, 261, 517, 773]) {
    assert.equal(isSqliteBusy({ errcode }), true, `errcode ${errcode} should be busy`);
  }
  for (const error of [{ errcode: 1 }, { errcode: 14 }, { errcode: "5" }, {}, null, undefined]) {
    assert.equal(isSqliteBusy(error), false);
  }

  // Windows transient SQLITE_CANTOPEN (14, and extended 270) when parent directory exists returns null in lockFile.
  for (const errcode of [14, 270]) {
    const cantOpen = Object.assign(new Error("unable to open database file"), { errcode });
    assert.equal(
      lockFile("/dir/0.lock", {
        platform: "win32",
        existsSync: () => true,
        openDatabase: () => {
          throw cantOpen;
        },
      }),
      null,
    );
    // Unique lock creation disables SQLITE_CANTOPEN suppression so persistent Windows failures throw instead of spinning.
    assert.throws(
      () =>
        lockFile("/dir/extra-uuid.lock", {
          platform: "win32",
          existsSync: () => true,
          tolerateCantOpen: false,
          openDatabase: () => {
            throw cantOpen;
          },
        }),
      (error) => error === cantOpen,
    );
    let closed = false;
    assert.equal(
      lockFile("/dir/0.lock", {
        platform: "win32",
        existsSync: () => true,
        openDatabase: () => ({
          exec: () => {
            throw cantOpen;
          },
          close: () => {
            closed = true;
          },
        }),
      }),
      null,
    );
    assert.equal(closed, true);
    assert.throws(
      () =>
        lockFile("/missing/0.lock", {
          platform: "win32",
          existsSync: () => false,
          openDatabase: () => {
            throw cantOpen;
          },
        }),
      /unable to open database file/,
    );
    assert.throws(
      () =>
        lockFile("/dir/0.lock", {
          platform: "linux",
          existsSync: () => true,
          openDatabase: () => {
            throw cantOpen;
          },
        }),
      /unable to open database file/,
    );
  }

  // Boot-scoped host identity across platforms.
  assert.equal(
    dirtyMarkerHost({
      platform: "darwin",
      hostname: () => "mac.local",
      spawn: () => ({
        status: 0,
        stdout: "{ sec = 1712345678, usec = 123456 } Fri Apr  5 12:34:38 2024\n",
      }),
    }),
    "darwin:mac.local:1712345678",
  );
  assert.equal(
    dirtyMarkerHost({
      platform: "darwin",
      hostname: () => "mac.local",
      spawn: () => ({ status: 1, stdout: "" }),
    }),
    null,
  );
  assert.equal(dirtyMarkerHost({ platform: "freebsd" }), null);

  // Process start time parsing handles Linux comm with spaces and parentheses, and macOS ps lstart.
  const fakeStat =
    "4242 (my (weird) proc) S 1 4242 4242 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 987654321 1000 10\n";
  assert.equal(
    readProcessStarted(4242, { platform: "linux", readFileSync: () => fakeStat }),
    "987654321",
  );
  assert.equal(
    readProcessStarted(4242, {
      platform: "darwin",
      spawn: () => ({ status: 0, stdout: "  Fri Nov 27 21:00:00 2026 \n" }),
    }),
    "Fri Nov 27 21:00:00 2026",
  );

  // Machine budget sizing matches check-changed.ts defaultConcurrency(cores, totalMemBytes).
  const GiB = 1024 ** 3;
  assert.equal(machineBudgetSlots(2, 8 * GiB), 1);
  assert.equal(machineBudgetSlots(10, 12 * GiB), 2);
  assert.equal(machineBudgetSlots(10, 10 * GiB), 1);
  assert.equal(machineBudgetSlots(16, 64 * GiB), 8);
  assert.equal(resolveWarmLimit(1), 1);
  assert.equal(resolveWarmLimit(3), 3);
  const policy = {
    slots: 3,
    nice: 10,
    max_workers: 4,
    min_available_memory_gib: 6,
    workloads: ["node", "ts", "vitest"],
  };
  assert.equal(resolveWarmLimit(undefined, { settings: policy }), 3);
  assert.equal(
    resolveWarmLimit(undefined, { settings: policy }),
    landingCheckSlots({ settings: policy }, {}, 12, 24 * GiB),
  );
  assert.equal(resolveWarmLimit(undefined, { settings: { ...policy, workloads: ["dotnet"] } }), 0);
  assert.deepEqual(
    checkNicePrefix(policy, "linux", () => 15),
    ["/usr/bin/nice", "-n", "4"],
  );
  assert.deepEqual(
    checkNicePrefix(policy, "darwin", () => 19),
    [],
  );

  // Tightened landingCheckout validation requires 16-hex clone folder and numeric or extra-<uuid> slot basename.
  assert.equal(landingCheckout("/cache/t3-landing-checkouts/0123456789abcdef/0"), true);
  assert.equal(landingCheckout("/cache/t3-landing-checkouts/0123456789abcdef/12"), true);
  assert.equal(
    landingCheckout(`/cache/t3-landing-checkouts/0123456789abcdef/extra-${randomUUID()}`),
    true,
  );
  assert.equal(landingCheckout("/cache/t3-landing-checkouts/0123456789abcdef/extra-bad"), false);
  assert.equal(landingCheckout("/cache/t3-landing-checkouts/not-hex-folder!!/0"), false);
  assert.equal(landingCheckout("/cache/t3-landing-checkouts/0123456789abcdef/feature"), false);
  assert.equal(landingCheckout(`/tmp/t3-landing-${randomUUID()}`), true);
  const remoteId = randomUUID();
  assert.equal(landingCheckout(`/tmp/t3-remote-land-${remoteId}/remote-land-${remoteId}`), true);
  assert.equal(landingCheckout(`/tmp/t3-remote-land-${remoteId}/worktree`), true);
  assert.equal(landingCheckout("/tmp/t3-remote-land-aB3_xZ/worktree"), true);
  assert.equal(landingCheckout(`/tmp/t3-remote-land-${remoteId}/other`), false);
  assert.equal(landingCheckout(`/tmp/t3-remote-land-${remoteId}/remote-land-other`), false);
  assert.equal(landingCheckout("/tmp/not-remote-land/worktree"), false);
  assert.equal(landingCheckout("/home/user/worktrees/my-branch"), false);
});

test("refuses a checkout with the reason its declared check policy cannot run it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-check-policy-"));
  const agents = path.join(home, ".agents");
  const fleet = (category = "personal-dev") => ({
    machines: { Laptop: { os: "macos", category, aliases: ["workstation"] } },
  });
  const settings = {
    slots: 3,
    nice: 10,
    max_workers: 4,
    min_available_memory_gib: 6,
    workloads: ["node", "ts", "vitest"],
  };
  const manifest = path.join(agents, "machine-config.json");
  const writeFleet = (value) =>
    fs.writeFileSync(path.join(agents, "fleet.json"), JSON.stringify(value));
  const writePolicy = (value) =>
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        machines: { Laptop: { check_slots: value } },
      }),
    );
  const read = () => readMachineCheckPolicy(home, "WORKSTATION.local");

  try {
    fs.mkdirSync(agents);
    writeFleet(fleet());
    assert.equal(read().settings, null);
    writePolicy(settings);
    assert.deepEqual(read().settings, settings);
    for (const [invalid, detail] of [
      [{ ...settings, tuning: 1 }, /unknown setting/],
      [{ ...settings, slots: 5 }, /check_slots.slots must be 1–4/],
      [{ ...settings, nice: 5 }, /check_slots.nice must be 10–19/],
      [{ ...settings, max_workers: 5 }, /check_slots.max_workers must be 1–4/],
      [{ ...settings, workloads: [...settings.workloads, "docker"] }, /Linux personal server/],
      [{ ...settings, workloads: ["node", "ts"] }, /lacks vitest/],
    ]) {
      writePolicy(invalid);
      await assert.rejects(acquireCheckoutSlot({ cwd: home, policy: read() }), detail);
    }
    fs.writeFileSync(manifest, "{ invalid");
    await assert.rejects(
      acquireCheckoutSlot({ cwd: home, policy: read() }),
      /machine-config.json is malformed/,
    );
    writeFleet(fleet("corporate-work"));
    await assert.rejects(acquireCheckoutSlot({ cwd: home, policy: read() }), /job machine/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("pre-turn queue polls avoid running Git while all warm slots are busy", async () => {
  const { root, dir } = checkoutFixture();
  const holder = await acquireCheckoutSlot({ cwd: dir, warmLimit: 1 });
  const oldTrace = process.env.GIT_TRACE2_EVENT;
  const trace = path.join(root, "queue-events.jsonl");
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    const controller = new AbortController();
    let queuedSize;
    let polls = 0;
    await assert.rejects(
      acquireCheckoutSlot({
        cwd: dir,
        warmLimit: 1,
        signal: controller.signal,
        onWaitStart: () => {
          queuedSize = fs.statSync(trace).size;
        },
        waitSlot: async () => {},
        onWaitPoll: () => {
          assert.equal(fs.statSync(trace).size, queuedSize);
          if (++polls === 3) controller.abort();
        },
      }),
      { name: "AbortError" },
    );
    assert.equal(polls, 3);
  } finally {
    if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = oldTrace;
    holder.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
