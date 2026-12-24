import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

import {
  basicTomlString,
  inlineToml,
  isTomlTable,
  parseOverrideValue,
} from "./codexOverrideToml.ts";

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

export const codexUsesStrictConfig = (launchArgs?: string) =>
  codexLaunchArgv(launchArgs).includes("--strict-config");

// T3 unsubscribes only when it unloads a thread; Codex's own unload delay would stack on that.
export const codexAppServerArgs = (launchArgs?: string, strictConfigVersion?: string | null) => {
  const args = codexLaunchArgv(launchArgs);
  // Strict config rejects this key before Codex 0.154. Leave unknown versions untouched.
  const setUnloadDelay =
    !args.includes("--strict-config") ||
    (strictConfigVersion != null &&
      parseSemver(strictConfigVersion) !== null &&
      compareSemverVersions(strictConfigVersion, "0.154.0") >= 0);
  return ["app-server", ...(setUnloadDelay ? ["-c", "thread_unload_delay_secs=0"] : []), ...args];
};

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

/**
 * Rewrites the value of each of these flags, in the `flag value` and the inline forms. One rewritten
 * to nothing goes together with its flag.
 */
const rewriteFlagValues = (
  args: ReadonlyArray<string>,
  flags: ReadonlyArray<string>,
  rewrite: (value: string) => string | undefined,
) =>
  args.flatMap((arg, index) => {
    if (flags.includes(args[index - 1] ?? "")) return rewrite(arg) ?? [];
    if (flags.includes(arg)) return rewrite(args[index + 1] ?? "") === undefined ? [] : arg;
    const inlineFlag = flags.find((flag) => arg.startsWith(flag));
    if (inlineFlag === undefined) return arg;
    const valueStart = inlineFlag.length + (arg[inlineFlag.length] === "=" ? 1 : 0);
    const value = rewrite(arg.slice(valueStart));
    return value === undefined ? [] : arg.slice(0, valueStart) + value;
  });

// Codex can apply explicit --enable flags after trailing -c overrides.
const omitFeatureEnables = (args: ReadonlyArray<string>, features: ReadonlySet<string>) =>
  rewriteFlagValues(args, ["--enable"], (feature) => (features.has(feature) ? undefined : feature));

const PLUGINS_FEATURE = new Set(["plugins"]);

/** Launch args for an app server without plugins, whatever the user's own args turn on. */
export const codexAppServerArgsWithoutPlugins = (launchArgs?: string) => [
  ...omitFeatureEnables(codexAppServerArgs(launchArgs), PLUGINS_FEATURE),
  "-c",
  "features.plugins=false",
];

/** A config override without the part that turns plugins on, or nothing when that is all of it. */
const withoutPluginsTurnedOn = (override: string) => {
  const equals = override.indexOf("=");
  const key = override.slice(0, equals).trim();
  const value = parseOverrideValue(override.slice(equals + 1));
  if (key === "features.plugins") return value === true ? undefined : override;
  if (key !== "features" || !isTomlTable(value) || value.plugins !== true) return override;
  const others = Object.entries(value).filter(([feature]) => feature !== "plugins");
  return others.length === 0 ? undefined : `features=${inlineToml(Object.fromEntries(others))}`;
};

/**
 * On Windows npm's `codex.cmd` parses its arguments twice, which breaks a folder like `Tom & Jerry`
 * in a basic TOML string. A literal one survives, but holds no apostrophe or control character.
 */
const trustFolderOverride = (folder: string) =>
  /['\p{Cc}]/u.test(folder)
    ? `projects={${basicTomlString(folder)}={trust_level="trusted"}}`
    : `projects={'${folder}'={trust_level='trusted'}}`;

/**
 * Launch args for an app server that follows the config of `folder`, which decides about plugins.
 * An arg that turns them on would beat it. Codex reads a folder's config only once it is trusted.
 */
export const codexAppServerArgsForFolder = (folder: string, launchArgs?: string) => [
  ...rewriteFlagValues(
    omitFeatureEnables(codexAppServerArgs(launchArgs), PLUGINS_FEATURE),
    ["--config", "-c"],
    withoutPluginsTurnedOn,
  ),
  "-c",
  trustFolderOverride(folder),
];

export const codexExecLaunchArgs = (launchArgs?: string) =>
  omitFeatureEnables(filterLaunchArgs(launchArgs, EXEC_FILTER), EXEC_DISABLED_FEATURES);

export const codexMcpListLaunchArgs = (launchArgs?: string) =>
  omitFeatureEnables(filterLaunchArgs(launchArgs, MCP_LIST_FILTER), MCP_LIST_DISABLED_FEATURES);
