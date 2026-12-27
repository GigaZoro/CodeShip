import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { isIdentifier, resolvePropertyName, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const COUNTER_OPERATORS = new Set(["<", "<=", ">", ">="]);
const TIMERS = new Set(["setImmediate", "setTimeout"]);
const GROWING_COUNTS = ["length", "size"];
const MESSAGE =
  "Polling loop in a test. Spinning on `yieldNow`/`sleep`/`TestClock.adjust` is scheduler- and load-dependent. Await the `Deferred`, `Queue.take`, `Stream` element, `drain()`, or `expect.poll` that marks the milestone.";

type LoopNode = ESTree.ForStatement | ESTree.WhileStatement | ESTree.DoWhileStatement;

const isNode = (value: unknown): value is ESTree.Node =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

// Visits `node` and its descendants, skipping nested functions: a wait or exit
// inside a callback runs on the callback's schedule, not the loop's.
const someDescendant = (node: unknown, match: (node: ESTree.Node) => boolean): boolean => {
  if (Array.isArray(node)) return node.some((child) => someDescendant(child, match));
  if (!isNode(node)) return false;
  if (match(node)) return true;
  if (FUNCTIONS.has(node.type)) return false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (someDescendant(value, match)) return true;
  }
  return false;
};

const memberName = (
  sourceCode: SourceCode,
  node: unknown,
): Option.Option<readonly [string, string]> => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") {
    return Option.none();
  }
  const object = unwrapExpression(expression.value.object);
  const property = resolvePropertyName(sourceCode, expression.value.property);
  if (Option.isNone(object) || object.value.type !== "Identifier" || Option.isNone(property)) {
    return Option.none();
  }
  return Option.some([object.value.name, property.value] as const);
};

const isMember = (
  sourceCode: SourceCode,
  node: unknown,
  object: string,
  property: string,
): boolean =>
  Option.match(memberName(sourceCode, node), {
    onNone: () => false,
    onSome: ([name, key]) => name === object && key === property,
  });

const isTimerReference = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  return (
    Option.isSome(expression) &&
    expression.value.type === "Identifier" &&
    TIMERS.has(expression.value.name)
  );
};

// `Promise.resolve()`, or a `new Promise` whose executor schedules a timer.
const isTickPromise = (sourceCode: SourceCode, node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const value = expression.value;
  if (value.type === "CallExpression")
    return isMember(sourceCode, value.callee, "Promise", "resolve");
  if (value.type !== "NewExpression" || !isIdentifier(Option.some(value.callee), "Promise")) {
    return false;
  }
  const [executor] = value.arguments;
  if (isTimerReference(executor)) return true;
  if (!isNode(executor) || !FUNCTIONS.has(executor.type)) return false;
  return someDescendant(
    (executor as ESTree.ArrowFunctionExpression).body,
    (child) => child.type === "CallExpression" && isTimerReference(child.callee),
  );
};

const thunkReturnsTick = (sourceCode: SourceCode, node: unknown): boolean => {
  if (!isNode(node) || node.type !== "ArrowFunctionExpression") return false;
  const body = node.body;
  if (body.type !== "BlockStatement") return isTickPromise(sourceCode, body);
  const last = body.body.at(-1);
  return last?.type === "ReturnStatement" && isTickPromise(sourceCode, last.argument);
};

const isWait = (sourceCode: SourceCode, node: ESTree.Node): boolean => {
  if (node.type === "MemberExpression") return isMember(sourceCode, node, "Effect", "yieldNow");
  if (node.type === "AwaitExpression") return isTickPromise(sourceCode, node.argument);
  if (node.type === "NewExpression") return isTickPromise(sourceCode, node);
  if (node.type !== "CallExpression") return false;
  if (isMember(sourceCode, node.callee, "Effect", "sleep")) return true;
  if (isIdentifier(unwrapExpression(node.callee), "setImmediate")) return true;
  if (isMember(sourceCode, node.callee, "Effect", "promise"))
    return thunkReturnsTick(sourceCode, node.arguments[0]);
  return false;
};

const isClockMove = (sourceCode: SourceCode, node: unknown): boolean => {
  const expression = unwrapExpression(node);
  return (
    Option.isSome(expression) &&
    expression.value.type === "CallExpression" &&
    (isMember(sourceCode, expression.value.callee, "TestClock", "adjust") ||
      isMember(sourceCode, expression.value.callee, "TestClock", "setTime"))
  );
};

// Virtual time outruns real I/O, so a loop that only moves the test clock is a poll. One that also
// awaits work each round, such as a drain, is paced by it. Awaits in a condition read the predicate.
const onlyMovesClock = (sourceCode: SourceCode, body: ESTree.Node): boolean => {
  let moves = false;
  const awaitsWork = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(awaitsWork);
    if (!isNode(node) || FUNCTIONS.has(node.type)) return false;
    if (node.type === "IfStatement") return awaitsWork([node.consequent, node.alternate]);
    if (node.type === "YieldExpression" || node.type === "AwaitExpression") {
      if (!isClockMove(sourceCode, node.argument)) return true;
      moves = true;
      return false;
    }
    return Object.entries(node).some(([key, value]) => key !== "parent" && awaitsWork(value));
  };
  return !awaitsWork(body) && moves;
};

const hasConditionalExit = (body: ESTree.Node): boolean =>
  someDescendant(
    body,
    (node) =>
      node.type === "IfStatement" &&
      someDescendant(
        [node.consequent, node.alternate],
        (child) =>
          child.type === "ReturnStatement" ||
          child.type === "BreakStatement" ||
          child.type === "ThrowStatement",
      ),
  );

// A number, a name, a field such as `input.minutes`, or arithmetic on them. `events.length` and
// `seen.size` grow with the system under test, so they are no bound.
const isFixedBound = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const value = expression.value;
  if (value.type === "BinaryExpression")
    return isFixedBound(value.left) && isFixedBound(value.right);
  if (value.type === "MemberExpression") {
    const property = Option.some(value.property);
    return !value.computed && !GROWING_COUNTS.some((name) => isIdentifier(property, name));
  }
  return (
    value.type === "Identifier" || (value.type === "Literal" && typeof value.value === "number")
  );
};

const updatesCounter = (node: unknown, name: string): boolean =>
  someDescendant(
    node,
    (child) =>
      (child.type === "UpdateExpression" && isIdentifier(unwrapExpression(child.argument), name)) ||
      (child.type === "AssignmentExpression" &&
        (child.operator === "+=" || child.operator === "-=") &&
        isIdentifier(unwrapExpression(child.left), name)),
  );

// A bare counter (`i < 3`, `second < minutes * 60`) that the loop itself advances
// bounds the loop without asking anything about the system under test.
// `events.length < 1` or a counter nobody increments is a predicate.
const isCounterTest = (loop: LoopNode): boolean => {
  if (loop.test == null) return false;
  const expression = unwrapExpression(loop.test);
  if (Option.isNone(expression) || expression.value.type !== "BinaryExpression") return false;
  if (!COUNTER_OPERATORS.has(expression.value.operator)) return false;
  const { left, right } = expression.value;
  const advances = [loop.body, loop.type === "ForStatement" ? loop.update : null];
  return [
    [left, right],
    [right, left],
  ].some(([counter, bound]) => {
    const name = unwrapExpression(counter);
    return (
      Option.isSome(name) &&
      name.value.type === "Identifier" &&
      isFixedBound(bound) &&
      updatesCounter(advances, name.value.name)
    );
  });
};

const isTrueLiteral = (test: ESTree.Expression): boolean => {
  const expression = unwrapExpression(test);
  return (
    Option.isSome(expression) &&
    expression.value.type === "Literal" &&
    expression.value.value === true
  );
};

// A loop polls when a predicate decides whether it continues: a conditional exit in the body,
// or a test that is neither `true` nor a counter the loop advances. A fixed-count flush is
// not polling, so code after the loop is ignored.
const hasPredicateExit = (loop: LoopNode): boolean =>
  hasConditionalExit(loop.body) ||
  (loop.test != null && !isTrueLiteral(loop.test) && !isCounterTest(loop));

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow loops in tests that spin on yieldNow/sleep/timer ticks or only move the test clock until a predicate holds; await the milestone instead.",
    },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};

    const check = (loop: LoopNode) => {
      if (
        !someDescendant(loop.body, (node) => isWait(sourceCode, node)) &&
        !onlyMovesClock(sourceCode, loop.body)
      ) {
        return;
      }
      if (!hasPredicateExit(loop)) return;
      context.report({ node: loop, message: MESSAGE });
    };

    return {
      ForStatement: check,
      WhileStatement: check,
      DoWhileStatement: check,
    };
  },
});
