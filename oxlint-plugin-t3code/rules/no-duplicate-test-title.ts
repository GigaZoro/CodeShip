import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, importBinding, resolvePropertyName, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const SUITES = new Set(["describe", "suite"]);
const TESTS = new Set(["it", "test"]);
const ROWS = new Set(["each", "for"]);
const CONDITIONS = new Set(["skipIf", "runIf"]);
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression"]);
const EFFECT_VITEST = "@effect/vitest";
const NODE_TEST = "node:test";
// Vitest fills these from each row: printf-style `%s`, the row's index `%#`, or an object row's
// `$name`, whose name may hold any letter, as in Vitest's own pattern.
const ROW_PLACEHOLDER = /%[sdifjoOc#$]|\$[$\p{ID_Continue}]/u;

const staticTitle = (node: ESTree.CallExpression): string | undefined => {
  const first = node.arguments[0];
  if (first?.type === "Literal" && typeof first.value === "string") return first.value;
  if (first?.type === "TemplateLiteral" && first.expressions.length === 0) {
    return first.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
};

// `require("node:test")`, alone or under a property such as `.test`.
const requiresNodeTest = (init: ESTree.Expression | null): boolean => {
  if (init?.type === "MemberExpression") return requiresNodeTest(init.object);
  if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") return false;
  const [source] = init.arguments;
  return (
    init.callee.name === "require" && source?.type === "Literal" && source.value === NODE_TEST
  );
};

interface TestFunction {
  readonly kind: "suite" | "test";
  /** `it.each(rows)` and `describe.for(rows)` name one case or suite per row. */
  readonly rows: boolean;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow two tests, or a test and a suite, with one full name in a file, and .each titles every row shares.",
    },
  },
  create(context) {
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};

    // Only these names can resolve to @effect/vitest's exports, so other calls skip scope analysis.
    const effectVitestNames = new Set<string>();

    /** The @effect/vitest export a call's name resolves to: `it` for `it as effectIt`. */
    const effectVitestExport = (identifier: ESTree.Node & { readonly name: string }) => {
      if (!effectVitestNames.has(identifier.name)) return undefined;
      return importBinding(context.sourceCode, identifier).pipe(
        Option.flatMap(({ source, specifier }) =>
          source === EFFECT_VITEST && specifier.type === "ImportSpecifier"
            ? getPropertyName(specifier.imported)
            : Option.none(),
        ),
        Option.getOrUndefined,
      );
    };

    // A merge that keeps both sides of a test file leaves two tests that Vitest reports under one name.
    // oxlint's vitest/no-identical-title skips it.effect and it.live, which most of our tests use.
    const testFunction = (callee: unknown): TestFunction | undefined => {
      const current = unwrapExpression(callee);
      if (Option.isNone(current)) return undefined;
      const node = current.value;
      if (node.type === "Identifier") {
        if (SUITES.has(node.name)) return { kind: "suite", rows: false };
        return TESTS.has(node.name) || effectVitestExport(node) === "it"
          ? { kind: "test", rows: false }
          : undefined;
      }
      if (node.type === "MemberExpression") {
        const property = Option.getOrUndefined(
          resolvePropertyName(context.sourceCode, node.property),
        );
        // `it.each` and `it.skipIf` take their rows or condition before a title.
        if (property === undefined || ROWS.has(property) || CONDITIONS.has(property))
          return undefined;
        return testFunction(node.object);
      }
      // it.each`table` takes its rows as a template.
      if (node.type !== "CallExpression" && node.type !== "TaggedTemplateExpression") return undefined;
      const target = unwrapExpression(node.type === "CallExpression" ? node.callee : node.tag);
      if (Option.isNone(target) || target.value.type !== "MemberExpression") return undefined;
      const property = Option.getOrUndefined(
        resolvePropertyName(context.sourceCode, target.value.property),
      );
      const inner = testFunction(target.value.object);
      if (inner === undefined || property === undefined) return undefined;
      if (ROWS.has(property)) return { kind: inner.kind, rows: true };
      return CONDITIONS.has(property) ? inner : undefined;
    };

    // @effect/vitest's layer(L)("name", (it) => …) and it.layer(L)("name", (it) => …) open a describe
    // block; without a name they add their tests to the enclosing one. A local helper named `layer` may not.
    const isNamedLayerSuite = (call: ESTree.CallExpression): boolean => {
      if (call.arguments.length < 2) return false;
      const factory = unwrapExpression(call.callee);
      if (Option.isNone(factory) || factory.value.type !== "CallExpression") return false;
      const target = unwrapExpression(factory.value.callee);
      if (Option.isNone(target)) return false;
      if (target.value.type === "Identifier") return effectVitestExport(target.value) === "layer";
      return (
        target.value.type === "MemberExpression" &&
        Option.getOrUndefined(resolvePropertyName(context.sourceCode, target.value.property)) ===
          "layer" &&
        testFunction(target.value.object)?.kind === "test"
      );
    };

    const suiteCall = (call: ESTree.CallExpression): TestFunction | undefined => {
      const called = testFunction(call.callee);
      if (called !== undefined) return called;
      return isNamedLayerSuite(call) ? { kind: "suite", rows: false } : undefined;
    };

    // Each suite around a node, outermost first: its title, or its place when the title is computed or a
    // row names it.
    const suitePath = (node: ESTree.Node): Array<readonly [string, string | number]> => {
      const path: Array<readonly [string, string | number]> = [];
      for (let current = node.parent; current; current = current.parent) {
        const call = current.parent;
        if (!FUNCTIONS.has(current.type) || call?.type !== "CallExpression") continue;
        const suite = suiteCall(call);
        if (suite?.kind !== "suite") continue;
        const title = suite.rows ? undefined : staticTitle(call);
        path.unshift(title === undefined ? ["place", call.start] : ["title", title]);
      }
      return path;
    };

    // Vitest and the timing reports know a case by its file, its suites' names and its own. A test may
    // share them with neither another test nor a suite. Vitest suites may share a name, but node --test
    // starts no test of a skipped suite, so the reports cannot tell its tests from another suite's.
    const named = new Map<string, "suite" | "test">();
    let nodeTest = false;

    return {
      Program(program) {
        for (const statement of program.body) {
          if (statement.type === "VariableDeclaration") {
            nodeTest ||= statement.declarations.some(({ init }) => requiresNodeTest(init));
          }
          if (statement.type !== "ImportDeclaration") continue;
          if (statement.source.value === NODE_TEST) nodeTest = true;
          if (statement.source.value !== EFFECT_VITEST) continue;
          for (const specifier of statement.specifiers) {
            if (specifier.type === "ImportSpecifier") effectVitestNames.add(specifier.local.name);
          }
        }
      },
      CallExpression(node) {
        const called = suiteCall(node);
        if (called === undefined) return;
        const title = staticTitle(node);
        if (title === undefined) return;
        if (called.rows) {
          if (!ROW_PLACEHOLDER.test(title.replaceAll("%%", ""))) {
            context.report({
              node: node.arguments[0] ?? node,
              message: `Every row of this ${called.kind} is named "${title}", so Vitest reports them under one name; put a placeholder such as %s or $name in the title.`,
            });
          }
          return;
        }

        const key = JSON.stringify([...suitePath(node), ["title", title]]);
        const earlier = named.get(key);
        if (earlier !== undefined && (earlier === "test" || called.kind === "test" || nodeTest)) {
          context.report({
            node: node.arguments[0] ?? node,
            message: `Another ${earlier} in this scope is named "${title}". The test reports cannot tell their cases apart, so a stale copy hides and neither keeps a timing history; rename one or delete the duplicate.`,
          });
        }
        if (earlier !== "test") named.set(key, called.kind);
      },
    };
  },
});
