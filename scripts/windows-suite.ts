// @effect-diagnostics nodeBuiltinImport:off - Starts the suite's own test commands, each with its output as it comes.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { localVitePlusCommand } from "./check-changed-command.ts";

type SuiteCommand = readonly [folder: string, program: "vp" | "node", ...args: Array<string>];

const ROOT = NodePath.resolve(import.meta.dirname, "..");
// Too slow to share a job with the other packages.
const OWN_JOBS = new Set(["apps/server", "apps/web", "scripts"]);

/**
 * What each job of the matrix in windows-suite-fork.yml runs. A new package joins the first one.
 * One command for each package: `vp run` over all of them stops the others once one fails.
 */
export const SUITE_PARTS = new Map<string, ReadonlyArray<SuiteCommand>>([
  [
    "Other packages",
    readWorkspace()
      .filter(({ dir, hasTest }) => hasTest && !OWN_JOBS.has(dir))
      .map(({ dir }) => [dir, "vp", "run", "test"]),
  ],
  [
    "Scripts",
    [
      ["scripts", "vp", "run", "test"],
      ["scripts", "vp", "run", "prove:family-release"],
    ],
  ],
  [
    "Workflow scripts",
    [
      [".", "vp", "test", "run", "--project", "root", "integration/"],
      // Vitest cannot run node:test files.
      [".", "node", "--test", ".github/scripts/*.test.cjs"],
    ],
  ],
]);

/** Runs every command, also after one that failed, so that one run shows every failure. */
export function runCommands(commands: ReadonlyArray<SuiteCommand>): void {
  const failed = commands.filter(([folder, program, ...args]) => {
    const [file, argv] = program === "vp" ? localVitePlusCommand(args) : [process.execPath, args];
    const cwd = NodePath.join(ROOT, folder);
    return NodeChildProcess.spawnSync(file, argv, { cwd, stdio: "inherit" }).status !== 0;
  });
  if (failed.length > 0)
    throw new Error(
      `Failed: ${failed.map(([folder, ...command]) => `${command.join(" ")} (in ${folder})`).join(", ")}`,
    );
}

if (import.meta.main) {
  const [part = "", ...unread] = process.argv.slice(2);
  const commands = unread.length === 0 ? SUITE_PARTS.get(part) : undefined;
  if (!commands) throw new Error(`Usage: windows-suite.ts ${[...SUITE_PARTS.keys()].join(" | ")}`);
  runCommands(commands);
}
