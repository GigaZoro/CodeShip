// @effect-diagnostics nodeBuiltinImport:off - Scans server sources with Dirent types and bounded concurrency.
// @test-input ../../apps/server/src/**/*.ts
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import ts from "typescript-legacy";

import { isExternalCliDependency } from "./cli-external-packages.ts";

it.layer(NodeServices.layer)("server imports of external CLI packages", (it) => {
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
