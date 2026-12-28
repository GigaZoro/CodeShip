// @effect-diagnostics nodeBuiltinImport:off - the standalone runner uses Vitest's Node API.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  createCLI,
  startVitest,
  type Reporter,
  type TestCase,
  type TestModule,
  type TestRunEndReason,
  type TestSpecification,
} from "vite-plus/test/node";
import {
  CHANGED_MODULE_CACHE_ENV,
  CHECKOUT_HEAD_ENV,
  EDITED_TEST,
  GROUP_TIME_MARKER,
  relativeTestPath,
  TEST_FILES_MARKER,
  TEST_GROUP_PREFIX,
  type TestFileResult,
} from "./cached-tests.ts";
import { validateNestedVitestOptions } from "./cached-vitest-options.ts";
import { SLOW_TEST_TIMEOUT_RATIO, testDurationOutlier } from "./windows-stall.ts";
import { formatTestFailureMarker } from "../../.github/scripts/check-test-failures.cjs";

export const SLOW_TEST_MARKER = "__T3_SLOW_TEST__=";

export interface SlowPassingTest {
  readonly file: string;
  readonly name: string;
  readonly durationMs: number;
  readonly timeoutMs: number;
}

export function effectiveTestTimeoutMs(
  testTimeout: number | undefined,
  projectTestTimeout: number | undefined,
): number | undefined {
  const raw = testTimeout ?? projectTestTimeout;
  return raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

export function classifySlowPassingTest(input: {
  readonly state: string;
  readonly file: string;
  readonly name: string;
  readonly durationMs: number | undefined;
  readonly timeoutMs: number | undefined;
}): SlowPassingTest | undefined {
  if (input.state !== "passed") return undefined;
  const { durationMs, timeoutMs } = input;
  if (
    durationMs === undefined ||
    timeoutMs === undefined ||
    !Number.isFinite(durationMs) ||
    !Number.isFinite(timeoutMs) ||
    durationMs < 0 ||
    timeoutMs <= 0
  ) {
    return undefined;
  }
  if (durationMs <= timeoutMs * SLOW_TEST_TIMEOUT_RATIO) return undefined;
  return {
    file: input.file,
    name: input.name,
    durationMs,
    timeoutMs,
  };
}

export function formatSlowTestMarker(test: SlowPassingTest): string {
  return `${SLOW_TEST_MARKER}${JSON.stringify(test)}`;
}

/** The marker line for a group's files, of which `modules` ran, once per Vitest project that includes them. */
export function formatTestFilesMarker(
  requested: Iterable<string>,
  modules: Iterable<{ readonly file: string; readonly passed: boolean }>,
): string {
  const results = new Map<string, TestFileResult>();
  for (const file of requested) results.set(file, "excluded");
  for (const { file, passed } of modules) {
    if (passed) results.set(file, "passed");
    else if (results.get(file) !== "passed") results.set(file, "skipped");
  }
  return `${TEST_FILES_MARKER}${JSON.stringify(Object.fromEntries(results))}`;
}

const checkout = NodePath.resolve(import.meta.dirname, "../..");
// GIT_DIR and its kin reach trace2 as def_param events, which name a repository Git may open
// without reporting it as a def_repo worktree.
const tracedEnv = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_INDEX_FILE",
];
// Env vars that name a git directory (never a non-bare worktree root). In a bare repo without
// def_repo, Git emits GIT_DIR:. which must not falsely match checkoutRoot via fallbackBases.
const gitDirEnv = new Set(tracedEnv.filter((name) => name !== "GIT_WORK_TREE"));
// Matches both full (`HH:MM:SS.ffffff file:line | d0 | ...`) and brief (`d0 | ...`) trace2 perf lines.
const perfHeader =
  /^(?:\d{2}:\d{2}:\d{2}\.\d+\s+[^|]+\|\s*)?d\d+\s*\|\s*[^|]+\|\s*([a-z0-9_]+)\s*\|\s*[^|]*\|\s*[^|]*\|\s*[^|]*\|\s*[^|]*\| (.*)$/s;
const multilinePerfEvents = new Set([
  "alias",
  "child_start",
  "data",
  "data_json",
  "def_param",
  "error",
  "exec",
  "printf",
  "region_enter",
  "region_leave",
]);
const cEscapes: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '"': 0x22,
  "\\": 0x5c,
};

function fromFileUrl(value: string, windows: boolean) {
  if (!/^file:\/\//i.test(value)) return value;
  try {
    return NodeURL.fileURLToPath(value, { windows });
  } catch {
    return value.slice("file://".length);
  }
}

// Parses Git's sq_quote_buf_pretty / sq_append_quote_argv_pretty format used by trace2 perf
// `start` and `def_repo` lines. Returns undefined when a single-quoted token is unclosed.
function parsePerfWords(input: string): Array<string> | undefined {
  const words: Array<string> = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && input[i] === " ") i++;
    if (i >= input.length) break;
    let word = "";
    while (i < input.length && input[i] !== " ") {
      const ch = input[i]!;
      if (ch === "'") {
        i++;
        const start = i;
        while (i < input.length && input[i] !== "'") i++;
        if (i >= input.length) return undefined;
        word += input.slice(start, i);
        i++;
      } else if (ch === "\\" && (input[i + 1] === "'" || input[i + 1] === "!")) {
        word += input[i + 1]!;
        i += 2;
      } else {
        word += ch;
        i++;
      }
    }
    words.push(word);
  }
  return words;
}

// Parses GIT_ALTERNATE_OBJECT_DIRECTORIES entries separated by `delimiter`, handling Git's
// C-quoted entries (whose embedded delimiters do not split). Returns undefined on malformed quotes.
function splitAlternateObjectDirectories(
  input: string,
  delimiter: string,
): Array<string> | undefined {
  const entries: Array<string> = [];
  let i = 0;
  while (i < input.length) {
    if (input[i] === '"') {
      i++;
      const bytes: Array<number> = [];
      let closed = false;
      while (i < input.length) {
        const ch = input[i]!;
        if (ch === '"') {
          i++;
          closed = true;
          break;
        }
        if (ch === "\\") {
          const next = input[i + 1];
          if (next === undefined) return undefined;
          const simple = cEscapes[next];
          if (simple !== undefined) {
            bytes.push(simple);
            i += 2;
            continue;
          }
          const octal = input.slice(i + 1, i + 4);
          if (/^[0-3][0-7]{2}$/.test(octal)) {
            bytes.push(Number.parseInt(octal, 8));
            i += 4;
            continue;
          }
          return undefined;
        }
        const start = i;
        while (i < input.length && input[i] !== '"' && input[i] !== "\\") i++;
        for (const byte of Buffer.from(input.slice(start, i), "utf8")) bytes.push(byte);
      }
      if (!closed) return undefined;
      entries.push(Buffer.from(bytes).toString("utf8"));
      if (i < input.length) {
        if (input[i] !== delimiter) return undefined;
        i++;
      }
    } else {
      const sep = input.indexOf(delimiter, i);
      const end = sep < 0 ? input.length : sep;
      entries.push(input.slice(i, end));
      i = sep < 0 ? input.length : sep + 1;
    }
  }
  return entries;
}

const TEMP_ENV_KEYS = new Set(["TMPDIR", "TEMP", "TMP"]);

function removeTempDir(directory: string) {
  try {
    NodeFS.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // On Windows a detached child (such as `git maintenance`) may still hold a temp file open.
  }
}

function setProcessTempDir(directory: string) {
  process.env.TMPDIR = directory;
  process.env.TEMP = directory;
  process.env.TMP = directory;
  for (const key of Object.keys(process.env)) {
    if (TEMP_ENV_KEYS.has(key.toUpperCase())) process.env[key] = directory;
  }
}

// Git writes one trace2 perf file per process without its cwd, so relative paths resolve against
// `def_repo` worktrees or, when none is logged, the group cwd up to the checkout root. `git ls-remote`
// and `git fetch` pass relative paths verbatim to `git-upload-pack`, while `git clone` may leave `..`
// segments after a temp cwd is deleted. Any unreadable or malformed trace record fails closed.
export function readsCheckoutGit(
  traces: string,
  checkoutPaths: ReadonlyArray<string>,
  options?: {
    cwd?: string | undefined;
    platform?: NodeJS.Platform | undefined;
  },
) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- this standalone Vitest runner has no Effect runtime.
  const platform = options?.platform ?? process.platform;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- this standalone Vitest runner has no Effect runtime.
  const nativePlatform = platform === process.platform;
  const win32 = platform === "win32";
  const pathMod = win32 ? NodePath.win32 : NodePath.posix;
  const caseless = platform === "win32" || platform === "darwin";
  const comparable = (path: string) => (caseless ? path.toLowerCase() : path);
  const resolved = (path: string) => {
    const normalized = pathMod.resolve(path);
    if (!nativePlatform) return [normalized];
    try {
      return [normalized, NodeFS.realpathSync.native(normalized)];
    } catch {
      return [normalized];
    }
  };
  const reaches = (path: string, targetList: ReadonlyArray<string>, inside: boolean) =>
    resolved(path).some((candidate) => {
      const key = comparable(candidate);
      return targetList.some((target) => {
        const prefix = target.endsWith(pathMod.sep) ? target : target + pathMod.sep;
        return key === target || (inside && key.startsWith(prefix));
      });
    });

  const checkoutRoot = checkoutPaths[0];
  const rootTargets = checkoutRoot ? resolved(checkoutRoot).map(comparable) : [];
  const gitTargetPaths = checkoutRoot
    ? [pathMod.join(checkoutRoot, ".git"), ...checkoutPaths.slice(1)]
    : [];
  const gitTargets = gitTargetPaths.flatMap((path) => resolved(path).map(comparable));
  const allTargets = [...rootTargets, ...gitTargets];

  const fallbackBases: Array<string> = [];
  const addFallbackBase = (dir: string) => {
    const normalized = pathMod.resolve(dir);
    if (!fallbackBases.includes(normalized)) fallbackBases.push(normalized);
  };
  const groupCwd = pathMod.resolve(options?.cwd ?? process.cwd());
  addFallbackBase(groupCwd);
  if (checkoutRoot) {
    let current = groupCwd;
    while (reaches(current, rootTargets, true) && !reaches(current, rootTargets, false)) {
      const parent = pathMod.dirname(current);
      if (parent === current) break;
      current = parent;
      addFallbackBase(current);
    }
    addFallbackBase(checkoutRoot);
  }

  for (const file of NodeFS.readdirSync(traces)) {
    // Git writes this sentinel and drops further traces once trace2.maxFiles is hit.
    if (file === "git-trace2-discard") return true;
    const rawLines = NodeFS.readFileSync(NodePath.join(traces, file), "utf8").split(/\r?\n/);
    if (rawLines.at(-1) === "") rawLines.pop();
    const records: Array<{ event: string; payload: string }> = [];
    for (const line of rawLines) {
      const match = perfHeader.exec(line);
      if (match) {
        records.push({ event: match[1]!, payload: match[2]! });
        continue;
      }
      const previous = records.at(-1);
      if (!previous) return true;
      if (previous.event === "start" || previous.event === "def_repo") {
        if (parsePerfWords(previous.payload) !== undefined) return true;
        previous.payload += `\n${line}`;
      } else if (multilinePerfEvents.has(previous.event)) {
        previous.payload += `\n${line}`;
      } else {
        return true;
      }
    }
    if (!records.length) return true;

    const values: Array<{ value: string; gitDirOnly: boolean }> = [];
    const bases: Array<string> = [];
    for (const record of records) {
      if (record.event === "start") {
        const argv = parsePerfWords(record.payload);
        if (!argv || !argv.length) return true;
        for (const arg of argv) {
          values.push({ value: arg, gitDirOnly: false });
          const eq = arg.indexOf("=");
          if (eq >= 0) values.push({ value: arg.slice(eq + 1), gitDirOnly: false });
        }
      } else if (record.event === "def_repo") {
        const payload = record.payload.replace(/^(?:\.\.)*/, "");
        if (!payload.startsWith("worktree:")) return true;
        const parsed = parsePerfWords(payload.slice("worktree:".length));
        if (!parsed || parsed.length !== 1) return true;
        const worktree = parsed[0]!;
        if (!pathMod.isAbsolute(worktree)) return true;
        if (reaches(worktree, allTargets, true)) return true;
        bases.push(worktree);
      } else if (record.event === "def_param") {
        const payload = record.payload.replace(/^(?:\.\.)*/, "");
        if (!payload) return true;
        const colon = payload.indexOf(":");
        if (colon === 0) return true;
        if (colon < 0) {
          if (tracedEnv.includes(payload) || /\s/.test(payload)) return true;
          continue;
        }
        const name = payload.slice(0, colon);
        const value = payload.slice(colon + 1);
        const gitDirOnly = gitDirEnv.has(name);
        values.push({ value, gitDirOnly });
        if (name === "GIT_ALTERNATE_OBJECT_DIRECTORIES") {
          const entries = splitAlternateObjectDirectories(value, pathMod.delimiter);
          if (!entries) return true;
          for (const entry of entries) values.push({ value: entry, gitDirOnly });
        } else if (value.includes(pathMod.delimiter)) {
          for (const entry of value.split(pathMod.delimiter)) {
            values.push({ value: entry, gitDirOnly });
          }
        }
      }
    }
    for (const { value, gitDirOnly } of values) {
      const path = fromFileUrl(value, win32);
      if (!path) continue;
      if (pathMod.isAbsolute(path)) {
        if (reaches(path, allTargets, true)) return true;
        continue;
      }
      // Relative arguments such as `git add src/a.ts` in another repository stay its own.
      if (bases.some((base) => reaches(pathMod.resolve(base, path), allTargets, true))) return true;
      if (
        !bases.length &&
        fallbackBases.some((base) => {
          const candidate = pathMod.resolve(base, path);
          return (
            (!gitDirOnly && reaches(candidate, rootTargets, false)) ||
            reaches(candidate, gitTargets, true)
          );
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Cached groups key on the files their tests read, not on HEAD, so a group whose Git reads this
 * checkout's repository keys on HEAD through Vite+'s runner client. When Git cannot show that it
 * traces this checkout, every group counts as a reader. The check runs after teardown, or at exit.
 */
function traceCheckoutGit(baseTmp: string) {
  // Outside `vp run` no cache records the group.
  const client = process.env.VP_RUN_NODE_CLIENT_PATH;
  if (!client) return undefined;
  const runner = NodeModule.createRequire(import.meta.url)(client).load();
  if (runner.getEnv(CHECKOUT_HEAD_ENV, { tracked: false }) === undefined) {
    throw new Error(`Vite+ did not pass ${CHECKOUT_HEAD_ENV} to the cached test group`);
  }
  const traces = NodeFS.mkdtempSync(NodePath.join(baseTmp, "t3-git-trace-"));
  const traceEnv = {
    GIT_TRACE2_ENV_VARS: tracedEnv.join(","),
    GIT_TRACE2_MAX_FILES: "0",
    GIT_TRACE2_PERF_BRIEF: "1",
  };
  let tests: string;
  let targets: Array<string>;
  let traced: boolean;
  try {
    const probe = NodePath.join(traces, "probe");
    tests = NodePath.join(traces, "tests");
    NodeFS.mkdirSync(probe);
    NodeFS.mkdirSync(tests);
    const located = NodeChildProcess.spawnSync(
      "git",
      ["rev-parse", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir"],
      {
        cwd: checkout,
        encoding: "utf8",
        env: { ...process.env, ...traceEnv, GIT_TRACE2_PERF: probe },
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const gitDirs = located.status === 0 ? located.stdout.split(/\r?\n/).filter(Boolean) : [];
    // The checkout's folder, its .git entry (file in a linked worktree), its git dir and its common git dir.
    targets = [checkout, NodePath.join(checkout, ".git"), ...gitDirs];
    traced = gitDirs.length === 2 && readsCheckoutGit(probe, targets);
  } catch (error) {
    removeTempDir(traces);
    throw error;
  }
  // GIT_TRACE2_PERF is independent of GIT_TRACE2_EVENT, which GitVcsDriverCore sets for progress.
  Object.assign(process.env, traceEnv, { GIT_TRACE2_PERF: tests });
  let checked = false;
  const check = () => {
    if (checked) return;
    checked = true;
    process.off("exit", check);
    let reads = true;
    try {
      reads = !traced || readsCheckoutGit(tests, targets);
    } catch (error) {
      process.exitCode = 1;
      process.stderr.write(`Could not read the Git trace of the cached test group: ${error}\n`);
    }
    try {
      if (reads) runner.getEnv(CHECKOUT_HEAD_ENV);
    } finally {
      removeTempDir(traces);
    }
  };
  process.on("exit", check);
  return check;
}

export function unstartedWindowsFile(
  files: readonly string[],
  missing: readonly Pick<TestSpecification, "taskId" | "moduleId">[],
  collected: ReadonlySet<string>,
  errors: readonly { message?: string; cause?: unknown }[],
  reason: TestRunEndReason,
) {
  // Vitest can report "passed" when a worker never registers a module.
  if (reason === "interrupted") return;

  const spec = missing[0];
  const error = errors[0];
  if (!spec || missing.length !== 1 || collected.has(spec.taskId) || !error || errors.length !== 1)
    return;

  const path = NodePath.win32.resolve(spec.moduleId);
  const message = error.message ?? "";
  const workerFile =
    /^\[vitest-pool\]: Failed to start (?:forks|threads) worker for test files (.+)\.$/.exec(
      message,
    )?.[1];
  const cause = error.cause;
  const handshakeTimedOut =
    workerFile !== undefined &&
    workerFile.replaceAll("\\", "/") === spec.moduleId.replaceAll("\\", "/") &&
    typeof cause === "object" &&
    cause !== null &&
    "message" in cause &&
    cause.message === "[vitest-pool-runner]: Timeout waiting for worker to respond";
  if (
    !handshakeTimedOut &&
    !/^\[vitest-pool\]: Timeout starting (?:forks|threads) runner\.$/.test(message)
  )
    return;

  return files.find((file) => NodePath.win32.resolve(file) === path);
}

const annotationText = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** The group's private module cache, dropped from `env` so that a runner its tests start does not write there. */
export function takeModuleCache(env: NodeJS.ProcessEnv) {
  const moduleCache = env[CHANGED_MODULE_CACHE_ENV];
  delete env[CHANGED_MODULE_CACHE_ENV];
  return moduleCache;
}

/** The environment of a worker retry, which stands in for its group and so takes the group's module cache. */
export const workerRetryEnv = (
  env: NodeJS.ProcessEnv,
  moduleCache: string | undefined,
): NodeJS.ProcessEnv => ({
  ...env,
  T3_TEST_WORKER_RETRY: "1",
  ...(moduleCache ? { [CHANGED_MODULE_CACHE_ENV]: moduleCache } : {}),
});

async function runCachedTestGroup(args: string[]) {
  const checkChanged = args[0] === "--allow-excluded" || args[0] === "--require-all";
  const argv = checkChanged ? args.slice(1) : args;
  const separator = argv.indexOf("--");
  const edited = new Set<string>();
  const files = (separator < 0 ? argv : argv.slice(0, separator)).map((file) => {
    if (args[0] !== "--require-all" || !file.startsWith(EDITED_TEST)) return file;
    const path = file.slice(EDITED_TEST.length);
    edited.add(NodePath.resolve(path));
    return path;
  });
  const allowExcluded = args[0] === "--allow-excluded" || edited.size === files.length;
  const packageArgs = separator < 0 ? [] : argv.slice(separator + 1);
  const cli = createCLI();
  if (files.includes("--help")) {
    if (argv.length !== 1) throw new Error("--help must be used alone.");
    cli.parse([process.execPath, "vitest", "run", "--help"], { run: false });
    return;
  }
  const invalid = files.find((file) => file.startsWith("-"));
  if (invalid) throw new Error("Unknown option " + invalid);
  if (!files.length) throw new Error("A cached test group requires at least one test file");
  const requested = new Set(files.map((file) => NodePath.resolve(file)));
  validateNestedVitestOptions(packageArgs, cli);
  const { args: filters, options } = cli.parse(
    [process.execPath, "vitest", "run", ...packageArgs],
    {
      run: false,
    },
  );
  if (!cli.matchedCommand) throw new Error("The package test command must run tests");
  cli.matchedCommand.checkUnknownOptions();
  cli.matchedCommand.checkOptionValue();

  // The Vitest CLI treats --exclude as additional to the project's configured excludes.
  if (options.exclude) {
    options.cliExclude = [options.exclude].flat();
    delete options.exclude;
  }
  if (filters.some((filter) => filter.includes(":"))) options.includeTaskLocation ??= true;
  if (typeof options.typecheck?.only === "boolean") options.typecheck.enabled ??= true;
  const baseTmp = checkChanged ? NodeOS.tmpdir() : undefined;
  const moduleCache = checkChanged ? takeModuleCache(process.env) : undefined;
  if (moduleCache) options.fsModuleCachePath = moduleCache;
  // Only check:changed passes the commit; test:cached groups don't key on HEAD.
  // Keep Git trace2 files in baseTmp so tests inspecting os.tmpdir() never see or disturb them.
  const checkGitTrace = baseTmp !== undefined ? traceCheckoutGit(baseTmp) : undefined;
  let cleanupGroupTmp: (() => void) | undefined;
  if (baseTmp !== undefined) {
    try {
      const groupTmp = NodeFS.mkdtempSync(NodePath.join(baseTmp, TEST_GROUP_PREFIX));
      setProcessTempDir(groupTmp);
      let removed = false;
      const cleanup = () => {
        if (removed) return;
        removed = true;
        process.off("exit", cleanup);
        removeTempDir(groupTmp);
      };
      cleanupGroupTmp = cleanup;
      process.on("exit", cleanup);
    } catch (error) {
      checkGitTrace?.();
      throw error;
    }
  }

  const identity = (spec: TestSpecification) =>
    JSON.stringify([spec.project.name, spec.moduleId, spec.pool]);
  let scheduled: readonly TestSpecification[] = [];
  let retryFile: string | undefined;
  const collected = new Set<string>();
  const active = new Map<string, string>();
  const finished = new Set<string>();
  const failed = new Set<string>();
  const slowTests = new Map<string, SlowPassingTest>();
  const outliersPath = checkChanged ? process.env.T3_CI_WINDOWS_OUTLIERS : undefined;
  const jobStarted = Number(process.env.T3_CI_WINDOWS_JOB_START);
  // Read once and dropped, so a runner that a retried test starts is not taken for a retry too.
  const isRetry = Boolean(process.env.T3_TEST_WORKER_RETRY);
  delete process.env.T3_TEST_WORKER_RETRY;
  let outlierWriteFailed = false;
  let ambiguousModule: string | undefined;
  let undiscovered: Array<string> = [];
  let completed = false;
  const member = (file: string) => requested.has(NodePath.resolve(file));
  function observeModule(module: TestModule) {
    const spec = module.toTestSpecification();
    const key = identity(spec);
    const previous = active.get(spec.taskId);
    // Vitest routes worker results by a hash. While two live specs share that hash,
    // even a terminal reporter event cannot identify which worker produced it.
    if (previous !== undefined && previous !== key) ambiguousModule ??= spec.moduleId;
    finished.delete(key);
    active.set(spec.taskId, key);
  }
  function checkoutFile(module: TestModule) {
    const relative = relativeTestPath(checkout, module.moduleId);
    return relative.startsWith("..") || NodePath.isAbsolute(relative)
      ? module.relativeModuleId
      : relative;
  }
  /** Written as it happens: a group stopped at its limit never reaches the end of its run. */
  function reportFailure(module: TestModule, name: string) {
    if (!checkChanged || !member(module.moduleId)) return;
    failed.add(module.id);
    process.stdout.write(`\n${formatTestFailureMarker({ file: checkoutFile(module), name })}`);
  }
  /** Names the file when nothing in it was named: it failed at its import, or in a hook outside any suite. */
  function reportFailedFile(module: TestModule) {
    if (module.state() === "failed" && !failed.has(module.id)) reportFailure(module, "(file)");
  }
  function observeTestCase(test: TestCase) {
    if (!member(test.module.moduleId)) return;
    const file = checkoutFile(test.module);
    const key = JSON.stringify([test.project.name, file, test.id]);
    const state = test.result().state;
    if (state === "failed") reportFailure(test.module, test.fullName);
    const diagnostic = test.diagnostic();
    const timeoutMs = effectiveTestTimeoutMs(test.options.timeout, test.project.config.testTimeout);
    if (outliersPath && !outlierWriteFailed) {
      const outlier = testDurationOutlier(
        {
          file,
          name: test.fullName,
          state,
          startTime: diagnostic?.startTime,
          durationMs: diagnostic?.duration,
        },
        timeoutMs,
        jobStarted,
      );
      if (outlier) {
        try {
          NodeFS.appendFileSync(outliersPath, JSON.stringify(outlier) + "\n");
        } catch {
          outlierWriteFailed = true;
          process.stderr.write("Windows diagnostics could not record test duration outliers.\n");
        }
      }
    }
    const slow = classifySlowPassingTest({
      state,
      file,
      name: test.fullName,
      durationMs: diagnostic?.duration,
      timeoutMs,
    });
    if (slow !== undefined) slowTests.set(key, slow);
    else slowTests.delete(key);
  }
  const observer: Reporter = {
    onInit(vitest) {
      // Vitest 5's start() uses this manager directly. Its glob resolves every
      // file:line filter before we narrow the specifications sent to the sequencer.
      const discovery: Pick<typeof vitest, "globTestSpecifications"> = vitest["specifications"];
      const discover = discovery.globTestSpecifications.bind(discovery);
      discovery.globTestSpecifications = async (filters) =>
        (await discover(filters)).filter((spec) => member(spec.moduleId));
    },
    onTestRunStart(specs) {
      scheduled = specs;
      const found = new Set(specs.map((spec) => NodePath.resolve(spec.moduleId)));
      // Reported once the others have run, so one such file does not hide their results.
      undiscovered = [...requested].filter((file) => {
        if (found.has(file)) return false;
        if (isRetry) return true;
        if (!edited.has(file)) return !allowExcluded;
        const path = relativeTestPath(checkout, file);
        const job =
          path === "apps/server/integration/upgradeChaos.integration.test.ts"
            ? " (test_upgrade_chaos)"
            : "";
        process.stdout.write(
          `\n::notice title=Windows edited test excluded::${annotationText(path)} not run here${job}\n`,
        );
        return false;
      });
      const extra = [...found].filter((file) => !requested.has(file));
      if (extra.length)
        throw new Error("Unexpected test files in cache group: " + extra.join(", "));
    },
    onTestModuleQueued: observeModule,
    onTestModuleCollected(module) {
      observeModule(module);
      collected.add(module.toTestSpecification().taskId);
    },
    onTestCaseResult: observeTestCase,
    onTestSuiteResult(suite) {
      if (suite.errors().length > 0) reportFailure(suite.module, suite.fullName);
    },
    onTestModuleEnd(module) {
      reportFailedFile(module);
      const spec = module.toTestSpecification();
      const key = identity(spec);
      if (active.get(spec.taskId) !== key) return;
      active.delete(spec.taskId);
      if (["passed", "skipped"].includes(module.state())) finished.add(key);
      else finished.delete(key);
    },
    onTestRunEnd(_modules, errors, reason) {
      completed =
        reason === "passed" &&
        !errors.length &&
        active.size === 0 &&
        ambiguousModule === undefined &&
        (scheduled.length > 0 || allowExcluded) &&
        scheduled.every((spec) => finished.has(identity(spec)));
      if (
        // oxlint-disable-next-line t3code/no-global-process-runtime -- The standalone Vitest reporter runs outside the Effect runtime.
        NodeOS.platform() === "win32" &&
        process.env.T3_CI_WINDOWS_RECEIPT &&
        !isRetry &&
        ambiguousModule === undefined &&
        !_modules.some(
          (module) =>
            module.errors().length > 0 || [...module.children.allTests("failed")].length > 0,
        )
      ) {
        retryFile = unstartedWindowsFile(
          files,
          scheduled.filter((spec) => !finished.has(identity(spec))),
          collected,
          errors,
          reason,
        );
      }
      if (checkChanged && slowTests.size > 0) {
        process.stdout.write("\n");
        for (const slow of slowTests.values()) {
          process.stdout.write(`${formatSlowTestMarker(slow)}\n`);
        }
      }
      if (checkChanged && completed) {
        const checkoutPath = (file: string) => relativeTestPath(checkout, NodePath.resolve(file));
        const marker = formatTestFilesMarker(
          [...requested].map(checkoutPath),
          _modules.map((module) => ({
            file: checkoutPath(module.moduleId),
            passed: !module.children.allTests("passed").next().done,
          })),
        );
        process.stdout.write(`\n${marker}\n`);
      }
      _modules.forEach(reportFailedFile);
    },
  };
  let context: Awaited<ReturnType<typeof startVitest>> | undefined;
  try {
    context = await startVitest(
      [...filters],
      { ...options, run: true, watch: false },
      {
        plugins: [
          {
            name: "codeship-cached-test-group",
            configureServer(server) {
              // The root server has resolved configured, default and CLI-selected reporters.
              const reporters = server.config.test?.reporters;
              if (!Array.isArray(reporters))
                throw new Error("Vitest has not initialized its reporters");
              if (!reporters.includes(observer)) reporters.push(observer);
            },
          },
        ],
      },
    );
    if (retryFile && process.exitCode === 1 && checkChanged) {
      await context.close();
      process.stderr.write(
        `Windows worker startup timeout: retrying ${retryFile} once (AB#9533)\n`,
      );
      const retry = NodeChildProcess.spawnSync(
        process.execPath,
        [import.meta.filename, args[0]!, retryFile, "--", ...packageArgs],
        {
          stdio: "inherit",
          timeout: 15 * 60_000,
          env: workerRetryEnv(process.env, moduleCache),
        },
      );
      if (retry.status === 0) {
        NodeFS.appendFileSync(
          process.env.T3_CI_WINDOWS_RECEIPT!,
          JSON.stringify({
            name: relativeTestPath(checkout, NodePath.resolve(retryFile)),
            owner: "AB#9533",
            classification: "passed-on-retry",
          }) + "\n",
        );
        completed = true;
        process.exitCode = 0;
      }
    }
    if (undiscovered.length > 0) {
      const names = undiscovered.map((file) => relativeTestPath(checkout, file)).join(", ");
      const message = `Vitest did not discover: ${names}. The package's test config leaves it out.`;
      // The caller of a Windows job reads its failures from annotations, as Vitest reports a failed test there.
      if (process.env.GITHUB_ACTIONS === "true") {
        process.stdout.write(`\n::error::${annotationText(message)}\n`);
      }
      throw new Error(message);
    }
    if (!process.exitCode && !completed) {
      if (ambiguousModule !== undefined) {
        throw new Error(
          "Overlapping Vitest tasks shared a result ID while running " + ambiguousModule,
        );
      }
      throw new Error("Vitest did not complete the requested test group: " + files.join(", "));
    }
  } finally {
    try {
      await context?.exit();
    } finally {
      try {
        checkGitTrace?.();
      } finally {
        cleanupGroupTmp?.();
        if (checkChanged && !isRetry) {
          const files = [...requested].map((file) => relativeTestPath(checkout, file));
          process.stdout.write(
            `\n${GROUP_TIME_MARKER}${JSON.stringify({ files, ms: Math.round(process.uptime() * 1000) })}\n`,
          );
        }
      }
    }
  }
}

if (import.meta.main) await runCachedTestGroup(process.argv.slice(2));
