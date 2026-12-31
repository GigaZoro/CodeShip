const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const { FAILING_MS, LEASE_REF, LEASE_TTL_MS } = require("./landing-turn.cjs");
const {
  acquire,
  land,
  main,
  pushChecked,
  release,
  tryAcquire,
} = require("./landing-turn.api.testkit.cjs");
const { QUEUE_STALE_MS } = require("./lease-queue.cjs");
const { QUEUE_PREFIX, ZERO } = require("./landing-turn.env.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { loseNextAnswer } = require("./landing-turn.records.testkit.cjs");
const { running } = require("./landing-turn.signals.testkit.cjs");

/** Counts a clone's reads of origin since `restart()`, and fails those numbered `from` to `to`. */
function failReads(root, clone, git) {
  const folder = fs.mkdtempSync(path.join(root, "reads-"));
  const file = (name) => path.join(folder, name).replaceAll("\\", "/");
  const fail = (from, to) => fs.writeFileSync(file("span"), `${from} ${to}\n`);
  const restart = () => fs.writeFileSync(file("log"), "");
  restart();
  fail(0, 0);
  git(
    clone,
    "config",
    "remote.origin.uploadpack",
    `echo >>"${file("log")}"; n=$(wc -l <"${file("log")}"); read from to <"${file("span")}"; test $n -lt $from -o $n -gt $to && git-upload-pack`,
  );
  return { fail, restart, count: () => fs.readFileSync(file("log"), "utf8").length };
}

const { readPastFailures, RemoteFailure, remoteRefsAsync, readHolderAsync } =
  require("./landing-turn.cjs").testing;

for (const [command, read] of [
  ["ls-remote", (lease) => remoteRefsAsync(lease, [LEASE_REF])],
  ["fetch", (lease) => readHolderAsync(lease, ZERO)],
]) {
  test(`AB#23332: a wrong address stops git ${command} after one attempt`, async (t) => {
    const { root, clone } = setup();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const lease = { cwd: clone("lander"), remote: path.join(root, "missing.git") };
    let attempts = 0;
    await assert.rejects(
      readPastFailures(
        () => {
          attempts++;
          return read(lease);
        },
        { pollMs: 0, awakeClock: () => (attempts < 2 ? 0 : FAILING_MS) },
      ),
      (error) => {
        assert.match(
          error.message,
          new RegExp(`git ${command} failed: .*does not appear to be a git repository`),
        );
        assert.ok(!(error instanceof RemoteFailure));
        return true;
      },
    );
    assert.equal(attempts, 1);
  });
}

test("AB#18406: stalled reads share one awake deadline and late success fails", async () => {
  let time = 0;
  let calls = 0;
  await assert.rejects(
    readPastFailures(
      (limit = FAILING_MS) => {
        calls++;
        time += limit;
        if (time >= FAILING_MS) return "late";
        throw new RemoteFailure("stall");
      },
      { awakeClock: () => time, pollMs: 0 },
    ),
    /stall|deadline/,
  );
  assert.ok(calls >= 3);
  assert.equal(time, FAILING_MS);
});

test("AB#18406: abort during a pause starts no further read", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    readPastFailures(
      () => {
        calls++;
        setImmediate(() => controller.abort(new Error("lost turn")));
        throw new RemoteFailure("stall");
      },
      { signal: controller.signal },
    ),
    /lost turn/,
  );
  assert.equal(calls, 1);
});

test("AB#18406: a turn lost during a read without patience is reported as the lost turn", async () => {
  for (const end of [() => "read", () => Promise.reject(new RemoteFailure("stopped"))]) {
    const controller = new AbortController();
    const read = () => {
      controller.abort(new Error("lost turn"));
      return end();
    };
    await assert.rejects(
      readPastFailures(read, { failingMs: 0, signal: controller.signal }),
      /lost turn/,
    );
  }
});

test("AB#18406: the first main fetch can fail once", async (t) => {
  const { root, git, clone, commit } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = clone("first");
  commit(cwd, "first.txt");
  failReads(root, cwd, git).fail(1, 1);
  assert.equal(
    (await land({ cwd, remote: "origin", failingMs: FAILING_MS, pollMs: 1, check: () => true }))
      .status,
    "landed",
  );
});

test("AB#18406: a landing survives any one failed read of origin under its turn", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const landing = async (failedRead) => {
      const lander = clone(`lander-${failedRead}`);
      commit(lander, `lander-${failedRead}.txt`);
      const reads = failReads(root, lander, git);
      const result = await land({
        cwd: lander,
        remote: "origin",
        failingMs: FAILING_MS,
        pollMs: 1,
        every: () => {
          reads.restart();
          reads.fail(failedRead, failedRead);
          return () => {};
        },
        check: () => true,
        finalize: () => true,
        report: () => {},
      });
      assert.equal(result.status, "landed", `read ${failedRead} failed`);
      assert.equal(git(origin, "rev-parse", "main"), git(lander, "rev-parse", "HEAD"));
      return reads.count();
    };
    const reads = await landing(0);
    assert.ok(
      reads >= 4,
      "main and the sync lease are read when the turn starts and again at the push",
    );
    for (let failedRead = 1; failedRead <= reads; failedRead += 1) await landing(failedRead);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#18406: the push of a checked commit survives any one failed read of origin under its turn", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const push = async (failedRead) => {
    const cwd = clone(`sync-${failedRead}`);
    commit(cwd, `sync-${failedRead}.txt`);
    const head = git(cwd, "rev-parse", "HEAD");
    const reads = failReads(root, cwd, git);
    await pushChecked({
      cwd,
      remote: "origin",
      head,
      failingMs: FAILING_MS,
      pollMs: 1,
      every: () => {
        reads.restart();
        reads.fail(failedRead, failedRead);
        return () => {};
      },
    });
    assert.equal(git(origin, "rev-parse", "main"), head, `read ${failedRead} failed`);
    return reads.count();
  };
  const reads = await push(0);
  assert.ok(reads >= 1, "main is read under the turn");
  for (let failedRead = 1; failedRead <= reads; failedRead += 1) await push(failedRead);
});

test("AB#18406: a turn lost while the push of a checked commit reads main again ends it without a push", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [cwd, other] = [clone("sync"), clone("other")];
  commit(cwd, "sync.txt");
  const before = git(origin, "rev-parse", "main");
  const othersLease = tryAcquire({ cwd: other, remote: "origin", runId: "other" });
  release({ cwd: other, remote: "origin" }, othersLease);
  const reads = failReads(root, cwd, git);
  let renew;
  t.mock.method(process.stderr, "write", (text) => {
    if (!String(text).startsWith("landing: git ls-remote failed")) return true;
    reads.fail(0, 0);
    git(origin, "update-ref", LEASE_REF, othersLease);
    renew();
    return true;
  });
  await assert.rejects(
    pushChecked({
      cwd,
      remote: "origin",
      head: git(cwd, "rev-parse", "HEAD"),
      failingMs: FAILING_MS,
      pollMs: 1,
      every: (_ms, renewHeld) => {
        renew = renewHeld;
        reads.restart();
        reads.fail(1, 1);
        return () => {};
      },
    }),
    /lost main's landing turn before the push/,
  );
  assert.equal(git(origin, "rev-parse", "main"), before);
  assert.equal(git(origin, "rev-parse", LEASE_REF), othersLease);
});

test("AB#18406: origin that keeps failing under the turn ends the landing, which gives the turn back", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "lander.txt");
    const before = git(origin, "rev-parse", "main");
    const reads = failReads(root, lander, git);
    let failingTicks = null;
    await assert.rejects(
      land({
        cwd: lander,
        remote: "origin",
        failingMs: 4 * 60_000,
        pollMs: 1,
        // Origin answers again once the landing gave up on it, so that the release is what is seen last.
        awakeClock: () => {
          if (failingTicks === null) return 0;
          failingTicks += 1;
          if (failingTicks > 5) reads.fail(0, 0);
          return failingTicks * 60_000;
        },
        every: () => {
          reads.restart();
          reads.fail(1, 1000);
          failingTicks = 0;
          return () => {};
        },
        check: () => true,
        report: () => {},
      }),
      /git fetch failed/,
    );
    assert.equal(git(origin, "rev-parse", "main"), before);
    assert.equal(git(origin, "for-each-ref", LEASE_REF), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#18406: a push whose answer was lost counts as landed although the read that confirms it fails once", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  let lost = null;
  try {
    const lander = clone("lander");
    commit(lander, "lander.txt");
    let ticks = 0;
    t.mock.method(process.stderr, "write", (text) => {
      if (String(text).startsWith("landing: git ls-remote failed")) lost.reconnect();
      return true;
    });
    const result = await land({
      cwd: lander,
      remote: "origin",
      failingMs: FAILING_MS,
      pollMs: 1,
      awakeClock: () => (lost?.cuts().length ? (ticks += 1) : 0),
      every: () => () => {},
      check: () => true,
      finalize: () => {
        lost = loseNextAnswer(lander, origin, git, true);
        return true;
      },
      report: () => {},
    });
    assert.equal(result.status, "landed");
    assert.equal(lost.cuts().length, 1);
    assert.equal(git(origin, "rev-parse", "main"), result.commit);
  } finally {
    lost?.uninstall();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a waiting lander that cannot fetch the holder's lease leaves it in place", () => {
  const { root, origin, git, clone } = setup();
  try {
    const holder = clone("holder");
    const waiter = clone("waiter");
    const held = tryAcquire({ cwd: holder, remote: origin, runId: "holder" });
    // Origin lists the lease but cannot send its commit, as when the fetch after the listing fails.
    fs.rmSync(path.join(origin, "objects", held.slice(0, 2), held.slice(2)));

    assert.throws(() => acquire({ cwd: waiter, remote: origin, maxWaitMs: 0 }), /git fetch failed/);
    assert.equal(git(waiter, "ls-remote", "--refs", origin, LEASE_REF).split("\t")[0], held);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a waiting lander staggers its polls and fetches an unchanged lease once", () => {
  const { root, origin, git, clone } = setup();
  const trace = path.join(root, "git-trace.jsonl");
  try {
    const holder = clone("holder");
    const waiter = clone("waiter");
    const held = tryAcquire({ cwd: holder, remote: origin, runId: "holder" });
    const pauses = [];
    const samples = [0, 0.75];
    let clock = 0;
    process.env.GIT_TRACE2_EVENT = trace;

    assert.throws(
      () =>
        acquire({
          cwd: waiter,
          remote: origin,
          pollMs: 5_000,
          // Poll 2 observes this waiter's own entry as the queue head and resets movedAt to 4_000; poll 3 runs at 9_500.
          maxWaitMs: 5_500,
          clock: () => clock,
          awakeClock: () => clock,
          random: () => {
            assert.ok(samples.length > 0, "polled past maxWaitMs");
            return samples.shift();
          },
          sleep: (ms) => {
            clock += ms;
            pauses.push(ms);
          },
        }),
      /still holds/,
    );
    assert.deepEqual(pauses, [4_000, 5_500]);
    const commands = fs
      .readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ event }) => event === "start")
      .map(({ argv }) => argv);
    assert.equal(
      commands.filter((argv) => argv.includes("ls-remote") && argv.at(-1) === LEASE_REF).length,
      3,
    );
    assert.equal(
      commands.filter((argv) => argv.includes("fetch") && argv.at(-1) === held).length,
      1,
    );
    assert.equal(git(waiter, "ls-remote", "--refs", origin, LEASE_REF).split("\t")[0], held);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing reports an unconfirmed lease release without throwing from finally, and exits nonzero", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const hooks = path.join(origin, "hooks");
    git(origin, "config", "core.hooksPath", hooks);
    fs.writeFileSync(
      path.join(hooks, "update"),
      `#!/bin/sh\n[ "$1 $3" != '${LEASE_REF} ${ZERO}' ]\n`,
      { mode: 0o755 },
    );

    // Non-push exit under the turn: release fails in finally without throwing, and land surfaces releaseConfirmed: false.
    const lander = clone("lander");
    const mover = clone("mover");
    commit(lander, "change.txt");
    let checks = 0;
    const failedCheck = await land({
      cwd: lander,
      remote: origin,
      every: () => () => {},
      check: () => {
        checks += 1;
        if (checks === 1) {
          commit(mover, "other.txt");
          git(mover, "push", "-q", "origin", "HEAD:main");
          return true;
        }
        return false;
      },
    });
    assert.deepEqual(failedCheck, { status: "check-failed", releaseConfirmed: false });
    const [record] = fs
      .readFileSync(path.join(lander, ".git", "t3-landing", "landings.jsonl"), "utf8")
      .split("\n")
      .map((line) => line && JSON.parse(line));
    assert.deepEqual([record.status, record.releaseConfirmed], ["check-failed", false]);
    assert.ok(git(origin, "rev-parse", LEASE_REF));

    // Clear the lease directly on the bare remote before exercising the CLI land and push paths.
    git(origin, "update-ref", "-d", LEASE_REF);

    // When main takes the commit while the landing runs, as an earlier lander's late push does, and the fallback
    // release fails, CLI land prints the landed commit and exits 1.
    const cliLander = clone("cli-lander");
    commit(cliLander, "cli.txt");
    const head = git(cliLander, "rev-parse", "HEAD");
    const latePush = clone("late-push");
    git(latePush, "fetch", "-q", cliLander, head);
    const reports = [];
    t.mock.method(console, "log", (line) => reports.push(line));
    const landExitCode = await main(["land"], {
      cwd: cliLander,
      check: () => (git(latePush, "push", "-q", "origin", `${head}:main`), true),
    });
    assert.equal(landExitCode, 1);
    assert.deepEqual(reports, [
      JSON.stringify({
        status: "landed",
        commit: head,
        alreadyOnMain: true,
        releaseConfirmed: false,
      }),
    ]);
    assert.ok(git(origin, "rev-parse", LEASE_REF));

    // Clear the lease directly on the bare remote before exercising the CLI push path.
    git(origin, "update-ref", "-d", LEASE_REF);
    reports.length = 0;

    // When main already holds the commit while fallback release fails, CLI push prints the landed commit and exits 1.
    const pusher = clone("pusher");
    const pushExitCode = await main(["push", head], { cwd: pusher });
    assert.equal(pushExitCode, 1);
    assert.deepEqual(reports, [
      JSON.stringify({ status: "landed", commit: head, releaseConfirmed: false }),
    ]);
    assert.ok(git(origin, "rev-parse", LEASE_REF));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a take whose push fails or times out is the lander's when origin took it, and a failed poll when it did not", () => {
  const { root, origin, git, clone } = setup();
  try {
    const lander = clone("lander");
    const { marker, cuts, uninstall } = loseNextAnswer(lander, origin, git);

    const turn = acquire({ cwd: lander, remote: "origin", maxWaitMs: 0 });
    assert.deepEqual(
      [fs.existsSync(marker), git(origin, "rev-parse", "landing-lease/main")],
      [false, turn],
    );
    assert.equal(cuts().length, 1);
    uninstall();
    // The lease is its wait's by the run id that wait made: another wait that names the same id does not get it.
    const { run_id: runId } = JSON.parse(
      git(origin, "show", "-s", "--format=%B", turn).split("\n")[0],
    );
    assert.equal(tryAcquire({ cwd: lander, remote: origin, runId }), turn);
    assert.throws(
      () => acquire({ cwd: lander, remote: origin, runId, maxWaitMs: 0 }),
      /still holds/,
    );
    // A release tries a passing failure of origin again, and logs one that goes on instead of throwing it.
    git(lander, "config", "remote.origin.pushurl", path.join(root, "missing.git"));
    assert.equal(release({ cwd: lander, remote: "origin", failingMs: 0 }, turn), false);
    assert.equal(git(origin, "rev-parse", "landing-lease/main"), turn);
    let retries = 0;
    assert.equal(
      release(
        {
          cwd: lander,
          remote: "origin",
          awakeClock: () => 0,
          failingMs: FAILING_MS,
          sleep: () => {
            assert.ok(++retries <= 2, "continued retrying after the push URL was restored");
            if (retries === 2) git(lander, "config", "--unset", "remote.origin.pushurl");
          },
        },
        turn,
      ),
      true,
    );
    assert.equal(retries, 2);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");

    const stall = path.join(origin, "stall");
    fs.writeFileSync(stall, "");
    // Git Bash's `$$` is an MSYS id, not the Windows pid `running` probes; /proc/$$/winpid holds that one.
    git(
      lander,
      "config",
      "remote.origin.receivepack",
      'stall() { cat /proc/$$/winpid > "$1/stall.pid" 2>/dev/null || echo $$ > "$1/stall.pid"; cd / && while [ -f "$1/stall" ]; do sleep 0.1; done; exit 1; }; stall',
    );
    try {
      assert.throws(
        () => acquire({ cwd: lander, remote: "origin", maxWaitMs: 0, callMs: 2_000 }),
        /git push failed: did not finish within 2 seconds/,
      );
      // A lease call gives up together with its transport.
      const transport = Number(fs.readFileSync(path.join(origin, "stall.pid"), "utf8"));
      assert.equal(running(transport), false, "transport still runs");
    } finally {
      fs.rmSync(stall);
      git(lander, "config", "--unset", "remote.origin.receivepack");
    }

    git(lander, "config", "remote.origin.pushurl", path.join(root, "missing.git"));
    assert.throws(
      () => acquire({ cwd: lander, remote: "origin", maxWaitMs: 0 }),
      /git push failed/,
    );
    // Either take may have reached origin, so its record stays until a later take finds it past the turn's end.
    const records = path.join(lander, ".git", "landing-turn");
    assert.equal(fs.readdirSync(records).length, 2);
    git(lander, "config", "--unset", "remote.origin.pushurl");
    const later = Date.parse("2100-01-01T00:00:00Z");
    const taken = tryAcquire({ cwd: lander, remote: origin, runId: "later", now: () => later });
    assert.deepEqual(fs.readdirSync(records), [taken]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a take that reached origin but lost its answer is the lander's although another entry is now first", () => {
  const { root, origin, git, clone, entryCommit } = setup();
  try {
    const lander = clone("lander");
    const other = clone("other");
    const { cuts, uninstall } = loseNextAnswer(lander, origin, git, true);
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    const pauses = [
      () => {
        assert.equal(cuts().length, 1);
        uninstall();
        // An entry older than the lander's own joins while the lander cannot tell whether its take applied.
        const sha = entryCommit(other, "other", epoch - 1000);
        git(other, "push", "-q", "origin", `${sha}:${QUEUE_PREFIX}other.1`);
      },
    ];
    let time = 0;
    const turn = acquire({
      cwd: lander,
      remote: "origin",
      clock: () => time,
      awakeClock: () => time,
      now: () => epoch,
      maxWaitMs: 2,
      failingMs: FAILING_MS,
      sleep: () => {
        time += 1;
        const pause = pauses.shift();
        assert.ok(pause, "waited behind its own lease");
        pause();
      },
    });

    assert.equal(git(origin, "rev-parse", LEASE_REF), turn);
    assert.equal(
      git(origin, "for-each-ref", "--format=%(refname)", QUEUE_PREFIX),
      `${QUEUE_PREFIX}other.1`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a take whose answer was lost goes back through the queue when its lease expired before it was confirmed", () => {
  const { root, origin, git, clone, entryCommit } = setup();
  try {
    const lander = clone("lander");
    const other = clone("other");
    const { cuts, uninstall } = loseNextAnswer(lander, origin, git, true);
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    let wall = epoch;
    let time = 0;
    let lost;
    const pauses = [
      () => {
        assert.equal(cuts().length, 1);
        uninstall();
        lost = git(origin, "rev-parse", LEASE_REF);
        // The lease runs out before the lander can tell its take applied, and an older entry joins meanwhile.
        wall = epoch + LEASE_TTL_MS;
        const sha = entryCommit(other, "other", epoch - 1000);
        git(other, "push", "-q", "origin", `${sha}:${QUEUE_PREFIX}other.1`);
        time = 1;
      },
      () => {
        assert.equal(git(origin, "rev-parse", LEASE_REF), lost, "went ahead of the older entry");
        // The older entry stops renewing.
        time = 1 + QUEUE_STALE_MS;
      },
    ];
    const turn = acquire({
      cwd: lander,
      remote: "origin",
      clock: () => time,
      awakeClock: () => time,
      now: () => wall,
      failingMs: FAILING_MS,
      sleep: () => {
        const pause = pauses.shift();
        assert.ok(pause, "waited after the older entry went stale");
        pause();
      },
    });

    assert.equal(pauses.length, 0, "kept the lease that had expired");
    assert.notEqual(turn, lost);
    assert.equal(git(origin, "rev-parse", LEASE_REF), turn);
    const holder = JSON.parse(git(origin, "show", "-s", "--format=%B", turn).split("\n")[0]);
    assert.equal(Date.parse(holder.expires_at), wall + LEASE_TTL_MS);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a take whose lost answer is confirmed only after its lease expired goes back through the queue", () => {
  const { root, origin, git, clone, entryCommit } = setup();
  try {
    const lander = clone("lander");
    const other = clone("other");
    const { marker, cuts, uninstall } = loseNextAnswer(lander, origin, git);
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    const expired = epoch + LEASE_TTL_MS + 1000;
    let time = 0;
    let lost;
    const pauses = [
      () => {
        lost = git(origin, "rev-parse", LEASE_REF);
        // An older entry joins while the lease that take left is expired.
        const sha = entryCommit(other, "other", epoch - 1000);
        git(other, "push", "-q", "origin", `${sha}:${QUEUE_PREFIX}other.1`);
        time = 1;
      },
      () => {
        assert.equal(git(origin, "rev-parse", LEASE_REF), lost, "went ahead of the older entry");
        // The older entry stops renewing.
        time = 1 + QUEUE_STALE_MS;
      },
    ];
    const turn = acquire({
      cwd: lander,
      remote: "origin",
      clock: () => time,
      awakeClock: () => time,
      // The lease runs out between the take and the read that confirms it.
      now: () => (fs.existsSync(marker) ? epoch : expired),
      sleep: () => {
        const pause = pauses.shift();
        assert.ok(pause, "waited after the older entry went stale");
        pause();
      },
    });

    assert.equal(pauses.length, 0, "kept the lease that had expired");
    assert.notEqual(turn, lost);
    assert.equal(git(origin, "rev-parse", LEASE_REF), turn);
    const holder = JSON.parse(git(origin, "show", "-s", "--format=%B", turn).split("\n")[0]);
    assert.equal(Date.parse(holder.expires_at), expired + LEASE_TTL_MS);
    assert.equal(cuts().length, 1);
    uninstall();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
