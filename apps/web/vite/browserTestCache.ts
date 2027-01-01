// @effect-diagnostics nodeBuiltinImport:off -- Vite's optimizer runs before any app or test runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { Plugin } from "vite-plus";

/**
 * Keeps each server's dependency bundle (about 100 MB) in a temporary folder of its own: one in the
 * checkout would be copied into the backup that releasing the worktree saves. A killed run cannot
 * remove its own, so check-changed-receipt.cjs sweeps old folders with this prefix.
 */
export function browserTestCachePlugin(parent = NodeOS.tmpdir()): Plugin {
  let folder: string;
  return {
    name: "t3code:browser-test-cache",
    config: {
      order: "post",
      handler() {
        folder = NodePath.join(
          NodeFS.realpathSync.native(parent),
          `codeship-browser-${NodeCrypto.randomUUID()}`,
        );
        // React Compiler excludes dependencies by their node_modules path. Compiling a bundled
        // hook again can change how many hooks it calls between renders.
        return { cacheDir: NodePath.join(folder, "node_modules", ".vite") };
      },
    },
    configureServer({ config }) {
      NodeFS.mkdirSync(folder, { mode: 0o700 });
      config.server.fs.allow.push(folder);
      // Not when the server closes: the bundler can still be writing then, and a write that fails
      // ends a run whose tests passed. Node exits only after the bundler is done.
      process.once("exit", () => {
        try {
          NodeFS.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch (cause) {
          config.logger.warn(
            `Could not remove the browser test bundle ${folder}. ${String(cause)}`,
          );
        }
      });
    },
  };
}
