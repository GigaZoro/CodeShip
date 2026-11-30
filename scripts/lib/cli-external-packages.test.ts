// @effect-diagnostics nodeBuiltinImport:off - Scans pnpm store and server sources with Dirent types and bounded concurrency.
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import ts from "typescript-legacy";

import { findEsmImportsOfExternalPackages } from "./cli-executable-imports.ts";

import {
  isExternalCliDependency,
  isRuntimeExternalCliDependency,
  findInlinedExternalPackages,
  selectCliRuntimeExternalDependencies,
  shouldBundleCliDependency,
} from "./cli-external-packages.ts";

// Native bindings live in optionalDependencies; checking dependencies alone misses them.
const PackageManifest = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependenciesMeta: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ optional: Schema.optional(Schema.Boolean) })),
  ),
});
type PackageManifest = typeof PackageManifest.Type;

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest));

describe("shouldBundleCliDependency", () => {
  it("leaves native addons and their dlopen wrappers external", () => {
    for (const id of [
      "node-pty",
      "ffi-rs",
      "@yuuang/ffi-rs-win32-x64-msvc",
      "@ff-labs/fff-node",
      "@napi-rs/keyring",
      "transcribe-cpp",
      "@transcribe-cpp/win32-x64-cpu-vulkan",
      "koffi",
      "@clerk/electron-passkeys",
      "node-addon-api",
    ]) {
      assert.strictEqual(shouldBundleCliDependency(id), false, id);
    }
  });

  it("treats prefix-matched siblings as external", () => {
    assert.strictEqual(shouldBundleCliDependency("node-gyp-build-optional-packages"), false);
  });
});

it.layer(NodeServices.layer)("external package dependency closure", (it) => {
  // Read the pnpm store directly: isolation hides transitive names and exports maps can block package.json.
  // Discover every package name deterministically, but decode manifests lazily so tests only read packages in the external closure.
  const readInstalledPackages = Effect.gen(function* () {
    const path = yield* Path.Path;
    const storeDir = path.resolve(
      path.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "../../node_modules/.pnpm",
    );

    const isAbsentOrNotDir = (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR";
    };

    const storeEntries = yield* Effect.promise(async () => {
      try {
        return await NodeFSP.readdir(storeDir, { withFileTypes: true });
      } catch (error) {
        if (isAbsentOrNotDir(error)) return [];
        throw error;
      }
    });
    const storeDirs = storeEntries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    // Collect candidate manifest paths concurrently, then pick the first path per package deterministically.
    const discovered = yield* Effect.forEach(
      storeDirs,
      (entry) =>
        Effect.promise(async () => {
          const modulesDir = path.join(storeDir, entry, "node_modules");
          let owners: ReadonlyArray<string>;
          try {
            owners = await NodeFSP.readdir(modulesDir);
          } catch (error) {
            if (isAbsentOrNotDir(error)) return [] as Array<readonly [string, string]>;
            throw error;
          }
          const found: Array<readonly [string, string]> = [];
          for (const owner of owners) {
            if (owner.startsWith("@")) {
              let scoped: ReadonlyArray<string>;
              try {
                scoped = await NodeFSP.readdir(path.join(modulesDir, owner));
              } catch (error) {
                if (isAbsentOrNotDir(error)) continue;
                throw error;
              }
              for (const pkg of scoped) {
                const name = `${owner}/${pkg}`;
                found.push([name, path.join(modulesDir, name, "package.json")]);
              }
            } else {
              found.push([owner, path.join(modulesDir, owner, "package.json")]);
            }
          }
          return found;
        }),
      { concurrency: 32 },
    );

    const manifestPaths = new Map<string, Array<string>>();
    for (const batch of discovered) {
      for (const [name, manifestPath] of batch) {
        const existing = manifestPaths.get(name);
        if (existing) existing.push(manifestPath);
        else manifestPaths.set(name, [manifestPath]);
      }
    }

    const decoded = new Map<string, PackageManifest | undefined>();
    const readManifest = async (name: string): Promise<PackageManifest | undefined> => {
      if (decoded.has(name)) return decoded.get(name);
      for (const manifestPath of manifestPaths.get(name) ?? []) {
        let raw: string;
        try {
          raw = await NodeFSP.readFile(manifestPath, "utf8");
        } catch (error) {
          if (isAbsentOrNotDir(error)) continue;
          throw error;
        }
        const manifest = decodeManifest(raw);
        decoded.set(name, manifest);
        return manifest;
      }
      decoded.set(name, undefined);
      return undefined;
    };

    return {
      names: [...manifestPaths.keys()],
      readManifest: (name: string) => Effect.promise(() => readManifest(name)),
    };
  }).pipe(Effect.cached, Effect.runSync);

  const isRuntimeExternal = isRuntimeExternalCliDependency;

  it.effect("keeps every runtime dependency of an external package external too", () =>
    Effect.gen(function* () {
      const installed = yield* readInstalledPackages;
      const violations: string[] = [];
      const seen = new Set<string>();
      const queue = installed.names.filter(isRuntimeExternal);

      for (const name of queue) {
        if (seen.has(name)) continue;
        seen.add(name);

        const manifest = yield* installed.readManifest(name);
        if (!manifest) continue;

        const declared = {
          ...manifest.dependencies,
          ...manifest.optionalDependencies,
          ...manifest.peerDependencies,
        };
        for (const dependency of Object.keys(declared)) {
          if (!isRuntimeExternal(dependency)) {
            violations.push(`${name} -> ${dependency}`);
          }
          if (!seen.has(dependency)) queue.push(dependency);
        }
      }

      assert.deepStrictEqual(
        violations,
        [],
        `these dependencies of external packages would be bundled away and fail to resolve under WSL: ${violations.join(", ")}`,
      );
    }),
  );

  // The stage installs only externals the server lists, so a required peer must be reachable from them.
  it.effect("stages a provider for every required peer of a staged external", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const installed = yield* readInstalledPackages;
      const server = decodeManifest(
        yield* fileSystem.readFileString(
          path.resolve(
            path.dirname(NodeURL.fileURLToPath(import.meta.url)),
            "../../apps/server/package.json",
          ),
        ),
      );

      const staged = new Set<string>();
      const stagedManifests = new Map<string, PackageManifest | undefined>();
      const queue = Object.keys(selectCliRuntimeExternalDependencies(server.dependencies ?? {}));
      for (const name of queue) {
        if (staged.has(name)) continue;
        staged.add(name);
        const manifest = yield* installed.readManifest(name);
        stagedManifests.set(name, manifest);
        queue.push(
          ...Object.keys({ ...manifest?.dependencies, ...manifest?.optionalDependencies }),
        );
      }

      const missing = [...staged].flatMap((name) => {
        const manifest = stagedManifests.get(name);
        return Object.keys(manifest?.peerDependencies ?? {})
          .filter((peer) => !manifest?.peerDependenciesMeta?.[peer]?.optional && !staged.has(peer))
          .map((peer) => `${name} -> ${peer}`);
      });

      assert.deepStrictEqual(
        missing,
        [],
        `these peers of staged external packages are missing from the packaged app; add them to apps/server dependencies: ${missing.join(", ")}`,
      );
    }),
  );

  // Node SEA rejects non-builtin ESM imports; external packages must be loaded via createRequire.
  it.effect("loads every external CLI dependency in apps/server/src without ESM imports", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSrc = path.resolve(
        path.dirname(NodeURL.fileURLToPath(import.meta.url)),
        "../../apps/server/src",
      );
      const violations: string[] = [];

      const isRuntimeImport = (node: ts.ImportDeclaration) => {
        const clause = node.importClause;
        if (!clause) return true;
        if (clause.isTypeOnly) return false;
        if (clause.name) return true;
        const bindings = clause.namedBindings;
        if (!bindings) return true;
        if (ts.isNamespaceImport(bindings)) return true;
        return bindings.elements.some((element) => !element.isTypeOnly);
      };

      const isRuntimeExport = (node: ts.ExportDeclaration) => {
        if (node.isTypeOnly) return false;
        const clause = node.exportClause;
        if (!clause || ts.isNamespaceExport(clause)) return true;
        return clause.elements.some((element) => !element.isTypeOnly);
      };

      const sourceFiles: string[] = [];
      const collectFiles = async (dir: string): Promise<void> => {
        const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
        await Promise.all(
          entries.map(async (entry) => {
            if (entry.name === "testUtils") return;
            const fullPath = path.join(dir, entry.name);
            const isDir = entry.isDirectory()
              ? true
              : entry.isSymbolicLink()
                ? (await NodeFSP.stat(fullPath)).isDirectory()
                : false;
            if (isDir) {
              await collectFiles(fullPath);
              return;
            }
            if (entry.name.endsWith(".ts") && !/\.(?:test|testkit)\.ts$/.test(entry.name)) {
              sourceFiles.push(fullPath);
            }
          }),
        );
      };
      yield* Effect.promise(() => collectFiles(serverSrc));
      sourceFiles.sort();

      const loaded = yield* Effect.forEach(
        sourceFiles,
        (fullPath) =>
          Effect.promise(async () => [fullPath, await NodeFSP.readFile(fullPath, "utf8")] as const),
        { concurrency: 32 },
      );

      for (const [fullPath, source] of loaded) {
        const file = ts.createSourceFile(fullPath, source, ts.ScriptTarget.Latest, false);
        const relative = path.relative(serverSrc, fullPath);
        const visit = (node: ts.Node): void => {
          let specifierNode: ts.Expression | undefined;
          if (ts.isImportDeclaration(node) && isRuntimeImport(node)) {
            specifierNode = node.moduleSpecifier;
          } else if (ts.isExportDeclaration(node) && isRuntimeExport(node)) {
            specifierNode = node.moduleSpecifier;
          } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword
          ) {
            specifierNode = node.arguments[0];
          }
          if (
            specifierNode &&
            ts.isStringLiteralLike(specifierNode) &&
            isExternalCliDependency(specifierNode.text)
          ) {
            violations.push(`${relative}: ${specifierNode.text}`);
          }
          ts.forEachChild(node, visit);
        };
        visit(file);
      }
      assert.deepStrictEqual(
        violations,
        [],
        `runtime ESM imports of external CLI dependencies fail in Node SEA (use createRequire): ${violations.join(", ")}`,
      );
    }),
  );
});

describe("findInlinedExternalPackages", () => {
  const region = (path: string) => `//#region ${path}
var x = 1;
//#endregion
`;

  it("flags an external package that was inlined", () => {
    const source =
      region("../../node_modules/.pnpm/node-addon-api@7.1.1/node_modules/node-addon-api/index.js") +
      region(
        "../../node_modules/.pnpm/node-gyp-build-optional-packages@5.2.2/node_modules/node-gyp-build-optional-packages/index.js",
      );
    const result = findInlinedExternalPackages(source);

    assert.deepStrictEqual(result.inlined, ["node-addon-api", "node-gyp-build-optional-packages"]);
    assert.strictEqual(result.regionCount, 2);
  });

  it("reports the packages that were inlined, not just the violations", () => {
    const source =
      region("../../node_modules/.pnpm/effect@4.0.0/node_modules/effect/dist/index.js") +
      region("../../node_modules/.pnpm/yaml@2.4.0/node_modules/yaml/dist/index.js") +
      region("../../src/server/main.ts");
    const result = findInlinedExternalPackages(source);

    assert.deepStrictEqual(result.inlinedPackages, ["effect", "yaml"]);
    assert.deepStrictEqual(result.inlined, []);
  });

  it("reads the plain `// <path>` markers newer Rolldown emits", () => {
    const source = [
      "// \0rolldown/runtime.js",
      "var x = 1;",
      "// ../../node_modules/.pnpm/node-addon-api@7.1.1/node_modules/node-addon-api/index.js",
      "var y = 2; // trailing comment",
      "// ../../src/server/main.ts",
      "",
    ].join("\n");
    const result = findInlinedExternalPackages(source);

    assert.strictEqual(result.regionCount, 3);
    assert.deepStrictEqual(result.inlined, ["node-addon-api"]);
  });
});

describe("findEsmImportsOfExternalPackages", () => {
  it("flags static and dynamic imports of file-backed packages", () => {
    const source = [
      'import { FileFinder } from "@ff-labs/fff-node";',
      'import * as fs from "fs";',
      'import { createRequire } from "node:module";',
      'const pty = () => import("node-pty");',
      'const data = () => import("@ff-labs/fff-bin-linux-x64-gnu", { with: { type: "json" } });',
      'const lazy = () => import(/* @vite-ignore */ "ffi-rs");',
      'const local = () => import("./chunk-abc.mjs");',
    ].join("\n");

    assert.deepStrictEqual(findEsmImportsOfExternalPackages(source), [
      "@ff-labs/fff-bin-linux-x64-gnu",
      "@ff-labs/fff-node",
      "ffi-rs",
      "node-pty",
    ]);
  });

  it("flags side-effect imports and re-exports too", () => {
    const source = ['import "msgpackr-extract";', 'export { load } from "ffi-rs";'].join("\n");
    assert.deepStrictEqual(findEsmImportsOfExternalPackages(source), [
      "ffi-rs",
      "msgpackr-extract",
    ]);
  });

  it("ignores imports inside generated extension source and comments", () => {
    const source = [
      'const extension = `import { Type } from "typebox";\nimport type { ExtensionAPI } from "@earendil-works/pi-coding-agent";`;',
      '// import "comment-only";',
      "const example = 'import(\"string-only\")';",
      'const interpolated = `source ${import("real-package")}`;',
    ].join("\n");
    assert.deepStrictEqual(findEsmImportsOfExternalPackages(source), ["real-package"]);
  });

  it("allows optional dynamic Bun built-ins but rejects static imports", () => {
    assert.deepStrictEqual(
      findEsmImportsOfExternalPackages('const load = () => import("bun:sqlite");'),
      [],
    );
    assert.deepStrictEqual(
      findEsmImportsOfExternalPackages('import { Database } from "bun:sqlite";'),
      ["bun:sqlite"],
    );
  });

  it("does not mistake createRequire calls for imports", () => {
    const source = 'const { FileFinder } = createRequire(import.meta.url)("@ff-labs/fff-node");';
    assert.deepStrictEqual(findEsmImportsOfExternalPackages(source), []);
  });
});
