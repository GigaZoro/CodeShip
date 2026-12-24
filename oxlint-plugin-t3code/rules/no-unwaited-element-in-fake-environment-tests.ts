import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { calleeName } from "../utils.ts";

const FAKE_ENVIRONMENT_MODULE = /(?:^|\/)fakeEnvironment(?:\.ts)?$/u;
// `vi.waitUntil` is absent on purpose: it stops at the first throw.
const RETRYING_CALLS = new Set(["poll", "waitFor"]);

const MESSAGE =
  "`.element()` reads the DOM once and throws when the control is not there yet. The fake environment answers its session and RPCs separately, so a permission-gated control can appear after the rest of the page. Use `await locator.findElement()`.";

const isRetried = (sourceCode: SourceCode, node: ESTree.Node): boolean => {
  let child: ESTree.Node = node;
  for (let current = node.parent; current; child = current, current = current.parent) {
    if (
      current.type === "CallExpression" &&
      current.callee !== child &&
      Option.exists(calleeName(sourceCode, current.callee), (name) => RETRYING_CALLS.has(name))
    ) {
      return true;
    }
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow the one-shot locator `.element()` read in tests that use the fake environment.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    let usesFakeEnvironment = false;

    return {
      ImportDeclaration(node) {
        usesFakeEnvironment ||= FAKE_ENVIRONMENT_MODULE.test(node.source.value);
      },
      CallExpression(node) {
        if (
          usesFakeEnvironment &&
          node.arguments.length === 0 &&
          node.callee.type === "MemberExpression" &&
          Option.contains(calleeName(sourceCode, node.callee), "element") &&
          !isRetried(sourceCode, node)
        ) {
          context.report({ node: node.callee, message: MESSAGE });
        }
      },
    };
  },
});
