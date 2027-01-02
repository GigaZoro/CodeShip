// Runs a command so that a stop ends it with every process it started, also what outlives it. On POSIX the command
// runs in a process group of its own, led by this file as an anchor that lives until the tree ends, so the group's id
// stays the tree's; should its caller die first, the anchor has the tree ended. On Windows, which has no process
// groups, the shared PowerShell walk ends the tree.
const { spawn, spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
// How long ending a tree may take, counted from the stop's start.
const STOP_TREE_MS = 30 * 1000;
const GONE_POLL_MS = 50;
// How long a tree's output may stay open once the tree ended: what is left in the pipes is read well within it.
const OUTPUT_DRAIN_MS = 2 * 1000;

/** Tags a spawnTree rejection with whether it failed to launch or failed to confirm termination. */
function tagTreeError(error, phase) {
  if (error instanceof Error) {
    try {
      error.processTreePhase = phase;
      return error;
    } catch {
      return Object.assign(new Error(error.message, { cause: error }), {
        code: error.code,
        path: error.path,
        processTreePhase: phase,
      });
    }
  }
  return Object.assign(new Error(String(error)), { processTreePhase: phase });
}

/** Signals every process of `group`; false when it has none left but zombies. */
function signalGroup(group, name, deadline) {
  try {
    // oxlint-disable-next-line t3code/no-raw-process-group-signal -- standalone script: anchor keeps the root group id and frozen parents keep child group ids
    process.kill(-group, name);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // macOS refuses to signal a group of only zombies a frozen parent has not reaped. A live process
    // we may not signal, or one the listing hides (Linux hidepid), still fails the stop.
    if (error.code === "EPERM" && onlyZombiesLeft(listProcesses(deadline), group)) return false;
    throw error;
  }
}

/** Whether `group` holds only zombies in `table`, or none at all because they were reaped since the signal. */
function onlyZombiesLeft(table, group) {
  const members = [...table.values()].filter((each) => each.pgid === group);
  if (members.length === 0) return probeGroup(group) === "gone";
  return members.every((each) => each.stat.startsWith("Z"));
}

/** Whether `group` has a process we can signal ("alive"), only ones we cannot ("eperm"), or none ("gone"). */
function probeGroup(group) {
  try {
    // oxlint-disable-next-line t3code/no-raw-process-group-signal -- a probe, which delivers nothing
    process.kill(-group, 0);
    return "alive";
  } catch (error) {
    if (error.code === "ESRCH") return "gone";
    if (error.code === "EPERM") return "eperm";
    throw error;
  }
}

/** True while `group` has a process, also one this process may not signal. */
function groupAlive(group) {
  return probeGroup(group) !== "gone";
}

/** Every process as `pid -> { ppid, pgid, stat }`, listed within what is left until `deadline`. */
function listProcesses(deadline) {
  const listing = spawnSync(
    "ps",
    ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat="],
    {
      encoding: "utf8",
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (listing.error) throw listing.error;
  if (listing.status !== 0) throw new Error(`ps failed: ${listing.stderr.trim()}`);
  const table = new Map();
  for (const line of listing.stdout.split("\n")) {
    const [pid, ppid, pgid, stat = ""] = line.trim().split(/\s+/);
    if (Number(pid) > 0) table.set(Number(pid), { ppid: Number(ppid), pgid: Number(pgid), stat });
  }
  return table;
}

/**
 * The groups of the processes below the members of `groups`, and below the stopped processes among `members` that
 * left them, other than those groups and the caller's own.
 */
function groupsBelow(table, groups, members) {
  const children = Map.groupBy(table.keys(), (pid) => table.get(pid).ppid);
  const tree = [...table]
    .filter(
      ([pid, { pgid, stat }]) => groups.has(pgid) || (members.has(pid) && stat.startsWith("T")),
    )
    .map(([pid]) => pid);
  const seen = new Set(tree);
  for (const pid of tree) {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      tree.push(child);
    }
  }
  const own = table.get(process.pid)?.pgid;
  const found = new Set(tree.map((pid) => table.get(pid).pgid));
  return [...found].filter((group) => group > 1 && group !== own && !groups.has(group));
}

/**
 * Ends process group `group` and every process below its members, in groups of their own too, and resolves once all
 * are gone. Each group is frozen before a listing: a frozen process can neither fork nor reap a child, so a group the
 * listing finds keeps its id until the kill. The kill comes last, after a failure too, all within STOP_TREE_MS.
 */
async function endGroup(group) {
  // kill(-1) signals every process the user owns, and kill(0) the caller's own group.
  if (!Number.isInteger(group) || group <= 1)
    throw new Error(`${group} is not a process group to end.`);
  const deadline = performance.now() + STOP_TREE_MS;
  const groups = [group];
  // Groups with nothing left to signal; the kill skips them rather than list every process again.
  const gone = new Set();
  const stop = (each) => {
    if (!signalGroup(each, "SIGSTOP", deadline)) gone.add(each);
  };
  let failure = null;
  try {
    // A member inside setsid() when the stop arrives, as a daemon git detaches is, stops in a group of its own with
    // parent 1, where neither the walk nor the group's kill reaches it, and stays stopped (AB#11346). So the walk
    // also starts from the members listed before the stop that it finds stopped elsewhere.
    const before = listProcesses(deadline);
    const members = new Set([...before.keys()].filter((pid) => before.get(pid).pgid === group));
    stop(group);
    for (;;) {
      const found = groupsBelow(listProcesses(deadline), new Set(groups), members);
      if (found.length === 0) break;
      if (performance.now() > deadline) {
        throw new Error(`the processes of ${group} went on starting groups past the stop's limit.`);
      }
      for (const each of found) {
        groups.push(each);
        stop(each);
      }
    }
  } catch (error) {
    failure = error;
  }
  // The deepest first, while the processes that started them stay frozen.
  for (const each of groups.toReversed()) {
    if (gone.has(each)) continue;
    try {
      signalGroup(each, "SIGKILL", deadline);
    } catch (error) {
      failure ??= error;
    }
  }
  // Only wait on groups we still have permission to signal; EPERM means only another user's processes remain
  // (e.g. a recycled PGID), which will never respond to our SIGKILL.
  let pollMs = 1;
  while (groups.some((each) => probeGroup(each) === "alive")) {
    if (performance.now() > deadline) {
      failure ??= new Error(
        `the processes of ${group} did not end within ${STOP_TREE_MS / 1000} seconds.`,
      );
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    pollMs = Math.min(GONE_POLL_MS, pollMs * 2);
  }
  if (failure) throw failure;
}

/** Ends a Windows tree with the shared walk, which also finds what a root that exited left running. */
function stopWindowsTree(windows, root) {
  return new Promise((resolve, reject) => {
    const stopper = spawn("powershell.exe", windows.windowsStopTreeArgs(root), {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: STOP_TREE_MS,
      windowsHide: true,
    });
    const said = [];
    stopper.stderr.on("data", (chunk) => said.push(chunk));
    stopper.on("error", reject);
    stopper.on("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `could not stop the processes of ${root.pid}: ${Buffer.concat(said).toString().trim()}`,
          ),
        );
    });
  });
}

function spawnWindowsTree(command, args, { endOnExit = false, ...options } = {}) {
  const windows = require("../../packages/shared/src/windowsProcessTreeScript.ts");
  const rootOf = windows.windowsTreeRootFromNow();
  const child = spawn(command, args, options);
  let root = child.pid === undefined ? null : rootOf(child.pid);
  const { promise: done, resolve, reject } = Promise.withResolvers();
  let stopRequested = false;
  let ending = null;
  const end = () => {
    if (root === null) return Promise.resolve();
    if (ending === null) {
      ending = stopWindowsTree(windows, root);
      ending.catch((error) => reject(tagTreeError(error, "stop")));
    }
    return ending;
  };
  const stop = () => {
    stopRequested = true;
    void end();
  };
  child.once("exit", () => {
    if (root) root = windows.endedWindowsTreeRoot(root);
    if (endOnExit) void end();
  });
  child.on("error", (error) => reject(tagTreeError(error, root === null ? "launch" : "stop")));
  child.on("close", (code, signal) => {
    const stopped = stopRequested;
    (ending ?? (endOnExit ? end() : Promise.resolve())).then(
      () => resolve({ code, signal, stopped }),
      (error) => reject(tagTreeError(error, "stop")),
    );
  });
  return { child, stop, done, group: null };
}

/**
 * Resolves once `child`'s output closed, after its tree ended. A process that left the tree before the stop still
 * holds the pipes it inherited, and would keep them open forever if it stopped, so the output it has not closed
 * within OUTPUT_DRAIN_MS is closed here.
 */
async function outputClosed(child, closed) {
  let timer;
  const drained = new Promise((resolveDrain) => {
    timer = setTimeout(resolveDrain, OUTPUT_DRAIN_MS);
  });
  try {
    if ((await Promise.race([closed.then(() => true), drained])) === true) return;
  } finally {
    clearTimeout(timer);
  }
  for (const stream of child.stdio) stream?.destroy();
  await closed;
}

/**
 * Spawns `command` as `spawn` would. `stop()` ends it with every process it started; `done` settles once the command
 * and those processes are gone, to `{ code, signal, stopped }`, where `stopped` says a stop ended the command. A stop
 * that fails rejects `done` at once. On POSIX the tree also ends when the command exits; on Windows pass `endOnExit`
 * to confirm descendants exited before `done` settles.
 */
function spawnTree(command, args, { stdio, shell = false, endOnExit = false, ...options } = {}) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
  if (process.platform === "win32")
    return spawnWindowsTree(command, args, { stdio, shell, endOnExit, ...options });
  const fds =
    typeof stdio === "string" ? [stdio, stdio, stdio] : (stdio ?? ["pipe", "pipe", "pipe"]);
  const child = spawn(
    process.execPath,
    [__filename, "anchor", JSON.stringify({ command, args, shell })],
    {
      ...options,
      detached: true,
      stdio: [...fds.slice(0, 3), "ipc"],
    },
  );
  const { promise: done, resolve, reject } = Promise.withResolvers();
  let status = null;
  let failed = null;
  let stopRequested = false;
  let ending = null;
  const end = () => {
    if (ending === null && child.pid !== undefined) {
      ending = endGroup(child.pid);
      ending.catch((error) => reject(tagTreeError(error, "stop")));
    }
    return ending ?? Promise.resolve();
  };
  child.on("message", (message) => {
    if (message.exit) status = message.exit;
    if (message.error)
      failed = tagTreeError(
        Object.assign(new Error(message.error), {
          code: message.code,
          ...(message.path !== undefined ? { path: message.path } : {}),
        }),
        "launch",
      );
    void end();
  });
  child.on("error", (error) =>
    reject(tagTreeError(error, child.pid === undefined ? "launch" : "stop")),
  );
  const closed = new Promise((resolveClose) => child.once("close", resolveClose));
  child.once("exit", () => {
    end()
      .then(() => outputClosed(child, closed))
      .then(
        () => {
          if (failed) reject(failed);
          else
            resolve({
              ...(status ?? { code: null, signal: null }),
              stopped: stopRequested && !status,
            });
        },
        (error) => reject(tagTreeError(error, "stop")),
      );
  });
  const stop = () => {
    stopRequested = true;
    void end();
  };
  return { child, stop, done, group: child.pid ?? null };
}

/** A child nothing stops, in the shape spawnTree returns: `done` settles once its output closed. */
function spawnChild(command, args, options) {
  const child = spawn(command, args, options);
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stopped: false }));
  });
  return { child, stop: () => {}, done, group: null };
}

/**
 * Ends the anchor's tree from within, for when no stopper did. The anchor cannot freeze the group it is in, so a tree
 * that goes on starting groups can leave some behind; a stopper outside the group leaves none.
 */
function endFromInside() {
  const deadline = performance.now() + STOP_TREE_MS;
  try {
    const below = groupsBelow(listProcesses(deadline), new Set([process.pid]), new Set());
    for (const group of below.toReversed()) {
      try {
        signalGroup(group, "SIGKILL", deadline);
      } catch {
        // A group this process may not signal, such as sudo's. The others still have to end, and no caller is left to
        // tell.
      }
    }
  } finally {
    // oxlint-disable-next-line t3code/no-raw-process-group-signal -- anchor itself is live and leads this group
    process.kill(-process.pid, "SIGKILL");
  }
}

/** The anchor: runs the command in its group, reports how it ended, and lives on until the tree ends. */
function anchor(spec) {
  const { command, args, shell } = JSON.parse(spec);
  // The checkout that holds this file can be deleted before the caller dies, so the stopper runs from memory.
  const source = readFileSync(__filename, "utf8");
  process.on("disconnect", () => {
    // The caller died before it ended the tree. The group's id must stay the tree's until a stopper outside the
    // group ends it, since a process cannot freeze a group it is in. A stopper that did its work has killed this
    // anchor, so one that exits, fails to start or takes too long left the tree to end from here.
    setTimeout(endFromInside, STOP_TREE_MS);
    const stopper = spawn(process.execPath, ["-", String(process.pid)], {
      detached: true,
      // A preload named in NODE_OPTIONS can be gone with the checkout too.
      env: { ...process.env, NODE_OPTIONS: undefined },
      stdio: ["pipe", "ignore", "ignore"],
    });
    stopper.on("error", endFromInside);
    stopper.on("exit", endFromInside);
    // A stopper that ends before it read its source breaks this pipe; its exit is handled above.
    stopper.stdin.on("error", () => {});
    stopper.stdin.end(`${source}\nendGroup(Number(process.argv[2]));\n`);
  });
  const report = (message) => {
    if (process.connected) process.send(message);
  };
  let child;
  try {
    child = spawn(command, args, { shell, stdio: "inherit" });
  } catch (error) {
    report({ error: error.message, code: error.code, path: error.path });
    return;
  }
  child.on("error", (error) =>
    report({ error: error.message, code: error.code, path: error.path }),
  );
  child.on("exit", (code, signal) => report({ exit: { code, signal } }));
}

if (require.main === module) {
  const [mode, spec, ...unread] = process.argv.slice(2);
  if (mode === "anchor" && spec !== undefined && unread.length === 0) anchor(spec);
  else {
    process.stderr.write("usage: process-tree.cjs anchor <spec>\n");
    process.exitCode = 2;
  }
}

module.exports = { STOP_TREE_MS, endGroup, groupAlive, probeGroup, spawnChild, spawnTree };
