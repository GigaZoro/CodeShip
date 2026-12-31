const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  REMOTE_DIR_ENV,
  REMOTE_HOST_ENV,
  STAGING_REF_PREFIX,
  testing: {
    buildRemoteProbeCommand,
    normalizedLoad,
    remoteAttemptFile,
    selectRemoteHost,
    shellQuote,
  },
} = require("./landing-turn.cjs");
const { land, landRemote, main } = require("./landing-turn.api.testkit.cjs");
const {
  copyLanderScripts,
  setup,
  simulatedRemoteHost,
  setupReviewedStack,
} = require("./landing-turn.repo.testkit.cjs");
const { runShell } = require("./landing-turn.signals.testkit.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");

// Like runShell, but streams through the callbacks a real SSH session gets. `dropOnOutput` ends the session the way
// a dropped connection does: after the first chunk of output the remote side is killed and SSH reports exit 255.
function runShellStreaming(command, env, { onStdout, dropOnOutput = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const stdout = [];
    const stderr = [];
    let dropped = false;
    const receive = (chunks, deliver) => (chunk) => {
      if (dropped) return;
      if (deliver) deliver(chunk);
      else chunks.push(chunk);
      if (dropOnOutput) {
        dropped = true;
        // oxlint-disable-next-line t3code/no-raw-process-group-signal -- standalone CommonJS test: the detached leader is still running
        process.kill(-child.pid, "SIGKILL");
      }
    };
    child.stdout.on("data", receive(stdout, onStdout));
    child.stderr.on("data", receive(stderr));
    child.on("error", reject);
    child.on("close", (code, signal) =>
      resolve({
        code: dropped ? 255 : code,
        signal: dropped ? null : signal,
        stopped: false,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
  });
}

test("AB#7668: reachable remote host lands rebased commit, cleans staging ref, leaves remote main checkout untouched, syncs clean local branch, and logs privacy-safe record", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("local");
    const remoteHost = clone("remote-host");
    const mover = clone("mover");

    git(local, "switch", "-q", "-c", "cs/remote-feature");
    commit(local, "feature.txt");
    const localTip = git(local, "rev-parse", "HEAD");

    // Advance origin/main so remote landing must rebase.
    commit(mover, "moved-main.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const movedMain = git(origin, "rev-parse", "main");

    // Put dirty uncommitted edits in remoteHost's main checkout to prove remote landing never touches it.
    const dirtyFile = path.join(remoteHost, "remote-wip.txt");
    fs.writeFileSync(dirtyFile, "untouched dirty work\n");
    const remoteHeadBefore = git(remoteHost, "rev-parse", "HEAD");

    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));

    let observedStagingRef = null;
    let stagingExistedDuringRun = false;
    let forwardedFinalize = null;

    const exitCode = await main(
      ["land", "--remote", "linux-box", "--remote-dir", remoteHost, "--finalize", "echo ok"],
      {
        cwd: local,
        check: () => assert.fail("local check must not run when remote host succeeds"),
        probeHost: async ({ host, remoteDir }) => ({
          host,
          ok: true,
          dir: remoteDir,
          load1: 0.4,
          cpus: 8,
        }),
        runRemote: async ({ dir, stagingRef, tip, runId, finalizeCommand }) => {
          observedStagingRef = stagingRef;
          forwardedFinalize = finalizeCommand;
          assert.equal(tip, localTip);
          assert.ok(stagingRef.startsWith(STAGING_REF_PREFIX));
          assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
          stagingExistedDuringRun = git(origin, "rev-parse", stagingRef) === localTip;

          // Simulate the remote temp worktree executing real land() against bare origin.
          const tmpRef = `refs/tmp/remote-land-${runId}`;
          const tmpBranch = `remote-land-${runId}`;
          const tmpWt = path.join(root, `remote-wt-${runId}`);
          try {
            git(
              dir,
              "fetch",
              "-q",
              "--no-tags",
              "--no-write-fetch-head",
              "origin",
              `+${stagingRef}:${tmpRef}`,
            );
            assert.equal(git(dir, "rev-parse", tmpRef), tip);
            git(dir, "worktree", "add", "-q", "-B", tmpBranch, tmpWt, tip);

            let res = await land({ cwd: tmpWt, remote: "origin", check: () => true });
            if (res.status === "rebased") {
              res = await land({
                cwd: tmpWt,
                remote: "origin",
                rebased: { base: res.base, head: res.head },
                check: () => true,
              });
            }
            return { code: res.status === "landed" ? 0 : 1, result: res };
          } finally {
            git(dir, "worktree", "remove", "--force", tmpWt);
            git(dir, "branch", "-D", tmpBranch);
            git(dir, "update-ref", "-d", tmpRef);
          }
        },
      },
    );

    assert.equal(exitCode, 0);
    assert.equal(stagingExistedDuringRun, true);
    assert.equal(forwardedFinalize, "echo ok");

    const output = JSON.parse(logs.at(-1));
    assert.equal(output.status, "landed");
    assert.equal(output.remote, "linux-box");
    assert.notEqual(output.commit, localTip);
    assert.equal(git(origin, "rev-parse", "main"), output.commit);
    assert.equal(git(origin, "rev-parse", `${output.commit}^`), movedMain);

    // Staging ref and lease ref are both cleaned up on origin.
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    assert.ok(observedStagingRef);

    // Remote host's main checkout and dirty file were never touched.
    assert.equal(git(remoteHost, "rev-parse", "HEAD"), remoteHeadBefore);
    assert.equal(fs.readFileSync(dirtyFile, "utf8"), "untouched dirty work\n");

    // Clean local branch was synced to the remotely landed commit.
    assert.equal(git(local, "branch", "--show-current"), "cs/remote-feature");
    assert.equal(git(local, "rev-parse", "HEAD"), output.commit);
    assert.equal(git(local, "status", "--porcelain"), "");

    // Local landings.jsonl records remote: true with no host name or path.
    const records = recordsOf(local);
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record.status, "landed");
    assert.equal(record.stage, "remote");
    assert.equal(record.remote, true);
    assert.equal(record.branch, "cs/remote-feature");
    assert.equal(record.head, output.commit);
    assert.equal(record.releaseConfirmed, true);
    assert.deepEqual(Object.keys(record.phases), ["remoteProbe", "stagingPush", "remoteLand"]);
    const rawLine = JSON.stringify(record);
    assert.equal(rawLine.includes("linux-box"), false);
    assert.equal(rawLine.includes(remoteHost), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#7668: post-land local sync leaves local worktree untouched if edited while remote landing ran", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("local-edited");
    const remoteHost = clone("remote-host");
    const mover = clone("mover");

    commit(local, "mine.txt");
    const originalTip = git(local, "rev-parse", "HEAD");
    commit(mover, "other.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");

    const stderrLines = [];
    t.mock.method(process.stderr, "write", (chunk) => stderrLines.push(String(chunk)) > 0);
    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));

    const exitCode = await main(["land", "--remote", "linux-box"], {
      cwd: local,
      probeHost: async ({ host }) => ({ host, ok: true, dir: remoteHost, load1: 0.1, cpus: 4 }),
      runRemote: async ({ dir, stagingRef, tip, runId }) => {
        // Edit local worktree while remote landing is in flight.
        fs.writeFileSync(path.join(local, "in-flight-edit.txt"), "keep me\n");

        const tmpRef = `refs/tmp/remote-land-${runId}`;
        const tmpBranch = `remote-land-${runId}`;
        const tmpWt = path.join(root, `remote-wt-${runId}`);
        try {
          git(dir, "fetch", "-q", "--no-tags", "origin", `+${stagingRef}:${tmpRef}`);
          git(dir, "worktree", "add", "-q", "-B", tmpBranch, tmpWt, tip);
          let res = await land({ cwd: tmpWt, remote: "origin", check: () => true });
          if (res.status === "rebased") {
            res = await land({
              cwd: tmpWt,
              remote: "origin",
              rebased: { base: res.base, head: res.head },
              check: () => true,
            });
          }
          return { code: 0, result: res };
        } finally {
          git(dir, "worktree", "remove", "--force", tmpWt);
          git(dir, "branch", "-D", tmpBranch);
          git(dir, "update-ref", "-d", tmpRef);
        }
      },
    });

    assert.equal(exitCode, 0);
    const output = JSON.parse(logs.at(-1));
    assert.equal(output.status, "landed");
    assert.equal(git(origin, "rev-parse", "main"), output.commit);
    // Local HEAD and local edit were NOT touched.
    assert.equal(git(local, "rev-parse", "HEAD"), originalTip);
    assert.equal(fs.readFileSync(path.join(local, "in-flight-edit.txt"), "utf8"), "keep me\n");
    assert.ok(stderrLines.join("").includes("left local worktree untouched"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#7668: multi-host load-aware selection skips unreachable hosts, prefers lower load1/cpus, and preserves order on ties", async () => {
  assert.equal(normalizedLoad({ load1: 2, cpus: 8 }), 0.25);
  assert.equal(normalizedLoad({ load1: null, cpus: 8 }), Number.POSITIVE_INFINITY);
  assert.equal(normalizedLoad({ load1: 1, cpus: null }), Number.POSITIVE_INFINITY);

  // Busy, idle, down -> picks idle.
  const probed = [];
  const selection = await selectRemoteHost({
    hosts: ["host-busy", "host-idle", "host-down"],
    remoteDir: undefined,
    expectedOriginUrl: "",
    probeHost: async ({ host }) => {
      probed.push(host);
      if (host === "host-busy") return { host, ok: true, dir: "/srv/busy", load1: 6.0, cpus: 4 };
      if (host === "host-idle") return { host, ok: true, dir: "/srv/idle", load1: 0.5, cpus: 4 };
      return { host, ok: false, reason: "Connection refused" };
    },
  });
  assert.deepEqual(probed, ["host-busy", "host-idle", "host-down"]);
  assert.equal(selection.selected.host, "host-idle");
  assert.equal(selection.selected.dir, "/srv/idle");

  // Unknown load loses to known load; ties preserve original list order.
  const unknownVsKnown = await selectRemoteHost({
    hosts: ["host-unknown", "host-known"],
    remoteDir: undefined,
    expectedOriginUrl: "",
    probeHost: async ({ host }) =>
      host === "host-unknown"
        ? { host, ok: true, dir: "/a", load1: null, cpus: 4 }
        : { host, ok: true, dir: "/b", load1: 8.0, cpus: 4 },
  });
  assert.equal(unknownVsKnown.selected.host, "host-known");

  const tie = await selectRemoteHost({
    hosts: ["host-first", "host-second"],
    remoteDir: undefined,
    expectedOriginUrl: "",
    probeHost: async ({ host }) =>
      host === "host-first"
        ? { host, ok: true, dir: "/a", load1: 1.0, cpus: 4 }
        : { host, ok: true, dir: "/b", load1: 2.0, cpus: 8 },
  });
  assert.equal(tie.selected.host, "host-first");

  // A rejecting host probe does not fail the whole batch; healthy hosts are still chosen.
  const withRejection = await selectRemoteHost({
    hosts: ["host-throws", "host-ok"],
    remoteDir: undefined,
    expectedOriginUrl: "",
    probeHost: async ({ host }) => {
      if (host === "host-throws") throw new Error("unexpected probe error");
      return { host, ok: true, dir: "/srv/ok", load1: 0.2, cpus: 4 };
    },
  });
  assert.equal(withRejection.selected.host, "host-ok");
  assert.equal(withRejection.probes[0].ok, false);
  assert.ok(withRejection.probes[0].reason.includes("unexpected probe error"));

  // All unreachable -> returns null with combined reason.
  const allDown = await selectRemoteHost({
    hosts: ["down-a", "down-b"],
    remoteDir: undefined,
    expectedOriginUrl: "",
    probeHost: async ({ host }) => ({ host, ok: false, reason: `${host} timed out` }),
  });
  assert.equal(allDown.selected, null);
  assert.ok(allDown.reason.includes("down-a"));
  assert.ok(allDown.reason.includes("down-b"));
});

test("AB#7668: remote check-failed, conflict, remote error, and mid-run SSH disconnect never fall back to local landing and always clean up staging ref", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("no-fallback");
    commit(local, "work.txt");
    const mainBefore = git(origin, "rev-parse", "main");

    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));
    const stderrLines = [];
    t.mock.method(process.stderr, "write", (chunk) => stderrLines.push(String(chunk)) > 0);

    let localChecks = 0;
    const baseOpts = {
      cwd: local,
      check: () => ((localChecks += 1), true),
      probeHost: async ({ host }) => ({
        host,
        ok: true,
        dir: "/srv/CodeShip",
        load1: 0.2,
        cpus: 8,
      }),
    };

    // 1. Remote check-failed.
    const checkFailedCode = await main(["land", "--remote", "linux-box"], {
      ...baseOpts,
      runRemote: async () => ({
        code: 1,
        stdout: `${JSON.stringify({ status: "check-failed" })}\n`,
      }),
    });
    assert.equal(checkFailedCode, 1);
    assert.deepEqual(JSON.parse(logs.at(-1)), { status: "check-failed", remote: "linux-box" });
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");

    // 2. Remote conflict.
    const conflictCode = await main(["land", "--remote", "linux-box"], {
      ...baseOpts,
      runRemote: async () => ({ code: 1, stdout: `${JSON.stringify({ status: "conflict" })}\n` }),
    });
    assert.equal(conflictCode, 1);
    assert.deepEqual(JSON.parse(logs.at(-1)), { status: "conflict", remote: "linux-box" });
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");

    // 3. Mid-run SSH disconnect (exit 255, no JSON result line).
    const disconnectCode = await main(["land", "--remote", "linux-box"], {
      ...baseOpts,
      runRemote: async () => ({ code: 255, stdout: "Checking packages...\n" }),
    });
    assert.equal(disconnectCode, 1);
    const { run, ...disconnected } = JSON.parse(logs.at(-1));
    assert.deepEqual(disconnected, {
      status: "remote-disconnected",
      remote: "linux-box",
      exitCode: 255,
    });
    assert.match(run, /^t3-remote-land-/);
    assert.ok(stderrLines.join("").includes("disconnected after remote landing started"));
    assert.match(stderrLines.join(""), /Land again: it follows t3-remote-land-/);
    assert.match(stderrLines.join(""), /git cherry origin\/main HEAD/);
    assert.match(stderrLines.join(""), /land --local/);
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");

    // 4. Remote exit 1 without JSON (e.g. uncaught rebase error on remote).
    stderrLines.length = 0;
    const remoteErrCode = await main(["land", "--remote", "linux-box"], {
      ...baseOpts,
      runRemote: async () => ({ code: 1, stdout: "" }),
    });
    assert.equal(remoteErrCode, 1);
    assert.deepEqual(JSON.parse(logs.at(-1)), {
      status: "remote-failed",
      remote: "linux-box",
      exitCode: 1,
    });
    assert.match(stderrLines.join(""), /without a landing result/);
    assert.match(stderrLines.join(""), /git cherry origin\/main HEAD/);
    assert.match(stderrLines.join(""), /land --local/);
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");

    // Local landing was NEVER invoked in any of the 4 cases, and main never moved.
    assert.equal(localChecks, 0);
    assert.equal(git(origin, "rev-parse", "main"), mainBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#7668: dirty local worktree and marked files fail immediately before SSH probe or staging push", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("dirty-local");
    commit(local, "clean.txt");

    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));

    let probes = 0;
    let remoteRuns = 0;
    const opts = {
      cwd: local,
      probeHost: async ({ host }) => ((probes += 1), { host, ok: true, dir: "/srv/CodeShip" }),
      runRemote: async () => ((remoteRuns += 1), { code: 0, result: { status: "landed" } }),
    };

    // Uncommitted file.
    fs.writeFileSync(path.join(local, "dirty.txt"), "uncommitted\n");
    assert.equal(await main(["land", "--remote", "linux-box"], opts), 1);
    assert.equal(JSON.parse(logs.at(-1)).status, "uncommitted");
    assert.equal(probes, 0);
    assert.equal(remoteRuns, 0);
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");
    fs.rmSync(path.join(local, "dirty.txt"));

    // Marked file (--assume-unchanged).
    git(local, "update-index", "--assume-unchanged", "base.txt");
    const markedResult = await landRemote({
      cwd: local,
      remote: "origin",
      hosts: "linux-box",
      probeHost: opts.probeHost,
      runRemote: opts.runRemote,
    });
    assert.equal(markedResult.status, "marked-files");
    assert.equal(probes, 0);
    assert.equal(remoteRuns, 0);
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function simulateReviewLink({ root, cwd, host, source, scenario }) {
  // Only the link is simulated. The source runs the server's decision in its own home.
  const { LANDING_REVIEW_PROGRAM } = require("../../apps/server/src/peer/landingReviewProgram.ts");
  const bin = path.join(host.env.HOME, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const requests = path.join(root, "requests");
  fs.writeFileSync(requests, "");
  const reads = () =>
    fs
      .readFileSync(requests, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  fs.writeFileSync(
    path.join(bin, "t3"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { execFileSync } = require("node:child_process");
const [command, operation, input] = process.argv.slice(2);
const request = JSON.parse(input);
const scenario = ${JSON.stringify(scenario)};
const source = ${JSON.stringify(source)};
const requests = ${JSON.stringify(requests)};
const previous = fs.readFileSync(requests, "utf8").split("\\n").filter(Boolean);
fs.appendFileSync(requests, input + "\\n");
if (scenario === "unsupported") {
  console.error("landing-review: review origin needs an update");
  process.exit(1);
}
if (command !== "environment" || operation !== "landing-review" || request.origin !== "workstation" ||
    request.host !== "publisher" || scenario === "unreachable") process.exit(1);
const verdict = execFileSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(LANDING_REVIEW_PROGRAM)}], {
  env: { ...process.env, ...source.env }, encoding: "utf8", timeout: 15000,
  input: JSON.stringify({ request, worktree: ${JSON.stringify(cwd)}, dbPath: source.database }),
});
if ((scenario === "late veto" && previous.length === 0) || (scenario === "hook veto" && previous.length === 1)) {
  const db = new DatabaseSync(source.database);
  db.prepare("INSERT INTO orchestration_v2_projection_subagents SELECT 'task:veto', thread_id, 'other', status, 'other', 'other', completed_at, json_set(payload_json, '$.review.outcome.verdict', ?, '$.review.outcome.reviewer.providerInstanceId', 'other') FROM orchestration_v2_projection_subagents WHERE subagent_id='task:whole'")
    .run(scenario === "late veto" ? "changes_required" : "blocked");
  db.close();
}
const answer = scenario === "replay" && previous.length ? JSON.parse(previous[0]) : request;
process.stdout.write(JSON.stringify({ verdict, request: answer }));
`,
    { mode: 0o755 },
  );

  if (scenario === "missing cli") fs.unlinkSync(path.join(bin, "t3"));

  return reads;
}

async function workstationReview(t, scenario = "") {
  const repo = await setupReviewedStack(t, scenario);
  const { root, remote, cwd, host, source } = repo;
  const reads = simulateReviewLink({ root, cwd, host, source, scenario });

  // The simulated check must issue the real tree/base receipt that the hook consumes.
  fs.writeFileSync(
    path.join(root, "remote-bin", "vp"),
    `#!/bin/sh
if [ "$1 $2" = "run check:changed" ]; then
  exec node -e 'require("./.github/scripts/check-changed-receipt.cjs").recordPass(process.cwd(), ...process.argv.slice(1), { epoch: null })' "$(git rev-parse HEAD^{tree})" "$3"
fi
`,
  );
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(String(line)));
  const submit = async () => {
    const finalize = scenario === "reattach" ? ["--finalize", "true"] : [];
    let attempt;
    let dropped = false;
    const code = await main(["land", "--remote", "sim-linux", ...finalize], {
      cwd,
      execSsh: async ({ remoteCommand, onStdout }) => {
        if (remoteCommand.includes("t3-remote-land-launch"))
          attempt = fs.readFileSync(remoteAttemptFile(cwd));
        const dropOnOutput =
          scenario === "reattach" && !dropped && remoteCommand.includes("t3-remote-land-attach");
        const result = await runShellStreaming(remoteCommand, remote.env, {
          onStdout,
          dropOnOutput,
        });
        if (dropOnOutput && result.code === 255) dropped = true;
        return result;
      },
    });
    if (scenario === "reattach") assert.ok(dropped);
    return { code, attempt, ...JSON.parse(logs.at(-1)) };
  };
  return { ...repo, submit, reads };
}

test(
  "AB#23400: the server lands a stack approved only on the workstation",
  POSIX_ONLY,
  async (t) => {
    const { cwd, base, head, host, submit, git, origin, readMainPushes, reads } =
      await workstationReview(t);
    const before = fs.readFileSync(host.database);
    const result = await submit();
    assert.equal(result.status, "landed");
    assert.equal(result.code, 0);
    assert.equal(result.remote, "sim-linux");
    assert.equal(result.commit, head);
    assert.equal(result.reviewedCommit, head);
    assert.equal(new Set(reads().map((row) => row.challenge)).size, 3);
    assert.equal(new Set(reads().map((row) => row.run)).size, 1);
    assert.ok(reads().every((row) => row.oldMain === base && row.newMain === head));
    assert.equal(recordsOf(cwd).at(-1).reviewedCommit, head);
    assert.deepEqual(readMainPushes(), [{ oldSha: base, newSha: head }]);
    assert.equal(git(origin, "rev-parse", "main"), head);
    assert.ok(fs.readFileSync(host.database).equals(before));
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX, "refs/heads/landing-lease"), "");
  },
);

test("AB#23400: an untagged stack carries a commit-scoped review", POSIX_ONLY, async (t) => {
  const { submit, reads, head, base, readMainPushes } = await workstationReview(t, "untagged");
  assert.equal((await submit()).status, "landed");
  assert.equal(reads().at(-1).item, `commit:${head.slice(0, 12)}`);
  assert.deepEqual(readMainPushes(), [{ oldSha: base, newSha: head }]);
});

test(
  "AB#23400: the host verifies its own review when it started the review",
  POSIX_ONLY,
  async (t) => {
    const { submit, reads, head, base, readMainPushes } = await workstationReview(t, "host only");
    assert.equal((await submit()).status, "landed");
    assert.deepEqual(reads(), []);
    assert.deepEqual(readMainPushes(), [{ oldSha: base, newSha: head }]);
  },
);

test(
  "AB#23400: a reverted remote rebase cannot reuse the original approval",
  POSIX_ONLY,
  async (t) => {
    const { cwd, git, origin, clone, commit, base, head, source, submit, readMainPushes } =
      await workstationReview(t);
    const receipts = path.join(source.env.REVIEW_RECEIPT_STATE_DIR, "approvals.jsonl");
    const beforeCarry = fs.readFileSync(receipts);
    const mover = clone("mover");
    commit(mover, "unrelated.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const landed = await submit();
    assert.equal(landed.status, "landed");
    assert.notEqual(landed.commit, head);
    const carry = JSON.parse(fs.readFileSync(receipts, "utf8").trim().split("\n").at(-1));
    assert.equal(carry.reviewed_commit, landed.commit);
    assert.equal(carry.carried_from.reviewed_commit, head);
    // Restart from the state just after launch, before the original caller saw the result.
    git(cwd, "switch", "-qc", "cs/restart", head);
    fs.writeFileSync(receipts, beforeCarry);
    fs.writeFileSync(remoteAttemptFile(cwd), landed.attempt);
    const resumed = await submit();
    assert.equal(resumed.reattached, true);
    assert.equal(resumed.commit, landed.commit);
    const recovered = JSON.parse(fs.readFileSync(receipts, "utf8").trim().split("\n").at(-1));
    assert.equal(recovered.reviewed_commit, landed.commit);
    assert.equal(recovered.carried_from.reviewed_commit, head);
    git(mover, "pull", "--ff-only", "origin", "main");
    git(mover, "revert", "--no-edit", "HEAD", "HEAD~1");
    git(mover, "push", "-q", "origin", "HEAD:main");
    const reverted = git(origin, "rev-parse", "main");
    git(cwd, "fetch", "-q", "origin");
    git(cwd, "switch", "-qc", "cs/retry", "origin/main");
    git(cwd, "cherry-pick", base + ".." + head);
    const before = readMainPushes();
    const refused = await submit();
    assert.equal(refused.status, "review-failed");
    assert.equal(refused.reason, "review already used on main");
    // Even when the initiator never heard back, the same publisher must remember the push.
    fs.writeFileSync(receipts, beforeCarry);
    assert.equal((await submit()).reason, "review already used on main");
    assert.deepEqual(readMainPushes(), before);
    assert.equal(git(origin, "rev-parse", "main"), reverted);
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX, "refs/heads/landing-lease"), "");
  },
);

for (const preRebase of [false, true]) {
  test(
    `AB#23400: server proves the stack after main advances (pre-rebased: ${preRebase})`,
    POSIX_ONLY,
    async (t) => {
      const { cwd, head, submit, git, origin, clone, commit, reads, readMainPushes } =
        await workstationReview(t);
      const mover = clone("mover");
      commit(mover, "unrelated.txt");
      git(mover, "push", "-q", "origin", "HEAD:main");
      const advanced = git(origin, "rev-parse", "main");
      if (preRebase) {
        git(cwd, "fetch", "-q", "origin");
        git(cwd, "rebase", "-q", "origin/main");
      }
      const result = await submit();
      assert.equal(result.status, "landed");
      assert.equal(result.reviewedCommit, head);
      assert.notEqual(result.commit, head);
      assert.equal(git(origin, "rev-parse", "main"), result.commit);
      assert.deepEqual(readMainPushes().slice(1), [{ oldSha: advanced, newSha: result.commit }]);
      assert.equal(reads().at(-1).oldMain, advanced);
      assert.equal(reads().at(-1).newMain, result.commit);
      assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX, "refs/heads/landing-lease"), "");
    },
  );
}

test(
  "AB#23400: a finalizer and a lost stream keep the same run and all three decisions",
  POSIX_ONLY,
  async (t) => {
    const { submit, reads, readMainPushes } = await workstationReview(t, "reattach");
    assert.equal((await submit()).status, "landed");
    assert.equal(new Set(reads().map((row) => row.run)).size, 1);
    assert.equal(new Set(reads().map((row) => row.challenge)).size, 3);
    assert.equal(readMainPushes().length, 1);
  },
);

for (const [scenario, count, reason] of [
  ["missing approval", 0, "missing approval on the review origin"],
  ["partial stack", 0, "missing approval on the review origin"],
  ["replacement with equal tree", 0, "missing approval on the review origin"],
  ["wrong head", 1, "wrong review head"],
  ["wrong base", 1, "wrong review base"],
  ["wrong tree", 1, "wrong review tree"],
  ["wrong task", 1, "wrong review task"],
  ["missing seat", 1, "missing review seat"],
  ["unknown peer", 0, "unknown review peer"],
  ["host veto", 0, "review vetoed on the landing host"],
  ["prior veto", 0, "review vetoed on the review origin"],
  ["late veto", 2, "review vetoed"],
  ["hook veto", 3, "review vetoed"],
  ["replay", 2, "replayed or mismatched review answer"],
  ["unreachable", 1, "review origin unavailable"],
  ["missing cli", 0, "landing review cli missing"],
  ["unsupported", 1, "review origin needs an update"],
]) {
  test(`AB#23400: remote publication refuses ${scenario}`, POSIX_ONLY, async (t) => {
    const {
      base,
      source,
      host,
      head,
      cwd,
      submit,
      git,
      origin,
      readMainPushes,
      reads,
      commitChange,
    } = await workstationReview(t, scenario);
    const { DatabaseSync } = require("node:sqlite");
    if (scenario === "missing approval") {
      fs.unlinkSync(path.join(source.env.REVIEW_RECEIPT_STATE_DIR, "approvals.jsonl"));
    } else if (scenario === "partial stack") {
      commitChange(cwd, "additional.txt", "One more change");
    } else if (scenario === "replacement with equal tree") {
      git(cwd, "commit", "--amend", "-qm", "A different head");
      assert.equal(git(cwd, "rev-parse", "HEAD^{tree}"), git(cwd, "rev-parse", head + "^{tree}"));
    } else if (scenario === "unknown peer") {
      fs.writeFileSync(path.join(source.env.T3CODE_HOME, "userdata", "environment-id"), "unknown");
    } else if (scenario === "host veto") {
      const db = new DatabaseSync(host.database);
      db.prepare(
        "INSERT INTO orchestration_v2_projection_subagents VALUES ('veto', 'author', 'other', 'completed', 'other', 'other', NULL, ?)",
      ).run(JSON.stringify({ review: { subject: { head }, outcome: { verdict: "blocked" } } }));
      db.close();
    } else if (scenario === "wrong task") {
      const db = new DatabaseSync(source.database);
      db.exec("UPDATE orchestration_v2_projection_subagents SET subagent_id='different'");
      db.close();
    } else if (scenario.startsWith("wrong ")) {
      const db = new DatabaseSync(source.database);
      db.prepare(
        "UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json, ?, ?)",
      ).run("$.review.subject." + scenario.slice(6), "e".repeat(40));
      db.close();
    } else if (scenario === "missing seat") {
      const db = new DatabaseSync(source.ledger);
      db.exec("DELETE FROM review_seats");
      db.close();
    }
    const result = await submit();
    assert.equal(result.status, "review-failed");
    assert.equal(result.reason, reason);
    assert.equal(result.code, 1);
    assert.equal(reads().length, count);
    assert.deepEqual(readMainPushes(), []);
    assert.equal(git(origin, "rev-parse", "main"), base);
    assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX, "refs/heads/landing-lease"), "");
  });
}

test(
  "AB#7668: end-to-end POSIX execution of real remote probe and land shell scripts",
  POSIX_ONLY,
  async (t) => {
    const { root, origin, git, clone, commit } = setup();
    try {
      // The original remote failure crossed the change from a merge driver to fragments.
      const notes = clone("seed-notes");
      const attributes = fs.readFileSync(path.join(notes, ".gitattributes"), "utf8");
      fs.appendFileSync(
        path.join(notes, ".gitattributes"),
        "\ndocs/release-notes.md merge=release-notes\n",
      );
      fs.mkdirSync(path.join(notes, "docs"), { recursive: true });
      fs.writeFileSync(
        path.join(notes, "docs/release-notes.md"),
        "## 2026-11-30 — Earlier\n\n- Earlier change.\n",
      );
      git(notes, "add", ".");
      git(notes, "commit", "-qm", "seed release notes");
      git(notes, "push", "-q", "origin", "HEAD:main");

      const {
        checkout: remoteCheckout,
        tmp: remoteTmp,
        env: remoteEnv,
      } = simulatedRemoteHost(
        { root, origin, git, clone },
        // Set on the host to verify buildRemoteLandCommand unsets them and never recurses.
        { [REMOTE_HOST_ENV]: "should-never-recurse", [REMOTE_DIR_ENV]: "/should-never-be-used" },
      );

      // Dirty the remote host's main checkout to prove remote landing leaves it untouched.
      const remoteDirty = path.join(remoteCheckout, "keep-dirty.txt");
      fs.writeFileSync(remoteDirty, "remote uncommitted\n");
      const remoteHeadBefore = git(remoteCheckout, "rev-parse", "HEAD");

      // Create local branch and advance origin/main so remote landing rebases + relaunches land-rebased.
      const local = clone("local-caller");
      git(local, "switch", "-q", "-c", "cs/e2e-remote");
      const note = "docs/release-notes.d/2026-12-01-remote.md";
      fs.mkdirSync(path.dirname(path.join(local, note)), { recursive: true });
      fs.writeFileSync(path.join(local, note), "## 2026-12-01 — Remote\n\n- Remote change.\n");
      assert.match(
        git(local, "check-attr", "merge", "docs/release-notes.md"),
        /merge: release-notes$/,
      );
      commit(local, "e2e-feature.txt");
      const mover = clone("mover-e2e");
      fs.writeFileSync(path.join(mover, ".gitattributes"), attributes);
      commit(mover, "moved-e2e.txt");
      git(mover, "push", "-q", "origin", "HEAD:main");

      const finalizeMarker = path.join(root, "finalize-marker.txt");
      const finalizeCommand = `${shellQuote(process.execPath)} -e ${shellQuote(
        `require("node:fs").writeFileSync(${JSON.stringify(finalizeMarker)}, "it's ok:" + process.env.T3_LANDING_FINAL_COMMIT)`,
      )}`;

      const logs = [];
      t.mock.method(console, "log", (line) => logs.push(String(line)));

      // AB#8993: the first session that streams the landing's progress drops mid-run, as SSH does when the network
      // or the laptop sleeps. The remote landing must keep running and the lander must reattach and report it.
      let sessionsDropped = 0;
      let attaches = 0;
      const exitCode = await main(
        ["land", "--remote", "sim-linux", "--finalize", finalizeCommand],
        {
          cwd: local,
          execSsh: async ({ host, remoteCommand, onStdout }) => {
            assert.equal(host, "sim-linux");
            if (remoteCommand.includes("remote checkout not found")) {
              return runShell(remoteCommand, remoteEnv);
            }
            if (remoteCommand.includes("t3-remote-land-attach")) attaches += 1;
            const drop = sessionsDropped === 0;
            const result = await runShellStreaming(remoteCommand, remoteEnv, {
              onStdout,
              dropOnOutput: drop,
            });
            if (drop && result.code === 255) sessionsDropped += 1;
            return result;
          },
        },
      );
      assert.equal(sessionsDropped, 1);
      assert.ok(
        attaches >= 2,
        `the lander reattached after the drop (attach sessions: ${attaches})`,
      );

      assert.equal(exitCode, 0);
      const output = JSON.parse(logs.at(-1));
      assert.equal(output.status, "landed");
      assert.equal(output.remote, "sim-linux");
      assert.equal(git(origin, "rev-parse", "main"), output.commit);
      assert.equal(git(local, "rev-parse", "HEAD"), output.commit);
      assert.match(
        git(local, "check-attr", "merge", "docs/release-notes.md"),
        /merge: unspecified$/,
      );
      assert.match(git(origin, "show", `main:${note}`), /Remote change/);
      assert.equal(fs.readFileSync(finalizeMarker, "utf8"), `it's ok:${output.commit}`);

      // Origin has no leftover staging or lease refs.
      assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");
      assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");

      // Remote host's main checkout is untouched, with no leftover temp worktrees, branches, or refs.
      assert.equal(git(remoteCheckout, "rev-parse", "HEAD"), remoteHeadBefore);
      assert.equal(fs.readFileSync(remoteDirty, "utf8"), "remote uncommitted\n");
      assert.equal(git(remoteCheckout, "branch", "--list", "remote-land-*"), "");
      assert.equal(git(remoteCheckout, "for-each-ref", "refs/tmp/remote-land-*"), "");
      const worktreeCount = git(remoteCheckout, "worktree", "list", "--porcelain")
        .split("\n")
        .filter(
          (line) => line.startsWith("worktree ") && !line.includes("t3-landing-checkouts"),
        ).length;
      assert.equal(worktreeCount, 1);
      assert.deepEqual(
        fs.readdirSync(remoteTmp).filter((name) => name.startsWith("t3-remote-land-")),
        [],
      );

      // Direct probe command verification: mismatched origin is rejected.
      const probeOther = await runShell(
        buildRemoteProbeCommand(remoteCheckout, "https://github.com/other/repo.git"),
        remoteEnv,
      );
      assert.equal(probeOther.code, 0);
      assert.equal(JSON.parse(probeOther.stdout.trim()).ok, false);

      // The publishing host has no receipt service. Even without installed hooks it must
      // refuse an item, and the caller must keep the refusal and the actual candidate.
      const next = "docs/release-notes.d/2026-12-01-another.md";
      fs.writeFileSync(path.join(local, next), "## 2026-12-01 — Another\n\n- Another change.\n");
      git(local, "add", next);
      git(local, "commit", "-qm", "Another change AB#11447");
      const candidate = git(local, "rev-parse", "HEAD");
      const refused = await main(["land", "--remote", "sim-linux"], {
        cwd: local,
        execSsh: ({ remoteCommand, onStdout }) =>
          runShellStreaming(remoteCommand, remoteEnv, { onStdout }),
      });
      assert.equal(refused, 1);
      assert.equal(JSON.parse(logs.at(-1)).status, "review-failed");
      const last = recordsOf(local).at(-1);
      assert.equal(last.head, candidate);
      assert.equal(last.reviewedCommit, null);
      assert.equal(last.status, "review-failed");
      assert.equal(git(origin, "rev-parse", "main"), output.commit);
      assert.equal(git(origin, "for-each-ref", STAGING_REF_PREFIX), "");
      assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "AB#9100: a real remote landing that rebases and then fails its check leaves no worktree, branch, tmp ref or run folder",
  POSIX_ONLY,
  async (t) => {
    const { root, origin, git, clone, commit } = setup();
    try {
      const seed = clone("seed-scripts");
      copyLanderScripts(seed);
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "add landing scripts");
      git(seed, "push", "-q", "origin", "HEAD:main");

      const remoteHome = path.join(root, "remote-home");
      const remoteCheckout = path.join(remoteHome, "CodeShip");
      const remoteBin = path.join(root, "remote-bin");
      const remoteTmp = path.join(root, "remote-tmp");
      fs.mkdirSync(path.join(remoteHome, ".config", "vite-plus"), { recursive: true });
      fs.mkdirSync(remoteBin, { recursive: true });
      fs.mkdirSync(remoteTmp, { recursive: true });
      git(root, "clone", "-q", origin, remoteCheckout);
      const checkRuns = path.join(root, "check-runs.log");
      fs.writeFileSync(
        path.join(remoteBin, "vp"),
        `#!/bin/sh\ncase "$*" in *check:changed*) git rev-parse HEAD >> ${shellQuote(checkRuns)}; exit 1;; esac\nexit 0\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(remoteHome, ".config", "vite-plus", "env"),
        `export PATH=${shellQuote(`${remoteBin}:${path.dirname(process.execPath)}`)}:"$PATH"\n`,
      );

      const local = clone("local-caller");
      git(local, "switch", "-q", "-c", "cs/e2e-rebased-fail");
      commit(local, "e2e-feature.txt");
      const localTip = git(local, "rev-parse", "HEAD");
      const mover = clone("mover-e2e");
      commit(mover, "moved-e2e.txt");
      git(mover, "push", "-q", "origin", "HEAD:main");
      const mainBefore = git(origin, "rev-parse", "main");

      const remoteEnv = { ...process.env, HOME: remoteHome, TMPDIR: remoteTmp };
      t.mock.method(console, "log", () => {});
      t.mock.method(process.stderr, "write", () => true);
      const exitCode = await main(["land", "--remote", "sim-linux"], {
        cwd: local,
        execSsh: async ({ remoteCommand, onStdout }) =>
          remoteCommand.includes("remote checkout not found")
            ? runShell(remoteCommand, remoteEnv)
            : runShellStreaming(remoteCommand, remoteEnv, { onStdout }),
      });

      assert.equal(exitCode, 1);
      assert.equal(git(origin, "rev-parse", "main"), mainBefore);
      // The check ran on the rebased commit, so the leftovers below are the worker's own rebase.
      const [checked] = fs.readFileSync(checkRuns, "utf8").trim().split("\n");
      assert.notEqual(checked, localTip);
      assert.equal(git(remoteCheckout, "branch", "--list", "remote-land-*"), "");
      assert.equal(git(remoteCheckout, "for-each-ref", "refs/tmp/remote-land-*"), "");
      const worktrees = git(remoteCheckout, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ") && !line.includes("t3-landing-checkouts"));
      assert.equal(worktrees.length, 1);
      assert.deepEqual(
        fs.readdirSync(remoteTmp).filter((name) => name.startsWith("t3-remote-land-")),
        [],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
