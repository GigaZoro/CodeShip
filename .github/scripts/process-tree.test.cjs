const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { endGroup, spawnTree } = require("./process-tree.cjs");

// oxlint-disable-next-line t3code/no-global-process-runtime -- a plain node test, with no Effect runtime
const MACOS_ONLY = { skip: process.platform !== "darwin" };
// oxlint-disable-next-line t3code/no-global-process-runtime -- a plain node test, with no Effect runtime
const POSIX_ONLY = { skip: process.platform === "win32" };

/** A process group id above any pid_max, so `ps` lists nothing for it. */
function unusedGroup() {
  return 2 ** 30;
}

/** Makes every signal to `group` fail with EPERM, and a probe of it with `probe`. */
function mockGroupSignals(t, group, probe) {
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (target, signal) => {
    if (target !== -group) return kill(target, signal);
    const code = signal === 0 ? probe : "EPERM";
    throw Object.assign(new Error(`kill ${code}`), { code });
  });
}

test(
  "a stop ends a tree whose command left an unreaped child in a group of its own",
  MACOS_ONLY,
  async (t) => {
    // The command starts a child in a new group and, its event loop blocked, never reaps it. macOS refuses to signal
    // a group of only zombies with EPERM, which a landing died of ("kill EPERM").
    const script = [
      'const { spawn, spawnSync } = require("node:child_process");',
      'const child = spawn("/bin/sh", ["-c", "exit 0"], { detached: true, stdio: "ignore" });',
      "const block = new Int32Array(new SharedArrayBuffer(4));",
      "const zombie = () =>",
      '  spawnSync("ps", ["-o", "stat=", "-p", String(child.pid)], { encoding: "utf8" }).stdout.trim().startsWith("Z");',
      "for (let tries = 0; !zombie(); tries += 1) {",
      '  if (tries === 500) throw new Error("the child did not exit");',
      "  Atomics.wait(block, 0, 0, 20);",
      "}",
      'process.stdout.write("ready\\n");',
      "Atomics.wait(block, 0, 0, 60 * 1000);",
    ].join("\n");
    const { child, stop, done } = spawnTree(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(stop);
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("exit", (code) =>
        reject(new Error(`the command exited (${code}) before it was ready`)),
      );
    });
    stop();
    const ended = await done;
    assert.equal(ended.stopped, true);
  },
);

test("a stop still fails for a live process it may not signal", POSIX_ONLY, async (t) => {
  // Stands in for another user's process: every signal to its group fails with EPERM while ps lists it alive.
  const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 60 * 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  t.after(() => live.kill("SIGKILL"));
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (target, signal) => {
    if (target === -live.pid) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(target, signal);
  });
  await assert.rejects(() => endGroup(live.pid), { code: "EPERM" });
});

test(
  "a stop ends a group whose zombies were reaped between the signal and the listing",
  POSIX_ONLY,
  async (t) => {
    const group = unusedGroup();
    mockGroupSignals(t, group, "ESRCH");
    await endGroup(group);
  },
);

test("a stop still fails for a group it may not signal and cannot list", POSIX_ONLY, async (t) => {
  // Stands in for Linux hidepid: another user's live group the listing does not show.
  const group = unusedGroup();
  mockGroupSignals(t, group, "EPERM");
  await assert.rejects(() => endGroup(group), { code: "EPERM" });
});

/** Whether `pid` still runs; macOS flags a killed process that is still exiting with E. */
function running(pid) {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout;
  return !/^\s*(Z|$)|E/.test(state);
}

/** Resolves to the lines `stream` wrote once `done(lines)` holds. */
function linesUntil(stream, done) {
  return new Promise((resolve, reject) => {
    let text = "";
    stream.on("data", (chunk) => {
      text += chunk;
      const lines = text.split("\n").filter(Boolean);
      if (done(lines)) resolve(lines);
    });
    stream.once("end", () => reject(new Error(`the output ended after ${JSON.stringify(text)}`)));
  });
}

test(
  "a tree ends without waiting on output a process that left it holds",
  POSIX_ONLY,
  async (t) => {
    // As git's detached maintenance does, the command leaves a daemon in a session of its own holding its output, and
    // exits. A landing awaited that output for 2h20m while it held main's landing turn (AB#13452).
    const script = [
      'const { spawn } = require("node:child_process");',
      'const daemon = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20 * 1000)"], {',
      '  detached: true, stdio: "inherit",',
      "});",
      "daemon.unref();",
      "process.stdout.write(`${daemon.pid}\\n`);",
    ].join("\n");
    const { child, done } = spawnTree(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [daemon] = (await linesUntil(child.stdout, (lines) => lines.length > 0)).map(Number);
    t.after(() => {
      if (running(daemon)) process.kill(daemon, "SIGKILL");
    });

    const ended = await done;

    assert.deepEqual(ended, { code: 0, signal: null, stopped: false });
    assert.equal(running(daemon), true, "the tree's end waited for the daemon to exit");
  },
);

test("a stop ends a member that left the group while the stop arrived", POSIX_ONLY, async (t) => {
  // The leader's grandchild, orphaned, calls setsid() the moment the group's stop arrives, as a daemon git detaches
  // does, and ends up stopped in a group of its own that neither the walk nor the group's kill reached (AB#11346).
  const script = [
    "use POSIX ();",
    "$| = 1;",
    "my $middle = fork() // die;",
    "if ($middle == 0) {",
    "  my $child = fork() // die;",
    "  if ($child == 0) {",
    "    $SIG{USR1} = sub { POSIX::setsid(); kill 'STOP', $$; };",
    '    print "$$\\n";',
    "    sleep 1 while 1;",
    "  }",
    "  POSIX::_exit(0);",
    "}",
    "waitpid($middle, 0);",
    'print "ready\\n";',
    "sleep 1 while 1;",
  ].join("\n");
  const leader = spawn("perl", ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = await linesUntil(
    leader.stdout,
    (seen) => seen.includes("ready") && seen.length > 1,
  );
  const escaped = Number(lines.find((line) => line !== "ready"));
  t.after(() => {
    if (running(escaped)) process.kill(escaped, "SIGKILL");
    if (running(leader.pid)) leader.kill("SIGKILL");
  });
  const kill = process.kill.bind(process);
  let raced = false;
  t.mock.method(process, "kill", (target, signal) => {
    if (target === -leader.pid && signal === "SIGSTOP" && !raced) {
      raced = true;
      kill(escaped, "SIGUSR1");
      // The stop under test runs synchronously, so the escape it races finishes inside its signal; ps alone tells it.
      const stopped = spawnSync(
        "/bin/sh",
        ["-c", 'until ps -o stat= -p "$1" | grep -q T; do sleep 0.01; done', "sh", String(escaped)],
        { timeout: 10 * 1000 },
      );
      assert.equal(stopped.status, 0, `${escaped} did not stop after it left the group`);
    }
    return kill(target, signal);
  });

  await endGroup(leader.pid);

  assert.equal(raced, true);
  assert.equal(running(escaped), false, `${escaped} outlived the stop`);
});
