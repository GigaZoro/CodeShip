import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";

const T3CODE_CODEX_LAUNCH_ARGS_ENV = "T3CODE_CODEX_LAUNCH_ARGS";

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const override = environment[T3CODE_CODEX_LAUNCH_ARGS_ENV];
  return override?.trim() ? override : launchArgs?.trim() || "";
};

const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => tokenizeCliArgs(launchArgs);

// Codex keeps MCP sign-ins in the keychain by server, so every account shares them; the file store
// keeps an account's own in `.credentials.json` in its CODEX_HOME.
const PRIVATE_MCP_SIGN_IN_ARGS = ["-c", 'mcp_oauth_credentials_store="file"'] as const;

export const privateMcpSignInArgs = (privateSignIns: boolean): ReadonlyArray<string> =>
  privateSignIns ? PRIVATE_MCP_SIGN_IN_ARGS : [];

/** Launch args, as one string, that keep this account's MCP sign-ins to itself when asked. */
export const withPrivateMcpSignIns = (launchArgs: string, privateSignIns: boolean) =>
  privateSignIns
    ? [launchArgs.trim(), ...PRIVATE_MCP_SIGN_IN_ARGS.map((arg) => JSON.stringify(arg))]
        .filter((arg) => arg !== "")
        .join(" ")
    : launchArgs;

// T3 unsubscribes only when it unloads a thread; Codex's own unload delay would stack on that.
export const codexAppServerArgs = (launchArgs?: string) => [
  "app-server",
  "-c",
  "thread_unload_delay_secs=0",
  ...codexLaunchArgv(launchArgs),
];

interface LaunchArgFilter {
  readonly switches: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
  readonly inlinePrefixes: ReadonlyArray<string>;
}

const SHARED_VALUE_FLAGS = ["--config", "-c", "--enable", "--disable"];
const SHARED_INLINE_PREFIXES = ["--config=", "-c=", "--enable=", "--disable="];

const MCP_LIST_FILTER: LaunchArgFilter = {
  switches: new Set(),
  valueFlags: new Set([...SHARED_VALUE_FLAGS, "--profile", "-p"]),
  inlinePrefixes: [...SHARED_INLINE_PREFIXES, "--profile=", "-p="],
};

const EXEC_FILTER: LaunchArgFilter = {
  switches: new Set(["--strict-config", "--oss"]),
  valueFlags: new Set([...SHARED_VALUE_FLAGS, "--local-provider", "--profile", "-p"]),
  inlinePrefixes: [...SHARED_INLINE_PREFIXES, "--local-provider=", "--profile=", "-p="],
};

const filterLaunchArgs = (launchArgs: string | undefined, allowed: LaunchArgFilter) => {
  const args = codexLaunchArgv(launchArgs);
  const kept: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const rawArg = args[index];
    if (rawArg === undefined) continue;
    const arg = rawArg.replace(/^(-[cp])(?=[^=])/u, "$1=");

    if (allowed.switches.has(arg)) {
      kept.push(arg);
    } else if (allowed.valueFlags.has(arg)) {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        kept.push(arg, value);
        index++;
      }
    } else if (allowed.inlinePrefixes.some((prefix) => arg.startsWith(prefix))) {
      kept.push(arg);
    }
  }

  return kept;
};

const MCP_LIST_DISABLED_FEATURES = new Set(["apps", "connectors", "plugins"]);
const EXEC_DISABLED_FEATURES = new Set([...MCP_LIST_DISABLED_FEATURES, "hooks", "codex_hooks"]);

/** Drops each of these flags whose value matches, in the `flag value` and the inline forms. */
const omitFlagValues = (
  args: ReadonlyArray<string>,
  flags: ReadonlyArray<string>,
  omits: (value: string) => boolean,
) =>
  args.filter((arg, index) => {
    if (flags.includes(args[index - 1] ?? "")) return !omits(arg);
    if (flags.includes(arg)) return !omits(args[index + 1] ?? "");
    const inlineFlag = flags.find((flag) => arg.startsWith(flag));
    return inlineFlag === undefined || !omits(arg.slice(inlineFlag.length).replace(/^=/u, ""));
  });

// Codex can apply explicit --enable flags after trailing -c overrides.
const omitFeatureEnables = (args: ReadonlyArray<string>, features: ReadonlySet<string>) =>
  omitFlagValues(args, ["--enable"], (feature) => features.has(feature));

const PLUGINS_FEATURE = new Set(["plugins"]);

/** Launch args for an app server without plugins, whatever the user's own args turn on. */
export const codexAppServerArgsWithoutPlugins = (launchArgs?: string) => [
  ...omitFeatureEnables(codexAppServerArgs(launchArgs), PLUGINS_FEATURE),
  "-c",
  "features.plugins=false",
];

const turnsPluginsOn = (override: string) =>
  /^\s*features(?:\.plugins\s*=|\s*=.*\bplugins\s*=)\s*true\b/u.test(override);

/**
 * Launch args for an app server that follows the config of `folder`, which decides about plugins.
 * An arg that turns them on would beat it. Codex reads a folder's config only once it is trusted.
 */
export const codexAppServerArgsForFolder = (folder: string, launchArgs?: string) => [
  ...omitFlagValues(
    omitFeatureEnables(codexAppServerArgs(launchArgs), PLUGINS_FEATURE),
    ["--config", "-c"],
    turnsPluginsOn,
  ),
  "-c",
  `projects={${JSON.stringify(folder)}={trust_level="trusted"}}`,
];

export const codexExecLaunchArgs = (launchArgs?: string) =>
  omitFeatureEnables(filterLaunchArgs(launchArgs, EXEC_FILTER), EXEC_DISABLED_FEATURES);

export const codexMcpListLaunchArgs = (launchArgs?: string) =>
  omitFeatureEnables(filterLaunchArgs(launchArgs, MCP_LIST_FILTER), MCP_LIST_DISABLED_FEATURES);
