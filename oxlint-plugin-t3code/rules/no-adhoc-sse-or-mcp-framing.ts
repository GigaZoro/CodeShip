import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { resolvePropertyName, unwrapExpression } from "../utils.ts";

const CANONICAL_SSE_MODULES = new Set([
  "effect/encoding/Sse",
  "@t3tools/shared/mcpResponsePayloads",
]);

const MESSAGE =
  "Do not hand-roll SSE or MCP response framing. Use @t3tools/shared/mcpResponsePayloads (for MCP HTTP/SSE responses) or effect/encoding/Sse (for general SSE streams) so WHATWG line endings, single-space stripping, byte caps, and EOF truncation stay uniform.";

const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

const NEWLINE_REGEX_PATTERN = /\\r|\\n/u;
const DATA_URI_REGEX_HINT = /[,;]|image|video|audio|text\/|application\/|base64/iu;
const EVENT_STREAM_REGEX_PATTERN = /text\\\/event-stream/iu;
const EMBEDDED_EVENT_STREAM_PATTERN = /text\/event-stream/iu;
const EMBEDDED_SSE_DATA_PATTERN =
  /(?:startsWith\s*\(\s*["']data: ?["']|field\s*===\s*["']data["'])/u;
const EMBEDDED_LINE_PARSE_PATTERN = /(?:\.split\s*\(|charCodeAt\s*\(|splitLines)/u;

function staticStringValue(node: unknown): Option.Option<string> {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return Option.none();
  const expr = unwrapped.value;
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return Option.some(expr.value);
  }
  if (expr.type === "TemplateLiteral" && expr.expressions.length === 0) {
    return Option.fromNullishOr(expr.quasis[0]?.value.cooked);
  }
  return Option.none();
}

function regexPatternValue(node: unknown): Option.Option<string> {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return Option.none();
  const expr = unwrapped.value;
  if (expr.type === "Literal" && "regex" in expr && expr.regex) {
    return Option.some(expr.regex.pattern);
  }
  return Option.none();
}

function isNewlineSeparatorArg(node: unknown): boolean {
  const str = staticStringValue(node);
  if (Option.isSome(str)) {
    return str.value.includes("\n") || str.value.includes("\r");
  }
  const regex = regexPatternValue(node);
  return Option.isSome(regex) && NEWLINE_REGEX_PATTERN.test(regex.value);
}

function isSseDataPrefixString(value: string): boolean {
  return value === "data:" || value === "data: ";
}

function isSseDataLineRegex(pattern: string): boolean {
  return pattern.startsWith("^data:") && !DATA_URI_REGEX_HINT.test(pattern);
}

function isEventStreamString(value: string): boolean {
  return value.toLowerCase() === "text/event-stream";
}

function enclosingFunctions(node: ESTree.Node): ReadonlyArray<ESTree.Node> {
  const owners: Array<ESTree.Node> = [];
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (FUNCTION_TYPES.has(current.type)) {
      owners.push(current);
    }
    current = current.parent;
  }
  return owners;
}

/**
 * Returns true if `candidate` shares a nearby enclosing function scope with `anchor`
 * (same function, immediate parent function for callbacks like `.split("\n").filter(l => ...)`,
 * or both at module top level).
 */
function isScopeAdjacent(anchor: ESTree.Node, candidate: ESTree.Node): boolean {
  const anchorFns = enclosingFunctions(anchor);
  const candidateFns = enclosingFunctions(candidate);
  if (anchorFns.length === 0 && candidateFns.length === 0) return true;
  const anchorNearby = new Set(anchorFns.slice(0, 3));
  return candidateFns.slice(0, 3).some((fn) => anchorNearby.has(fn));
}

function isMemberNamed(
  sourceCode: SourceCode,
  node: ESTree.Node,
  name: string,
): node is ESTree.MemberExpression {
  if (node.type !== "MemberExpression") return false;
  const prop = resolvePropertyName(sourceCode, node.property);
  return Option.isSome(prop) && prop.value === name;
}

function isSseFieldComparison(node: ESTree.BinaryExpression): Option.Option<string> {
  if (node.operator !== "===" && node.operator !== "==") return Option.none();
  const left = staticStringValue(node.left);
  const right = staticStringValue(node.right);
  const value = Option.isSome(left) ? left.value : Option.isSome(right) ? right.value : undefined;
  if (value === "data" || value === "event" || value === "id" || value === "retry") {
    return Option.some(value);
  }
  return Option.none();
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow hand-rolled SSE or MCP response framing splitters outside canonical effect/encoding/Sse and @t3tools/shared/mcpResponsePayloads decoders.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    let hasCanonicalSseImport = false;
    let mentionsEventStreamLiteral = false;
    const newlineSplitters: Array<ESTree.Node> = [];
    const sseDataChecks: Array<ESTree.Node> = [];
    const eventStreamTypeChecks: Array<ESTree.Node> = [];
    const colonIndexChecks: Array<ESTree.Node> = [];
    const fieldNameChecks: Array<{ readonly node: ESTree.Node; readonly field: string }> = [];
    const embeddedSseTemplates: Array<ESTree.Node> = [];

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = staticStringValue(node.source);
        if (Option.isSome(source) && CANONICAL_SSE_MODULES.has(source.value)) {
          hasCanonicalSseImport = true;
        }
      },

      Literal(node) {
        if (
          typeof node.value === "string" &&
          node.value.toLowerCase().includes("text/event-stream")
        ) {
          mentionsEventStreamLiteral = true;
        }
      },

      TemplateLiteral(node) {
        const raw = node.quasis.map((quasi) => quasi.value.raw).join("");
        if (raw.toLowerCase().includes("text/event-stream")) {
          mentionsEventStreamLiteral = true;
        }
        if (
          raw.length > 100 &&
          EMBEDDED_EVENT_STREAM_PATTERN.test(raw) &&
          EMBEDDED_SSE_DATA_PATTERN.test(raw) &&
          EMBEDDED_LINE_PARSE_PATTERN.test(raw)
        ) {
          embeddedSseTemplates.push(node);
        }
      },

      MemberExpression(node) {
        if (isMemberNamed(sourceCode, node, "splitLines")) {
          const obj = unwrapExpression(node.object);
          if (
            Option.isSome(obj) &&
            obj.value.type === "Identifier" &&
            obj.value.name === "Stream"
          ) {
            newlineSplitters.push(node);
          }
        }
      },

      BinaryExpression(node) {
        if (
          node.operator === "===" ||
          node.operator === "!==" ||
          node.operator === "==" ||
          node.operator === "!="
        ) {
          const left = staticStringValue(node.left);
          const right = staticStringValue(node.right);
          if (
            (Option.isSome(left) && isEventStreamString(left.value)) ||
            (Option.isSome(right) && isEventStreamString(right.value))
          ) {
            eventStreamTypeChecks.push(node);
          }
        }
        const field = isSseFieldComparison(node);
        if (Option.isSome(field)) {
          fieldNameChecks.push({ node, field: field.value });
        }
      },

      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee)) return;

        if (callee.value.type === "Identifier" && callee.value.name === "createInterface") {
          newlineSplitters.push(node);
          return;
        }

        if (callee.value.type === "MemberExpression") {
          const method = resolvePropertyName(sourceCode, callee.value.property);
          if (Option.isNone(method)) return;
          const firstArg = node.arguments[0];

          if (method.value === "createInterface") {
            newlineSplitters.push(node);
            return;
          }

          if (
            method.value === "split" &&
            firstArg !== undefined &&
            isNewlineSeparatorArg(firstArg)
          ) {
            newlineSplitters.push(node);
            return;
          }

          if (method.value === "startsWith" && firstArg !== undefined) {
            const arg = staticStringValue(firstArg);
            if (Option.isSome(arg)) {
              if (isSseDataPrefixString(arg.value)) {
                sseDataChecks.push(node);
                return;
              }
              if (isEventStreamString(arg.value)) {
                eventStreamTypeChecks.push(node);
                return;
              }
            }
          }

          if (
            (method.value === "includes" || method.value === "indexOf") &&
            firstArg !== undefined
          ) {
            const arg = staticStringValue(firstArg);
            if (Option.isSome(arg)) {
              if (isEventStreamString(arg.value)) {
                eventStreamTypeChecks.push(node);
                return;
              }
              if (method.value === "indexOf" && arg.value === ":") {
                colonIndexChecks.push(node);
                return;
              }
            }
          }

          if (
            (method.value === "test" || method.value === "exec") &&
            callee.value.object.type === "Literal"
          ) {
            const pattern = regexPatternValue(callee.value.object);
            if (Option.isSome(pattern)) {
              if (isSseDataLineRegex(pattern.value)) {
                sseDataChecks.push(node);
                return;
              }
              if (EVENT_STREAM_REGEX_PATTERN.test(pattern.value)) {
                eventStreamTypeChecks.push(node);
                return;
              }
            }
          }

          if ((method.value === "replace" || method.value === "match") && firstArg !== undefined) {
            const pattern = regexPatternValue(firstArg);
            if (Option.isSome(pattern)) {
              if (isSseDataLineRegex(pattern.value)) {
                sseDataChecks.push(node);
                return;
              }
              if (EVENT_STREAM_REGEX_PATTERN.test(pattern.value)) {
                eventStreamTypeChecks.push(node);
                return;
              }
            }
          }
        }
      },

      "Program:exit"() {
        const reported = new Set<ESTree.Node>();
        const reportOnce = (node: ESTree.Node) => {
          if (reported.has(node)) return;
          reported.add(node);
          context.report({ node, message: MESSAGE });
        };

        for (const template of embeddedSseTemplates) {
          reportOnce(template);
        }

        const hasEventStreamCheck = eventStreamTypeChecks.length > 0;

        for (const check of sseDataChecks) {
          const adjacentSplitter = newlineSplitters.some((splitter) =>
            isScopeAdjacent(check, splitter),
          );
          if (adjacentSplitter || hasEventStreamCheck) {
            reportOnce(check);
          }
        }

        for (const typeCheck of eventStreamTypeChecks) {
          const adjacentSplitter = newlineSplitters.some((splitter) =>
            isScopeAdjacent(typeCheck, splitter),
          );
          if (!hasCanonicalSseImport || adjacentSplitter) {
            reportOnce(typeCheck);
          }
        }

        if (mentionsEventStreamLiteral && newlineSplitters.length > 0) {
          const dataFieldChecks = fieldNameChecks.filter((entry) => entry.field === "data");
          for (const dataCheck of dataFieldChecks) {
            const hasAdjacentColon = colonIndexChecks.some((colon) =>
              isScopeAdjacent(dataCheck.node, colon),
            );
            const hasAdjacentOtherField = fieldNameChecks.some(
              (other) => other.field !== "data" && isScopeAdjacent(dataCheck.node, other.node),
            );
            if (hasAdjacentColon && hasAdjacentOtherField) {
              reportOnce(dataCheck.node);
            }
          }
        }
      },
    };
  },
});
