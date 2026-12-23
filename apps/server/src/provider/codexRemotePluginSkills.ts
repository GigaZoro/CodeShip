import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { compareSemverVersions } from "@t3tools/shared/semver";

/** Codex writes this next to the versions of each plugin it downloaded for the account. */
const REMOTE_PLUGIN_METADATA_FILE = ".codex-remote-plugin-install.json";
/** Codex prefers this version folder over any numbered one. */
const LOCAL_VERSION = "local";

/** Codex drops its bundled copy of these plugins once it downloaded the account's own. */
const REPLACED_BUNDLED_PLUGINS = ["sites", "visualize"];

const isInPlugin = (file: string, plugin: string) =>
  file.replaceAll("\\", "/").includes(`/plugins/cache/${plugin}/`);

/** Whether one of these downloaded plugins replaces the bundled one this skill belongs to. */
export const isReplacedBundledSkill = (skill: string, downloadedRoots: ReadonlyArray<string>) =>
  REPLACED_BUNDLED_PLUGINS.some(
    (plugin) =>
      isInPlugin(skill, `openai-bundled/${plugin}`) &&
      downloadedRoots.some((root) => isInPlugin(root, `openai-curated-remote/${plugin}`)),
  );

/**
 * The skill folders of the plugins Codex already downloaded for the signed-in account. Codex lists
 * them only in a process that also syncs those plugins, so one that does not must be told.
 */
export const downloadedPluginSkillRoots = Effect.fn("downloadedPluginSkillRoots")(function* (
  codexHome: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cache = path.join(codexHome, "plugins", "cache");
  const entries = (folder: string) =>
    fileSystem
      .readDirectory(folder)
      .pipe(
        Effect.catch((cause) =>
          (cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.logWarning("A Codex plugin folder could not be read.", { cause })
          ).pipe(Effect.as<ReadonlyArray<string>>([])),
        ),
      );
  // Codex and macOS keep dot files beside the plugins and their versions.
  const folders = (names: ReadonlyArray<string>) => names.filter((name) => !name.startsWith("."));

  const roots: Array<string> = [];
  for (const marketplace of folders(yield* entries(cache))) {
    for (const name of folders(yield* entries(path.join(cache, marketplace)))) {
      const plugin = path.join(cache, marketplace, name);
      const files = yield* entries(plugin);
      if (!files.includes(REMOTE_PLUGIN_METADATA_FILE)) continue;
      const versions = folders(files);
      const active = versions.includes(LOCAL_VERSION)
        ? LOCAL_VERSION
        : versions.toSorted(compareSemverVersions).at(-1);
      if (active === undefined) continue;
      if ((yield* entries(path.join(plugin, active))).includes("skills")) {
        roots.push(path.join(plugin, active, "skills"));
      }
    }
  }
  return roots.toSorted();
});
