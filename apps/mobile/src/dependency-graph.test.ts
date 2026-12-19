import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { type ESTree, parseSync, transformWithOxc, Visitor } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

/** Dynamic imports cannot create Metro initialization cycles: they resolve after both modules initialize. */

const SOURCE_ROOT = __dirname;

const PLATFORM_EXTENSION_ORDER = {
  android: [".android.ts", ".android.tsx", ".native.ts", ".native.tsx", ".ts", ".tsx"],
  ios: [".ios.ts", ".ios.tsx", ".native.ts", ".native.tsx", ".ts", ".tsx"],
} as const;

type Platform = keyof typeof PLATFORM_EXTENSION_ORDER;

const PLATFORMS = Object.keys(PLATFORM_EXTENSION_ORDER) as ReadonlyArray<Platform>;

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
    } else if (isGraphFile(filePath)) {
      out.push(filePath);
    }
  }
  return out;
}

function resolveRelative(
  fromFile: string,
  specifier: string,
  extensionOrder: ReadonlyArray<string>,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = NodePath.resolve(NodePath.dirname(fromFile), specifier);
  for (const ext of extensionOrder) {
    for (const candidate of [base + ext, NodePath.join(base, `index${ext}`)]) {
      try {
        if (NodeFS.statSync(candidate).isFile()) {
          const resolved = NodePath.resolve(candidate);
          return resolved.startsWith(SOURCE_ROOT + NodePath.sep) ? resolved : null;
        }
      } catch {}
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
  const extensionOrder = PLATFORM_EXTENSION_ORDER[platform];
  const files = collectSourceFiles(SOURCE_ROOT)
    .filter((file) => isRelevantForPlatform(file, platform))
    .sort();
  const staticEdges = new Map<string, string[]>();
  const crossLayerEdges = new Set<string>();
  for (const file of files) {
    const targets = new Set<string>();
    for (const { specifier, isDynamic } of parseImports(NodeFS.readFileSync(file, "utf8"))) {
      const resolved = resolveRelative(file, specifier, extensionOrder);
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

interface ValueImport {
  readonly specifier: string;
  readonly name: string;
}

interface ModuleShape {
  readonly valueImports: ReadonlyArray<ValueImport>;
  readonly ownExports: ReadonlySet<string>;
  readonly starExportSpecifiers: ReadonlyArray<string>;
}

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

interface Scope {
  readonly names: Set<string>;
  readonly parent: Scope | null;
  /** A function or the module: where `var` declarations land. */
  readonly holdsVar: boolean;
}

/** The members a module reads through its namespace imports, except where a nearer scope binds the name again. */
function namespaceMemberUses(
  program: ESTree.Program,
  namespaces: ReadonlyMap<string, string>,
): ValueImport[] {
  if (namespaces.size === 0) return [];
  let scope: Scope = { names: new Set(), parent: null, holdsVar: true };
  const uses: Array<{ readonly scope: Scope; readonly namespace: string; readonly name: string }> =
    [];
  const open = (holdsVar: boolean) => {
    scope = { names: new Set(), parent: scope, holdsVar };
  };
  const close = () => {
    scope = scope.parent!;
  };
  const openFunction = (node: ESTree.Function | ESTree.ArrowFunctionExpression) => {
    open(true);
    for (const param of node.params) addBoundNames(param, scope.names);
  };
  const use = (namespace: string, name: string) => {
    if (namespaces.has(namespace)) uses.push({ scope, namespace, name });
  };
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
    BlockStatement: () => open(false),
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
      if (node.init?.type !== "Identifier" || node.id.type !== "ObjectPattern") return;
      for (const property of node.id.properties) {
        if (
          property.type === "Property" &&
          !property.computed &&
          property.key.type === "Identifier"
        ) {
          use(node.init.name, property.key.name);
        }
      }
    },
    MemberExpression(node) {
      if (!node.computed && node.object.type === "Identifier") {
        use(node.object.name, node.property.name);
      }
    },
    JSXMemberExpression(node) {
      if (node.object.type === "JSXIdentifier") use(node.object.name, node.property.name);
    },
  }).visit(program);
  const isShadowed = (from: Scope, name: string) => {
    for (let current: Scope | null = from; current !== null; current = current.parent) {
      if (current.names.has(name)) return true;
    }
    return false;
  };
  return uses
    .filter((entry) => !isShadowed(entry.scope, entry.namespace))
    .map(({ namespace, name }) => ({ specifier: namespaces.get(namespace)!, name }));
}

/**
 * Expo's Babel preset strips types with `@babel/plugin-transform-typescript` defaults and no tsconfig,
 * which also drops imports read only in type positions. oxc's defaults strip the same imports.
 */
const STRIP_TYPES = { jsx: "preserve", sourcemap: false, tsconfig: false } as const;

/** Reads a module as Metro runs it: after its types are stripped. */
async function moduleShapeOf(file: string, source: string): Promise<ModuleShape> {
  const { code } = await transformWithOxc(source, file, STRIP_TYPES);
  const parsed = parseSync(file, code, { preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`${file} does not parse: ${parsed.errors[0]!.message}`);
  }
  const valueImports: ValueImport[] = [];
  const ownExports = new Set<string>();
  const starExportSpecifiers: string[] = [];
  const namespaces = new Map<string, string>();
  const importNameStarts = new Set<number>();
  for (const { moduleRequest, entries } of parsed.module.staticImports) {
    for (const { importName, localName } of entries) {
      if (importName.start !== null) importNameStarts.add(importName.start);
      if (importName.kind === "NamespaceObject") {
        namespaces.set(localName.value, moduleRequest.value);
        continue;
      }
      valueImports.push({
        specifier: moduleRequest.value,
        name: importName.kind === "Default" ? "default" : importName.name!,
      });
    }
  }
  valueImports.push(...namespaceMemberUses(parsed.program, namespaces));
  for (const { entries } of parsed.module.staticExports) {
    for (const { moduleRequest, importName, exportName } of entries) {
      if (exportName.kind === "Default") ownExports.add("default");
      if (exportName.kind === "Name") ownExports.add(exportName.name!);
      if (moduleRequest === null) continue;
      // oxc gives `export { local }` of an imported binding that import's request and name span,
      // and the import loop above has already read it.
      if (importName.start !== null && importNameStarts.has(importName.start)) continue;
      if (importName.kind === "AllButDefault") {
        starExportSpecifiers.push(moduleRequest.value);
      } else if (importName.kind === "Name") {
        valueImports.push({ specifier: moduleRequest.value, name: importName.name! });
      }
    }
  }
  return { valueImports, ownExports, starExportSpecifiers };
}

const moduleShapes = new Map<string, Promise<ModuleShape>>();

function readModuleShape(file: string): Promise<ModuleShape> {
  let shape = moduleShapes.get(file);
  if (shape === undefined) {
    shape = moduleShapeOf(file, NodeFS.readFileSync(file, "utf8"));
    moduleShapes.set(file, shape);
  }
  return shape;
}

interface ExportedNames {
  readonly names: ReadonlySet<string>;
  /** Re-exports a package or a file outside `src`, whose names this test does not list. */
  readonly open: boolean;
  readonly files: ReadonlySet<string>;
}

async function exportedNames(
  file: string,
  platform: Platform,
  files: Set<string> = new Set(),
): Promise<ExportedNames> {
  const shape = await readModuleShape(file);
  const names = new Set(shape.ownExports);
  let open = false;
  files.add(file);
  for (const specifier of shape.starExportSpecifiers) {
    const target = resolveRelative(file, specifier, PLATFORM_EXTENSION_ORDER[platform]);
    if (target === null) {
      open = true;
      continue;
    }
    if (files.has(target)) continue;
    const reexported = await exportedNames(target, platform, files);
    open ||= reexported.open;
    for (const name of reexported.names) {
      if (name !== "default") names.add(name);
    }
  }
  return { names, open, files };
}

/** Metro picks a platform file per import, so a name only the base file exports is `undefined` on that platform. */
async function findImportsMissingFromResolvedModule(graph: PlatformGraph) {
  const shapes = await Promise.all(graph.files.map(readModuleShape));
  const missing: string[] = [];
  let platformFileImports = 0;
  for (const [index, file] of graph.files.entries()) {
    for (const { specifier, name } of shapes[index]!.valueImports) {
      const target = resolveRelative(file, specifier, PLATFORM_EXTENSION_ORDER[graph.platform]);
      if (target === null) continue;
      if (/\.(android|ios|native)\.tsx?$/.test(target)) platformFileImports += 1;
      const exported = await exportedNames(target, graph.platform);
      if (!exported.open && !exported.names.has(name)) {
        const [, ...reexported] = [...exported.files].map((f) => NodePath.relative(SOURCE_ROOT, f));
        missing.push(
          `${NodePath.relative(SOURCE_ROOT, file)} imports ${name} from ${NodePath.relative(SOURCE_ROOT, target)}` +
            (reexported.length > 0 ? `, which re-exports ${reexported.join(", ")}` : ""),
        );
      }
    }
  }
  return { missing: [...new Set(missing)].sort(), platformFileImports };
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
    const { missing, platformFileImports } = await findImportsMissingFromResolvedModule(graph);
    expect(platformFileImports).toBeGreaterThan(20);
    expect(missing).toEqual([]);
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
      ownExports: new Set(["Icon", "c"]),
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
      ownExports: new Set(["x", "y", "ns"]),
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
      ownExports: new Set(["k"]),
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
      ownExports: new Set(["z"]),
      starExportSpecifiers: [],
    });
  });

  it("leaves exports inside an ambient namespace out of the module's exports", async () => {
    const shape = await moduleShapeOf(
      "ambient.ts",
      "export const Shown = 1;\ndeclare namespace N {\n  type T = string;\n  export type { T as Shown };\n}",
    );

    expect(shape).toEqual({
      valueImports: [],
      ownExports: new Set(["Shown"]),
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

  it("reads the members a module uses through a namespace import", async () => {
    const shape = await moduleShapeOf(
      "screen.tsx",
      'import * as Dialog from "./Dialog";\nconst { alert, confirm: ask } = Dialog;\nexport const S = () => <Dialog.Root title={Dialog.title}><Dialog.Content.Inner /></Dialog.Root>;',
    );

    expect(shape.valueImports).toEqual([
      { specifier: "./Dialog", name: "alert" },
      { specifier: "./Dialog", name: "confirm" },
      { specifier: "./Dialog", name: "Root" },
      { specifier: "./Dialog", name: "title" },
      { specifier: "./Dialog", name: "Content" },
      { specifier: "./Dialog", name: "Root" },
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
        "export const confirm = Dialog.confirm;",
      ].join("\n"),
    );

    expect(shape.valueImports).toEqual([
      { specifier: "./Dialog", name: "alert" },
      { specifier: "./Dialog", name: "pick" },
      { specifier: "./Dialog", name: "prompt" },
      { specifier: "./Dialog", name: "confirm" },
    ]);
  });

  it("reads namespace members through type wrappers and skips type positions", async () => {
    const shape = await moduleShapeOf(
      "classes.ts",
      [
        'import * as Dialog from "./Dialog";',
        "export interface R extends Dialog.Req {}",
        "export class C extends Dialog.Base implements Dialog.Impl { declare k: typeof Dialog.Key; }",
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

    expect(shape.valueImports).toEqual([
      { specifier: "./Dialog", name: "Base" },
      { specifier: "./Dialog", name: "runtimeKey" },
      { specifier: "./Dialog", name: "alert" },
      { specifier: "./Dialog", name: "confirm" },
      { specifier: "./Dialog", name: "prompt" },
      { specifier: "./Dialog", name: "dismiss" },
      { specifier: "./Dialog", name: "show" },
      { specifier: "./Dialog", name: "open" },
    ]);
  });
});
