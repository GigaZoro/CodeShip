import { defineRule, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { calleeName, resolveConstValue, resolvePropertyName } from "../utils.ts";

const SELECTOR_CALLS = new Set([
  "locator",
  "querySelector",
  "querySelectorAll",
  "waitForSelector",
  "matches",
  "closest",
]);
const NAME_CALLS = new Set(["getAttribute", "hasAttribute", "toHaveAttribute", "toHaveProperty"]);
const STATE_SELECTOR = /:(?:disabled|enabled)\b|\[(?:aria-|data-)?disabled(?![\w-])/u;
const STATE_PROPERTY = /^(?:disabled|ariaDisabled)$/u;
const STATE_NAME = /^(?:(?:aria-|data-)?disabled|ariaDisabled)$/u;
const MAX_TEXT_DEPTH = 8;

/** The text an expression builds, with a space for each part the source does not fix. */
const fixedText = (sourceCode: SourceCode, node: unknown, depth = 0): string => {
  const value = Option.getOrUndefined(resolveConstValue(sourceCode, node));
  if (value === undefined || depth > MAX_TEXT_DEPTH) return " ";
  const read = (part: unknown) => fixedText(sourceCode, part, depth + 1);
  switch (value.type) {
    case "Literal":
      return typeof value.value === "string" ? value.value : " ";
    case "TemplateLiteral":
      return value.quasis
        .map((quasi, index) => {
          const part = value.expressions[index];
          return `${quasi.value.cooked ?? ""}${part === undefined ? "" : read(part)}`;
        })
        .join("");
    case "BinaryExpression":
      return value.operator === "+" ? `${read(value.left)}${read(value.right)}` : " ";
    case "ConditionalExpression":
      return `${read(value.consequent)} ${read(value.alternate)}`;
    default:
      return " ";
  }
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow reading from the page whether a control is disabled; each selector, property and attribute sees only one of the two ways the app disables one.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const message =
      "The app disables a control with `disabled` or, to keep its focus, with `aria-disabled`, and a selector, property or attribute sees only one of them. Locate the control by its name, then use `expect(control).toBeDisabled()` or `expect(control).toBeEnabled()`, which read both.";
    return {
      CallExpression(node) {
        const name = Option.getOrElse(calleeName(sourceCode, node.callee), () => "");
        const pattern = SELECTOR_CALLS.has(name)
          ? STATE_SELECTOR
          : NAME_CALLS.has(name)
            ? STATE_NAME
            : undefined;
        const [argument] = node.arguments;
        if (argument && pattern?.test(fixedText(sourceCode, argument))) {
          context.report({ node: argument, message });
        }
      },
      ObjectPattern(node) {
        for (const property of node.properties) {
          if (property.type !== "Property") continue;
          const key = resolvePropertyName(sourceCode, property.key);
          if (Option.exists(key, (name) => STATE_PROPERTY.test(name))) {
            context.report({ node: property.key, message });
          }
        }
      },
      MemberExpression(node) {
        const { parent } = node;
        if (parent.type === "AssignmentExpression" && parent.left === node) return;
        const property = resolvePropertyName(sourceCode, node.property);
        if (Option.exists(property, (name) => STATE_PROPERTY.test(name))) {
          context.report({ node: node.property, message });
        }
      },
    };
  },
});
