const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const {
  REMOTE_HOST_ENV,
  STAGING_REF_PREFIX,
  landRemote,
  main,
  testing: { probeRemoteHost, selectRemoteHost },
} = require("./landing-turn.cjs");
const { REMOTE_FALLBACKS } = require("./landing-record.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");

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

    const exitCode = await main(["land", "--remote", "secret-box"], {
      cwd: local,
      probeRetryMs: 0,
      execSsh: sshFailure("zoro@secret-box: Permission denied (publickey).\n"),
      check: () => assert.fail("a refused remote landing must not run the local check"),
    });

    assert.equal(exitCode, 1);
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
  const cases = new Map([
    ["ssh-auth", () => probeFor(sshFailure("git@box: Permission denied (publickey).\n"))],
    ["host-key", () => probeFor(sshFailure("Host key verification failed.\n"))],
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
  ]);
  assert.deepEqual([...cases.keys()].sort(), [...REMOTE_FALLBACKS].sort());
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
