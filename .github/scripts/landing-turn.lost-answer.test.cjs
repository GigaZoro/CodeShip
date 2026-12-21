const assert = require("node:assert/strict");
const { execFile, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { GIT_CALL_LIMITS, GIT_CALL_TIMEOUT_MS, GIT_OUTPUT_MAX_BYTES } = require("./git-history.cjs");
const { CANDIDATE_REF, LEASE_REF } = require("./landing-turn.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const {
  logTransactions,
  loseNextAnswer,
  originHooks,
} = require("./landing-turn.records.testkit.cjs");
const { signalServer } = require("./landing-turn.signals.testkit.cjs");

function fixture(t) {
  const { root, origin, git, clone, commit } = setup();
  let installed;
  t.after(() => {
    installed?.uninstall();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const blob = execFileSync("git", ["-C", origin, "hash-object", "-w", "--stdin"], {
    ...GIT_CALL_LIMITS,
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    input: "fixture 13\n",
    encoding: "utf8",
  }).trim();
  assert.match(blob, /0000/);
  git(origin, "update-ref", "refs/tags/zero", blob);
  const holder = git(origin, "rev-parse", "main");
  git(origin, "update-ref", LEASE_REF, holder);
  const lander = clone("one lander");
  commit(lander, "next");
  const head = git(lander, "rev-parse", "HEAD");
  const arm = (disconnect) => {
    installed = loseNextAnswer(lander, origin, git, disconnect);
    return installed;
  };
  const push = (...args) => run(lander, "push", "origin", ...args);
  return { root, git, origin, clone, lander, commit, holder, head, arm, push };
}

function run(dir, ...args) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [require.resolve("./bounded-git.cjs"), String(GIT_CALL_TIMEOUT_MS), "-C", dir, ...args],
      { maxBuffer: GIT_OUTPUT_MAX_BYTES },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") return reject(error);
        resolve({ status: error?.code ?? 0, stdout, stderr });
      },
    );
  });
}

test("a push to main-extra keeps its answer while another holder has the lease", async (t) => {
  const { arm, push, git, origin, head } = fixture(t);
  const { marker } = arm();
  const result = await push(`HEAD:${LEASE_REF}-extra`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(origin, "rev-parse", `${LEASE_REF}-extra`), head);
  assert.ok(fs.existsSync(marker));
});

test("a locked lease keeps its remote rejection and is absent from the transaction log", async (t) => {
  const { arm, push, git, origin, holder } = fixture(t);
  const transactions = logTransactions(origin);
  const { marker } = arm();
  fs.writeFileSync(path.join(origin, `${LEASE_REF}.lock`), "");
  const result = await push(`HEAD:${LEASE_REF}`);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[remote rejected\]/);
  assert.equal(git(origin, "rev-parse", LEASE_REF), holder);
  assert.deepEqual(transactions(), []);
  assert.ok(fs.existsSync(marker));
});

test("an atomic lease and candidate push loses its answer after both refs move", async (t) => {
  const { arm, push, git, origin, head } = fixture(t);
  const { marker, cuts } = arm();
  const transactions = logTransactions(origin);
  const result = await push("--atomic", `HEAD:${LEASE_REF}`, `HEAD:${CANDIDATE_REF}`);
  assert.equal(result.status, 128, result.stderr);
  assert.ok(!fs.existsSync(marker));
  assert.equal(cuts().length, 1);
  for (const ref of [LEASE_REF, CANDIDATE_REF]) assert.equal(git(origin, "rev-parse", ref), head);
  assert.deepEqual(
    transactions().map((updates) => updates.map(({ ref }) => ref).sort()),
    [[CANDIDATE_REF, LEASE_REF]],
  );
});

test("a lease deletion is logged and leaves the arm pending", async (t) => {
  const { arm, push, git, origin } = fixture(t);
  const transactions = logTransactions(origin);
  const { marker } = arm();
  const result = await push(`:${LEASE_REF}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(origin, "for-each-ref", LEASE_REF), "");
  assert.equal(transactions()[0][0].ref, LEASE_REF);
  assert.ok(fs.existsSync(marker));
});

test("another writer can move the lease without consuming the lander's arm", async (t) => {
  const { arm, clone, commit, git, origin } = fixture(t);
  const { marker } = arm();
  const other = clone("other");
  commit(other, "other");
  const result = await run(other, "push", "origin", `HEAD:${LEASE_REF}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(origin, "rev-parse", LEASE_REF), git(other, "rev-parse", "HEAD"));
  assert.ok(fs.existsSync(marker));
});

test("of two concurrent wrapped pushes only the lease update loses its answer", async (t) => {
  const { root, origin, arm, push, git, head } = fixture(t);
  const { marker, cuts } = arm();
  const waiting = [];
  const signals = await signalServer(root, (_, answer) => {
    waiting.push(answer);
    if (waiting.length === 2) for (const resume of waiting) resume();
  });
  try {
    originHooks(origin).preReceive(signals.command("ready"));
    const [lease, sibling] = await Promise.all([
      push(`HEAD:${LEASE_REF}`),
      push(`HEAD:${LEASE_REF}-extra`),
    ]);
    assert.equal(waiting.length, 2);
    assert.equal(lease.status, 128, lease.stderr);
    assert.equal(sibling.status, 0, sibling.stderr);
    assert.equal(git(origin, "rev-parse", LEASE_REF), head);
    assert.equal(git(origin, "rev-parse", `${LEASE_REF}-extra`), head);
    assert.ok(!fs.existsSync(marker));
    assert.equal(cuts().length, 1);
  } finally {
    await signals.close();
  }
});

test("removing the marker disarms the wrapper and the same clone can be armed again", async (t) => {
  const { arm, push, commit, lander } = fixture(t);
  const first = arm();
  fs.rmSync(first.marker);
  const answered = await push(`HEAD:${LEASE_REF}`);
  assert.equal(answered.status, 0, answered.stderr);
  for (const file of ["second", "third"]) {
    commit(lander, file);
    const { marker, cuts } = arm();
    const result = await push(`HEAD:${LEASE_REF}`);
    assert.equal(result.status, 128, result.stderr);
    assert.ok(!fs.existsSync(marker));
    assert.equal(cuts().length, 1);
  }
});

test("an uncut reply over 64 KiB arrives whole", async (t) => {
  const { origin, arm, push } = fixture(t);
  const { marker } = arm();
  const line = "x".repeat(80);
  const count = 1200;
  fs.writeFileSync(path.join(origin, "progress"), (line + "\n").repeat(count));
  originHooks(origin).preReceive("cat progress >&2");
  const result = await push("HEAD:refs/heads/large");
  assert.equal(result.status, 0, result.stderr.slice(-500));
  assert.equal(result.stderr.split(line).length - 1, count);
  assert.ok(fs.existsSync(marker));
});

test("only the lander loses readback and uninstall restores its previous transport", async (t) => {
  const { origin, git, clone, lander, arm, push, commit } = fixture(t);
  const other = clone("reader");
  git(lander, "config", "remote.origin.receivepack", "git receive-pack");
  const { cuts, reconnect, uninstall } = arm(true);
  reconnect();
  const result = await push(`HEAD:${LEASE_REF}`);
  assert.equal(result.status, 128, result.stderr);
  assert.equal(cuts().length, 1);
  assert.notEqual((await run(lander, "ls-remote", "origin")).status, 0);
  assert.equal(git(other, "ls-remote", "origin"), git(other, "ls-remote", origin));
  reconnect();
  reconnect();
  assert.equal(git(lander, "ls-remote", "origin"), git(other, "ls-remote", "origin"));
  uninstall();
  assert.equal(git(lander, "config", "--get-all", "remote.origin.receivepack"), "git receive-pack");
  commit(lander, "again");
  const later = await push(`HEAD:${LEASE_REF}`);
  assert.equal(later.status, 0, later.stderr);
});

test("a failed receive-pack leaves the arm pending", async (t) => {
  const { root, lander, git, arm, push } = fixture(t);
  const { marker } = arm();
  git(lander, "config", "remote.origin.pushurl", path.join(root, "missing.git"));
  const result = await push(`HEAD:${LEASE_REF}`);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not appear to be a git repository/);
  assert.ok(fs.existsSync(marker));
});

test("a missing transaction hook fails loudly before receive-pack can move a ref", async (t) => {
  const { arm, origin, push, git, holder } = fixture(t);
  const { marker } = arm();
  fs.rmSync(originHooks(origin).transactions());
  const result = await push(`HEAD:${LEASE_REF}`);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing or non-executable reference-transaction hook/);
  assert.equal(git(origin, "rev-parse", LEASE_REF), holder);
  assert.ok(fs.existsSync(marker));
});

test("the transport passes opaque bytes", () => {
  const wrapper = fs.readFileSync(
    require.resolve("./landing-turn.receive-pack.testkit.cjs"),
    "utf8",
  );
  const records = fs.readFileSync(require.resolve("./landing-turn.records.testkit.cjs"), "utf8");
  assert.doesNotMatch(
    wrapper + records,
    /\bstdin\b|pkt-line|packetLeft|parseInt\(|0000|process\.exit\(/,
  );
  assert.doesNotMatch(wrapper, /chunk\s*[.[]|\bBuffer\b|refs\/heads\//);
  assert.match(wrapper, /stdio: \["inherit", "pipe", "inherit"\]/);
});

test("only originHooks installs the origin transaction hook", () => {
  const records = fs.readFileSync(require.resolve("./landing-turn.records.testkit.cjs"), "utf8");
  const owner = originHooks.toString();
  assert.match(owner, /"reference-transaction"/);
  assert.doesNotMatch(records.replace(owner, ""), /reference-transaction/);
  for (const file of fs.readdirSync(__dirname).filter((name) => name.endsWith(".cjs"))) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8").replace(owner, "");
    // A local clone's .git/hooks probe is separate from the bare origin.
    for (const [call] of source.matchAll(
      /path\.(?:join|resolve)\([^()]*["']reference-transaction["']\s*,?\s*\)/g,
    )) {
      assert.match(call, /["']\.git["']/, file);
    }
    assert.doesNotMatch(source, /["']hooks\/reference-transaction["']/, file);
  }
});
