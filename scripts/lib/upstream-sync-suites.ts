// @effect-diagnostics nodeBuiltinImport:off - A maintainer script over git and Vitest discovery.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { createCLI, createVitest } from "vite-plus/test/node";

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

export interface CheckedTestCoverage {
  /** Repo-relative POSIX paths of test files that ran and passed in step 7a. */
  readonly passed: ReadonlyArray<string>;
  /** Repo-relative POSIX paths of test files whose tests were all skipped on this host in step 7a. */
  readonly skipped: ReadonlyArray<string>;
}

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

// Strip ANSI CSI and OSC escape sequences so piped and TTY Vitest logs parse identically.
const ANSI_ESCAPE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const STEP_HEADER = /^> vp (.+?) {2}(pass|FAIL|TIMEOUT|STOPPED)\b/;
const TEST_STEP_PASS = /^> vp test \(\d+ files?\) {2}pass\b/;
const SUMMARY_BOUNDARY =
  /^(?:check:changed summary|Checks passed with the previous run's summary\.)$/;
const GROUP_LAUNCH =
  /^(?:~(?:[/\\]([^\s$]+))?)?\$\s+.*run-cached-test-group\.ts['"]?\s+(?:--allow-excluded\s+)?(.+?)\s+--(?:\s|$)/;
const CACHE_HIT_REPLAY = /\bcache hit,\s*replaying\b/i;
const VITEST_RUN_HEADER = /^\s*RUN\s+v\d+\S*\s+(.+?)\s*$/;
const VITEST_RUN_END = /^\s*(?:Test Files\s+|No test files found\b)/;
// Matches Vitest's `getModuleLog` (` ${getEntityPrefix} ${task.name} (${counts})...`), which always
// starts with a single leading space (indented describe/test lines carry >= 3 leading spaces).
const VITEST_MODULE_LINE =
  /^ ([✓√↓-]) (.+?) \((\d+) tests?(?: \| (\d+) failed)?(?: \| (\d+) skipped)?(?: \| (\d+) todo)?\)/;
// Matches Vitest's `formatProjectName`: `|project| ` without color or ` project  ` with color
// (where `getEntityPrefix` adds one space before `formatProjectName`'s `" " + name + " "` and
// `getModuleLog` adds one space after). Project names can contain spaces, e.g. `browser (chromium)`.
const NON_COLOR_PROJECT_BADGE = /^\|[^|]+\|\s+/;
const COLOR_PROJECT_BADGE = /^\s+.+?\s{2,}/;
const TYPECHECK_BADGE = /^TS\s{2,}/;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "");
}

function normalizePosixDir(input: string): string {
  const raw = input.trim().replaceAll("\\", "/");
  if (raw === "" || raw === ".") return "";
  const normalized = NodePath.posix.normalize(raw).replace(/\/+$/, "");
  return normalized === "." ? "" : normalized;
}

function parseShellTokens(segment: string): Array<string> {
  const tokens: Array<string> = [];
  let index = 0;
  while (index < segment.length) {
    while (index < segment.length && /\s/.test(segment[index]!)) index += 1;
    if (index >= segment.length) break;
    let token = "";
    while (index < segment.length && !/\s/.test(segment[index]!)) {
      const ch = segment[index]!;
      if (ch === "'") {
        index += 1;
        while (index < segment.length && segment[index] !== "'") {
          token += segment[index]!;
          index += 1;
        }
        if (segment[index] === "'") index += 1;
      } else if (ch === '"') {
        index += 1;
        while (index < segment.length && segment[index] !== '"') {
          if (segment[index] === "\\" && index + 1 < segment.length) {
            index += 1;
          }
          token += segment[index]!;
          index += 1;
        }
        if (segment[index] === '"') index += 1;
      } else if (ch === "\\" && index + 1 < segment.length) {
        index += 1;
        token += segment[index]!;
        index += 1;
      } else {
        token += ch;
        index += 1;
      }
    }
    if (token !== "") tokens.push(token);
  }
  return tokens;
}

/** Resolves a path relative to `directory` inside the worktree, rejecting escapes above repo root. */
function resolveInsideWorktree(directory: string, candidate: string): string | null {
  const normalized = candidate.replaceAll("\\", "/").trim();
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return null;
  const joined = NodePath.posix.normalize(
    directory === "" ? normalized : `${directory}/${normalized}`,
  );
  if (joined === "." || joined === ".." || joined.startsWith("../")) return null;
  return joined;
}

function canonicalPath(target: string): string {
  const resolved = NodePath.resolve(target);
  return unlessAbsent(() => NodeFS.realpathSync.native(resolved)) ?? resolved;
}

function worktreeRoots(worktree: string): ReadonlyArray<string> {
  const resolved = NodePath.resolve(worktree);
  const real = canonicalPath(resolved);
  return real !== resolved ? [resolved, real] : [resolved];
}

function comparablePath(value: string): string {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- maintainer script outside Effect.
  return process.platform === "win32" || process.platform === "darwin"
    ? value.toLowerCase()
    : value;
}

function relativeToWorktree(roots: ReadonlyArray<string>, runDir: string): string | null {
  const cleaned = runDir.trim();
  for (const root of roots) {
    const rel = NodePath.relative(root, cleaned);
    if (rel === "") return "";
    if (!rel.startsWith("..") && !NodePath.isAbsolute(rel)) {
      return rel.split(NodePath.sep).join("/");
    }
    const normRoot = comparablePath(root.replaceAll("\\", "/").replace(/\/+$/, ""));
    const normRun = comparablePath(cleaned.replaceAll("\\", "/").replace(/\/+$/, ""));
    if (normRun === normRoot) return "";
    if (normRun.startsWith(`${normRoot}/`)) {
      return cleaned
        .replaceAll("\\", "/")
        .replace(/\/+$/, "")
        .slice(normRoot.length + 1);
    }
  }
  return null;
}

/**
 * Matches a replayed Vitest `RUN` directory from another checkout against a workspace package dir.
 * Requires an absolute path so relative fixture noise never matches, and checks the trailing
 * `/<pkgDir>` segment for non-root packages.
 */
function replayedRunMatchesDir(runDir: string, pkgDir: string): boolean {
  const normalized = runDir.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized)) return false;
  if (pkgDir === "") return true;
  return comparablePath(normalized).endsWith(`/${comparablePath(pkgDir)}`);
}

function stripVitestModuleBadges(middle: string): {
  readonly filePath: string;
  readonly hasProjectBadge: boolean;
} {
  let rest = middle;
  let hasProjectBadge = false;
  if (NON_COLOR_PROJECT_BADGE.test(rest)) {
    rest = rest.replace(NON_COLOR_PROJECT_BADGE, "");
    hasProjectBadge = true;
  } else if (COLOR_PROJECT_BADGE.test(rest)) {
    rest = rest.replace(COLOR_PROJECT_BADGE, "");
    hasProjectBadge = true;
  }
  rest = rest.replace(TYPECHECK_BADGE, "");
  return { filePath: rest.trim(), hasProjectBadge };
}

function resolveReportedModulePath(
  currentDir: string,
  rawFilePath: string,
  hasProjectBadge: boolean,
): string | null {
  const direct = resolveInsideWorktree(currentDir, rawFilePath);
  if (direct !== null) return direct;
  // When root Vitest delegates to a nested workspace project whose `include` reaches outside its
  // package folder (e.g. `@t3tools/desktop` running `../../native/kde-snap-shot/src/*.test.ts`),
  // Vitest prints the path relative to that nested project even though `RUN` reports the repo root.
  if (currentDir === "" && hasProjectBadge) {
    const stripped = rawFilePath.replaceAll("\\", "/").replace(/^(?:\.\.\/)+/, "");
    return resolveInsideWorktree("", stripped);
  }
  return null;
}

/**
 * Streams step 7a output and extracts passed/skipped test files scoped strictly to this run's
 * `run-cached-test-group.ts` tasks, supporting cross-worktree cache replays while rejecting nested fixtures.
 */
export function createCheckCoverageCollector(worktree: string) {
  const roots = worktreeRoots(worktree);
  const requestedByDir = new Map<string, Set<string>>();
  const replayedFilesByDir = new Map<string, Set<string>>();
  const remainingReplayedByDir = new Map<string, Set<string>>();
  const passed = new Set<string>();
  const skipped = new Set<string>();
  let sawStepHeader = false;
  let inTestStep = false;
  let lastLaunch: {
    readonly dir: string;
    readonly files: ReadonlySet<string>;
    replayed: boolean;
  } | null = null;
  let currentBlock: { readonly dir: string; readonly allowedFiles: ReadonlySet<string> } | null =
    null;
  let foreignRunDepth = 0;
  let remainder = "";

  function recordReplayedLaunch(dir: string, files: ReadonlySet<string>): void {
    const all = replayedFilesByDir.get(dir) ?? new Set<string>();
    const remaining = remainingReplayedByDir.get(dir) ?? new Set<string>();
    for (const file of files) {
      all.add(file);
      if (!passed.has(file) && !skipped.has(file)) remaining.add(file);
    }
    replayedFilesByDir.set(dir, all);
    remainingReplayedByDir.set(dir, remaining);
  }

  function matchReplayedRun(runDir: string): {
    readonly dir: string;
    readonly allowedFiles: ReadonlySet<string>;
  } | null {
    // Sort longest package dir first so specific packages match before the root (`""`) fallback
    // regardless of launch or output ordering, matching only dirs with unobserved replayed files.
    const candidates = [...remainingReplayedByDir.entries()]
      .filter(([, remaining]) => remaining.size > 0)
      .map(([dir]) => dir)
      .toSorted((a, b) => b.length - a.length);
    for (const dir of candidates) {
      if (replayedRunMatchesDir(runDir, dir)) {
        return { dir, allowedFiles: replayedFilesByDir.get(dir)! };
      }
    }
    return null;
  }

  function processLine(rawLine: string): void {
    const line = stripAnsi(rawLine).replace(/\r$/, "");
    // While inside an active Vitest RUN block (or nested fixture RUN), outer step/launch/summary
    // markers cannot occur in real check:changed output; any such line is fixture output and must
    // be ignored so nested runs cannot reset block state or inject coverage.
    const nestedRun = currentBlock !== null || foreignRunDepth > 0;
    if (!nestedRun) {
      if (SUMMARY_BOUNDARY.test(line)) {
        inTestStep = false;
        lastLaunch = null;
        return;
      }
      const stepMatch = STEP_HEADER.exec(line);
      if (stepMatch) {
        if (!sawStepHeader) {
          // Drop anything parsed before the first `> vp ` step header (e.g. non-test preflight logs).
          sawStepHeader = true;
          requestedByDir.clear();
          replayedFilesByDir.clear();
          remainingReplayedByDir.clear();
          passed.clear();
          skipped.clear();
        }
        inTestStep = TEST_STEP_PASS.test(line);
        lastLaunch = null;
        return;
      }
      if (sawStepHeader && !inTestStep) return;

      const launchMatch = GROUP_LAUNCH.exec(line);
      if (launchMatch) {
        const dir = normalizePosixDir(launchMatch[1] ?? "");
        const taskFiles = new Set<string>();
        const dirFiles = requestedByDir.get(dir) ?? new Set<string>();
        for (const token of parseShellTokens(launchMatch[2] ?? "")) {
          const resolved = resolveInsideWorktree(dir, token);
          if (resolved !== null) {
            taskFiles.add(resolved);
            dirFiles.add(resolved);
          }
        }
        requestedByDir.set(dir, dirFiles);
        const replayed = CACHE_HIT_REPLAY.test(line);
        if (replayed) recordReplayedLaunch(dir, taskFiles);
        lastLaunch = { dir, files: taskFiles, replayed };
        return;
      }

      if (lastLaunch !== null && !lastLaunch.replayed && CACHE_HIT_REPLAY.test(line)) {
        lastLaunch.replayed = true;
        recordReplayedLaunch(lastLaunch.dir, lastLaunch.files);
        return;
      }
    }

    const runMatch = VITEST_RUN_HEADER.exec(line);
    if (runMatch) {
      if (nestedRun) {
        foreignRunDepth += 1;
        return;
      }
      const runDir = runMatch[1]!;
      const inWorktree = relativeToWorktree(roots, runDir);
      if (inWorktree !== null) {
        const allowedFiles = requestedByDir.get(inWorktree);
        if (allowedFiles !== undefined) {
          currentBlock = { dir: inWorktree, allowedFiles };
        } else {
          foreignRunDepth = 1;
        }
        return;
      }
      const replayedBlock = matchReplayedRun(runDir);
      if (replayedBlock !== null) {
        currentBlock = replayedBlock;
      } else {
        foreignRunDepth = 1;
      }
      return;
    }

    if (VITEST_RUN_END.test(line)) {
      if (foreignRunDepth > 0) foreignRunDepth -= 1;
      else currentBlock = null;
      return;
    }
    if (foreignRunDepth > 0 || currentBlock === null) return;

    const moduleMatch = VITEST_MODULE_LINE.exec(line);
    if (!moduleMatch) return;
    const symbol = moduleMatch[1]!;
    const totalTests = Number(moduleMatch[3]);
    const failedTests = moduleMatch[4] === undefined ? 0 : Number(moduleMatch[4]);
    const skippedTests = moduleMatch[5] === undefined ? 0 : Number(moduleMatch[5]);
    if (failedTests > 0) return;

    const { filePath, hasProjectBadge } = stripVitestModuleBadges(moduleMatch[2]!);
    const resolved = resolveReportedModulePath(currentBlock.dir, filePath, hasProjectBadge);
    if (resolved === null || !currentBlock.allowedFiles.has(resolved)) return;

    remainingReplayedByDir.get(currentBlock.dir)?.delete(resolved);
    const isSkipped =
      symbol === "↓" || symbol === "-" || totalTests === 0 || skippedTests === totalTests;
    if (isSkipped) {
      if (!passed.has(resolved)) skipped.add(resolved);
    } else {
      skipped.delete(resolved);
      passed.add(resolved);
    }
  }

  return {
    push(chunk: string): void {
      const text = remainder + chunk;
      const lines = text.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    },
    finish(): CheckedTestCoverage {
      if (remainder !== "") {
        processLine(remainder);
        remainder = "";
      }
      return {
        passed: [...passed].toSorted(),
        skipped: [...skipped].toSorted(),
      };
    },
  };
}

export function parseCheckTestCoverage(worktree: string, output: string): CheckedTestCoverage {
  const collector = createCheckCoverageCollector(worktree);
  collector.push(output);
  return collector.finish();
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

export function readPackageTestScript(worktree: string, directory: string): string {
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
          const rel = relativeTestPath(canonicalRoot, canonicalPath(spec.moduleId));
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

export function trackedPackageTestFiles(
  worktree: string,
  directory: string,
): ReadonlyArray<string> {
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

export interface DiscoveredPackageSuite {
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
    readonly coverage: CheckedTestCoverage | undefined;
    readonly recordValid: boolean;
  },
): ReadonlyArray<PackageSuiteCoverage> {
  const passedSet = new Set(input.recordValid ? (input.coverage?.passed ?? []) : []);
  const skippedSet = new Set(input.recordValid ? (input.coverage?.skipped ?? []) : []);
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
