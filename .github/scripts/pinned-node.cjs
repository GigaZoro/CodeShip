// Moves a script onto the Node version package.json pins. A command started outside a prepared shell can find another
// Node first (Windows puts the machine PATH before the user's), and one without node:ffi fails part way through a
// landing. An entry point requires this file before any other, since a later require can already fail on that Node.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "../..");
/** The folders Vite+ puts first on PATH for one Node version. They hold no shims, so they cannot follow a pin. */
const JS_RUNTIME = /[\\/]js_runtime[\\/]node[\\/]/;
// A hang guard: a loaded Windows machine can take 30 seconds for each of the processes behind a shim.
const PROBE_TIMEOUT_MS = 120_000;

/** The exact version `engines.node` pins, or null where there is none, as in a test's bare checkout. */
function pinnedVersion() {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const version = manifest.engines?.node ?? "";
  return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
}

const holds = (folder, command) =>
  folder !== "" &&
  ["", ".exe", ".cmd"].some((extension) => fs.existsSync(path.join(folder, command + extension)));

/**
 * Puts Vite+'s shim folder ahead of every other `node` on PATH but Vite+'s own runtime folders, so that the commands
 * this script starts find the pinned version too. Returns whether PATH has a shim folder.
 */
function preferShims() {
  const entries = (process.env.PATH ?? "").split(path.delimiter);
  const withNode = entries.filter((entry) => !JS_RUNTIME.test(entry) && holds(entry, "node"));
  const shims = withNode.find((entry) => holds(entry, "vp"));
  if (shims !== undefined && shims !== withNode[0]) {
    entries.splice(entries.indexOf(withNode[0]), 0, shims);
    process.env.PATH = entries.join(path.delimiter);
  }
  return shims !== undefined;
}

/** The Node the shims choose for this checkout. */
function shimmedNode() {
  // One constant string for the shell, which Windows needs to start a .cmd shim. A version ends before a path begins.
  const probe = spawnSync("node -p process.versions.node+process.execPath", {
    cwd: REPO_ROOT,
    encoding: "utf8",
    shell: true,
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  const [, version, file] = /^(\d+\.\d+\.\d+)(.+)$/m.exec(probe.stdout ?? "") ?? [];
  return { version, file };
}

/**
 * Goes on with the running script on the pinned Node. Returns null when it already runs on it, and one line naming both
 * versions and the fix when no pinned Node can be found; the caller decides whether to stop. Otherwise it does not
 * return: the script starts again on the pinned Node.
 */
function usePinnedNode() {
  const pinned = pinnedVersion();
  if (pinned === null) return null;
  const shimsFound = preferShims();
  const running = process.versions.node;
  if (running === pinned) return null;

  const needs = `this checkout needs Node ${pinned}, but this command runs on ${running}`;
  if (shimsFound) {
    process.env.PATH = process.env.PATH.split(path.delimiter)
      .filter((entry) => !JS_RUNTIME.test(entry))
      .join(path.delimiter);
    // Each makes the shims answer with the Node that is running instead of the pinned one.
    delete process.env.VP_NODE_VERSION;
    delete process.env.VP_PATH_INJECTED_TOOLS;
    const { version, file } = shimmedNode();
    // Only a Node that named itself the pinned one is started, so the restarted script never starts another.
    if (version === pinned) restartOn(file);
    return `${needs}, and Vite+ answered with ${version ?? "none"}. Look at \`vp env doctor\`, then run this command again.`;
  }
  const shims = path.delimiter === ";" ? "AppData/Local" : ".local/share";
  return `${needs}. Put the Vite+ shim folder first on PATH and run it again: export PATH="$HOME/${shims}/vite-plus/bin:$PATH"`;
}

function restartOn(node) {
  const args = [...process.execArgv, ...process.argv.slice(1)];
  // The same process goes on, so its starter's stop signals, exit code and death reach the script as before.
  // On Windows Node has the function too, and it only throws.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
  if (process.platform !== "win32" && process.execve) process.execve(node, [node, ...args]);
  const { status, signal, error } = spawnSync(node, args, { stdio: "inherit" });
  if (error) throw error;
  if (signal) process.kill(process.pid, signal);
  process.exit(status ?? 1);
}

module.exports = { usePinnedNode };
