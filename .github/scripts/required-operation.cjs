const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const exclusive = { flag: "wx", mode: 0o600, flush: true };

// Outside a watched command there is no command_runs row. The server acknowledges each
// slot only after checking the ledger, even if the CLI returned zero or lost its reply.
function enqueue(input) {
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  const directory = path.join(home, "userdata", "gate-reports");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (let slot = 0; slot < 256; slot++) {
    try {
      fs.writeFileSync(path.join(directory, slot + ".json"), input, exclusive);
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  fs.writeFileSync(path.join(directory, "overflow"), "", exclusive);
  throw new Error("Gate report queue is full.");
}

function deliver(input, send) {
  const shim = process.env.T3CODE_CLI_PATH;
  const cli = shim && path.isAbsolute(shim) ? shim : "t3";
  const options = { input, stdio: ["pipe", "ignore", "ignore"], timeout: 8000 };
  // Windows cannot exec a .cmd shim. No path or report bytes become shell source.
  if (os.platform() === "win32" && (cli === "t3" || /\.(?:cmd|bat)$/i.test(cli))) {
    const shell = path.join(
      process.env.SystemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    return send(
      shell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::In.ReadToEnd() | & $env:T3_GATE_CLI report-failure; exit $LASTEXITCODE",
      ],
      { ...options, env: { ...process.env, T3_GATE_CLI: cli } },
    );
  }
  return send(cli, ["report-failure"], options);
}

// Keep the original gate result even when a host has not installed the ledger migration yet.
function reportRequiredOutcome(
  stage,
  exitCode,
  send = spawnSync,
  { outcome, insideLanding = false } = {},
) {
  // A rebased landing reports from its relaunch; an orphaned one was given up by a starter that no longer reads it.
  if (exitCode === 0 || outcome === "rebased" || outcome === "orphaned" || insideLanding) return;
  const command = stage === "landing" && process.env.T3CODE_COMMAND_ATTEMPT;
  const tracked = command && /^[0-9a-f]{64}$/.test(command);
  // The caller reads both on the spot. A tracked command still needs its report: the runner records one without it.
  if ((outcome === "conflict" || outcome === "usage") && !tracked) return;
  const report = {
    attemptId: tracked
      ? (outcome === "conflict" ? "landing-conflict:" : "landing:") + command
      : randomUUID(),
    producer: "codeship_gate",
    stage,
    class: outcome === "conflict" ? "cancelled" : "required_operation_failed",
    code: "exit_" + exitCode,
    occurredAt: new Date().toISOString(),
  };
  const input = JSON.stringify(report);
  const target = tracked && process.env.T3CODE_GATE_REPORT;
  try {
    if (target && path.isAbsolute(target)) {
      // The command directory survives server restarts. Its runner commits the report
      // and the terminal result together, independently of PATH and the installed CLI.
      fs.writeFileSync(target, input, exclusive);
      return;
    }
    enqueue(input);
  } catch {
    process.stderr.write("Could not save the pending local gate report.\n");
  }
  try {
    if (deliver(input, send).status === 0) return;
  } catch {
    // A thrown launch error and a failed exit have the same delivery status.
  }
  process.stderr.write("Could not record the local gate failure immediately.\n");
}

module.exports = { reportRequiredOutcome };
if (require.main === module) {
  const [stage, status] = process.argv.slice(2);
  if (
    process.argv.length !== 4 ||
    stage !== "pre_push" ||
    !/^(?:0|[1-9]\d{0,2})$/.test(status) ||
    Number(status) > 255
  ) {
    console.error("usage: required-operation.cjs pre_push <exit-code>");
    process.exitCode = 2;
  } else {
    reportRequiredOutcome(stage, Number(status), spawnSync, {
      insideLanding: Boolean(process.env.T3_LANDING_TURN),
    });
  }
}
