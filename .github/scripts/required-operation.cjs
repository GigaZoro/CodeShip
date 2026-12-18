const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");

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
  if (outcome === "conflict" && !tracked) return;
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
  const sent = send("t3", ["report-failure"], {
    input: JSON.stringify(report),
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 8000,
  });
  if (sent.status !== 0) process.stderr.write("Could not record the local gate failure.\n");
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
