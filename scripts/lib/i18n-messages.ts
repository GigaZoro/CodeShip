// @effect-diagnostics nodeBuiltinImport:off - A synchronous maintainer helper over source files.
/** The UI messages source passes to the translators, which `i18n-catalog.ts` and `i18n-diff-gate.mjs` both check. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
// The compiler API; TypeScript 7 no longer exports it.
import ts from "typescript-legacy";

import { importResolver, type ImportedPackage } from "./import-targets.ts";

export const I18N_SOURCE_DIRS = [
  "apps/web/src",
  "apps/mobile/src",
  "apps/desktop/src",
  "packages/client-runtime/src",
  "packages/shared/src",
];

export interface SourceMessage {
  plural: boolean;
  /** The English singular, for plural messages. */
  one?: string;
  /** Used by both `t` and `tn`. */
  mixed?: true;
  readonly files: Set<string>;
}

type TranslatorKind = "t" | "tn";

export const TRANSLATOR_KINDS: ReadonlyMap<string, TranslatorKind> = new Map([
  ["t", "t"],
  ["tx", "t"],
  ["msg", "t"],
  ["tn", "tn"],
]);
const I18N_FILE_RE = /(?:^|\/)i18n\.tsx?$/;
const VIRTUAL_I18N_SPECIFIER_RE = /^(?:\.\.?\/|~\/|@t3tools\/)(?:.*\/)?i18n(?:\.tsx?|\.m?js)?$/;
const EXTRA_SOURCE_SUFFIXES = ["/index.tsx", ".tsx", ".ts"];

// Fallback ambient declarations for synthetic single-file / temp-workspace tests that omit
// `import { t } from "./i18n"`. Any local declaration or import shadows these via normal TS scoping.
const AMBIENT_I18N_TEXT = `
declare function t(message: string, values?: unknown): string;
declare function tx(message: string, values?: unknown): unknown;
declare function msg(message: string): string;
declare function tn(count: number, one: string, other: string, values?: unknown): string;
`;

const VIRTUAL_I18N_MODULE_TEXT = `
export declare function t(message: string, values?: unknown): string;
export declare function tx(message: string, values?: unknown): unknown;
export declare function msg(message: string): string;
export declare function tn(count: number, one: string, other: string, values?: unknown): string;
`;

const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  moduleDetection: ts.ModuleDetectionKind.Force,
  jsx: ts.JsxEmit.Preserve,
  lib: ["lib.esnext.d.ts"],
  types: [],
  skipLibCheck: true,
  noEmit: true,
  allowImportingTsExtensions: true,
  strictNullChecks: true,
};

const REPO_ROOT = toPosixPath(NodePath.resolve(import.meta.dirname, "../.."));
const LIB_DIR = toPosixPath(NodePath.dirname(ts.getDefaultLibFilePath(COMPILER_OPTIONS)));
const cachedExternalFiles = new Map<string, ts.SourceFile>();

function isCacheableExternalFile(normPath: string): boolean {
  return normPath.startsWith(`${LIB_DIR}/`) || normPath.includes("/node_modules/");
}

function getCachedExternalSourceFile(
  baseHost: ts.CompilerHost,
  filePath: string,
  languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions,
  onError?: (message: string) => void,
  shouldCreate?: boolean,
): ts.SourceFile | undefined {
  const norm = toPosixPath(filePath);
  if (!isCacheableExternalFile(norm)) return undefined;
  const cached = cachedExternalFiles.get(norm);
  if (cached) return cached;
  const parsed = baseHost.getSourceFile(filePath, languageVersion, onError, shouldCreate);
  if (parsed) cachedExternalFiles.set(norm, parsed);
  return parsed;
}

function toPosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

export function literalText(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isParenthesizedExpression(node)) return literalText(node.expression);
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : undefined;
}

/** The literal, or each literal branch of `cond ? "A" : "B"`, which the `t` types also accept. */
function literalTexts(node: ts.Node | undefined): string[] {
  if (node && ts.isParenthesizedExpression(node)) return literalTexts(node.expression);
  if (node && ts.isConditionalExpression(node)) {
    return [...literalTexts(node.whenTrue), ...literalTexts(node.whenFalse)];
  }
  const text = literalText(node);
  return text === undefined ? [] : [text];
}

function declarationTranslatorKind(
  declaration: ts.Declaration | undefined,
  virtualFiles: ReadonlySet<string>,
): TranslatorKind | undefined {
  if (!declaration) return undefined;
  const sourceFile = declaration.getSourceFile();
  if (!sourceFile) return undefined;
  const fileName = toPosixPath(sourceFile.fileName);
  if (fileName.includes("/node_modules/")) return undefined;
  if (!virtualFiles.has(fileName) && !I18N_FILE_RE.test(fileName)) return undefined;
  const named = declaration as ts.NamedDeclaration;
  const name = named.name && ts.isIdentifier(named.name) ? named.name.text : undefined;
  return name ? TRANSLATOR_KINDS.get(name) : undefined;
}

function typeTranslatorKind(
  checker: ts.TypeChecker,
  type: ts.Type,
  virtualFiles: ReadonlySet<string>,
  seen = new Set<ts.Type>(),
): TranslatorKind | undefined {
  if (seen.has(type)) return undefined;
  seen.add(type);
  const nonNullable = checker.getNonNullableType(type);
  if (nonNullable !== type) return typeTranslatorKind(checker, nonNullable, virtualFiles, seen);
  if (nonNullable.flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(nonNullable);
    return constraint ? typeTranslatorKind(checker, constraint, virtualFiles, seen) : undefined;
  }
  if (nonNullable.isUnion()) {
    let kind: TranslatorKind | undefined;
    for (const branch of nonNullable.types) {
      const branchKind = typeTranslatorKind(checker, branch, virtualFiles, seen);
      if (!branchKind || (kind !== undefined && kind !== branchKind)) return undefined;
      kind = branchKind;
    }
    return kind;
  }
  const signatures = nonNullable.getCallSignatures();
  if (signatures.length === 0) return undefined;
  let kind: TranslatorKind | undefined;
  for (const signature of signatures) {
    const sigKind = declarationTranslatorKind(signature.declaration, virtualFiles);
    if (!sigKind || (kind !== undefined && kind !== sigKind)) return undefined;
    kind = sigKind;
  }
  return kind;
}

function extractFromSourceFile(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  virtualFiles: ReadonlySet<string>,
): Array<{ key: string; plural: boolean; one?: string }> {
  const found: Array<{ key: string; plural: boolean; one?: string }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const arg0Literals = literalTexts(node.arguments[0]);
      const arg1Literal = node.arguments.length >= 3 ? literalText(node.arguments[1]) : undefined;
      const arg2Literal = node.arguments.length >= 3 ? literalText(node.arguments[2]) : undefined;
      if (arg0Literals.length > 0 || (arg1Literal !== undefined && arg2Literal !== undefined)) {
        const kind = typeTranslatorKind(
          checker,
          checker.getTypeAtLocation(node.expression),
          virtualFiles,
        );
        if (kind === "t") {
          for (const key of arg0Literals) found.push({ key, plural: false });
        } else if (kind === "tn" && arg1Literal !== undefined && arg2Literal !== undefined) {
          found.push({ key: arg2Literal, plural: true, one: arg1Literal });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function extensionFor(fileName: string): ts.Extension {
  if (fileName.endsWith(".d.ts")) return ts.Extension.Dts;
  if (fileName.endsWith(".tsx")) return ts.Extension.Tsx;
  return ts.Extension.Ts;
}

/** Each message one source file passes to `t`, `tx`, `msg` or `tn`, or to a parameter or member typed as one. */
export function sourceFileMessages(
  fileName: string,
  text: string,
): Array<{ key: string; plural: boolean; one?: string }> {
  const ambientPath = "/__t3_i18n_ambient__.d.ts";
  const virtualI18nPath = "/__t3_i18n_module__.d.ts";
  const normalizedName = toPosixPath(fileName);
  const isAbsolute =
    NodePath.isAbsolute(fileName) ||
    normalizedName.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalizedName);
  const entryPath = isAbsolute ? normalizedName : `/${normalizedName}`;
  const virtualFiles = new Set([ambientPath, virtualI18nPath]);

  const files = new Map<string, string>([
    [ambientPath, AMBIENT_I18N_TEXT],
    [virtualI18nPath, VIRTUAL_I18N_MODULE_TEXT],
    [entryPath, text],
  ]);

  const baseHost = ts.createCompilerHost(COMPILER_OPTIONS, true);
  const resolutionCache = ts.createModuleResolutionCache(
    REPO_ROOT,
    (fileName) => baseHost.getCanonicalFileName(fileName),
    COMPILER_OPTIONS,
  );
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (path) => files.has(toPosixPath(path)) || baseHost.fileExists(path),
    readFile: (path) => files.get(toPosixPath(path)) ?? baseHost.readFile(path),
    getSourceFile: (path, languageVersion, onError, shouldCreate) => {
      const content = files.get(toPosixPath(path));
      if (content !== undefined) return ts.createSourceFile(path, content, languageVersion, true);
      return (
        getCachedExternalSourceFile(baseHost, path, languageVersion, onError, shouldCreate) ??
        baseHost.getSourceFile(path, languageVersion, onError, shouldCreate)
      );
    },
    resolveModuleNames: (moduleNames, containingFile) =>
      moduleNames.map((specifier) => {
        const normContaining = toPosixPath(containingFile);
        const isSyntheticEntry = normContaining === entryPath && !isAbsolute;
        const isLocalSpecifier =
          specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("~/");
        if (!isSyntheticEntry || !isLocalSpecifier) {
          const resolved = ts.resolveModuleName(
            specifier,
            containingFile,
            COMPILER_OPTIONS,
            baseHost,
            resolutionCache,
          ).resolvedModule;
          if (resolved) return resolved;
          // Bare synthetic file names (e.g. "View.tsx") have no real directory on disk; try resolving
          // external and workspace packages from apps/web so React/Effect/workspace types work.
          if (isSyntheticEntry) {
            const repoResolved = ts.resolveModuleName(
              specifier,
              NodePath.posix.join(REPO_ROOT, "apps/web/src", normalizedName),
              COMPILER_OPTIONS,
              baseHost,
              resolutionCache,
            ).resolvedModule;
            if (repoResolved) return repoResolved;
          }
        }
        if (
          !normContaining.includes("/node_modules/") &&
          VIRTUAL_I18N_SPECIFIER_RE.test(specifier)
        ) {
          return {
            resolvedFileName: virtualI18nPath,
            extension: ts.Extension.Dts,
            isExternalLibraryImport: false,
          };
        }
        return undefined;
      }),
  };

  const program = ts.createProgram([ambientPath, entryPath], COMPILER_OPTIONS, host);
  const sourceFile = program.getSourceFile(entryPath);
  if (!sourceFile) return [];
  return extractFromSourceFile(sourceFile, program.getTypeChecker(), virtualFiles);
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "locales")
        files.push(...sourceFiles(path));
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec|bench)\.tsx?$/.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

function loadWorkspacePackages(root: string): ImportedPackage[] {
  const packages: ImportedPackage[] = [];
  for (const group of ["packages", "apps"]) {
    const groupDir = NodePath.join(root, group);
    if (!NodeFS.existsSync(groupDir)) continue;
    for (const entry of NodeFS.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = NodePath.join(groupDir, entry.name, "package.json");
      if (!NodeFS.existsSync(pkgPath)) continue;
      try {
        const manifest = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as {
          readonly name?: unknown;
          readonly exports?: unknown;
        };
        if (typeof manifest.name !== "string") continue;
        packages.push({
          name: manifest.name,
          dir: `${group}/${entry.name}`,
          exports: manifest.exports,
        });
      } catch {
        // Ignore malformed manifests outside source directories.
      }
    }
  }
  return packages;
}

function wildcardExportTarget(exports: unknown, subpath: string): string | undefined {
  if (typeof exports !== "object" || exports === null) return undefined;
  for (const [pattern, rawEntry] of Object.entries(exports as Record<string, unknown>)) {
    const star = pattern.indexOf("*");
    if (star === -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
    const rawTarget =
      typeof rawEntry === "object" && rawEntry !== null
        ? (Reflect.get(rawEntry, "import") ??
          Reflect.get(rawEntry, "default") ??
          Reflect.get(rawEntry, "types"))
        : rawEntry;
    if (typeof rawTarget === "string") return rawTarget.replace("*", matched);
  }
  return undefined;
}

function resolveOnDisk(root: string, relBase: string): string | undefined {
  const normalized = NodePath.posix.normalize(relBase);
  if (normalized.startsWith("..")) return undefined;
  const stem = normalized.replace(/\.(?:[cm]?js|jsx)$/u, "");
  const candidates = [
    normalized,
    stem,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
  ];
  for (const candidate of candidates) {
    const abs = NodePath.join(root, candidate);
    try {
      if (NodeFS.statSync(abs).isFile()) return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

/** Every message in the source directories, keyed by its English text (a plural's `other` form). */
export function collectSourceMessages(
  root: string,
  sourceDirs: ReadonlyArray<string> = I18N_SOURCE_DIRS,
): Map<string, SourceMessage> {
  const absRoot = NodePath.resolve(root);
  const posixRoot = toPosixPath(absRoot);
  const entries: Array<{ readonly posixPath: string; readonly relPath: string }> = [];
  const knownRelFiles = new Set<string>();

  for (const dir of sourceDirs) {
    const absDir = NodePath.isAbsolute(dir) ? dir : NodePath.join(absRoot, dir);
    for (const absPath of sourceFiles(absDir)) {
      const relPath = toPosixPath(NodePath.relative(absRoot, absPath));
      knownRelFiles.add(relPath);
      entries.push({ posixPath: toPosixPath(absPath), relPath });
    }
  }
  if (entries.length === 0) return new Map();

  const packages = loadWorkspacePackages(absRoot);
  const byLongestPackage = packages.toSorted((left, right) => right.name.length - left.name.length);
  const { resolvePath, resolvePackage } = importResolver({
    files: knownRelFiles,
    packages,
  });

  const resolveCandidate = (relBase: string): string | undefined => {
    const normalized = NodePath.posix.normalize(relBase);
    const direct = resolvePath(normalized)[0];
    if (direct) return direct;
    const stem = normalized.replace(/\.(?:[cm]?js|jsx)$/u, "");
    for (const suffix of EXTRA_SOURCE_SUFFIXES) {
      const candidate = stem + suffix;
      if (knownRelFiles.has(candidate)) return candidate;
    }
    return resolveOnDisk(absRoot, normalized);
  };

  const ambientPath = NodePath.posix.join(posixRoot, "__t3_i18n_ambient__.d.ts");
  const virtualI18nPath = NodePath.posix.join(posixRoot, "__t3_i18n_module__.d.ts");
  const virtualFiles = new Set([ambientPath, virtualI18nPath]);

  const baseHost = ts.createCompilerHost(COMPILER_OPTIONS, true);
  const moduleResolutionCache = ts.createModuleResolutionCache(
    posixRoot,
    (fileName) => baseHost.getCanonicalFileName(fileName),
    COMPILER_OPTIONS,
  );
  const resolveCache = new Map<string, ts.ResolvedModuleFull | null>();
  const resolveModule = (
    specifier: string,
    containingFile: string,
  ): ts.ResolvedModuleFull | undefined => {
    const cacheKey = `${containingFile}\u0000${specifier}`;
    if (resolveCache.has(cacheKey)) return resolveCache.get(cacheKey) ?? undefined;
    const normContaining = toPosixPath(containingFile);
    const fromRel = toPosixPath(NodePath.relative(absRoot, containingFile));
    let relTarget: string | undefined;

    if (!normContaining.includes("/node_modules/")) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        relTarget = resolveCandidate(
          NodePath.posix.join(NodePath.posix.dirname(fromRel), specifier),
        );
      } else if (specifier.startsWith("~/")) {
        const srcIdx = fromRel.lastIndexOf("/src/");
        const srcRoot =
          srcIdx !== -1
            ? fromRel.slice(0, srcIdx + 4)
            : fromRel.startsWith("src/")
              ? "src"
              : undefined;
        if (srcRoot) relTarget = resolveCandidate(NodePath.posix.join(srcRoot, specifier.slice(2)));
      } else {
        relTarget = resolvePackage(specifier)[0];
        if (!relTarget) {
          const pkg = byLongestPackage.find(
            ({ name }) => specifier === name || specifier.startsWith(`${name}/`),
          );
          if (pkg) {
            const subpath = `.${specifier.slice(pkg.name.length)}`;
            const entry =
              typeof pkg.exports === "object" && pkg.exports !== null
                ? Reflect.get(pkg.exports, subpath)
                : subpath === "."
                  ? pkg.exports
                  : undefined;
            const rawTarget =
              typeof entry === "object" && entry !== null
                ? (Reflect.get(entry, "import") ??
                  Reflect.get(entry, "default") ??
                  Reflect.get(entry, "types"))
                : entry;
            const target =
              (typeof rawTarget === "string" ? rawTarget : undefined) ??
              wildcardExportTarget(pkg.exports, subpath) ??
              subpath;
            relTarget = resolveCandidate(NodePath.posix.join(pkg.dir, target));
          }
        }
      }
    }

    let resolved: ts.ResolvedModuleFull | undefined;
    if (relTarget) {
      const resolvedFileName = NodePath.posix.join(posixRoot, relTarget);
      resolved = {
        resolvedFileName,
        extension: extensionFor(resolvedFileName),
        isExternalLibraryImport: false,
      };
    } else {
      resolved = ts.resolveModuleName(
        specifier,
        containingFile,
        COMPILER_OPTIONS,
        baseHost,
        moduleResolutionCache,
      ).resolvedModule;
      if (
        !resolved &&
        !normContaining.includes("/node_modules/") &&
        VIRTUAL_I18N_SPECIFIER_RE.test(specifier)
      ) {
        resolved = {
          resolvedFileName: virtualI18nPath,
          extension: ts.Extension.Dts,
          isExternalLibraryImport: false,
        };
      }
    }
    resolveCache.set(cacheKey, resolved ?? null);
    return resolved;
  };

  const entryPaths = new Set(entries.map(({ posixPath }) => posixPath));
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (filePath) => {
      const norm = toPosixPath(filePath);
      return virtualFiles.has(norm) || baseHost.fileExists(filePath);
    },
    readFile: (filePath) => {
      const norm = toPosixPath(filePath);
      if (norm === ambientPath) return AMBIENT_I18N_TEXT;
      if (norm === virtualI18nPath) return VIRTUAL_I18N_MODULE_TEXT;
      if (entryPaths.has(norm)) return NodeFS.readFileSync(filePath, "utf8");
      return baseHost.readFile(filePath);
    },
    getSourceFile: (filePath, languageVersion, onError, shouldCreate) => {
      const norm = toPosixPath(filePath);
      if (norm === ambientPath)
        return ts.createSourceFile(norm, AMBIENT_I18N_TEXT, languageVersion, true);
      if (norm === virtualI18nPath) {
        return ts.createSourceFile(norm, VIRTUAL_I18N_MODULE_TEXT, languageVersion, true);
      }
      if (entryPaths.has(norm)) {
        const text = NodeFS.readFileSync(filePath, "utf8");
        return ts.createSourceFile(filePath, text, languageVersion, true);
      }
      return (
        getCachedExternalSourceFile(baseHost, filePath, languageVersion, onError, shouldCreate) ??
        baseHost.getSourceFile(filePath, languageVersion, onError, shouldCreate)
      );
    },
    resolveModuleNames: (moduleNames, containingFile) =>
      moduleNames.map((specifier) => resolveModule(specifier, containingFile)),
  };

  const program = ts.createProgram(
    [ambientPath, ...entries.map(({ posixPath }) => posixPath)],
    COMPILER_OPTIONS,
    host,
  );
  const checker = program.getTypeChecker();

  const messages = new Map<string, SourceMessage>();
  for (const entry of entries) {
    const sourceFile = program.getSourceFile(entry.posixPath);
    if (!sourceFile) {
      throw new Error(`Could not load i18n source file: ${entry.relPath}`);
    }
    for (const { key, plural, one } of extractFromSourceFile(sourceFile, checker, virtualFiles)) {
      const existing = messages.get(key);
      if (existing) {
        existing.files.add(entry.relPath);
        if (existing.plural !== plural) {
          // Plural forms serve both calls, whichever file is read first.
          existing.mixed = true;
          existing.plural = true;
          if (one !== undefined) existing.one = one;
        }
      } else
        messages.set(key, {
          plural,
          ...(one === undefined ? {} : { one }),
          files: new Set([entry.relPath]),
        });
    }
  }
  return messages;
}
