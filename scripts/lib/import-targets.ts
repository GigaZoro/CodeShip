// @effect-diagnostics nodeBuiltinImport:off - Resolves repository paths as text, with no filesystem.
// Which files of a repository a source file names: check:changed picks tests by it, and the
// upstream sync's lease the files importing its conflicts.
import * as NodePath from "node:path";

import { nameKey } from "./cached-tests.ts";

// Relative paths in any string count, so `new URL("./x.ndjson", import.meta.url)` reaches data files, and
// so does a file named after the folder of its importer, as in `join(import.meta.dirname, "x.ts")`.
export const RELATIVE_REFERENCE =
  /["'`](\.\.?\/[^"'`\s$]+|(?<=(?:import\.meta\.dirname|__dirname),\s*["'`])[^."'`\s$][^"'`\s$]*\.\w+)["'`]/g;
export const PACKAGE_IMPORT = /\b(?:from|import|import\s*\(|vi\.mock\()\s*["']([^"'./][^"']*)["']/g;
const SOURCE_SUFFIXES = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", "/index.ts"];

export interface ImportedPackage {
  readonly name: string;
  readonly dir: string;
  readonly exports: unknown;
}

const exportTarget = (exports: unknown, subpath: string) => {
  const entry =
    typeof exports === "object" && exports !== null
      ? Reflect.get(exports, subpath)
      : subpath === "."
        ? exports
        : undefined;
  const target =
    typeof entry === "object" && entry !== null
      ? (Reflect.get(entry, "import") ??
        Reflect.get(entry, "default") ??
        Reflect.get(entry, "types"))
      : entry;
  return typeof target === "string" ? target : undefined;
};

/** Resolves a repository path or a workspace package specifier to the files among `files` it opens. */
export const importResolver = (input: {
  readonly files: ReadonlySet<string>;
  readonly packages: ReadonlyArray<ImportedPackage>;
}) => {
  const byKey = Map.groupBy(input.files, nameKey);
  // A disk that ignores case and Unicode form opens a file an import spells otherwise than Git, so
  // an import reaches every file it can open up to the first that Git spells as the import does.
  const resolvePath = (base: string) => {
    const normalized = NodePath.posix.normalize(base);
    const targets: Array<string> = [];
    for (const candidate of [
      ...SOURCE_SUFFIXES.map((suffix) => normalized + suffix),
      normalized.replace(/\.([cm]?)js$/, ".$1ts"),
    ]) {
      targets.push(...(byKey.get(nameKey(candidate)) ?? []));
      if (input.files.has(candidate)) break;
    }
    return targets;
  };
  const byLongestName = input.packages.toSorted((a, b) => b.name.length - a.name.length);
  const resolvePackage = (specifier: string) => {
    const pkg = byLongestName.find(
      ({ name }) => specifier === name || specifier.startsWith(`${name}/`),
    );
    if (pkg === undefined) return [];
    const subpath = `.${specifier.slice(pkg.name.length)}`;
    const target = exportTarget(pkg.exports, subpath) ?? subpath;
    return resolvePath(NodePath.posix.join(pkg.dir, target));
  };
  return { resolvePath, resolvePackage };
};
