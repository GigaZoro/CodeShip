// @effect-diagnostics nodeBuiltinImport:off -- Oxlint reads each committed baseline synchronously.
import * as NodeFS from "node:fs";
import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";
import { getPropertyName, importBinding, resolvePropertyName } from "../utils.ts";

type Baseline = Readonly<Record<string, number>>;
const timeouts = new Set(["timeout", "timeoutOption", "timeoutOrElse"]);

function method(source: SourceCode, node: ESTree.Node, module: "Effect" | "Cause") {
  const receiver = node.type === "MemberExpression" ? node.object : node;
  if (receiver.type !== "Identifier") return;
  const binding = Option.getOrUndefined(importBinding(source, receiver));
  if (binding === undefined) return;
  const { specifier } = binding;
  const imported =
    specifier.type === "ImportSpecifier"
      ? Option.getOrUndefined(getPropertyName(specifier.imported))
      : undefined;
  if (node.type === "Identifier" && binding.source === `effect/${module}`) return imported;
  if (node.type !== "MemberExpression") return;
  if (
    (binding.source === `effect/${module}` && specifier.type === "ImportNamespaceSpecifier") ||
    (binding.source === "effect" && imported === module)
  ) {
    return Option.getOrUndefined(resolvePropertyName(source, node.property));
  }
}

// Prefer catchCauseIf for complex recovery. Only exempt a direct rethrow or a positive
// interruption test whose true branch propagates the same cause.
function propagatesInterrupt(source: SourceCode, node: ESTree.CallExpression) {
  const handler = node.arguments.at(-1);
  if (!handler) return false;
  if (method(source, handler, "Effect") === "failCause") return true;
  if (handler.type !== "ArrowFunctionExpression" || handler.params[0]?.type !== "Identifier")
    return false;
  const name = handler.params[0].name;
  const takesCause = (call: ESTree.CallExpression) =>
    call.arguments[0]?.type === "Identifier" && call.arguments[0].name === name;
  let body = handler.body;
  if (body.type === "ConditionalExpression") {
    if (body.test.type !== "CallExpression" || !takesCause(body.test)) return false;
    const guard = method(source, body.test.callee, "Cause");
    if (guard !== "hasInterruptsOnly" && guard !== "hasInterrupts") return false;
    body = body.consequent;
  }
  return (
    method(source, body, "Effect") === "interrupt" ||
    (body.type === "CallExpression" &&
      takesCause(body) &&
      method(source, body.callee, "Effect") === "failCause")
  );
}

function waitGuard(
  name: string,
  advice: string,
  matches: (source: SourceCode, node: ESTree.CallExpression, methodName: string) => boolean,
) {
  let baseline: Baseline | undefined;
  const readBaseline = (override: unknown): Baseline => {
    if (override && typeof override === "object" && "grandfathered" in override) {
      return override.grandfathered as Baseline;
    }
    return (baseline ??= JSON.parse(
      NodeFS.readFileSync(new URL(`./${name}.baseline.json`, import.meta.url), "utf8"),
    ) as Baseline);
  };
  return defineRule({
    meta: {
      type: "problem",
      docs: { description: advice },
      schema: [
        {
          type: "object",
          properties: {
            grandfathered: { type: "object", additionalProperties: { type: "number" } },
          },
          additionalProperties: false,
        },
      ],
    },
    create(context) {
      const path = context.filename.replaceAll("\\", "/");
      if (/\.(?:test|spec|testkit)\.[cm]?[jt]sx?$|\/(?:testkit|fixtures)\//u.test(path)) return {};
      const found: ESTree.CallExpression[] = [];
      return {
        CallExpression(node) {
          const callee = node.callee;
          if (callee.type !== "MemberExpression" && callee.type !== "Identifier") return;
          if (
            callee.type === "MemberExpression" &&
            !callee.computed &&
            callee.property.type === "Identifier" &&
            !timeouts.has(callee.property.name) &&
            callee.property.name !== "catchCause"
          )
            return;
          const called = method(context.sourceCode, callee, "Effect");
          if (called && matches(context.sourceCode, node, called)) found.push(node);
        },
        "Program:exit"(program) {
          const allowed =
            Object.entries(readBaseline(context.options[0])).find(
              ([file]) => path === file || path.endsWith(`/${file}`),
            )?.[1] ?? 0;
          if (found.length < allowed) {
            context.report({
              node: program,
              message: `Lower the baseline to ${found.length} with node scripts/lint-baseline.ts ${name}.`,
            });
          } else if (found.length > allowed) {
            for (const node of found) {
              context.report({
                node,
                message: `${advice} This file has ${found.length} calls and the baseline allows ${allowed}.`,
              });
            }
          }
        },
      };
    },
  });
}

export const noWallClockTimeout = waitGuard(
  "no-wall-clock-timeout-in-orchestration",
  "Use timeoutAwakeOrElse so host sleep cannot expire an orchestration deadline.",
  (_source, _node, called) => timeouts.has(called),
);
export const noInterruptSwallowingCatchCause = waitGuard(
  "no-interrupt-swallowing-catch-cause",
  "Preserve interruption with Effect.catchCauseIf and a guard that excludes interrupts.",
  (source, node, called) => called === "catchCause" && !propagatesInterrupt(source, node),
);
