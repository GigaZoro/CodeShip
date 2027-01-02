import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { resolvePropertyName, resolveStringValue } from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec|testkit|e2e)\.[cm]?[jt]sx?$/u;
const SETTING = /^core\.fsmonitor$/iu;
// The words Git reads as on. It runs any other value as a hook program.
const ON_WORDS = "true|yes|on|1";
const ON = new RegExp(`^(?:${ON_WORDS})$`, "iu");
// One argument (`-c core.fsmonitor=true`) or a line of a config file, not a test title that names it.
const TURNED_ON = new RegExp(
  String.raw`^\s*(?:core\.)?fsmonitor\s*=\s*("?)(?:${ON_WORDS})\1\s*$`,
  "imu",
);
// Stands for a part the source does not tell. It is no word, space or line end, so nothing matches across it.
const UNKNOWN = "\0";

const MESSAGE =
  "With core.fsmonitor=true Git waits, without a limit, until the OS reports a file change, which a busy macOS may never do. Start the monitor by name (`git fsmonitor--daemon start`), or give the code under test a recorded trace.";

/** The property that holds the value of the setting this one names: `value` for `key`, and Git's own numbered pairs. */
const valueProperty = (name: string) =>
  name === "key" ? "value" : name.replace(/^GIT_CONFIG_KEY_/u, "GIT_CONFIG_VALUE_");

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow tests that turn on Git's own file system monitor, whose answers wait for the OS to report a file change.",
    },
  },
  create(context) {
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};
    const { sourceCode } = context;
    const report = (node: ESTree.Node) => context.report({ node, message: MESSAGE });
    const holds = (node: ESTree.Node | null | undefined, pattern: RegExp) =>
      Option.exists(resolveStringValue(sourceCode, node), (value) => pattern.test(value));
    const reportNeighbours = (nodes: ReadonlyArray<ESTree.Node | null>) => {
      nodes.forEach((node, index) => {
        if (node && holds(node, SETTING) && holds(nodes[index + 1], ON)) report(node);
      });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string" && TURNED_ON.test(node.value)) report(node);
      },
      TemplateLiteral(node) {
        const text = node.quasis.map((quasi, index) => {
          const expression = node.expressions[index];
          const value = expression
            ? Option.getOrElse(resolveStringValue(sourceCode, expression), () => UNKNOWN)
            : "";
          return `${quasi.value.cooked ?? UNKNOWN}${value}`;
        });
        if (TURNED_ON.test(text.join(""))) report(node);
      },
      CallExpression(node) {
        reportNeighbours(node.arguments);
      },
      ArrayExpression(node) {
        reportNeighbours(node.elements);
      },
      ObjectExpression(node) {
        const values = new Map<string, ESTree.Node>();
        for (const property of node.properties) {
          if (property.type !== "Property") continue;
          const name = resolvePropertyName(sourceCode, property.key);
          if (Option.isSome(name)) values.set(name.value, property.value);
        }
        for (const [name, value] of values) {
          const turnedOn = SETTING.test(name)
            ? holds(value, ON)
            : holds(value, SETTING) && holds(values.get(valueProperty(name)), ON);
          if (turnedOn) report(value);
        }
      },
    };
  },
});
