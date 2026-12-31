import { defineRule, type ESTree, type SourceCode, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { findVariable, getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const message =
  "Give a child process spawned under a deadline a forceKillAfter. On a timeout the spawner sends SIGTERM and, without it, waits with no limit for the process to exit, so one that ignores SIGTERM holds its caller past the deadline.";

const TIMEOUTS = new Set(["timeout", "timeoutOption", "timeoutOrElse"]);
/** The server's own steps for a process deadline, from @t3tools/shared/processDeadline. */
const SHARED_TIMEOUTS = ["timeoutProcess", "timeoutProcessOption", "timeoutProcessOrElse"];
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

/** Whether a deadline is one of the server's shared steps or an Effect timeout. */
type Deadline = "shared" | "effect";

export const isEffectTimeout = (callee: unknown): boolean => memberOf(callee, "Effect", TIMEOUTS);

const timeoutOf = (node: unknown): Deadline | undefined => {
  if (isEffectTimeout(node)) return "effect";
  return SHARED_TIMEOUTS.some((name) => isNamed(node, name)) ? "shared" : undefined;
};

/** The Effect timeout wins, so no shared deadline elsewhere hides it. */
const anyDeadline = (found: ReadonlyArray<Deadline | undefined>): Deadline | undefined =>
  found.find((deadline) => deadline === "effect") ?? found.find((deadline) => deadline);

const memberNamed = (node: unknown, name: string): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") return false;
  return Option.getOrUndefined(getPropertyName(expression.value.property)) === name;
};

/** `name` itself or a member of that name, such as one of a module's namespace import. */
export const isNamed = (node: unknown, name: string): boolean =>
  isIdentifier(unwrapExpression(node), name) || memberNamed(node, name);

/** The members of a spawned process that wait for it to end. */
const HANDLE_WAITS = new Set(["exitCode", "stdout", "stderr", "all", "kill"]);

/**
 * What the walk to the deadline holds: a `command`, or the effect that starts it and gives the running process; that
 * running `process`; an effect whose `wait` ends with the process; or something the `ended` process gave back.
 */
type Held = "command" | "process" | "wait" | "ended";

/** The steps that give on the running process an effect gives them. Others are taken to wait for its end. */
const KEEPS_PROCESS =
  /^(?:acquireRelease|annotate|catch|ensuring|interruptible|mapError|on[A-Z]|orDie|orElse|provide|retry|runPromise|tap|uninterruptible|with)/;

/** The name a call or a step goes by: `tap` for `tap`, `Effect.tap` and `Effect.tap(log)`. */
const nameOf = (node: unknown): string => {
  const expression = Option.getOrUndefined(unwrapExpression(node));
  if (expression?.type === "CallExpression") return nameOf(expression.callee);
  if (expression?.type === "Identifier") return expression.name;
  if (expression?.type !== "MemberExpression") return "";
  return Option.getOrElse(getPropertyName(expression.property), () => "");
};

const heldAfter = (held: Held, step: unknown): Held => {
  const name = nameOf(step);
  if (name === "spawn") return "command";
  return held === "command" && KEEPS_PROCESS.test(name) ? "command" : "wait";
};

export const isChildProcessMake = (callee: unknown): boolean =>
  memberOf(callee, "ChildProcess", MAKE);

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
const isPipe = (callee: unknown): boolean => isNamed(callee, "pipe");

/**
 * A step that times out the effect it is given; a timeout inside a callback of another step times out something else.
 * A step or a helper that another name stands for is not followed.
 */
const timeoutStepOf = (node: unknown): Deadline | undefined => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return undefined;
  const step = expression.value;
  if (step.type === "ArrowFunctionExpression") {
    return step.body.type === "BlockStatement" ? undefined : timeoutStepOf(step.body);
  }
  if (step.type === "ConditionalExpression") {
    return anyDeadline([timeoutStepOf(step.consequent), timeoutStepOf(step.alternate)]);
  }
  if (step.type === "LogicalExpression") {
    return anyDeadline([timeoutStepOf(step.left), timeoutStepOf(step.right)]);
  }
  if (step.type !== "CallExpression") return undefined;
  return isPipe(step.callee) ? firstStep(step.arguments) : timeoutOf(step.callee);
};

/** The first deadline of a pipe is the one that ends the process. */
const firstStep = (steps: ReadonlyArray<unknown>): Deadline | undefined =>
  steps.map(timeoutStepOf).find((deadline) => deadline);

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

const readUnderDeadline = (
  sourceCode: SourceCode,
  variables: ReadonlyArray<Variable>,
  seen: Set<AstNode>,
  held: Held,
): Deadline | undefined =>
  anyDeadline(
    variables.flatMap((variable) =>
      variable.references.map((reference) =>
        reference.isRead() ? deadlineOf(sourceCode, reference.identifier, seen, held) : undefined,
      ),
    ),
  );

const calledUnderDeadline = (
  sourceCode: SourceCode,
  declaration: ESTree.VariableDeclarator | ESTree.Function,
  seen: Set<AstNode>,
): Deadline | undefined => {
  if (seen.has(declaration)) return undefined;
  seen.add(declaration);
  return anyDeadline(
    sourceCode.getDeclaredVariables(declaration).flatMap((variable) =>
      variable.references.map(({ identifier }) => {
        const call = identifier.parent;
        return call?.type === "CallExpression" && call.callee === identifier
          ? deadlineOf(sourceCode, call, seen, "wait")
          : undefined;
      }),
    ),
  );
};

/** provider-core's spawnAndCollect gives a command without forceKillAfter its own. */
export const isSpawnAndCollect = (callee: unknown): boolean => isNamed(callee, "spawnAndCollect");

/**
 * The timeout that encloses `node`, if one does: data-first, a later pipe step, or an `Effect.fn` pipeable. A function runs where
 * it is called; a variable is followed to its reads. A timed wait on a running process ends the scope that stops it.
 * What an ended process gave back has none to stop, so only a deadline around the whole function still covers it.
 */
export const deadlineOf = (
  sourceCode: SourceCode,
  node: AstNode,
  seen: Set<AstNode> = new Set(),
  start: Held = isSpawnAndCollect(node.type === "CallExpression" && node.callee)
    ? "wait"
    : "command",
): Deadline | undefined => {
  let child: AstNode = node;
  let held = start;
  for (let current = node.parent; current; child = current, current = current.parent) {
    if (isFunction(child) || isBuiltFunction(child)) {
      if (current.type === "VariableDeclarator" && current.init === child) {
        return calledUnderDeadline(sourceCode, current, seen);
      }
      if (current.type !== "CallExpression") return undefined;
      if (current.callee !== child && !current.arguments.includes(child as ESTree.Argument)) {
        return undefined;
      }
      held = "wait";
    }
    if (current.type === "FunctionDeclaration")
      return calledUnderDeadline(sourceCode, current, seen);
    if (current.type === "YieldExpression" || current.type === "AwaitExpression") {
      held = held === "command" ? "process" : "ended";
      continue;
    }
    if (held === "ended") continue;
    if (current.type === "MemberExpression" && current.object === child) {
      if (memberNamed(current, "pipe")) continue;
      // Reading a property such as `command.args` does not run the command.
      if (held !== "process") return undefined;
      held = HANDLE_WAITS.has(nameOf(current)) ? "wait" : "ended";
      continue;
    }
    if (current.type === "VariableDeclarator" || current.type === "AssignmentExpression") {
      const variables = heldIn(sourceCode, current, child);
      if (variables.length === 0) continue;
      if (seen.has(current)) {
        if (held === "process") continue;
        return undefined;
      }
      seen.add(current);
      const read = readUnderDeadline(sourceCode, variables, seen, held);
      // Stored, the command or effect runs only where the variable is read.
      if (held !== "process") return read;
      // The process runs here, and a timeout on waiting for it leaves its scope to stop it. One shared
      // wait does not cover the rest of the step, so an Effect timeout around the step still counts.
      if (read === "shared") return deadlineOf(sourceCode, current, seen, "ended") ?? read;
      if (read) return read;
      continue;
    }
    if (current.type !== "CallExpression") continue;
    if (current.callee === child && !isPipe(child)) continue;
    // -1 for `effect.pipe(...)`, where every argument is a later step.
    const index = current.arguments.indexOf(child as ESTree.Argument);
    if (isPipe(current.callee) || isFunctionBuilder(current.callee)) {
      const later = current.arguments.slice(index + 1);
      const deadline = firstStep(later);
      if (deadline) return deadline;
      held = later.reduce(heldAfter, held);
      continue;
    }
    if (index < 0) continue;
    if (isSpawnAndCollect(current.callee)) return undefined;
    const enclosing = timeoutOf(current.callee);
    if (enclosing) return enclosing;
    held = heldAfter(held, current.callee);
  }
  return undefined;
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
        "Require forceKillAfter on a ChildProcess.make that runs under Effect.timeout, timeoutOption or timeoutOrElse, or the server's own process deadline, so the deadline also bounds stopping the process.",
    },
  },
  create(context) {
    const report = (node: AstNode) => {
      if (deadlineOf(context.sourceCode, node) === undefined) return;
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
