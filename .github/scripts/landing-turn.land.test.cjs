const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  LEASE_REF,
  LEASE_RESERVE_MS,
  TURN_ENV,
  TURN_MAX_MS,
  checkBudgetSeconds,
  keepAwake,
  land,
  pushChecked,
  testing: { acquire, acquireCheckoutSlot, refreshRebasedDependencies, release, tryAcquire },
  verifyPush,
} = require("./landing-turn.cjs");
const { ELSEWHERE, POSIX_ONLY, ZERO } = require("./landing-turn.env.testkit.cjs");
const { copyLanderScripts, setup } = require("./landing-turn.repo.testkit.cjs");
const {
  LANDING_UPDATES,
  logTransactions,
  watchPushRecord,
} = require("./landing-turn.records.testkit.cjs");
const { signalServer } = require("./landing-turn.signals.testkit.cjs");

test("a second lander cannot push to main while the first holds the turn, and the first checks under it only against a main that moved during its wait", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const first = clone("first");
    const second = clone("second");
    commit(first, "first.txt");
    commit(second, "second.txt");
    // Main moved after both started, so landing has to rebase and the earlier clone's checks would be stale.
    const mover = clone("mover");
    commit(mover, "mover.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");

    // Main from the named remote, as the CLI fetches it, also updates origin/main. A fetch that fails on that leaves
    // no turn ref behind, before the wait and in the turn, which it gives back.
    const lock = path.join(first, ".git/refs/remotes/origin/main.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const noTurnRefs = () =>
      assert.deepEqual(
        [
          git(first, "for-each-ref", "refs/worktree"),
          git(origin, "for-each-ref", "refs/heads/landing-lease"),
        ],
        ["", ""],
      );
    fs.writeFileSync(lock, "");
    await assert.rejects(
      () => land({ cwd: first, remote: "origin", check: () => assert.fail("checked") }),
      /git fetch failed/,
    );
    noTurnRefs();
    fs.rmSync(lock);

    // The lander rebases before it waits, and lands again from the rebased tree.
    const rebases = async () => {
      assert.deepEqual(
        await land({ cwd: first, remote: "origin", check: () => assert.fail("checked") }),
        {
          status: "rebased",
          base: git(mover, "rev-parse", "HEAD"),
          head: git(first, "rev-parse", "HEAD"),
        },
      );
      noTurnRefs();
      git(first, "merge-base", "--is-ancestor", git(mover, "rev-parse", "HEAD"), "HEAD");
    };
    await rebases();

    // Main moves while it waits behind the second lander's turn.
    const held = tryAcquire({ cwd: second, remote: origin, runId: "second" });
    await assert.rejects(
      () =>
        land({
          cwd: first,
          remote: "origin",
          check: (turn) => turn === null || assert.fail("checked under the turn"),
          sleep: () => {
            commit(mover, "moved.txt");
            git(mover, "push", "-q", "origin", "HEAD:main");
            fs.writeFileSync(lock, "");
            release({ cwd: second, remote: origin }, held);
          },
        }),
      /git fetch failed/,
    );
    noTurnRefs();
    fs.rmSync(lock);
    await rebases();

    // Checked before the wait against the main it rebased onto, and under the turn against the one main moved to.
    const rebasedOnto = git(mover, "rev-parse", "HEAD");
    const now = () => Date.UTC(2026, 0, 1);
    const again = tryAcquire({ cwd: second, remote: origin, runId: "second", now });
    const ticks = [1_000, 1_000 + 10 * 60 * 1000];
    const checks = [];
    const result = await land({
      cwd: first,
      remote: "origin",
      now,
      turnClock: () => ticks.shift(),
      sleep: () => {
        commit(mover, "during.txt");
        git(mover, "push", "-q", "origin", "HEAD:main");
        release({ cwd: second, remote: origin }, again);
      },
      check: (turn, base, seconds) => {
        checks.push([base, seconds]);
        if (turn === null) return true;
        assert.equal(tryAcquire({ cwd: second, remote: origin, runId: "second", now }), null);
        assert.throws(
          () => verifyPush({ cwd: second, remote: origin, env: {}, updates: LANDING_UPDATES, now }),
          /landing turn/,
        );
        assert.throws(
          () =>
            verifyPush({
              cwd: second,
              remote: origin,
              env: { [TURN_ENV]: "0".repeat(40) },
              updates: LANDING_UPDATES,
              now,
            }),
          /landing turn/,
        );
        verifyPush({
          cwd: first,
          remote: origin,
          env: { [TURN_ENV]: turn },
          updates: LANDING_UPDATES,
          now,
        });
        // A push of main that keeps the lease could move main after the lease ran out, so the holder too is refused.
        assert.throws(
          () =>
            verifyPush({
              cwd: first,
              remote: origin,
              env: { [TURN_ENV]: turn },
              updates: LANDING_UPDATES.slice(0, 1),
              now,
            }),
          /gives back its lease/,
        );
        return true;
      },
    });

    assert.equal(result.status, "landed");
    assert.deepEqual(checks, [
      [rebasedOnto, undefined],
      [git(mover, "rev-parse", "HEAD"), checkBudgetSeconds(TURN_MAX_MS, 10 * 60 * 1000)],
    ]);
    assert.equal(git(origin, "rev-parse", "main"), git(first, "rev-parse", "HEAD"));
    assert.equal(git(first, "merge-base", "--is-ancestor", "origin/main", "HEAD") === "", true);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    // Main came through the turn's own ref, which is gone; FETCH_HEAD is left to the checkout's other fetches.
    assert.deepEqual(
      [
        fs.existsSync(path.join(first, ".git/FETCH_HEAD")),
        git(first, "for-each-ref", "refs/worktree"),
      ],
      [false, ""],
    );
    assert.ok(tryAcquire({ cwd: second, remote: origin, runId: "second" }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander adds its tool text bytes to the ones main gained meanwhile, with no merge config set up", async () => {
  const { root, git, clone } = setup();
  try {
    const file = "apps/server/src/provider/agentContextBudget.json";
    const ship = (dir, claude, mcp) => {
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), `${JSON.stringify({ claude, mcp }, null, 2)}\n`);
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "budget");
    };
    const seed = path.join(root, "seed");
    copyLanderScripts(seed);
    fs.copyFileSync(
      path.join(__dirname, "../../.gitattributes"),
      path.join(seed, ".gitattributes"),
    );
    ship(seed, 100, 1000);
    git(seed, "push", "-q", "origin", "HEAD:main");
    const lander = clone("lander");
    ship(lander, 100, 1430);
    const mover = clone("mover");
    ship(mover, 105, 1050);
    git(mover, "push", "-q", "origin", "HEAD:main");

    const remote = git(lander, "remote", "get-url", "origin");
    assert.equal((await land({ cwd: lander, remote, check: () => true })).status, "rebased");

    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(lander, file), "utf8")), {
      claude: 105,
      mcp: 1480,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing keeps a Mac awake until it exits, and starts nothing elsewhere", () => {
  const started = [];
  const run = (command, args) => {
    started.push([command, ...args]);
    return { on: () => {}, unref: () => {} };
  };
  for (const platform of ["linux", "win32", "darwin"]) keepAwake({ platform, pid: 42, run });
  assert.deepEqual(started, [["/usr/bin/caffeinate", "-i", "-w", "42"]]);
});

test("a lander with uncommitted files, failing checks or a conflict with main does not push and holds no turn afterwards", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const before = git(origin, "rev-parse", "main");

    // Status lists each file, which takes these past spawnSync's 1 MiB default.
    const scratch = Array.from(
      { length: 8000 },
      (_, index) => `scratch-${String(index).padStart(4, "0")}-${"x".repeat(140)}.txt`,
    );
    for (const file of scratch) fs.writeFileSync(path.join(dir, file), "scratch\n");
    const uncommitted = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked a tree it cannot push"),
    });
    assert.equal(uncommitted.status, "uncommitted");
    assert.deepEqual(
      uncommitted.files,
      scratch.map((file) => `?? ${file}`),
    );
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    for (const file of scratch) fs.rmSync(path.join(dir, file));

    // Before it waits behind another lander's turn.
    const holder = clone("holder");
    const holding = tryAcquire({ cwd: holder, remote: origin, runId: "holder" });
    const result = await land({
      cwd: dir,
      remote: origin,
      check: () => false,
      sleep: () => assert.fail("waited for the turn"),
    });

    assert.equal(result.status, "check-failed");
    assert.equal(git(origin, "rev-parse", "main"), before);
    release({ cwd: holder, remote: origin }, holding);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");

    // A branch that moves during the wait is not what the checks passed for.
    const waiting = tryAcquire({ cwd: holder, remote: origin, runId: "holder" });
    const moved = await land({
      cwd: dir,
      remote: origin,
      check: () => true,
      sleep: () => {
        commit(dir, "later.txt");
        release({ cwd: holder, remote: origin }, waiting);
      },
    });
    assert.equal(moved.status, "head-moved");
    assert.equal(git(origin, "rev-parse", "main"), before);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    git(dir, "reset", "-q", "--hard", "HEAD~1");

    // Before it waits behind another lander's turn.
    const mover = clone("mover");
    fs.writeFileSync(path.join(mover, "change.txt"), "main's change\n");
    git(mover, "add", ".");
    git(mover, "commit", "-qm", "main's change");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const held = tryAcquire({ cwd: mover, remote: origin, runId: "mover" });
    await assert.rejects(
      () =>
        land({
          cwd: dir,
          remote: origin,
          check: () => assert.fail("checked"),
          sleep: () => assert.fail("waited for the turn"),
        }),
      /git rebase failed/,
    );
    assert.equal(git(origin, "rev-parse", "landing-lease/main"), held);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "the real CLI skips a conflict and reports exactly one failed check with or without a rebase",
  POSIX_ONLY,
  () => {
    const { root, git, clone, commit } = setup();
    try {
      const seed = path.join(root, "seed");
      copyLanderScripts(seed);
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "landing scripts");
      git(seed, "push", "-q", "origin", "HEAD:main");
      const conflict = clone("conflict");
      const rebased = clone("rebased");
      commit(conflict, "base.txt");
      commit(rebased, "change.txt");
      fs.writeFileSync(path.join(seed, "base.txt"), "moved\n");
      git(seed, "commit", "-qam", "move main");
      git(seed, "push", "-q", "origin", "HEAD:main");
      const direct = clone("direct");
      commit(direct, "direct.txt");
      const reports = path.join(root, "reports");
      fs.writeFileSync(
        path.join(root, "t3"),
        '#!/bin/sh\n[ "$1" = report-failure ] || exit 2\ncat >> "$REPORTS"\necho >> "$REPORTS"\n',
        { mode: 0o755 },
      );
      fs.writeFileSync(path.join(root, "vp"), '#!/bin/sh\n[ "$1 $2" != "run check:changed" ]\n', {
        mode: 0o755,
      });
      for (const cwd of [conflict, direct, rebased]) {
        fs.writeFileSync(reports, "");
        const run = spawnSync(
          process.execPath,
          [".github/scripts/landing-turn.cjs", "land", "--local"],
          {
            cwd,
            encoding: "utf8",
            timeout: 60000,
            env: { ...process.env, PATH: root + ":" + process.env.PATH, REPORTS: reports },
          },
        );
        assert.equal(run.status, 1, run.stderr);
        assert.equal(
          JSON.parse(run.stdout.trim().split("\n").at(-1)).status,
          cwd === conflict ? "conflict" : "check-failed",
          run.stderr,
        );
        const rows = fs
          .readFileSync(reports, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        assert.deepEqual(
          rows.map((row) => [row.stage, row.code]),
          cwd === conflict ? [] : [["landing", "exit_1"]],
          path.basename(cwd),
        );
      }
      assert.equal(git(rebased, "rev-parse", "HEAD~1"), git(seed, "rev-parse", "HEAD"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("the CLI continues with main's copy of the script after it rebases before the wait, and refuses an earlier copy's relaunch", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const seed = path.join(root, "seed");
    const scripts = path.join(seed, ".github/scripts");
    // process-tree.cjs loads this only on Windows, so a fixture that leaves it out passes everywhere else.
    assert.ok(copyLanderScripts(seed).includes("packages/shared/src/windowsProcessTreeScript.ts"));
    fs.writeFileSync(path.join(seed, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "scripts");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const lander = clone("lander");
    commit(lander, "change.txt");
    // The lockfile the lander's install was made for, which main's next commit replaces.
    const installedLock = git(lander, "rev-parse", "HEAD:pnpm-lock.yaml");
    fs.writeFileSync(
      path.join(scripts, "landing-turn.cjs"),
      'console.log(`main\'s copy: ${process.argv.slice(2).join(" ")}`);\n' +
        "console.log(Object.keys(JSON.parse(process.env.T3_LANDING_RECORD).phases).join());\n" +
        "console.log(process.env.T3_LANDING_INSTALLED_LOCK);\n" +
        "if (require('node:fs').existsSync('parent.txt')) process.exitCode = 1;\n",
    );
    fs.writeFileSync(path.join(seed, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# main\n");
    git(seed, "commit", "-qam", "main's script");
    git(seed, "push", "-q", "origin", "HEAD:main");

    const cli = (...args) =>
      spawnSync(
        process.execPath,
        [path.join(lander, ".github/scripts/landing-turn.cjs"), ...args],
        {
          cwd: lander,
          encoding: "utf8",
        },
      );
    // An earlier copy relaunched with `land --base --head`, before it listed the overlaps: refused, not continued.
    const before = git(lander, "rev-parse", "HEAD");
    const earlier = cli("land", "--base", git(seed, "rev-parse", "HEAD"), "--head", before);
    assert.deepEqual([earlier.status, earlier.stdout], [2, ""], earlier.stderr);
    assert.equal(git(lander, "rev-parse", "HEAD"), before);

    const parent = clone("parent");
    git(parent, "reset", "-q", "--hard", git(seed, "rev-parse", "HEAD~1"));
    commit(parent, "parent.txt");
    const outcomes = [];
    const script = require(path.join(parent, ".github/scripts/landing-turn.cjs"));
    assert.equal(
      await script.main(["land", "--local"], {
        cwd: parent,
        terminalOutcome: (status) => outcomes.push(status),
      }),
      1,
    );
    assert.deepEqual(outcomes, ["rebased"]);
    const run = cli("land");

    assert.deepEqual(
      [run.status, run.stdout],
      [
        0,
        `main's copy: land-rebased --base ${git(seed, "rev-parse", "HEAD")} --head ${git(lander, "rev-parse", "HEAD")}\nrebase\n${installedLock}\n`,
      ],
      run.stderr,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing that stops after its rebase changed the lockfile installs it, replacing a stale vite-plus", async () => {
  const { root, git, clone } = setup();
  try {
    const seed = path.join(root, "seed");
    const lock = (version) => {
      fs.writeFileSync(path.join(seed, "pnpm-lock.yaml"), `packages:\n\n  vite-plus@${version}:\n`);
      git(seed, "add", "pnpm-lock.yaml");
      git(seed, "commit", "-qm", `vite-plus ${version}`);
      git(seed, "push", "-q", "origin", "HEAD:main");
    };
    const pull = () => git(lander, "pull", "-q", "--rebase", "origin", "main");
    lock("1.4.0");
    const lander = clone("lander");
    const vitePlus = path.join(lander, "node_modules/vite-plus/package.json");
    const installer = path.join(root, "install.cjs");
    fs.writeFileSync(
      installer,
      'require("node:fs").writeFileSync("node_modules/vite-plus/package.json", JSON.stringify({ version: "1.8.0" }));\n',
    );
    const installCommand = `"${process.execPath}" "${installer}"`;
    const lockBefore = git(lander, "rev-parse", "HEAD:pnpm-lock.yaml");
    const reports = [];
    const report = (line) => reports.push(line);
    const refresh = (command) =>
      refreshRebasedDependencies(lander, lockBefore, { installCommand: command, report });

    // Nothing installed, as a remote landing's throwaway worktree: nothing stale, so a failing command never runs.
    lock("1.6.0");
    pull();
    assert.deepEqual(await refresh("exit 3"), { refreshed: false });
    fs.mkdirSync(path.dirname(vitePlus), { recursive: true });
    fs.writeFileSync(vitePlus, JSON.stringify({ version: "1.4.0" }));
    git(lander, "reset", "-q", "--hard", "HEAD~1");
    // The lockfile did not change.
    assert.deepEqual(await refresh("exit 3"), { refreshed: false });
    assert.deepEqual(reports, []);

    lock("1.8.0");
    pull();
    assert.deepEqual(await refresh(installCommand), { refreshed: true });
    assert.equal(JSON.parse(fs.readFileSync(vitePlus, "utf8")).version, "1.8.0");
    assert.match(reports.at(-1), /vite-plus here 1\.8\.0 \(was 1\.4\.0\), gate 1\.8\.0/);

    lock("1.9.0");
    pull();
    assert.deepEqual(await refresh("exit 3"), { refreshed: false, failed: true });
    assert.match(reports.at(-1), /failed here \(vite-plus here 1\.8\.0, gate 1\.9\.0\)/);

    // Main dropped its lockfile: there is nothing to install from.
    git(seed, "rm", "-q", "pnpm-lock.yaml");
    git(seed, "commit", "-qm", "no lockfile");
    git(seed, "push", "-q", "origin", "HEAD:main");
    pull();
    reports.length = 0;
    assert.deepEqual(await refresh("exit 3"), { refreshed: false });
    assert.deepEqual(reports, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a waiting lander takes the turn over from a holder whose lease expired, and gives up after its wait", () => {
  const { root, origin, clone } = setup();
  try {
    const holder = clone("holder");
    const waiter = clone("waiter");
    const past = Date.parse("2026-01-01T00:00:00Z");
    assert.ok(
      tryAcquire({
        cwd: holder,
        remote: origin,
        runId: "holder",
        now: () => past,
        machine: ELSEWHERE,
      }),
    );

    assert.ok(acquire({ cwd: waiter, remote: origin, maxWaitMs: 0 }));
    // A poll every few seconds leaves FETCH_HEAD to the checkout's other fetches.
    assert.equal(fs.existsSync(path.join(waiter, ".git/FETCH_HEAD")), false);
    assert.throws(
      () => acquire({ cwd: holder, remote: origin, maxWaitMs: 0, sleep: () => {} }),
      /still holds/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the turn is held only for a callback in one process: the module exports no way to take it or give it back", () => {
  const exported = require("./landing-turn.cjs");
  assert.deepEqual(
    ["acquire", "tryAcquire", "release"].filter((name) => name in exported),
    [],
  );
});

test("a landing and a push of a commit checked elsewhere each move main and give the turn back in one push", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    const transactions = logTransactions(origin);
    commit(dir, "landed.txt");
    assert.equal((await land({ cwd: dir, remote: origin, check: () => true })).status, "landed");
    const landed = git(dir, "rev-parse", "HEAD");
    commit(dir, "synced.txt");
    const synced = git(dir, "rev-parse", "HEAD");
    await pushChecked({ cwd: dir, remote: origin, head: synced });

    assert.equal(git(origin, "rev-parse", "main"), synced);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    // One transaction each: origin never holds the new main beside the lease, nor drops the lease while main stays.
    // HEAD names main in origin, so it appears beside main for its reflog alone.
    assert.deepEqual(
      transactions()
        .filter((updates) => updates.some(({ ref }) => ref === "refs/heads/main"))
        .map((updates) =>
          updates
            .filter(({ ref }) => ref !== "HEAD")
            .map(({ newSha, ref }) => [ref, newSha])
            .sort(),
        ),
      [landed, synced].map((head) => [
        [LEASE_REF, ZERO],
        ["refs/heads/main", head],
      ]),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a stack of three commits rebases onto a main that moved and lands whole, in order, in one push", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    const transactions = logTransactions(origin);
    const tasks = ["task-1.txt", "task-2.txt", "task-3.txt"];
    for (const task of tasks) commit(dir, task);
    const mover = clone("mover");
    commit(mover, "moved.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const moved = git(mover, "rev-parse", "HEAD");

    assert.equal((await land({ cwd: dir, remote: origin, check: () => true })).status, "rebased");
    assert.equal((await land({ cwd: dir, remote: origin, check: () => true })).status, "landed");

    const head = git(dir, "rev-parse", "HEAD");
    assert.equal(git(origin, "rev-parse", "main"), head);
    assert.deepEqual(
      git(origin, "log", "--format=%s", "--reverse", `${moved}..main`).split("\n"),
      tasks,
    );
    assert.equal(git(origin, "rev-list", "--merges", `${moved}..main`), "");
    // One transaction moves main from where the mover left it to the stack's tip and gives the turn back.
    const pushes = transactions().filter((updates) =>
      updates.some(({ ref }) => ref === "refs/heads/main"),
    );
    assert.deepEqual(
      pushes
        .at(-1)
        .filter(({ ref }) => ref !== "HEAD")
        .map(({ oldSha, newSha, ref }) => [
          ref,
          ref === LEASE_REF ? newSha : `${oldSha}..${newSha}`,
        ])
        .sort(),
      [
        [LEASE_REF, ZERO],
        ["refs/heads/main", `${moved}..${head}`],
      ],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing's git calls leave the event loop free, so its renewals run while it rebases", async () => {
  const { root, origin, git, clone, commit } = setup();
  let renew;
  let renewed = null;
  // The rebase, which runs no hooks, waits in a checkout filter until the test renewed the lease.
  const signals = await signalServer(root, (name, answer) => {
    if (name !== "rebasing") return;
    const before = git(origin, "rev-parse", LEASE_REF);
    renew();
    renewed = git(origin, "rev-parse", `${LEASE_REF}^`) === before;
    answer();
  });
  try {
    const dir = clone("lander");
    commit(dir, "mine.txt");
    const mover = clone("mover");
    fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "mover.txt filter=pause\n");
    // Git runs the filter with sh when the rebase checks out the commit main gained.
    git(dir, "config", "filter.pause.smudge", `${signals.command("rebasing")}; cat`);
    const result = await land({
      cwd: dir,
      remote: origin,
      every: (_ms, tick) => ((renew = tick), () => {}),
      check: (turn) => {
        // Main moves after the check before the wait, so the lander rebases under the turn.
        if (turn === null) {
          commit(mover, "mover.txt");
          git(mover, "push", "-q", "origin", "HEAD:main");
        }
        return true;
      },
    });
    assert.equal(result.status, "landed");
    assert.equal(renewed, true, "the lease was not renewed while the rebase ran");
  } finally {
    await signals.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing hands its check what the turn leaves, less the reserve for the push", () => {
  const full = (TURN_MAX_MS - LEASE_RESERVE_MS) / 1000;
  assert.equal(checkBudgetSeconds(TURN_MAX_MS, 0), full);
  assert.equal(checkBudgetSeconds(TURN_MAX_MS, 30 * 60 * 1000), full - 1800);
  assert.equal(checkBudgetSeconds(TURN_MAX_MS - 60 * 60 * 1000, 0), full - 3600);
  assert.equal(checkBudgetSeconds(TURN_MAX_MS, TURN_MAX_MS), 1);
});

test("land passes the budget the turn has left, measured from the turn's start", async () => {
  const { root, origin, clone, commit, git } = setup();
  try {
    const dir = clone("lander");
    const mover = clone("mover");
    commit(dir, "budget.txt");
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    let wall = epoch;
    const ticks = [1_000, 1_000 + 10 * 60 * 1000];
    let budget;
    const result = await land({
      cwd: dir,
      remote: origin,
      now: () => wall,
      // An hour of the turn is gone when it starts, as when a take whose answer was lost is confirmed later.
      turnClock: () => {
        wall = epoch + 60 * 60 * 1000;
        return ticks.shift();
      },
      check: (turn, _base, seconds) => {
        if (turn) budget = seconds;
        else {
          assert.equal(seconds, undefined);
          commit(mover, "new-main.txt");
          git(mover, "push", "-q", "origin", "HEAD:main");
        }
        return true;
      },
    });
    assert.equal(result.status, "landed");
    assert.equal(budget, (TURN_MAX_MS - LEASE_RESERVE_MS) / 1000 - 3600 - 600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander whose main stays still checks once, before its wait, and holds the turn for the push alone", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "still.txt");
    const holder = clone("holder");
    const held = tryAcquire({ cwd: holder, remote: origin, runId: "holder" });
    const checks = [];
    const pushRecord = watchPushRecord(git, origin, dir);
    const result = await land({
      cwd: dir,
      remote: origin,
      check: (turn, base) => (checks.push([turn, base]), true),
      sleep: () => {
        assert.equal(checks.length, 1);
        release({ cwd: holder, remote: origin }, held);
      },
    });
    assert.equal(result.status, "landed");
    assert.deepEqual(checks, [[null, git(holder, "rev-parse", "HEAD")]]);
    // A waiter that read the record while git pushed saw the push in flight.
    assert.equal(pushRecord().pushing, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the checks read a private checkout of the landed commit, not the lander's worktree", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.txt");
    const landed = git(dir, "rev-parse", "HEAD");
    let seen;

    const result = await land({
      cwd: dir,
      remote: origin,
      check: (_turn, _base, _budget, directory) => {
        // An edit made and undone while the checks run leaves the worktree clean again.
        fs.writeFileSync(path.join(dir, "base.txt"), "transient\n");
        seen = fs.readFileSync(path.join(directory, "base.txt"), "utf8");
        fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
        assert.equal(git(directory, "rev-parse", "HEAD"), landed);
        assert.notEqual(path.resolve(directory), path.resolve(dir));
        return true;
      },
    });

    assert.equal(seen, "base\n");
    assert.equal(result.status, "landed");
    assert.equal(git(origin, "rev-parse", "main"), landed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing continued after its rebase checks against the main it rebased onto, and stops if its branch left it", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "mine.txt");
    const mover = clone("mover");
    commit(mover, "first.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const first = git(mover, "rev-parse", "HEAD");
    const rebased = await land({
      cwd: lander,
      remote: origin,
      check: () => assert.fail("checked"),
    });
    assert.deepEqual(rebased, {
      status: "rebased",
      base: first,
      head: git(lander, "rev-parse", "HEAD"),
    });
    commit(mover, "second.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    // A checkout switched to another branch after the rebase holds the base, but is not what was rebased.
    git(lander, "switch", "-q", "-c", "other", first);
    const switched = await land({
      cwd: lander,
      remote: origin,
      rebased,
      check: () => assert.fail("checked"),
    });
    assert.equal(switched.status, "head-moved");
    git(lander, "switch", "-q", "-");

    const checks = [];
    const result = await land({
      cwd: lander,
      remote: origin,
      rebased,
      check: (turn, base) => (checks.push([turn !== null, base]), true),
    });

    assert.equal(result.status, "landed");
    assert.deepEqual(checks, [
      [false, first],
      [true, git(mover, "rev-parse", "HEAD")],
    ]);
    // The mover's branch is behind the commit that landed, as a rebased branch that was reset would be.
    git(mover, "fetch", "-q", "origin");
    const left = await land({
      cwd: mover,
      remote: origin,
      rebased: { base: result.commit, head: git(mover, "rev-parse", "HEAD") },
      check: () => assert.fail("checked"),
    });
    assert.equal(left.status, "head-moved");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander stops when its checkout is switched while it fetches main before the wait", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "mine.txt");
    // The fetch runs this transport, which moves the checkout as another process could, then serves main.
    const transport = path.join(root, "switching-transport.sh");
    fs.writeFileSync(
      transport,
      `git -C "${lander}" switch -q -c elsewhere HEAD~1\nexec git upload-pack "${origin}"\n`,
    );
    git(lander, "config", "protocol.ext.allow", "always");
    // ext:: splits its command at spaces; `% ` and `%%` keep the path whole.
    const quoted = transport.replaceAll("%", "%%").replaceAll(" ", "% ");
    git(lander, "remote", "add", "switching", `ext::sh ${quoted}`);
    const result = await land({
      cwd: lander,
      remote: "switching",
      check: () => assert.fail("checked"),
    });
    assert.equal(result.status, "head-moved");
    assert.equal(git(lander, "branch", "--show-current"), "elsewhere");
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander stops when its checkout is switched while it inspects the working tree", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "mine.txt");
    // Another commit with the same tree, so the working tree stays clean after the switch.
    const other = git(lander, "commit-tree", "HEAD^{tree}", "-p", "HEAD~1", "-m", "other");
    git(lander, "branch", "elsewhere", other);
    // `git status` runs this fsmonitor hook from the worktree, so no path of the fixture goes through a shell.
    const script = "#!/bin/sh\ngit symbolic-ref HEAD refs/heads/elsewhere\nexit 1\n";
    fs.writeFileSync(path.join(lander, ".git", "switching-fsmonitor.sh"), script, { mode: 0o755 });
    git(lander, "config", "core.fsmonitor", ".git/switching-fsmonitor.sh");
    const result = await land({ cwd: lander, remote: origin, check: () => assert.fail("checked") });
    assert.equal(result.status, "head-moved");
    assert.equal(git(lander, "branch", "--show-current"), "elsewhere");
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander stops when its checkout is switched while it fetches a main that moved under the turn", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "mine.txt");
    const racer = clone("racer");
    let started = false;
    const result = await land({
      cwd: lander,
      remote: origin,
      check: () => true,
      turnClock: () => {
        if (!started) {
          started = true;
          git(lander, "switch", "-q", "-c", "elsewhere", "HEAD~1");
          commit(racer, "raced.txt");
          git(racer, "push", "-q", "origin", "HEAD:main");
        }
        return 0;
      },
    });
    assert.equal(result.status, "head-moved");
    assert.equal(git(origin, "rev-parse", "main"), git(racer, "rev-parse", "HEAD"));
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander waiting for a checkout slot ends on a conflict with a main that moved meanwhile", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const lander = clone("lander");
    const mover = clone("mover");
    fs.writeFileSync(path.join(lander, "shared.txt"), "mine\n");
    git(lander, "add", ".");
    git(lander, "commit", "-qm", "mine");
    const held = await acquireCheckoutSlot({ cwd: lander, role: "preWait", warmLimit: 1 });
    try {
      let clock = 0;
      let waits = 0;
      await assert.rejects(
        () =>
          land({
            cwd: lander,
            remote: origin,
            warmLimit: 1,
            waitClock: () => clock,
            check: () => assert.fail("checked a tree that conflicts with main"),
            waitSlot: () => {
              waits += 1;
              assert.ok(waits <= 2, "kept waiting after main conflicted");
              if (waits === 1) {
                fs.writeFileSync(path.join(mover, "shared.txt"), "theirs\n");
                git(mover, "add", ".");
                git(mover, "commit", "-qm", "theirs");
                git(mover, "push", "-q", "origin", "HEAD:main");
                clock += 60_000;
              }
            },
          }),
        (error) => error.landingStatus === "conflict",
      );
      assert.equal(git(lander, "status", "--porcelain"), "");
    } finally {
      held.release();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander queued for main's turn ends on a conflict with a main that moved meanwhile", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const lander = clone("lander");
    const holder = clone("holder");
    const mover = clone("mover");
    fs.writeFileSync(path.join(lander, "shared.txt"), "mine\n");
    git(lander, "add", ".");
    git(lander, "commit", "-qm", "mine");
    assert.ok(tryAcquire({ cwd: holder, remote: origin, runId: "holder", machine: ELSEWHERE }));
    let pushed = false;
    const result = await land({
      cwd: lander,
      remote: origin,
      check: () => {
        if (!pushed) {
          pushed = true;
          fs.writeFileSync(path.join(mover, "shared.txt"), "theirs\n");
          git(mover, "add", ".");
          git(mover, "commit", "-qm", "theirs");
          git(mover, "push", "-q", "origin", "HEAD:main");
        }
        return true;
      },
      pollMs: 20,
      conflictWatchMs: 20,
    });
    assert.equal(result.status, "conflict");
    assert.deepEqual(result.files, ["shared.txt"]);
    assert.equal(git(lander, "status", "--porcelain"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("temporary landing gates cannot report to the installed failure ledger", () => {
  assert.equal(process.env.T3CODE_HOME, path.join(process.env.XDG_CACHE_HOME, "test-t3-home"));
  const { reportRequiredOutcome } = require("./required-operation.cjs");
  const recorded = [];
  const send = (_cmd, _args, opts) => {
    recorded.push(JSON.parse(opts.input).stage);
    return { status: 0 };
  };
  reportRequiredOutcome("landing", 1, send, { outcome: "conflict" });
  reportRequiredOutcome("landing", 1, send, { outcome: "rebased" });
  reportRequiredOutcome("pre_push", 1, send, { insideLanding: true });
  reportRequiredOutcome("landing", 1, send, { outcome: "check-failed" });
  reportRequiredOutcome("pre_push", 1, send);
  assert.deepEqual(recorded, ["landing", "pre_push"]);
});
