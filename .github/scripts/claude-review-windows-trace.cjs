const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const prefix = "t3-orchestrator-v2-restricted-claude-review-";
const active = new Map();
const spawn = childProcess.ChildProcess.prototype.spawn;
childProcess.ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, options);
  if (options.cwd?.includes(prefix)) {
    const child = { pid: this.pid, executable: path.basename(options.file), cwd: options.cwd };
    active.set(this, child);
    this.once("exit", () => active.delete(this));
    this.once("error", () => active.delete(this));
  }
  return result;
};

const rm = fs.rm;
fs.rm = function (directory, options, callback) {
  if (typeof directory !== "string" || !path.basename(directory).startsWith(prefix)) {
    return rm.apply(this, arguments);
  }
  console.info("[review trace] removing", directory, [...active.values()]);
  return rm.call(this, directory, options, (error) => {
    if (error) {
      console.info("[review trace] rm", error.code, directory, [...active.values()]);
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
