// Answers for the scheduled comparison of cached passes with uncached runs (automations/cache-audit.md).
// `due` is its run condition and starts in a checkout that may have no install, so only the commands that change an
// audit load packages.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off
import * as NodeChildProcess from "node:child_process";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-limits.cjs";
import {
  auditAlerts,
  auditDirectory,
  auditDue,
  type CacheAudit,
  readCacheAudit,
  startCacheAudit,
  whyUncached,
} from "./lib/cache-audit.ts";
import { parseCommandLine } from "./lib/command-line.ts";

const USAGE =
  "Usage: node scripts/cache-audit.ts due | status | filed <title>... | resume <check>... | recover [none | <check>...]";
/** What `recover` takes when no check was suspended. */
const NONE = "none";
/** Tells CodeShip's scheduler to skip this run. */
const SKIP_EXIT_CODE = 10;

const git = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
    ...GIT_CALL_LIMITS,
  });

const directory = () =>
  auditDirectory(git("rev-parse", "--path-format=absolute", "--git-common-dir").trim());

function due() {
  try {
    // The first question starts the count of the silence, also where no comparison ever gets to run.
    startCacheAudit(directory(), new Date().toISOString());
  } catch (error) {
    console.error(`The silence of the comparison is not counted yet: ${String(error)}`);
  }
  const recorded = readCacheAudit(directory());
  if (auditDue(recorded, Date.now())) {
    console.log("An uncached comparison is due.");
    return;
  }
  console.log(`The last clean comparison started at ${recorded.audit?.cleanAt}.`);
  process.exitCode = SKIP_EXIT_CODE;
}

/** What step 2 of automations/cache-audit.md files. */
function printUnfiled({ unfiled }: Pick<CacheAudit, "unfiled">) {
  for (const [title, { since, commit, record }] of Object.entries(unfiled)) {
    console.log(
      `TO FILE: ${title} (found at ${commit.slice(0, 12)}, ${since}; recorded as: ${record})`,
    );
  }
}

function status() {
  const recorded = readCacheAudit(directory());
  console.log(JSON.stringify(recorded.audit ?? {}, undefined, 2));
  const now = Date.now();
  const uncached = whyUncached(recorded, now);
  if (uncached !== undefined) console.log(uncached);
  for (const alert of auditAlerts(recorded, now)) console.log(alert);
  if (recorded.audit !== undefined) printUnfiled(recorded.audit);
}

// Loaded on demand, so that the other commands answer without an install.
const loadUpdates = () =>
  Promise.all([import("effect/Effect"), import("./lib/compare-cached-passes.ts")]);

async function resume(checks: ReadonlyArray<string>) {
  const [Effect, { resumeCaching }] = await loadUpdates();
  await Effect.runPromise(resumeCaching(directory(), checks));
  console.log(`Cached again: ${checks.join(", ")}.`);
}

async function filed(titles: ReadonlyArray<string>) {
  const [Effect, { markFiled }] = await loadUpdates();
  await Effect.runPromise(markFiled(directory(), titles));
  console.log(`Filed: ${titles.join(", ")}.`);
}

async function recover(named: ReadonlyArray<string>) {
  const [Effect, { recoverCacheAudit }] = await loadUpdates();
  const { audit, replaced } = await Effect.runPromise(
    recoverCacheAudit(
      directory(),
      named.length === 0 ? undefined : named.filter((check) => check !== NONE),
    ),
  );
  const suspended = Object.keys(audit.suspended).join(", ") || "none";
  console.log(
    `Replaced the cache audit. Suspended: ${suspended}. The file it replaced is ${replaced}.`,
  );
  printUnfiled(audit);
}

async function main() {
  const { positionals } = parseCommandLine({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {},
  });
  const [command, ...checks] = positionals;
  if (command === "filed" && checks.length > 0) return filed(checks);
  if (command === "due" && checks.length === 0) return due();
  if (command === "status" && checks.length === 0) return status();
  if (command === "resume" && checks.length > 0) return resume(checks);
  if (command === "recover" && (checks.length < 2 || !checks.includes(NONE))) {
    return recover(checks);
  }
  throw new Error(USAGE);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
