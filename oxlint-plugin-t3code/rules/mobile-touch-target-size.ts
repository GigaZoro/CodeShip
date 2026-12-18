import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { findVariable, getPropertyName, unwrapExpression } from "../utils.ts";

const PRESS_HANDLERS = new Set(["onPress", "onLongPress", "onPressIn", "onPressOut"]);
const PRESSABLE_NAME = /^Touchable|(?:Pressable|Button|TextInput)$/u;
const SIZE_PROPERTY = "((?:min-)?[hw]|size)";
const REM_SIZE_CLASS = new RegExp(
  `^${SIZE_PROPERTY}-(?:(\\d+(?:\\.\\d+)?)|\\[(\\d*\\.?\\d+)rem\\])$`,
  "u",
);
const IOS_ONLY_TARGET_CLASS = new RegExp(`^${SIZE_PROPERTY}-\\[44px\\]$`, "u");
const STYLE_SIZE_KEYS = new Set(["minWidth", "minHeight", "width", "height"]);
const IOS_TOUCH_TARGET = 44;
const TOUCH_TARGETS = new Set([IOS_TOUCH_TARGET, 48]);
// Tailwind sizes assume a 16px rem; apps/mobile/metro.config.js sets Uniwind's rem to 14.
const TAILWIND_REM = 16;
const MOBILE_REM = 14;
const TOUCH_SIZE = "a minimum touch target (44pt iOS, 48dp Android)";

interface ClassToken {
  readonly variants: readonly string[];
  readonly utility: string;
}

function elementName(name: ESTree.JSXOpeningElement["name"]): string | undefined {
  if (name.type === "JSXIdentifier") return name.name;
  if (name.type === "JSXMemberExpression") return name.property.name;
  return undefined;
}

function isPressableLike(node: ESTree.JSXOpeningElement): boolean {
  const name = elementName(node.name);
  if (name !== undefined && PRESSABLE_NAME.test(name)) return true;
  return node.attributes.some(
    (attribute) =>
      attribute.type === "JSXAttribute" &&
      attribute.name.type === "JSXIdentifier" &&
      PRESS_HANDLERS.has(attribute.name.name),
  );
}

function parseClassToken(token: string): ClassToken {
  const parts = token.split(":");
  return {
    variants: parts.slice(0, -1),
    utility: (parts.at(-1) ?? "").replace(/^!|!$/gu, ""),
  };
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Size mobile touch targets with the touch spacing token or MOBILE_MIN_TOUCH_TARGET: rem sizes meant as 44 and 48 render 38.5 and 42 under the app's 14px rem, and 44 alone, as a class or a style, is under Android's 48dp.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const iosOnlyFile = /\.ios\.[jt]sx?$/u.test(context.filename);

    // `seen` holds the declarators on the current path, so a self-referencing variable ends.
    const declarators = (node: ESTree.Node, name: string, seen: ReadonlySet<unknown>) =>
      (findVariable(sourceCode.getScope(node), name)?.defs ?? []).flatMap((def) =>
        def.node.type === "VariableDeclarator" && !seen.has(def.node) ? [def.node] : [],
      );

    const collectStrings = (node: unknown, out: string[], seen: ReadonlySet<unknown>): void => {
      if (Array.isArray(node)) {
        for (const child of node) collectStrings(child, out, seen);
        return;
      }
      if (typeof node !== "object" || node === null || !("type" in node)) return;
      const current = node as ESTree.Node;
      if (current.type === "Literal") {
        if (typeof current.value === "string") out.push(current.value);
        return;
      }
      if (current.type === "TemplateElement") {
        out.push(current.value.cooked ?? current.value.raw);
        return;
      }
      if (
        current.type === "MemberExpression" ||
        current.type === "JSXElement" ||
        current.type === "JSXFragment"
      ) {
        return;
      }
      if (current.type === "Identifier") {
        for (const declarator of declarators(current, current.name, seen)) {
          collectStrings(declarator.init, out, new Set([...seen, declarator]));
        }
        return;
      }
      for (const [key, value] of Object.entries(current)) {
        if (key !== "parent") collectStrings(value, out, seen);
      }
    };

    const collectStyleObjects = (
      node: unknown,
      out: ESTree.ObjectExpression[],
      seen: ReadonlySet<unknown>,
    ): void => {
      const expression = Option.getOrUndefined(unwrapExpression(node));
      if (expression === undefined) return;
      switch (expression.type) {
        case "JSXExpressionContainer":
          collectStyleObjects(expression.expression, out, seen);
          return;
        case "ObjectExpression":
          out.push(expression);
          return;
        case "ArrayExpression":
          for (const element of expression.elements) collectStyleObjects(element, out, seen);
          return;
        case "ConditionalExpression":
          collectStyleObjects(expression.consequent, out, seen);
          collectStyleObjects(expression.alternate, out, seen);
          return;
        case "LogicalExpression":
          collectStyleObjects(expression.left, out, seen);
          collectStyleObjects(expression.right, out, seen);
          return;
        case "ArrowFunctionExpression":
          if (expression.body.type !== "BlockStatement")
            collectStyleObjects(expression.body, out, seen);
          return;
        case "Identifier":
          for (const declarator of declarators(expression, expression.name, seen)) {
            collectStyleObjects(declarator.init, out, new Set([...seen, declarator]));
          }
          return;
        case "CallExpression": {
          const callee = Option.getOrUndefined(unwrapExpression(expression.callee));
          if (
            callee?.type === "MemberExpression" &&
            Option.getOrUndefined(getPropertyName(callee.property)) === "create"
          ) {
            collectStyleObjects(expression.arguments[0], out, seen);
          }
          return;
        }
        case "MemberExpression": {
          const name = Option.getOrUndefined(getPropertyName(expression.property));
          if (name === undefined) return;
          const sheets: ESTree.ObjectExpression[] = [];
          collectStyleObjects(expression.object, sheets, seen);
          for (const sheet of sheets) {
            for (const property of sheet.properties) {
              if (
                property.type === "Property" &&
                Option.getOrUndefined(getPropertyName(property.key)) === name
              ) {
                collectStyleObjects(property.value, out, seen);
              }
            }
          }
          return;
        }
        default:
          return;
      }
    };

    const classProblem = (token: ClassToken, tokens: readonly ClassToken[]): string | undefined => {
      const rem = REM_SIZE_CLASS.exec(token.utility);
      if (rem !== null) {
        const [, property, step, arbitraryRem] = rem;
        const rems = step !== undefined ? Number(step) / 4 : Number(arbitraryRem);
        if (!TOUCH_TARGETS.has(rems * TAILWIND_REM)) return undefined;
        return `${token.utility} is ${rems * MOBILE_REM}, not ${rems * TAILWIND_REM}: mobile rem is 14px. Use ${property}-touch for ${TOUCH_SIZE}, or a point value such as ${property}-[48px].`;
      }
      const iosOnly = IOS_ONLY_TARGET_CLASS.exec(token.utility);
      if (iosOnly === null || iosOnlyFile || token.variants.length > 0) return undefined;
      const [, property] = iosOnly;
      const androidOverride = tokens.some(
        (other) =>
          other.variants.includes("android") &&
          (other.utility === `${property}-touch` || other.utility === `${property}-[48px]`),
      );
      if (androidOverride) return undefined;
      return `${token.utility} is 44dp on Android, under its 48dp minimum. Use ${property}-touch for ${TOUCH_SIZE}.`;
    };

    const reportClassName = (attribute: ESTree.JSXAttribute) => {
      const strings: string[] = [];
      collectStrings(attribute.value, strings, new Set());
      const tokens = strings
        .join(" ")
        .split(/\s+/u)
        .filter((token) => token.length > 0)
        .map(parseClassToken);
      const reported = new Set<string>();
      for (const token of tokens) {
        if (reported.has(token.utility)) continue;
        const message = classProblem(token, tokens);
        if (message === undefined) continue;
        reported.add(token.utility);
        context.report({ node: attribute, message });
      }
    };

    const reportStyle = (attribute: ESTree.JSXAttribute) => {
      if (iosOnlyFile) return;
      const objects: ESTree.ObjectExpression[] = [];
      collectStyleObjects(attribute.value, objects, new Set());
      const reported = new Set<unknown>();
      for (const object of objects) {
        for (const property of object.properties) {
          if (property.type !== "Property" || reported.has(property)) continue;
          const key = Option.getOrUndefined(getPropertyName(property.key));
          const value = Option.getOrUndefined(unwrapExpression(property.value));
          if (key === undefined || !STYLE_SIZE_KEYS.has(key)) continue;
          if (value?.type !== "Literal" || value.value !== IOS_TOUCH_TARGET) continue;
          reported.add(property);
          context.report({
            node: property,
            message: `${key}: 44 is 44dp on Android, under its 48dp minimum. Use MOBILE_MIN_TOUCH_TARGET from src/lib/designTokens.ts for ${TOUCH_SIZE}.`,
          });
        }
      }
    };

    return {
      JSXOpeningElement(node) {
        if (!isPressableLike(node)) return;
        for (const attribute of node.attributes) {
          if (attribute.type !== "JSXAttribute" || attribute.name.type !== "JSXIdentifier")
            continue;
          if (attribute.name.name === "className") reportClassName(attribute);
          else if (attribute.name.name === "style") reportStyle(attribute);
        }
      },
    };
  },
});
