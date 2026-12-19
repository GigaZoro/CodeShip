import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { type ESTree, parseSync, Visitor } from "vite-plus";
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
    case "TSParameterProperty":
      addBoundNames(pattern.parameter, names);
      return;
  }
}

interface ProgramFacts {
  readonly memberUses: ReadonlyArray<{ readonly object: string; readonly name: string }>;
  /** Names bound anywhere outside the imports: a namespace whose name is rebound is not checked. */
  readonly boundNames: ReadonlySet<string>;
  /** oxc's module record marks `export type { local }` of a value import as a value export. */
  readonly typeOnlyExports: ReadonlySet<string>;
}

function readProgram(program: ESTree.Program): ProgramFacts {
  const memberUses: Array<{ object: string; name: string }> = [];
  const boundNames = new Set<string>();
  const typeOnlyExports = new Set<string>();
  let erasedDepth = 0;
  const enterErased = () => {
    erasedDepth += 1;
  };
  const exitErased = () => {
    erasedDepth -= 1;
  };
  const enterAmbient = (node: { readonly declare?: boolean }) => {
    if (node.declare) erasedDepth += 1;
  };
  const exitAmbient = (node: { readonly declare?: boolean }) => {
    if (node.declare) erasedDepth -= 1;
  };
  const useMember = (object: ESTree.Expression, name: string) => {
    let target = object;
    while (
      target.type === "TSNonNullExpression" ||
      target.type === "TSAsExpression" ||
      target.type === "TSSatisfiesExpression" ||
      target.type === "TSTypeAssertion"
    ) {
      target = target.expression;
    }
    if (erasedDepth === 0 && target.type === "Identifier")
      memberUses.push({ object: target.name, name });
  };
  const bindFunction = (node: ESTree.Function | ESTree.ArrowFunctionExpression) => {
    if (node.id) boundNames.add(node.id.name);
    for (const param of node.params) addBoundNames(param, boundNames);
  };
  new Visitor({
    MemberExpression(node) {
      if (!node.computed) useMember(node.object, node.property.name);
    },
    JSXMemberExpression(node) {
      if (erasedDepth === 0 && node.object.type === "JSXIdentifier") {
        memberUses.push({ object: node.object.name, name: node.property.name });
      }
    },
    VariableDeclarator(node) {
      addBoundNames(node.id, boundNames);
    },
    CatchClause(node) {
      if (node.param !== null) addBoundNames(node.param, boundNames);
    },
    FunctionDeclaration: bindFunction,
    FunctionExpression: bindFunction,
    ArrowFunctionExpression: bindFunction,
    ClassDeclaration(node) {
      if (node.id) boundNames.add(node.id.name);
      enterAmbient(node);
    },
    "ClassDeclaration:exit": exitAmbient,
    ClassExpression(node) {
      if (node.id) boundNames.add(node.id.name);
    },
    TSInterfaceDeclaration: enterErased,
    "TSInterfaceDeclaration:exit": exitErased,
    TSClassImplements: enterErased,
    "TSClassImplements:exit": exitErased,
    TSModuleDeclaration: enterAmbient,
    "TSModuleDeclaration:exit": exitAmbient,
    ExportNamedDeclaration(node) {
      for (const { exported, exportKind } of node.specifiers) {
        if (node.exportKind === "type" || exportKind === "type") {
          typeOnlyExports.add(exported.type === "Literal" ? exported.value : exported.name);
        }
      }
    },
  }).visit(program);
  return { memberUses, boundNames, typeOnlyExports };
}

function moduleShapeOf(file: string, source: string): ModuleShape {
  const parsed = parseSync(file, source, { preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`${file} does not parse: ${parsed.errors[0]!.message}`);
  }
  const valueImports: ValueImport[] = [];
  const ownExports = new Set<string>();
  const starExportSpecifiers: string[] = [];
  const namespaceSpecifiers = new Map<string, string>();
  const importNameStarts = new Set<number>();
  for (const { moduleRequest, entries } of parsed.module.staticImports) {
    for (const { importName, localName, isType } of entries) {
      if (importName.start !== null) importNameStarts.add(importName.start);
      if (isType) continue;
      if (importName.kind === "NamespaceObject") {
        namespaceSpecifiers.set(localName.value, moduleRequest.value);
        continue;
      }
      valueImports.push({
        specifier: moduleRequest.value,
        name: importName.kind === "Default" ? "default" : importName.name!,
      });
    }
  }
  const { memberUses, boundNames, typeOnlyExports } = readProgram(parsed.program);
  for (const { object, name } of memberUses) {
    const specifier = namespaceSpecifiers.get(object);
    if (specifier !== undefined && !boundNames.has(object)) valueImports.push({ specifier, name });
  }
  for (const { entries } of parsed.module.staticExports) {
    for (const { moduleRequest, importName, exportName, isType } of entries) {
      if (isType || (exportName.name !== null && typeOnlyExports.has(exportName.name))) continue;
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

const moduleShapes = new Map<string, ModuleShape>();

function readModuleShape(file: string): ModuleShape {
  const cached = moduleShapes.get(file);
  if (cached) return cached;
  const shape = moduleShapeOf(file, NodeFS.readFileSync(file, "utf8"));
  moduleShapes.set(file, shape);
  return shape;
}

interface ExportedNames {
  readonly names: ReadonlySet<string>;
  /** Re-exports a package or a file outside `src`, whose names this test does not list. */
  readonly open: boolean;
  readonly files: ReadonlySet<string>;
}

function exportedNames(
  file: string,
  platform: Platform,
  files: Set<string> = new Set(),
): ExportedNames {
  const shape = readModuleShape(file);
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
    const reexported = exportedNames(target, platform, files);
    open ||= reexported.open;
    for (const name of reexported.names) {
      if (name !== "default") names.add(name);
    }
  }
  return { names, open, files };
}

/** Metro picks a platform file per import, so a name only the base file exports is `undefined` on that platform. */
function findImportsMissingFromResolvedModule(graph: PlatformGraph) {
  const missing: string[] = [];
  let platformFileImports = 0;
  for (const file of graph.files) {
    for (const { specifier, name } of readModuleShape(file).valueImports) {
      const target = resolveRelative(file, specifier, PLATFORM_EXTENSION_ORDER[graph.platform]);
      if (target === null) continue;
      if (/\.(android|ios|native)\.tsx?$/.test(target)) platformFileImports += 1;
      const exported = exportedNames(target, graph.platform);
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

  it.each(PLATFORMS)("has no value imports missing under %s resolution", (platform) => {
    const graph = graphs.find((candidate) => candidate.platform === platform)!;
    const { missing, platformFileImports } = findImportsMissingFromResolvedModule(graph);
    expect(platformFileImports).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });
});

describe("module shape", () => {
  it("reads a re-exported imported binding by the name it was imported under", () => {
    const shape = moduleShapeOf(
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

  it("reads names an export statement takes from another module", () => {
    const shape = moduleShapeOf(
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

  it("leaves type-only exports out of the names a module exports at runtime", () => {
    const shape = moduleShapeOf(
      "types.ts",
      'export type T = number;\nexport interface I {}\nexport type * from "./u";\nexport const k = 1;',
    );

    expect(shape).toEqual({
      valueImports: [],
      ownExports: new Set(["k"]),
      starExportSpecifiers: [],
    });
  });

  it("reads the members a module uses through a namespace import", () => {
    const shape = moduleShapeOf(
      "screen.tsx",
      'import * as Dialog from "./Dialog";\nexport const S = () => <Dialog.Root title={Dialog.title}><Dialog.Content.Inner /></Dialog.Root>;',
    );

    expect(shape.valueImports).toEqual([
      { specifier: "./Dialog", name: "Root" },
      { specifier: "./Dialog", name: "title" },
      { specifier: "./Dialog", name: "Content" },
      { specifier: "./Dialog", name: "Root" },
    ]);
  });

  it("leaves a namespace unchecked when the module binds its name again", () => {
    const shape = moduleShapeOf(
      "label.tsx",
      'import * as Dialog from "./Dialog";\nDialog.alert("Hi");\nexport function label(Dialog: { title: string }) { return Dialog.title; }\nexport const Row = ({ Dialog }) => <Dialog.Item />;',
    );

    expect(shape.valueImports).toEqual([]);
  });

  it("reads namespace members through wrappers and skips erased type positions", () => {
    const shape = moduleShapeOf(
      "classes.ts",
      'import * as Dialog from "./Dialog";\nexport interface R extends Dialog.Req {}\nexport class C extends Dialog.Base implements Dialog.Impl {}\ndeclare class D extends Dialog.Decl {}\ndeclare namespace N { const v: typeof Dialog.Ambient; }\n(Dialog).alert();\nDialog!.confirm();\n(Dialog as typeof Dialog).prompt();\n(<typeof Dialog>Dialog).dismiss();',
    );

    expect(shape.valueImports).toEqual([
      { specifier: "./Dialog", name: "Base" },
      { specifier: "./Dialog", name: "alert" },
      { specifier: "./Dialog", name: "confirm" },
      { specifier: "./Dialog", name: "prompt" },
      { specifier: "./Dialog", name: "dismiss" },
    ]);
  });

  it("leaves type-only local re-exports of value imports out of the runtime exports", () => {
    const shape = moduleShapeOf(
      "host.ts",
      'import { NativeThemeHost } from "./x";\nimport { y, z } from "./y";\nexport type { NativeThemeHost as Host };\nexport { type y, z };',
    );

    expect(shape).toEqual({
      valueImports: [
        { specifier: "./x", name: "NativeThemeHost" },
        { specifier: "./y", name: "y" },
        { specifier: "./y", name: "z" },
      ],
      ownExports: new Set(["z"]),
      starExportSpecifiers: [],
    });
  });
});
