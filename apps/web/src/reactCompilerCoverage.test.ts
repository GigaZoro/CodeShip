// @effect-diagnostics nodeBuiltinImport:off - compiles real source files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { transform } from "oxc-transform-react";
import { parseSync } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);

const normalizeWebSourcePath = (relativePath: string) =>
  `apps/web/src/${relativePath.replaceAll("\\", "/")}`;

// oxlint-disable-next-line t3code/require-test-input-for-listed-folders -- check-changed.ts runs this test for the changed files it compiles.
const webSourceFiles = NodeFS.readdirSync(NodePath.join(repoRoot, "apps/web/src"), {
  recursive: true,
})
  .map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file))
  .filter((file) => !file.endsWith(".gen.ts"))
  .map(normalizeWebSourcePath);

// ChatView is ~9k lines. Compiling it takes ~9s on a fast machine and can pass the
// 15s project limit on loaded CI runners, so slow files get a 60s limit below.
const slowFiles = new Set(["apps/web/src/components/ChatView.tsx"]);

// V8 shares one closure Context per function invocation across all nested functions.
// If any nested closure inside these components/hooks captures a ThreadStructure
// projection, any React-Compiler-memoized handler that outlives a thread update pins
// the entire replaced ThreadStructure in memory.
const projectionClosureGuardFiles = new Set([
  "apps/web/src/components/ChatView.tsx",
  "apps/web/src/components/chat/useQueuedRunEdit.ts",
  "apps/web/src/components/chat/useTimelineRewind.ts",
  "apps/web/src/components/chat/useTimelineFollow.ts",
  "apps/web/src/components/chat/usePendingThreadRequests.ts",
  "apps/web/src/components/chat/useWorktreeSetup.ts",
  "apps/web/src/components/chat/MessagesTimeline.tsx",
  "apps/web/src/components/chat/QueuedRunsControl.tsx",
]);

const WATCHED_PROJECTION_NAMES = new Set([
  "serverProjection",
  "serverThreadProjection",
  "projection",
]);

type SyntaxNode = {
  readonly type: string;
  readonly [key: string]: unknown;
};

const isSyntaxNode = (value: unknown): value is SyntaxNode =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const isFunctionNode = (node: SyntaxNode): boolean =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression";

function collectPatternBindings(pattern: unknown, out: Set<string>): void {
  if (!isSyntaxNode(pattern)) return;
  if (pattern.type === "Identifier" && typeof pattern.name === "string") {
    out.add(pattern.name);
  } else if (pattern.type === "ObjectPattern" && Array.isArray(pattern.properties)) {
    for (const prop of pattern.properties) {
      if (!isSyntaxNode(prop)) continue;
      collectPatternBindings(prop.type === "RestElement" ? prop.argument : prop.value, out);
    }
  } else if (pattern.type === "ArrayPattern" && Array.isArray(pattern.elements)) {
    for (const element of pattern.elements) collectPatternBindings(element, out);
  } else if (pattern.type === "AssignmentPattern") {
    collectPatternBindings(pattern.left, out);
  } else if (pattern.type === "RestElement") {
    collectPatternBindings(pattern.argument, out);
  }
}

function extractTopLevelFunctions(statement: SyntaxNode): Array<[string, SyntaxNode]> {
  const inner =
    (statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration") &&
    isSyntaxNode(statement.declaration)
      ? statement.declaration
      : statement;
  const result: Array<[string, SyntaxNode]> = [];
  if (
    inner.type === "FunctionDeclaration" &&
    isSyntaxNode(inner.id) &&
    typeof inner.id.name === "string"
  ) {
    result.push([inner.id.name, inner]);
  } else if (inner.type === "VariableDeclaration" && Array.isArray(inner.declarations)) {
    for (const decl of inner.declarations) {
      if (
        !isSyntaxNode(decl) ||
        !isSyntaxNode(decl.id) ||
        decl.id.type !== "Identifier" ||
        typeof decl.id.name !== "string" ||
        !isSyntaxNode(decl.init)
      ) {
        continue;
      }
      let init: SyntaxNode = decl.init;
      if (
        init.type === "CallExpression" &&
        Array.isArray(init.arguments) &&
        isSyntaxNode(init.arguments[0]) &&
        isFunctionNode(init.arguments[0])
      ) {
        init = init.arguments[0];
      }
      if (isFunctionNode(init)) result.push([decl.id.name, init]);
    }
  }
  return result;
}

function findCapturedProjectionNames(file: string, compiledCode: string): string[] {
  const parsed = parseSync(file.replace(/\.tsx?$/, ".js"), compiledCode);
  expect(parsed.errors).toEqual([]);
  const program = parsed.program as unknown as SyntaxNode;
  const body = Array.isArray(program.body) ? program.body : [];
  const captures: string[] = [];

  for (const stmt of body) {
    if (!isSyntaxNode(stmt)) continue;
    for (const [fnName, fnNode] of extractTopLevelFunctions(stmt)) {
      const findIn = (node: unknown, depth: number, shadowed: ReadonlySet<string>): void => {
        if (Array.isArray(node)) {
          for (const item of node) findIn(item, depth, shadowed);
          return;
        }
        if (!isSyntaxNode(node)) return;
        if (isFunctionNode(node) && node !== fnNode) {
          const nextShadowed = new Set(shadowed);
          if (Array.isArray(node.params)) {
            for (const param of node.params) collectPatternBindings(param, nextShadowed);
          }
          if (isSyntaxNode(node.id) && typeof node.id.name === "string") {
            nextShadowed.add(node.id.name);
          }
          const collectLocals = (inner: unknown): void => {
            if (Array.isArray(inner)) {
              for (const item of inner) collectLocals(item);
              return;
            }
            if (!isSyntaxNode(inner)) return;
            if (inner !== node && isFunctionNode(inner)) return;
            if (inner.type === "VariableDeclarator") collectPatternBindings(inner.id, nextShadowed);
            for (const [key, value] of Object.entries(inner)) {
              if (key === "type" || key === "start" || key === "end") continue;
              collectLocals(value);
            }
          };
          collectLocals(node.body);
          findIn(node.body, depth + 1, nextShadowed);
          return;
        }
        if (
          depth > 0 &&
          node.type === "Identifier" &&
          typeof node.name === "string" &&
          WATCHED_PROJECTION_NAMES.has(node.name) &&
          !shadowed.has(node.name)
        ) {
          captures.push(`${fnName} captures ${node.name}`);
        }
        for (const [key, value] of Object.entries(node)) {
          if (key === "type" || key === "start" || key === "end") continue;
          if (node.type === "MemberExpression" && key === "property" && node.computed !== true) {
            continue;
          }
          if (node.type === "Property" && key === "key" && node.computed !== true) continue;
          if (node.type === "VariableDeclarator" && key === "id") continue;
          findIn(value, depth, shadowed);
        }
      };
      findIn(fnNode.body, 0, new Set());
    }
  }
  return captures;
}

const compile = async (file: string) => {
  const absolute = NodePath.join(repoRoot, file);
  const result = await transform(absolute, NodeFS.readFileSync(absolute, "utf8"), {
    jsx: { runtime: "automatic", development: false, refresh: false },
    reactCompiler: { reportDiagnostics: true },
  });
  const bailouts = result.errors.map((error) => error.codeframe ?? error.message);
  expect(bailouts).toEqual([]);
  if (projectionClosureGuardFiles.has(file)) {
    expect(findCapturedProjectionNames(file, result.code)).toEqual([]);
  }
};

// Lint reports most compiler bailouts, but not every one (try/finally, throw
// inside try). A skipped file still builds, just unmemoized, so check the output.
describe("React Compiler coverage", () => {
  it("discovers every slow and projection-guarded file with normalized POSIX paths", () => {
    const discovered = new Set(webSourceFiles);
    for (const file of [...slowFiles, ...projectionClosureGuardFiles]) {
      expect(discovered.has(file)).toBe(true);
    }
    expect(normalizeWebSourcePath("components\\ChatView.tsx")).toBe(
      "apps/web/src/components/ChatView.tsx",
    );
    expect(normalizeWebSourcePath("components\\chat\\useQueuedRunEdit.ts")).toBe(
      "apps/web/src/components/chat/useQueuedRunEdit.ts",
    );
  });
  it.each(webSourceFiles.filter((file) => !slowFiles.has(file)))("compiles %s", compile);
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CPU-bound compile of a huge file, not a hidden wait.
  it.each([...slowFiles])("compiles %s", compile, 60_000);
});
