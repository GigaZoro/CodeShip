import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { calleeName, resolveConstValue, resolvePropertyName, unwrapExpression } from "../utils.ts";

const MESSAGE =
  "Shows a thread's stored title. An unrenamed side chat is stored in English, so show `threadDisplayTitle(thread)`; for a title that is data, not text on screen, read it outside the text, or pass it in a prop named `stored…`.";

const THREAD_NAME = /(?:thread|shell|sidechat|childinput)$/iu;

const THREAD_LIST_NAME = /(?:threads|shells|sidechats|childinputs)$/iu;

/** Array methods that return one record of the list. */
const RECORD_PICKERS: ReadonlySet<string> = new Set(["find", "findLast", "at"]);

const TRANSLATORS: ReadonlySet<string> = new Set(["t", "tn", "resolve"]);

/** A prop that says it takes the saved name, such as the one a rename starts from. */
const STORED_PROP = /^stored[A-Z]/u;

/** Option names whose value a toast, menu or dialog shows. */
const SHOWN_KEYS: ReadonlySet<string> = new Set(["description", "label", "detail", "body"]);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require threadDisplayTitle where a thread's title is shown, so a side chat reads in the UI language.",
    },
  },
  create(context) {
    /** The name a record goes by: `x` in `x`, `a.x` and `a?.x`. */
    const recordName = (node: unknown): Option.Option<string> =>
      Option.flatMap(unwrapExpression(node), (expression) => {
        if (expression.type === "Identifier") return Option.some(expression.name);
        if (expression.type === "MemberExpression") {
          return resolvePropertyName(context.sourceCode, expression.property);
        }
        return Option.none();
      });

    const isThreadList = (node: unknown): boolean =>
      Option.exists(recordName(node), (name) => THREAD_LIST_NAME.test(name));

    /** A thread by the call it is read with: one named for a thread, or one that picks from a list. */
    const readsThread = (call: ESTree.CallExpression): boolean =>
      Option.exists(calleeName(context.sourceCode, call.callee), (name) => {
        if (THREAD_NAME.test(name)) return true;
        const callee = Option.getOrUndefined(unwrapExpression(call.callee));
        return (
          RECORD_PICKERS.has(name) &&
          callee?.type === "MemberExpression" &&
          isThreadList(callee.object)
        );
      });

    /** A thread by the record's own name, or by how it, or its constant, was read. */
    const isThread = (node: unknown): boolean =>
      Option.exists(recordName(node), (name) => THREAD_NAME.test(name)) ||
      Option.exists(
        Option.orElse(resolveConstValue(context.sourceCode, node), () => unwrapExpression(node)),
        (value) =>
          value.type === "CallExpression"
            ? readsThread(value)
            : value.type === "MemberExpression" && value.computed && isThreadList(value.object),
      );

    /** A constant shown in several places is one read, so it is reported once. */
    const reported = new Set<unknown>();

    /**
     * Follows a shown value to the title it comes from: constants, fallbacks, conditions,
     * templates, trim().
     */
    const check = (node: unknown): void => {
      const unwrapped = Option.orElse(resolveConstValue(context.sourceCode, node), () =>
        unwrapExpression(node),
      );
      if (Option.isNone(unwrapped)) return;
      const expression = unwrapped.value;
      switch (expression.type) {
        case "LogicalExpression":
          if (expression.operator !== "&&") check(expression.left);
          check(expression.right);
          return;
        case "ConditionalExpression":
          check(expression.consequent);
          check(expression.alternate);
          return;
        case "TemplateLiteral":
          for (const part of expression.expressions) check(part);
          return;
        case "CallExpression":
          if (Option.contains(calleeName(context.sourceCode, expression.callee), "trim")) {
            const callee = unwrapExpression(expression.callee);
            if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
              check(callee.value.object);
            }
          }
          return;
        case "MemberExpression":
          if (
            Option.contains(
              resolvePropertyName(context.sourceCode, expression.property),
              "title",
            ) &&
            !reported.has(expression) &&
            isThread(expression.object)
          ) {
            reported.add(expression);
            context.report({ node: expression, message: MESSAGE });
          }
          return;
        default:
          return;
      }
    };

    const checkParameters = (node: ESTree.CallExpression) => {
      for (const argument of node.arguments.slice(1)) {
        const parameters = unwrapExpression(argument);
        if (Option.isNone(parameters) || parameters.value.type !== "ObjectExpression") continue;
        for (const property of parameters.value.properties) {
          if (property.type === "Property") check(property.value);
        }
      }
    };

    return {
      JSXExpressionContainer(node) {
        const { parent } = node;
        if (
          parent.type === "JSXAttribute" &&
          parent.name.type === "JSXIdentifier" &&
          STORED_PROP.test(parent.name.name)
        ) {
          return;
        }
        check(node.expression);
      },
      CallExpression(node) {
        const translates = Option.exists(calleeName(context.sourceCode, node.callee), (name) =>
          TRANSLATORS.has(name),
        );
        if (translates) checkParameters(node);
      },
      Property(node) {
        const shown = Option.exists(resolvePropertyName(context.sourceCode, node.key), (name) =>
          SHOWN_KEYS.has(name),
        );
        if (shown) check(node.value);
      },
    };
  },
});
