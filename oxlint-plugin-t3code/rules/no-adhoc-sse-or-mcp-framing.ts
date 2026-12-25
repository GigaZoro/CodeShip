import { defineRule, type ESTree, type SourceCode, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  chainRoot,
  isGlobal,
  resolveConstAliases,
  resolvePropertyName,
  resolveStringValue,
  resolveVariableReference,
  unwrapExpression,
} from "../utils.ts";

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

const TEST_REGISTRATION_ROOTS = new Set([
  "it",
  "test",
  "describe",
  "suite",
  "beforeEach",
  "afterEach",
  "beforeAll",
  "afterAll",
]);

/**
 * Combinator / pipeline methods whose anonymous callback argument runs inline as part of the
 * surrounding expression rather than defining an independent top-level operation or test case.
 */
const INLINE_PIPELINE_METHODS = new Set([
  "map",
  "flatMap",
  "filter",
  "filterMap",
  "forEach",
  "reduce",
  "reduceRight",
  "find",
  "findIndex",
  "some",
  "every",
  "sort",
  "tap",
  "runForEach",
  "runFold",
  "runFoldEffect",
  "mapEffect",
  "catch",
  "catchAll",
  "catchIf",
  "catchTag",
  "catchTags",
  "catchCause",
  "andThen",
  "then",
  "finally",
  "pipe",
  "orElse",
  "match",
  "matchEffect",
  "replace",
  "replaceAll",
  "takeWhile",
  "dropWhile",
  "mapAccum",
  "unfold",
  "suspend",
  "sync",
  "try",
  "tryPromise",
  "scoped",
  "acquireRelease",
  "gen",
  "unwrap",
  "forkScoped",
  "forkChild",
  "fork",
  "ensuring",
  "onInterrupt",
  "timeoutOrElse",
  "withSpan",
  "annotateSpans",
]);

const BODY_READ_METHODS = new Set([
  "text",
  "arrayBuffer",
  "bytes",
  "getReader",
  "decode",
  "decodeText",
]);

const BODY_READ_PROPERTIES = new Set(["body", "stream", "decodeText"]);

const NEWLINE_REGEX_PATTERN = /\\r|\\n/u;
const BLANK_LINE_SPLIT_REGEX_PATTERN = /(?:\\r\??\\n|\\n){2}|(?:\\r){2}/u;
// Match explicit data-URI media/encoding syntax (or RFC 2397 `data:[^,;]*` mediatype
// captures) instead of bare `,` / `;` so regex quantifiers like `\s{0,1}` and HTTP
// media-type parameter checks like `/^text\/event-stream\s*(?:;|$)/i` are not
// misclassified as data URIs.
const DATA_URI_REGEX_HINT =
  /data:(?:(?:image|video|audio|text|application|font|multipart)\\\/|(?:\((?:\?:)?)?\[\^[^\]\r\n]*,)|;(?:base64\b|charset=)/iu;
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
const COLON_SPLIT_REGEX_PATTERN = /^\^?:(?:\\s| )?[*?+]?$/u;
const EMBEDDED_EVENT_STREAM_PATTERN = /text\/event-stream/iu;
const EMBEDDED_SSE_DATA_PATTERN =
  /(?:startsWith\s*\(\s*["']data: ?["']|field\s*===\s*["']data["'])/u;
const EMBEDDED_LINE_PARSE_PATTERN = /(?:\.split\s*\(|charCodeAt\s*\(|splitLines)/u;

const MAX_REGEX_DEPTH = 4;
const MAX_CALL_GRAPH_DEPTH = 2;

interface RegexInfo {
  readonly pattern: string;
  readonly flags: string;
}

function literalStringValue(node: ESTree.Node): Option.Option<string> {
  if (node.type === "Literal" && typeof node.value === "string") {
    return Option.some(node.value);
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return Option.fromNullishOr(node.quasis[0]?.value.cooked);
  }
  return Option.none();
}

function resolveNumberValue(sourceCode: SourceCode, node: unknown): Option.Option<number> {
  const resolved = resolveConstAliases(sourceCode, node);
  if (Option.isNone(resolved)) return Option.none();
  const expr = resolved.value;
  if (expr.type === "Literal" && typeof expr.value === "number") {
    return Option.some(expr.value);
  }
  if (
    expr.type === "MemberExpression" &&
    Option.contains(resolvePropertyName(sourceCode, expr.property), "length")
  ) {
    return Option.map(resolveStringValue(sourceCode, expr.object), (value) => value.length);
  }
  return Option.none();
}

function normalizeRegExpPattern(pattern: string): Option.Option<string> {
  if (pattern.length > 1024) return Option.none();
  try {
    return Option.some(new RegExp(pattern).source);
  } catch {
    return Option.none();
  }
}

function resolveRegexInfo(
  sourceCode: SourceCode,
  node: unknown,
  depth = 0,
): Option.Option<RegexInfo> {
  if (depth > MAX_REGEX_DEPTH) return Option.none();
  const resolved = resolveConstAliases(sourceCode, node);
  if (Option.isNone(resolved)) return Option.none();
  const expr = resolved.value;
  if (expr.type === "Literal" && "regex" in expr && expr.regex) {
    return Option.some({ pattern: expr.regex.pattern, flags: expr.regex.flags });
  }
  if (
    (expr.type === "NewExpression" || expr.type === "CallExpression") &&
    expr.arguments.length >= 1 &&
    Option.exists(unwrapExpression(expr.callee), (callee) => isGlobal(sourceCode, callee, "RegExp"))
  ) {
    const flagsArg = Option.getOrUndefined(resolveStringValue(sourceCode, expr.arguments[1]));
    const arg0 = resolveConstAliases(sourceCode, expr.arguments[0]);
    if (Option.isNone(arg0)) return Option.none();
    const str = literalStringValue(arg0.value);
    if (Option.isSome(str)) {
      return Option.map(normalizeRegExpPattern(str.value), (pattern) => ({
        pattern,
        flags: flagsArg ?? "",
      }));
    }
    return Option.map(resolveRegexInfo(sourceCode, arg0.value, depth + 1), (inner) => ({
      pattern: inner.pattern,
      flags: flagsArg ?? inner.flags,
    }));
  }
  return Option.none();
}

function isNewlineSeparatorArg(
  sourceCode: SourceCode,
  node: unknown,
  allowRegex = true,
): { readonly isNewline: boolean; readonly isBlankLine: boolean } {
  const resolved = resolveConstAliases(sourceCode, node);
  if (Option.isNone(resolved)) return { isNewline: false, isBlankLine: false };
  const str = literalStringValue(resolved.value);
  if (Option.isSome(str)) {
    const isNewline = str.value.includes("\n") || str.value.includes("\r");
    const isBlankLine =
      str.value.includes("\n\n") || str.value.includes("\r\n\r\n") || str.value.includes("\r\r");
    return { isNewline, isBlankLine };
  }
  if (allowRegex) {
    const regex = resolveRegexInfo(sourceCode, resolved.value);
    if (Option.isSome(regex) && NEWLINE_REGEX_PATTERN.test(regex.value.pattern)) {
      return {
        isNewline: true,
        isBlankLine: BLANK_LINE_SPLIT_REGEX_PATTERN.test(regex.value.pattern),
      };
    }
  }
  return { isNewline: false, isBlankLine: false };
}

function isColonSplitSeparatorArg(sourceCode: SourceCode, node: unknown): boolean {
  const resolved = resolveConstAliases(sourceCode, node);
  if (Option.isNone(resolved)) return false;
  const str = literalStringValue(resolved.value);
  if (Option.isSome(str)) {
    return str.value === ":" || str.value === ": ";
  }
  const regex = resolveRegexInfo(sourceCode, resolved.value);
  return Option.isSome(regex) && COLON_SPLIT_REGEX_PATTERN.test(regex.value.pattern);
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

function isTestRegistrationCall(call: ESTree.CallExpression): boolean {
  return Option.exists(chainRoot(call.callee), (root) => TEST_REGISTRATION_ROOTS.has(root));
}

function isEffectFnCall(sourceCode: SourceCode, call: ESTree.CallExpression): boolean {
  const callee = unwrapExpression(call.callee);
  if (Option.isNone(callee)) return false;
  if (callee.value.type === "MemberExpression") {
    const prop = resolvePropertyName(sourceCode, callee.value.property);
    return Option.contains(prop, "fnUntraced") || Option.contains(prop, "fn");
  }
  if (callee.value.type === "CallExpression") {
    const innerCallee = unwrapExpression(callee.value.callee);
    if (Option.isSome(innerCallee) && innerCallee.value.type === "MemberExpression") {
      return Option.contains(resolvePropertyName(sourceCode, innerCallee.value.property), "fn");
    }
  }
  return false;
}

function isInlineContinuationCallback(sourceCode: SourceCode, fnNode: ESTree.Node): boolean {
  if (
    fnNode.type !== "ArrowFunctionExpression" &&
    !(fnNode.type === "FunctionExpression" && fnNode.id === null)
  ) {
    return false;
  }
  const parent = fnNode.parent;
  if (parent?.type !== "CallExpression") return false;
  if (!parent.arguments.includes(fnNode as ESTree.Expression)) return false;
  if (isTestRegistrationCall(parent) || isEffectFnCall(sourceCode, parent)) return false;
  const callee = unwrapExpression(parent.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  const method = resolvePropertyName(sourceCode, callee.value.property);
  return Option.isSome(method) && INLINE_PIPELINE_METHODS.has(method.value);
}

function isHardScopeBoundaryFunction(sourceCode: SourceCode, fnNode: ESTree.Node): boolean {
  const parent = fnNode.parent;
  if (parent?.type !== "CallExpression") return false;
  if (!parent.arguments.includes(fnNode as ESTree.Expression)) return false;
  return isTestRegistrationCall(parent) || isEffectFnCall(sourceCode, parent);
}

function executionScopeChain(
  sourceCode: SourceCode,
  node: ESTree.Node,
): ReadonlyArray<ESTree.Node> {
  const owners: Array<ESTree.Node> = [];
  let current: ESTree.Node | null | undefined = node.parent;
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
      if (!isInlineContinuationCallback(sourceCode, current)) {
        owners.push(current);
        if (isHardScopeBoundaryFunction(sourceCode, current)) {
          break;
        }
      }
    }
    current = current.parent;
  }
  return owners;
}

function topLevelStatement(node: ESTree.Node): ESTree.Node | undefined {
  let current: ESTree.Node | null | undefined = node;
  while (current !== null && current !== undefined) {
    if (current.parent?.type === "Program") return current;
    current = current.parent;
  }
  return undefined;
}

function enclosingClass(node: ESTree.Node): ESTree.Node | undefined {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "ClassDeclaration" || current.type === "ClassExpression") {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}

function unwrapCallableDefinition(
  sourceCode: SourceCode,
  init: ESTree.Expression | null | undefined,
): ESTree.Node | undefined {
  const unwrapped = unwrapExpression(init);
  if (Option.isNone(unwrapped)) return undefined;
  const expr = unwrapped.value;
  if (FUNCTION_TYPES.has(expr.type)) return expr;
  if (expr.type === "CallExpression" && isEffectFnCall(sourceCode, expr)) {
    for (const arg of expr.arguments) {
      const argUnwrapped = unwrapExpression(arg);
      if (Option.isSome(argUnwrapped) && FUNCTION_TYPES.has(argUnwrapped.value.type)) {
        return argUnwrapped.value;
      }
    }
  }
  return undefined;
}

function isMemberNamed(
  sourceCode: SourceCode,
  node: ESTree.Node,
  name: string,
): node is ESTree.MemberExpression {
  if (node.type !== "MemberExpression") return false;
  return Option.contains(resolvePropertyName(sourceCode, node.property), name);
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

function isAcceptHeaderExpression(sourceCode: SourceCode, node: unknown, depth = 0): boolean {
  if (depth > 6) return false;
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;
  if (expr.type === "Identifier") {
    return /accept/iu.test(expr.name);
  }
  if (expr.type === "MemberExpression") {
    const prop = resolvePropertyName(sourceCode, expr.property);
    if (Option.isSome(prop) && prop.value.toLowerCase() === "accept") return true;
    return isAcceptHeaderExpression(sourceCode, expr.object, depth + 1);
  }
  if (expr.type === "CallExpression") {
    const callee = unwrapExpression(expr.callee);
    if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
      const method = resolvePropertyName(sourceCode, callee.value.property);
      if (
        Option.contains(method, "get") &&
        Option.exists(
          resolveStringValue(sourceCode, expr.arguments[0]),
          (header) => header.toLowerCase() === "accept",
        )
      ) {
        return true;
      }
      return isAcceptHeaderExpression(sourceCode, callee.value.object, depth + 1);
    }
  }
  return false;
}

interface SseDataCheckCandidate {
  readonly node: ESTree.Node;
  readonly receiverNode: ESTree.CallExpression;
  readonly ambiguousDataPrefix: boolean;
}

function classifyPrefixEvidence(
  sourceCode: SourceCode,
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
    const callee = unwrapExpression(receiverNode.callee);
    const receiver =
      Option.isSome(callee) && callee.value.type === "MemberExpression"
        ? callee.value.object
        : undefined;
    if (!isAcceptHeaderExpression(sourceCode, receiver)) {
      eventStreamTypeChecks.push(node);
    }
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
  const method = resolvePropertyName(sourceCode, callee.value.property);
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

function isReferencePosition(node: ESTree.Node): boolean {
  const parent = node.parent;
  if (parent === null || parent === undefined) return false;
  if (parent.type === "MemberExpression" && !parent.computed && parent.property === node) {
    return false;
  }
  if (parent.type === "Property" && !parent.computed && parent.key === node && !parent.shorthand) {
    return false;
  }
  if (parent.type === "MethodDefinition" && !parent.computed && parent.key === node) {
    return false;
  }
  if (parent.type === "PropertyDefinition" && !parent.computed && parent.key === node) {
    return false;
  }
  if (parent.type === "FunctionDeclaration" && parent.id === node) return false;
  if (parent.type === "FunctionExpression" && parent.id === node) return false;
  if (parent.type === "VariableDeclarator" && parent.id === node) return false;
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "ImportDefaultSpecifier" ||
    parent.type === "ImportNamespaceSpecifier"
  ) {
    return false;
  }
  return true;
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
    const switchCases: Array<ESTree.SwitchCase> = [];
    const embeddedSseTemplates: Array<ESTree.Node> = [];
    const dataUriEvidenceNodes: Array<ESTree.Node> = [];
    const ssePayloadEvidenceNodes: Array<ESTree.Node> = [];
    const bodyReadOrParseNodes: Array<ESTree.Node> = [];

    const varToFunction = new Map<Variable, ESTree.Node>();
    const classMethods = new Map<ESTree.Node, Map<string, ESTree.Node>>();
    const identifierRefs: Array<ESTree.Node> = [];
    const thisMembers: Array<ESTree.MemberExpression> = [];

    const registerClassMethod = (cls: ESTree.Node, name: string, fnNode: ESTree.Node) => {
      let map = classMethods.get(cls);
      if (map === undefined) {
        map = new Map();
        classMethods.set(cls, map);
      }
      map.set(name, fnNode);
    };

    const scopeChainCache = new WeakMap<ESTree.Node, ReadonlyArray<ESTree.Node>>();
    const chainOf = (node: ESTree.Node): ReadonlyArray<ESTree.Node> => {
      let cached = scopeChainCache.get(node);
      if (cached === undefined) {
        cached = executionScopeChain(sourceCode, node);
        scopeChainCache.set(node, cached);
      }
      return cached;
    };

    const isScopeAdjacent = (anchor: ESTree.Node, candidate: ESTree.Node): boolean => {
      const anchorChain = chainOf(anchor);
      const candidateChain = chainOf(candidate);
      const anchorOwner = anchorChain[0];
      const candidateOwner = candidateChain[0];
      if (anchorOwner === undefined && candidateOwner === undefined) return true;
      if (anchorOwner === undefined || candidateOwner === undefined) return false;
      if (anchorOwner === candidateOwner) return true;
      return anchorChain[1] === candidateOwner || candidateChain[1] === anchorOwner;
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
        for (const variable of sourceCode.getDeclaredVariables(node)) {
          varToFunction.set(variable, node);
        }
      },

      VariableDeclarator(node) {
        if (node.id.type !== "Identifier") return;
        const fnNode = unwrapCallableDefinition(sourceCode, node.init);
        if (fnNode === undefined) return;
        for (const variable of sourceCode.getDeclaredVariables(node)) {
          varToFunction.set(variable, fnNode);
        }
      },

      MethodDefinition(node) {
        if (node.kind === "constructor") return;
        const cls = enclosingClass(node);
        if (cls === undefined) return;
        const name = resolvePropertyName(sourceCode, node.key);
        if (Option.isSome(name)) {
          registerClassMethod(cls, name.value, node.value);
        }
      },

      PropertyDefinition(node) {
        const cls = enclosingClass(node);
        if (cls === undefined) return;
        const fnNode = unwrapCallableDefinition(sourceCode, node.value);
        if (fnNode === undefined) return;
        const name = resolvePropertyName(sourceCode, node.key);
        if (Option.isSome(name)) {
          registerClassMethod(cls, name.value, fnNode);
        }
      },

      Identifier(node) {
        if (isReferencePosition(node)) {
          identifierRefs.push(node);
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
        if (Option.isSome(callee) && callee.value.type === "Identifier") {
          if (callee.value.name === "URL") {
            dataUriEvidenceNodes.push(node);
          } else if (callee.value.name === "TextDecoder") {
            bodyReadOrParseNodes.push(node);
          }
        }
      },

      MemberExpression(node) {
        const obj = unwrapExpression(node.object);
        if (Option.isSome(obj) && obj.value.type === "ThisExpression") {
          thisMembers.push(node);
        }
        const prop = resolvePropertyName(sourceCode, node.property);
        if (Option.isSome(prop)) {
          if (
            prop.value === "splitLines" &&
            Option.isSome(obj) &&
            obj.value.type === "Identifier" &&
            obj.value.name === "Stream"
          ) {
            newlineSplitters.push({ node, blankLine: false });
          } else if (BODY_READ_PROPERTIES.has(prop.value)) {
            bodyReadOrParseNodes.push(node);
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

      SwitchCase(node) {
        if (node.test !== null) {
          switchCases.push(node);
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

        // Build intra-file call/reference edges from scope owners (or top-level statements) to
        // helper functions and sibling class methods so split parsers like `split("\n").map(fn)`,
        // `this.handle(line)`, or `Stream.filter(frameReader(cursor))` stay linked without merging
        // unrelated sibling functions.
        const calleesOfOwner = new Map<ESTree.Node, Set<ESTree.Node>>();
        const addEdge = (from: ESTree.Node, to: ESTree.Node) => {
          if (from === to) return;
          let set = calleesOfOwner.get(from);
          if (set === undefined) {
            set = new Set();
            calleesOfOwner.set(from, set);
          }
          set.add(to);
        };

        const edgeKeyOf = (node: ESTree.Node): ESTree.Node | undefined =>
          chainOf(node)[0] ?? topLevelStatement(node);

        for (const id of identifierRefs) {
          const from = edgeKeyOf(id);
          if (from === undefined) continue;
          const variable = resolveVariableReference(sourceCode, id);
          if (variable === undefined) continue;
          const target = varToFunction.get(variable);
          if (target !== undefined) {
            addEdge(from, target);
            continue;
          }
          const resolved = resolveConstAliases(sourceCode, id);
          if (Option.isSome(resolved) && FUNCTION_TYPES.has(resolved.value.type)) {
            addEdge(from, resolved.value);
          }
        }

        for (const member of thisMembers) {
          const from = edgeKeyOf(member);
          if (from === undefined) continue;
          const cls = enclosingClass(member);
          if (cls === undefined) continue;
          const name = resolvePropertyName(sourceCode, member.property);
          if (Option.isNone(name)) continue;
          const target = classMethods.get(cls)?.get(name.value);
          if (target !== undefined) {
            addEdge(from, target);
          }
        }

        const ownerReaches = (
          fromOwner: ESTree.Node | undefined,
          targetNode: ESTree.Node,
        ): boolean => {
          if (fromOwner === undefined) return false;
          const visited = new Set<ESTree.Node>([fromOwner]);
          let frontier: Array<ESTree.Node> = [fromOwner];
          for (let depth = 0; depth < MAX_CALL_GRAPH_DEPTH && frontier.length > 0; depth += 1) {
            const next: Array<ESTree.Node> = [];
            for (const current of frontier) {
              const edges = calleesOfOwner.get(current);
              if (edges === undefined) continue;
              for (const callee of edges) {
                const calleeChain = chainOf(targetNode);
                if (calleeChain[0] === callee || calleeChain[1] === callee) {
                  return true;
                }
                if (!visited.has(callee)) {
                  visited.add(callee);
                  next.push(callee);
                }
              }
            }
            frontier = next;
          }
          return false;
        };

        const isScopeLinked = (anchor: ESTree.Node, candidate: ESTree.Node): boolean =>
          isScopeAdjacent(anchor, candidate) ||
          ownerReaches(edgeKeyOf(anchor), candidate) ||
          ownerReaches(edgeKeyOf(candidate), anchor);

        const classifyRegexUsage = (
          node: ESTree.CallExpression,
          targetExpr: unknown,
          regex: RegexInfo,
        ) => {
          if (EVENT_STREAM_REGEX_PATTERN.test(regex.pattern)) {
            if (!isAcceptHeaderExpression(sourceCode, targetExpr)) {
              eventStreamTypeChecks.push(node);
            }
            return;
          }
          if (isSseDataLineRegex(regex.pattern)) {
            sseDataChecks.push({ node, receiverNode: node, ambiguousDataPrefix: false });
            if (regex.flags.includes("m")) {
              newlineSplitters.push({ node, blankLine: false });
            }
            return;
          }
          if (DATA_URI_REGEX_HINT.test(regex.pattern)) {
            dataUriEvidenceNodes.push(node);
          }
        };

        for (const node of binaryExpressions) {
          const left = resolveStringValue(sourceCode, node.left);
          const right = resolveStringValue(sourceCode, node.right);
          if (Option.isSome(left) && isEventStreamString(left.value)) {
            if (!isAcceptHeaderExpression(sourceCode, node.right)) {
              eventStreamTypeChecks.push(node);
            }
          } else if (Option.isSome(right) && isEventStreamString(right.value)) {
            if (!isAcceptHeaderExpression(sourceCode, node.left)) {
              eventStreamTypeChecks.push(node);
            }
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
              sourceCode,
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

        for (const switchCase of switchCases) {
          const value = resolveStringValue(sourceCode, switchCase.test);
          if (
            Option.isSome(value) &&
            (value.value === "data" ||
              value.value === "event" ||
              value.value === "id" ||
              value.value === "retry")
          ) {
            fieldNameChecks.push({ node: switchCase, field: value.value });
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

          if (BODY_READ_METHODS.has(method.value)) {
            bodyReadOrParseNodes.push(node);
          }

          if (method.value === "parse") {
            const obj = unwrapExpression(callee.value.object);
            if (
              Option.isSome(obj) &&
              obj.value.type === "Identifier" &&
              obj.value.name === "JSON"
            ) {
              ssePayloadEvidenceNodes.push(node);
              bodyReadOrParseNodes.push(node);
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
            } else if (isColonSplitSeparatorArg(sourceCode, firstArg)) {
              colonIndexChecks.push(node);
            }
            continue;
          }

          if (method.value === "startsWith" && firstArg !== undefined) {
            const arg = resolveStringValue(sourceCode, firstArg);
            if (Option.isSome(arg)) {
              classifyPrefixEvidence(
                sourceCode,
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
                if (!isAcceptHeaderExpression(sourceCode, callee.value.object)) {
                  eventStreamTypeChecks.push(node);
                }
                continue;
              }
              if (method.value === "indexOf") {
                const newlineInfo = isNewlineSeparatorArg(sourceCode, firstArg, false);
                if (newlineInfo.isNewline) {
                  newlineSplitters.push({ node, blankLine: newlineInfo.isBlankLine });
                  if (newlineInfo.isBlankLine) ssePayloadEvidenceNodes.push(node);
                  continue;
                }
                if (arg.value === ":") {
                  colonIndexChecks.push(node);
                  continue;
                }
              }
              const lowered = arg.value.toLowerCase();
              if (lowered.includes("base64") || lowered === ";base64,") {
                dataUriEvidenceNodes.push(node);
              }
            }
            continue;
          }

          if (method.value === "test" || method.value === "exec") {
            const regex = resolveRegexInfo(sourceCode, callee.value.object);
            if (Option.isSome(regex)) {
              classifyRegexUsage(node, firstArg, regex.value);
            }
            continue;
          }

          if (
            (method.value === "replace" ||
              method.value === "match" ||
              method.value === "matchAll") &&
            firstArg !== undefined
          ) {
            const regex = resolveRegexInfo(sourceCode, firstArg);
            if (Option.isSome(regex)) {
              classifyRegexUsage(node, callee.value.object, regex.value);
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
          const linkedSplitter = newlineSplitters.some((splitter) =>
            isScopeLinked(check.node, splitter.node),
          );
          const linkedEventStreamCheck = eventStreamTypeChecks.some((typeCheck) =>
            isScopeLinked(check.node, typeCheck),
          );
          if (!linkedSplitter && !linkedEventStreamCheck) continue;

          const linkedEventStreamLiteral = eventStreamLiteralNodes.some((literal) =>
            isScopeLinked(check.node, literal),
          );
          if (check.ambiguousDataPrefix && !linkedEventStreamCheck && !linkedEventStreamLiteral) {
            const hasStrongSseEvidence = ssePayloadEvidenceNodes.some((evidence) =>
              isScopeLinked(check.node, evidence),
            );
            if (!hasStrongSseEvidence) {
              const receiverName = receiverIdentifierName(check.receiverNode);
              const looksLikeUriReceiver =
                receiverName !== undefined && URI_RECEIVER_NAME_PATTERN.test(receiverName);
              const hasUriEvidence =
                looksLikeUriReceiver ||
                dataUriEvidenceNodes.some((evidence) => isScopeLinked(check.node, evidence));
              if (hasUriEvidence) continue;
            }
          }

          reportOnce(check.node);
        }

        for (const typeCheck of eventStreamTypeChecks) {
          const linkedSplitter = newlineSplitters.some((splitter) =>
            isScopeLinked(typeCheck, splitter.node),
          );
          const linkedBodyWork =
            bodyReadOrParseNodes.some((evidence) => isScopeLinked(typeCheck, evidence)) ||
            ssePayloadEvidenceNodes.some((evidence) => isScopeLinked(typeCheck, evidence)) ||
            sseDataChecks.some((check) => isScopeLinked(typeCheck, check.node)) ||
            colonIndexChecks.some((colon) => isScopeLinked(typeCheck, colon));
          if (linkedSplitter || (!hasCanonicalSseImport && linkedBodyWork)) {
            reportOnce(typeCheck);
          }
        }

        if (eventStreamLiteralNodes.length > 0 && newlineSplitters.length > 0) {
          const dataFieldChecks = fieldNameChecks.filter((entry) => entry.field === "data");
          for (const dataCheck of dataFieldChecks) {
            const hasLinkedSplitter = newlineSplitters.some((splitter) =>
              isScopeLinked(dataCheck.node, splitter.node),
            );
            const hasAdjacentColon = colonIndexChecks.some((colon) =>
              isScopeAdjacent(dataCheck.node, colon),
            );
            const hasAdjacentOtherField = fieldNameChecks.some(
              (other) => other.field !== "data" && isScopeAdjacent(dataCheck.node, other.node),
            );
            if (hasLinkedSplitter && hasAdjacentColon && hasAdjacentOtherField) {
              reportOnce(dataCheck.node);
            }
          }
        }
      },
    };
  },
});
