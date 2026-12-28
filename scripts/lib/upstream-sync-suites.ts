// @effect-diagnostics nodeBuiltinImport:off - A maintainer script over git and Vitest discovery.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { createCLI, createVitest } from "vite-plus/test/node";

import type { CheckedTests } from "../../.github/scripts/check-changed-receipt.cjs";
import {
  TEST_FILE,
  gitPaths,
  isChangedTestScript,
  isReferenceRepoPath,
  relativeTestPath,
  testPathResolver,
  unlessAbsent,
} from "./cached-tests.ts";
import { validateNestedVitestOptions } from "./cached-vitest-options.ts";
import { runGit } from "./scenario-labels.ts";
import { withVitestDiscoveryEnv } from "./vitest-discovery-env.ts";

/** A single-worker `apps/server` suite takes ~103 minutes; give it 120 minutes by default. */
export const SERVER_SUITE_TIMEOUT_SECONDS = "7200";
export const DEFAULT_SUITE_TIMEOUT_SECONDS = "3600";

export interface PackageSuiteCoverage {
  readonly directory: string;
  readonly covered: boolean;
  readonly passedCount: number;
  readonly skipped: ReadonlyArray<string>;
  readonly excluded: ReadonlyArray<string>;
  readonly uncovered: ReadonlyArray<string>;
  /** True when the package discovered 0 tests and its script lacks `--passWithNoTests`. */
  readonly emptySuiteFails?: true;
}

function canonicalPath(target: string): string {
  const resolved = NodePath.resolve(target);
  return unlessAbsent(() => NodeFS.realpathSync.native(resolved)) ?? resolved;
}

export function normalizePackageDirectory(directory: string, worktree?: string): string {
  const raw = directory.trim().replaceAll("\\", "/");
  if (raw === "" || raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) {
    throw new Error(`Invalid package directory: ${directory}`);
  }
  const normalized = NodePath.posix.normalize(raw).replace(/\/+$/, "");
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new Error(`Invalid package directory: ${directory}`);
  }
  if (worktree === undefined) return normalized;
  return testPathResolver(worktree)(normalized) ?? normalized;
}

function readPackageTestScript(worktree: string, directory: string): string {
  const manifestPath = NodePath.join(worktree, directory, "package.json");
  if (!NodeFS.existsSync(manifestPath)) {
    throw new Error(`upstream-sync suites: ${directory} has no package.json.`);
  }
  const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
    readonly scripts?: Record<string, unknown>;
  };
  const script = manifest.scripts?.test;
  if (typeof script !== "string" || !isChangedTestScript(script.trim())) {
    throw new Error(
      `upstream-sync suites: ${directory} has no supported vp test run script in package.json.`,
    );
  }
  return script.trim();
}

/** Discovers the exact test files a package's own Vitest configuration includes. */
export async function discoverPackageConfiguredTests(
  worktree: string,
  directory: string,
  validatedScript?: string,
): Promise<ReadonlyArray<string>> {
  const script = validatedScript ?? readPackageTestScript(worktree, directory);
  const packageArgs = script.slice("vp test run".length).trim().split(/\s+/).filter(Boolean);
  const cli = createCLI();
  validateNestedVitestOptions(packageArgs, cli);
  const { options } = cli.parse([process.execPath, "vitest", "run", ...packageArgs], {
    run: false,
  });
  if (!cli.matchedCommand) throw new Error(`Unsupported test command in ${directory}: ${script}`);
  cli.matchedCommand.checkUnknownOptions();
  cli.matchedCommand.checkOptionValue();
  if (options.exclude) {
    options.cliExclude = [options.exclude].flat();
    delete options.exclude;
  }

  const canonicalRoot = canonicalPath(worktree);
  const packageRoot = NodePath.resolve(canonicalRoot, directory);
  const previousCwd = process.cwd();
  return await withVitestDiscoveryEnv(async () => {
    process.chdir(packageRoot);
    try {
      const context = await createVitest("test", {
        ...options,
        watch: false,
        // Discovery only globs specs; keep Vitest from writing node_modules/.vitest-cache into the checkout.
        fsModuleCache: false,
      });
      try {
        const specs = await context.globTestSpecifications();
        const files = new Set<string>();
        for (const spec of specs) {
          // As the runner reports it: a linked test file is one of its own, apart from the file it links to.
          const rel = relativeTestPath(canonicalRoot, NodePath.resolve(spec.moduleId));
          if (!rel.startsWith("..") && !NodePath.isAbsolute(rel)) files.add(rel);
        }
        return [...files].toSorted();
      } finally {
        await context.close();
      }
    } finally {
      process.chdir(previousCwd);
    }
  });
}

function trackedPackageTestFiles(worktree: string, directory: string): ReadonlyArray<string> {
  const listed = runGit(worktree, ["ls-files", "-z", "--", directory]);
  if (!listed.ok) {
    throw new Error(`git ls-files -- ${directory} failed: ${listed.stderr}`);
  }
  return gitPaths(listed.stdout)
    .filter(
      (file) =>
        file !== "" &&
        TEST_FILE.test(file) &&
        !isReferenceRepoPath(file) &&
        !file.split("/").includes("node_modules"),
    )
    .toSorted();
}

interface DiscoveredPackageSuite {
  readonly directory: string;
  readonly passWithNoTests: boolean;
  readonly tracked: ReadonlyArray<string>;
  readonly configured: ReadonlyArray<string>;
}

export async function discoverPackageSuites(input: {
  readonly worktree: string;
  readonly directories: ReadonlyArray<string>;
  readonly discoverConfiguredTests?: (
    worktree: string,
    directory: string,
    validatedScript: string,
  ) => Promise<ReadonlyArray<string>> | ReadonlyArray<string>;
}): Promise<ReadonlyArray<DiscoveredPackageSuite>> {
  const discover = input.discoverConfiguredTests ?? discoverPackageConfiguredTests;
  const discovered: Array<DiscoveredPackageSuite> = [];

  for (const rawDirectory of input.directories) {
    const directory = normalizePackageDirectory(rawDirectory, input.worktree);
    const script = readPackageTestScript(input.worktree, directory);
    const passWithNoTests = script.split(/\s+/).includes("--passWithNoTests");
    const tracked = trackedPackageTestFiles(input.worktree, directory);
    const configured = [...new Set(await discover(input.worktree, directory, script))].toSorted();
    discovered.push({ directory, passWithNoTests, tracked, configured });
  }
  return discovered;
}

export function classifyPackageSuiteCoverage(
  discovered: ReadonlyArray<DiscoveredPackageSuite>,
  input: {
    readonly checkedTests: CheckedTests | undefined;
    readonly recordValid: boolean;
  },
): ReadonlyArray<PackageSuiteCoverage> {
  const passedSet = new Set(input.recordValid ? (input.checkedTests?.passed ?? []) : []);
  const skippedSet = new Set(input.recordValid ? (input.checkedTests?.skipped ?? []) : []);
  const results: Array<PackageSuiteCoverage> = [];

  for (const pkg of discovered) {
    const trackedSet = new Set(pkg.tracked);
    const configuredSet = new Set(pkg.configured);
    const emptySuiteFails = configuredSet.size === 0 && !pkg.passWithNoTests;

    const excluded: Array<string> = [];
    const passed: Array<string> = [];
    const skipped: Array<string> = [];
    const uncovered: Array<string> = [];

    for (const file of pkg.tracked) {
      if (!configuredSet.has(file)) {
        excluded.push(file);
        continue;
      }
      if (passedSet.has(file)) passed.push(file);
      else if (skippedSet.has(file)) skipped.push(file);
      else uncovered.push(file);
    }
    for (const file of pkg.configured) {
      if (trackedSet.has(file)) continue;
      if (passedSet.has(file)) passed.push(file);
      else if (skippedSet.has(file)) skipped.push(file);
      else uncovered.push(file);
    }

    uncovered.sort();
    skipped.sort();
    excluded.sort();

    results.push({
      directory: pkg.directory,
      covered: input.recordValid && uncovered.length === 0 && !emptySuiteFails,
      passedCount: passed.length,
      skipped,
      excluded,
      uncovered,
      ...(emptySuiteFails ? { emptySuiteFails: true } : {}),
    });
  }
  return results;
}
