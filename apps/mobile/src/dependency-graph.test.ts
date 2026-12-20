import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { type ESTree, parseSync, transformWithOxc, Visitor } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

/** Dynamic imports cannot create Metro initialization cycles: they resolve after both modules initialize. */

const SOURCE_ROOT = __dirname;

const PLATFORMS = ["android", "ios"] as const;

type Platform = (typeof PLATFORMS)[number];

/** Expo's default `resolver.sourceExts`, which Metro tries in this order. */
const SOURCE_EXTENSIONS = ["ts", "tsx", "mjs", "js", "jsx", "json", "cjs", "scss", "sass", "css"];

/** Expo's default `resolver.resolverMainFields`: where Metro looks for a folder's entry file. */
const PACKAGE_MAIN_FIELDS = ["react-native", "browser", "main"];

const isGraphFile = (filePath: string): boolean =>
  /\.tsx?$/.test(filePath) &&
  !filePath.includes(".test.") &&
  !filePath.includes("test-support") &&
  !filePath.endsWith(".d.ts");

function isRelevantForPlatform(filePath: string, platform: Platform): boolean {
  const name = NodePath.basename(filePath);
  if (platform === "android") {
    return !name.includes(".ios.");
  }
  return !name.includes(".android.");
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of NodeFS.readdirSync(dir)) {
    const filePath = NodePath.join(dir, entry);
    if (NodeFS.statSync(filePath).isDirectory()) {
      collectSourceFiles(filePath, out);
    } else if (entry === "package.json") {
      packageMain(filePath, NodeFS.readFileSync(filePath, "utf8"));
    } else if (isGraphFile(filePath)) {
      out.push(filePath);
    }
  }
  return out;
}

interface SourceTree {
  readonly root: string;
  readonly isFile: (path: string) => boolean;
  readonly read: (path: string) => string;
}

const DISK: SourceTree = {
  root: SOURCE_ROOT,
  isFile: (path) => NodeFS.statSync(path, { throwIfNoEntry: false })?.isFile() ?? false,
  read: (path) => NodeFS.readFileSync(path, "utf8"),
};

/**
 * Metro's order (metro-resolver `resolveModulePath`): the path as written, then per extension
 * `.<platform>`, `.native` and plain, then the directory's entry file the same way.
 */
function resolveRelative(
  tree: SourceTree,
  fromFile: string,
  specifier: string,
  platform: Platform,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = NodePath.join(NodePath.dirname(fromFile), specifier);
  const resolved =
    (base.endsWith(NodePath.sep) ? null : resolveFile(tree, base, platform)) ??
    resolveDirectory(tree, base, platform);
  return resolved?.startsWith(tree.root + NodePath.sep) ? resolved : null;
}

/** metro-resolver `resolvePackageEntryPoint`: the file a folder's package.json names, else its index. */
function resolveDirectory(tree: SourceTree, dir: string, platform: Platform): string | null {
  const manifest = NodePath.join(dir, "package.json");
  if (!tree.isFile(manifest)) return resolveFile(tree, NodePath.join(dir, "index"), platform);
  const entry = NodePath.join(dir, packageMain(manifest, tree.read(manifest)));
  return (
    resolveFile(tree, NodePath.join(NodePath.dirname(entry), NodePath.basename(entry)), platform) ??
    resolveFile(tree, NodePath.join(entry, "index"), platform)
  );
}

/**
 * The entry file a package.json names. A main field that maps paths (`"browser": { ... }`) makes Metro
 * redirect imports inside the package, which this test does not model, so it fails instead.
 */
function packageMain(manifest: string, source: string): string {
  const json: Record<string, unknown> = JSON.parse(source);
  const fields = PACKAGE_MAIN_FIELDS.map((field) => json[field]);
  if (fields.some((value) => typeof value === "object" && value !== null)) {
    throw new Error(`${manifest} maps module paths, which this test does not model`);
  }
  return (
    fields.find((value): value is string => typeof value === "string" && value !== "") ?? "index"
  );
}

function resolveFile(tree: SourceTree, base: string, platform: Platform): string | null {
  if (tree.isFile(base)) return base;
  for (const ext of SOURCE_EXTENSIONS) {
    for (const candidate of [
      `${base}.${platform}.${ext}`,
      `${base}.native.${ext}`,
      `${base}.${ext}`,
    ]) {
      if (tree.isFile(candidate)) return candidate;
    }
  }
  return null;
}

interface ParsedImport {
  readonly specifier: string;
  readonly isDynamic: boolean;
}

function parseImports(source: string): ParsedImport[] {
  const parsed: ParsedImport[] = [];
  const staticRe = /(?:^|\n)\s*(?:import|export)[\s\S]*?from\s+["']([^"']+)["']/g;
  const bareRe = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(staticRe)) {
    parsed.push({ specifier: match[1]!, isDynamic: false });
  }
  for (const match of source.matchAll(bareRe)) {
    parsed.push({ specifier: match[1]!, isDynamic: false });
  }
  for (const match of source.matchAll(dynamicRe)) {
    parsed.push({ specifier: match[1]!, isDynamic: true });
  }
  return parsed;
}

type Layer = "state" | "lib" | "components" | "native" | "features" | "other";

function layerOf(relativePath: string): Layer {
  const top = relativePath.split(NodePath.sep)[0]!;
  if (top === "features") return "features";
  return top === "state" || top === "lib" || top === "components" || top === "native"
    ? (top as Layer)
    : "other";
}

interface PlatformGraph {
  readonly platform: Platform;
  readonly files: ReadonlyArray<string>;
  readonly staticEdges: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly crossLayerEdges: ReadonlySet<string>;
}

function buildPlatformGraph(platform: Platform): PlatformGraph {
  const files = collectSourceFiles(SOURCE_ROOT)
    .filter((file) => isRelevantForPlatform(file, platform))
    .sort();
  const staticEdges = new Map<string, string[]>();
  const crossLayerEdges = new Set<string>();
  for (const file of files) {
    const targets = new Set<string>();
    for (const { specifier, isDynamic } of parseImports(NodeFS.readFileSync(file, "utf8"))) {
      const resolved = resolveRelative(DISK, file, specifier, platform);
      if (resolved === null || resolved === file) {
        continue;
      }
      const from = NodePath.relative(SOURCE_ROOT, file);
      const to = NodePath.relative(SOURCE_ROOT, resolved);
      const fromLayer = layerOf(from);
      const toLayer = layerOf(to);
      const upward =
        (fromLayer === "state" ||
          fromLayer === "lib" ||
          fromLayer === "components" ||
          fromLayer === "native") &&
        (toLayer === "features" || (fromLayer === "lib" && toLayer === "state"));
      if (upward) {
        crossLayerEdges.add(`${from} -> ${to}`);
      }
      if (!isDynamic) {
        targets.add(resolved);
      }
    }
    staticEdges.set(file, [...targets]);
  }
  return { platform, files, staticEdges, crossLayerEdges };
}

function findCycles(graph: PlatformGraph): ReadonlyArray<ReadonlyArray<string>> {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  let nextIndex = 0;

  const enter = (node: string): void => {
    index.set(node, nextIndex);
    low.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);
  };

  for (const root of graph.files) {
    if (index.has(root)) continue;
    const work: Array<[string, number]> = [[root, 0]];
    enter(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const neighbors = graph.staticEdges.get(frame[0]) ?? [];
      let advanced = false;
      for (let i = frame[1]; i < neighbors.length; i += 1) {
        const child = neighbors[i]!;
        if (!graph.staticEdges.has(child)) continue;
        if (!index.has(child)) {
          work[work.length - 1] = [frame[0], i + 1];
          work.push([child, 0]);
          enter(child);
          advanced = true;
          break;
        } else if (onStack.has(child)) {
          low.set(frame[0], Math.min(low.get(frame[0])!, index.get(child)!));
        }
      }
      if (advanced) continue;
      work.pop();
      const parent = work[work.length - 1];
      if (parent) {
        low.set(parent[0], Math.min(low.get(parent[0])!, low.get(frame[0])!));
      }
      if (low.get(frame[0]) === index.get(frame[0])) {
        const component: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== frame[0]);
        if (component.length > 1) {
          cycles.push(component.sort().map((file) => NodePath.relative(SOURCE_ROOT, file)));
        }
      }
    }
  }
  return cycles;
}

/**
 * What `import * as` binds: the module's namespace object rather than one of its exports. A symbol,
 * since any string is a legal export name.
 */
const NAMESPACE = Symbol("namespace");

interface ImportedName {
  readonly specifier: string;
  readonly name: string;
}

interface ImportedBinding {
  readonly specifier: string;
  /** An export name, `default`, or {@link NAMESPACE}. */
  readonly name: string | typeof NAMESPACE;
}

interface MemberRead extends ImportedBinding {
  /** The static property names read from the binding, outermost first. */
  readonly path: ReadonlyArray<string>;
}

interface ModuleShape {
  readonly valueImports: ReadonlyArray<ImportedName>;
  /** A namespace import's members, and a named import's members in case it is a namespace passed on. */
  readonly memberReads: ReadonlyArray<MemberRead>;
  readonly ownExports: ReadonlySet<string>;
  /** Exports that pass on an imported binding, by export name. */
  readonly reexports: ReadonlyMap<string, ImportedBinding>;
  readonly starExportSpecifiers: ReadonlyArray<string>;
}

/** CommonJS, styles and assets: modules whose exports this test does not list. */
const OPAQUE_SHAPE: ModuleShape = {
  valueImports: [],
  memberReads: [],
  ownExports: new Set(),
  reexports: new Map(),
  starExportSpecifiers: [],
};

function addBoundNames(
  pattern: ESTree.BindingPattern | ESTree.ParamPattern | ESTree.BindingRestElement,
  names: Set<string>,
): void {
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name);
      return;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        addBoundNames(property.type === "RestElement" ? property.argument : property.value, names);
      }
      return;
    case "ArrayPattern":
      for (const element of pattern.elements) {
        if (element !== null) addBoundNames(element, names);
      }
      return;
    case "AssignmentPattern":
      addBoundNames(pattern.left, names);
      return;
    case "RestElement":
      addBoundNames(pattern.argument, names);
      return;
  }
}

/** The property name a key spells out, or null when only running the code would tell. */
function staticKey(key: ESTree.PropertyKey, computed: boolean): string | null {
  if (!computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal") {
    return "regex" in key && key.value === null ? null : String(key.value);
  }
  if (key.type === "UnaryExpression" && key.argument.type === "Literal") {
    const { value } = key.argument;
    if (key.operator === "-" && (typeof value === "number" || typeof value === "bigint")) {
      return String(-value);
    }
    if (key.operator === "+" && typeof value === "number") return String(value);
  }
  if (key.type === "TemplateLiteral" && key.expressions.length === 0) {
    return key.quasis[0]!.value.cooked;
  }
  return null;
}

interface Scope {
  readonly names: Set<string>;
  readonly parent: Scope | null;
  /** A function body or the module: where `var` declarations land. */
  readonly holdsVar: boolean;
}

/**
 * The identifier a member chain starts at and the static names it reads from it, up to its first
 * dynamic key. `complete` is false when a dynamic key cut the chain short.
 */
function memberChain(node: ESTree.Expression) {
  let path: string[] = [];
  let complete = true;
  let current = node;
  while (current.type === "MemberExpression") {
    const key = staticKey(current.property, current.computed);
    if (key === null) {
      path = [];
      complete = false;
    } else {
      path.unshift(key);
    }
    current = current.object;
  }
  return current.type === "Identifier" ? { root: current.name, path, complete } : null;
}

/** The members a module reads through its imported bindings, except where a nearer scope binds the name again. */
function memberReadsOf(
  program: ESTree.Program,
  bindings: ReadonlyMap<string, ImportedBinding>,
): MemberRead[] {
  if (bindings.size === 0) return [];
  let scope: Scope = { names: new Set(), parent: null, holdsVar: true };
  const reads: Array<{
    readonly scope: Scope;
    readonly binding: string;
    readonly path: ReadonlyArray<string>;
  }> = [];
  const open = (holdsVar: boolean) => {
    scope = { names: new Set(), parent: scope, holdsVar };
  };
  const close = () => {
    scope = scope.parent!;
  };
  // Parameters get a scope of their own: their defaults cannot see the body's `var`s.
  const functionBodies = new Set<object>();
  const openFunction = (node: ESTree.Function | ESTree.ArrowFunctionExpression) => {
    open(false);
    for (const param of node.params) addBoundNames(param, scope.names);
    if (node.body?.type === "BlockStatement") functionBodies.add(node.body);
  };
  // Expo's Babel removes a class field that has no initializer, computed key and all; oxc keeps it.
  // Every file in `src` is TypeScript, where that removal applies.
  const isRemovedField = (node: ESTree.PropertyDefinition) =>
    node.value === null && node.decorators.length === 0 && node.key.type !== "PrivateIdentifier";
  let removedFieldDepth = 0;
  const read = (binding: string, path: ReadonlyArray<string>) => {
    if (path.length > 0 && removedFieldDepth === 0 && bindings.has(binding)) {
      reads.push({ scope, binding, path });
    }
  };
  const readPattern = (
    binding: string,
    path: ReadonlyArray<string>,
    pattern: ESTree.BindingPattern | ESTree.AssignmentTargetMaybeDefault,
  ): void => {
    if (pattern.type === "AssignmentPattern") return readPattern(binding, path, pattern.left);
    if (pattern.type !== "ObjectPattern") return;
    for (const property of pattern.properties) {
      if (property.type !== "Property") continue;
      const key = staticKey(property.key, property.computed);
      if (key === null) continue;
      read(binding, [...path, key]);
      readPattern(binding, [...path, key], property.value);
    }
  };
  const readDestructured = (
    pattern: ESTree.BindingPattern | ESTree.AssignmentTarget,
    source: ESTree.Expression | null,
  ) => {
    const chain = source === null ? null : memberChain(source);
    if (chain?.complete) readPattern(chain.root, chain.path, pattern);
  };
  // A member chain is read once, from its outermost expression; the inner ones it covers are skipped.
  const covered = new Set<object>();
  // A switch's cases share one block, and its discriminant is read outside that block.
  const caseBlockOpened: boolean[] = [];
  new Visitor({
    FunctionDeclaration(node) {
      if (node.id) scope.names.add(node.id.name);
      openFunction(node);
    },
    "FunctionDeclaration:exit": close,
    FunctionExpression(node) {
      openFunction(node);
      if (node.id) scope.names.add(node.id.name);
    },
    "FunctionExpression:exit": close,
    ArrowFunctionExpression: openFunction,
    "ArrowFunctionExpression:exit": close,
    StaticBlock: () => open(true),
    "StaticBlock:exit": close,
    ClassDeclaration(node) {
      if (node.id) scope.names.add(node.id.name);
    },
    ClassExpression(node) {
      open(false);
      if (node.id) scope.names.add(node.id.name);
    },
    "ClassExpression:exit": close,
    PropertyDefinition(node) {
      if (isRemovedField(node)) removedFieldDepth += 1;
    },
    "PropertyDefinition:exit"(node) {
      if (isRemovedField(node)) removedFieldDepth -= 1;
    },
    BlockStatement: (node) => open(functionBodies.has(node)),
    "BlockStatement:exit": close,
    ForStatement: () => open(false),
    "ForStatement:exit": close,
    ForInStatement: () => open(false),
    "ForInStatement:exit": close,
    ForOfStatement: () => open(false),
    "ForOfStatement:exit": close,
    SwitchStatement() {
      caseBlockOpened.push(false);
    },
    SwitchCase() {
      if (caseBlockOpened.at(-1) === false) {
        caseBlockOpened[caseBlockOpened.length - 1] = true;
        open(false);
      }
    },
    "SwitchStatement:exit"() {
      if (caseBlockOpened.pop()) close();
    },
    CatchClause(node) {
      open(false);
      if (node.param !== null) addBoundNames(node.param, scope.names);
    },
    "CatchClause:exit": close,
    VariableDeclaration(node) {
      let target = scope;
      if (node.kind === "var") while (!target.holdsVar) target = target.parent!;
      for (const declarator of node.declarations) addBoundNames(declarator.id, target.names);
    },
    VariableDeclarator(node) {
      readDestructured(node.id, node.init);
    },
    AssignmentPattern(node) {
      readDestructured(node.left, node.right);
    },
    AssignmentExpression(node) {
      if (node.operator === "=") readDestructured(node.left, node.right);
    },
    MemberExpression(node) {
      if (covered.has(node)) return;
      for (let inner = node.object; inner.type === "MemberExpression"; inner = inner.object) {
        covered.add(inner);
      }
      const chain = memberChain(node);
      if (chain !== null) read(chain.root, chain.path);
    },
    JSXMemberExpression(node) {
      if (covered.has(node)) return;
      const path = [node.property.name];
      let current = node.object;
      while (current.type === "JSXMemberExpression") {
        covered.add(current);
        path.unshift(current.property.name);
        current = current.object;
      }
      read(current.name, path);
    },
  }).visit(program);
  const isShadowed = (from: Scope, name: string) => {
    for (let current: Scope | null = from; current !== null; current = current.parent) {
      if (current.names.has(name)) return true;
    }
    return false;
  };
  return reads
    .filter((entry) => !isShadowed(entry.scope, entry.binding))
    .map(({ binding, path }) => ({ ...bindings.get(binding)!, path }));
}

/**
 * Expo's Babel preset strips types with `@babel/plugin-transform-typescript` defaults and no tsconfig,
 * which also drops imports read only in type positions. oxc's defaults strip the same imports.
 */
const STRIP_TYPES = { jsx: "preserve", sourcemap: false, tsconfig: false } as const;

/** Reads a module as Metro runs it: after its types are stripped. */
async function moduleShapeOf(file: string, source: string): Promise<ModuleShape> {
  const isJavaScript = /\.[cm]?jsx?$/.test(file);
  // Metro's Babel reads JSX in JavaScript files too.
  const lang = isJavaScript ? ({ lang: "jsx" } as const) : {};
  const { code } = await transformWithOxc(source, file, { ...STRIP_TYPES, ...lang });
  const parsed = parseSync(file, code, { preserveParens: false, ...lang });
  if (parsed.errors.length > 0) {
    throw new Error(`${file} does not parse: ${parsed.errors[0]!.message}`);
  }
  // A TypeScript file is always a module, so an empty platform stub still exports nothing.
  if (isJavaScript && !file.endsWith(".mjs") && !parsed.module.hasModuleSyntax) {
    return OPAQUE_SHAPE;
  }
  const valueImports: ImportedName[] = [];
  const ownExports = new Set<string>();
  const reexports = new Map<string, ImportedBinding>();
  const starExportSpecifiers: string[] = [];
  const bindings = new Map<string, ImportedBinding>();
  const bindingsByNameStart = new Map<number, ImportedBinding>();
  for (const { moduleRequest, entries } of parsed.module.staticImports) {
    for (const { importName, localName } of entries) {
      const specifier = moduleRequest.value;
      const name =
        importName.kind === "NamespaceObject"
          ? NAMESPACE
          : importName.kind === "Default"
            ? "default"
            : importName.name!;
      const binding: ImportedBinding = { specifier, name };
      bindings.set(localName.value, binding);
      if (importName.start !== null) bindingsByNameStart.set(importName.start, binding);
      if (name !== NAMESPACE) valueImports.push({ specifier, name });
    }
  }
  for (const { entries } of parsed.module.staticExports) {
    for (const { moduleRequest, importName, exportName, localName } of entries) {
      const exported = exportName.kind === "Default" ? "default" : exportName.name;
      if (exported !== null) ownExports.add(exported);
      // oxc gives `export { local }` of a named or default import that import's request and name span,
      // and gives a namespace import exported by name as a local export.
      const passedOn =
        moduleRequest === null
          ? localName.name === null
            ? undefined
            : bindings.get(localName.name)
          : importName.start === null
            ? undefined
            : bindingsByNameStart.get(importName.start);
      if (passedOn !== undefined) {
        if (exported !== null) reexports.set(exported, passedOn);
        continue;
      }
      if (moduleRequest === null) continue;
      const specifier = moduleRequest.value;
      if (importName.kind === "AllButDefault") {
        starExportSpecifiers.push(specifier);
      } else if (importName.kind === "All" && exported !== null) {
        reexports.set(exported, { specifier, name: NAMESPACE });
      } else if (importName.kind === "Name") {
        const taken = { specifier, name: importName.name! };
        valueImports.push(taken);
        if (exported !== null) reexports.set(exported, taken);
      }
    }
  }
  const memberReads = memberReadsOf(parsed.program, bindings);
  return { valueImports, memberReads, ownExports, reexports, starExportSpecifiers };
}

const moduleShapes = new WeakMap<SourceTree, Map<string, Promise<ModuleShape>>>();

function readModuleShape(tree: SourceTree, file: string): Promise<ModuleShape> {
  let shapes = moduleShapes.get(tree);
  if (shapes === undefined) {
    shapes = new Map();
    moduleShapes.set(tree, shapes);
  }
  let shape = shapes.get(file);
  if (shape === undefined) {
    shape = shapeOfFile(tree, file);
    shapes.set(file, shape);
  }
  return shape;
}

/** Metro resolves styles and assets too; JSON exports its data as the default and its keys by name. */
async function shapeOfFile(tree: SourceTree, file: string): Promise<ModuleShape> {
  if (/\.([cm]?jsx?|tsx?)$/.test(file)) return moduleShapeOf(file, tree.read(file));
  if (!file.endsWith(".json")) return OPAQUE_SHAPE;
  const data: unknown = JSON.parse(tree.read(file));
  const keys = typeof data === "object" && data !== null ? Object.keys(data) : [];
  return { ...OPAQUE_SHAPE, ownExports: new Set(["default", ...keys]) };
}

interface ExportedNames {
  readonly names: ReadonlySet<string>;
  /** Passes on names this test does not list: from a package, a file outside the tree, or {@link OPAQUE_SHAPE}. */
  readonly open: boolean;
  readonly files: ReadonlySet<string>;
}

async function exportedNames(
  tree: SourceTree,
  file: string,
  platform: Platform,
  files: Set<string> = new Set(),
): Promise<ExportedNames> {
  const shape = await readModuleShape(tree, file);
  files.add(file);
  if (shape === OPAQUE_SHAPE) return { names: new Set(["default"]), open: true, files };
  const names = new Set(shape.ownExports);
  let open = false;
  for (const specifier of shape.starExportSpecifiers) {
    const target = resolveRelative(tree, file, specifier, platform);
    if (target === null) {
      open = true;
      continue;
    }
    if (files.has(target)) continue;
    const reexported = await exportedNames(tree, target, platform, files);
    open ||= reexported.open;
    for (const name of reexported.names) {
      if (name !== "default") names.add(name);
    }
  }
  return { names, open, files };
}

/** `export *` passes on every name except `default`, from a package too. */
const provides = (exported: ExportedNames, name: string) =>
  exported.names.has(name) || (exported.open && name !== "default");

/** The module whose namespace object `file` exports as `name`, or null when that export is another value. */
async function namespaceBehind(
  tree: SourceTree,
  file: string,
  name: string,
  platform: Platform,
  seen: Set<string> = new Set(),
): Promise<string | null> {
  const key = `${file}\0${name}`;
  if (seen.has(key)) return null;
  seen.add(key);
  const shape = await readModuleShape(tree, file);
  const passedOn = shape.reexports.get(name);
  if (passedOn !== undefined) {
    const target = resolveRelative(tree, file, passedOn.specifier, platform);
    if (target === null || passedOn.name === NAMESPACE) return target;
    return namespaceBehind(tree, target, passedOn.name, platform, seen);
  }
  if (shape.ownExports.has(name) || name === "default") return null;
  for (const specifier of shape.starExportSpecifiers) {
    const target = resolveRelative(tree, file, specifier, platform);
    const found =
      target === null ? null : await namespaceBehind(tree, target, name, platform, seen);
    if (found !== null) return found;
  }
  return null;
}

/** Metro picks a platform file per import, so a name only the base file exports is `undefined` on that platform. */
async function findImportsMissingFromResolvedModule(
  tree: SourceTree,
  platform: Platform,
  files: ReadonlyArray<string>,
) {
  const shapes = await Promise.all(files.map((file) => readModuleShape(tree, file)));
  const missing: string[] = [];
  let platformFileImports = 0;
  const relative = (file: string) => NodePath.relative(tree.root, file);
  const check = async (file: string, verb: string, name: string, module: string) => {
    if (/\.(android|ios|native)\.\w+$/.test(module)) platformFileImports += 1;
    const exported = await exportedNames(tree, module, platform);
    if (provides(exported, name)) return;
    const [, ...reexported] = [...exported.files].map(relative);
    missing.push(
      `${relative(file)} ${verb} ${name} from ${relative(module)}` +
        (reexported.length > 0 ? `, which re-exports ${reexported.join(", ")}` : ""),
    );
  };
  for (const [index, file] of files.entries()) {
    const { valueImports, memberReads } = shapes[index]!;
    for (const { specifier, name } of valueImports) {
      const target = resolveRelative(tree, file, specifier, platform);
      if (target !== null) await check(file, "imports", name, target);
    }
    for (const { specifier, name, path } of memberReads) {
      const target = resolveRelative(tree, file, specifier, platform);
      let namespace =
        target === null || name === NAMESPACE
          ? target
          : await namespaceBehind(tree, target, name, platform);
      for (const member of path) {
        if (namespace === null) break;
        await check(file, "reads", member, namespace);
        namespace = await namespaceBehind(tree, namespace, member, platform);
      }
    }
  }
  return { missing: [...new Set(missing)].sort(), platformFileImports };
}

const FIXTURE_ROOT = NodePath.resolve("/fixture");

/** Runs the check on files that exist only in memory, named relative to one folder. */
async function missingInFixture(sources: Record<string, string>, platform: Platform = "android") {
  const byPath = new Map(
    Object.entries(sources).map(([name, source]) => [NodePath.join(FIXTURE_ROOT, name), source]),
  );
  const tree: SourceTree = {
    root: FIXTURE_ROOT,
    isFile: (path) => byPath.has(path),
    read: (path) => byPath.get(path)!,
  };
  const files = [...byPath.keys()].filter(
    (file) => isGraphFile(file) && isRelevantForPlatform(file, platform),
  );
  return (await findImportsMissingFromResolvedModule(tree, platform, files)).missing;
}

const graphs = PLATFORMS.map(buildPlatformGraph);

describe("mobile dependency graph", () => {
  it.each(PLATFORMS)("has no circular imports under %s resolution", (platform) => {
    const graph = graphs.find((candidate) => candidate.platform === platform)!;
    expect(graph.files.length).toBeGreaterThan(500);
    expect(findCycles(graph)).toEqual([]);
  });

  it.each(PLATFORMS)("has no value imports missing under %s resolution", async (platform) => {
    const graph = graphs.find((candidate) => candidate.platform === platform)!;
    const { missing, platformFileImports } = await findImportsMissingFromResolvedModule(
      DISK,
      platform,
      graph.files,
    );
    expect(platformFileImports).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });
});

describe("platform resolution", () => {
  it("checks an import against the .native.ts file Metro picks before a .android.tsx one", async () => {
    const missing = await missingInFixture({
      "Dialog.tsx": "export const alert = () => {};",
      "Dialog.android.tsx": "export const alert = () => {};",
      "Dialog.native.ts": "export const confirm = () => {};",
      "Screen.tsx": 'import { alert } from "./Dialog";\nexport const S = alert;',
    });

    expect(missing).toEqual(["Screen.tsx imports alert from Dialog.native.ts"]);
  });

  it("checks an import against the file Metro picks before a directory index", async () => {
    const missing = await missingInFixture({
      "Dialog.ts": "export const confirm = 1;",
      "Dialog/index.android.ts": "export const alert = 1;",
      "Screen.ts": 'import { alert } from "./Dialog";\nexport const S = alert;',
    });

    expect(missing).toEqual(["Screen.ts imports alert from Dialog.ts"]);
  });

  it("checks an import that names its file's extension", async () => {
    const missing = await missingInFixture({
      "barrel.ts": "export const confirm = 1;",
      "Screen.ts": 'import { alert } from "./barrel.ts";\nexport const S = alert;',
    });

    expect(missing).toEqual(["Screen.ts imports alert from barrel.ts"]);
  });

  it("finds no default export behind export *, even one that re-exports a package", async () => {
    const missing = await missingInFixture({
      "inner.ts": "export default 1;\nexport const x = 1;",
      "barrel.ts": 'export * from "react-native";\nexport * from "./inner";',
      "mid.ts": 'export * from "react-native";',
      "outer.ts": 'export * from "./mid";',
      "Screen.ts":
        'import Barrel from "./barrel";\nimport Outer from "./outer";\nexport const S = [Barrel, Outer];',
    });

    expect(missing).toEqual([
      "Screen.ts imports default from barrel.ts, which re-exports inner.ts",
      "Screen.ts imports default from outer.ts, which re-exports mid.ts",
    ]);
  });

  it("checks an import of a folder against the entry file its package.json names first", async () => {
    const missing = await missingInFixture({
      "dialog/package.json": '{ "main": "entry", "react-native": "native-entry" }',
      "dialog/index.ts": "export const alert = 1;",
      "dialog/entry.ts": "export const alert = 1;",
      "dialog/native-entry.ts": "export const alert = 1;",
      "dialog/native-entry.android.ts": "export const confirm = 1;",
      "Screen.ts": 'import { alert } from "./dialog";\nexport const S = alert;',
    });

    expect(missing).toEqual(["Screen.ts imports alert from dialog/native-entry.android.ts"]);
  });

  it("checks an import of a folder whose package.json names a folder against its index", async () => {
    const missing = await missingInFixture({
      "dialog/package.json": '{ "main": "./lib", "browser": "" }',
      "dialog/lib/index.ts": "export const alert = 1;",
      "dialog/lib/index.android.ts": "export const confirm = 1;",
      "Screen.ts": 'import { alert } from "./dialog/";\nexport const S = alert;',
    });

    expect(missing).toEqual(["Screen.ts imports alert from dialog/lib/index.android.ts"]);
  });

  it("refuses a package.json that remaps module paths, which it does not model", async () => {
    const checking = missingInFixture({
      "dialog/package.json": '{ "main": "entry", "browser": { "./entry": "./web" } }',
      "dialog/entry.ts": "export const alert = 1;",
      "Screen.ts": 'import { alert } from "./dialog";\nexport const S = alert;',
    });

    await expect(checking).rejects.toThrow("maps module paths, which this test does not model");
  });

  it("checks named imports from JSON against the data file Metro picks", async () => {
    const missing = await missingInFixture({
      "config.json": '{ "value": 1, "other": 2 }',
      "config.android.json": '{ "other": 2 }',
      "Screen.ts": [
        'import config from "./config";',
        'import { value, other } from "./config";',
        "export const S = [config, value, other];",
      ].join("\n"),
    });

    expect(missing).toEqual(["Screen.ts imports value from config.android.json"]);
  });

  it("checks imports from JavaScript modules, JSX included", async () => {
    const missing = await missingInFixture({
      "Row.js": "export const Row = () => <View />;",
      "Row.android.js": "export const Cell = () => <View />;",
      "Screen.ts": 'import { Row } from "./Row";\nexport const S = Row;',
    });

    expect(missing).toEqual(["Screen.ts imports Row from Row.android.js"]);
  });

  it("accepts any import from CommonJS, styles and assets, whose exports it does not list", async () => {
    const missing = await missingInFixture({
      "legacy.js": "module.exports = { run() {} };",
      "legacy.cjs": "exports.run = () => {};",
      "theme.css": ".row { color: red; }",
      "logo.png": "",
      "barrel.ts": 'export * from "./legacy";',
      "Screen.ts": [
        'import legacy, { run } from "./legacy";',
        'import * as Old from "./legacy.cjs";',
        'import styles from "./theme.css";',
        'import logo from "./logo.png";',
        'import { run as again } from "./barrel";',
        "export const S = [legacy, run, Old.run, styles, logo, again];",
      ].join("\n"),
    });

    expect(missing).toEqual([]);
  });

  it("follows a namespace read through another namespace to the module it names", async () => {
    const missing = await missingInFixture({
      "dialog.ts": "export const alert = () => {};\nexport const close = () => {};",
      "dialog.android.ts": "export const close = () => {};",
      "ui.ts": 'export * as Dialog from "./dialog";',
      "Screen.tsx": [
        'import * as UI from "./ui";',
        "UI.Dialog.alert();",
        'UI["Dialog"]["confirm"]();',
        "UI.Modal.open();",
        "const { Dialog: { prompt } } = UI;",
        "const { show } = UI.Dialog;",
        "export const S = () => <UI.Dialog.Sheet />;",
        "export const bound = UI.Dialog.close.bind(null);",
        "export const late = UI.Dialog[prompt].dismiss;",
      ].join("\n"),
    });

    expect(missing).toEqual([
      "Screen.tsx reads Modal from ui.ts",
      "Screen.tsx reads Sheet from dialog.android.ts",
      "Screen.tsx reads alert from dialog.android.ts",
      "Screen.tsx reads confirm from dialog.android.ts",
      "Screen.tsx reads prompt from dialog.android.ts",
      "Screen.tsx reads show from dialog.android.ts",
    ]);
  });

  it("tells a namespace from an export named *", async () => {
    const missing = await missingInFixture({
      "dialog.ts": 'const star = { open() {} };\nexport { star as "*" };',
      "dialog.android.ts": "export const alert = () => {};",
      "barrel.ts": 'export { "*" as Star } from "./dialog";',
      "Screen.ts": [
        'import { "*" as D } from "./dialog";',
        'import { Star } from "./barrel";',
        "export const S = [D, Star.open];",
      ].join("\n"),
    });

    expect(missing).toEqual([
      "Screen.ts imports * from dialog.android.ts",
      "barrel.ts imports * from dialog.android.ts",
    ]);
  });

  it("checks members read through a namespace that another module passes on", async () => {
    const missing = await missingInFixture({
      "dialog.ts": "export const alert = () => {};",
      "spread.ts": 'export * as Dialog from "./dialog";',
      "named.ts": 'import * as Dialog from "./dialog";\nexport { Dialog };',
      "fallback.ts": 'import * as Dialog from "./dialog";\nexport default Dialog;',
      "renamed.ts": 'export { Dialog as Modal } from "./named";',
      "all.ts": 'export * from "./named";',
      "Screen.ts": [
        'import { Dialog as A } from "./spread";',
        'import { Dialog as B } from "./named";',
        'import D from "./fallback";',
        'import { Modal } from "./renamed";',
        'import { Dialog as C } from "./all";',
        "A.alert(); A.confirm(); B.prompt(); D.close(); Modal.show();",
        "export const { dismiss } = C;",
      ].join("\n"),
    });

    expect(missing).toEqual([
      "Screen.ts reads close from dialog.ts",
      "Screen.ts reads confirm from dialog.ts",
      "Screen.ts reads dismiss from dialog.ts",
      "Screen.ts reads prompt from dialog.ts",
      "Screen.ts reads show from dialog.ts",
    ]);
  });
});

describe("module shape", () => {
  it("reads a re-exported imported binding by the name it was imported under", async () => {
    const shape = await moduleShapeOf(
      "barrel.ts",
      'export { Icon, c };\nimport Icon from "./icon";\nimport { b as c } from "./m";',
    );

    expect(shape).toEqual({
      valueImports: [
        { specifier: "./icon", name: "default" },
        { specifier: "./m", name: "b" },
      ],
      memberReads: [],
      ownExports: new Set(["Icon", "c"]),
      reexports: new Map([
        ["Icon", { specifier: "./icon", name: "default" }],
        ["c", { specifier: "./m", name: "b" }],
      ]),
      starExportSpecifiers: [],
    });
  });

  it("reads names an export statement takes from another module", async () => {
    const shape = await moduleShapeOf(
      "barrel.ts",
      'export { x, default as y, type T } from "./r";\nexport * from "./s";\nexport * as ns from "./t";',
    );

    expect(shape).toEqual({
      valueImports: [
        { specifier: "./r", name: "x" },
        { specifier: "./r", name: "default" },
      ],
      memberReads: [],
      ownExports: new Set(["x", "y", "ns"]),
      reexports: new Map([
        ["x", { specifier: "./r", name: "x" }],
        ["y", { specifier: "./r", name: "default" }],
        ["ns", { specifier: "./t", name: NAMESPACE }],
      ]),
      starExportSpecifiers: ["./s"],
    });
  });

  it("leaves type-only exports out of the names a module exports at runtime", async () => {
    const shape = await moduleShapeOf(
      "types.ts",
      'export type T = number;\nexport interface I {}\nexport type * from "./u";\nexport const k = 1;',
    );

    expect(shape).toEqual({
      valueImports: [],
      memberReads: [],
      ownExports: new Set(["k"]),
      reexports: new Map(),
      starExportSpecifiers: [],
    });
  });

  it("leaves type-only local re-exports of value imports out of the runtime exports", async () => {
    const shape = await moduleShapeOf(
      "host.ts",
      'import { NativeThemeHost } from "./x";\nimport { y, z } from "./y";\nexport type { NativeThemeHost as Host };\nexport { type y, z };',
    );

    expect(shape).toEqual({
      valueImports: [{ specifier: "./y", name: "z" }],
      memberReads: [],
      ownExports: new Set(["z"]),
      reexports: new Map([["z", { specifier: "./y", name: "z" }]]),
      starExportSpecifiers: [],
    });
  });

  it("passes on a namespace import exported by name or as the default", async () => {
    const shape = await moduleShapeOf(
      "barrel.ts",
      'import * as Dialog from "./Dialog";\nexport { Dialog as Modal };\nexport default Dialog;',
    );

    expect(shape.reexports).toEqual(
      new Map([
        ["Modal", { specifier: "./Dialog", name: NAMESPACE }],
        ["default", { specifier: "./Dialog", name: NAMESPACE }],
      ]),
    );
  });

  it("leaves exports inside an ambient namespace out of the module's exports", async () => {
    const shape = await moduleShapeOf(
      "ambient.ts",
      "export const Shown = 1;\ndeclare namespace N {\n  type T = string;\n  export type { T as Shown };\n}",
    );

    expect(shape).toEqual({
      valueImports: [],
      memberReads: [],
      ownExports: new Set(["Shown"]),
      reexports: new Map(),
      starExportSpecifiers: [],
    });
  });

  it("drops imports a module reads only in type positions, as Metro's Babel does", async () => {
    const shape = await moduleShapeOf(
      "row.tsx",
      'import { Row } from "./row";\nimport { Cls } from "./cls";\nimport * as Types from "./types";\ntype P = typeof Cls;\nlet t: Types.T;\nexport const S = () => <Row />;',
    );

    expect(shape.valueImports).toEqual([{ specifier: "./row", name: "Row" }]);
  });

  it("reads the members a module uses through its imported bindings", async () => {
    const shape = await moduleShapeOf(
      "screen.tsx",
      'import * as Dialog from "./Dialog";\nimport { Sheet } from "./ui";\nconst { alert, confirm: ask } = Dialog;\nexport const S = () => <Dialog.Root title={Sheet.title}><Dialog.Content.Inner /></Dialog.Root>;',
    );

    expect(shape.memberReads).toEqual([
      { specifier: "./Dialog", name: NAMESPACE, path: ["alert"] },
      { specifier: "./Dialog", name: NAMESPACE, path: ["confirm"] },
      { specifier: "./Dialog", name: NAMESPACE, path: ["Root"] },
      { specifier: "./ui", name: "Sheet", path: ["title"] },
      { specifier: "./Dialog", name: NAMESPACE, path: ["Content", "Inner"] },
      { specifier: "./Dialog", name: NAMESPACE, path: ["Root"] },
    ]);
  });

  it("reads members named by quoted, numeric, signed and template keys", async () => {
    const shape = await moduleShapeOf(
      "keys.ts",
      [
        'import * as Dialog from "./Dialog";',
        'const { "alert": ask, ["confirm"]: c, 0: zero } = Dialog;',
        "Dialog['prompt'](); Dialog[`show`](); Dialog[ask]();",
        "export function pick({ dismiss } = Dialog) { return dismiss; }",
        "let open; ({ open } = Dialog);",
        "Dialog[-1](); Dialog[+2](); Dialog[-0]; Dialog[1n]; Dialog[null]; Dialog[-x];",
      ].join("\n"),
    );

    expect(shape.memberReads.map(({ path }) => path.join("."))).toEqual([
      "alert",
      "confirm",
      "0",
      "prompt",
      "show",
      "dismiss",
      "open",
      "-1",
      "2",
      "0",
      "1",
      "null",
    ]);
  });

  it("reads the whole static path of a member chain or nested destructuring", async () => {
    const shape = await moduleShapeOf(
      "paths.tsx",
      [
        'import * as UI from "./ui";',
        "UI.Dialog.alert();",
        'UI["Dialog"][`confirm`].bind(null);',
        "UI.Dialog[key].dismiss;",
        "const { Dialog: { prompt, Sheet: { show } = {} } } = UI;",
        "const { open } = UI.Dialog;",
        "const { skipped } = UI.Dialog[key];",
        "export const S = () => <UI.Dialog.Root />;",
      ].join("\n"),
    );

    expect(shape.memberReads.map(({ path }) => path.join("."))).toEqual([
      "Dialog.alert",
      "Dialog.confirm.bind",
      "Dialog",
      "Dialog",
      "Dialog.prompt",
      "Dialog.Sheet",
      "Dialog.Sheet.show",
      "Dialog.open",
      "Dialog",
      "Dialog",
      "Dialog.Root",
    ]);
  });

  it("resolves each namespace reference in the scope that reads it", async () => {
    const shape = await moduleShapeOf(
      "scopes.tsx",
      [
        'import * as Dialog from "./Dialog";',
        "export function label(Dialog: { title: string }) { return Dialog.title; }",
        "export const Row = ({ Dialog }: { Dialog: any }) => <Dialog.Item />;",
        "export function local() { enum Dialog { Confirm } return Dialog.Confirm; }",
        "export function block() { { let Dialog = { open() {} }; const { open } = Dialog; Dialog.open(); } return Dialog.alert(); }",
        "export function hoisted() { Dialog.close(); if (Math.random()) { var Dialog = { close() {} }; } }",
        "export function loop(list: any[]) { for (const Dialog of list) Dialog.run(); }",
        "export function chosen(k: number) { switch (Dialog.pick(k)) { case 0: const Dialog = { y: 1 }; return Dialog.y; } }",
        "export function caught() { try { return 1; } catch (Dialog) { return Dialog.message; } }",
        "export class Host { constructor(private Dialog: { hide(): void }) { Dialog.hide(); } show() { return Dialog.prompt(); } }",
        "export const Named = class Dialog { static make() { return Dialog.name; } };",
        "declare namespace Ambient { class Dialog {} }",
        "export function early(x = Dialog.confirm()) { var Dialog = { x }; return Dialog.x; }",
        "export const later = (y = Dialog.dismiss()) => { var Dialog = y; return Dialog.z; };",
        "export const shown = Dialog.show;",
      ].join("\n"),
    );

    expect(shape.memberReads.map(({ path }) => path.join("."))).toEqual([
      "alert",
      "pick",
      "prompt",
      "confirm",
      "dismiss",
      "show",
    ]);
  });

  it("reads namespace members through type wrappers and skips type positions", async () => {
    const shape = await moduleShapeOf(
      "classes.ts",
      [
        'import * as Dialog from "./Dialog";',
        "export interface R extends Dialog.Req {}",
        "export class C extends Dialog.Base implements Dialog.Impl { k?: typeof Dialog.Key; }",
        "export abstract class A { abstract m: typeof Dialog.Abstract; }",
        "declare class D extends Dialog.Decl {}",
        "declare namespace N { const v: typeof Dialog.Ambient; }",
        "export type K = { [Dialog.key]: string };",
        "export const runtime = { [Dialog.runtimeKey]: 1 };",
        "(Dialog).alert();",
        "Dialog!.confirm();",
        "(Dialog as typeof Dialog).prompt();",
        "(<typeof Dialog>Dialog).dismiss();",
        "(Dialog satisfies typeof Dialog).show();",
        "((Dialog as typeof Dialog & (<T>() => T))<string>).open();",
      ].join("\n"),
    );

    expect(shape.memberReads.map(({ path }) => path.join("."))).toEqual([
      "Base",
      "runtimeKey",
      "alert",
      "confirm",
      "prompt",
      "dismiss",
      "show",
      "open",
    ]);
  });

  it("skips class fields that Expo's Babel removes for having no initializer", async () => {
    const shape = await moduleShapeOf(
      "fields.ts",
      [
        'import * as Dialog from "./Dialog";',
        "export class Host {",
        "  [Dialog.optional]?: string;",
        "  [Dialog.definite]!: number;",
        "  static [Dialog.typed]: number;",
        "  [Dialog.initialized] = 1;",
        "  #held = Dialog.held;",
        "  [Dialog.method]() {}",
        "}",
      ].join("\n"),
    );

    expect(shape.memberReads.map(({ path }) => path.join("."))).toEqual([
      "initialized",
      "held",
      "method",
    ]);
  });
});
