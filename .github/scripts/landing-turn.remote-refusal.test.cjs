const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  REMOTE_HOST_ENV,
  STAGING_REF_PREFIX,
  testing: { probeRemoteHost, selectRemoteHost, sshProgram },
} = require("./landing-turn.cjs");
const { landRemote, main } = require("./landing-turn.api.testkit.cjs");
const { REMOTE_FALLBACKS } = require("./landing-record.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");
const { POSIX_ONLY, WINDOWS_ONLY } = require("./landing-turn.env.testkit.cjs");

const sshFailure =
  (stderr, code = 255) =>
  async () => ({
    code,
    signal: null,
    stopped: false,
    stdout: "",
    stderr,
  });

const probeFor = (execSsh) => probeRemoteHost({ host: "secret-box", remoteDir: "", execSsh });

test("AB#8737: a failed remote probe refuses the landing with one host-free record instead of landing locally", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("refused");
    commit(local, "refused.txt");
    const mainBefore = git(origin, "rev-parse", "main");
    const stderr = [];
    t.mock.method(process.stderr, "write", (chunk) => stderr.push(String(chunk)) > 0);
    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));

    const outcomes = [];
    const exitCode = await main(["land", "--remote", "secret-box"], {
      terminalOutcome: (status) => outcomes.push(status),
      cwd: local,
      probeRetryMs: 0,
      execSsh: sshFailure("zoro@secret-box: Permission denied (publickey).\n"),
      check: () => assert.fail("a refused remote landing must not run the local check"),
    });

    assert.equal(exitCode, 1);
    assert.deepEqual(outcomes, ["remote-refused"]);
    assert.equal(git(origin, "rev-parse", "main"), mainBefore);
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");
    const result = JSON.parse(logs.at(-1));
    assert.deepEqual(result, { status: "remote-refused", remoteFallback: "ssh-auth" });
    const text = stderr.join("");
    assert.match(text, /SSH/);
    assert.match(text, /--local/);
    const records = recordsOf(local);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, "remote-refused");
    assert.equal(records[0].remote, false);
    assert.equal(records[0].remoteFallback, "ssh-auth");
    assert.equal(typeof records[0].phases.remoteProbe, "number");
    assert.equal(JSON.stringify(records[0]).includes("secret-box"), false);
    assert.equal(JSON.stringify(records[0]).includes(root), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#8737: --local overrides a configured remote host and lands here without probing", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("forced-local");
    commit(local, "forced.txt");
    const tip = git(local, "rev-parse", "HEAD");
    t.mock.method(console, "log", () => {});
    let probes = 0;
    const exitCode = await main(["land", "--local"], {
      cwd: local,
      env: { ...process.env, [REMOTE_HOST_ENV]: "secret-box" },
      probeHost: async ({ host }) => ((probes += 1), { host, ok: false, reason: "down" }),
      check: () => true,
    });
    assert.equal(exitCode, 0);
    assert.equal(probes, 0);
    assert.equal(git(origin, "rev-parse", "main"), tip);
    assert.equal("remoteFallback" in recordsOf(local)[0], false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#8737: probe failures are classified into every remoteFallback value", async () => {
  const cases = [
    ["ssh-auth", () => probeFor(sshFailure("git@box: Permission denied (publickey).\n"))],
    ["host-key", () => probeFor(sshFailure("Host key verification failed.\n"))],
    [
      "timeout",
      () => probeFor(sshFailure("ssh: connect to host box port 22: Connection timed out\n")),
    ],
    // A remote shell's own "Permission denied" is not a refused SSH login.
    ["node-missing", () => probeFor(sshFailure("sh: 1: exec: node: Permission denied\n", 126))],
    ["unreachable", () => probeFor(sshFailure("EACCES: permission denied, open '/x'\n", 1))],
    ["invalid-output", () => probeFor(async () => ({ code: 0, stdout: '{"ok":true}\n' }))],
    [
      "unreachable",
      () => probeFor(sshFailure("ssh: connect to host box port 22: Connection refused\n")),
    ],
    [
      "timeout",
      () => probeFor(async () => ({ code: null, signal: "SIGTERM", stopped: true, stdout: "" })),
    ],
    [
      "ssh-missing",
      () =>
        probeFor(async () => {
          throw Object.assign(new Error("spawn ssh ENOENT"), { code: "ENOENT" });
        }),
    ],
    ["node-missing", () => probeFor(sshFailure("sh: 1: exec: node: not found\n", 127))],
    [
      "checkout-missing",
      () =>
        probeFor(async () => ({
          code: 0,
          stdout: '{"ok":false,"reason":"remote checkout not found"}\n',
        })),
    ],
    [
      "origin-mismatch",
      () =>
        probeFor(async () => ({
          code: 0,
          stdout: '{"ok":false,"reason":"origin remote mismatch"}\n',
        })),
    ],
    ["invalid-output", () => probeFor(async () => ({ code: 0, stdout: "motd banner\n" }))],
  ];
  assert.deepEqual([...new Set(cases.map(([kind]) => kind))].sort(), [...REMOTE_FALLBACKS].sort());
  for (const [expected, probe] of cases) {
    const result = await probe();
    assert.equal(result.ok, false, expected);
    assert.equal(result.fallback, expected, `${expected}: ${result.reason}`);
  }

  // Several hosts down: the first host's reason is the one recorded.
  const selection = await selectRemoteHost({
    hosts: ["a", "b"],
    probeHost: async ({ host }) =>
      host === "a"
        ? { host, ok: false, reason: "denied", fallback: "ssh-auth" }
        : { host, ok: false, reason: "refused", fallback: "unreachable" },
  });
  assert.equal(selection.selected, null);
  assert.equal(selection.fallback, "ssh-auth");
});

test("AB#8737: only a transient probe failure is probed again before the landing is refused", async () => {
  const { root, clone, commit } = setup();
  try {
    const local = clone("retry");
    commit(local, "retry.txt");
    for (const [fallback, expectedProbes] of [
      ["unreachable", 2],
      ["timeout", 2],
      ["ssh-auth", 1],
      ["checkout-missing", 1],
    ]) {
      let probes = 0;
      const result = await landRemote({
        cwd: local,
        hosts: "box",
        probeRetryMs: 0,
        probeHost: async ({ host }) => ((probes += 1), { host, ok: false, reason: "x", fallback }),
      });
      assert.deepEqual(result, { status: "remote-refused", remoteFallback: fallback });
      assert.equal(probes, expectedProbes, fallback);
    }

    // One host refused for good and another down for a moment: the down one still gets its second probe.
    const seen = [];
    await landRemote({
      cwd: local,
      hosts: "box-a,box-b",
      probeRetryMs: 0,
      probeHost: async ({ host }) => (
        seen.push(host),
        host === "box-a"
          ? { host, ok: false, reason: "x", fallback: "ssh-auth" }
          : { host, ok: false, reason: "x", fallback: "unreachable" }
      ),
    });
    assert.deepEqual(seen.sort(), ["box-a", "box-a", "box-b", "box-b"]);

    // By default the second probe waits PROBE_RETRY_MS on the injected timer, not a real sleep. The read of main
    // before the probes arms its fetch's time limit on that timer too: those are limits, not waits.
    const delays = [];
    const mainCallMs = 5000;
    await landRemote({
      cwd: local,
      hosts: "box",
      mainCallMs,
      after: (ms, run) => {
        delays.push(ms);
        if (ms !== mainCallMs) setImmediate(run);
        return () => {};
      },
      probeHost: async ({ host }) => ({ host, ok: false, reason: "x", fallback: "timeout" }),
    });
    assert.deepEqual(
      delays.filter((ms) => ms !== mainCallMs),
      [2000],
    );

    // A blip that clears on the second probe goes on to the remote landing.
    let probes = 0;
    const recovered = await landRemote({
      cwd: local,
      hosts: "box",
      probeRetryMs: 0,
      probeHost: async ({ host }) =>
        (probes += 1) === 1
          ? { host, ok: false, reason: "x", fallback: "unreachable" }
          : { host, ok: true, dir: "/srv/CodeShip" },
      runRemote: async () => ({ code: 1, result: { status: "check-failed" } }),
    });
    assert.equal(recovered.status, "check-failed");
    assert.equal(probes, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "AB#8737: a missing ssh client is reported as ssh-missing through the real spawn path",
  POSIX_ONLY,
  async () => {
    // Every tool the spawn path needs but ssh: ending the process tree still runs ps.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "no-ssh-"));
    const savedPath = process.env.PATH;
    for (const tool of ["ps", "sh"]) {
      const found = savedPath
        .split(path.delimiter)
        .map((dir) => path.join(dir, tool))
        .find((file) => fs.existsSync(file));
      if (found) fs.symlinkSync(found, path.join(empty, tool));
    }
    process.env.PATH = empty;
    try {
      const result = await probeRemoteHost({ host: "box", remoteDir: "" });
      assert.equal(result.ok, false);
      assert.equal(result.fallback, "ssh-missing", result.reason);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(empty, { recursive: true, force: true });
    }
  },
);

test(
  "on Windows the real spawn path starts Windows' own ssh, whatever PATH holds",
  { skip: WINDOWS_ONLY.skip || sshProgram() === "ssh" },
  async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "no-ssh-"));
    const savedPath = process.env.PATH;
    process.env.PATH = empty;
    try {
      const result = await probeRemoteHost({ host: "box.invalid", remoteDir: "" });
      assert.equal(result.ok, false);
      assert.notEqual(result.fallback, "ssh-missing", result.reason);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(empty, { recursive: true, force: true });
    }
  },
);
