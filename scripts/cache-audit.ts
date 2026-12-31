// Answers for the scheduled comparison of cached passes with uncached runs (automations/cache-audit.md).
// `due` is its run condition and starts in a checkout that may have no install, so only `resume` loads packages.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-limits.cjs";
import {
  cacheTrust,
  cleanAge,
  DUE_MS,
  readCacheAudit,
  updateCacheAudit,
} from "./lib/cache-audit.ts";
import { parseCommandLine } from "./lib/command-line.ts";

const USAGE = "Usage: node scripts/cache-audit.ts due | status | resume <check>...";
/** Tells CodeShip's scheduler to skip this run. */
const SKIP_EXIT_CODE = 10;

const git = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
    ...GIT_CALL_LIMITS,
  });

const auditDirectory = () =>
  NodePath.join(
    git("rev-parse", "--path-format=absolute", "--git-common-dir").trim(),
    "t3-check-changed",
  );

function due() {
  const audit = readCacheAudit(auditDirectory());
  const age = cleanAge(audit, Date.now());
  if (audit.unreadable === undefined && age !== undefined && age <= DUE_MS) {
    console.log(`The last clean comparison started at ${audit.cleanAt}.`);
    process.exitCode = SKIP_EXIT_CODE;
    return;
  }
  console.log("An uncached comparison is due.");
}

function status() {
  const audit = readCacheAudit(auditDirectory());
  console.log(JSON.stringify(audit, undefined, 2));
  for (const line of cacheTrust(audit, Date.now()).lines) console.log(line);
}

/** Lets runs cache these checks again, once no pass recorded before the fix is left to replay. */
async function resume(checks: ReadonlyArray<string>) {
  const directory = auditDirectory();
  const { suspended } = readCacheAudit(directory);
  const unknown = checks.filter((check) => !Object.hasOwn(suspended, check));
  if (unknown.length > 0) {
    throw new Error(
      `Not suspended: ${unknown.join(", ")}. Suspended: ${Object.keys(suspended).join(", ") || "none"}.`,
    );
  }
  const [Effect, { listedCheckouts, wipeRecords }] = await Promise.all([
    import("effect/Effect"),
    import("./lib/cache-records.ts"),
  ]);
  const checkouts = listedCheckouts(git("worktree", "list", "--porcelain", "-z"));
  const failures = await Effect.runPromise(wipeRecords(directory, checkouts, checks));
  if (failures.length > 0) {
    throw new Error(`Still suspended, since passes could not be removed: ${failures.join("; ")}`);
  }
  updateCacheAudit(directory, (audit) => ({
    ...audit,
    suspended: Object.fromEntries(
      Object.entries(audit.suspended).filter(([check]) => !checks.includes(check)),
    ),
  }));
  console.log(`Cached again: ${checks.join(", ")}.`);
}

async function main() {
  const { positionals } = parseCommandLine({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {},
  });
  const [command, ...checks] = positionals;
  if (command === "due" && checks.length === 0) return due();
  if (command === "status" && checks.length === 0) return status();
  if (command === "resume" && checks.length > 0) return resume(checks);
  throw new Error(USAGE);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
