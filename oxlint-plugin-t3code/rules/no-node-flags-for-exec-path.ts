import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { isGlobal, resolvePropertyName, resolveStringValue, unwrapExpression } from "../utils.ts";

const message =
  "In the installed single executable, process.execPath is `t3`, which hands these flags to the app instead of Node, so the child runs the CLI and the helper never starts. When NodeSea.isSea(), start the helper as a hidden subcommand of the executable, as the WAL pin and the speech worker do.";

const isProcessExecPath = (context: Parameters<typeof isGlobal>[0], node: ESTree.Node) => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") return false;
  const object = unwrapExpression(expression.value.object);
  return (
    Option.isSome(object) &&
    isGlobal(context, object.value, "process") &&
    Option.exists(
      resolvePropertyName(context, expression.value.property),
      (name) => name === "execPath",
    )
  );
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow starting process.execPath with Node flags, which the installed single executable passes to the app instead of Node.",
    },
  },
  create(context) {
    const check = (node: ESTree.CallExpression | ESTree.NewExpression) => {
      const [command, args] = node.arguments;
      if (command === undefined || args === undefined || args.type !== "ArrayExpression") return;
      if (!isProcessExecPath(context.sourceCode, command)) return;
      const [first] = args.elements;
      if (first == null || first.type === "SpreadElement") return;
      if (Option.exists(resolveStringValue(context.sourceCode, first), (v) => v.startsWith("-"))) {
        context.report({ node: first, message });
      }
    };
    return { CallExpression: check, NewExpression: check };
  },
});
