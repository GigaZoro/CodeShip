import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  calleeName,
  resolveConstAliases,
  resolvePropertyName,
  resolveStringValue,
} from "../utils.ts";

const message =
  "cmd.exe expands %NAME% even inside quotes. Use resolveSpawnCommand for batch files or pass paths through the environment with fixed command text.";

const launchers = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "make"]);

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep dynamic paths and arguments out of cmd /c and shell:true text." },
  },
  create(context) {
    const source = context.sourceCode;
    if (!/\/c\b|\bshell\b/i.test(source.text)) return {};

    const value = (node: unknown) => Option.getOrUndefined(resolveConstAliases(source, node));
    const literal = (node: unknown) => Option.getOrUndefined(resolveStringValue(source, node));
    const property = (object: ESTree.ObjectExpression, name: string) => {
      for (const entry of object.properties) {
        if (
          entry.type === "Property" &&
          Option.contains(resolvePropertyName(source, entry.key), name)
        ) {
          return entry.value;
        }
      }
      return undefined;
    };

    const check = (node: ESTree.Node, command: ESTree.Node, argv: unknown, options: unknown) => {
      const args = value(argv);
      const words = args?.type === "ArrayExpression" ? args.elements : [];
      const executable = literal(command);
      const commandIndex = words.findIndex((word) => literal(word)?.toLowerCase() === "/c");
      if (
        commandIndex >= 0 &&
        (executable === undefined || /(?:^|[\\/])cmd(?:\.exe)?$/i.test(executable)) &&
        words.slice(commandIndex + 1).some((word) => literal(word) === undefined)
      ) {
        context.report({ node, message });
        return;
      }
      const settings = value(options ?? argv);
      if (settings?.type !== "ObjectExpression") return;
      const shell = value(property(settings, "shell"));
      if (shell?.type !== "Literal" || shell.value !== true) return;
      if (
        executable === undefined ||
        (argv !== undefined && options !== undefined && args?.type !== "ArrayExpression") ||
        words.some((word) => literal(word) === undefined)
      ) {
        context.report({ node, message });
      }
    };

    return {
      CallExpression(node) {
        if (!Option.exists(calleeName(source, node.callee), (name) => launchers.has(name))) return;
        const [command, second, third] = node.arguments;
        if (!command || !second) return;
        check(node, command, second, third);
      },
      ObjectExpression(node) {
        const command = property(node, "command");
        if (command) check(node, command, property(node, "args"), node);
      },
      TemplateLiteral(node) {
        const start = node.quasis.findIndex((part) =>
          /\bcmd(?:\.exe)?\s+(?:\/\S+\s+)*\/c\b/i.test(part.value.raw),
        );
        if (
          start >= 0 &&
          node.expressions.slice(start).some((part) => literal(part) === undefined)
        ) {
          context.report({ node, message });
        }
      },
    };
  },
});
