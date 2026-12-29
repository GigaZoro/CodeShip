import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { calleeName, chainRoot, resolvePropertyName, resolveStringValue } from "../utils.ts";

const message =
  "Give this kill() a forceKillAfter. Without it the spawner sends SIGTERM and waits with no limit for the process to exit, whatever forceKillAfter its command has, so one that ignores SIGTERM holds its caller for good. A process that only has to end with its scope needs no kill(): spawn it in that scope, whose close stops it within its command's forceKillAfter.";

/** The steps of Effect whose callback returns a plain value, where kill() is that of a Node process. */
const PLAIN_CALLBACKS = new Set(["sync", "try", "promise", "tryPromise", "callback"]);

/** Whether a call's options are written out here and leave the wait for the process without a limit. */
const isUnbounded = (sourceCode: SourceCode, [options]: ESTree.CallExpression["arguments"]) => {
  if (options === undefined) return true;
  if (options.type !== "ObjectExpression") return false;
  return options.properties.every(
    (property) =>
      property.type === "Property" &&
      !Option.contains(resolvePropertyName(sourceCode, property.key), "forceKillAfter") &&
      // Nothing ignores SIGKILL.
      !Option.contains(resolveStringValue(sourceCode, property.value), "SIGKILL"),
  );
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require forceKillAfter on the kill() of a spawned process's handle, which otherwise waits with no limit for a process that ignores SIGTERM.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    /** Whether the call's result runs as an effect; the kill() of a Node process returns a boolean instead. */
    const isEffect = (call: ESTree.CallExpression): boolean => {
      for (let node = call.parent; node; node = node.parent) {
        switch (node.type) {
          case "YieldExpression":
            return node.delegate;
          case "MemberExpression":
            return Option.contains(calleeName(sourceCode, node), "pipe");
          case "CallExpression":
            return (
              Option.contains(chainRoot(node.callee), "Effect") &&
              !Option.exists(calleeName(sourceCode, node.callee), (name) =>
                PLAIN_CALLBACKS.has(name),
              )
            );
          // What a callback returns belongs to the step it is given to, on its own or as an option.
          case "ArrowFunctionExpression":
          case "ConditionalExpression":
          case "ObjectExpression":
          case "Property":
            continue;
          default:
            return false;
        }
      }
      return false;
    };

    return {
      CallExpression(node) {
        if (
          node.callee.type === "MemberExpression" &&
          Option.contains(calleeName(sourceCode, node.callee), "kill") &&
          isUnbounded(sourceCode, node.arguments) &&
          isEffect(node)
        ) {
          context.report({ node, message });
        }
      },
    };
  },
});
