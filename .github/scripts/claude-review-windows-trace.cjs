const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const prefix = "t3-orchestrator-v2-restricted-claude-review-";
const active = new Map();
const processTrace = process.env.REVIEW_PROCESS_TRACE;
const record = (event, child) => {
  if (processTrace) {
    fs.appendFileSync(processTrace, JSON.stringify({ event, time: Date.now(), ...child }) + "\n");
  }
};
const spawn = childProcess.ChildProcess.prototype.spawn;
childProcess.ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, options);
  if (options.cwd?.includes(prefix)) {
    const child = { pid: this.pid, executable: path.basename(options.file), cwd: options.cwd };
    active.set(this, child);
    record("spawn", child);
    this.once("exit", () => {
      active.delete(this);
      record("exit", child);
    });
    this.once("error", () => {
      active.delete(this);
      record("error", child);
    });
  }
  return result;
};

const rm = fs.rm;
fs.rm = function (directory, options, callback) {
  if (typeof directory !== "string" || !path.basename(directory).startsWith(prefix)) {
    return rm.apply(this, arguments);
  }
  const started = Date.now();
  console.info("[review trace] removing", directory, [...active.values()]);
  return rm.call(this, directory, options, (error) => {
    if (processTrace && fs.existsSync(processTrace)) {
      const match = directory.toLowerCase();
      const matching = fs
        .readFileSync(processTrace, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.endsWith("}"))
        .map((line) => JSON.parse(line))
        .filter((child) => child.cwd.toLowerCase().startsWith(match));
      const pending = new Map();
      for (const child of matching) {
        if (child.time > started) continue;
        if (child.event === "spawn") pending.set(child.pid, child);
        else pending.delete(child.pid);
      }
      if (pending.size || error) {
        console.info("[review trace] process events at removal", started, JSON.stringify(matching));
      }
    }
    if (error) {
      console.info("[review trace] rm", Date.now(), error.code, directory, [...active.values()]);
      if (process.env.REVIEW_HANDLE_TOOL) {
        const handles = childProcess.spawnSync(
          process.env.REVIEW_HANDLE_TOOL,
          ["-nobanner", "-a", directory],
          { encoding: "utf8", timeout: 5000 },
        );
        console.info("[review trace] handles", handles.stdout, handles.stderr);
      }
    }
    callback(error);
  });
};
require("node:module").syncBuiltinESMExports();
