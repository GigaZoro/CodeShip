// @effect-diagnostics nodeBuiltinImport:off - oxlint rules run synchronously and read their baseline file once.
import { defineRule, type ESTree } from "@oxlint/plugins";
import * as NodeFS from "node:fs";
import * as Option from "effect/Option";

import { getPropertyName, resolveStringValue, unwrapExpression } from "../utils.ts";

/** Driver kinds no other code word collides with: any comparison against one is a provider check. */
const DISTINCT_DRIVER_KINDS = new Set([
  "codex",
  "claudeAgent",
  "antigravity",
  "opencode",
  "grok",
  "muse",
  "acpRegistry",
]);
/** Driver kinds (and the usage source "claude") that are also ordinary words, counted only against a provider-ish name. */
const AMBIGUOUS_DRIVER_KINDS = new Set(["cursor", "pi", "fx", "claude"]);
const PROVIDER_ISH_NAME = /driver|provider|source/iu;
const DRIVER_KIND_CONSTANT = /_DRIVER_KIND$/u;
const EQUALITY_OPERATORS = new Set(["===", "!==", "==", "!="]);

/**
 * Provider code may branch on its own kind: one provider's package (not provider-core or provider-testing), server
 * drivers, files named after a provider (`CodexInstallation.ts`, `claudeUsage.ts`), the registries that list drivers,
 * and tests. Elsewhere a distinct kind counts even when it names a binary or limit id: rename such a literal.
 */
const PROVIDER_CODE_PATH = new RegExp(
  [
    String.raw`(^|/)packages/(provider-(?!core/|testing/)[^/]+|effect-codex-app-server|effect-acp)/`,
    String.raw`(^|/)apps/server/src/provider/(Drivers|acp)/`,
    String.raw`(^|/)apps/server/src/provider/builtIn(Drivers|ProviderCatalog)\.ts$`,
    String.raw`(^|/)packages/client-runtime/src/providerClients\.ts$`,
    String.raw`/(codex|claude|antigravity|opencode|cursor|grok)[^/]*$`,
    String.raw`\.(test|spec|testkit)\.[cm]?[jt]sx?$`,
    String.raw`[.-]?(test-?fixtures?|testFixtures|fixture)\.[jt]sx?$`,
    String.raw`/(test|tests|testkit|testing|fixtures|integration|scripts)/`,
  ].join("|"),
  "iu",
);

type Grandfathered = Readonly<Record<string, number>>;

let baseline: Grandfathered | undefined;
const loadBaseline = (): Grandfathered =>
  (baseline ??= JSON.parse(
    NodeFS.readFileSync(
      new URL("./no-provider-driver-branching.baseline.json", import.meta.url),
      "utf8",
    ),
  ) as Grandfathered);

const readGrandfathered = (options: ReadonlyArray<unknown>): Grandfathered => {
  const [first] = options;
  if (typeof first === "object" && first !== null && "grandfathered" in first) {
    return first.grandfathered as Grandfathered;
  }
  return loadBaseline();
};

/** Files are keyed by their repository path, matched as a suffix so the rule works from any cwd. */
const allowanceFor = (grandfathered: Grandfathered, filename: string): number => {
  const normalized = filename.replaceAll("\\", "/");
  for (const [path, count] of Object.entries(grandfathered)) {
    if (normalized === path || normalized.endsWith(`/${path}`)) return count;
  }
  return 0;
};

type SourceCode = Parameters<typeof resolveStringValue>[0];

/** The last name an operand is read through: `driver`, `provider.driver`, `entry.driverKind`. */
function operandName(node: unknown): string | undefined {
  const value = Option.getOrUndefined(unwrapExpression(node)) as ESTree.Node | undefined;
  if (value === undefined) return undefined;
  if (value.type === "Identifier") return value.name;
  if (value.type === "MemberExpression")
    return Option.getOrUndefined(getPropertyName(value.property));
  if (value.type === "CallExpression") return operandName(value.callee);
  return undefined;
}

const isDriverKindConstant = (node: unknown): boolean => {
  const name = operandName(node);
  return name !== undefined && DRIVER_KIND_CONSTANT.test(name);
};

/** Whether `node` names a driver kind, given what it is compared with. */
function namesDriverKind(sourceCode: SourceCode, node: unknown, against: unknown): boolean {
  if (isDriverKindConstant(node)) return true;
  const value = Option.getOrUndefined(resolveStringValue(sourceCode, node));
  if (value === undefined) return false;
  if (DISTINCT_DRIVER_KINDS.has(value)) return true;
  if (!AMBIGUOUS_DRIVER_KINDS.has(value)) return false;
  const name = operandName(against);
  return name !== undefined && PROVIDER_ISH_NAME.test(name);
}

/** `["codex", "opencode"].includes(x)` and `new Set(["codex", ...])` list driver kinds to branch on. */
const listsDistinctDriverKind = (sourceCode: SourceCode, node: unknown): boolean => {
  const value = Option.getOrUndefined(unwrapExpression(node)) as ESTree.Node | undefined;
  return (
    value?.type === "ArrayExpression" &&
    value.elements.some(
      (element) =>
        element !== null &&
        Option.exists(resolveStringValue(sourceCode, element), (text) =>
          DISTINCT_DRIVER_KINDS.has(text),
        ),
    )
  );
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow branching on a provider's driver kind outside provider code; read a capability or descriptor instead.",
    },
    schema: [
      {
        type: "object",
        properties: {
          grandfathered: {
            type: "object",
            description:
              "Driver-kind branches allowed per repository path; defaults to no-provider-driver-branching.baseline.json.",
            additionalProperties: { type: "number" },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const { sourceCode } = context;
    if (PROVIDER_CODE_PATH.test(context.filename.replaceAll("\\", "/"))) return {};
    const found: ESTree.Node[] = [];
    let firstNode: ESTree.Node | undefined;
    return {
      Program(node) {
        firstNode = node;
      },
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) return;
        if (
          namesDriverKind(sourceCode, node.right, node.left) ||
          namesDriverKind(sourceCode, node.left, node.right)
        ) {
          found.push(node);
        }
      },
      SwitchStatement(node) {
        for (const switchCase of node.cases) {
          if (
            switchCase.test !== null &&
            namesDriverKind(sourceCode, switchCase.test, node.discriminant)
          ) {
            found.push(switchCase);
          }
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          Option.contains(getPropertyName(callee.property), "includes") &&
          listsDistinctDriverKind(sourceCode, callee.object)
        ) {
          found.push(node);
        }
      },
      NewExpression(node) {
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "Set" &&
          listsDistinctDriverKind(sourceCode, node.arguments[0])
        ) {
          found.push(node);
        }
      },
      "Program:exit"() {
        const allowed = allowanceFor(readGrandfathered(context.options), context.filename);
        if (found.length > allowed) {
          for (const node of found) {
            context.report({
              node,
              message: `Do not branch on a provider's driver kind here. Ask what the provider can do instead: a capability (OrchestrationV2ProviderCapabilities), a ServerProvider field, the provider's client definition, or a hook on its driver. See docs/internals/03_providers.md. This file has ${found.length} driver-kind branches; no-provider-driver-branching.baseline.json allows ${allowed}.`,
            });
          }
          return;
        }
        if (found.length < allowed && firstNode !== undefined) {
          context.report({
            node: firstNode,
            message: `This file now has ${found.length} driver-kind branches, but no-provider-driver-branching.baseline.json still allows ${allowed}. Lower it so the count cannot grow back: run node scripts/lint-baseline.ts no-provider-driver-branching.`,
          });
        }
      },
    };
  },
});
