import { assert, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { downloadedPluginSkillRoots } from "./codexRemotePluginSkills.ts";

/** Reads a home where `plugins` are downloaded, macOS left a file, and `unreadable` stays closed. */
const readRoots = Effect.fn(function* (
  plugins: ReadonlyArray<string>,
  unreadable?: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const codexHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-home-" });
  const cache = path.join(codexHome, "plugins", "cache");
  for (const plugin of plugins) {
    const folder = path.join(cache, "openai-curated-remote", plugin);
    yield* fileSystem.makeDirectory(path.join(folder, "1.0.0", "skills"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(folder, ".codex-remote-plugin-install.json"), "{}");
    yield* fileSystem.writeFileString(path.join(cache, ".DS_Store"), "");
  }
  const locked = unreadable && path.join(cache, "openai-curated-remote", ...unreadable);
  const logs: Array<unknown> = [];
  const roots = yield* downloadedPluginSkillRoots(codexHome).pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fileSystem,
      readDirectory: (folder, options) =>
        folder === locked
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readDirectory",
                pathOrDescriptor: folder,
              }),
            )
          : fileSystem.readDirectory(folder, options),
    }),
    Effect.provide(Logger.layer([Logger.make(({ message }) => void logs.push(message))])),
  );
  return { plugins: roots.map((root) => root.split(path.sep).at(-3)), logs: logs.length };
});

const layer = Layer.merge(NodeFileSystem.layer, NodePath.layer);

it.effect.each([
  { name: "a home without plugins", plugins: [], expected: { plugins: [], logs: 0 } },
  {
    name: "downloaded plugins",
    plugins: ["figma", "linear"],
    expected: { plugins: ["figma", "linear"], logs: 0 },
  },
  {
    name: "a plugin it may not open",
    plugins: ["figma", "linear"],
    unreadable: ["figma"],
    expected: { plugins: ["linear"], logs: 1 },
  },
  {
    name: "a plugin version it may not open",
    plugins: ["figma", "linear"],
    unreadable: ["figma", "1.0.0"],
    expected: { plugins: ["linear"], logs: 1 },
  },
])("reads the skill folders of $name", ({ plugins, unreadable, expected }) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* readRoots(plugins, unreadable), expected);
  }).pipe(Effect.provide(layer)),
);
