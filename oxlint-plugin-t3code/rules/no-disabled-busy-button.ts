// @effect-diagnostics nodeBuiltinImport:off - oxlint rules run synchronously and read their baseline file once.
import { defineRule, type ESTree } from "@oxlint/plugins";
import * as NodeFS from "node:fs";

const BUSY_WORDS = [
  "pending",
  "busy",
  "inFlight",
  "loading",
  "refreshing",
  "saving",
  "submitting",
  "sending",
  "creating",
  "deleting",
  "removing",
  "updating",
  "installing",
  "importing",
  "connecting",
  "running",
  "working",
];
const CAPITALIZED_BUSY_WORDS = BUSY_WORDS.map((word) => word[0]!.toUpperCase() + word.slice(1));
/**
 * A flag that says an action is running: a busy word (`pending`), a name ending in one (`isPending`,
 * `importInFlight`), or `is` and one (`isLoadingWslState`). `hasPending…` counts something instead.
 */
const BUSY_NAME = new RegExp(
  `^(?:${BUSY_WORDS.join("|")})$|^(?!has[A-Z])\\w*[a-z](?:${CAPITALIZED_BUSY_WORDS.join("|")})$|^is(?:${CAPITALIZED_BUSY_WORDS.join("|")})[A-Z]`,
  "u",
);
const BUTTON_MODULE = /(?:^|\/)ui\/button$/u;

type Grandfathered = Readonly<Record<string, number>>;

let baseline: Grandfathered | undefined;
const loadBaseline = (): Grandfathered =>
  (baseline ??= JSON.parse(
    NodeFS.readFileSync(
      new URL("./no-disabled-busy-button.baseline.json", import.meta.url),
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

const isNode = (value: unknown): value is ESTree.Node =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

/** Whether the expression reads a busy flag other than through `!flag`, which is the opposite state. */
function readsBusyFlag(node: ESTree.Node): boolean {
  if (node.type === "UnaryExpression" && node.operator === "!" && namesBusyFlag(node.argument)) {
    return false;
  }
  if (namesBusyFlag(node)) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    const children = Array.isArray(value) ? value : [value];
    if (children.some((child) => isNode(child) && readsBusyFlag(child))) return true;
  }
  return false;
}

/** `pending`, `redeem.busy` or `mutation.isPending`. */
function namesBusyFlag(node: ESTree.Node): boolean {
  if (node.type === "Identifier") return BUSY_NAME.test(node.name);
  if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
    return BUSY_NAME.test(node.property.name);
  }
  return false;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow native disabled for a Button's busy state: a focused button that turns disabled drops keyboard focus to the page. Pass pending instead.",
    },
    schema: [
      {
        type: "object",
        properties: {
          grandfathered: {
            type: "object",
            description:
              "Busy disabled Buttons allowed per repository path; defaults to no-disabled-busy-button.baseline.json.",
            additionalProperties: { type: "number" },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const buttonNames = new Set<string>();
    const found: ESTree.Node[] = [];
    let firstNode: ESTree.Node | undefined;
    return {
      Program(node) {
        firstNode = node;
      },
      ImportDeclaration(node) {
        if (!BUTTON_MODULE.test(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.imported.type === "Identifier" &&
            specifier.imported.name === "Button"
          ) {
            buttonNames.add(specifier.local.name);
          }
        }
      },
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier" || !buttonNames.has(node.name.name)) return;
        for (const attribute of node.attributes) {
          if (
            attribute.type === "JSXAttribute" &&
            attribute.name.type === "JSXIdentifier" &&
            attribute.name.name === "disabled" &&
            attribute.value?.type === "JSXExpressionContainer" &&
            attribute.value.expression.type !== "JSXEmptyExpression" &&
            readsBusyFlag(attribute.value.expression)
          ) {
            found.push(attribute);
          }
        }
      },
      "Program:exit"() {
        const allowed = allowanceFor(readGrandfathered(context.options), context.filename);
        if (found.length > allowed) {
          for (const node of found) {
            context.report({
              node,
              message: `A focused Button that turns disabled while its action runs drops keyboard focus to the page. Pass pending={…} for the busy state and keep disabled for a button that is unavailable. This file has ${found.length} busy disabled Buttons; no-disabled-busy-button.baseline.json allows ${allowed}.`,
            });
          }
          return;
        }
        if (found.length < allowed && firstNode !== undefined) {
          context.report({
            node: firstNode,
            message: `This file now has ${found.length} busy disabled Buttons, but no-disabled-busy-button.baseline.json still allows ${allowed}. Lower it so the count cannot grow back: run node scripts/lint-baseline.ts no-disabled-busy-button.`,
          });
        }
      },
    };
  },
});
