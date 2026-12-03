const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { test } = require("node:test");

const { endGroup, spawnTree } = require("./process-tree.cjs");

// oxlint-disable-next-line t3code/no-global-process-runtime -- a plain node test, with no Effect runtime
const MACOS_ONLY = { skip: process.platform !== "darwin" };

test(
  "a stop ends a tree whose command left an unreaped child in a group of its own",
  MACOS_ONLY,
  async () => {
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
    await new Promise((resolve) => child.stdout.once("data", resolve));
    stop();
    const ended = await done;
    assert.equal(ended.stopped, true);
  },
);

test("a stop still fails for a live process it may not signal", MACOS_ONLY, async (t) => {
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
