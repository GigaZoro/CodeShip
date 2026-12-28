import { defineRule, type ESTree } from "@oxlint/plugins";

const MODULE = /^(?:node:)?worker_threads$/u;
const message =
  "On Windows a process that one thread starts can inherit the pipes of a process another thread starts at the same moment, and hold its output open. Start processes through the server's ChildProcessSpawner. A thread that starts none is added to this rule's list in vite.config.ts; one that starts some takes a turn from windowsStartTurns for each.";

const isTypeOnly = (parent: ESTree.Node | null): boolean =>
  parent?.type === "TSImportType" ||
  parent?.type === "TSLiteralType" ||
  (parent?.type === "ImportDeclaration" && parent.importKind === "type") ||
  (parent?.type === "ExportNamedDeclaration" && parent.exportKind === "type");

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Allow worker threads only in the listed files, so that no thread starts a process out of turn on Windows.",
    },
  },
  create(context) {
    // Every way to load the module names it, so the name is what this looks for.
    const check = (node: ESTree.Node, name: unknown) => {
      if (typeof name === "string" && MODULE.test(name) && !isTypeOnly(node.parent)) {
        context.report({ node, message });
      }
    };
    return {
      Literal: (node) => check(node, node.value),
      TemplateElement: (node) => check(node, node.value.cooked),
    };
  },
});
