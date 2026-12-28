/**
 * Judges whether the commands that Git recorded (`GIT_TRACE2_EVENT`) only read. The caller refuses a
 * chat that changes what no record shows: how Git records, settings files edited without Git, and
 * what other programs read, above all PATH, which tool hosts change for every command.
 */

const GIT_TRACE2_ENV_VARS_ENV = "GIT_TRACE2_ENV_VARS";
const GIT_DIR_ENV = "GIT_DIR";
const GIT_WORK_TREE_ENV = "GIT_WORK_TREE";
const GIT_CONFIG_PARAMETERS_ENV = "GIT_CONFIG_PARAMETERS";
const GIT_CONFIG_COUNT_ENV = "GIT_CONFIG_COUNT";
/** More settings than this in `GIT_CONFIG_KEY_<n>` are refused unseen. */
const GIT_CONFIG_KEYS_REPORTED_MAX = 10;

/** Stands for no settings at all. */
const NO_SETTINGS_FILE = /^\/dev\/null$/u;
const PLAIN_PAGER = /^cat$/u;
/** Git also takes a file name here, and creates that file. */
const TRACE_SWITCH = /^(?:\d|true|false)$/iu;

/**
 * Variables that make a command that only reads start a program, write a file, or use other settings
 * or other data. Each may have the value the chat was launched with, because the user chose that
 * one, or a value that matches the pattern here.
 */
const LAUNCH_VALUE_ONLY: Readonly<Record<string, RegExp | null>> = {
  // Where Git finds its settings, which can name programs.
  HOME: null,
  XDG_CONFIG_HOME: null,
  GIT_CONFIG_GLOBAL: NO_SETTINGS_FILE,
  GIT_CONFIG_SYSTEM: NO_SETTINGS_FILE,
  GIT_CONFIG: null,
  // Programs.
  GIT_EXEC_PATH: null,
  GIT_SSH: null,
  GIT_SSH_COMMAND: null,
  GIT_PROXY_COMMAND: null,
  GIT_ASKPASS: null,
  SSH_ASKPASS: null,
  GIT_PAGER: PLAIN_PAGER,
  PAGER: PLAIN_PAGER,
  GIT_EXTERNAL_DIFF: null,
  GIT_TEST_FSMONITOR: null,
  // Other data than that of the repository in the record.
  GIT_COMMON_DIR: null,
  GIT_INDEX_FILE: null,
  GIT_OBJECT_DIRECTORY: null,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: null,
  GIT_SHALLOW_FILE: null,
  GIT_GRAFT_FILE: null,
  GIT_REPLACE_REF_BASE: null,
  GIT_REFERENCE_BACKEND: null,
  // Hides the branches of a remote on this machine, so that `fetch --prune` deletes them here.
  GIT_NAMESPACE: null,
  // Files Git writes for whoever debugs it.
  GIT_TRACE: TRACE_SWITCH,
  GIT_TRACE_BARE: TRACE_SWITCH,
  GIT_TRACE_CURL: TRACE_SWITCH,
  GIT_TRACE_FSCACHE: TRACE_SWITCH,
  GIT_TRACE_FSMONITOR: TRACE_SWITCH,
  GIT_TRACE_MEMPOOL: TRACE_SWITCH,
  GIT_TRACE_PACKET: TRACE_SWITCH,
  GIT_TRACE_PACKFILE: TRACE_SWITCH,
  GIT_TRACE_PACK_ACCESS: TRACE_SWITCH,
  GIT_TRACE_PERFORMANCE: TRACE_SWITCH,
  GIT_TRACE_REFS: TRACE_SWITCH,
  GIT_TRACE_SETUP: TRACE_SWITCH,
  GIT_TRACE_SHALLOW: TRACE_SWITCH,
  GIT_TRACE_WORKING_TREE_ENCODING: TRACE_SWITCH,
  GIT_TRACE2: TRACE_SWITCH,
  GIT_TRACE2_PERF: TRACE_SWITCH,
  // Git for Windows alone: a program, a log file, and files for the output.
  GIT_ASK_YESNO: null,
  GIT_STRACE_COMMANDS: null,
  GIT_REDIRECT_STDERR: null,
  GIT_REDIRECT_STDOUT: null,
};

/**
 * What Git must report with every command, wherever the variable was set. The list names itself, so a
 * command that changed it does not pass for one without any of these variables.
 */
export const COMMAND_REPORT_NAMES: ReadonlyArray<string> = [
  GIT_TRACE2_ENV_VARS_ENV,
  GIT_DIR_ENV,
  GIT_WORK_TREE_ENV,
  GIT_CONFIG_PARAMETERS_ENV,
  GIT_CONFIG_COUNT_ENV,
  ...Array.from({ length: GIT_CONFIG_KEYS_REPORTED_MAX }, (_, index) => `GIT_CONFIG_KEY_${index}`),
  ...Object.keys(LAUNCH_VALUE_ONLY),
];
export const COMMAND_REPORT = COMMAND_REPORT_NAMES.join(",");

/** Marks a `git version` that reports how one run of the chat was launched. */
export const TRACE2_CANARY_CONFIG_KEY = "advice.t3tracecanary";
const TRACE2_CANARY_RUN_KEY_RE = /^[0-9a-f]{64}$/u;

/** The variables Git reported with one command; it leaves out those that are unset or empty. */
export type ReportedEnvironment = Readonly<Record<string, string>>;

const UNCONDITIONAL_READ_ONLY_GIT_COMMANDS = new Set([
  "annotate",
  "blame",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-mailmap",
  "check-ref-format",
  "cherry",
  "count-objects",
  "describe",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "grep",
  "help",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "name-rev",
  "patch-id",
  "range-diff",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-branch",
  "show-ref",
  "status",
  "var",
  "verify-commit",
  "verify-pack",
  "verify-tag",
  "version",
]);

const REMOTE_CURL_HELPER_SUBCOMMANDS = new Set([
  "remote-ftp",
  "remote-ftps",
  "remote-http",
  "remote-https",
]);

const FETCH_INTERNAL_GIT_COMMANDS = new Set([
  "commit-graph",
  "fetch-pack",
  "gc",
  "index-pack",
  "maintenance",
  "multi-pack-index",
  "pack-objects",
  "prune-packed",
  "remote-ftp",
  "remote-ftps",
  "remote-http",
  "remote-https",
  "repack",
  "unpack-objects",
  "upload-pack",
]);

const REPO_FREE_READ_ONLY_GIT_COMMANDS = new Set([
  "_query_",
  "check-ref-format",
  "help",
  "patch-id",
  "version",
]);

const REMOTE_URL_PREFIX_RE = /^(?:https?|ssh|git|ftps?):\/\//iu;
const CONFIGURED_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

const isAbsoluteTargetPath = (value: string): boolean =>
  value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\");

const GLOBAL_GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--config-env",
  "--git-dir",
  "--namespace",
  "--super-prefix",
  "--work-tree",
]);

const GLOBAL_GIT_FLAGS = new Set([
  "--bare",
  "--glob-pathspecs",
  "--html-path",
  "--icase-pathspecs",
  "--info-path",
  "--literal-pathspecs",
  "--man-path",
  "--no-advice",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-pager",
  "--no-replace-objects",
  "--noglob-pathspecs",
  "-P",
  "-p",
  "--paginate",
]);

/**
 * Settings that a command may bring along. `commit.gpgsign`, `tag.gpgsign` and `init.defaultbranch`
 * act only on commands that are refused anyway; tool hosts set them for a whole chat.
 */
const SAFE_GIT_CONFIG_KEYS_BY_SECTION: Readonly<Record<string, ReadonlySet<string> | "all">> = {
  advice: "all",
  color: "all",
  commit: new Set(["gpgsign"]),
  core: new Set([
    "autocrlf",
    "eol",
    "filemode",
    "ignorecase",
    "longpaths",
    "precomposeunicode",
    "quotepath",
    "safecrlf",
    "symlinks",
  ]),
  diff: new Set([
    "algorithm",
    "colorwords",
    "context",
    "mnemonicprefix",
    "noprefix",
    "renames",
    "submodule",
  ]),
  fetch: new Set(["parallel", "prune", "writecommitgraph"]),
  gc: new Set(["auto", "autodetach"]),
  i18n: "all",
  init: new Set(["defaultbranch"]),
  log: new Set(["abbrevcommit", "date", "decorate", "follow", "showsignature"]),
  maintenance: new Set(["auto"]),
  protocol: new Set(["version"]),
  status: new Set([
    "aheadbehind",
    "branch",
    "renames",
    "short",
    "showstash",
    "showuntrackedfiles",
    "submodulesummary",
  ]),
  tag: new Set(["gpgsign"]),
  versionsort: new Set(["suffix"]),
};

export function isSafeGitConfigOverrideKey(rawKey: string): boolean {
  const parts = rawKey.trim().toLowerCase().split(".");
  if (parts.length !== 2) return false;
  const [section, name] = parts as [string, string];
  if (section === "" || name === "") return false;
  const allowed = SAFE_GIT_CONFIG_KEYS_BY_SECTION[section];
  if (allowed === undefined) return false;
  return allowed === "all" || allowed.has(name);
}

/** One setting as Git writes it: `'key'='value'`, `'key'=` without a value, or `'key=value'`. */
const GIT_CONFIG_PARAMETER_RE =
  /'((?:[^']|'\\['!]')*)'(?:(=)(?:'(?:[^']|'\\['!]')*')?)?(?:\s+|$)/gy;

/** The keys of all settings that the environment gives Git, or null when Git reported not all. */
function configKeysInEnvironment(environment: ReportedEnvironment): ReadonlyArray<string> | null {
  const keys: Array<string> = [];
  const parameters = environment[GIT_CONFIG_PARAMETERS_ENV] ?? "";
  let parsedLength = 0;
  for (const [entry, quoted = "", assignment] of parameters.matchAll(GIT_CONFIG_PARAMETER_RE)) {
    parsedLength += entry.length;
    const text = quoted.replace(/'\\(['!])'/gu, "$1");
    keys.push(assignment === undefined ? text.split("=", 1)[0]! : text);
  }
  if (parsedLength !== parameters.length) return null;
  const count = environment[GIT_CONFIG_COUNT_ENV] ?? "0";
  if (!/^\d{1,3}$/u.test(count) || Number(count) > GIT_CONFIG_KEYS_REPORTED_MAX) return null;
  for (let index = 0; index < Number(count); index += 1) {
    const key = environment[`GIT_CONFIG_KEY_${index}`];
    if (key === undefined) return null;
    keys.push(key);
  }
  return keys;
}

/**
 * The Git folder a command used, or undefined when nothing in the record tells. Null stands for the
 * one that belongs to the work tree or the folder that the record names anyway.
 */
function recordedGitDir(summary: Trace2SidSummary): string | null | undefined {
  const gitDir = summary.environment[GIT_DIR_ENV];
  if (gitDir !== undefined && isAbsoluteTargetPath(gitDir)) return gitDir;
  if (summary.environment[GIT_WORK_TREE_ENV] !== undefined) return undefined;
  if (gitDir === undefined) return null;
  // Git hands its own Git folder to the commands it starts, and the record of their parent was judged.
  if (summary.commands.every(({ hierarchy }) => hierarchy.includes("/"))) return null;
  // Git says "." in a bare repository. Beside a work tree, a relative one means that the settings of
  // this repository name the work tree (core.worktree), which then says nothing about the repository.
  return gitDir === "." && !summary.hasDefRepo ? null : undefined;
}

/** The variables whose value must be the one the chat was launched with, or null when one is refused. */
function launchValuesToConfirm(
  environment: ReportedEnvironment,
): ReadonlyArray<readonly [name: string, value: string]> | null {
  const report = environment[GIT_TRACE2_ENV_VARS_ENV];
  if (report !== COMMAND_REPORT && !report?.startsWith(`${COMMAND_REPORT},`)) return null;
  if (!configKeysInEnvironment(environment)?.every(isSafeGitConfigOverrideKey)) return null;
  return Object.entries(LAUNCH_VALUE_ONLY).flatMap(([name, harmless]) => {
    const value = environment[name];
    return value === undefined || harmless?.test(value) ? [] : [[name, value] as const];
  });
}

export interface ParsedGitGlobalArgv {
  readonly subcommand: string | null;
  readonly subcommandArgs: ReadonlyArray<string>;
  readonly globalTargetPaths: ReadonlyArray<string>;
  readonly configKeys: ReadonlyArray<string>;
  readonly canaryRunKey: string | null;
  readonly hasExecPathOption: boolean;
  readonly invalidGlobalOption: boolean;
}

export function parseGitGlobalArgv(argv: ReadonlyArray<string>): ParsedGitGlobalArgv {
  if (argv.length === 0) {
    return {
      subcommand: null,
      subcommandArgs: [],
      globalTargetPaths: [],
      configKeys: [],
      canaryRunKey: null,
      hasExecPathOption: false,
      invalidGlobalOption: false,
    };
  }
  const exe =
    argv[0]!
      .replaceAll("\\", "/")
      .split("/")
      .at(-1)
      ?.replace(/\.exe$/i, "")
      .toLowerCase() ?? "";
  if (exe.startsWith("git-") && exe.length > "git-".length) {
    return {
      subcommand: exe.slice("git-".length),
      subcommandArgs: argv.slice(1),
      globalTargetPaths: [],
      configKeys: [],
      canaryRunKey: null,
      hasExecPathOption: false,
      invalidGlobalOption: false,
    };
  }
  const globalTargetPaths: Array<string> = [];
  const configKeys: Array<string> = [];
  let canaryRunKey: string | null = null;
  let hasExecPathOption = false;
  let index = 1;
  while (index < argv.length) {
    const token = argv[index]!;
    if (token === "--") {
      return {
        subcommand: null,
        subcommandArgs: [],
        globalTargetPaths,
        configKeys,
        canaryRunKey,
        hasExecPathOption,
        invalidGlobalOption: true,
      };
    }
    if (token === "--version" || token === "-v") {
      return {
        subcommand: "version",
        subcommandArgs: argv.slice(index + 1),
        globalTargetPaths,
        configKeys,
        canaryRunKey,
        hasExecPathOption,
        invalidGlobalOption: false,
      };
    }
    if (token === "--help" || token === "-h") {
      return {
        subcommand: "help",
        subcommandArgs: argv.slice(index + 1),
        globalTargetPaths,
        configKeys,
        canaryRunKey,
        hasExecPathOption,
        invalidGlobalOption: false,
      };
    }
    if (GLOBAL_GIT_OPTIONS_WITH_VALUE.has(token)) {
      const value = argv[index + 1];
      if (value === undefined) {
        return {
          subcommand: null,
          subcommandArgs: [],
          globalTargetPaths,
          configKeys,
          canaryRunKey,
          hasExecPathOption,
          invalidGlobalOption: true,
        };
      }
      if ((token === "-C" || token === "--work-tree" || token === "--git-dir") && value !== "") {
        globalTargetPaths.push(value);
      } else if (token === "-c" || token === "--config-env") {
        const eq = value.indexOf("=");
        const key = (eq === -1 ? value : value.slice(0, eq)).trim().toLowerCase();
        configKeys.push(key);
        if (token === "-c" && eq !== -1 && key === TRACE2_CANARY_CONFIG_KEY) {
          const rawCanary = value.slice(eq + 1).trim();
          if (TRACE2_CANARY_RUN_KEY_RE.test(rawCanary)) {
            canaryRunKey = rawCanary;
          }
        }
      }
      index += 2;
      continue;
    }
    if (token.startsWith("--work-tree=")) {
      const value = token.slice("--work-tree=".length);
      if (value !== "") globalTargetPaths.push(value);
      index += 1;
      continue;
    }
    if (token.startsWith("--git-dir=")) {
      const value = token.slice("--git-dir=".length);
      if (value !== "") globalTargetPaths.push(value);
      index += 1;
      continue;
    }
    if (token === "--exec-path" || token.startsWith("--exec-path=")) {
      hasExecPathOption = true;
      index += 1;
      continue;
    }
    if (token.startsWith("--config-env=")) {
      const spec = token.slice("--config-env=".length);
      configKeys.push(spec.split("=", 1)[0]!.trim().toLowerCase());
      index += 1;
      continue;
    }
    if (
      token.startsWith("--namespace=") ||
      token.startsWith("--super-prefix=") ||
      GLOBAL_GIT_FLAGS.has(token)
    ) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return {
        subcommand: null,
        subcommandArgs: [],
        globalTargetPaths,
        configKeys,
        canaryRunKey,
        hasExecPathOption,
        invalidGlobalOption: true,
      };
    }
    return {
      subcommand: token,
      subcommandArgs: argv.slice(index + 1),
      globalTargetPaths,
      configKeys,
      canaryRunKey,
      hasExecPathOption,
      invalidGlobalOption: false,
    };
  }
  return {
    subcommand: null,
    subcommandArgs: [],
    globalTargetPaths,
    configKeys,
    canaryRunKey,
    hasExecPathOption,
    invalidGlobalOption: false,
  };
}

function extractSubcommandArgs(
  argv: ReadonlyArray<string>,
  expectedName: string,
): ReadonlyArray<string> | null {
  const parsed = parseGitGlobalArgv(argv);
  return parsed.subcommand === expectedName ? parsed.subcommandArgs : null;
}

const FETCH_OPTIONS_WITH_VALUE = new Set([
  "--deepen",
  "--depth",
  "-j",
  "--jobs",
  "--negotiation-tip",
  "-o",
  "--recurse-submodules-default",
  "--server-option",
  "--shallow-exclude",
  "--shallow-since",
]);

const FETCH_SAFE_FLAGS = new Set([
  "-4",
  "-6",
  "--all",
  "--atomic",
  "--auto-gc",
  "--auto-maintenance",
  "--dry-run",
  "-f",
  "--force",
  "--ipv4",
  "--ipv6",
  "-k",
  "--keep",
  "--multiple",
  "-n",
  "--no-auto-gc",
  "--no-auto-maintenance",
  "--no-progress",
  "--no-recurse-submodules",
  "--no-show-forced-updates",
  "--no-tags",
  "--no-write-commit-graph",
  "--no-write-fetch-head",
  "-p",
  "--porcelain",
  "--prefetch",
  "--progress",
  "--prune",
  "-q",
  "--quiet",
  "--recurse-submodules",
  "--show-forced-updates",
  "--unshallow",
  "--update-shallow",
  "-v",
  "--verbose",
]);

interface ReadOnlyFetchInspection {
  readonly ok: boolean;
  readonly explicitDestinationRemote: string | null;
}

function inspectReadOnlyFetchArgs(args: ReadonlyArray<string>): ReadOnlyFetchInspection {
  const positionals: Array<string> = [];
  let hasAll = false;
  let hasMultiple = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (FETCH_OPTIONS_WITH_VALUE.has(arg)) {
      if (i + 1 >= args.length) return { ok: false, explicitDestinationRemote: null };
      i += 1;
      continue;
    }
    if (
      arg.startsWith("--deepen=") ||
      arg.startsWith("--depth=") ||
      arg.startsWith("--jobs=") ||
      arg.startsWith("--negotiation-tip=") ||
      arg.startsWith("--recurse-submodules=") ||
      arg.startsWith("--recurse-submodules-default=") ||
      arg.startsWith("--server-option=") ||
      arg.startsWith("--shallow-exclude=") ||
      arg.startsWith("--shallow-since=") ||
      /^-j\d+$/.test(arg)
    ) {
      continue;
    }
    if (arg.startsWith("-")) {
      if (!FETCH_SAFE_FLAGS.has(arg)) return { ok: false, explicitDestinationRemote: null };
      if (arg === "--all") hasAll = true;
      if (arg === "--multiple") hasMultiple = true;
      continue;
    }
    positionals.push(arg);
  }
  if (hasAll) {
    return { ok: positionals.length === 0, explicitDestinationRemote: null };
  }
  if (hasMultiple) {
    return {
      ok: positionals.every((entry) => !entry.includes(":") && entry !== "tag"),
      explicitDestinationRemote: null,
    };
  }
  const source = positionals[0];
  let explicitDestinationRemote: string | null = null;
  for (const refspec of positionals.slice(1)) {
    if (refspec === "tag") return { ok: false, explicitDestinationRemote: null };
    const colon = refspec.indexOf(":");
    if (colon === -1) continue;
    const dst = refspec.slice(colon + 1);
    if (dst === "") continue;
    if (
      source === undefined ||
      source === "." ||
      source === ".." ||
      !CONFIGURED_REMOTE_NAME_RE.test(source)
    ) {
      return { ok: false, explicitDestinationRemote: null };
    }
    const expectedPrefix = `refs/remotes/${source}/`;
    if (
      !dst.startsWith(expectedPrefix) ||
      dst.length === expectedPrefix.length ||
      dst.includes("..")
    ) {
      return { ok: false, explicitDestinationRemote: null };
    }
    explicitDestinationRemote = source;
  }
  return { ok: true, explicitDestinationRemote };
}

const CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
]);

const CONFIG_SAFE_FLAGS = new Set([
  ...CONFIG_READ_FLAGS,
  "--all",
  "--bool",
  "--bool-or-int",
  "--color",
  "--expiry-date",
  "--fixed-value",
  "--global",
  "--includes",
  "--int",
  "--local",
  "--name-only",
  "--no-color",
  "--no-includes",
  "--null",
  "--path",
  "--regexp",
  "--show-origin",
  "--show-scope",
  "--system",
  "--worktree",
  "-z",
]);

const CONFIG_SAFE_VALUE_OPTIONS = new Set([
  "--blob",
  "--default",
  "--file",
  "--type",
  "--url",
  "--value",
  "-f",
]);

function inspectReadOnlyConfigArgs(args: ReadonlyArray<string>): {
  readonly ok: boolean;
  readonly repoFree: boolean;
} {
  let hasRead = false;
  let seenPositional = false;
  let explicitGlobalOrSystem = false;
  let explicitRepoOrFile = false;
  let startIndex = 0;
  if (args[0] === "list" || args[0] === "get") {
    hasRead = true;
    startIndex = 1;
  }
  for (let i = startIndex; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (CONFIG_SAFE_VALUE_OPTIONS.has(arg)) {
      if (i + 1 >= args.length) return { ok: false, repoFree: false };
      if (arg === "--file" || arg === "-f" || arg === "--blob") explicitRepoOrFile = true;
      i += 1;
      continue;
    }
    if (
      arg.startsWith("--file=") ||
      arg.startsWith("--blob=") ||
      arg.startsWith("--default=") ||
      arg.startsWith("--type=") ||
      arg.startsWith("--url=") ||
      arg.startsWith("--value=")
    ) {
      if (arg.startsWith("--file=") || arg.startsWith("--blob=")) explicitRepoOrFile = true;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!CONFIG_SAFE_FLAGS.has(arg)) return { ok: false, repoFree: false };
      if (arg === "--global" || arg === "--system") explicitGlobalOrSystem = true;
      if (arg === "--local" || arg === "--worktree") explicitRepoOrFile = true;
      if (CONFIG_READ_FLAGS.has(arg) && !seenPositional) hasRead = true;
      continue;
    }
    seenPositional = true;
    if (!hasRead) return { ok: false, repoFree: false };
  }
  return {
    ok: hasRead,
    repoFree: hasRead && explicitGlobalOrSystem && !explicitRepoOrFile,
  };
}

const GREP_SHORT_OPTIONS_WITH_VALUE = new Set(["e", "f", "m", "A", "B", "C"]);

/**
 * Rejects file-writing or program-executing flags that Git accepts on otherwise read-only
 * subcommands (e.g. `diff/log/show/stash --output`, `grep -O/--open-files-in-pager`,
 * `ls-remote --upload-pack/--exec`, `help -w/--web`).
 */
function hasUnsafeReadOnlySubcommandOption(name: string, subArgs: ReadonlyArray<string>): boolean {
  let afterSeparator = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i]!;
    if (arg === "--") {
      // Not proof that options ended: `log --decorate-refs --` takes `--` as that option's value.
      afterSeparator = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const optName = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (
        optName === "output" ||
        optName === "upload-pack" ||
        optName === "exec" ||
        optName === "open-files-in-pager"
      ) {
        return true;
      }
      // Git's parse-options accepts unambiguous long-option prefixes on these subcommands.
      if (name === "grep" && optName.length >= 2 && "open-files-in-pager".startsWith(optName)) {
        return true;
      }
      if (
        name === "ls-remote" &&
        ((optName.length >= 1 && "upload-pack".startsWith(optName)) ||
          (optName.length >= 3 && "exec".startsWith(optName)))
      ) {
        return true;
      }
      if (name === "help" && optName.length >= 1 && "web".startsWith(optName)) {
        return true;
      }
      continue;
    }
    // Every option of `grep` and `help` that could take `--` as its value is tracked below.
    if (afterSeparator) continue;
    if (name === "grep" && arg.startsWith("-") && arg.length > 1) {
      let consumedValue = false;
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j]!;
        if (ch === "O") return true;
        if (GREP_SHORT_OPTIONS_WITH_VALUE.has(ch)) {
          if (j === arg.length - 1) consumedValue = true;
          break;
        }
      }
      if (consumedValue) i += 1;
      continue;
    }
    if (name === "help" && arg.startsWith("-") && arg.slice(1).includes("w")) {
      return true;
    }
  }
  return false;
}

function isUrlOnlyLsRemoteArgs(subArgs: ReadonlyArray<string>): boolean {
  const positionals = positionalSubcommandArgs(
    subArgs,
    new Set(["-o", "--server-option", "--sort"]),
  );
  return positionals.length > 0 && REMOTE_URL_PREFIX_RE.test(positionals[0]!);
}

function positionalSubcommandArgs(
  args: ReadonlyArray<string>,
  optionsWithValue: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> {
  const positionals: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (optionsWithValue.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  return positionals;
}

const BRANCH_QUERY_FLAGS = new Set([
  "-a",
  "--all",
  "--contains",
  "-l",
  "--list",
  "--merged",
  "--no-contains",
  "--no-merged",
  "--points-at",
  "-r",
  "--remotes",
  "--show-current",
]);

const BRANCH_SAFE_FLAGS = new Set([
  ...BRANCH_QUERY_FLAGS,
  "--abbrev",
  "--color",
  "--column",
  "-i",
  "--ignore-case",
  "--no-abbrev",
  "--no-color",
  "--no-column",
  "--omit-empty",
  "-v",
  "-vv",
  "--verbose",
]);

const BRANCH_SAFE_VALUE_OPTIONS = new Set(["--format", "--sort"]);

function isReadOnlyBranchArgs(args: ReadonlyArray<string>): boolean {
  let hasQueryFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (
      arg.startsWith("--contains=") ||
      arg.startsWith("--no-contains=") ||
      arg.startsWith("--merged=") ||
      arg.startsWith("--no-merged=") ||
      arg.startsWith("--points-at=")
    ) {
      hasQueryFlag = true;
      continue;
    }
    if (
      arg.startsWith("--abbrev=") ||
      arg.startsWith("--color=") ||
      arg.startsWith("--column=") ||
      arg.startsWith("--format=") ||
      arg.startsWith("--sort=")
    ) {
      continue;
    }
    if (BRANCH_SAFE_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!BRANCH_SAFE_FLAGS.has(arg)) return false;
      if (BRANCH_QUERY_FLAGS.has(arg)) hasQueryFlag = true;
    }
  }
  if (hasQueryFlag) return true;
  return positionalSubcommandArgs(args, BRANCH_SAFE_VALUE_OPTIONS).length === 0;
}

const TAG_QUERY_FLAGS = new Set([
  "--contains",
  "-l",
  "--list",
  "--merged",
  "--no-contains",
  "--no-merged",
  "--points-at",
  "-v",
  "--verify",
]);

const TAG_SAFE_FLAGS = new Set([
  ...TAG_QUERY_FLAGS,
  "--color",
  "--column",
  "-i",
  "--ignore-case",
  "-n",
  "--no-color",
  "--no-column",
  "--omit-empty",
]);

const TAG_SAFE_VALUE_OPTIONS = new Set(["--format", "--sort"]);

function isReadOnlyTagArgs(args: ReadonlyArray<string>): boolean {
  let hasQueryFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (
      arg.startsWith("--contains=") ||
      arg.startsWith("--no-contains=") ||
      arg.startsWith("--merged=") ||
      arg.startsWith("--no-merged=") ||
      arg.startsWith("--points-at=")
    ) {
      hasQueryFlag = true;
      continue;
    }
    if (
      arg.startsWith("--color=") ||
      arg.startsWith("--column=") ||
      arg.startsWith("--format=") ||
      arg.startsWith("--sort=") ||
      /^-n\d+$/.test(arg)
    ) {
      continue;
    }
    if (TAG_SAFE_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!TAG_SAFE_FLAGS.has(arg)) return false;
      if (TAG_QUERY_FLAGS.has(arg)) hasQueryFlag = true;
    }
  }
  if (hasQueryFlag) return true;
  return positionalSubcommandArgs(args, TAG_SAFE_VALUE_OPTIONS).length === 0;
}

interface ReadOnlyGitCommandInspection {
  readonly readOnly: boolean;
  readonly requiresRepoReference: boolean;
  readonly explicitFetchRemote: string | null;
}

const READ_ONLY_COMMAND_DENIED: ReadOnlyGitCommandInspection = {
  readOnly: false,
  requiresRepoReference: true,
  explicitFetchRemote: null,
};

function inspectReadOnlyGitCommand(
  name: string,
  hierarchy: string,
  argv: ReadonlyArray<string> | undefined,
): ReadOnlyGitCommandInspection {
  if (argv === undefined) return READ_ONLY_COMMAND_DENIED;
  const parsed = parseGitGlobalArgv(argv);
  if (parsed.hasExecPathOption || parsed.invalidGlobalOption) return READ_ONLY_COMMAND_DENIED;

  // Global query flags such as `git --html-path` emit `_query_` with no subcommand.
  if (name === "_query_" && hierarchy === "_query_" && parsed.subcommand === null) {
    return { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null };
  }

  // Real Git HTTPS/HTTP/FTP fetches and ls-remote spawn `_run_dashed_` -> `remote-curl`,
  // and local fetches/ls-remote spawn `upload-pack`. Restrict `_run_dashed_` and `remote-curl`
  // strictly to built-in HTTP/FTP remote helpers (never arbitrary `remote-ext` dashed helpers).
  if (
    name === "_run_dashed_" &&
    (hierarchy === "fetch/_run_dashed_" || hierarchy === "ls-remote/_run_dashed_")
  ) {
    return parsed.subcommand !== null && REMOTE_CURL_HELPER_SUBCOMMANDS.has(parsed.subcommand)
      ? { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null }
      : READ_ONLY_COMMAND_DENIED;
  }
  if (
    name === "remote-curl" &&
    (hierarchy === "fetch/_run_dashed_/remote-curl" ||
      hierarchy === "ls-remote/_run_dashed_/remote-curl" ||
      hierarchy === "fetch/remote-curl" ||
      hierarchy === "ls-remote/remote-curl")
  ) {
    return parsed.subcommand !== null && REMOTE_CURL_HELPER_SUBCOMMANDS.has(parsed.subcommand)
      ? { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null }
      : READ_ONLY_COMMAND_DENIED;
  }
  if (
    name === "upload-pack" &&
    (hierarchy.startsWith("fetch/") || hierarchy.startsWith("ls-remote/"))
  ) {
    return { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null };
  }
  if (hierarchy.startsWith("fetch/") && FETCH_INTERNAL_GIT_COMMANDS.has(name)) {
    return { readOnly: true, requiresRepoReference: false, explicitFetchRemote: null };
  }

  const subArgs = extractSubcommandArgs(argv, name);
  if (UNCONDITIONAL_READ_ONLY_GIT_COMMANDS.has(name)) {
    const argsToCheck = subArgs ?? parsed.subcommandArgs;
    if (hasUnsafeReadOnlySubcommandOption(name, argsToCheck)) return READ_ONLY_COMMAND_DENIED;
    const repoFree =
      REPO_FREE_READ_ONLY_GIT_COMMANDS.has(name) ||
      (name === "ls-remote" && isUrlOnlyLsRemoteArgs(argsToCheck));
    return { readOnly: true, requiresRepoReference: !repoFree, explicitFetchRemote: null };
  }
  if (subArgs === null) return READ_ONLY_COMMAND_DENIED;
  if (hasUnsafeReadOnlySubcommandOption(name, subArgs)) return READ_ONLY_COMMAND_DENIED;
  switch (name) {
    case "fetch": {
      const inspected = inspectReadOnlyFetchArgs(subArgs);
      return inspected.ok
        ? {
            readOnly: true,
            requiresRepoReference: true,
            explicitFetchRemote: inspected.explicitDestinationRemote,
          }
        : READ_ONLY_COMMAND_DENIED;
    }
    case "config": {
      const inspected = inspectReadOnlyConfigArgs(subArgs);
      return inspected.ok
        ? {
            readOnly: true,
            requiresRepoReference: !inspected.repoFree,
            explicitFetchRemote: null,
          }
        : READ_ONLY_COMMAND_DENIED;
    }
    case "remote": {
      let idx = 0;
      while (idx < subArgs.length && (subArgs[idx] === "-v" || subArgs[idx] === "--verbose")) {
        idx += 1;
      }
      const sub = subArgs[idx];
      return sub === undefined || sub === "get-url" || sub === "show"
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    }
    case "worktree":
      return subArgs[0] === "list"
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    case "branch":
      return isReadOnlyBranchArgs(subArgs)
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    case "tag":
      return isReadOnlyTagArgs(subArgs)
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    case "stash":
      return subArgs[0] === "list" || subArgs[0] === "show"
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    case "submodule": {
      let idx = 0;
      while (idx < subArgs.length && (subArgs[idx] === "-q" || subArgs[idx] === "--quiet")) {
        idx += 1;
      }
      const sub = subArgs[idx];
      return sub === undefined || sub === "status"
        ? { readOnly: true, requiresRepoReference: true, explicitFetchRemote: null }
        : READ_ONLY_COMMAND_DENIED;
    }
    default:
      return READ_ONLY_COMMAND_DENIED;
  }
}

interface Trace2SidSummary {
  argv: ReadonlyArray<string> | undefined;
  readonly commands: Array<{ readonly name: string; readonly hierarchy: string }>;
  readonly defRepoPaths: Array<string>;
  readonly absoluteTargetPaths: Array<string>;
  hasAbsoluteTargetPath: boolean;
  readonly environment: Record<string, string>;
  canaryRunKey: string | null;
  hasDefRepo: boolean;
  hasAlias: boolean;
  hasExit: boolean;
  exitCode: number | null;
}

const isDetachedFetchMaintenance = (commands: ReadonlyArray<{ readonly hierarchy: string }>) =>
  commands.length > 0 &&
  commands.every(
    ({ hierarchy }) =>
      hierarchy === "fetch/maintenance" ||
      hierarchy.startsWith("fetch/maintenance/") ||
      hierarchy === "fetch/gc" ||
      hierarchy.startsWith("fetch/gc/"),
  );

export interface ExplicitFetchRemoteCheck {
  /** Git options that each name the repository whose refs the fetch writes. */
  readonly repositories: ReadonlyArray<readonly [string, string]>;
  readonly remote: string;
}

interface Trace2FileInspection {
  readonly readOnly: boolean;
  readonly referencedPaths: ReadonlyArray<string>;
  readonly canaries: ReadonlyArray<{
    readonly runKey: string;
    readonly environment: ReportedEnvironment;
  }>;
  readonly explicitFetchRemotes: ReadonlyArray<ExplicitFetchRemoteCheck>;
  /** Variables that make `readOnly` hold only where the chat was launched with these values. */
  readonly launchValues: ReadonlyArray<readonly [name: string, value: string]>;
}

export function inspectTrace2File(contents: string): Trace2FileInspection {
  const denied: Trace2FileInspection = {
    readOnly: false,
    referencedPaths: [],
    canaries: [],
    explicitFetchRemotes: [],
    launchValues: [],
  };
  if (contents.length === 0) return denied;
  const endsWithNewline = contents.endsWith("\n");
  // Drops the trailing empty entry after a final newline, or an incomplete trailing line.
  const completeLines = contents.split(/\r?\n/).slice(0, -1);
  if (completeLines.length === 0) return denied;

  const bySid = new Map<string, Trace2SidSummary>();
  const referencedPaths = new Set<string>();
  const canaries: Array<{ runKey: string; environment: ReportedEnvironment }> = [];
  const explicitFetchRemotes: Array<ExplicitFetchRemoteCheck> = [];
  const launchValues: Array<readonly [name: string, value: string]> = [];
  for (const line of completeLines) {
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return denied;
    }
    if (typeof parsed !== "object" || parsed === null) return denied;
    const record = parsed as Record<string, unknown>;
    if (typeof record.event !== "string" || typeof record.sid !== "string" || record.sid === "")
      return denied;
    let summary = bySid.get(record.sid);
    if (summary === undefined) {
      summary = {
        argv: undefined,
        commands: [],
        defRepoPaths: [],
        absoluteTargetPaths: [],
        hasAbsoluteTargetPath: false,
        environment: {},
        canaryRunKey: null,
        hasDefRepo: false,
        hasAlias: false,
        hasExit: false,
        exitCode: null,
      };
      bySid.set(record.sid, summary);
    }
    switch (record.event) {
      case "start": {
        if (
          !Array.isArray(record.argv) ||
          !record.argv.every((entry): entry is string => typeof entry === "string")
        )
          return denied;
        summary.argv = record.argv;
        const parsedArgv = parseGitGlobalArgv(record.argv);
        if (
          parsedArgv.hasExecPathOption ||
          parsedArgv.invalidGlobalOption ||
          !parsedArgv.configKeys.every(isSafeGitConfigOverrideKey)
        ) {
          return denied;
        }
        summary.canaryRunKey = parsedArgv.canaryRunKey;
        summary.hasAbsoluteTargetPath =
          parsedArgv.globalTargetPaths.length > 0 &&
          parsedArgv.globalTargetPaths.every(isAbsoluteTargetPath);
        for (const target of parsedArgv.globalTargetPaths) {
          if (isAbsoluteTargetPath(target)) {
            referencedPaths.add(target);
            summary.absoluteTargetPaths.push(target);
          }
        }
        break;
      }
      case "cmd_name":
        if (typeof record.name !== "string" || typeof record.hierarchy !== "string") return denied;
        summary.commands.push({ name: record.name, hierarchy: record.hierarchy });
        break;
      case "def_repo":
        summary.hasDefRepo = true;
        if (typeof record.worktree !== "string" || record.worktree === "") return denied;
        referencedPaths.add(record.worktree);
        summary.defRepoPaths.push(record.worktree);
        break;
      case "def_param":
        if (typeof record.param !== "string" || typeof record.value !== "string") return denied;
        summary.environment[record.param] = record.value;
        break;
      case "alias":
        summary.hasAlias = true;
        break;
      case "exit":
      case "atexit":
        summary.hasExit = true;
        if (typeof record.code === "number") summary.exitCode = record.code;
        break;
      default:
        break;
    }
  }

  if (bySid.size === 0) return denied;
  for (const summary of bySid.values()) {
    if (!endsWithNewline && !isDetachedFetchMaintenance(summary.commands)) return denied;
    if (summary.commands.length === 0) {
      if (summary.hasDefRepo || summary.hasAlias || !summary.hasExit) return denied;
      continue;
    }
    const gitDir = recordedGitDir(summary);
    const toConfirm = launchValuesToConfirm(summary.environment);
    if (gitDir === undefined || toConfirm === null) return denied;
    launchValues.push(...toConfirm);
    if (gitDir !== null) referencedPaths.add(gitDir);
    let requiresRepoReference = false;
    for (const { name, hierarchy } of summary.commands) {
      const inspected = inspectReadOnlyGitCommand(name, hierarchy, summary.argv);
      if (!inspected.readOnly) return denied;
      if (inspected.requiresRepoReference) requiresRepoReference = true;
      if (inspected.explicitFetchRemote !== null) {
        explicitFetchRemotes.push({
          repositories:
            gitDir === null
              ? [...summary.defRepoPaths, ...summary.absoluteTargetPaths].map(
                  (path) => ["-C", path] as const,
                )
              : [["--git-dir", gitDir]],
          remote: inspected.explicitFetchRemote,
        });
      }
    }
    if (requiresRepoReference && !summary.hasDefRepo && !summary.hasAbsoluteTargetPath) {
      return denied;
    }
    if (
      summary.canaryRunKey !== null &&
      summary.hasExit &&
      summary.exitCode === 0 &&
      summary.commands.length === 1 &&
      summary.commands[0]?.name === "version" &&
      summary.commands[0]?.hierarchy === "version"
    ) {
      canaries.push({ runKey: summary.canaryRunKey, environment: summary.environment });
    }
  }
  return {
    readOnly: true,
    referencedPaths: [...referencedPaths],
    canaries,
    explicitFetchRemotes,
    launchValues,
  };
}

/**
 * What the commands of a chat read, or null unless each of them only read. `runKeys` names the runs
 * that have to have reported how they were launched. A caller still has to check that every name in
 * `explicitFetchRemotes` is a remote of its repository.
 */
export function judgeTrace2Files(
  files: ReadonlyArray<Trace2FileInspection>,
  runKeys: ReadonlySet<string>,
): Pick<Trace2FileInspection, "referencedPaths" | "explicitFetchRemotes"> | null {
  const launches = files
    .flatMap(({ canaries }) => canaries)
    .filter(({ runKey }) => runKeys.has(runKey));
  const reportedRuns = new Set(launches.map(({ runKey }) => runKey));
  if (reportedRuns.size !== runKeys.size) return null;
  const launchedWith = new Set(
    launches.flatMap(({ environment }) =>
      Object.entries(environment).map(([name, value]) => `${name}=${value}`),
    ),
  );
  const onlyRead = files.every(
    ({ readOnly, launchValues }) =>
      readOnly && launchValues.every(([name, value]) => launchedWith.has(`${name}=${value}`)),
  );
  if (!onlyRead) return null;
  return {
    referencedPaths: [...new Set(files.flatMap(({ referencedPaths }) => referencedPaths))],
    explicitFetchRemotes: files.flatMap(({ explicitFetchRemotes }) => explicitFetchRemotes),
  };
}
