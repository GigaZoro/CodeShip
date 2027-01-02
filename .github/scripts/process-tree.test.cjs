const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { setTimeout } = require("node:timers/promises");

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

// Well under STOP_TREE_MS, so a tree only its anchor's deadline ended does not pass for one that was stopped.
const TREE_GONE_MS = 20 * 1000;

/** Rejects, naming what `left()` tells, when `gone` takes longer than TREE_GONE_MS. */
async function goneInTime(gone, left) {
  const timeout = new AbortController();
  const late = setTimeout(TREE_GONE_MS, undefined, { signal: timeout.signal }).then(() => {
    throw new Error(`still running: ${left()}`);
  });
  try {
    await Promise.race([gone, late]);
  } finally {
    timeout.abort();
  }
}

/**
 * Starts a tree under a caller that loads `source` as its process-tree.cjs from `folder`; the command starts a child in
 * a group of its own. `ended` resolves once the anchor, the command and that child are gone, since each holds the
 * caller's output.
 */
async function startOwnedTree(t, { source, env }) {
  const folder = mkdtempSync(join(tmpdir(), "process-tree-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const script = join(folder, "process-tree.cjs");
  writeFileSync(script, source);
  writeFileSync(join(folder, "preload.cjs"), "");
  const command = [
    'const { spawn } = require("node:child_process");',
    // The child reports itself, so a test deletes nothing it still has to load.
    "const live = 'process.stdout.write(`${process.pid}\\\\n`); setInterval(() => {}, 60 * 1000);';",
    'spawn(process.execPath, ["-e", live], { detached: true, stdio: ["ignore", "inherit", "ignore"] });',
    "process.stdout.write(`${process.ppid}\\n`);",
    "eval(live);",
  ].join("\n");
  const call = [script, command, { cwd: folder, stdio: ["ignore", "inherit", "inherit"] }];
  const caller = spawn(
    process.execPath,
    [
      "-e",
      `const [script, command, options] = ${JSON.stringify(call)};
      require(script).spawnTree(process.execPath, ["-e", command], options);`,
    ],
    { env: { ...process.env, ...env?.(folder) }, stdio: ["ignore", "pipe", "inherit"] },
  );
  const ended = once(caller.stdout, "end");
  const pids = (await linesUntil(caller.stdout, (lines) => lines.length === 3)).map(Number);
  t.after(() => {
    for (const pid of pids) if (running(pid)) process.kill(pid, "SIGKILL");
  });
  return { caller, folder, ended, left: () => pids.filter(running).join(", ") };
}

const processTreeSource = readFileSync(require.resolve("./process-tree.cjs"), "utf8");

/** `source` with `declaration` in place of its function of that name: the last declaration wins. */
const withFunction = (source, declaration) => `${source}\n${declaration}\n`;

for (const { when, deleted, env } of [
  { when: "its caller dies", deleted: false },
  { when: "its caller dies after the checkout with this script was deleted", deleted: true },
  {
    when: "its caller dies after the checkout with a NODE_OPTIONS preload was deleted",
    deleted: true,
    env: (folder) => ({ NODE_OPTIONS: `--require=${join(folder, "preload.cjs")}` }),
  },
]) {
  test(`a tree ends when ${when}`, POSIX_ONLY, async (t) => {
    // Without the anchor's own fallback, which would hide a stopper that no longer starts.
    const source = withFunction(processTreeSource, "function endFromInside() {}");
    const tree = await startOwnedTree(t, { source, env });
    if (deleted) rmSync(tree.folder, { recursive: true });

    tree.caller.kill("SIGKILL");

    await goneInTime(tree.ended, tree.left);
  });
}

test("a tree ends within the limit when its stopper hangs", POSIX_ONLY, async (t) => {
  // This stopper only holds a connection open, which tells when it is gone.
  const server = createServer((socket) => t.after(() => socket.destroy()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address();
  const hanging = `function endGroup() { require("node:net").connect(${port}, "127.0.0.1"); }`;
  const shortLimit = processTreeSource.replace("STOP_TREE_MS = 30 * 1000", "STOP_TREE_MS = 1000");
  assert.notEqual(shortLimit, processTreeSource);
  const tree = await startOwnedTree(t, { source: withFunction(shortLimit, hanging) });

  tree.caller.kill("SIGKILL");

  await goneInTime(tree.ended, tree.left);
  const stopperGone = new Promise((resolve) => server.close(resolve));
  await goneInTime(stopperGone, () => "the stopper");
});

test("spawnTree marks a missing-command launch failure as phase launch", async () => {
  const { done } = spawnTree("definitely-nonexistent-t3-command-xyz-15552", [], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await assert.rejects(done, (error) => {
    assert.equal(error.processTreePhase, "launch");
    return true;
  });
});

test(
  "spawnTree marks an automatic post-exit termination failure as phase stop",
  POSIX_ONLY,
  async (t) => {
    const folder = mkdtempSync(join(tmpdir(), "process-tree-stop-phase-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const script = join(folder, "process-tree.cjs");
    writeFileSync(
      script,
      withFunction(
        processTreeSource,
        'function endGroup() { return Promise.reject(Object.assign(new Error("spawnSync ps ENOENT"), { code: "ENOENT" })); }',
      ),
    );
    const { spawnTree: loadedSpawnTree } = require(script);
    const { child, done } = loadedSpawnTree(process.execPath, ["-e", "process.exit(0)"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => endGroup(child.pid));
    await assert.rejects(done, (error) => {
      assert.equal(error.processTreePhase, "stop");
      assert.match(error.message, /ps ENOENT/);
      return true;
    });
  },
);

test("spawnTree with endOnExit terminates an independent-stdio descendant when a failed command exits", async (t) => {
  let socketClosed = false;
  let connectedResolve;
  const connected = new Promise((resolve) => {
    connectedResolve = resolve;
  });
  let descendantPid = null;
  const server = createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        descendantPid = Number(buf.slice(0, idx).trim());
        connectedResolve();
      }
    });
    socket.once("close", () => {
      socketClosed = true;
    });
    t.after(() => socket.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address();
  const descendant = [
    'const net = require("node:net");',
    `const s = net.connect(${port}, "127.0.0.1", () => {`,
    '  s.write(process.pid + "\\n");',
    '  if (process.connected) process.send("ready");',
    "});",
    's.on("error", () => {});',
    's.on("close", () => process.exit(0));',
    "setInterval(() => {}, 60 * 1000);",
  ].join("\n");
  const parent = [
    'const { spawn } = require("node:child_process");',
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], {`,
    '  detached: process.platform === "win32", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,',
    "});",
    'child.once("message", () => { child.disconnect(); child.unref(); process.exit(1); });',
  ].join("\n");
  const { done } = spawnTree(process.execPath, ["-e", parent], {
    stdio: ["ignore", "pipe", "pipe"],
    endOnExit: true,
    windowsHide: true,
  });
  t.after(() => {
    if (descendantPid) {
      try {
        process.kill(descendantPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  });
  const [ended] = await Promise.all([done, connected]);
  assert.equal(ended.code, 1);
  assert.equal(ended.stopped, false);
  // Confirm the descendant closed its socket promptly (already dead when done settled).
  const closed = new Promise((resolve) => {
    if (socketClosed) return resolve();
    server.close(() => resolve());
  });
  await goneInTime(closed, () => `descendant ${descendantPid} still connected`);
  assert.equal(socketClosed, true);
});
