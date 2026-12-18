import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const message =
  "Give a child process spawned under a deadline a forceKillAfter. On a timeout the spawner sends SIGTERM and, without it, waits with no limit for the process to exit, so one that ignores SIGTERM holds its caller past the deadline.";

const TIMEOUTS = new Set(["timeout", "timeoutOption", "timeoutOrElse"]);
const FUNCTION_BUILDERS = new Set(["fn", "fnUntraced"]);

type AstNode = ESTree.Node;

const memberOf = (node: unknown, objectName: string, names: ReadonlySet<string>): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") return false;
  const property = getPropertyName(expression.value.property);
  return (
    isIdentifier(unwrapExpression(expression.value.object), objectName) &&
    Option.isSome(property) &&
    names.has(property.value)
  );
};

const isTimeout = (node: unknown): boolean => memberOf(node, "Effect", TIMEOUTS);

const isChildProcessMake = (callee: unknown): boolean =>
  memberOf(callee, "ChildProcess", new Set(["make"]));

/** `Effect.fn("name")` or `Effect.fnUntraced`: whatever is called with the body and its pipeables. */
const isFunctionBuilder = (callee: unknown): boolean => {
  const expression = unwrapExpression(callee);
  if (Option.isNone(expression)) return false;
  if (memberOf(expression.value, "Effect", FUNCTION_BUILDERS)) return true;
  return (
    expression.value.type === "CallExpression" &&
    memberOf(expression.value.callee, "Effect", FUNCTION_BUILDERS)
  );
};

/** `effect.pipe(...)` or `pipe(effect, ...)`. */
const isPipe = (callee: unknown): boolean => {
  const expression = unwrapExpression(callee);
  if (isIdentifier(expression, "pipe")) return true;
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") return false;
  const property = getPropertyName(expression.value.property);
  return Option.isSome(property) && property.value === "pipe";
};

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const containsTimeout = (node: AstNode): boolean => {
  if (isTimeout(node)) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    const children = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (isAstNode(child) && containsTimeout(child)) return true;
    }
  }
  return false;
};

/** Whether a timeout encloses `node`: the data-first call, a later pipe step, or an `Effect.fn` pipeable. */
const runsUnderDeadline = (node: AstNode): boolean => {
  let child: AstNode = node;
  for (let current = node.parent; current; child = current, current = current.parent) {
    if (current.type !== "CallExpression") continue;
    if (current.callee === child) {
      if (isPipe(current.callee) && current.arguments.some(containsTimeout)) return true;
      continue;
    }
    const index = current.arguments.indexOf(child as ESTree.Argument);
    if (index < 0) continue;
    if (isTimeout(current.callee)) return true;
    if (!isPipe(current.callee) && !isFunctionBuilder(current.callee)) continue;
    if (current.arguments.slice(index + 1).some(containsTimeout)) return true;
  }
  return false;
};

/** provider-core's spawnAndCollect gives a command without forceKillAfter its own. */
const isGivenForceKill = (call: ESTree.CallExpression): boolean => {
  const parent = call.parent;
  if (parent?.type !== "CallExpression") return false;
  const callee = unwrapExpression(parent.callee);
  if (isIdentifier(callee, "spawnAndCollect")) return true;
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  return Option.getOrUndefined(getPropertyName(callee.value.property)) === "spawnAndCollect";
};

/** False when the options cannot be read here: a variable, or an object with a spread. */
const lacksForceKill = (call: ESTree.CallExpression): boolean => {
  const [, ...rest] = call.arguments;
  const options = rest.find(
    (argument): argument is ESTree.ObjectExpression => argument.type === "ObjectExpression",
  );
  if (options === undefined) return rest.every((argument) => argument.type === "ArrayExpression");
  if (options.properties.some((property) => property.type === "SpreadElement")) return false;
  return !options.properties.some(
    (property) =>
      property.type === "Property" &&
      Option.getOrUndefined(getPropertyName(property.key)) === "forceKillAfter",
  );
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require forceKillAfter on a ChildProcess.make that runs under Effect.timeout, timeoutOption or timeoutOrElse, so the deadline also bounds stopping the process.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isChildProcessMake(node.callee)) return;
        if (!lacksForceKill(node) || isGivenForceKill(node)) return;
        if (!runsUnderDeadline(node)) return;
        context.report({ node, message });
      },
    };
  },
});
