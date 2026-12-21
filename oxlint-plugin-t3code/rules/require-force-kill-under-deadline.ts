import { defineRule, type ESTree, type SourceCode, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { findVariable, getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const message =
  "Give a child process spawned under a deadline a forceKillAfter. On a timeout the spawner sends SIGTERM and, without it, waits with no limit for the process to exit, so one that ignores SIGTERM holds its caller past the deadline.";

const TIMEOUTS = new Set(["timeout", "timeoutOption", "timeoutOrElse"]);
const FUNCTION_BUILDERS = new Set(["fn", "fnUntraced"]);
const MAKE = new Set(["make"]);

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

const memberNamed = (node: unknown, name: string): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") return false;
  return Option.getOrUndefined(getPropertyName(expression.value.property)) === name;
};

/** The members of a spawned process that wait for it to end. */
const HANDLE_WAITS = new Set(["exitCode", "stdout", "stderr", "all", "kill"]);

const isChildProcessMake = (callee: unknown): boolean => memberOf(callee, "ChildProcess", MAKE);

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
const isPipe = (callee: unknown): boolean =>
  isIdentifier(unwrapExpression(callee), "pipe") || memberNamed(callee, "pipe");

/** A step that times out the effect it is given; a timeout inside a callback of another step times out something else. */
const isTimeoutStep = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const step = expression.value;
  if (step.type === "ArrowFunctionExpression") {
    return step.body.type !== "BlockStatement" && isTimeoutStep(step.body);
  }
  if (step.type === "ConditionalExpression") {
    return isTimeoutStep(step.consequent) || isTimeoutStep(step.alternate);
  }
  if (step.type === "LogicalExpression")
    return isTimeoutStep(step.left) || isTimeoutStep(step.right);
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
    return node.init === value && node.id.type === "Identifier"
      ? sourceCode.getDeclaredVariables(node)
      : [];
  }
  if (node.right !== value || node.left.type !== "Identifier") return [];
  const variable = findVariable(sourceCode.getScope(node), node.left.name);
  return variable === undefined ? [] : [variable];
};

/** With `handle`, the variable holds a spawned process, which a timeout reaches through its members such as exitCode. */
const readUnderDeadline = (
  sourceCode: SourceCode,
  variables: ReadonlyArray<Variable>,
  seen: Set<AstNode>,
  handle: boolean,
): boolean =>
  variables.some((variable) =>
    variable.references.some((reference) => {
      if (!reference.isRead()) return false;
      if (!handle) return runsUnderDeadline(sourceCode, reference.identifier, seen);
      const member = reference.identifier.parent;
      return (
        member?.type === "MemberExpression" &&
        member.object === reference.identifier &&
        HANDLE_WAITS.has(Option.getOrElse(getPropertyName(member.property), () => "")) &&
        runsUnderDeadline(sourceCode, member, seen)
      );
    }),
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
const isSpawnAndCollect = (callee: unknown): boolean =>
  isIdentifier(unwrapExpression(callee), "spawnAndCollect") ||
  memberNamed(callee, "spawnAndCollect");

/**
 * Whether a timeout encloses `node`: data-first, a later pipe step, or an `Effect.fn` pipeable. A function runs where
 * it is called; a variable holding the command or an effect that runs it is followed to its reads. A `yield*` result
 * is followed only if it is a spawned process, to its members: a timed wait on one ends the scope that stops it.
 */
const runsUnderDeadline = (sourceCode: SourceCode, node: AstNode, seen: Set<AstNode>): boolean => {
  let child: AstNode = node;
  let yielded = false;
  let spawned = false;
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
      spawned = false;
    }
    if (current.type === "FunctionDeclaration")
      return calledUnderDeadline(sourceCode, current, seen);
    if (current.type === "YieldExpression" || current.type === "AwaitExpression") yielded = true;
    if (current.type === "MemberExpression" && current.object === child) {
      // Reading a property such as `command.args` does not run the command.
      if (!memberNamed(current, "pipe")) return false;
      continue;
    }
    if (current.type === "VariableDeclarator" || current.type === "AssignmentExpression") {
      const variables = heldIn(sourceCode, current, child);
      if (variables.length === 0 || (yielded && !spawned)) continue;
      if (seen.has(current)) {
        if (yielded) continue;
        return false;
      }
      seen.add(current);
      // Stored, the command or effect runs only where the variable is read.
      if (!yielded) return readUnderDeadline(sourceCode, variables, seen, false);
      // The process runs here, and a timeout on waiting for it leaves its scope to stop it.
      if (readUnderDeadline(sourceCode, variables, seen, true)) return true;
      continue;
    }
    if (current.type !== "CallExpression") continue;
    if (current.callee === child) {
      if (isPipe(current.callee) && current.arguments.some(isTimeoutStep)) return true;
      continue;
    }
    const index = current.arguments.indexOf(child as ESTree.Argument);
    if (index < 0) continue;
    if (isSpawnAndCollect(current.callee)) return false;
    if (memberNamed(current.callee, "spawn")) spawned = true;
    if (isTimeout(current.callee)) return true;
    if (!isPipe(current.callee) && !isFunctionBuilder(current.callee)) continue;
    if (current.arguments.slice(index + 1).some(isTimeoutStep)) return true;
  }
  return false;
};

type Presence = "set" | "unset" | "unknown";

/** Whether options set forceKillAfter; a spread of anything but object literals cannot be read here. */
const forceKillIn = (node: unknown): Presence => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return "unknown";
  const value = expression.value;
  if (value.type === "ConditionalExpression") {
    const branches = [forceKillIn(value.consequent), forceKillIn(value.alternate)];
    if (branches.includes("unknown")) return "unknown";
    return branches.every((branch) => branch === "set") ? "set" : "unset";
  }
  // `condition && { ... }` spreads nothing when the condition is false.
  if (value.type === "LogicalExpression" && value.operator === "&&") {
    return forceKillIn(value.right) === "unknown" ? "unknown" : "unset";
  }
  if (value.type !== "ObjectExpression") return "unknown";
  const found = value.properties.map((property): Presence => {
    if (property.type === "SpreadElement") return forceKillIn(property.argument);
    return Option.getOrUndefined(getPropertyName(property.key)) === "forceKillAfter"
      ? "set"
      : "unset";
  });
  if (found.includes("set")) return "set";
  return found.includes("unknown") ? "unknown" : "unset";
};

/** False when the options cannot be read here, such as a variable. */
const lacksForceKill = (call: ESTree.CallExpression): boolean => {
  // The template form takes only its options: ChildProcess.make({ ... })`command`.
  const isTemplateTag =
    call.parent?.type === "TaggedTemplateExpression" && call.parent.tag === call;
  const candidates = isTemplateTag ? call.arguments : call.arguments.slice(1);
  // make(command, args, options) or make(command, options); a lone variable may be either.
  const options =
    candidates.length > 1
      ? candidates.at(-1)
      : candidates.find((argument) => argument.type !== "ArrayExpression");
  return options === undefined || forceKillIn(options) === "unset";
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
