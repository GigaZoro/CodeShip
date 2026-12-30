import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  calleeName,
  chainRoot,
  isExpressionWrapper,
  resolvePropertyName,
  resolveStringValue,
  runningFunction,
} from "../utils.ts";

const message =
  "Give this kill() a forceKillAfter. Without it the spawner sends SIGTERM and waits with no limit for the process to exit, whatever forceKillAfter its command has, so one that ignores SIGTERM holds its caller for good. A process that only has to end with its scope needs no kill(): spawn it in that scope, whose close stops it within its command's forceKillAfter.";

/** The modules whose functions run the effects they are given. */
const EFFECT_MODULES = new Set(["Effect", "Scope", "Stream"]);

/** Their functions whose last argument is a plain value, where kill() is that of a Node process. */
const PLAIN_VALUE_STEPS = new Set(["as", "die", "fail", "succeed", "succeedSome"]);

/** Their functions whose callbacks return a plain value, where kill() is that of a Node process. */
const PLAIN_CALLBACK_STEPS = new Set([
  "failSync",
  "filterMap",
  "filterMapOrFail",
  "filterOrFail",
  "let",
  "map",
  "mapBoth",
  "mapBothEager",
  "mapEager",
  "mapError",
  "mapErrorEager",
  "match",
  "matchCause",
  "matchCauseEager",
  "matchEager",
  "orElseSucceed",
  "promise",
  "sync",
  "try",
  "tryPromise",
  "withFiberSucceed",
  "zipWith",
]);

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
      let value: ESTree.Node = call;
      let isInCallback = false;
      let node: ESTree.Node | null = call.parent;
      for (; node; value = node, node = node.parent) {
        if (isExpressionWrapper(node)) continue;
        switch (node.type) {
          case "YieldExpression":
            return node.delegate;
          case "MemberExpression":
            return Option.contains(calleeName(sourceCode, node), "pipe");
          case "CallExpression": {
            const isLast = value === node.arguments.at(-1);
            const isPlain = (name: string) =>
              isInCallback ? PLAIN_CALLBACK_STEPS.has(name) : isLast && PLAIN_VALUE_STEPS.has(name);
            return (
              Option.exists(chainRoot(node.callee), (name) => EFFECT_MODULES.has(name)) &&
              !Option.exists(calleeName(sourceCode, node.callee), isPlain)
            );
          }
          // What a callback returns belongs to the step it is given to, on its own or as an option.
          case "ReturnStatement":
            node = runningFunction(node);
            // A generator only hands the effect on.
            if ("generator" in node && node.generator) return false;
            isInCallback = true;
            continue;
          case "ArrowFunctionExpression":
            isInCallback = true;
            continue;
          case "ConditionalExpression":
            if (value === node.test) return false;
            continue;
          case "LogicalExpression":
            // An effect is truthy, so before && it is only ever a condition.
            if (node.operator === "&&" && value === node.left) return false;
            continue;
          case "ArrayExpression":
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
