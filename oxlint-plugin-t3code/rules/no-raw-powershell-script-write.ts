import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { calleeName, getPropertyName, resolveConstValue } from "../utils.ts";

const message =
  "Write a PowerShell script with writePowerShellScript from apps/server/src/process/powerShellScript.ts, which starts it with the UTF-8 BOM. Windows PowerShell 5.1 reads a script without one in the ANSI code page, so a folder or command text outside that page becomes another one.";

const POWERSHELL_SCRIPT = /\.ps1$/i;
const MAX_PATH_DEPTH = 8;

/**
 * Where each call names the file it writes: a write's first argument, a rename's or copy's second,
 * or the property of its options object that the shared atomic writer reads.
 */
const WRITTEN_FILE = new Map<string, number | string>([
  ["writeFile", 0],
  ["writeFileString", 0],
  ["writeFileSync", 0],
  ["appendFile", 0],
  ["appendFileSync", 0],
  ["createWriteStream", 0],
  ["sink", 0],
  ["rename", 1],
  ["renameSync", 1],
  ["copy", 1],
  ["copyFile", 1],
  ["copyFileSync", 1],
  ["cp", 1],
  ["cpSync", 1],
  ["writeFileStringAtomically", "filePath"],
]);

/** `path.join(...)` and `path.resolve(...)` name the file their last segment names. */
const PATH_BUILDERS = new Set(["join", "resolve"]);

/** Whether a path expression, followed through `const` names, ends in a `.ps1` file name. */
const namesPowerShellScript = (sourceCode: SourceCode, node: unknown, depth = 0): boolean => {
  if (depth > MAX_PATH_DEPTH) return false;
  const resolved = resolveConstValue(sourceCode, node);
  if (Option.isNone(resolved)) return false;
  const expression = resolved.value;
  switch (expression.type) {
    case "Literal":
      return typeof expression.value === "string" && POWERSHELL_SCRIPT.test(expression.value);
    case "TemplateLiteral": {
      const tail = expression.quasis.at(-1)?.value.cooked ?? "";
      const last = expression.expressions.at(-1);
      return tail === "" && last !== undefined
        ? namesPowerShellScript(sourceCode, last, depth + 1)
        : POWERSHELL_SCRIPT.test(tail);
    }
    case "BinaryExpression":
      return (
        expression.operator === "+" &&
        namesPowerShellScript(sourceCode, expression.right, depth + 1)
      );
    case "CallExpression": {
      const last = expression.arguments.at(-1);
      return (
        Option.exists(calleeName(sourceCode, expression.callee), (name) =>
          PATH_BUILDERS.has(name),
        ) &&
        last !== undefined &&
        namesPowerShellScript(sourceCode, last, depth + 1)
      );
    }
    default:
      return false;
  }
};

const writtenFile = (sourceCode: SourceCode, call: ESTree.CallExpression, at: number | string) => {
  if (typeof at === "number") return call.arguments[at];
  const options = Option.getOrUndefined(resolveConstValue(sourceCode, call.arguments[0]));
  if (options?.type !== "ObjectExpression") return undefined;
  for (const property of options.properties) {
    if (property.type === "Property" && Option.contains(getPropertyName(property.key), at)) {
      return property.value;
    }
  }
  return undefined;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow writing a .ps1 file other than through writePowerShellScript, which starts it with the UTF-8 BOM Windows PowerShell 5.1 needs.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = calleeName(context.sourceCode, node.callee);
        const at = Option.isSome(name) ? WRITTEN_FILE.get(name.value) : undefined;
        if (at === undefined) return;
        const written = writtenFile(context.sourceCode, node, at);
        if (written !== undefined && namesPowerShellScript(context.sourceCode, written)) {
          context.report({ node: written, message });
        }
      },
    };
  },
});
