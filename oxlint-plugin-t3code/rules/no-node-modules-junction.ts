import { defineRule, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { calleeName, pathEndsIn, resolveConstValue, resolveStringValue } from "../utils.ts";

const message =
  "Do not link a whole node_modules folder with a junction. pnpm's links in it are relative, and Windows resolves a relative link reached through a junction from the junction's own folder, so every package is missing there. macOS and Linux do not show it. Make a real node_modules folder and link each package the code needs to its realpathSync.";

/** A node_modules folder, or one inside it that holds pnpm's links: `.bin`, or a scope's folder. */
const NODE_MODULES = /(?:^|[/\\])(?:node_modules|\.bin|@[^/\\]+)[/\\]*$/u;

/** Whether a link's type is "junction", or is where a condition holds, as in `windows ? "junction" : "dir"`. */
const mayBeJunction = (sourceCode: SourceCode, type: unknown): boolean =>
  Option.contains(resolveStringValue(sourceCode, type), "junction") ||
  Option.exists(
    resolveConstValue(sourceCode, type),
    (expression) =>
      expression.type === "ConditionalExpression" &&
      [expression.consequent, expression.alternate].some((branch) =>
        Option.contains(resolveStringValue(sourceCode, branch), "junction"),
      ),
  );

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow a junction to a whole node_modules folder, whose relative pnpm links point nowhere on Windows.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = Option.getOrUndefined(calleeName(context.sourceCode, node.callee));
        const [target, , type] = node.arguments;
        const makesJunction =
          name === "linkDirectory" ||
          ((name === "symlink" || name === "symlinkSync") &&
            mayBeJunction(context.sourceCode, type));
        if (makesJunction && pathEndsIn(context.sourceCode, target, NODE_MODULES)) {
          context.report({ node, message });
        }
      },
    };
  },
});
