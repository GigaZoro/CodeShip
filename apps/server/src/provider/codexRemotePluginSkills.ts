import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { compareSemverVersions } from "@t3tools/shared/semver";

/** Codex writes this next to the versions of each plugin it downloaded for the account. */
const REMOTE_PLUGIN_METADATA_FILE = ".codex-remote-plugin-install.json";
/** Codex drops a downloaded plugin that this marketplace also installed. */
const CURATED_MARKETPLACE = "openai-curated";
/** Codex prefers this version folder over any numbered one. */
const LOCAL_VERSION = "local";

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
    fileSystem.readDirectory(folder).pipe(Effect.orElseSucceed((): Array<string> => []));

  const curated = new Set(yield* entries(path.join(cache, CURATED_MARKETPLACE)));
  const roots: Array<string> = [];
  for (const marketplace of yield* entries(cache)) {
    for (const plugin of yield* entries(path.join(cache, marketplace))) {
      if (marketplace !== CURATED_MARKETPLACE && curated.has(plugin)) continue;
      const files = yield* entries(path.join(cache, marketplace, plugin));
      if (!files.includes(REMOTE_PLUGIN_METADATA_FILE)) continue;
      const versions = files.filter((file) => !file.startsWith("."));
      const active = versions.includes(LOCAL_VERSION)
        ? LOCAL_VERSION
        : versions.toSorted(compareSemverVersions).at(-1);
      if (active === undefined) continue;
      const skills = path.join(cache, marketplace, plugin, active, "skills");
      if (yield* fileSystem.exists(skills).pipe(Effect.orElseSucceed(() => false))) {
        roots.push(skills);
      }
    }
  }
  return roots.toSorted();
});
