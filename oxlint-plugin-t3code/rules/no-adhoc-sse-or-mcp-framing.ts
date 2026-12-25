import {
  defineRule,
  type Definition,
  type ESTree,
  type Scope,
  type SourceCode,
  type Variable,
} from "@oxlint/plugins";
import * as Option from "effect/Option";

import { unwrapExpression } from "../utils.ts";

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

const TYPE_ONLY_NODE_TYPES = new Set([
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeParameter",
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

const MAX_CONST_ALIAS_DEPTH = 4;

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

function literalNumberValue(
  sourceCode: SourceCode,
  node: unknown,
  seen: Set<Variable>,
): Option.Option<number> {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return Option.none();
  const expr = unwrapped.value;
  if (expr.type === "Literal" && typeof expr.value === "number") {
    return Option.some(expr.value);
  }
  if (
    expr.type === "MemberExpression" &&
    Option.contains(resolveMemberName(sourceCode, expr, seen), "length")
  ) {
    return Option.map(resolveStringValue(sourceCode, expr.object, seen), (value) => value.length);
  }
  return Option.none();
}

function isGlobalRegExpCallee(sourceCode: SourceCode, callee: unknown): boolean {
  const unwrapped = unwrapExpression(callee);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "Identifier") return false;
  if (unwrapped.value.name !== "RegExp") return false;
  const variable = resolveVariableReference(sourceCode, unwrapped.value);
  return variable === undefined || variable.defs.every(isTypeOnlyDefinition);
}

function normalizeRegExpPattern(pattern: string): Option.Option<string> {
  if (pattern.length > 1024) return Option.none();
  try {
    return Option.some(new RegExp(pattern).source);
  } catch {
    return Option.none();
  }
}

function literalRegexPatternValue(
  sourceCode: SourceCode,
  node: unknown,
  seen: Set<Variable>,
): Option.Option<string> {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return Option.none();
  const expr = unwrapped.value;
  if (expr.type === "Literal" && "regex" in expr && expr.regex) {
    return Option.some(expr.regex.pattern);
  }
  if (
    (expr.type === "NewExpression" || expr.type === "CallExpression") &&
    expr.arguments.length >= 1 &&
    isGlobalRegExpCallee(sourceCode, expr.callee)
  ) {
    const patternArg = expr.arguments[0];
    const str = resolveStringValue(sourceCode, patternArg, seen);
    if (Option.isSome(str)) return normalizeRegExpPattern(str.value);
    return resolveRegexPatternValue(sourceCode, patternArg, seen);
  }
  return Option.none();
}

function isTypeOnlyDefinition(def: Definition): boolean {
  if (String(def.type) === "Type") return true;
  if (TYPE_ONLY_NODE_TYPES.has(def.node.type)) return true;
  if (def.type === "ImportBinding") {
    if (def.parent?.type === "ImportDeclaration" && def.parent.importKind === "type") {
      return true;
    }
    if (def.node.type === "ImportSpecifier" && def.node.importKind === "type") {
      return true;
    }
  }
  return false;
}

function resolveVariableReference(
  sourceCode: SourceCode,
  identifier: ESTree.Node,
): Variable | undefined {
  // getScope can return a scope nested in the reference's, as a switch's is for its discriminant.
  for (
    let scope: Scope | null = sourceCode.getScope(identifier);
    scope !== null;
    scope = scope.upper
  ) {
    const reference = scope.references.find((candidate) => candidate.identifier === identifier);
    if (reference !== undefined) {
      return reference.resolved ?? undefined;
    }
  }
  return undefined;
}

function resolveConstInit(
  sourceCode: SourceCode,
  node: unknown,
  seen = new Set<Variable>(),
  depth = 0,
): Option.Option<ESTree.Node> {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return Option.none();
  const expr = unwrapped.value;
  if (expr.type !== "Identifier") return unwrapped;
  if (depth >= MAX_CONST_ALIAS_DEPTH) return Option.none();
  const variable = resolveVariableReference(sourceCode, expr);
  if (variable === undefined || seen.has(variable)) return Option.none();
  const valueDefs = variable.defs.filter((def) => !isTypeOnlyDefinition(def));
  if (valueDefs.length !== 1) return Option.none();
  const def = valueDefs[0];
  if (
    def === undefined ||
    def.type !== "Variable" ||
    def.node.type !== "VariableDeclarator" ||
    def.node.id.type !== "Identifier" ||
    def.parent?.type !== "VariableDeclaration" ||
    def.parent.kind !== "const" ||
    def.node.init === null
  ) {
    return Option.none();
  }
  seen.add(variable);
  return resolveConstInit(sourceCode, def.node.init, seen, depth + 1);
}

function resolveStringValue(
  sourceCode: SourceCode,
  node: unknown,
  seen = new Set<Variable>(),
): Option.Option<string> {
  return Option.flatMap(resolveConstInit(sourceCode, node, seen), literalStringValue);
}

function resolveNumberValue(
  sourceCode: SourceCode,
  node: unknown,
  seen = new Set<Variable>(),
): Option.Option<number> {
  return Option.flatMap(resolveConstInit(sourceCode, node, seen), (expr) =>
    literalNumberValue(sourceCode, expr, seen),
  );
}

function resolveRegexPatternValue(
  sourceCode: SourceCode,
  node: unknown,
  seen = new Set<Variable>(),
): Option.Option<string> {
  return Option.flatMap(resolveConstInit(sourceCode, node, seen), (expr) =>
    literalRegexPatternValue(sourceCode, expr, seen),
  );
}

function resolveMemberName(
  sourceCode: SourceCode,
  member: ESTree.MemberExpression,
  seen = new Set<Variable>(),
): Option.Option<string> {
  if (!member.computed) {
    return member.property.type === "Identifier"
      ? Option.some(member.property.name)
      : Option.none();
  }
  return resolveStringValue(sourceCode, member.property, seen);
}

function isNewlineSeparatorArg(
  sourceCode: SourceCode,
  node: unknown,
): { readonly isNewline: boolean; readonly isBlankLine: boolean } {
  const str = resolveStringValue(sourceCode, node);
  if (Option.isSome(str)) {
    const isNewline = str.value.includes("\n") || str.value.includes("\r");
    const isBlankLine =
      str.value.includes("\n\n") || str.value.includes("\r\n\r\n") || str.value.includes("\r\r");
    return { isNewline, isBlankLine };
  }
  const regex = resolveRegexPatternValue(sourceCode, node);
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

function executionScopeChain(node: ESTree.Node): ReadonlyArray<ESTree.Node> {
  const owners: Array<ESTree.Node> = [];
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (
      current.type === "StaticBlock" ||
      current.type === "PropertyDefinition" ||
      current.type === "ClassDeclaration" ||
      current.type === "ClassExpression"
    ) {
      if (
        current.type === "StaticBlock" ||
        current.type === "PropertyDefinition" ||
        owners.length === 0
      ) {
        owners.push(current);
      }
      break;
    }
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
 * Returns true if `candidate` shares the same non-callback execution scope with `anchor` or is a
 * direct parent/child nested helper inside it (never unrelated sibling functions or class/static
 * block boundaries).
 */
function isScopeAdjacent(anchor: ESTree.Node, candidate: ESTree.Node): boolean {
  const anchorChain = executionScopeChain(anchor);
  const candidateChain = executionScopeChain(candidate);
  const anchorOwner = anchorChain[0];
  const candidateOwner = candidateChain[0];
  if (anchorOwner === undefined && candidateOwner === undefined) return true;
  if (anchorOwner === undefined || candidateOwner === undefined) return false;
  if (anchorOwner === candidateOwner) return true;
  return anchorChain[1] === candidateOwner || candidateChain[1] === anchorOwner;
}

function isMemberNamed(
  sourceCode: SourceCode,
  node: ESTree.Node,
  name: string,
): node is ESTree.MemberExpression {
  if (node.type !== "MemberExpression") return false;
  const prop = resolveMemberName(sourceCode, node);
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
  readonly node: ESTree.Node;
  readonly receiverNode: ESTree.CallExpression;
  readonly ambiguousDataPrefix: boolean;
}

function classifyPrefixEvidence(
  node: ESTree.Node,
  receiverNode: ESTree.CallExpression,
  prefix: string,
  sseDataChecks: Array<SseDataCheckCandidate>,
  eventStreamTypeChecks: Array<ESTree.Node>,
  ssePayloadEvidenceNodes: Array<ESTree.Node>,
  dataUriEvidenceNodes: Array<ESTree.Node>,
): void {
  if (isSseDataPrefixString(prefix)) {
    sseDataChecks.push({ node, receiverNode, ambiguousDataPrefix: prefix === "data:" });
    return;
  }
  if (isEventStreamString(prefix)) {
    eventStreamTypeChecks.push(node);
    return;
  }
  if (SSE_MARKER_PREFIXES.has(prefix)) {
    ssePayloadEvidenceNodes.push(node);
    return;
  }
  const lowered = prefix.toLowerCase();
  if (URI_SCHEME_PREFIXES.some((scheme) => lowered.startsWith(scheme))) {
    dataUriEvidenceNodes.push(node);
  }
}

function extractZeroIndexOfPrefix(
  sourceCode: SourceCode,
  expr: ESTree.Node,
  otherSide: ESTree.Node,
): Option.Option<{ readonly call: ESTree.CallExpression; readonly prefix: string }> {
  const otherNum = resolveNumberValue(sourceCode, otherSide);
  if (Option.isNone(otherNum) || otherNum.value !== 0) return Option.none();
  const unwrapped = unwrapExpression(expr);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "CallExpression") return Option.none();
  const call = unwrapped.value;
  const callee = unwrapExpression(call.callee);
  if (Option.isNone(callee) || !isMemberNamed(sourceCode, callee.value, "indexOf")) {
    return Option.none();
  }
  const firstArg = call.arguments[0];
  if (firstArg === undefined) return Option.none();
  const prefix = resolveStringValue(sourceCode, firstArg);
  return Option.isSome(prefix) ? Option.some({ call, prefix: prefix.value }) : Option.none();
}

function extractZeroSlicePrefix(
  sourceCode: SourceCode,
  expr: ESTree.Node,
  otherSide: ESTree.Node,
): Option.Option<{ readonly call: ESTree.CallExpression; readonly prefix: string }> {
  const prefix = resolveStringValue(sourceCode, otherSide);
  if (Option.isNone(prefix)) return Option.none();
  const unwrapped = unwrapExpression(expr);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "CallExpression") return Option.none();
  const call = unwrapped.value;
  const callee = unwrapExpression(call.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return Option.none();
  const method = resolveMemberName(sourceCode, callee.value);
  if (
    Option.isNone(method) ||
    (method.value !== "slice" && method.value !== "substring" && method.value !== "substr")
  ) {
    return Option.none();
  }
  const start = resolveNumberValue(sourceCode, call.arguments[0]);
  const end = resolveNumberValue(sourceCode, call.arguments[1]);
  if (
    Option.isSome(start) &&
    start.value === 0 &&
    Option.isSome(end) &&
    end.value === prefix.value.length
  ) {
    return Option.some({ call, prefix: prefix.value });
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
    const eventStreamLiteralNodes: Array<ESTree.Node> = [];
    const newlineSplitters: Array<{ readonly node: ESTree.Node; readonly blankLine: boolean }> = [];
    const callExpressions: Array<ESTree.CallExpression> = [];
    const binaryExpressions: Array<ESTree.BinaryExpression> = [];
    const embeddedSseTemplates: Array<ESTree.Node> = [];
    const dataUriEvidenceNodes: Array<ESTree.Node> = [];
    const ssePayloadEvidenceNodes: Array<ESTree.Node> = [];

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = literalStringValue(node.source);
        if (Option.isSome(source) && CANONICAL_SSE_MODULES.has(source.value)) {
          hasCanonicalSseImport = true;
        }
      },

      Literal(node) {
        if (
          typeof node.value === "string" &&
          node.value.toLowerCase().includes("text/event-stream")
        ) {
          eventStreamLiteralNodes.push(node);
        }
      },

      TemplateLiteral(node) {
        const raw = node.quasis.map((quasi) => quasi.value.raw).join("");
        if (raw.toLowerCase().includes("text/event-stream")) {
          eventStreamLiteralNodes.push(node);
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
          const left = resolveStringValue(sourceCode, node.left);
          const right = resolveStringValue(sourceCode, node.right);
          if (
            (Option.isSome(left) && isEventStreamString(left.value)) ||
            (Option.isSome(right) && isEventStreamString(right.value))
          ) {
            eventStreamTypeChecks.push(node);
          }
          const prefixCheck = Option.orElse(
            Option.orElse(extractZeroIndexOfPrefix(sourceCode, node.left, node.right), () =>
              extractZeroIndexOfPrefix(sourceCode, node.right, node.left),
            ),
            () =>
              Option.orElse(extractZeroSlicePrefix(sourceCode, node.left, node.right), () =>
                extractZeroSlicePrefix(sourceCode, node.right, node.left),
              ),
          );
          if (Option.isSome(prefixCheck)) {
            classifyPrefixEvidence(
              node,
              prefixCheck.value.call,
              prefixCheck.value.prefix,
              sseDataChecks,
              eventStreamTypeChecks,
              ssePayloadEvidenceNodes,
              dataUriEvidenceNodes,
            );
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
          const method = resolveMemberName(sourceCode, callee.value);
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
            const start = resolveNumberValue(sourceCode, firstArg);
            if (Option.isSome(start) && (start.value === 5 || start.value === 6)) {
              ssePayloadEvidenceNodes.push(node);
            }
            continue;
          }

          if (method.value === "createInterface") {
            newlineSplitters.push({ node, blankLine: false });
            continue;
          }

          if (method.value === "split" && firstArg !== undefined) {
            const newlineInfo = isNewlineSeparatorArg(sourceCode, firstArg);
            if (newlineInfo.isNewline) {
              newlineSplitters.push({ node, blankLine: newlineInfo.isBlankLine });
              if (newlineInfo.isBlankLine) ssePayloadEvidenceNodes.push(node);
            }
            continue;
          }

          if (method.value === "startsWith" && firstArg !== undefined) {
            const arg = resolveStringValue(sourceCode, firstArg);
            if (Option.isSome(arg)) {
              classifyPrefixEvidence(
                node,
                node,
                arg.value,
                sseDataChecks,
                eventStreamTypeChecks,
                ssePayloadEvidenceNodes,
                dataUriEvidenceNodes,
              );
            }
            continue;
          }

          if (
            (method.value === "includes" || method.value === "indexOf") &&
            firstArg !== undefined
          ) {
            const arg = resolveStringValue(sourceCode, firstArg);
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
            const pattern = resolveRegexPatternValue(sourceCode, callee.value.object);
            if (Option.isSome(pattern)) {
              if (isSseDataLineRegex(pattern.value)) {
                sseDataChecks.push({ node, receiverNode: node, ambiguousDataPrefix: false });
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
            const pattern = resolveRegexPatternValue(sourceCode, firstArg);
            if (Option.isSome(pattern)) {
              if (isSseDataLineRegex(pattern.value)) {
                sseDataChecks.push({ node, receiverNode: node, ambiguousDataPrefix: false });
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

        for (const check of sseDataChecks) {
          const adjacentSplitter = newlineSplitters.some((splitter) =>
            isScopeAdjacent(check.node, splitter.node),
          );
          const adjacentEventStreamCheck = eventStreamTypeChecks.some((typeCheck) =>
            isScopeAdjacent(check.node, typeCheck),
          );
          if (!adjacentSplitter && !adjacentEventStreamCheck) continue;

          const adjacentEventStreamLiteral = eventStreamLiteralNodes.some((literal) =>
            isScopeAdjacent(check.node, literal),
          );
          if (
            check.ambiguousDataPrefix &&
            !adjacentEventStreamCheck &&
            !adjacentEventStreamLiteral
          ) {
            const hasStrongSseEvidence = ssePayloadEvidenceNodes.some((evidence) =>
              isScopeAdjacent(check.node, evidence),
            );
            if (!hasStrongSseEvidence) {
              const receiverName = receiverIdentifierName(check.receiverNode);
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

        if (eventStreamLiteralNodes.length > 0 && newlineSplitters.length > 0) {
          const dataFieldChecks = fieldNameChecks.filter((entry) => entry.field === "data");
          for (const dataCheck of dataFieldChecks) {
            const hasAdjacentSplitter = newlineSplitters.some((splitter) =>
              isScopeAdjacent(dataCheck.node, splitter.node),
            );
            const hasAdjacentColon = colonIndexChecks.some((colon) =>
              isScopeAdjacent(dataCheck.node, colon),
            );
            const hasAdjacentOtherField = fieldNameChecks.some(
              (other) => other.field !== "data" && isScopeAdjacent(dataCheck.node, other.node),
            );
            if (hasAdjacentSplitter && hasAdjacentColon && hasAdjacentOtherField) {
              reportOnce(dataCheck.node);
            }
          }
        }
      },
    };
  },
});
