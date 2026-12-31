import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { findVariable, getPropertyName, importBinding, unwrapExpression } from "../utils.ts";

const CLEAN_UPS = new Set([
  "ensuring",
  "onError",
  "onErrorFilter",
  "onErrorIf",
  "onExit",
  "onExitFilter",
  "onExitIf",
  "onInterrupt",
]);
const UNINTERRUPTIBLE = new Set(["uninterruptible", "uninterruptibleMask"]);
/** A fork starts interruptible, also inside a mask. */
const INTERRUPTIBLE = new Set([
  "forkChild",
  "forkDetach",
  "forkIn",
  "forkScoped",
  "interruptible",
  "interruptibleMask",
]);
const MASKS = new Set(["interruptibleMask", "uninterruptibleMask"]);
/** Calls that apply their later arguments to the earlier ones, in order. */
const PIPES = new Set(["fn", "fnUntraced", "fnUntracedEager", "pipe"]);
const WRITES = new Set(["AssignmentExpression", "CallExpression", "UpdateExpression"]);

const MESSAGE =
  "An interruption can end the run after this statement and before a later one installs its clean-up, so what it set stays. Set it inside the effect that takes it back: `Effect.sync(() => set()).pipe(Effect.andThen(run), Effect.onExit(...))`.";

/** The statement whose run installs the clean-up in `call`: one that yields or returns the effect. */
function installingStatement(call: ESTree.Node): ESTree.Node | null {
  let yielded = false;
  for (let node: ESTree.Node | null = call.parent; node !== null; node = node.parent) {
    if (node.type === "ReturnStatement") return node;
    if (node.type === "ExpressionStatement" || node.type === "VariableDeclaration") {
      return yielded ? node : null;
    }
    if (node.type === "YieldExpression") yielded = true;
    if (node.type.includes("Function") || node.type.endsWith("Statement")) return null;
  }
  return null;
}

/** The functions `call` applies to `node`, one of its parts, innermost first. */
function appliedTo(node: ESTree.Node, call: ESTree.CallExpression): ReadonlyArray<ESTree.Node> {
  const uncalled = (applied: ESTree.Node) =>
    applied.type === "CallExpression" ? applied.callee : applied;
  const callee = uncalled(call.callee);
  const isPipe = Option.exists(
    getPropertyName(callee.type === "MemberExpression" ? callee.property : callee),
    (name) => PIPES.has(name),
  );
  const steps = isPipe
    ? call.arguments.slice(call.arguments.findIndex((argument) => argument === node) + 1)
    : [];
  return [...steps.map(uncalled), callee];
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow a bare write before the statement that installs an effect's clean-up.",
    },
  },
  create(context) {
    const reported = new Set<ESTree.Node>();
    const isEffect = (node: ESTree.Node, names: ReadonlySet<string>) =>
      node.type === "MemberExpression" &&
      node.object.type === "Identifier" &&
      Option.exists(getPropertyName(node.property), (name) => names.has(name)) &&
      Option.exists(
        importBinding(context.sourceCode, node.object),
        ({ source, specifier }) =>
          source === "effect/Effect" && specifier.type === "ImportNamespaceSpecifier",
      );
    /** The mask whose `restore` this is. */
    const restoredMask = (node: ESTree.Node): ESTree.Node | null => {
      if (node.type !== "Identifier") return null;
      const def = findVariable(context.sourceCode.getScope(node), node.name)?.defs[0];
      const mask = def?.type === "Parameter" ? def.node.parent : null;
      return mask?.type === "CallExpression" && isEffect(mask.callee, MASKS) ? mask : null;
    };
    /** Whether an interruption can end the code around `node`. The nearest boundary decides. */
    const isInterruptible = (node: ESTree.Node): boolean => {
      const { parent } = node;
      if (parent === null) return true;
      if (parent.type !== "CallExpression") return isInterruptible(parent);
      for (const applied of appliedTo(node, parent)) {
        if (isEffect(applied, UNINTERRUPTIBLE)) return false;
        if (isEffect(applied, INTERRUPTIBLE)) return true;
        // `restore` gives back what surrounds its mask, which can be another mask.
        const mask = restoredMask(applied);
        if (mask !== null) return isInterruptible(mask);
      }
      return isInterruptible(parent);
    };

    return {
      CallExpression(node) {
        if (!isEffect(node.callee, CLEAN_UPS)) return;
        const statement = installingStatement(node);
        const body = statement?.parent;
        if (statement === null || body?.type !== "BlockStatement") return;
        const index = body.body.findIndex((candidate) => candidate === statement);
        const before = body.body
          .slice(0, index)
          .findLast((candidate) => candidate.type !== "VariableDeclaration");
        if (before?.type !== "ExpressionStatement" || reported.has(before)) return;
        const isWrite = Option.exists(unwrapExpression(before.expression), ({ type }) =>
          WRITES.has(type),
        );
        if (!isWrite || !isInterruptible(body)) return;
        reported.add(before);
        context.report({ node: before, message: MESSAGE });
      },
    };
  },
});
