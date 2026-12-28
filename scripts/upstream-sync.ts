// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off - A maintainer script over git.
// The weekly upstream sync's bounds; automations/upstream-sync.md says when to run each command.
// Run inside the sync worktree: begin | notes | status | land | lockfile | release print one JSON
// line; check runs check:changed and records its pass for the commit `land` pushes. begin takes
// the sync lease over main; status, check, suites and land renew it; land and release give it back.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import { vitePlusCommand } from "./check-changed-command.ts";
import { parseRollbackAllowance } from "./lib/lockfile-accounting.ts";
import {
  begin,
  changedScenarioFiles,
  checkCommand,
  keepingLease,
  land,
  lockfileCheck,
  planSuites,
  recordCheck,
  release,
  scenarioDriftCheck,
  status,
  versionCollisionCheck,
  writeReleaseNote,
} from "./lib/upstream-sync.ts";

/** Runs `vp` under the sync lease. Not spawnSync, which would hold back the lease's heartbeat until it ends. */
const runVitePlus = (vpArgs: ReadonlyArray<string>, env: NodeJS.ProcessEnv) => {
  const [bin, binArgs] = vitePlusCommand(vpArgs);
  return keepingLease(
    process.cwd(),
    () =>
      new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(bin, binArgs, { stdio: "inherit", env });
        child.once("error", reject);
        child.once("close", resolve);
      }),
    (line) => console.error(line),
  );
};

const [command = "", ...args] = process.argv.slice(2);
if (command === "lockfile") {
  const { positionals, values } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    options: { allow: { type: "string", multiple: true } },
  });
  if (positionals.length > 1) throw new Error("lockfile takes at most one merge commit.");
  const account = lockfileCheck(
    process.cwd(),
    positionals[0],
    values.allow?.map(parseRollbackAllowance),
  );
  console.log(JSON.stringify(account));
  process.exitCode = account.reverted.length > 0 || account.mismatched.length > 0 ? 1 : 0;
} else if (command === "suites") {
  if (args.length === 0 || args.some((arg) => arg.startsWith("-"))) {
    console.error("Usage: node scripts/upstream-sync.ts suites <package dir>...");
    process.exitCode = 2;
  } else {
    const plan = await planSuites(process.cwd(), args, process.env);
    const summary = {
      commit: plan.commit,
      base: plan.base,
      recordValid: plan.recordValid,
      ...(plan.invalidReason === undefined ? {} : { invalidReason: plan.invalidReason }),
      packages: plan.packages,
      toRun: plan.toRun,
    };
    if (plan.toRun.length === 0) {
      console.log(JSON.stringify({ ...summary, ran: [] }));
      process.exitCode = 0;
    } else {
      console.error(
        `upstream-sync suites: running ${plan.toRun.join(", ")} (timeout ${plan.env.CHECK_CHANGED_TIMEOUT}s)` +
          (plan.invalidReason ? `: ${plan.invalidReason}` : ""),
      );
      const exitStatus = await runVitePlus(plan.args, plan.env);
      console.log(JSON.stringify({ ...summary, ran: plan.toRun, exitCode: exitStatus ?? 1 }));
      process.exitCode = exitStatus ?? 1;
    }
  }
} else {
  // No other command takes an argument: one it would not read, such as a mistyped flag, must not start a merge or a push.
  if (
    !["begin", "notes", "status", "land", "check", "release", "scenarios"].includes(command) ||
    args.length > 0
  ) {
    console.error(
      "Usage: node scripts/upstream-sync.ts begin | notes | status | land | lockfile [<merge commit>] [--allow <rollback JSON>]... | check | suites <package dir>... | scenarios | release",
    );
    process.exitCode = 2;
  } else if (command === "check") {
    const { args: checkArgs, env, covers } = checkCommand(process.cwd(), process.env);
    const failed = [scenarioDriftCheck(process.cwd()), versionCollisionCheck(process.cwd())].filter(
      (result) => !result.ok,
    );
    if (failed.length > 0) {
      console.error(failed.map((result) => result.output).join("\n\n"));
      process.exitCode = 1;
    } else {
      const exitStatus = await runVitePlus(checkArgs, env);
      if (exitStatus === 0) recordCheck(process.cwd(), covers);
      process.exitCode = exitStatus ?? 1;
    }
  } else {
    const now = new Date();
    const result =
      command === "begin"
        ? begin(process.cwd(), now)
        : command === "notes"
          ? writeReleaseNote(process.cwd(), now)
          : command === "status"
            ? status(process.cwd(), now)
            : command === "release"
              ? release(process.cwd())
              : command === "scenarios"
                ? changedScenarioFiles(process.cwd())
                : await land(process.cwd(), now);
    console.log(JSON.stringify(result));
    if ("releaseConfirmed" in result && result.releaseConfirmed === false) process.exitCode = 1;
  }
}
