// Answers for the scheduled comparison of cached passes with uncached runs (automations/cache-audit.md).
// `due` is its run condition and starts in a checkout that may have no install, so only `resume` loads packages.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-limits.cjs";
import { auditDue, cacheTrust, readCacheAudit } from "./lib/cache-audit.ts";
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
  const recorded = readCacheAudit(auditDirectory());
  if (auditDue(recorded, Date.now())) {
    console.log("An uncached comparison is due.");
    return;
  }
  console.log(`The last clean comparison started at ${recorded.audit?.cleanAt}.`);
  process.exitCode = SKIP_EXIT_CODE;
}

function status() {
  const recorded = readCacheAudit(auditDirectory());
  console.log(JSON.stringify(recorded.audit ?? {}, undefined, 2));
  for (const line of cacheTrust(recorded, Date.now()).lines) console.log(line);
}

async function resume(checks: ReadonlyArray<string>) {
  const directory = auditDirectory();
  // Loaded here, so that the other commands answer without an install.
  const [Effect, { listedCheckouts, wipeRecords }, { resumeCaching }] = await Promise.all([
    import("effect/Effect"),
    import("./lib/cache-records.ts"),
    import("./lib/compare-cached-passes.ts"),
  ]);
  const checkouts = listedCheckouts(git("worktree", "list", "--porcelain", "-z"));
  await Effect.runPromise(
    resumeCaching(directory, checks, wipeRecords(directory, checkouts, checks)),
  );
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
