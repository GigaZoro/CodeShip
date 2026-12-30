import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  calleeName,
  resolvePropertyName,
  resolveStringValue,
  testExport,
  unwrapExpression,
} from "../utils.ts";

const BROWSER_TEST_FILE_PATTERN = /\.browser\.test\.tsx?$/u;
const TEST_FUNCTIONS = new Set(["it", "test"]);
const FUNCTIONS = new Set<ESTree.Node["type"]>(["ArrowFunctionExpression", "FunctionExpression"]);
// `editor.commands.focus()`, `editor.view.focus()` and `editor.chain().focus()`.
const EDITOR_FOCUS_OWNERS = new Set(["chain", "commands", "view"]);
const CARET_KEY_PATTERN = /[{[](?:Arrow|End\b|Home\b|Page(?:Down|Up)\b)/u;

const MESSAGE =
  "ProseMirror rewrites the DOM caret 20ms after focus, which can undo a caret key the browser has already handled, so the test fails at random on a slow runner. Focus through a helper that runs that rewrite first, such as `focusAt` in ComposerPromptEditorTiptap.input.browser.test.tsx.";

const isEditorFocus = (sourceCode: SourceCode, node: ESTree.CallExpression): boolean => {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  if (!Option.contains(resolvePropertyName(sourceCode, callee.value.property), "focus")) {
    return false;
  }
  const owner = Option.map(unwrapExpression(callee.value.object), (object) =>
    object.type === "CallExpression" ? object.callee : object,
  );
  return Option.exists(owner, (object) =>
    Option.exists(calleeName(sourceCode, object), (name) => EDITOR_FOCUS_OWNERS.has(name)),
  );
};

const pressesCaretKey = (sourceCode: SourceCode, node: ESTree.CallExpression): boolean => {
  if (!Option.contains(calleeName(sourceCode, node.callee), "keyboard")) return false;
  const keys = unwrapExpression(node.arguments[0]);
  if (Option.isSome(keys) && keys.value.type === "TemplateLiteral") {
    return keys.value.quasis.some((part) => CARET_KEY_PATTERN.test(part.value.raw));
  }
  return Option.exists(resolveStringValue(sourceCode, node.arguments[0]), (text) =>
    CARET_KEY_PATTERN.test(text),
  );
};

// The callback of the `it(...)`, `it.skipIf(...)(...)` or `it.each(...)(...)` around `node`.
const enclosingTest = (sourceCode: SourceCode, node: ESTree.Node): ESTree.Node | undefined => {
  for (let current: ESTree.Node | null = node; current; current = current.parent) {
    const { parent } = current;
    if (
      FUNCTIONS.has(current.type) &&
      parent?.type === "CallExpression" &&
      Option.isSome(testExport(sourceCode, parent.callee, TEST_FUNCTIONS))
    ) {
      return current;
    }
  }
  return undefined;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow focusing a ProseMirror editor directly in a browser test that then presses a caret key.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    if (!BROWSER_TEST_FILE_PATTERN.test(context.filename)) return {};
    const focusCalls = new Map<ESTree.Node, Array<ESTree.CallExpression>>();

    return {
      CallExpression(node) {
        if (isEditorFocus(sourceCode, node)) {
          const test = enclosingTest(sourceCode, node);
          if (test) focusCalls.set(test, [...(focusCalls.get(test) ?? []), node]);
          return;
        }
        if (focusCalls.size === 0 || !pressesCaretKey(sourceCode, node)) return;
        const test = enclosingTest(sourceCode, node);
        if (!test) return;
        for (const focus of focusCalls.get(test) ?? []) {
          context.report({ node: focus.callee, message: MESSAGE });
        }
        focusCalls.delete(test);
      },
    };
  },
});
