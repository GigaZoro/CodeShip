// @effect-diagnostics nodeBuiltinImport:off -- Vite's optimizer runs before any app or test runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { Plugin, Rolldown, ViteDevServer } from "vite-plus";

interface Generation {
  readonly directory: string;
  readonly files: Map<string, string>;
}

function directoryId(path: string) {
  const stat = NodeFS.lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || NodeFS.realpathSync.native(path) !== path)
    throw new Error("Browser cache directory changed.");
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}

function fingerprint(directory: string, name: string) {
  if (NodePath.basename(name) !== name) throw new Error("Unexpected nested browser cache entry.");
  const path = NodePath.join(directory, name);
  const stat = NodeFS.lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n)
    throw new Error("Browser cache entry is not a private file.");
  return [
    stat.dev,
    stat.ino,
    stat.ctimeNs,
    stat.mtimeNs,
    NodeCrypto.hash("sha256", NodeFS.readFileSync(path)),
  ].join("/");
}

function release(directory: string, generation: Generation) {
  if (directoryId(directory) !== generation.directory) return;
  const names = NodeFS.readdirSync(directory);
  if (names.length !== generation.files.size) return;
  if (names.some((name) => generation.files.get(name) !== fingerprint(directory, name))) return;
  for (const name of names) {
    if (
      directoryId(directory) !== generation.directory ||
      generation.files.get(name) !== fingerprint(directory, name)
    )
      return;
    NodeFS.unlinkSync(NodePath.join(directory, name));
  }
  NodeFS.rmdirSync(directory);
}

/** Separate servers (including concurrent runs in one checkout) never share a bundle reader. */
export function browserTestCachePlugin(parent = NodeOS.tmpdir()): Plugin {
  let root: string;
  let owner: string;
  let server: ViteDevServer | undefined;
  const generations = new Map<string, Generation>();
  // Vite writes metadata and renames the staging directory only after writeBundle.
  const published = () => {
    try {
      const directory = NodePath.join(root, "deps");
      const generation = generations.get(directoryId(directory));
      if (generation && !generation.files.has("_metadata.json"))
        generation.files.set("_metadata.json", fingerprint(directory, "_metadata.json"));
    } catch {
      // A cancelled optimization may never publish a bundle.
    }
  };
  const recorder: Rolldown.Plugin = {
    name: "t3code:record-test-bundle",
    writeBundle({ dir, sourcemap }, bundle) {
      if (!dir || NodePath.dirname(NodePath.resolve(dir)) !== root || !server) return;
      try {
        const staging = NodePath.resolve(dir);
        const directory = directoryId(staging);
        const files = new Map<string, string>();
        for (const output of Object.values(bundle)) {
          files.set(output.fileName, fingerprint(staging, output.fileName));
          if (output.type === "chunk" && (sourcemap === "hidden" || output.sourcemapFileName)) {
            const sourceMap = output.sourcemapFileName ?? `${output.fileName}.map`;
            if (NodeFS.existsSync(NodePath.join(staging, sourceMap)))
              files.set(sourceMap, fingerprint(staging, sourceMap));
          }
        }
        if (!files.size) return;
        files.set("package.json", fingerprint(staging, "package.json"));
        generations.set(directory, { directory, files });
        const optimizer = server.environments.client?.depsOptimizer;
        const pending = Object.values(optimizer?.metadata.discovered ?? {}).find(
          (dep) => dep.processing,
        )?.processing;
        void pending?.then(published).catch(() => undefined);
      } catch (cause) {
        server.config.logger.warn(`Could not verify browser test bundle output. ${String(cause)}`);
      }
    },
  };
  return {
    name: "t3code:browser-test-cache",
    config: {
      order: "post",
      handler() {
        root = NodePath.join(
          NodeFS.realpathSync.native(parent),
          `codeship-browser-${NodeCrypto.randomUUID()}`,
        );
        return {
          cacheDir: root,
          optimizeDeps: {
            rolldownOptions: {
              plugins: [recorder],
            },
          },
        };
      },
    },
    configureServer(current) {
      if (NodePath.resolve(current.config.cacheDir) !== root) return;
      NodeFS.mkdirSync(root, { mode: 0o700 });
      owner = directoryId(root);
      server = current;
      current.config.server.fs.allow.push(root);
      // An explicit-only optimizer has no discovered imports. Its init resolves on publication.
      const optimizer = current.environments.client?.depsOptimizer;
      if (optimizer?.options.noDiscovery) {
        const init = optimizer.init.bind(optimizer);
        optimizer.init = async () => {
          const starting = optimizer.initState === "idle";
          await init();
          if (starting) published();
        };
      }
    },
    // Vite drains pending requests and closes its optimizer before closeServer.
    closeServer() {
      if (!server) return;
      const { logger } = server.config;
      server = undefined;
      try {
        if (directoryId(root) !== owner) return;
        for (const name of NodeFS.readdirSync(root)) {
          const child = NodePath.join(root, name);
          try {
            const generation = generations.get(directoryId(child));
            if (generation) release(child, generation);
          } catch (cause) {
            logger.warn(`Preserved an incomplete browser test bundle. ${String(cause)}`);
          }
        }
        NodeFS.rmdirSync(root);
      } catch {
        // A late writer or an unrecognized file keeps its directory intact.
      } finally {
        generations.clear();
      }
    },
  };
}
