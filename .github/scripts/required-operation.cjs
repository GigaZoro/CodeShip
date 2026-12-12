const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");

// Keep the original gate result even when a host has not installed the ledger migration yet.
function reportRequiredOutcome(
  stage,
  exitCode,
  send = spawnSync,
  { outcome, insideLanding = false } = {},
) {
  if (
    exitCode === 0 ||
    outcome === "conflict" ||
    outcome === "rebased" ||
    outcome === "remote-owned" ||
    insideLanding
  )
    return;
  const report = {
    attemptId: randomUUID(),
    producer: "codeship_gate",
    stage,
    class: "required_operation_failed",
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
if (require.main === module)
  reportRequiredOutcome(process.argv[2], Number(process.argv[3]), spawnSync, {
    insideLanding: process.argv[2] === "pre_push" && Boolean(process.env.T3_LANDING_TURN),
  });
