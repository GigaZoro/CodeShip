import { defineRule, type ESTree } from "@oxlint/plugins";

import { findVariable } from "../utils.ts";

const PRESS_HANDLERS = new Set(["onPress", "onLongPress", "onPressIn", "onPressOut"]);
const PRESSABLE_NAME = /^Touchable|(?:Pressable|Button|TextInput)$/u;
const SIZE_PROPERTY = "((?:min-)?[hw]|size)";
const REM_TARGET_CLASS = new RegExp(`^${SIZE_PROPERTY}-(1[12])$`, "u");
const IOS_ONLY_TARGET_CLASS = new RegExp(`^${SIZE_PROPERTY}-\\[44px\\]$`, "u");
// apps/mobile/metro.config.js sets Uniwind's rem to 14, so one spacing step is 3.5pt, not 4.
const MOBILE_SPACING_STEP = 3.5;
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
        "Size mobile touch targets with the touch spacing token: rem-based 11 and 12 render 38.5 and 42 under the app's 14px rem, and 44px alone is under Android's 48dp.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const iosOnlyFile = /\.ios\.[jt]sx?$/u.test(context.filename);

    const collectStrings = (node: unknown, out: string[], seen: Set<unknown>): void => {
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
        const variable = findVariable(sourceCode.getScope(current), current.name);
        for (const def of variable?.defs ?? []) {
          if (def.node.type !== "VariableDeclarator" || seen.has(def.node)) continue;
          seen.add(def.node);
          collectStrings(def.node.init, out, seen);
        }
        return;
      }
      for (const [key, value] of Object.entries(current)) {
        if (key !== "parent") collectStrings(value, out, seen);
      }
    };

    const problemFor = (token: ClassToken, tokens: readonly ClassToken[]): string | undefined => {
      const rem = REM_TARGET_CLASS.exec(token.utility);
      if (rem !== null) {
        const [, property, step] = rem;
        return `${token.utility} is ${Number(step) * MOBILE_SPACING_STEP}, not ${Number(step) * 4}: mobile rem is 14px. Use ${property}-touch for ${TOUCH_SIZE}, or a point value such as ${property}-[48px].`;
      }
      const iosOnly = IOS_ONLY_TARGET_CLASS.exec(token.utility);
      if (iosOnly === null || iosOnlyFile || token.variants.length > 0) return undefined;
      const [, property] = iosOnly;
      const androidOverride = tokens.some(
        (other) => other.variants.includes("android") && other.utility.startsWith(`${property}-`),
      );
      if (androidOverride) return undefined;
      return `${token.utility} is 44dp on Android, under its 48dp minimum. Use ${property}-touch for ${TOUCH_SIZE}.`;
    };

    return {
      JSXOpeningElement(node) {
        if (!isPressableLike(node)) return;
        for (const attribute of node.attributes) {
          if (attribute.type !== "JSXAttribute" || attribute.name.type !== "JSXIdentifier")
            continue;
          if (attribute.name.name !== "className") continue;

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
            const message = problemFor(token, tokens);
            if (message === undefined) continue;
            reported.add(token.utility);
            context.report({ node: attribute, message });
          }
        }
      },
    };
  },
});
