// @effect-diagnostics nodeBuiltinImport:off - the standalone runner uses Vitest's Node API.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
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
import { shuffle } from "vite-plus/test/plugins/utils-helpers";
import {
  ALLOW_EXCLUDED_FLAG,
  CHECKOUT_HEAD_ENV,
  EDITED_TEST,
  GROUP_TIME_MARKER,
  quoteArgument,
  relativeTestPath,
  RETRIED_TEST_MARKER,
  TEST_FILES_MARKER,
  TEST_GROUP_PREFIX,
  testGroupTask,
  type TestFileResult,
} from "./cached-tests.ts";
import { validateNestedVitestOptions } from "./cached-vitest-options.ts";
import { ANY_ORDER_FLAG, invalidGroup } from "./test-groups.ts";
import {
  isWindowsTestGroup,
  SLOW_TEST_TIMEOUT_RATIO,
  testDurationOutlier,
  WINDOWS_ATTEMPTS_FILE,
} from "./windows-stall.ts";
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

type RunError = { readonly message?: string; readonly cause?: unknown };
type ScheduledSpec = Pick<TestSpecification, "taskId" | "moduleId" | "pool"> & {
  readonly project: Pick<TestSpecification["project"], "name">;
};

const messageOf = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error ? error.message : undefined;

/** Which specs `error` kept from starting, or nothing when it is about anything but a start. */
function startFailure(error: RunError): ((spec: ScheduledSpec) => boolean) | undefined {
  const message = error.message ?? "";
  const [, workerPool, workerFiles] =
    /^\[vitest-pool\]: Failed to start (forks|threads) worker for test files (.+)\.$/.exec(
      message,
    ) ?? [];
  if (
    workerFiles !== undefined &&
    messageOf(error.cause) === "[vitest-pool-runner]: Timeout waiting for worker to respond"
  ) {
    // A path can hold the ", " that joins the list, so look for each whole path instead of splitting.
    const named = `, ${workerFiles.replaceAll("\\", "/")}, `;
    return (spec) =>
      spec.pool === workerPool && named.includes(`, ${spec.moduleId.replaceAll("\\", "/")}, `);
  }
  const runnerPool = /^\[vitest-pool\]: Timeout starting (forks|threads) runner\.$/.exec(
    message,
  )?.[1];
  if (runnerPool !== undefined) return (spec) => spec.pool === runnerPool;
  const browserProject =
    /^Failed to connect to the browser session "[^"]*" \[(.*)\] within the timeout\.$/.exec(
      message,
    )?.[1];
  if (browserProject !== undefined)
    return (spec) => spec.pool === "browser" && spec.project.name === browserProject;
  return undefined;
}

/** Whether `error` left test files without a result: their worker or page never started, or ended before they did. */
const lostFiles = (error: RunError) =>
  startFailure(error) !== undefined || (error.message ?? "").startsWith("[vitest-pool]: ");

/**
 * The files of a finished run that no worker or browser page started in time, or none when the run has
 * any other problem. `missing` holds the scheduled specs that did not finish.
 */
export function unstartedTestFiles(
  files: readonly string[],
  missing: readonly ScheduledSpec[],
  collected: ReadonlySet<string>,
  errors: readonly RunError[],
  reason: TestRunEndReason,
): string[] {
  // Vitest can report "passed" when a worker never registers a module.
  if (reason === "interrupted" || missing.some((spec) => collected.has(spec.taskId))) return [];
  const failures = errors.map(startFailure);
  const explained =
    failures.every((covers) => covers !== undefined && missing.some(covers)) &&
    missing.every((spec) => failures.some((covers) => covers?.(spec)));
  if (!explained) return [];
  const unstarted = new Set(missing.map((spec) => NodePath.resolve(spec.moduleId)));
  return files.filter((file) => unstarted.has(NodePath.resolve(file)));
}

const annotationText = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** The caller of a Windows job reads its failures from annotations, as Vitest reports a failed test there. */
function annotateFailure(message: string) {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  process.stdout.write(`\n::error::${annotationText(message)}\n`);
}

/**
 * The seed of a file's random test order. It comes from the file alone, so a run that repeats, or
 * replays from the cache, had the same order. A seed that swaps two items moves the last item of any
 * longer list too, so no suite with several tests keeps the order its file has.
 */
export function testOrderSeed(source: string): number {
  let seed = NodeCrypto.createHash("sha256").update(source).digest().readUInt16BE();
  while (shuffle([0, 1], seed)[0] === 0) seed += 1;
  return seed;
}

/**
 * The command that repeats a file's random test order, for a shell in the checkout. It names this runner:
 * `vp test run a.test.ts` would run every file whose path holds that text, `a.test.tsx` too.
 */
export function repeatOrderCommand(
  directory: string,
  file: string,
  seed: number,
  packageArgs: ReadonlyArray<string>,
): string {
  // The check's own module cache is not for a run beside it.
  const cache = packageArgs.indexOf("--fsModuleCachePath");
  const args = cache < 0 ? packageArgs : packageArgs.toSpliced(cache, 2);
  const words = [
    "node",
    NodePath.posix.relative(directory, "scripts/lib/run-cached-test-group.ts"),
    `./${file}`,
    "--",
    ...args,
    "--sequence.shuffle.tests",
    `--sequence.seed=${seed}`,
  ];
  const quoted = (word: string) => (/[^\w@%+=:,./-]/.test(word) ? quoteArgument(word) : word);
  return `${directory && `cd ${quoted(directory)} && `}${words.map(quoted).join(" ")}`;
}

async function runCachedTestGroup(args: string[]) {
  // check:changed passes the files its package config leaves out, as `vp test run` would, but a file a
  // Windows job names has to run (`--require-all`). Either mode also reports to check:changed. Neither
  // decides whether a file that never started runs again.
  const checkChanged = args[0] === ALLOW_EXCLUDED_FLAG || args[0] === "--require-all";
  const anyOrder = args[Number(checkChanged)] === ANY_ORDER_FLAG;
  const flags = args.slice(0, Number(checkChanged) + Number(anyOrder));
  const argv = args.slice(flags.length);
  const separator = argv.indexOf("--");
  const edited = new Set<string>();
  const files = (separator < 0 ? argv : argv.slice(0, separator)).map((file) => {
    if (args[0] !== "--require-all" || !file.startsWith(EDITED_TEST)) return file;
    const path = file.slice(EDITED_TEST.length);
    edited.add(NodePath.resolve(path));
    return path;
  });
  const allowExcluded = args[0] === ALLOW_EXCLUDED_FLAG || edited.size === files.length;
  const packageArgs = separator < 0 ? [] : argv.slice(separator + 1);
  const cli = createCLI();
  if (files.includes("--help")) {
    if (argv.length !== 1) throw new Error("--help must be used alone.");
    cli.parse([process.execPath, "vitest", "run", "--help"], { run: false });
    return;
  }
  const invalid = invalidGroup(anyOrder ? [ANY_ORDER_FLAG, ...files] : files);
  if (invalid !== undefined) throw new Error(invalid);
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
  let repeatOrder: string | undefined;
  if (anyOrder) {
    const file = NodePath.resolve(files[0]!);
    const seed = testOrderSeed(NodeFS.readFileSync(file, "utf8"));
    options.sequence = { ...options.sequence, shuffle: { tests: true }, seed };
    repeatOrder = repeatOrderCommand(
      relativeTestPath(checkout, process.cwd()),
      relativeTestPath(process.cwd(), file),
      seed,
      packageArgs,
    );
    // Before the tests, so a run that hangs shows it too.
    process.stdout.write(`Tests in random order: ${repeatOrder}\n`);
  }
  const baseTmp = checkChanged ? NodeOS.tmpdir() : undefined;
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
  let retryFiles: string[] = [];
  const startErrors: Array<RunError & { readonly message: string }> = [];
  let finishedFilesMarker: string | undefined;
  const collected = new Set<string>();
  const active = new Map<string, string>();
  const finished = new Set<string>();
  // The specifications with a result of any kind; `finished` are those of them that did not fail.
  const ended = new Set<string>();
  const failed = new Set<string>();
  const slowTests = new Map<string, SlowPassingTest>();
  const outliersPath = checkChanged ? process.env.T3_CI_WINDOWS_OUTLIERS : undefined;
  const jobStarted = Number(process.env.T3_CI_WINDOWS_JOB_START);
  // The completion pipe and original group key belong only to this retry. A test can start another runner.
  const retryEnd = process.env.T3_TEST_WORKER_RETRY;
  const retryGroup = process.env.T3_TEST_WORKER_RETRY_GROUP;
  const isRetry = Boolean(retryEnd);
  delete process.env.T3_TEST_WORKER_RETRY;
  delete process.env.T3_TEST_WORKER_RETRY_GROUP;
  const observedFiles = new Set<string>();
  let discoveredFiles: number | undefined;
  let unstartedCount = 0;
  let outlierWriteFailed = false;
  let ambiguousModule: string | undefined;
  let undiscovered: Array<string> = [];
  let completed = false;
  // Until Vitest reports an end with a result for every file, what the run printed is not all there is to it.
  let cutShort = true;
  const member = (file: string) => requested.has(NodePath.resolve(file));
  const checkoutPath = (file: string) => relativeTestPath(checkout, NodePath.resolve(file));
  const groupFiles = checkChanged && !isRetry ? [...requested].map(checkoutPath) : [];
  if (anyOrder) groupFiles.unshift(ANY_ORDER_FLAG);
  const windowsGroup = outliersPath && (isRetry ? retryGroup : testGroupTask(groupFiles));
  // A retry starts a fresh process for just the files that could not start. Save its parent's
  // evidence first, before a successful retry can change the group's final result.
  function recordWindowsAttempt() {
    if (!outliersPath || !isWindowsTestGroup(windowsGroup)) return;
    const attempt = {
      version: 1,
      group: windowsGroup,
      attempt: isRetry ? 2 : 1,
      selected: requested.size,
      discovered: discoveredFiles ?? 0,
      excluded:
        discoveredFiles === undefined ? 0 : requested.size - discoveredFiles - undiscovered.length,
      observed: observedFiles.size,
      unstarted: unstartedCount,
      outcome:
        unstartedCount > 0 && !undiscovered.length
          ? "worker-start-failed"
          : completed && !undiscovered.length && !process.exitCode
            ? "passed"
            : "failed",
    };
    try {
      NodeFS.appendFileSync(
        NodePath.join(NodePath.dirname(outliersPath), WINDOWS_ATTEMPTS_FILE),
        JSON.stringify(attempt) + "\n",
      );
    } catch {
      process.stderr.write("Windows diagnostics could not record test coverage.\n");
    }
  }
  // The second run names its files as it starts, so the summary has them only if it ran and however it ends.
  if (isRetry) {
    for (const file of files) {
      process.stdout.write(`\n${RETRIED_TEST_MARKER}${JSON.stringify(checkoutPath(file))}\n`);
    }
  }
  function observeModule(module: TestModule) {
    const spec = module.toTestSpecification();
    const key = identity(spec);
    const previous = active.get(spec.taskId);
    // Vitest routes worker results by a hash. While two live specs share that hash,
    // even a terminal reporter event cannot identify which worker produced it.
    if (previous !== undefined && previous !== key) ambiguousModule ??= spec.moduleId;
    finished.delete(key);
    ended.delete(key);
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
    if (
      outliersPath &&
      (state === "passed" || state === "failed") &&
      Number.isFinite(diagnostic?.startTime) &&
      Number.isFinite(diagnostic?.duration) &&
      Number.isFinite(jobStarted)
    ) {
      observedFiles.add(NodePath.resolve(test.module.moduleId));
    }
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
      if (isRetry) return;
      // The exit code does not say what failed, so it could not be cleared safely after a second run.
      // Vitest leaves out an error this callback answers with false, so an exit code it sets is about
      // something else, and this runner answers for the files that never started.
      const configured = vitest.state.onUnhandledError;
      vitest.state.onUnhandledError = (error) => {
        // The project's own handler sees every error, so what it does about a start failure still counts.
        const verdict = configured?.(error);
        const covers = startFailure(error);
        if (covers === undefined) return verdict;
        startErrors.push(error);
        vitest.logger.printError(error, { fullStack: true, type: error.type });
        // Vitest also fails a run over a file without a result, and over a run without files. It queues a
        // browser's files before their page starts, so take out those that no page reported.
        for (const spec of scheduled) {
          if (covers(spec) && !active.has(spec.taskId) && spec.testModule?.state() === "queued")
            vitest.state.idMap.delete(spec.taskId);
        }
        // It reports start errors once every worker has ended, so no test file reads this.
        vitest.config.passWithNoTests = true;
        return false;
      };
    },
    onTestRunStart(specs) {
      scheduled = specs;
      const found = new Set(specs.map((spec) => NodePath.resolve(spec.moduleId)));
      // Reported once the others have run, so one such file does not hide their results.
      undiscovered = [...requested].filter((file) => {
        if (found.has(file)) return false;
        if (isRetry) return true;
        // The group's own run gives the notice.
        if (anyOrder || !edited.has(file)) return !allowExcluded;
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
      discoveredFiles = found.size - extra.length;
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
      const state = module.state();
      if (["passed", "skipped", "failed"].includes(state)) ended.add(key);
      if (["passed", "skipped"].includes(state)) finished.add(key);
      else finished.delete(key);
    },
    onTestRunEnd(_modules, errors, reason) {
      cutShort =
        reason === "interrupted" ||
        ambiguousModule !== undefined ||
        [...startErrors, ...errors].some(lostFiles) ||
        !scheduled.every((spec) => ended.has(identity(spec)));
      completed =
        reason === "passed" &&
        !errors.length &&
        active.size === 0 &&
        ambiguousModule === undefined &&
        (scheduled.length > 0 || allowExcluded) &&
        scheduled.every((spec) => finished.has(identity(spec)));
      if (
        (startErrors.length > 0 || (isRetry && outliersPath && errors.length > 0)) &&
        ambiguousModule === undefined &&
        !_modules.some(
          (module) =>
            module.errors().length > 0 || [...module.children.allTests("failed")].length > 0,
        )
      ) {
        // On a retry Vitest reports startup errors directly. Record them without scheduling a third run.
        const unstarted = unstartedTestFiles(
          files,
          scheduled.filter((spec) => !finished.has(identity(spec))),
          collected,
          [...startErrors, ...errors],
          reason,
        );
        unstartedCount = unstarted.length;
        if (!isRetry) retryFiles = unstarted;
      }
      if (checkChanged && slowTests.size > 0) {
        process.stdout.write("\n");
        for (const slow of slowTests.values()) {
          process.stdout.write(`${formatSlowTestMarker(slow)}\n`);
        }
      }
      if (checkChanged) {
        const retried = new Set(retryFiles.map((file) => NodePath.resolve(file)));
        const hasResult = (file: string) => !retried.has(NodePath.resolve(file));
        finishedFilesMarker = formatTestFilesMarker(
          [...requested].filter(hasResult).map(checkoutPath),
          _modules
            .filter((module) => hasResult(module.moduleId))
            .map((module) => ({
              file: checkoutPath(module.moduleId),
              passed: !module.children.allTests("passed").next().done,
            })),
        );
        if (completed) process.stdout.write(`\n${finishedFilesMarker}\n`);
      }
      _modules.forEach(reportFailedFile);
      if (repeatOrder !== undefined && reason === "failed") {
        process.stdout.write(
          `\nThese tests ran in random order. If the file passes in its own order, a test needs something an earlier one leaves behind, or trips over it: see "Test order" in docs/internals/15_testing.md. Repeat this order with:\n  ${repeatOrder}\n`,
        );
      }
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
    ).finally(recordWindowsAttempt);
    if (retryFiles.length > 0 && undiscovered.length === 0 && !process.exitCode) {
      await context.close();
      process.stderr.write(`Never started in time: retrying ${retryFiles.join(", ")} once\n`);
      const retry = NodeChildProcess.spawnSync(
        process.execPath,
        [import.meta.filename, ...flags, ...retryFiles, "--", ...packageArgs],
        {
          stdio: ["inherit", "inherit", "inherit", "pipe"],
          timeout: 15 * 60_000,
          env: {
            ...process.env,
            T3_TEST_WORKER_RETRY: "3",
            ...(windowsGroup ? { T3_TEST_WORKER_RETRY_GROUP: windowsGroup } : {}),
          },
        },
      );
      // Its exit code alone also comes from a retry that was stopped, or on Windows from one that was killed.
      cutShort = retry.output?.[3]?.toString() !== "end";
      if (retry.status === 0 && !cutShort) {
        const receipt = process.env.T3_CI_WINDOWS_RECEIPT;
        if (receipt) {
          for (const name of retryFiles.map(checkoutPath)) {
            NodeFS.appendFileSync(
              receipt,
              JSON.stringify({ name, owner: "AB#9533", classification: "passed-on-retry" }) + "\n",
            );
          }
        }
        if (finishedFilesMarker !== undefined) process.stdout.write(`\n${finishedFilesMarker}\n`);
        completed = true;
      } else {
        if (retry.error) process.stderr.write(`The second run failed: ${retry.error.message}\n`);
        else if (retry.status === 0)
          process.stderr.write("The second run exited without confirming completion.\n");
        process.exitCode = 1;
      }
    } else if (startErrors.length > 0) {
      process.stderr.write("Never started in time, but not retried: the run had other problems\n");
      for (const { message } of startErrors) annotateFailure(message);
      process.exitCode = 1;
    }
    if (undiscovered.length > 0) {
      const names = undiscovered.map((file) => relativeTestPath(checkout, file)).join(", ");
      const message = `Vitest did not discover: ${names}. The package's test config leaves it out.`;
      annotateFailure(message);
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
        if (isRetry && !cutShort) NodeFS.writeSync(Number(retryEnd), "end");
        if (checkChanged && !isRetry && !cutShort) {
          process.stdout.write(
            `\n${GROUP_TIME_MARKER}${JSON.stringify({ files: groupFiles, ms: Math.round(process.uptime() * 1000) })}\n`,
          );
        }
      }
    }
  }
}

if (import.meta.main) await runCachedTestGroup(process.argv.slice(2));
