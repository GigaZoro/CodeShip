import { defineRule, type ESTree, type SourceCode, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { makeRatchet } from "../ratchet.ts";
import {
  findVariable,
  getPropertyName,
  isGlobal,
  isIdentifier,
  unwrapExpression,
} from "../utils.ts";

const RULE = "no-wall-clock-duration";
// Tests fake the clock on purpose; matched below the lint root, so a checkout under ~/test still counts.
const TEST_PATH =
  /\.(?:test|spec|testkit)\.[cm]?[jt]sx?$|(?:^|\/)(?:test|tests|testkit|testing|fixtures|integration)\/|(?:^|\/)packages\/provider-testing\//u;
const CLOCK_READINGS = new Set(["currentTimeMillis", "currentTimeNanos"]);
const UNSAFE_CLOCK_READINGS = new Set(["currentTimeMillisUnsafe", "currentTimeNanosUnsafe"]);
// A reading converted or scaled is still a reading: `Number(yield* Clock.currentTimeNanos) / 1e6`.
const CONVERSIONS = new Set(["Number", "BigInt"]);
const MATH_ROUNDING = new Set(["floor", "round", "trunc", "ceil"]);
const SCALING_OPERATORS = new Set(["/", "*"]);
const CHECKED_OPERATORS = new Set(["-", "+", "<", "<=", ">", ">="]);
// Times another process or the file system wrote: comparing the wall clock with one is real timestamp work.
const FOREIGN_TIME_PROPERTIES = new Set([
  "epochMilliseconds",
  "mtimeMs",
  "ctimeMs",
  "atimeMs",
  "birthtimeMs",
]);

const ratchet = makeRatchet(RULE, "Wall-clock durations allowed per repository path");

const MESSAGE =
  "Elapsed time, time limit or deadline computed from the wall clock. NTP, a manual change or a resume from sleep steps it, so a limit read from it runs long or short. Measure in-process durations on `Clock.monotonicTimeNanos` (or `performance.now()` outside Effect). Arithmetic on a real timestamp, one stored or shared with another process, keeps the wall clock: disable the line and say why.";

type Node = ESTree.Node;

const memberProperty = (node: Node): Option.Option<string> =>
  node.type === "MemberExpression" ? getPropertyName(node.property) : Option.none();

const calleeMember = (node: Node): Option.Option<ESTree.MemberExpression> => {
  if (node.type !== "CallExpression") return Option.none();
  return Option.filter(
    unwrapExpression(node.callee),
    (callee): callee is ESTree.MemberExpression => callee.type === "MemberExpression",
  );
};

const isClockObject = (node: unknown): boolean =>
  Option.exists(
    unwrapExpression(node),
    (object) =>
      object.type === "Identifier" && (object.name === "Clock" || object.name === "clock"),
  );

/** `new Date()`: the current moment. */
const isBareNewDate = (sourceCode: SourceCode, node: unknown): boolean =>
  Option.exists(
    unwrapExpression(node),
    (value) =>
      value.type === "NewExpression" &&
      value.arguments.length === 0 &&
      isGlobal(sourceCode, value.callee, "Date"),
  );

/** `isNowDate` says whether an expression is a `Date` of the current moment, held in a variable or not. */
type IsNowDate = (node: unknown) => boolean;

const isDirectReading = (sourceCode: SourceCode, isNowDate: IsNowDate, node: Node): boolean => {
  if (node.type === "MemberExpression") {
    return (
      Option.exists(memberProperty(node), (name) => CLOCK_READINGS.has(name)) &&
      isClockObject(node.object)
    );
  }
  return Option.exists(calleeMember(node), (callee) =>
    Option.exists(memberProperty(callee), (name) => {
      if (UNSAFE_CLOCK_READINGS.has(name)) return true;
      if (name === "now") return isGlobal(sourceCode, callee.object, "Date");
      return (name === "getTime" || name === "valueOf") && isNowDate(callee.object);
    }),
  );
};

/** `Date.parse(...)`, `DateTime.toEpochMillis(...)`, `date.getTime()` or a file time: a timestamp from elsewhere. */
const isForeignTimestamp = (sourceCode: SourceCode, isNowDate: IsNowDate, node: unknown): boolean =>
  Option.exists(unwrapExpression(node), (value) => {
    if (Option.exists(memberProperty(value), (name) => FOREIGN_TIME_PROPERTIES.has(name))) {
      return true;
    }
    return Option.exists(calleeMember(value), (callee) =>
      Option.exists(memberProperty(callee), (name) => {
        if (name === "parse") return isGlobal(sourceCode, callee.object, "Date");
        if (name === "toEpochMillis")
          return isIdentifier(unwrapExpression(callee.object), "DateTime");
        return (name === "getTime" || name === "valueOf") && !isNowDate(callee.object);
      }),
    );
  });

/** `new Date(now + day)` or `DateTime.make(now - hour)`: the arithmetic builds a timestamp. */
const buildsTimestamp = (sourceCode: SourceCode, node: Node): boolean => {
  let child: Node = node;
  let parent = node.parent;
  while (
    parent &&
    (parent.type === "ParenthesizedExpression" || parent.type === "TSAsExpression")
  ) {
    child = parent;
    parent = parent.parent;
  }
  if (parent?.type === "NewExpression") {
    return parent.arguments[0] === child && isGlobal(sourceCode, parent.callee, "Date");
  }
  return (
    parent?.type === "CallExpression" &&
    parent.arguments[0] === child &&
    Option.exists(calleeMember(parent), (callee) =>
      isIdentifier(unwrapExpression(callee.object), "DateTime"),
    )
  );
};

const isStringOperand = (node: Node): boolean =>
  (node.type === "Literal" && typeof node.value === "string") || node.type === "TemplateLiteral";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow elapsed times, time limits and deadlines computed from the wall clock (Date.now, Clock.currentTimeMillis, Clock.currentTimeNanos) outside tests.",
    },
    schema: ratchet.schema,
  },
  create(context) {
    const { sourceCode } = context;
    const filename = context.filename.replaceAll("\\", "/");
    const root = `${context.cwd.replaceAll("\\", "/")}/`;
    if (TEST_PATH.test(filename.startsWith(root) ? filename.slice(root.length) : filename))
      return {};
    const bindings: Array<{ readonly target: Node; readonly value: Node }> = [];
    const candidates: Array<ESTree.BinaryExpression> = [];
    const wallVariables = new Set<Variable>();
    const nowDateVariables = new Set<Variable>();
    const foreignVariables = new Set<Variable>();
    const variableOf = (identifier: Node): Variable | undefined =>
      identifier.type === "Identifier"
        ? findVariable(sourceCode.getScope(identifier), identifier.name)
        : undefined;
    const isIn = (variables: ReadonlySet<Variable>, node: unknown): boolean =>
      Option.exists(unwrapExpression(node), (value) => {
        const variable = variableOf(value);
        return variable !== undefined && variables.has(variable);
      });
    const isNowDate: IsNowDate = (node) =>
      isBareNewDate(sourceCode, node) || isIn(nowDateVariables, node);
    const isForeign = (node: unknown): boolean =>
      isForeignTimestamp(sourceCode, isNowDate, node) || isIn(foreignVariables, node);

    const isWallValue = (node: unknown): boolean => {
      const expression = unwrapExpression(node);
      if (Option.isNone(expression)) return false;
      const value = expression.value;
      if (isDirectReading(sourceCode, isNowDate, value)) return true;
      switch (value.type) {
        case "Identifier":
          return isIn(wallVariables, value);
        case "YieldExpression":
          return value.delegate && isWallValue(value.argument);
        case "AwaitExpression":
          return isWallValue(value.argument);
        case "BinaryExpression":
          return (
            SCALING_OPERATORS.has(value.operator) &&
            (isWallValue(value.left) || isWallValue(value.right))
          );
        case "CallExpression": {
          if (value.arguments.length !== 1) return false;
          const callee = unwrapExpression(value.callee);
          const converts = Option.exists(
            callee,
            (fn) =>
              (fn.type === "Identifier" && CONVERSIONS.has(fn.name)) ||
              (fn.type === "MemberExpression" &&
                isIdentifier(unwrapExpression(fn.object), "Math") &&
                Option.exists(memberProperty(fn), (name) => MATH_ROUNDING.has(name))),
          );
          return converts && isWallValue(value.arguments[0]);
        }
        default:
          return false;
      }
    };

    return {
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && node.init) {
          bindings.push({ target: node.id, value: node.init });
        }
      },
      AssignmentExpression(node) {
        if (node.operator === "=" && node.left.type === "Identifier") {
          bindings.push({ target: node.left, value: node.right });
        }
      },
      BinaryExpression(node) {
        if (CHECKED_OPERATORS.has(node.operator)) candidates.push(node);
      },
      "Program:exit"() {
        // A variable holds what any value it takes holds, through other such variables.
        const spread = (variables: Set<Variable>, holds: (value: Node) => boolean) => {
          for (let changed = true; changed;) {
            changed = false;
            for (const { target, value } of bindings) {
              const variable = variableOf(target);
              if (variable === undefined || variables.has(variable) || !holds(value)) continue;
              variables.add(variable);
              changed = true;
            }
          }
        };
        spread(nowDateVariables, isNowDate);
        spread(wallVariables, isWallValue);
        spread(foreignVariables, isForeign);
        for (const variable of wallVariables) foreignVariables.delete(variable);
        const counted = candidates.filter((node) => {
          const { left, right, operator } = node;
          if (operator === "+" && (isStringOperand(left) || isStringOperand(right))) return false;
          const wallLeft = isWallValue(left);
          const wallRight = isWallValue(right);
          if (!wallLeft && !wallRight) return false;
          if (wallLeft && isForeign(right)) return false;
          if (wallRight && isForeign(left)) return false;
          return !buildsTimestamp(sourceCode, node);
        });
        const allowed = ratchet.allowance(context.options, context.filename);
        if (counted.length > allowed) {
          const budget =
            allowed > 0
              ? ` This file has ${counted.length}; ${RULE}.baseline.json allows ${allowed}.`
              : "";
          for (const node of counted) context.report({ node, message: `${MESSAGE}${budget}` });
        } else if (counted.length < allowed) {
          context.report({
            node: counted[0] ?? sourceCode.ast,
            message: `This file now has ${counted.length} wall-clock durations, but ${RULE}.baseline.json still allows ${allowed}. Lower it so the count cannot grow back: run node scripts/lint-baseline.ts ${RULE}.`,
          });
        }
      },
    };
  },
});
