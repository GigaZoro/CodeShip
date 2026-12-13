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
const BLANK_LINE_SPLIT_REGEX_PATTERN = /(?:\\r\??\\n|\\n){2}|(?:\\r){2}/u;
const DATA_URI_REGEX_HINT = /[,;]|image|video|audio|text\/|application\/|base64/iu;
const URI_RECEIVER_NAME_PATTERN = /(?:url|uri|src|href|image|img|icon|avatar)/iu;
const URI_SCHEME_PREFIXES = [
  "http:",
  "https:",
  "http://",
  "https://",
  "blob:",
  "file:",
  "mailto:",
  "data:image/",
  "data:text/",
  "data:application/",
  "data:audio/",
  "data:video/",
];
const SSE_MARKER_PREFIXES = new Set(["event:", "id:", "retry:", ":"]);
const EVENT_STREAM_REGEX_PATTERN = /text\\\/event-stream/iu;
const EMBEDDED_EVENT_STREAM_PATTERN = /text\/event-stream/iu;
const EMBEDDED_SSE_DATA_PATTERN =
  /(?:startsWith\s*\(\s*["']data: ?["']|field\s*===\s*["']data["'])/u;
const EMBEDDED_LINE_PARSE_PATTERN = /(?:\.split\s*\(|charCodeAt\s*\(|splitLines)/u;

type ConstBinding =
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "regex"; readonly value: string };

function literalStringValue(node: unknown): Option.Option<string> {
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

function literalRegexPatternValue(node: unknown): Option.Option<string> {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return Option.none();
  const expr = unwrapped.value;
  if (expr.type === "Literal" && "regex" in expr && expr.regex) {
    return Option.some(expr.regex.pattern);
  }
  return Option.none();
}

const BLOCK_SCOPE_TYPES = new Set([
  "Program",
  "BlockStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
  "CatchClause",
]);

const VAR_SCOPE_TYPES = new Set([
  "Program",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

type ScopeBindingsMap = Map<ESTree.Node, Map<string, ConstBinding | null>>;

function enclosingScopeForKind(
  node: ESTree.Node,
  scopeTypes: ReadonlySet<string>,
): ESTree.Node | undefined {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (scopeTypes.has(current.type)) return current;
    current = current.parent;
  }
  return undefined;
}

function collectPatternBindingNames(pattern: unknown, out: Array<string>): void {
  if (typeof pattern !== "object" || pattern === null) return;
  const node = pattern as ESTree.Node;
  switch (node.type) {
    case "Identifier":
      out.push(node.name);
      return;
    case "AssignmentPattern":
      collectPatternBindingNames(node.left, out);
      return;
    case "RestElement":
      collectPatternBindingNames(node.argument, out);
      return;
    case "ArrayPattern":
      for (const element of node.elements) {
        collectPatternBindingNames(element, out);
      }
      return;
    case "ObjectPattern":
      for (const property of node.properties) {
        if (property.type === "RestElement") {
          collectPatternBindingNames(property.argument, out);
        } else {
          collectPatternBindingNames(property.value, out);
        }
      }
      return;
    default:
      return;
  }
}

function resolveLexicalBinding(
  identifier: ESTree.Node & { readonly name: string },
  scopeBindings: ScopeBindingsMap,
): ConstBinding | undefined {
  let current = identifier.parent;
  while (current !== null && current !== undefined) {
    const bindings = scopeBindings.get(current);
    if (bindings !== undefined && bindings.has(identifier.name)) {
      const value = bindings.get(identifier.name);
      return value === null ? undefined : value;
    }
    current = current.parent;
  }
  return undefined;
}

function resolveStringValue(node: unknown, scopeBindings: ScopeBindingsMap): Option.Option<string> {
  const literal = literalStringValue(node);
  if (Option.isSome(literal)) return literal;
  const unwrapped = unwrapExpression(node);
  if (Option.isSome(unwrapped) && unwrapped.value.type === "Identifier") {
    const binding = resolveLexicalBinding(unwrapped.value, scopeBindings);
    if (binding !== undefined && binding.kind === "string") {
      return Option.some(binding.value);
    }
  }
  return Option.none();
}

function resolveRegexPatternValue(
  node: unknown,
  scopeBindings: ScopeBindingsMap,
): Option.Option<string> {
  const literal = literalRegexPatternValue(node);
  if (Option.isSome(literal)) return literal;
  const unwrapped = unwrapExpression(node);
  if (Option.isSome(unwrapped) && unwrapped.value.type === "Identifier") {
    const binding = resolveLexicalBinding(unwrapped.value, scopeBindings);
    if (binding !== undefined && binding.kind === "regex") {
      return Option.some(binding.value);
    }
  }
  return Option.none();
}

function isNewlineSeparatorArg(
  node: unknown,
  scopeBindings: ScopeBindingsMap,
): { readonly isNewline: boolean; readonly isBlankLine: boolean } {
  const str = resolveStringValue(node, scopeBindings);
  if (Option.isSome(str)) {
    const isNewline = str.value.includes("\n") || str.value.includes("\r");
    const isBlankLine =
      str.value.includes("\n\n") || str.value.includes("\r\n\r\n") || str.value.includes("\r\r");
    return { isNewline, isBlankLine };
  }
  const regex = resolveRegexPatternValue(node, scopeBindings);
  if (Option.isSome(regex) && NEWLINE_REGEX_PATTERN.test(regex.value)) {
    return {
      isNewline: true,
      isBlankLine: BLANK_LINE_SPLIT_REGEX_PATTERN.test(regex.value),
    };
  }
  return { isNewline: false, isBlankLine: false };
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

function nonCallbackEnclosingFunctions(node: ESTree.Node): ReadonlyArray<ESTree.Node> {
  const owners: Array<ESTree.Node> = [];
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (FUNCTION_TYPES.has(current.type)) {
      const isInlineCallback =
        (current.type === "ArrowFunctionExpression" ||
          (current.type === "FunctionExpression" && current.id === null)) &&
        current.parent?.type === "CallExpression" &&
        current.parent.arguments.includes(current as ESTree.Expression);
      if (!isInlineCallback) {
        owners.push(current);
      }
    }
    current = current.parent;
  }
  return owners;
}

/**
 * Returns true if `candidate` shares a nearby non-callback execution scope with `anchor`
 * (same function, nested helper inside it, or both executing at module top level — including
 * inline array/stream callbacks such as `text.split("\n").filter(line => ...)`).
 */
function isScopeAdjacent(anchor: ESTree.Node, candidate: ESTree.Node): boolean {
  const anchorFns = nonCallbackEnclosingFunctions(anchor);
  const candidateFns = nonCallbackEnclosingFunctions(candidate);
  if (anchorFns.length === 0 && candidateFns.length === 0) return true;
  if (anchorFns.length === 0 || candidateFns.length === 0) return false;
  const anchorNearby = new Set(anchorFns.slice(0, 2));
  return candidateFns.slice(0, 2).some((fn) => anchorNearby.has(fn));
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

function receiverIdentifierName(node: ESTree.CallExpression): string | undefined {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return undefined;
  const obj = unwrapExpression(callee.value.object);
  if (Option.isNone(obj)) return undefined;
  if (obj.value.type === "Identifier") return obj.value.name;
  if (obj.value.type === "MemberExpression" && obj.value.property.type === "Identifier") {
    return obj.value.property.name;
  }
  return undefined;
}

interface SseDataCheckCandidate {
  readonly node: ESTree.CallExpression;
  readonly ambiguousDataPrefix: boolean;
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
    const scopeBindings: ScopeBindingsMap = new Map();
    const newlineSplitters: Array<{ readonly node: ESTree.Node; readonly blankLine: boolean }> = [];
    const callExpressions: Array<ESTree.CallExpression> = [];
    const binaryExpressions: Array<ESTree.BinaryExpression> = [];
    const embeddedSseTemplates: Array<ESTree.Node> = [];
    const dataUriEvidenceNodes: Array<ESTree.Node> = [];
    const ssePayloadEvidenceNodes: Array<ESTree.Node> = [];

    const recordScopedBinding = (
      scope: ESTree.Node | undefined,
      name: string,
      value: ConstBinding | null,
    ) => {
      if (scope === undefined) return;
      let bindings = scopeBindings.get(scope);
      if (bindings === undefined) {
        bindings = new Map();
        scopeBindings.set(scope, bindings);
      }
      if (bindings.has(name)) {
        bindings.set(name, null);
        return;
      }
      bindings.set(name, value);
    };

    const recordFunctionParams = (
      node: ESTree.Node & { readonly params: ReadonlyArray<unknown> },
    ) => {
      const names: Array<string> = [];
      for (const param of node.params) {
        collectPatternBindingNames(param, names);
      }
      for (const name of names) {
        recordScopedBinding(node, name, null);
      }
    };

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = literalStringValue(node.source);
        if (Option.isSome(source) && CANONICAL_SSE_MODULES.has(source.value)) {
          hasCanonicalSseImport = true;
        }
      },

      FunctionDeclaration(node) {
        recordFunctionParams(node);
      },

      FunctionExpression(node) {
        recordFunctionParams(node);
      },

      ArrowFunctionExpression(node) {
        recordFunctionParams(node);
      },

      CatchClause(node) {
        if (node.param === null || node.param === undefined) return;
        const names: Array<string> = [];
        collectPatternBindingNames(node.param, names);
        for (const name of names) {
          recordScopedBinding(node, name, null);
        }
      },

      VariableDeclarator(node) {
        const parent = node.parent;
        const isVar = parent?.type === "VariableDeclaration" && parent.kind === "var";
        const scope = enclosingScopeForKind(node, isVar ? VAR_SCOPE_TYPES : BLOCK_SCOPE_TYPES);
        if (node.id.type !== "Identifier") {
          const names: Array<string> = [];
          collectPatternBindingNames(node.id, names);
          for (const name of names) {
            recordScopedBinding(scope, name, null);
          }
          return;
        }
        if (parent?.type !== "VariableDeclaration" || parent.kind !== "const") {
          recordScopedBinding(scope, node.id.name, null);
          return;
        }
        if (node.init === null || node.init === undefined) {
          recordScopedBinding(scope, node.id.name, null);
          return;
        }
        const str = literalStringValue(node.init);
        if (Option.isSome(str)) {
          recordScopedBinding(scope, node.id.name, { kind: "string", value: str.value });
          return;
        }
        const regex = literalRegexPatternValue(node.init);
        if (Option.isSome(regex)) {
          recordScopedBinding(scope, node.id.name, { kind: "regex", value: regex.value });
          return;
        }
        recordScopedBinding(scope, node.id.name, null);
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

      NewExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (
          Option.isSome(callee) &&
          callee.value.type === "Identifier" &&
          callee.value.name === "URL"
        ) {
          dataUriEvidenceNodes.push(node);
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
            newlineSplitters.push({ node, blankLine: false });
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
          binaryExpressions.push(node);
        }
      },

      CallExpression(node) {
        callExpressions.push(node);
      },

      "Program:exit"() {
        const sseDataChecks: Array<SseDataCheckCandidate> = [];
        const eventStreamTypeChecks: Array<ESTree.Node> = [];
        const colonIndexChecks: Array<ESTree.Node> = [];
        const fieldNameChecks: Array<{ readonly node: ESTree.Node; readonly field: string }> = [];

        for (const node of binaryExpressions) {
          const left = resolveStringValue(node.left, scopeBindings);
          const right = resolveStringValue(node.right, scopeBindings);
          if (
            (Option.isSome(left) && isEventStreamString(left.value)) ||
            (Option.isSome(right) && isEventStreamString(right.value))
          ) {
            eventStreamTypeChecks.push(node);
          }
          if (node.operator === "===" || node.operator === "==") {
            const value = Option.isSome(left)
              ? left.value
              : Option.isSome(right)
                ? right.value
                : undefined;
            if (value === "data" || value === "event" || value === "id" || value === "retry") {
              fieldNameChecks.push({ node, field: value });
            }
          }
        }

        for (const node of callExpressions) {
          const callee = unwrapExpression(node.callee);
          if (Option.isNone(callee)) continue;

          if (callee.value.type === "Identifier" && callee.value.name === "createInterface") {
            newlineSplitters.push({ node, blankLine: false });
            continue;
          }

          if (callee.value.type !== "MemberExpression") continue;
          const method = resolvePropertyName(sourceCode, callee.value.property);
          if (Option.isNone(method)) continue;
          const firstArg = node.arguments[0];

          if (method.value === "parse") {
            const obj = unwrapExpression(callee.value.object);
            if (
              Option.isSome(obj) &&
              obj.value.type === "Identifier" &&
              obj.value.name === "JSON"
            ) {
              ssePayloadEvidenceNodes.push(node);
            }
            continue;
          }

          if (method.value === "slice" || method.value === "substring") {
            if (
              firstArg !== undefined &&
              firstArg.type === "Literal" &&
              (firstArg.value === 5 || firstArg.value === 6)
            ) {
              ssePayloadEvidenceNodes.push(node);
            }
            continue;
          }

          if (method.value === "createInterface") {
            newlineSplitters.push({ node, blankLine: false });
            continue;
          }

          if (method.value === "split" && firstArg !== undefined) {
            const newlineInfo = isNewlineSeparatorArg(firstArg, scopeBindings);
            if (newlineInfo.isNewline) {
              newlineSplitters.push({ node, blankLine: newlineInfo.isBlankLine });
              if (newlineInfo.isBlankLine) ssePayloadEvidenceNodes.push(node);
            }
            continue;
          }

          if (method.value === "startsWith" && firstArg !== undefined) {
            const arg = resolveStringValue(firstArg, scopeBindings);
            if (Option.isSome(arg)) {
              if (isSseDataPrefixString(arg.value)) {
                sseDataChecks.push({ node, ambiguousDataPrefix: arg.value === "data:" });
                continue;
              }
              if (isEventStreamString(arg.value)) {
                eventStreamTypeChecks.push(node);
                continue;
              }
              if (SSE_MARKER_PREFIXES.has(arg.value)) {
                ssePayloadEvidenceNodes.push(node);
                continue;
              }
              const lowered = arg.value.toLowerCase();
              if (URI_SCHEME_PREFIXES.some((prefix) => lowered.startsWith(prefix))) {
                dataUriEvidenceNodes.push(node);
              }
            }
            continue;
          }

          if (
            (method.value === "includes" || method.value === "indexOf") &&
            firstArg !== undefined
          ) {
            const arg = resolveStringValue(firstArg, scopeBindings);
            if (Option.isSome(arg)) {
              if (isEventStreamString(arg.value)) {
                eventStreamTypeChecks.push(node);
                continue;
              }
              if (method.value === "indexOf" && arg.value === ":") {
                colonIndexChecks.push(node);
                continue;
              }
              const lowered = arg.value.toLowerCase();
              if (lowered.includes("base64") || lowered === ";base64,") {
                dataUriEvidenceNodes.push(node);
              }
            }
            continue;
          }

          if (method.value === "test" || method.value === "exec") {
            const pattern = resolveRegexPatternValue(callee.value.object, scopeBindings);
            if (Option.isSome(pattern)) {
              if (isSseDataLineRegex(pattern.value)) {
                sseDataChecks.push({ node, ambiguousDataPrefix: false });
                continue;
              }
              if (DATA_URI_REGEX_HINT.test(pattern.value)) {
                dataUriEvidenceNodes.push(node);
                continue;
              }
              if (EVENT_STREAM_REGEX_PATTERN.test(pattern.value)) {
                eventStreamTypeChecks.push(node);
                continue;
              }
            }
            continue;
          }

          if ((method.value === "replace" || method.value === "match") && firstArg !== undefined) {
            const pattern = resolveRegexPatternValue(firstArg, scopeBindings);
            if (Option.isSome(pattern)) {
              if (isSseDataLineRegex(pattern.value)) {
                sseDataChecks.push({ node, ambiguousDataPrefix: false });
                continue;
              }
              if (DATA_URI_REGEX_HINT.test(pattern.value)) {
                dataUriEvidenceNodes.push(node);
                continue;
              }
              if (EVENT_STREAM_REGEX_PATTERN.test(pattern.value)) {
                eventStreamTypeChecks.push(node);
                continue;
              }
            }
          }
        }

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
            isScopeAdjacent(check.node, splitter.node),
          );
          if (!adjacentSplitter && !hasEventStreamCheck) continue;

          if (check.ambiguousDataPrefix && !hasEventStreamCheck && !mentionsEventStreamLiteral) {
            const hasStrongSseEvidence = ssePayloadEvidenceNodes.some((evidence) =>
              isScopeAdjacent(check.node, evidence),
            );
            if (!hasStrongSseEvidence) {
              const receiverName = receiverIdentifierName(check.node);
              const looksLikeUriReceiver =
                receiverName !== undefined && URI_RECEIVER_NAME_PATTERN.test(receiverName);
              const hasUriEvidence =
                looksLikeUriReceiver ||
                dataUriEvidenceNodes.some((evidence) => isScopeAdjacent(check.node, evidence));
              if (hasUriEvidence) continue;
            }
          }

          reportOnce(check.node);
        }

        for (const typeCheck of eventStreamTypeChecks) {
          const adjacentSplitter = newlineSplitters.some((splitter) =>
            isScopeAdjacent(typeCheck, splitter.node),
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
