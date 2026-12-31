import { defineRule, type ESTree } from "@oxlint/plugins";

import {
  deadlineOf,
  isChildProcessMake,
  isEffectTimeout,
  isNamed,
  isSpawnAndCollect,
} from "./require-force-kill-under-deadline.ts";

const message =
  "Give a process its deadline with `timeoutProcess`, `timeoutProcessOption` or `timeoutProcessOrElse` from @t3tools/shared/processDeadline. An Effect timeout drops the answer of a process that ended in time while the event loop was blocked, and a test on the real clock cannot lift it, so a busy machine decides that test's answer. A wait that starts no command keeps its Effect timeout: where this rule reports one, disable it on that line and say why.";

/**
 * Where a process starts: the walk to its deadline ends at a spawnAndCollect around the command, so
 * that call is a start of its own. A command from makeResolvedCommand in packages/shared is one too.
 */
const startsProcess = (callee: unknown): boolean =>
  isChildProcessMake(callee) || isNamed(callee, "makeResolvedCommand") || isSpawnAndCollect(callee);

const readEveryTimeout = (options: ReadonlyArray<unknown>): boolean => {
  const [first] = options;
  return (
    typeof first === "object" &&
    first !== null &&
    "everyTimeout" in first &&
    first.everyTimeout === true
  );
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require the server's shared process deadline instead of an Effect timeout around a process.",
    },
    schema: [
      {
        type: "object",
        properties: {
          everyTimeout: {
            type: "boolean",
            description:
              "Report every Effect timeout, for folders whose waits end in a command that another file starts, which this rule cannot see.",
          },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ everyTimeout: false }],
  },
  create(context) {
    const everyTimeout = readEveryTimeout(context.options);
    const check = (node: ESTree.Node) => {
      if (deadlineOf(context.sourceCode, node) === "effect") context.report({ node, message });
    };
    return {
      CallExpression(node) {
        if (everyTimeout) {
          if (isEffectTimeout(node.callee)) context.report({ node, message });
          return;
        }
        if (startsProcess(node.callee)) check(node);
      },
      TaggedTemplateExpression(node) {
        if (!everyTimeout && isChildProcessMake(node.tag)) check(node);
      },
    };
  },
});
