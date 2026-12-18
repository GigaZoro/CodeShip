import { defineRule, type ESTree, type SourceCode, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { findVariable, getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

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

/** A step that times out the effect it is given; a timeout inside a callback of another step times out something else. */
const isTimeoutStep = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const step = expression.value;
  if (step.type === "ArrowFunctionExpression") {
    return step.body.type !== "BlockStatement" && isTimeoutStep(step.body);
  }
  if (step.type !== "CallExpression") return false;
  return isTimeout(step.callee) || (isPipe(step.callee) && step.arguments.some(isTimeoutStep));
};

const isFunction = (node: AstNode): boolean =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

/** `Effect.fn("name")(body, ...)` or `Effect.fnUntraced(body)`: a function, which runs where it is called. */
const isBuiltFunction = (node: AstNode): boolean =>
  node.type === "CallExpression" && isFunctionBuilder(node.callee);

/** The variable that `const name = value` or `name = value` stores `value` in. */
const heldIn = (
  sourceCode: SourceCode,
  node: ESTree.VariableDeclarator | ESTree.AssignmentExpression,
  value: AstNode,
): ReadonlyArray<Variable> => {
  if (node.type === "VariableDeclarator") {
    return node.init === value ? sourceCode.getDeclaredVariables(node) : [];
  }
  if (node.right !== value || node.left.type !== "Identifier") return [];
  const variable = findVariable(sourceCode.getScope(node), node.left.name);
  return variable === undefined ? [] : [variable];
};

const readUnderDeadline = (
  sourceCode: SourceCode,
  variables: ReadonlyArray<Variable>,
  seen: Set<AstNode>,
): boolean =>
  variables.some((variable) =>
    variable.references.some(
      (reference) =>
        reference.isRead() && runsUnderDeadline(sourceCode, reference.identifier, seen),
    ),
  );

const calledUnderDeadline = (
  sourceCode: SourceCode,
  declaration: ESTree.VariableDeclarator | ESTree.Function,
  seen: Set<AstNode>,
): boolean => {
  if (seen.has(declaration)) return false;
  seen.add(declaration);
  return sourceCode.getDeclaredVariables(declaration).some((variable) =>
    variable.references.some(({ identifier }) => {
      const call = identifier.parent;
      return (
        call?.type === "CallExpression" &&
        call.callee === identifier &&
        runsUnderDeadline(sourceCode, call, seen)
      );
    }),
  );
};

/** provider-core's spawnAndCollect gives a command without forceKillAfter its own. */
const isSpawnAndCollect = (callee: unknown): boolean => {
  const expression = unwrapExpression(callee);
  if (isIdentifier(expression, "spawnAndCollect")) return true;
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") return false;
  return Option.getOrUndefined(getPropertyName(expression.value.property)) === "spawnAndCollect";
};

/**
 * Whether a timeout encloses `node`: the data-first call, a later pipe step, or an `Effect.fn` pipeable. A function
 * runs where it is called, so the walk leaves one only as a callback or through the calls of the name that holds it.
 * A variable that holds the command, or an effect that runs it, is followed to every read of it in this file; one that
 * holds what a `yield*` gave back holds a result, whose deadline does not reach the process.
 */
const runsUnderDeadline = (sourceCode: SourceCode, node: AstNode, seen: Set<AstNode>): boolean => {
  let child: AstNode = node;
  let yielded = false;
  for (let current = node.parent; current; child = current, current = current.parent) {
    if (isFunction(child) || isBuiltFunction(child)) {
      if (current.type === "VariableDeclarator" && current.init === child) {
        return calledUnderDeadline(sourceCode, current, seen);
      }
      if (current.type !== "CallExpression") return false;
      if (current.callee !== child && !current.arguments.includes(child as ESTree.Argument)) {
        return false;
      }
      yielded = false;
    }
    if (current.type === "FunctionDeclaration")
      return calledUnderDeadline(sourceCode, current, seen);
    if (current.type === "YieldExpression" || current.type === "AwaitExpression") yielded = true;
    if (current.type === "MemberExpression" && current.object === child) {
      // Reading a property such as `command.args` does not run the command.
      if (Option.getOrUndefined(getPropertyName(current.property)) !== "pipe") return false;
      continue;
    }
    if (
      !yielded &&
      (current.type === "VariableDeclarator" || current.type === "AssignmentExpression")
    ) {
      const variables = heldIn(sourceCode, current, child);
      if (variables.length === 0) continue;
      // Stored, the command or effect runs only where the variable is read.
      if (seen.has(current)) return false;
      seen.add(current);
      return readUnderDeadline(sourceCode, variables, seen);
    }
    if (current.type !== "CallExpression") continue;
    if (current.callee === child) {
      if (isPipe(current.callee) && current.arguments.some(isTimeoutStep)) return true;
      continue;
    }
    const index = current.arguments.indexOf(child as ESTree.Argument);
    if (index < 0) continue;
    if (isSpawnAndCollect(current.callee)) return false;
    if (isTimeout(current.callee)) return true;
    if (!isPipe(current.callee) && !isFunctionBuilder(current.callee)) continue;
    if (current.arguments.slice(index + 1).some(isTimeoutStep)) return true;
  }
  return false;
};

/** False when the options cannot be read here: a variable, or an object with a spread. */
const lacksForceKill = (call: ESTree.CallExpression): boolean => {
  // The template form takes only its options: ChildProcess.make({ ... })`command`.
  const isTemplateTag =
    call.parent?.type === "TaggedTemplateExpression" && call.parent.tag === call;
  const candidates = isTemplateTag ? call.arguments : call.arguments.slice(1);
  const options = candidates.find(
    (argument): argument is ESTree.ObjectExpression => argument.type === "ObjectExpression",
  );
  if (options === undefined) {
    return candidates.every((argument) => argument.type === "ArrayExpression");
  }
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
    const report = (node: AstNode) => {
      if (!runsUnderDeadline(context.sourceCode, node, new Set())) return;
      context.report({ node, message });
    };
    return {
      CallExpression(node) {
        if (isChildProcessMake(node.callee) && lacksForceKill(node)) report(node);
      },
      TaggedTemplateExpression(node) {
        if (isChildProcessMake(node.tag)) report(node);
      },
    };
  },
});
