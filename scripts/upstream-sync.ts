// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off - A maintainer script over git.
// The weekly upstream sync's bounds; automations/upstream-sync.md says when to run each command.
// Run inside the sync worktree: begin | notes | status | land | release print one JSON line; check
// runs check:changed and records its pass for the commit `land` pushes. begin takes the sync lease
// over main; status, check and land renew it; land and release give it back.
import * as NodeChildProcess from "node:child_process";
import {
  begin,
  checkCommand,
  keepingLease,
  land,
  recordCheck,
  release,
  status,
  writeReleaseNote,
} from "./lib/upstream-sync.ts";

const [command = "", ...unread] = process.argv.slice(2);
// No command takes an argument: one it would not read, such as a mistyped flag, must not start a merge or a push.
if (
  !["begin", "notes", "status", "land", "check", "release"].includes(command) ||
  unread.length > 0
) {
  console.error(
    "Usage: node scripts/upstream-sync.ts begin | notes | status | land | check | release",
  );
  process.exit(2);
}
const now = new Date();
if (command === "check") {
  const { args, env, covers } = checkCommand(process.cwd(), process.env);
  // Not spawnSync, which would hold back the lease's heartbeat until the check ends.
  const exitStatus = await keepingLease(
    process.cwd(),
    () =>
      new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn("vp", args, { stdio: "inherit", env });
        child.once("error", reject);
        child.once("close", resolve);
      }),
    (text) => console.error(text),
  );
  if (exitStatus === 0) recordCheck(process.cwd(), covers);
  process.exit(exitStatus ?? 1);
}
const result =
  command === "begin"
    ? begin(process.cwd(), now)
    : command === "notes"
      ? writeReleaseNote(process.cwd(), now)
      : command === "status"
        ? status(process.cwd(), now)
        : command === "release"
          ? release(process.cwd())
          : await land(process.cwd(), now);
console.log(JSON.stringify(result));
if ("releaseConfirmed" in result && result.releaseConfirmed === false) process.exitCode = 1;
