import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";

/** Every way a user's launch arguments can turn Codex plugins on. */
export const PLUGIN_ENABLING_ARGS = [
  "--enable plugins",
  "--enable=plugins",
  "-c features.plugins=true",
  "-c=features.plugins=true",
  "-cfeatures.plugins=true",
  "--config features.plugins=true",
  "--config=features.plugins=true",
  "-c features={plugins=true}",
];

const trustedFolder = (folder: string) =>
  `projects={${JSON.stringify(folder)}={trust_level="trusted"}}`;

/**
 * Whether a Codex launch starts the plugin sync: `--enable` beats `-c`, which beats a trusted
 * folder's own config, and Codex has plugins on when nothing says otherwise.
 */
export const codexLaunchSyncsPlugins = Effect.fn("codexLaunchSyncsPlugins")(function* (
  args: ReadonlyArray<string>,
  cwd: string | undefined,
) {
  if (
    args.some(
      (arg, i) => arg === "--enable=plugins" || (arg === "--enable" && args[i + 1] === "plugins"),
    )
  )
    return true;
  const override = args.findLast((arg) =>
    /^(?:-c=?|--config=)?features(?:\.plugins=|=\{plugins=)/u.test(arg),
  );
  if (override !== undefined) return !/=false\}?$/u.test(override);
  if (cwd === undefined) return true;
  if (!args.includes(trustedFolder(cwd))) return true;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* fileSystem
    .readFileString(path.join(cwd, ".codex", "config.toml"))
    .pipe(Effect.orElseSucceed(() => ""));
  return config !== "[features]\nplugins = false\n";
});

export interface CodexAppServerLaunch {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
}

export const codexAppServerLaunch = (
  command: ChildProcess.Command,
): CodexAppServerLaunch | undefined =>
  ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
    ? { args: command.args.map(String), cwd: command.options.cwd }
    : undefined;
