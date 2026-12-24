import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import { parse } from "smol-toml";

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
  `-c 'features={"plugins"=true}'`,
  `-c "features={'plugins'=true}"`,
  "-c features={hooks=false,plugins=true}",
];

const decodeLaunchConfig = Schema.decodeUnknownSync(
  Schema.Struct({
    features: Schema.optionalKey(Schema.Struct({ plugins: Schema.optionalKey(Schema.Boolean) })),
    projects: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Struct({ trust_level: Schema.String })),
    ),
  }),
);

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
  const overrides = args.flatMap(
    (arg) => /^(?:-c=?|--config=)?((?:features(?:\.plugins)?|projects)=.*)$/u.exec(arg)?.[1] ?? [],
  );
  const { features, projects } = decodeLaunchConfig(
    Object.assign({}, ...overrides.map((override) => parse(override))),
  );
  if (features?.plugins !== undefined) return features.plugins;
  if (cwd === undefined || projects?.[cwd]?.trust_level !== "trusted") return true;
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
