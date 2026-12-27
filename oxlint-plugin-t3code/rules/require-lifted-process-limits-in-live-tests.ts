import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { importBinding, resolvePropertyName, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
/** The runner's own tests need the real one. */
const RUNNER_TEST_PATTERN = /(?:^|[\\/])processRunner\.test\.ts$/u;
const PROCESS_RUNNER_MODULE = /(?:^|\/)processRunner(?:\.ts)?$/u;
const LIVE_TESTERS = new Set(["live", "scopedLive"]);

const MESSAGE =
  "A live test runs on the real clock, so a time limit its code passes to `ProcessRunner` can change the answer on a busy machine. Provide `layerLiftedProcessRunner` from `testUtils/liftedProcessDeadlines.ts`.";

// `it.live`, `effectIt.live.skipIf(condition)` or `it.live.each(rows)`, whatever the root is called.
const isLiveTester = (sourceCode: SourceCode, callee: unknown): boolean => {
  let current = unwrapExpression(callee);
  while (Option.isSome(current)) {
    const node = current.value;
    if (node.type === "CallExpression") {
      current = unwrapExpression(node.callee);
      continue;
    }
    if (node.type !== "MemberExpression") return false;
    const name = resolvePropertyName(sourceCode, node.property);
    if (Option.isSome(name) && LIVE_TESTERS.has(name.value)) return true;
    current = unwrapExpression(node.object);
  }
  return false;
};

/** Whether `node` is in a live test, or in a constant or helper that one uses. */
const reachesLiveTest = (
  sourceCode: SourceCode,
  node: ESTree.Node,
  seen: Set<ESTree.Node>,
): boolean => {
  let child = node;
  for (let current = node.parent; current; current = current.parent) {
    if (
      current.type === "CallExpression" &&
      current.arguments.some((argument) => argument === child) &&
      isLiveTester(sourceCode, current.callee)
    ) {
      return true;
    }
    if (current.type === "VariableDeclarator" || current.type === "FunctionDeclaration") {
      if (seen.has(current)) return false;
      seen.add(current);
      const used = sourceCode
        .getDeclaredVariables(current)
        .some((variable) =>
          variable.references.some(
            (reference) =>
              reference.isRead() && reachesLiveTest(sourceCode, reference.identifier, seen),
          ),
        );
      if (used) return true;
    }
    child = current;
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require live tests to lift the time limits their code passes to the real process runner.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const { filename } = context;
    if (!TEST_FILE_PATTERN.test(filename) || RUNNER_TEST_PATTERN.test(filename)) return {};
    return {
      MemberExpression(node) {
        const property = resolvePropertyName(sourceCode, node.property);
        const object = unwrapExpression(node.object);
        if (Option.isNone(property) || property.value !== "layer") return;
        if (Option.isNone(object) || object.value.type !== "Identifier") return;
        const binding = importBinding(sourceCode, object.value);
        if (Option.isNone(binding) || !PROCESS_RUNNER_MODULE.test(binding.value.source)) return;
        if (reachesLiveTest(sourceCode, node, new Set()))
          context.report({ node, message: MESSAGE });
      },
    };
  },
});
