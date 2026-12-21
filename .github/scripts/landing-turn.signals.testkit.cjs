// The processes the landing-turn tests start and wait for.

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
require("./landing-turn.env.testkit.cjs");

/**
 * A local socket the fixture's git hooks and wrappers report to. `command(name)` is a shell command that says `name`
 * and waits for an answer: it exits 0 once answered, 1 when the socket closes or after 20 s. `onSignal(name, answer)`
 * hears each, so a test acts at that moment and answers when the waiting git call may go on.
 */
async function signalServer(root, onSignal) {
  const sockets = new Set();
  const failures = [];
  const idleWaiters = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      if (sockets.size === 0) for (const resolve of idleWaiters.splice(0)) resolve();
    });
    // Windows resets the connection of a waiting process whose tree a landing ends; that wait is simply over.
    socket.on("error", (error) => {
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") failures.push(error);
    });
    socket.once("data", (data) => onSignal(String(data).trim(), () => socket.end("go\n")));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const script = path.join(root, "signal.js");
  fs.writeFileSync(
    script,
    [
      'const net = require("node:net");',
      "const [port, name, mode] = process.argv.slice(2);",
      'const socket = net.connect(Number(port), "127.0.0.1", () => {',
      '  if (mode === "notify") socket.end(name + "\\n", () => process.exit(0));',
      '  else socket.write(name + "\\n");',
      "});",
      "setTimeout(() => process.exit(1), 20000).unref();",
      'socket.on("data", () => process.exit(0));',
      'socket.on("close", () => process.exit(mode === "notify" ? 0 : 1));',
      'socket.on("error", () => process.exit(1));',
    ].join("\n"),
  );
  const { port } = server.address();
  return {
    port,
    args: (name) => [script, String(port), name],
    /** Resolves once the server has closed every connection it accepted. */
    idle: () =>
      sockets.size === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve)),
    command: (name) => `"${process.execPath}" "${script}" ${port} ${name}`,
    notifyCommand: (name) => `"${process.execPath}" "${script}" ${port} ${name} notify`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      if (failures.length > 0) throw new AggregateError(failures, "a signal's connection failed");
    },
  };
}

/** Collects what the lander writes to stderr while `run` runs. */
function stderrOf(run) {
  const written = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => written.push(String(chunk)) > 0;
  try {
    return { result: run(), written };
  } finally {
    process.stderr.write = write;
  }
}

/** Whether `pid` still runs; a POSIX process that ended but is not yet reaped does not. */
function running(pid) {
  try {
    // oxlint-disable-next-line t3code/no-raw-process-probe -- a CommonJS test that loads no package
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // EPERM: a process of another user runs there. Anything else, such as a pid that is no number, fails the test
    // rather than pass it as a process that ended.
    if (error.code !== "EPERM") throw error;
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- a plain node test, with no Effect runtime
  if (process.platform === "win32") return true;
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout;
  // macOS flags a killed process that left its group but is still exiting with E.
  return !/^\s*(Z|$)|E/.test(state);
}

// Runs a remote command the way execSsh would, with the host's shell standing in for SSH.
function runShell(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) =>
      resolve({
        code,
        signal,
        stopped: false,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stdoutBytes: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
  });
}

// Holds a checkout in another process until it is stopped, and prints the checkout's directory.
const HOLDER = `
const { withPrivateCheckout } = require(process.env.LANDING_TURN).testing;
const warmLimit = process.env.WARM_LIMIT ? Number(process.env.WARM_LIMIT) : undefined;
const role = process.env.ROLE || "preWait";
withPrivateCheckout(
  { cwd: process.env.LANDER, commit: process.env.COMMIT, role, warmLimit },
  (directory) => {
    console.log(directory);
    return new Promise(() => setInterval(() => {}, 60 * 60 * 1000));
  },
);
`;

function holdInChild(cwd, commit, { role = "preWait", warmLimit } = {}) {
  const child = spawn(process.execPath, ["-e", HOLDER], {
    env: {
      ...process.env,
      LANDING_TURN: require.resolve("./landing-turn.cjs"),
      LANDER: cwd,
      COMMIT: commit,
      ROLE: role,
      ...(warmLimit === undefined ? {} : { WARM_LIMIT: String(warmLimit) }),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const directory = new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) resolve(out.trim());
    });
    child.on("exit", () => reject(new Error(`the holder exited first: ${out}`)));
  });
  return { child, exited, directory };
}

module.exports = {
  signalServer,
  stderrOf,
  running,
  runShell,
  holdInChild,
};
