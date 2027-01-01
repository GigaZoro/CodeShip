// @effect-diagnostics nodeBuiltinImport:off - Vite loads this before dependency installation and service initialization.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  balanceByDuration,
  readServerDurations,
  serverDurationMs,
} from "./server-test-durations.ts";
import { ANY_ORDER_FLAG, groupFiles, isAnyOrder } from "./test-groups.ts";
import { rerunAfterTimeout } from "../../.github/scripts/git-history.cjs";
import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-limits.cjs";

// vp test supplies these defaults before Node loads Vitest, preserving even empty overrides.
const vitePlusTestDefaults = {
  JS_RUNTIME_NAME: process.release.name,
  JS_RUNTIME_VERSION: process.versions.node,
  NODE_PACKAGE_MANAGER: "vite-plus",
};

/** Tests that need the machine's own bash, and tests that check:changed runs for a module that
 * starts one: on macOS the file tracker runs every bash and sh as Vite+'s bundled Oils osh, which
 * rejects some flags and does not report login mode as bash does. The scan in
 * scripts/machine-bash-tests.test.ts names missing tests, itself included. */
export const machineBashTests = [
  "apps/desktop/src/electron/ElectronUpdater.test.ts",
  "apps/desktop/src/updates/DesktopRemoteUpdates.test.ts",
  "apps/desktop/src/updates/DesktopUpdates.test.ts",
  "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
  "apps/server/src/peer/ThreadIntent.test.ts",
  "apps/server/src/project/ProjectSetupScriptRunner.test.ts",
  "packages/provider-core/src/server/threadGitTrace.test.ts",
  "packages/ssh/src/tunnel.test.ts",
  "scripts/command-arguments.test.ts",
  "scripts/machine-bash-tests.test.ts",
  "scripts/metrics/web/client-metrics.test.ts",
  "scripts/release-desktop-workflow.test.ts",
  "scripts/scenarios/second-server.test.ts",
  "scripts/scenarios/start-app.test.ts",
];

// On macOS file tracking replaces Bash and resolves PATH before applying a child's
// working directory. These suites rely on native shells, job control or exec lookup.
const darwinNativeProcessTests = [
  ...machineBashTests,
  // The signing test runs the real split packager, which verifies the stage against HEAD.
  "scripts/build-cli-archive.test.ts",
  "apps/server/src/cli/triage.test.ts",
  "apps/server/src/commandRunner/CommandRunner.test.ts",
  "apps/server/src/orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.test.ts",
  "apps/server/src/preview/PortScanner.test.ts",
  "apps/server/src/process/WorkerProcessSpawner.test.ts",
  "apps/server/src/server.test.ts",
  "packages/provider-opencode/src/server/OpenCodeServerLedger.test.ts",
  "packages/shared/src/processGroup.test.ts",
];

// On macOS Vite+'s tracker replaces /bin/ls with coreutils, which refuses the BSD
// flags used to verify a released worktree's backup, and every bash and sh with osh, which reads
// other startup files than the shells whose Git traces the recorder judges. A new caller needs
// native tools too.
const importsNativeToolUser = (text: string) =>
  /\/(?:(?:worktreeRelease|storageCleanup)\.ts|threadGitTrace(?:\.ts)?)["'`]/.test(text);

// On Linux Vite+'s fspy file tracker intercepts execvp and stops with ENOENT on a missing
// shebang interpreter instead of continuing PATH search.
const linuxNativeProcessTests = ["packages/shared/src/processGroup.test.ts"];

/** Explicit host exceptions whose paths check:changed validates against the checkout. */
export const hostUncachedTests: ReadonlyArray<string> = [
  ...new Set([...darwinNativeProcessTests, ...linuxNativeProcessTests]),
];

export function missingVitePlusTestEnv() {
  return Object.entries(vitePlusTestDefaults).filter(([name]) => process.env[name] === undefined);
}

interface CachedTestTask {
  command: string;
  cwd?: string;
  dependsOn?: Array<string>;
  cache:
    | false
    | {
        env: Array<string>;
        input: Array<string | { auto: true } | { pattern: string; base: "workspace" }>;
        output: Array<string>;
        untrackedEnv?: Array<string>;
      };
}

interface TaskRunSummary {
  tasks: Array<{
    task_name: string;
    command: string;
    result: { CacheHit?: { source: string; saved_duration_ms: number } };
  }>;
}

// vp keeps one last-summary.json per cache, rewritten by every `vp run`, so a run is
// recognized by an uncached task that every test depends on and that carries its id.
const runTask = "test-cache:run";
const runCommand = (run: string) => `node -e "" ${run}`;

export function readRunSummary(cacheRoot: string, run: string): TaskRunSummary | undefined {
  try {
    for (const entry of NodeFS.readdirSync(cacheRoot)) {
      try {
        const summary: TaskRunSummary = JSON.parse(
          NodeFS.readFileSync(NodePath.join(cacheRoot, entry, "last-summary.json"), "utf8"),
        );
        if (summary.tasks.some((task) => task.command === runCommand(run))) return summary;
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
}

/** Git, Vitest filters and cache keys use slash-separated paths on every host. */
export function relativeTestPath(base: string, target: string): string {
  return NodePath.relative(base, target).split(NodePath.sep).join("/");
}

/**
 * A cached test group ends its output with this marker and what became of each file it was given, so a
 * replayed group reports it too. check:changed reads it, and no other text a test prints, as coverage.
 */
export const TEST_FILES_MARKER = "__T3_TEST_FILES__=";
/**
 * What a group writes last. Without it, something stopped the group, or a worker left some of its files without a
 * result, so its exit code tells nothing about the files that no failure names.
 */
export const GROUP_TIME_MARKER = "__T3_GROUP_TIME__=";
/** The program each group runs with, in scripts/lib. */
export const TEST_GROUP_RUNNER = "run-cached-test-group.ts";

export const testGroupTask = (files: readonly string[]) =>
  "test-cache:" + NodeCrypto.createHash("sha256").update(files.join("\0")).digest("hex");

/**
 * Names, as a JSON string, one test file that runs a second time, because no worker or browser page
 * started it the first time. The second run prints it as it starts. check:changed's summary lists them.
 */
export const RETRIED_TEST_MARKER = "__T3_RETRIED_TEST__=";

/** The group runner's flag for a check:changed group, which passes the files its package's test config leaves out. */
export const ALLOW_EXCLUDED_FLAG = "--allow-excluded";

/** `skipped`: ran with no passing test. `excluded`: the package's test config leaves the file out. */
export type TestFileResult = "passed" | "skipped" | "excluded";

/** Resolve Git and caller spellings to the same entry without merging distinct links. */
export function testPathResolver(root: string) {
  const resolved = new Map<string, string | undefined>([["", ""]]);
  const entries = new Map<string, Set<string>>();
  function resolve(file: string): string | undefined {
    if (resolved.has(file)) return resolved.get(file);
    const slash = file.lastIndexOf("/");
    const name = file.slice(slash + 1);
    if (name === ".." || NodePath.isAbsolute(file)) return undefined;
    const parent = resolve(slash < 0 ? "" : file.slice(0, slash));
    if (parent === undefined) return undefined;
    const directory = NodePath.join(root, parent);
    let names = entries.get(directory);
    if (!names) {
      try {
        names = new Set(NodeFS.readdirSync(directory));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        resolved.set(file, undefined);
        return undefined;
      }
      entries.set(directory, names);
    }
    let entry: string | undefined = name;
    if (!names.has(name)) {
      const target = NodePath.join(directory, name);
      const identity = NodeFS.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (!identity) {
        entry = undefined;
      } else {
        const sameEntry = (alternate: string) => {
          const info = NodeFS.lstatSync(NodePath.join(directory, alternate), {
            bigint: true,
            throwIfNoEntry: false,
          });
          return info?.dev === identity.dev && info.ino === identity.ino;
        };
        const nativeName = NodePath.basename(NodeFS.realpathSync.native(target));
        if (names.has(nativeName) && sameEntry(nativeName)) {
          entry = nativeName;
        } else {
          // Some filesystems preserve the caller's spelling in realpath.
          const matches = [...names].filter(sameEntry);
          if (matches.length !== 1)
            throw new Error(`Cannot determine the directory entry for ${target}`);
          entry = matches[0];
        }
      }
    }
    const canonical = entry === undefined ? undefined : NodePath.posix.join(parent, entry);
    resolved.set(file, canonical);
    return canonical;
  }
  return resolve;
}

export function quoteArgument(value: string) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

// Keep a large selection out of argv and the environment block, especially on Windows.
const requestFile = "T3_CHECK_CHANGED_TEST_REQUEST";
// check:changed passes a test its package's config leaves out, so a filter such as a file name or
// -t would pass a test it never ran, and shell syntax such as `||` would hide a failure.
const CHANGED_TEST_SCRIPT =
  /^vp test run(?: --passWithNoTests| --(?:config|dir|project) (?!-)[\w.@/:+=,-]+)*$/;
/** Whether check:changed can run a package's tests under this `test` script. */
export const isChangedTestScript = (command: string) => CHANGED_TEST_SCRIPT.test(command);
const changedTestEnv = "T3_CHECK_CHANGED_TEST_RUNTIME";
const testInstallEnv = "T3_CHECK_CHANGED_TEST_INSTALL";
const testWorkersEnv = "T3CODE_TEST_MAX_WORKERS";
const checkoutEnv = "T3_CHECK_CHANGED_TEST_CHECKOUT";
/**
 * The commit a check runs at. No task's key holds it: a group's runner reads it through Vite+'s
 * runner client, which adds it to that group's key, only when the group's tests read this checkout's
 * Git state.
 */
export const CHECKOUT_HEAD_ENV = "T3_CHECK_CHANGED_TEST_HEAD";
/** Where the canary test of a cache comparison finds its inputs. Unset in every other run. */
export const CANARY_FOLDER_ENV = "T3_CACHE_CANARY_FOLDER";
const searchPathEnv = "T3_CHECK_CHANGED_TEST_PATH";
const workspaceRoot = NodePath.resolve(import.meta.dirname, "../..");
// Tests run without the user's global Git config, as on CI. Git for Windows maps /dev/null too.
const testGitEnv = { GIT_CONFIG_GLOBAL: "/dev/null" };
const testEnv = [
  changedTestEnv,
  ...Object.keys(testGitEnv),
  testInstallEnv,
  checkoutEnv,
  searchPathEnv,
  // DEFAULT_UNTRACKED_ENV in vite-task a3c087a (Vite+ 1.4.0), less PWD, PATH, TMP and TEMP:
  // PWD/PATH name this checkout, and TMP/TEMP/TMPDIR point to each step's ephemeral temp directory.
  "HOME",
  "USER",
  "TZ",
  "LANG",
  "SHELL",
  "XDG_RUNTIME_DIR",
  "XAUTHORITY",
  "DBUS_SESSION_BUS_ADDRESS",
  "CI",
  "!NODE_OPTIONS",
  "!COREPACK_*",
  "NPM_CONFIG_STORE_DIR",
  "PNPM_HOME",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "LIBPATH",
  "DISPLAY",
  "VERCEL",
  "VERCEL_ENV",
  "VERCEL_URL",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "!NEXT_*",
  "USE_OUTPUT_FOR_EDGE_FUNCTIONS",
  "NOW_BUILDER",
  "VC_MICROFRONTENDS_CONFIG_FILE_NAME",
  "GITHUB_ACTIONS",
  "GITHUB_REF",
  "GITHUB_REPOSITORY",
  "!RUNNER_*",
  "!ACTIONS_ID_TOKEN_REQUEST_URL",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "WINDIR",
  "PATHEXT",
  "ProgramFiles",
  "ProgramFiles[(]x86[)]",
  // Without it, Windows PowerShell takes about 20 seconds instead of a quarter of one to load a
  // module (Add-Type, the CIM cmdlets), so tests that run PowerShell for worktrees or processes time out.
  "PSModulePath",
  "ELECTRON_RUN_AS_NODE",
  "JB_INTERPRETER",
  "_JETBRAINS_TEST_RUNNER_RUN_SCOPE_TYPE",
  "!JB_IDE_*",
  "!VSCODE_*",
  "!DOCKER_*",
  "!BUILDKIT_*",
  "!COMPOSE_*",
  "PLAYWRIGHT_BROWSERS_PATH",
  "PLAYWRIGHT_CACHE_FIXTURE",
  "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
  "VP_HOME",
  "VP_NODE_VERSION",
  "VP_REMOTE_CACHE",
  // Transient per-invocation and shim-injected Vite+ runner metadata (for example,
  // VP_PATH_INJECTED_TOOLS differs between `vp run` and direct `node` invocations) that does not
  // affect test behavior. Actual PATH, Node runtime, and installed Vite+ version are already keyed
  // via T3_CHECK_CHANGED_TEST_PATH, T3_CHECK_CHANGED_TEST_RUNTIME, and T3_CHECK_CHANGED_TEST_INSTALL.
  "!VP_RUN",
  "!VP_PATH_INJECTED_TOOLS",
  "!VP_CLI_BIN",
  "!VP_RAW_SUBCOMMAND",
  "!VP_USER_AGENT",
  "!VP_PACKAGE_NAME",
  "!VP_RUN_IPC_NAME",
  "!VP_RUN_NODE_CLIENT_PATH",
  "!VP_RUN_CONCURRENCY_LIMIT",
  "!VP_TOOL_RECURSION",
  "!VP_SHIM_TOOL",
  "!VP_EMIT_MILESTONES",
  "!VP_RESOLVING_CONFIG_METADATA",
  "LC_ALL",
  "LC_CTYPE",
  "LC_TIME",
  "LC_MESSAGES",
  "LC_COLLATE",
  "LC_NUMERIC",
  "LC_MONETARY",
  "NODE_ENV",
  "VITE_HTTP_URL",
  "VITE_WS_URL",
  "VITE_DEV_SERVER_URL",
  "VITE_HOSTED_APP_CHANNEL",
  "VITE_HOSTED_APP_URL",
  "VITE_RELEASE_CHANNEL",
  "VITE_T3CODE_RELAY_URL",
  "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
  "VITE_CLERK_JWT_TEMPLATE",
  "VITE_CLERK_PUBLISHABLE_KEY",
  "VITE_RELAY_OTLP_TRACES_URL",
  "VITE_RELAY_OTLP_TRACES_DATASET",
  "!VITE_CACHE_PATH",
  "VITEST",
  // A slot wrapper sets it to the machine's width at that moment, and Vitest reads it over the worker
  // count check:changed gives each group.
  "!VITEST_MAX_WORKERS",
  CANARY_FOLDER_ENV,
  "T3_TEST_HOST_CAPABILITIES",
  "T3_TEST_LIVE_CLAUDE_REVIEW",
  "T3_TEST_LIVE_CLAUDE_REVIEW_MODEL",
  "T3_TEST_NU_PATH",
  // Sign-ins and run ids differ per chat and per run. Withheld, not untracked, so no test depends on
  // one that its key does not hold. Last, so that it also covers the patterns above.
  "!*_TOKEN",
];

export function changedTestRuntime(
  platform: string,
  architecture: string,
  capabilities: Record<string, boolean>,
  git: GitEnvironment | null,
) {
  // Tests skip cases as root that another user runs, some name paths after the user, and some
  // check the modes of files they create, which the umask narrows.
  const user = process.getuid?.() ?? null;
  const umask = process.umask();
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([process.version, platform, architecture, user, umask, capabilities, git]),
    )
    .digest("hex");
}

const GIT_PROBE_TIMEOUT_MS = 30_000;
const sha256 = (data: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");
const GIT_DEFAULT_FILES = ["ignore", "attributes"] as const;

export interface GitEnvironment {
  readonly version: string;
  readonly config: string;
  readonly defaults: Readonly<Record<(typeof GIT_DEFAULT_FILES)[number], string | null>>;
}

/**
 * What git reads in a test beyond the repositories it makes: its version, the system config, and
 * the per-user ignore and attributes files it reads by default. Tests get no other GIT_* variable
 * and no XDG_CONFIG_HOME. Files and programs the system config names belong to the machine, as
 * git itself does.
 */
export function gitEnvironment(env: NodeJS.ProcessEnv = process.env): GitEnvironment | null {
  const gitEnv = {
    ...Object.fromEntries(
      Object.entries(env).filter(([key]) => !key.startsWith("GIT_") && key !== "XDG_CONFIG_HOME"),
    ),
    ...testGitEnv,
  };
  const git = (args: ReadonlyArray<string>) => {
    const result = rerunAfterTimeout(() => {
      const probe = NodeChildProcess.spawnSync("git", args, {
        cwd: NodeOS.tmpdir(),
        env: gitEnv,
        timeout: GIT_PROBE_TIMEOUT_MS,
        maxBuffer: GIT_OUTPUT_MAX_BYTES,
      });
      if (probe.error && "code" in probe.error && probe.error.code === "ETIMEDOUT")
        throw probe.error;
      return probe;
    });
    if (result.error) {
      if ("code" in result.error && result.error.code === "ENOENT") return undefined;
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
    }
    // Raw bytes: decoding would read two paths that differ in a byte invalid in UTF-8 as one.
    return result.stdout;
  };
  const version = git(["version"]);
  if (version === undefined) return null;
  const config = git(["config", "-z", "--list", "--show-scope", "--show-origin"]) ?? "";
  const home = env.HOME || NodeOS.homedir();
  const defaultFile = (name: (typeof GIT_DEFAULT_FILES)[number]) => {
    const content = unlessAbsent(() =>
      NodeFS.readFileSync(NodePath.join(home, ".config/git", name)),
    );
    return content === undefined ? null : sha256(content);
  };
  return {
    version: version.toString().trim(),
    config: sha256(config),
    defaults: { ignore: defaultFile("ignore"), attributes: defaultFile("attributes") },
  };
}

/**
 * Names what differs between two probes, so a discarded test step says whether an update replaced
 * git or a tool wrote a file git reads.
 */
export function gitEnvironmentChanges(before: GitEnvironment | null, after: GitEnvironment | null) {
  const changes: string[] = [];
  if (before?.version !== after?.version) {
    const version = (probe: GitEnvironment | null) =>
      probe === null ? "no git" : probe.version.replace(/^git version /, "");
    const from = version(before);
    const to = version(after);
    changes.push(from === to ? "Git's version output" : `git, which changed from ${from} to ${to}`);
  }
  if (before === null || after === null) return changes;
  if (before.config !== after.config) changes.push("Git's system config");
  for (const name of GIT_DEFAULT_FILES) {
    if (before.defaults[name] !== after.defaults[name]) changes.push(`~/.config/git/${name}`);
  }
  return changes;
}

const readInstallFile = (file: string) => unlessAbsent(() => NodeFS.readFileSync(file));

export function installFingerprint(root = workspaceRoot) {
  const modules = NodePath.join(root, "node_modules");
  const lock = readInstallFile(NodePath.join(modules, ".pnpm", "lock.yaml"));
  const manifest = readInstallFile(NodePath.join(modules, ".modules.yaml"));
  const hash = NodeCrypto.createHash("sha256")
    .update(lock ?? "")
    .update("\0");
  if (!manifest) return hash.digest("hex");

  let normalized: unknown;
  try {
    normalized = JSON.parse(manifest.toString());
  } catch {
    return hash.update(manifest).digest("hex");
  }
  if (typeof normalized === "object" && normalized !== null && "prunedAt" in normalized) {
    delete normalized.prunedAt;
  }
  return hash.update(JSON.stringify(normalized)).digest("hex");
}

// The folders every Windows reader of a search path takes as they are written: it can drop a space or
// a quote where a name ends, and takes no path past 260 characters, the program's name included.
const PLAIN_WINDOWS_FOLDER = /^[a-z]:(?!.* (?:\\|$))[\w \\.@+~-]{1,200}$/i;

// A search path entry as the key states it: one inside the checkout is relative to it, so that two
// checkouts compare equal, if it surely names one folder, its part above the checkout included. The
// checkout stands beside one that leads elsewhere by where a command starts: `bin`, an empty entry
// (Windows skips it), and on Windows `\tools`.
function searchPathEntry(
  entry: string,
  isCertain: boolean,
  root: string,
  path: typeof NodePath.posix,
) {
  const isInside =
    path.normalize(entry) === entry && `${entry}${path.sep}`.startsWith(root + path.sep);
  if (isInside && isCertain) return { checkout: entry.slice(root.length) };
  const standsAlone = path.sep === "\\" ? /^(?:$|[a-z]:[\\/])/i : /^\//;
  return standsAlone.test(entry) ? entry : { root, entry };
}

// PowerShell drops the blanks around an entry, and skips one that then equals an earlier one
// whatever its case. So none of the entries with one such spelling surely is a folder it searches.
const entrySpelling = (entry: string) => nameKey(entry).replace(/[\s\u0085]/g, "");

// A shell can read more than a folder in an entry: dash loads functions from `folder%func`, and ksh
// runs its own built-ins for `/opt/ast/bin` and follows a `.paths` file. `/proc/self/cwd` and `/dev/fd`
// are other folders for each process. At a longer entry a search can end, as the system takes no path
// past 1,024 bytes on macOS, the program's name included.
const PLAIN_FOLDER = /^(?!\/(?:opt\/ast|proc|dev)(?:\/|$))[\w /.@+-]{1,512}(?<! )$/;
const KSH_PATHS_FILE = ".paths";
// A key states for each folder which ones come before it, so its size grows with the square of this.
const MAX_ORDERED_FOLDERS = 256;
// macOS gives up at a path that leads through more links than this, and Linux at one of over 40.
const MAX_FOLDER_LINKS = 32;
// Enough for one change: a reading before it, the one it falls into, and two that agree after it.
const MAX_ORDER_READINGS = 4;

// PowerShell starts `tool.ps1` as `tool`, so a name counts up to its first dot, as a disk compares it.
const programName = (key: string) => key.replace(/\..*$/s, "");

const hasCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;

// Where the links of an absolute folder lead, or null when that is not a plain folder at every step.
// Each step is read once, since another process can remove or replace a link meanwhile.
function realFolder(folder: string): string | null {
  const names = folder.split("/");
  let place = "/";
  let links = 0;
  while (names.length > 0) {
    const step = NodePath.join(place, names.shift()!);
    if (!PLAIN_FOLDER.test(step)) return null;
    try {
      const target = NodeFS.readlinkSync(step);
      // In `link/../bin` the system climbs from where the link leads.
      if (NodePath.normalize(target) !== target || ++links > MAX_FOLDER_LINKS) return null;
      names.unshift(...NodePath.resolve(place, target).split("/"));
      place = "/";
    } catch (error) {
      // Not a link, or nothing there.
      if (!hasCode(error, "EINVAL") && !hasCode(error, "ENOENT")) return null;
      place = step;
    }
  }
  return place;
}

// The names a command can find in a search path folder, none in a missing one, or null when they are
// not certain, as in a relative folder: it depends on where the command starts.
function programNames(folder: string): ReadonlySet<string> | null {
  if (!PLAIN_FOLDER.test(folder) || NodePath.resolve(folder) !== folder) return null;
  const real = realFolder(folder);
  if (real === null) return null;
  try {
    const files = NodeFS.readdirSync(real).map(nameKey);
    return files.includes(KSH_PATHS_FILE) ? null : new Set(files.map(programName));
  } catch (error) {
    // A search for a missing program that ends at a file, or below one, reports another error.
    return hasCode(error, "ENOENT") ? new Set() : null;
  }
}

/**
 * What a search path finds: each folder with the earlier ones that hold a name it holds too. Orders
 * with one key lead every name to the same program, so they share test results: a check's shell or
 * a restarted server lists the same folders in another order, or one of them twice. A folder whose
 * names are not certain shares them with every other.
 */
export function searchPathKey(
  searchPath: string,
  root = workspaceRoot,
  path: typeof NodePath.posix = NodePath,
) {
  const entries = searchPath.split(path.delimiter);
  const folders = new Set(entries);
  const spellings = [...Map.groupBy(folders, entrySpelling).values()];
  const unmistakable = new Set(spellings.filter((alike) => alike.length === 1).flat());
  const windows = path.delimiter === ";";
  // The order as written. Hashed too: Linux starts no process with a variable of 128 KiB, and this
  // text can outgrow PATH.
  const exactOrder = () => {
    const isCertain = (entry: string) =>
      windows && PLAIN_WINDOWS_FOLDER.test(entry) && unmistakable.has(entry);
    const exact = entries.map((entry) => searchPathEntry(entry, isCertain(entry), root, path));
    return sha256(JSON.stringify(exact));
  };
  // Windows also finds programs by PATHEXT suffixes and short names, and an empty search path finds
  // none, while one of empty entries finds those of the folder a command runs in.
  if (windows || searchPath === "" || folders.size > MAX_ORDERED_FOLDERS) return exactOrder();
  const readOrder = () => {
    const ordered: Array<{ id: string; names: ReadonlySet<string> | null; earlier: string[] }> = [];
    for (const entry of folders) {
      const names = unmistakable.has(entry) ? programNames(entry) : null;
      const sharing = ordered.filter((other) => !names || !other.names?.isDisjointFrom(names));
      const earlier = sharing.map(({ id }) => id).sort();
      const id = JSON.stringify(searchPathEntry(entry, names !== null, root, path));
      ordered.push({ id, names, earlier });
    }
    const lines = ordered.map(({ id, earlier }) => JSON.stringify([id, ...earlier])).sort();
    return sha256(lines.join("\n"));
  };
  // Another process can change the folders meanwhile, and an order read from both states can call
  // folders independent that share a program in each. A change falls into at most one of two readings,
  // so when two in a row agree, that is the order of one state.
  let order = readOrder();
  for (let readings = 2; readings <= MAX_ORDER_READINGS; readings += 1) {
    const again = readOrder();
    if (again === order) return order;
    order = again;
  }
  return exactOrder();
}

export function changedTestRequestEnv(
  file: string,
  runtime: string,
  workers: number,
  cache: string,
  checkout: string,
  head: string,
  install = installFingerprint(),
  source: NodeJS.ProcessEnv = process.env,
  path: typeof NodePath.posix = NodePath,
) {
  // Vite+ passes whole families untracked by default, and Vite loads VITE_* even
  // through task exclusions. Withhold unlisted names before the runner starts.
  const overrides: NodeJS.ProcessEnv = {};
  for (const name of Object.keys(source)) {
    if (
      /^(?:VERCEL|GITHUB|VITE|PLAYWRIGHT|VP|LC)_/i.test(name) &&
      !testEnv.includes(name.toUpperCase())
    ) {
      overrides[name] = undefined;
    }
  }
  // Codex adds a temporary wrapper directory to each chat. Remove it from both the
  // child search path and its fingerprint so a replay cannot hide a different executable.
  const windows = path.delimiter === ";";
  const aliases = windows
    ? Object.keys(source)
        .filter((name) => name.toUpperCase() === "PATH")
        .sort()
    : [];
  const searchPath = (
    source.PATH ??
    aliases.map((key) => source[key]).find((value) => value !== undefined) ??
    ""
  )
    .split(path.delimiter)
    .filter((entry) => {
      const directory = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
      return !/[\\/]tmp[\\/]arg0(?:-\w+)?[\\/]codex-arg0[\w-]+[\\/]?$/.test(directory);
    })
    .join(path.delimiter);
  for (const key of aliases) overrides[key] = searchPath;
  return {
    ...overrides,
    [requestFile]: file,
    [CHECKOUT_HEAD_ENV]: head,
    [changedTestEnv]: runtime,
    [testInstallEnv]: install,
    T3_CACHED_TESTS: "",
    [testWorkersEnv]: String(workers),
    [checkoutEnv]: checkout,
    PATH: searchPath,
    [searchPathEnv]: searchPathKey(searchPath, workspaceRoot, path),
    VITE_CACHE_PATH: cache,
    ...testGitEnv,
  };
}

// check:changed's groups average this many files and hold at most twice as many. A changed input
// reruns its whole group, while each group boots its own Vitest inside its server chain.
export const CHANGED_TEST_GROUP_SIZE = 4;
export const TEST_STEP_PREFIX = "t3-cct-";
export const TEST_GROUP_PREFIX = "g-";

// Cap concurrent apps/server test chains so parallel Vitest processes do not contend on CPU or RAM.
export const MAX_SERVER_CHAINS = 4;

/**
 * How the test step of check:changed shares its slots. A group running alone keeps about one core
 * busy, so up to three slots each run a group of their own; more slots give each group several workers.
 */
export function shareTestSlots(
  slots: number,
  groups: { readonly server: number; readonly other: number },
) {
  const serverChains = Math.max(
    1,
    slots <= 3 ? slots : Math.min(MAX_SERVER_CHAINS, Math.floor(slots / 2)),
  );
  const runningServerGroups = Math.min(groups.server, serverChains);
  const wanted = slots <= 3 ? slots : Math.max(2, Math.floor(slots / 3), runningServerGroups);
  const groupsAtOnce = Math.max(1, Math.min(wanted, runningServerGroups + groups.other));
  return {
    serverChains,
    groupsAtOnce,
    workers: Math.max(1, Math.floor(slots / groupsAtOnce)),
  };
}

// Windows cannot start a process whose command line passes 32,767 characters, and vp passes
// its arguments on to the tool it starts, so a long list of paths runs in several steps.
export const ARGUMENT_CHARACTERS = 24_000;

// A leading U+FEFF is part of the first name, so neither decoder drops it.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossyUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function gitPath(name: Uint8Array) {
  try {
    return strictUtf8.decode(name);
  } catch {
    throw new Error(`A file name is not UTF-8, so rename it: ${lossyUtf8.decode(name)}`);
  }
}

/**
 * The paths of a `git -z` listing. A lossy decode would name a file that is not on disk, so a test
 * whose name is not UTF-8 would drop out of the run unseen.
 */
export function gitPaths(stdout: Uint8Array) {
  const paths: Array<string> = [];
  let start = 0;
  for (let end = stdout.indexOf(0); end !== -1; end = stdout.indexOf(0, start)) {
    paths.push(gitPath(stdout.subarray(start, end)));
    start = end + 1;
  }
  paths.push(gitPath(stdout.subarray(start)));
  return paths;
}

export function matchesTestPath(file: string, filters: ReadonlyArray<string | undefined>) {
  return (
    filters.length === 0 ||
    filters.some(
      (filter) =>
        filter !== undefined && (filter === "" || file === filter || file.startsWith(`${filter}/`)),
    )
  );
}

export const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

// Vitest reads a backslash in a name it discovers as a path separator, so such a test never
// matches its group, and check:changed, which lets a group's config leave files out, would skip it.
function refuseBackslashNames(files: Array<string>) {
  const unrunnable = files.filter((file) => file.includes("\\"));
  if (unrunnable.length) {
    throw new Error(
      `Vitest cannot run a test whose path holds a backslash, so rename it: ${unrunnable.join(", ")}`,
    );
  }
}

const ABSENT = new Set(["ENOENT", "ENOTDIR"]);

/** What `read` finds at a path, or undefined when nothing is there, as under a file. */
export function unlessAbsent<A>(read: () => A): A | undefined {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && "code" in error && ABSENT.has(String(error.code)))
      return undefined;
    throw error;
  }
}

const ASCII = /^\p{ASCII}*$/u;
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/** Whether a regular file is at `path`, following symlinks. */
export const isFileAt = (path: string) =>
  unlessAbsent(() => NodeFS.statSync(path))?.isFile() === true;

/**
 * A name as a disk that ignores case and Unicode normalization compares it, folded one character
 * at a time as full case folding does: `ß`, `ẞ` and `ss` key alike, and so does a final sigma.
 * Default-ignorable code points, such as a zero-width joiner, which such disks may skip, drop out.
 */
export const nameKey = (name: string) =>
  ASCII.test(name)
    ? name.toLowerCase()
    : Array.from(name.normalize("NFC").replace(DEFAULT_IGNORABLE, ""), (character) =>
        character.toLowerCase().toUpperCase().toLowerCase(),
      )
        .join("")
        .normalize("NFC");

/** Vendored read-only references, as any spelling of `.repos` a disk takes for it: no workspace
 * builds or tests the files in them. */
export const isReferenceRepoPath = (file: string) => nameKey(file).startsWith(".repos/");

/** Whether `file` is a test this repository runs, by its name. */
export const isTestFile = (file: string) => TEST_FILE.test(file) && !isReferenceRepoPath(file);

// A colon cannot start a Windows filename. Unmarked files in a Windows test list are explicit.
export const EDITED_TEST = ":edited:";

function packageArgument(root: string, directory: string, file: string, prefix = ""): string {
  return quoteArgument(prefix + "./" + relativeTestPath(directory, NodePath.join(root, file)));
}

function resolveTestPackages(
  root: string,
  files: ReadonlyArray<string>,
  uncached: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  priority: ReadonlyArray<string> = [],
  anyOrder: ReadonlyArray<string> = [],
) {
  // The group runner takes only the files Vitest reports, which it spells as the disk does, so each
  // test, and each uncached test, goes by that spelling. A deleted test keeps its own.
  const resolve = testPathResolver(root);
  const onDisk = (file: string) => resolve(file) ?? file;
  const hostUncached =
    platform === "darwin"
      ? darwinNativeProcessTests
      : platform === "linux"
        ? linuxNativeProcessTests
        : [];
  const uncachedFiles = new Set([...hostUncached, ...uncached].map(onDisk));
  const priorityFiles = new Set(priority.map(onDisk));
  const anyOrderFiles = new Set(anyOrder.map(onDisk));
  const sorted = [...new Set(files.map(onDisk))].sort();
  const testScripts = new Map<string, string | undefined>();
  const testScript = (directory: string) => {
    if (!testScripts.has(directory)) {
      const file = NodePath.join(directory, "package.json");
      const manifest: unknown = NodeFS.existsSync(file)
        ? JSON.parse(NodeFS.readFileSync(file, "utf8"))
        : undefined;
      testScripts.set(
        directory,
        typeof manifest === "object" &&
          manifest !== null &&
          "scripts" in manifest &&
          typeof manifest.scripts === "object" &&
          manifest.scripts !== null &&
          "test" in manifest.scripts &&
          typeof manifest.scripts.test === "string"
          ? manifest.scripts.test
          : undefined,
      );
    }
    return testScripts.get(directory);
  };
  const packages = new Map<string, Array<string>>();
  for (const file of sorted) {
    const full = NodePath.join(root, file);
    if (
      platform === "darwin" &&
      !uncachedFiles.has(file) &&
      isFileAt(full) &&
      importsNativeToolUser(NodeFS.readFileSync(full, "utf8"))
    ) {
      uncachedFiles.add(file);
    }
    // A package without a test script runs its tests in the enclosing package's suite.
    let directory = NodePath.dirname(full);
    while (directory !== root && testScript(directory) === undefined) {
      const parent = NodePath.dirname(directory);
      if (parent === directory) {
        directory = root;
        break;
      }
      directory = parent;
    }
    const entries = packages.get(directory) ?? [];
    entries.push(file);
    packages.set(directory, entries);
  }
  return { packages, testScript, uncachedFiles, priorityFiles, anyOrderFiles, onDisk };
}

function groupPackageTestFiles(
  root: string,
  directory: string,
  entries: ReadonlyArray<string>,
  groupSize: number,
  uncachedFiles: ReadonlySet<string>,
  recorded?: ReadonlyArray<ReadonlyArray<string>>,
): Array<ReadonlyArray<string>> {
  if (recorded !== undefined) {
    const own = new Set(entries);
    return recorded.filter((group) => own.has(groupFiles(group)[0]!));
  }
  const cacheable = entries.filter((file) => !uncachedFiles.has(file));
  const groups: Array<ReadonlyArray<string>> = [];
  let group: Array<string> = [];
  let length = 0;
  const close = () => {
    groups.push(group);
    group = [];
    length = 0;
  };
  for (const file of cacheable) {
    const characters = packageArgument(root, directory, file).length + 1;
    if (group.length > 0 && length + characters > ARGUMENT_CHARACTERS) close();
    group.push(file);
    length += characters;
    const hash = NodeCrypto.createHash("sha256").update(file).digest().readUInt32BE();
    if (hash % groupSize === 0 || group.length === 2 * groupSize) close();
  }
  if (group.length > 0) groups.push(group);
  groups.push(...entries.filter((file) => uncachedFiles.has(file)).map((file) => [file]));
  return groups;
}

/**
 * The recorded groups this checkout can run again exactly as they were: every file is still there,
 * in one package, and still cached. No run can replay any other group here.
 */
export function replayableGroups(
  recorded: ReadonlyArray<ReadonlyArray<string>>,
  uncached: ReadonlyArray<string>,
  root = workspaceRoot,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vite loads this before dependency installation; tests supply the platform directly.
  platform: NodeJS.Platform = process.platform,
) {
  const normalizedRoot = NodePath.resolve(root);
  const files = [...new Set(recorded.flatMap(groupFiles))].filter(
    (file) => isTestFile(file) && isFileAt(NodePath.join(normalizedRoot, file)),
  );
  const { packages, uncachedFiles } = resolveTestPackages(
    normalizedRoot,
    files,
    uncached,
    platform,
  );
  const owner = new Map(
    [...packages].flatMap(([directory, entries]) =>
      entries.filter((file) => !uncachedFiles.has(file)).map((file) => [file, directory] as const),
    ),
  );
  return recorded.filter((group) => {
    const files = groupFiles(group);
    const directory = owner.get(files[0] ?? "");
    return directory !== undefined && files.every((file) => owner.get(file) === directory);
  });
}

/**
 * Count the test groups `cachedTestTasks` will produce for `request`, those of `apps/server` apart.
 * Shares the exact package resolution and grouping logic so slot budgets match runnable groups.
 */
export function countTestGroups(
  request: {
    readonly files: ReadonlyArray<string>;
    readonly groupSize: number;
    readonly uncached?: ReadonlyArray<string>;
    readonly groups?: ReadonlyArray<ReadonlyArray<string>> | undefined;
  },
  root = workspaceRoot,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vite loads this before dependency installation; tests supply the platform directly.
  platform: NodeJS.Platform = process.platform,
) {
  if (!Number.isSafeInteger(request.groupSize) || request.groupSize < 1) {
    throw new Error("Invalid cached test request");
  }
  const normalizedRoot = NodePath.resolve(root);
  const { packages, uncachedFiles } = resolveTestPackages(
    normalizedRoot,
    request.files,
    request.uncached ?? [],
    platform,
  );
  const serverDirectory = NodePath.join(normalizedRoot, "apps", "server");
  const count = { server: 0, other: 0 };
  for (const [directory, entries] of packages) {
    count[directory === serverDirectory ? "server" : "other"] += groupPackageTestFiles(
      normalizedRoot,
      directory,
      entries,
      request.groupSize,
      uncachedFiles,
      request.groups,
    ).length;
  }
  return count;
}

// Workspaces whose unused exports `knip:check` reports.
const KNIP_EXPORT_WORKSPACES = [
  "apps/server",
  "apps/desktop",
  "apps/web",
  "packages/client-runtime",
  "packages/contracts",
  "packages/effect-acp",
  "packages/effect-codex-app-server",
  "packages/shared",
  "packages/ssh",
  "packages/tailscale",
  "packages/provider-core",
  "packages/provider-acp",
  "packages/provider-acp-registry",
  "packages/provider-testing",
  "packages/provider-pi",
  "packages/provider-muse",
  "packages/provider-opencode",
  "packages/provider-cursor",
  "packages/provider-fx",
  "packages/provider-grok",
  "packages/provider-kiro",
  "packages/secret-provider-core",
  "packages/secret-provider-definitions",
  "packages/secret-provider-onepassword",
  "packages/source-control-core",
  "packages/source-control-cursor-origin",
  "packages/source-control-definitions",
  "packages/source-control-azure-devops",
  "packages/source-control-bitbucket",
  "packages/source-control-forgejo",
  "packages/source-control-gitcafe",
  "packages/source-control-github",
  "packages/source-control-gitlab",
  "packages/source-control-testing",
  "packages/source-control-tanstack-source",
];

/**
 * Whether knip may read ignore patterns Vite+ cannot fingerprint: `.git/info/exclude`, under `.git`
 * which Vite+ skips, or, without a `.git` at the root, the `.gitignore` files above the workspace.
 * knip caches only while this is false, and anything unreadable here counts as true.
 */
export function knipReadsUntrackedIgnores(root: string): boolean {
  try {
    const dotGit = NodePath.join(root, ".git");
    const stat = NodeFS.statSync(dotGit, { throwIfNoEntry: false });
    let excludePath: string;
    if (stat?.isDirectory()) {
      excludePath = NodePath.join(dotGit, "info/exclude");
    } else if (stat?.isFile()) {
      const gitDir = /^gitdir:\s*(.+)$/.exec(NodeFS.readFileSync(dotGit, "utf8").trim())?.[1];
      if (gitDir === undefined) return true;
      excludePath = NodePath.resolve(root, gitDir, "info/exclude");
    } else {
      return true;
    }
    if (!NodeFS.statSync(excludePath, { throwIfNoEntry: false })?.isFile()) return false;
    return NodeFS.readFileSync(excludePath, "utf8")
      .split(/\r?\n/)
      .some((line) => line.trim() !== "" && !line.startsWith("#"));
  } catch {
    // Failing to read an ignore file must not break every `vp` command's config load.
    return true;
  }
}

export interface KnipCheckPass {
  readonly task: string;
  readonly args: string;
}

export const KNIP_CHECK_PASSES: ReadonlyArray<KnipCheckPass> = [
  {
    task: "knip:check:files",
    args: "--include files,dependencies --no-config-hints",
  },
  {
    task: "knip:check:exports",
    args: `${KNIP_EXPORT_WORKSPACES.map((workspace) => `--workspace ${workspace}`).join(" ")} --exports --preprocessor ./scripts/knip-schemas.ts --no-config-hints`,
  },
];

export const knipCheckPassArgs = (
  passes: ReadonlyArray<Pick<KnipCheckPass, "task">> = KNIP_CHECK_PASSES,
): Array<Array<string>> => passes.map(({ task }) => ["run", task]);

/**
 * The whole-repository checks that `knip:check` and check:changed run. Vite+ learns their inputs by
 * tracking the files they read, the directories they list and the files they probe for, so a
 * rebase over commits that touch none of those replays the result. They write nothing to restore.
 */
export function repositoryCheckTasks(
  root = workspaceRoot,
  passes: ReadonlyArray<KnipCheckPass> = KNIP_CHECK_PASSES,
): Record<string, CachedTestTask> {
  const check = (
    command: string,
    cached: boolean,
    exclude: Array<string> = [],
  ): CachedTestTask => ({
    command,
    cache: cached
      ? {
          env: [],
          // Both read packages through pnpm's links, and Vite+ hashes what a link points at rather
          // than the link, so a reinstall that only relinks a package must change a fingerprint.
          input: [{ auto: true }, "pnpm-lock.yaml", "node_modules/.pnpm/lock.yaml", ...exclude],
          output: [],
        }
      : false,
  });
  const knipCached = !knipReadsUntrackedIgnores(root);
  // Every landing adds a release note. knip has no Markdown compiler, so neither the notes' text nor
  // their presence changes its result.
  const releaseNotes = ["!docs/release-notes.md", "!docs/release-notes.d/**"];
  const knip = (args: string) => check(`knip ${args}`, knipCached, releaseNotes);
  return {
    "licenses:check": check("node scripts/check-third-party-licenses.ts", true),
    ...Object.fromEntries(passes.map(({ task, args }) => [task, knip(args)])),
  };
}

export function cachedTestTasks(
  raw: string | undefined,
  root = workspaceRoot,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vite loads this before dependency installation; tests supply the platform directly.
  platform: NodeJS.Platform = process.platform,
  onGroup?: (task: string, group: readonly string[]) => void,
): Record<string, CachedTestTask> {
  const normalizedRoot = NodePath.resolve(root);
  const file = process.env[requestFile];
  const changed = !raw && !!file;
  if (changed) raw = NodeFS.readFileSync(file, "utf8");
  if (!raw) return {};
  const request: unknown = JSON.parse(raw);
  if (
    typeof request !== "object" ||
    request === null ||
    !("files" in request) ||
    !Array.isArray(request.files) ||
    !("groupSize" in request) ||
    typeof request.groupSize !== "number" ||
    !Number.isSafeInteger(request.groupSize) ||
    request.groupSize < 1 ||
    // test:cached names its run to find its own summary; check:changed reads the one summary it
    // leaves, so its requests carry no run.
    ("run" in request && (typeof request.run !== "string" || !/^[\w-]+$/.test(request.run)))
  ) {
    throw new Error("Invalid cached test request");
  }
  const run = "run" in request && typeof request.run === "string" ? request.run : undefined;
  const names = (field: string, what: string): ReadonlyArray<string> => {
    const { [field]: value = [] }: Record<string, unknown> = { ...request };
    if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) {
      throw new Error(`Invalid ${what}`);
    }
    return value;
  };
  const uncached = names("uncached", "uncached test files");
  // check:changed also asks for the names of a request's tasks outside the run, to know which are left.
  const anyOrder = names("anyOrder", "random-order test files");
  const completed = changed ? names("completed", "completed test tasks") : [];
  const priority = changed ? names("priority", "priority test files") : [];
  const serverChains: unknown =
    changed && "serverChains" in request && request.serverChains !== undefined
      ? request.serverChains
      : 1;
  if (typeof serverChains !== "number" || !Number.isSafeInteger(serverChains) || serverChains < 1) {
    throw new Error("Invalid server test chain count");
  }
  const named = changed && "edited" in request;
  const edited = named ? names("edited", "edited test files") : [];
  // The cache audit runs recorded groups again as they were, whatever this checkout would group. check:changed names
  // its groups from the request itself, so a request passed as text has to give the same ones.
  const recorded: unknown = "groups" in request ? request.groups : undefined;
  const requested = new Set<unknown>(request.files);
  if (
    recorded !== undefined &&
    (!Array.isArray(recorded) ||
      !recorded.every(
        (group): group is Array<string> =>
          Array.isArray(group) &&
          groupFiles(group).length > 0 &&
          groupFiles(group).every((file) => typeof file === "string" && requested.has(file)),
      ))
  ) {
    throw new Error("Invalid recorded test groups");
  }
  const skip = new Set(completed);
  const files: Array<string> = [];
  for (const file of request.files) {
    if (
      typeof file !== "string" ||
      NodePath.isAbsolute(file) ||
      file.split(/[\\/]/).includes("..") ||
      !TEST_FILE.test(file)
    ) {
      throw new Error("Cached tests must be test files inside the checkout");
    }
    files.push(file);
  }
  refuseBackslashNames(files);
  const { packages, testScript, uncachedFiles, priorityFiles, anyOrderFiles, onDisk } =
    resolveTestPackages(normalizedRoot, files, uncached, platform, priority, anyOrder);
  const editedFiles = new Set(edited.map(onDisk));
  const tasks: Record<string, CachedTestTask> = {};
  const nodeCommand = [
    ...missingVitePlusTestEnv().map(([name, value]) => `${name}=${quoteArgument(value)}`),
    "node",
  ].join(" ");
  for (const [directory, entries] of packages) {
    const command = directory === normalizedRoot ? "vp test run" : testScript(directory)!;
    if (
      (changed && !isChangedTestScript(command)) ||
      (command !== "vp test run" && !command.startsWith("vp test run "))
    ) {
      throw new Error(`Unsupported test command in ${directory}: ${command}`);
    }
    const runner = relativeTestPath(
      directory,
      NodePath.join(normalizedRoot, "scripts/lib", TEST_GROUP_RUNNER),
    );
    // check:changed runs the tests beside a change as `vp test run --passWithNoTests` would, so a
    // test the package's config leaves out passes there, while test:cached and a job whose caller
    // named its files refuse one.
    const mode = changed ? (named ? " --require-all" : ` ${ALLOW_EXCLUDED_FLAG}`) : "";
    const program = `${nodeCommand} ${quoteArgument(runner)}${mode}`;

    // Each install has its own module cache, which separate Vitest runs would race to rebuild.
    const moduleCache = relativeTestPath(
      directory,
      NodePath.join(
        normalizedRoot,
        "node_modules/.vitest-cache/check-changed",
        process.env[testInstallEnv] ?? "",
      ),
    );
    const options = (allowEmpty: boolean) =>
      `${command.slice("vp test run".length)}${allowEmpty ? " --passWithNoTests" : ""}${changed ? ` --fsModuleCachePath ${quoteArgument(moduleCache)}` : ""}`;
    const argument = (file: string) =>
      packageArgument(normalizedRoot, directory, file, editedFiles.has(file) ? EDITED_TEST : "");
    const groups = groupPackageTestFiles(
      normalizedRoot,
      directory,
      entries,
      request.groupSize,
      uncachedFiles,
      recorded,
    );
    const server = changed && directory === NodePath.join(normalizedRoot, "apps", "server");
    // A file in `anyOrder` runs once more, alone and in random order, right after its group: never
    // beside it, and a test that fails in file order too is reported from there first.
    const activeGroups = groups
      .map((group) => ({
        priority: group.some((file) => priorityFiles.has(file)),
        entries: [
          group,
          ...group.filter((file) => anyOrderFiles.has(file)).map((file) => [ANY_ORDER_FLAG, file]),
        ]
          .map((entry) => ({ group: entry, files: groupFiles(entry), task: testGroupTask(entry) }))
          .filter(({ task }) => !skip.has(task)),
      }))
      .filter(({ entries }) => entries.length > 0);
    let chains = activeGroups.map(({ entries }) => entries);
    const prerequisites = new Map<string, ReadonlyArray<string>>();
    if (server) {
      // Balance server groups across K serial chains by duration-weighted LPT, then move each
      // chain's directly affected groups to its front without changing group membership,
      // chain loads, commands, or cache keys.
      const duration = serverDurationMs(readServerDurations(normalizedRoot), platform);
      chains = balanceByDuration(
        activeGroups.map((group) => ({
          ...group,
          weight: group.entries
            .flatMap(({ files }) => files)
            .reduce((total, file) => total + duration(file), 0),
        })),
        serverChains,
      ).map((chain) =>
        [true, false].flatMap((first) =>
          chain.filter(({ priority }) => priority === first).flatMap(({ entries }) => entries),
        ),
      );
    } else if (priorityFiles.size > 0) {
      const direct = activeGroups
        .filter(({ priority }) => priority)
        .flatMap(({ entries }) =>
          entries.filter(({ group }) => !isAnyOrder(group)).map(({ task }) => task),
        );
      for (const { priority, entries } of activeGroups) {
        if (!priority) prerequisites.set(entries[0]!.task, direct);
      }
    }
    for (const chain of chains) {
      for (const [index, { task }] of chain.slice(1).entries()) {
        prerequisites.set(task, [chain[index]!.task]);
      }
    }
    for (const { group, files, task } of activeGroups.flatMap(({ entries }) => entries)) {
      onGroup?.(task, group);
      const dependsOn: Array<string> = [];
      if (run !== undefined) dependsOn.push(runTask);
      dependsOn.push(...(prerequisites.get(task) ?? []));
      const uncachedGroup = uncachedFiles.has(files[0]!);
      // Vite+ reports VITE_CACHE_PATH to Vite's loadEnv and keys the group by it, so it is set
      // empty here and removed again in each test by packages/shared/src/testing/providerEnv.ts.
      const prefix = changed ? `${uncachedGroup ? `${requestFile}= ` : ""}VITE_CACHE_PATH= ` : "";
      const allowEmpty =
        changed &&
        (!named || files.some((file) => editedFiles.has(file))) &&
        !command.split(/\s+/).includes("--passWithNoTests");
      tasks[task] = {
        command: `${prefix}${program}${isAnyOrder(group) ? ` ${ANY_ORDER_FLAG}` : ""} ${files.map(argument).join(" ")} --${options(allowEmpty)}`,
        ...(directory === normalizedRoot
          ? {}
          : { cwd: relativeTestPath(normalizedRoot, directory) }),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
        cache: uncachedGroup
          ? false
          : {
              env: [...Object.keys(vitePlusTestDefaults), ...(changed ? testEnv : [])],
              // Vitest reads and rewrites these caches while running otherwise unchanged tests.
              input: [
                { auto: true },
                "!**/node_modules/.vite/**",
                "!**/node_modules/.vitest-cache/**",
                ...(changed
                  ? [
                      // A linked worktree stores an absolute gitdir pointer here.
                      "!.git",
                      "!.git/**",
                      "!**/*.tsbuildinfo",
                    ].map((pattern) => ({ pattern, base: "workspace" as const }))
                  : []),
              ],
              output: [],
              // Worker count (scripts/lib/test-workers.ts), the Windows job's report files and the
              // step's isolated temp directory reach tests without entering the cache key. Vite+
              // withholds a name that `env` excludes with "!", even when it is listed here.
              untrackedEnv: changed
                ? [
                    testWorkersEnv,
                    "T3_CI_WINDOWS_RECEIPT",
                    "T3_CI_WINDOWS_OUTLIERS",
                    "T3_CI_WINDOWS_JOB_START",
                    "TMP",
                    "TEMP",
                    "TMPDIR",
                  ]
                : // Vite+'s untracked defaults lack it; see testEnv.
                  ["PSModulePath"],
            },
      };
    }
  }
  return {
    ...tasks,
    ...(run === undefined ? {} : { [runTask]: { command: runCommand(run), cache: false } }),
    "test-cache": {
      command: 'node -e ""',
      dependsOn: Object.keys(tasks),
      cache: false,
    },
  };
}
