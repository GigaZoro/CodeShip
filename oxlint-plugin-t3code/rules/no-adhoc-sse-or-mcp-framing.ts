import { defineRule, type ESTree, type SourceCode, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  chainRoot,
  isExpressionWrapper,
  isGlobal,
  resolveConstAliases,
  resolvePropertyName,
  resolveStringValue,
  resolveVariableReference,
  stringLiteralValue,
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

const BODY_READ_METHODS = new Set([
  "text",
  "arrayBuffer",
  "bytes",
  "json",
  "getReader",
  "pipeThrough",
  "pipeTo",
  "decode",
  "decodeText",
]);

const BODY_READ_PROPERTIES = new Set(["decodeText"]);

const STRING_TRANSFORM_METHODS = new Set([
  "toLowerCase",
  "toUpperCase",
  "trim",
  "trimStart",
  "trimEnd",
  "slice",
  "substring",
  "substr",
  "split",
  "replace",
  "replaceAll",
  "toString",
  "join",
]);

const NEWLINE_REGEX_PATTERN = /\\r|\\n/u;
const BLANK_LINE_SPLIT_REGEX_PATTERN = /(?:\\r\??\\n|\\n){2}|(?:\\r){2}/u;
// Match SSE `data:` after a start-of-line anchor or newline token (not inside a negated class).
const SSE_DATA_LINE_REGEX_PATTERN =
  /(?:(?:^|[|(])\^|\\[rn]\??)(?:\)|\((?:\?:)?)*(?:\\s\*|\[[ \t\\t]*\]\*| )?data:/u;
const BARE_DATA_SCHEME_REGEX = /^\^data:$/iu;
// Structural RFC 2397 data-URI hint: allows groups/lookaheads after `data:` before a media type,
// a mediatype negated character class stopping at `,`/`;`, or `;base64` / `;charset=`, without
// matching regex quantifiers like `\s{0,1}` or event-stream checks (tested before this).
const DATA_URI_REGEX_HINT =
  /data:(?:\((?:\?[=:!]|<[^>]+>)?)*(?:(?:image|video|audio|text|application|font|multipart)(?:\|(?:image|video|audio|text|application|font|multipart))*\)?\\?\/|\[\^[^\]\r\n]*[,;]|[^\s\\]*\\?\/[^\r\n]*[,;])|data:[^\r\n]*;(?:base64\b|charset=)/iu;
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

function resolveMemberKey(sourceCode: SourceCode, node: ESTree.Node): Option.Option<string> {
  if (node.type === "PrivateIdentifier") {
    return Option.some(`#${node.name}`);
  }
  return resolvePropertyName(sourceCode, node);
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
    const str = stringLiteralValue(arg0.value);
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

function isNewlineString(value: string): {
  readonly isNewline: boolean;
  readonly isBlankLine: boolean;
} {
  const isNewline = value.includes("\n") || value.includes("\r");
  const isBlankLine =
    value.includes("\n\n") || value.includes("\r\n\r\n") || value.includes("\r\r");
  return { isNewline, isBlankLine };
}

function isNewlineSeparatorArg(
  sourceCode: SourceCode,
  node: unknown,
  allowRegex = true,
): { readonly isNewline: boolean; readonly isBlankLine: boolean } {
  const str = resolveStringValue(sourceCode, node);
  if (Option.isSome(str)) {
    return isNewlineString(str.value);
  }
  if (allowRegex) {
    const regex = resolveRegexInfo(sourceCode, node);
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
  const str = resolveStringValue(sourceCode, node);
  if (Option.isSome(str)) {
    return str.value === ":" || str.value === ": ";
  }
  const regex = resolveRegexInfo(sourceCode, node);
  return Option.isSome(regex) && COLON_SPLIT_REGEX_PATTERN.test(regex.value.pattern);
}

function isSseDataPrefixString(value: string): boolean {
  return value === "data:" || value === "data: ";
}

function isSseDataLineRegex(pattern: string): boolean {
  return SSE_DATA_LINE_REGEX_PATTERN.test(pattern) && !DATA_URI_REGEX_HINT.test(pattern);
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

function isHardScopeBoundaryFunction(sourceCode: SourceCode, fnNode: ESTree.Node): boolean {
  const parent = fnNode.parent;
  if (parent?.type !== "CallExpression") return false;
  if (!parent.arguments.includes(fnNode as ESTree.Expression)) return false;
  return isTestRegistrationCall(parent) || isEffectFnCall(sourceCode, parent);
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
  return !isTestRegistrationCall(parent) && !isEffectFnCall(sourceCode, parent);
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

function enclosingClasses(node: ESTree.Node): Array<ESTree.Node> {
  const classes: Array<ESTree.Node> = [];
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "ClassDeclaration" || current.type === "ClassExpression") {
      classes.push(current);
    }
    current = current.parent;
  }
  return classes;
}

function enclosingObjectExpression(node: ESTree.Node): ESTree.Node | undefined {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "ObjectExpression") return current;
    if (current.type === "ClassDeclaration" || current.type === "ClassExpression") {
      return undefined;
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

function isJsonParseCall(sourceCode: SourceCode, node: unknown): boolean {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "CallExpression") return false;
  const callee = unwrapExpression(unwrapped.value.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  const obj = unwrapExpression(callee.value.object);
  return (
    Option.isSome(obj) &&
    obj.value.type === "Identifier" &&
    obj.value.name === "JSON" &&
    Option.contains(resolvePropertyName(sourceCode, callee.value.property), "parse")
  );
}

function callbackReturnsJsonParse(sourceCode: SourceCode, node: unknown): boolean {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const fn = unwrapped.value;
  if (fn.type === "MemberExpression") {
    const obj = unwrapExpression(fn.object);
    return (
      Option.isSome(obj) &&
      obj.value.type === "Identifier" &&
      obj.value.name === "JSON" &&
      Option.contains(resolvePropertyName(sourceCode, fn.property), "parse")
    );
  }
  if (fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement") {
    return isJsonParseCall(sourceCode, fn.body);
  }
  if (
    (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression") &&
    fn.body !== null &&
    fn.body.type === "BlockStatement"
  ) {
    return fn.body.body.some(
      (stmt) => stmt.type === "ReturnStatement" && isJsonParseCall(sourceCode, stmt.argument),
    );
  }
  return false;
}

function identifierNameOf(node: unknown): string | undefined {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return undefined;
  if (unwrapped.value.type === "Identifier") return unwrapped.value.name;
  if (
    unwrapped.value.type === "MemberExpression" &&
    unwrapped.value.property.type === "Identifier"
  ) {
    return unwrapped.value.property.name;
  }
  return undefined;
}

function receiverOfCall(node: ESTree.CallExpression): ESTree.Node | undefined {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return undefined;
  return Option.getOrUndefined(unwrapExpression(callee.value.object));
}

function isAcceptHeaderExpression(sourceCode: SourceCode, node: unknown, depth = 0): boolean {
  if (depth > 6) return false;
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;

  if (expr.type === "Identifier") {
    const resolved = resolveConstAliases(sourceCode, expr);
    if (Option.isSome(resolved) && resolved.value !== expr) {
      return isAcceptHeaderExpression(sourceCode, resolved.value, depth + 1);
    }
    return false;
  }

  if (expr.type === "LogicalExpression") {
    if (expr.operator === "??" || expr.operator === "||") {
      return (
        isAcceptHeaderExpression(sourceCode, expr.left, depth + 1) ||
        isAcceptHeaderExpression(sourceCode, expr.right, depth + 1)
      );
    }
    if (expr.operator === "&&") {
      return isAcceptHeaderExpression(sourceCode, expr.right, depth + 1);
    }
    return false;
  }

  if (expr.type === "ConditionalExpression") {
    const consequentAccept = isAcceptHeaderExpression(sourceCode, expr.consequent, depth + 1);
    const alternateAccept = isAcceptHeaderExpression(sourceCode, expr.alternate, depth + 1);
    if (consequentAccept && alternateAccept) return true;
    if (consequentAccept) {
      const alt = unwrapExpression(expr.alternate);
      return (
        Option.isSome(alt) &&
        (Option.isSome(stringLiteralValue(alt.value)) ||
          (alt.value.type === "Literal" && alt.value.value === null) ||
          (alt.value.type === "Identifier" && alt.value.name === "undefined"))
      );
    }
    if (alternateAccept) {
      const cons = unwrapExpression(expr.consequent);
      return (
        Option.isSome(cons) &&
        (Option.isSome(stringLiteralValue(cons.value)) ||
          (cons.value.type === "Literal" && cons.value.value === null) ||
          (cons.value.type === "Identifier" && cons.value.name === "undefined"))
      );
    }
    return false;
  }

  if (expr.type === "MemberExpression") {
    const prop = resolvePropertyName(sourceCode, expr.property);
    return Option.isSome(prop) && prop.value.toLowerCase() === "accept";
  }

  if (expr.type === "CallExpression") {
    const callee = unwrapExpression(expr.callee);
    if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
      const method = resolvePropertyName(sourceCode, callee.value.property);
      if (Option.contains(method, "get") || Option.contains(method, "getHeader")) {
        return Option.exists(
          resolveStringValue(sourceCode, expr.arguments[0]),
          (header) => header.toLowerCase() === "accept",
        );
      }
      if (Option.isSome(method) && STRING_TRANSFORM_METHODS.has(method.value)) {
        return isAcceptHeaderExpression(sourceCode, callee.value.object, depth + 1);
      }
    }
  }

  return false;
}

function isDerivedFromJsonParse(
  sourceCode: SourceCode,
  node: unknown,
  jsonParsedVars: ReadonlySet<Variable>,
  depth = 0,
): boolean {
  if (depth > 6) return false;
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;

  if (isJsonParseCall(sourceCode, expr)) return true;

  if (expr.type === "Identifier") {
    const variable = resolveVariableReference(sourceCode, expr);
    if (variable !== undefined && jsonParsedVars.has(variable)) return true;
    const resolved = resolveConstAliases(sourceCode, expr);
    if (Option.isSome(resolved) && resolved.value !== expr) {
      return isDerivedFromJsonParse(sourceCode, resolved.value, jsonParsedVars, depth + 1);
    }
    return false;
  }

  if (expr.type === "MemberExpression") {
    return isDerivedFromJsonParse(sourceCode, expr.object, jsonParsedVars, depth + 1);
  }

  if (expr.type === "LogicalExpression") {
    if (expr.operator === "??" || expr.operator === "||") {
      return isDerivedFromJsonParse(sourceCode, expr.left, jsonParsedVars, depth + 1);
    }
    if (expr.operator === "&&") {
      return isDerivedFromJsonParse(sourceCode, expr.right, jsonParsedVars, depth + 1);
    }
    return false;
  }

  if (expr.type === "CallExpression") {
    const callee = unwrapExpression(expr.callee);
    if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
      const method = resolvePropertyName(sourceCode, callee.value.property);
      if (Option.isSome(method) && STRING_TRANSFORM_METHODS.has(method.value)) {
        return isDerivedFromJsonParse(sourceCode, callee.value.object, jsonParsedVars, depth + 1);
      }
    }
  }

  return false;
}

interface SseDataCheckCandidate {
  readonly node: ESTree.Node;
  readonly targetExpr: ESTree.Node | undefined;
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
  const targetExpr = receiverOfCall(receiverNode);
  if (isSseDataPrefixString(prefix)) {
    sseDataChecks.push({ node, targetExpr, ambiguousDataPrefix: prefix === "data:" });
    return;
  }
  if (isEventStreamString(prefix)) {
    if (!isAcceptHeaderExpression(sourceCode, targetExpr)) {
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

function isCallOrReturnRef(node: ESTree.Node): boolean {
  let current: ESTree.Node = node;
  while (
    current.parent !== null &&
    current.parent !== undefined &&
    isExpressionWrapper(current.parent)
  ) {
    current = current.parent;
  }
  const parent = current.parent;
  if (parent === null || parent === undefined) return false;
  if (parent.type === "CallExpression") return true;
  if (parent.type === "ReturnStatement" && parent.argument === current) return true;
  if (parent.type === "ArrowFunctionExpression" && parent.body === current) return true;
  return false;
}

function isReturnedClosure(fnNode: ESTree.Node): boolean {
  const parent = fnNode.parent;
  if (parent === null || parent === undefined) return false;
  if (parent.type === "ReturnStatement" && parent.argument === fnNode) return true;
  return parent.type === "ArrowFunctionExpression" && parent.body === fnNode;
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
  if (parent.type === "ClassDeclaration" && parent.id === node) return false;
  if (parent.type === "ClassExpression" && parent.id === node) return false;
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "ImportDefaultSpecifier" ||
    parent.type === "ImportNamespaceSpecifier"
  ) {
    return false;
  }
  return true;
}

function hasPotentialCallableProperty(node: ESTree.ObjectExpression): boolean {
  for (const prop of node.properties) {
    if (prop.type !== "Property") continue;
    if (prop.method) return true;
    const value = unwrapExpression(prop.value);
    if (
      Option.isSome(value) &&
      (FUNCTION_TYPES.has(value.value.type) || value.value.type === "CallExpression")
    ) {
      return true;
    }
  }
  return false;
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

    // Collected cheaply during AST traversal and indexed in Program:exit only when the file
    // actually has SSE candidates (fast-path exit keeps large non-SSE files O(1) graph cost).
    const functionDecls: Array<ESTree.Node> = [];
    const varDeclarators: Array<ESTree.VariableDeclarator> = [];
    const classDecls: Array<ESTree.Node> = [];
    const methodDefs: Array<ESTree.MethodDefinition> = [];
    const propDefs: Array<ESTree.PropertyDefinition> = [];
    const objectExprsWithMethods: Array<ESTree.ObjectExpression> = [];
    const identifierRefs: Array<ESTree.Node> = [];
    const candidateMembers: Array<ESTree.MemberExpression> = [];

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
        const source = stringLiteralValue(node.source);
        if (Option.isSome(source) && CANONICAL_SSE_MODULES.has(source.value)) {
          hasCanonicalSseImport = true;
        }
      },

      FunctionDeclaration(node) {
        functionDecls.push(node);
      },

      VariableDeclarator(node) {
        if (node.init !== null) {
          varDeclarators.push(node);
        }
      },

      ClassDeclaration(node) {
        classDecls.push(node);
      },

      MethodDefinition(node) {
        if (node.kind !== "constructor") {
          methodDefs.push(node);
        }
      },

      PropertyDefinition(node) {
        if (node.value !== null) {
          propDefs.push(node);
        }
      },

      ObjectExpression(node) {
        if (hasPotentialCallableProperty(node)) {
          objectExprsWithMethods.push(node);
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

      ForOfStatement(node) {
        if (node.await) {
          bodyReadOrParseNodes.push(node);
        }
      },

      MemberExpression(node) {
        const obj = unwrapExpression(node.object);
        if (
          node.property.type === "PrivateIdentifier" ||
          (Option.isSome(obj) &&
            (obj.value.type === "ThisExpression" || obj.value.type === "Identifier"))
        ) {
          candidateMembers.push(node);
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
        const reported = new Set<ESTree.Node>();
        const reportOnce = (node: ESTree.Node) => {
          if (reported.has(node)) return;
          reported.add(node);
          context.report({ node, message: MESSAGE });
        };

        for (const template of embeddedSseTemplates) {
          reportOnce(template);
        }

        const sseDataChecks: Array<SseDataCheckCandidate> = [];
        const eventStreamTypeChecks: Array<ESTree.Node> = [];
        const colonIndexChecks: Array<ESTree.Node> = [];
        const fieldNameChecks: Array<{ readonly node: ESTree.Node; readonly field: string }> = [];

        const classifyRegexUsage = (
          node: ESTree.CallExpression,
          targetExpr: unknown,
          regex: RegexInfo,
          method: string,
        ) => {
          if (EVENT_STREAM_REGEX_PATTERN.test(regex.pattern)) {
            if (!isAcceptHeaderExpression(sourceCode, targetExpr)) {
              eventStreamTypeChecks.push(node);
            }
            return;
          }
          if (isSseDataLineRegex(regex.pattern)) {
            const unwrappedTarget = Option.getOrUndefined(unwrapExpression(targetExpr));
            sseDataChecks.push({
              node,
              targetExpr: unwrappedTarget,
              ambiguousDataPrefix: BARE_DATA_SCHEME_REGEX.test(regex.pattern),
            });
            const hasNewlineBoundary =
              regex.flags.includes("m") || NEWLINE_REGEX_PATTERN.test(regex.pattern);
            if (hasNewlineBoundary) {
              const blankLine = BLANK_LINE_SPLIT_REGEX_PATTERN.test(regex.pattern);
              newlineSplitters.push({ node, blankLine });
              if (blankLine) ssePayloadEvidenceNodes.push(node);
            }
            return;
          }
          if (DATA_URI_REGEX_HINT.test(regex.pattern)) {
            dataUriEvidenceNodes.push(node);
            return;
          }
          if (
            (method === "exec" ||
              method === "search" ||
              method === "match" ||
              method === "matchAll") &&
            NEWLINE_REGEX_PATTERN.test(regex.pattern)
          ) {
            const blankLine = BLANK_LINE_SPLIT_REGEX_PATTERN.test(regex.pattern);
            newlineSplitters.push({ node, blankLine });
            if (blankLine) ssePayloadEvidenceNodes.push(node);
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
            (method.value === "includes" ||
              method.value === "indexOf" ||
              method.value === "lastIndexOf") &&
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
              if (method.value === "indexOf" || method.value === "lastIndexOf") {
                const newlineInfo = isNewlineString(arg.value);
                if (newlineInfo.isNewline) {
                  newlineSplitters.push({ node, blankLine: newlineInfo.isBlankLine });
                  if (newlineInfo.isBlankLine) ssePayloadEvidenceNodes.push(node);
                  continue;
                }
                if (method.value === "indexOf" && arg.value === ":") {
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
              classifyRegexUsage(node, firstArg, regex.value, method.value);
            }
            continue;
          }

          if (
            (method.value === "search" ||
              method.value === "replace" ||
              method.value === "replaceAll" ||
              method.value === "match" ||
              method.value === "matchAll") &&
            firstArg !== undefined
          ) {
            const regex = resolveRegexInfo(sourceCode, firstArg);
            if (Option.isSome(regex)) {
              classifyRegexUsage(node, callee.value.object, regex.value, method.value);
            } else if (
              method.value === "search" ||
              method.value === "match" ||
              method.value === "matchAll"
            ) {
              const str = resolveStringValue(sourceCode, firstArg);
              if (Option.isSome(str)) {
                const newlineInfo = isNewlineString(str.value);
                if (newlineInfo.isNewline) {
                  newlineSplitters.push({ node, blankLine: newlineInfo.isBlankLine });
                  if (newlineInfo.isBlankLine) ssePayloadEvidenceNodes.push(node);
                } else {
                  const normalized = normalizeRegExpPattern(str.value);
                  if (Option.isSome(normalized)) {
                    classifyRegexUsage(
                      node,
                      callee.value.object,
                      { pattern: normalized.value, flags: "" },
                      method.value,
                    );
                  }
                }
              }
            }
          }
        }

        // Fast-path exit: skip building the intra-file call graph when the file has no SSE
        // candidate checks to link. Keeps large generated/non-SSE files off the graph path.
        const hasDataCandidates =
          sseDataChecks.length > 0 &&
          (newlineSplitters.length > 0 || eventStreamTypeChecks.length > 0);
        const hasEventStreamCandidates = eventStreamTypeChecks.length > 0;
        const hasFieldCandidates =
          eventStreamLiteralNodes.length > 0 &&
          newlineSplitters.length > 0 &&
          colonIndexChecks.length > 0 &&
          fieldNameChecks.some((entry) => entry.field === "data");
        if (!hasDataCandidates && !hasEventStreamCandidates && !hasFieldCandidates) {
          return;
        }

        // Build intra-file callable tables, JSON.parse provenance, and call/reference edges.
        const varToFunction = new Map<Variable, ESTree.Node>();
        const varToClass = new Map<Variable, ESTree.Node>();
        const varToInstanceClass = new Map<Variable, ESTree.Node>();
        const classMethods = new Map<ESTree.Node, Map<string, ESTree.Node>>();
        const objectMethods = new Map<ESTree.Node, Map<string, ESTree.Node>>();
        const varToObjectMethods = new Map<Variable, Map<string, ESTree.Node>>();
        const jsonParsedVars = new Set<Variable>();

        const registerClassMethod = (cls: ESTree.Node, name: string, fnNode: ESTree.Node) => {
          let map = classMethods.get(cls);
          if (map === undefined) {
            map = new Map();
            classMethods.set(cls, map);
          }
          map.set(name, fnNode);
        };

        for (const fn of functionDecls) {
          for (const variable of sourceCode.getDeclaredVariables(fn)) {
            varToFunction.set(variable, fn);
          }
        }

        for (const cls of classDecls) {
          for (const variable of sourceCode.getDeclaredVariables(cls)) {
            varToClass.set(variable, cls);
          }
        }

        for (const methodDef of methodDefs) {
          const cls = enclosingClasses(methodDef)[0];
          if (cls === undefined) continue;
          const name = resolveMemberKey(sourceCode, methodDef.key);
          if (Option.isSome(name)) {
            registerClassMethod(cls, name.value, methodDef.value);
          }
        }

        for (const propDef of propDefs) {
          const cls = enclosingClasses(propDef)[0];
          if (cls === undefined) continue;
          const fnNode = unwrapCallableDefinition(sourceCode, propDef.value);
          if (fnNode === undefined) continue;
          const name = resolveMemberKey(sourceCode, propDef.key);
          if (Option.isSome(name)) {
            registerClassMethod(cls, name.value, fnNode);
          }
        }

        for (const objExpr of objectExprsWithMethods) {
          const map = new Map<string, ESTree.Node>();
          for (const prop of objExpr.properties) {
            if (prop.type !== "Property") continue;
            const fnNode = unwrapCallableDefinition(sourceCode, prop.value);
            if (fnNode === undefined) continue;
            const name = resolvePropertyName(sourceCode, prop.key);
            if (Option.isSome(name)) {
              map.set(name.value, fnNode);
            }
          }
          if (map.size > 0) {
            objectMethods.set(objExpr, map);
          }
        }

        for (const decl of varDeclarators) {
          const init = unwrapExpression(decl.init);
          if (Option.isNone(init)) continue;
          const expr = init.value;

          if (isJsonParseCall(sourceCode, expr)) {
            for (const variable of sourceCode.getDeclaredVariables(decl)) {
              jsonParsedVars.add(variable);
            }
            continue;
          }

          if (decl.id.type !== "Identifier") continue;
          const fnNode = unwrapCallableDefinition(sourceCode, decl.init);
          if (fnNode !== undefined) {
            for (const variable of sourceCode.getDeclaredVariables(decl)) {
              varToFunction.set(variable, fnNode);
            }
            continue;
          }
          if (expr.type === "ClassExpression") {
            for (const variable of sourceCode.getDeclaredVariables(decl)) {
              varToClass.set(variable, expr);
            }
            continue;
          }
          if (expr.type === "ObjectExpression") {
            const methods = objectMethods.get(expr);
            if (methods !== undefined) {
              for (const variable of sourceCode.getDeclaredVariables(decl)) {
                varToObjectMethods.set(variable, methods);
              }
            }
          }
        }

        // Resolve `const instance = new LocalClass()` after `varToClass` is populated.
        for (const decl of varDeclarators) {
          if (decl.id.type !== "Identifier") continue;
          const init = unwrapExpression(decl.init);
          if (Option.isNone(init) || init.value.type !== "NewExpression") continue;
          const callee = unwrapExpression(init.value.callee);
          if (Option.isNone(callee) || callee.value.type !== "Identifier") continue;
          const clsVar = resolveVariableReference(sourceCode, callee.value);
          const cls = clsVar === undefined ? undefined : varToClass.get(clsVar);
          if (cls !== undefined) {
            for (const variable of sourceCode.getDeclaredVariables(decl)) {
              varToInstanceClass.set(variable, cls);
            }
          }
        }

        // Propagate `JSON.parse` provenance into chained `.map(line => JSON.parse(line)).filter(rec => ...)`.
        for (const call of callExpressions) {
          const callee = unwrapExpression(call.callee);
          if (Option.isNone(callee) || callee.value.type !== "MemberExpression") continue;
          if (!Option.contains(resolvePropertyName(sourceCode, callee.value.property), "map")) {
            continue;
          }
          if (!callbackReturnsJsonParse(sourceCode, call.arguments[0])) continue;
          const outerMember = call.parent;
          if (outerMember?.type !== "MemberExpression" || outerMember.object !== call) continue;
          const outerCall = outerMember.parent;
          if (outerCall?.type !== "CallExpression" || outerCall.callee !== outerMember) continue;
          const downstreamCb = unwrapExpression(outerCall.arguments[0]);
          if (
            Option.isSome(downstreamCb) &&
            (downstreamCb.value.type === "ArrowFunctionExpression" ||
              downstreamCb.value.type === "FunctionExpression")
          ) {
            const firstParam = downstreamCb.value.params[0];
            if (firstParam !== undefined) {
              for (const variable of sourceCode.getDeclaredVariables(downstreamCb.value)) {
                if (variable.identifiers.some((id) => id === firstParam)) {
                  jsonParsedVars.add(variable);
                }
              }
            }
          }
        }

        const calleesOfOwner = new Map<ESTree.Node, Set<ESTree.Node>>();
        const callersOfOwner = new Map<ESTree.Node, Set<ESTree.Node>>();
        const callArgsByTarget = new Map<
          ESTree.Node,
          Array<{ readonly caller: ESTree.Node; readonly allArgsFromJsonParse: boolean }>
        >();

        const addEdge = (from: ESTree.Node, to: ESTree.Node) => {
          if (from === to) return;
          let callees = calleesOfOwner.get(from);
          if (callees === undefined) {
            callees = new Set();
            calleesOfOwner.set(from, callees);
          }
          callees.add(to);
          let callers = callersOfOwner.get(to);
          if (callers === undefined) {
            callers = new Set();
            callersOfOwner.set(to, callers);
          }
          callers.add(from);
        };

        const edgeKeyOf = (node: ESTree.Node): ESTree.Node | undefined =>
          chainOf(node)[0] ?? topLevelStatement(node);

        const recordDirectCallArgs = (
          calleeNode: ESTree.Node,
          from: ESTree.Node,
          target: ESTree.Node,
        ) => {
          const parent = calleeNode.parent;
          if (parent?.type !== "CallExpression" || parent.callee !== calleeNode) return;
          const allArgsFromJsonParse =
            parent.arguments.length > 0 &&
            parent.arguments.every((arg) =>
              isDerivedFromJsonParse(sourceCode, arg, jsonParsedVars),
            );
          let list = callArgsByTarget.get(target);
          if (list === undefined) {
            list = [];
            callArgsByTarget.set(target, list);
          }
          list.push({ caller: from, allArgsFromJsonParse });
        };

        for (const id of identifierRefs) {
          if (!isCallOrReturnRef(id)) continue;
          const from = edgeKeyOf(id);
          if (from === undefined) continue;
          const variable = resolveVariableReference(sourceCode, id);
          if (variable === undefined) continue;
          const target = varToFunction.get(variable);
          if (target !== undefined) {
            addEdge(from, target);
            recordDirectCallArgs(id, from, target);
            continue;
          }
          const resolved = resolveConstAliases(sourceCode, id);
          if (Option.isSome(resolved) && FUNCTION_TYPES.has(resolved.value.type)) {
            addEdge(from, resolved.value);
            recordDirectCallArgs(id, from, resolved.value);
          }
        }

        for (const member of candidateMembers) {
          if (!isCallOrReturnRef(member)) continue;
          const from = edgeKeyOf(member);
          if (from === undefined) continue;
          const name = resolveMemberKey(sourceCode, member.property);
          if (Option.isNone(name)) continue;

          if (member.property.type === "PrivateIdentifier") {
            for (const cls of enclosingClasses(member)) {
              const target = classMethods.get(cls)?.get(name.value);
              if (target !== undefined) {
                addEdge(from, target);
                recordDirectCallArgs(member, from, target);
                break;
              }
            }
            continue;
          }

          const obj = unwrapExpression(member.object);
          if (Option.isNone(obj)) continue;

          if (obj.value.type === "ThisExpression") {
            const cls = enclosingClasses(member)[0];
            const classTarget =
              cls === undefined ? undefined : classMethods.get(cls)?.get(name.value);
            if (classTarget !== undefined) {
              addEdge(from, classTarget);
              recordDirectCallArgs(member, from, classTarget);
              continue;
            }
            const objExpr = enclosingObjectExpression(member);
            const objTarget =
              objExpr === undefined ? undefined : objectMethods.get(objExpr)?.get(name.value);
            if (objTarget !== undefined) {
              addEdge(from, objTarget);
              recordDirectCallArgs(member, from, objTarget);
            }
            continue;
          }

          if (obj.value.type === "Identifier") {
            const variable = resolveVariableReference(sourceCode, obj.value);
            if (variable === undefined) continue;
            const cls = varToClass.get(variable) ?? varToInstanceClass.get(variable);
            const target =
              (cls === undefined ? undefined : classMethods.get(cls)?.get(name.value)) ??
              varToObjectMethods.get(variable)?.get(name.value);
            if (target !== undefined) {
              addEdge(from, target);
              recordDirectCallArgs(member, from, target);
            }
          }
        }

        const ancestorsCache = new Map<ESTree.Node, Set<ESTree.Node>>();
        const ancestorsOfOwner = (owner: ESTree.Node): Set<ESTree.Node> => {
          const cached = ancestorsCache.get(owner);
          if (cached !== undefined) return cached;
          const result = new Set<ESTree.Node>([owner]);
          let frontier: Array<ESTree.Node> = [owner];
          for (let depth = 0; depth < MAX_CALL_GRAPH_DEPTH && frontier.length > 0; depth += 1) {
            const next: Array<ESTree.Node> = [];
            for (const current of frontier) {
              const callers = callersOfOwner.get(current);
              if (callers === undefined) continue;
              for (const caller of callers) {
                if (!result.has(caller)) {
                  result.add(caller);
                  next.push(caller);
                }
              }
            }
            frontier = next;
          }
          ancestorsCache.set(owner, result);
          return result;
        };

        const ancestorSetsForNode = (node: ESTree.Node): Array<Set<ESTree.Node>> => {
          const chain = chainOf(node);
          const sets: Array<Set<ESTree.Node>> = [];
          const primary = chain[0] ?? topLevelStatement(node);
          if (primary !== undefined) sets.push(ancestorsOfOwner(primary));
          if (chain[0] !== undefined && chain[1] !== undefined && isReturnedClosure(chain[0])) {
            sets.push(ancestorsOfOwner(chain[1]));
          }
          return sets;
        };

        const isScopeLinked = (anchor: ESTree.Node, candidate: ESTree.Node): boolean => {
          if (isScopeAdjacent(anchor, candidate)) return true;
          const anchorSets = ancestorSetsForNode(anchor);
          const candidateSets = ancestorSetsForNode(candidate);
          for (const aSet of anchorSets) {
            for (const cSet of candidateSets) {
              for (const owner of aSet) {
                if (cSet.has(owner)) return true;
              }
            }
          }
          return false;
        };

        const isCalledOnlyWithJsonParsedArgs = (
          checkNode: ESTree.Node,
          linkedSplitters: ReadonlyArray<{ readonly node: ESTree.Node }>,
        ): boolean => {
          const owner = chainOf(checkNode)[0];
          if (owner === undefined) return false;
          if (linkedSplitters.some((splitter) => isScopeAdjacent(checkNode, splitter.node))) {
            return false;
          }
          const calls = callArgsByTarget.get(owner);
          if (calls === undefined || calls.length === 0) return false;
          const splitterCallSites = calls.filter((callSite) => {
            const callerAncestors = ancestorsOfOwner(callSite.caller);
            return linkedSplitters.some((splitter) =>
              ancestorSetsForNode(splitter.node).some((sSet) => {
                for (const ancestor of callerAncestors) {
                  if (sSet.has(ancestor)) return true;
                }
                return false;
              }),
            );
          });
          return (
            splitterCallSites.length > 0 &&
            splitterCallSites.every((callSite) => callSite.allArgsFromJsonParse)
          );
        };

        for (const check of sseDataChecks) {
          const linkedSplitters = newlineSplitters.filter((splitter) =>
            isScopeLinked(check.node, splitter.node),
          );
          const linkedEventStreamCheck = eventStreamTypeChecks.some((typeCheck) =>
            isScopeLinked(check.node, typeCheck),
          );
          if (linkedSplitters.length === 0 && !linkedEventStreamCheck) continue;

          const linkedEventStreamLiteral = eventStreamLiteralNodes.some((literal) =>
            isScopeLinked(check.node, literal),
          );
          if (check.ambiguousDataPrefix && !linkedEventStreamCheck && !linkedEventStreamLiteral) {
            const hasAdjacentSseEvidence = ssePayloadEvidenceNodes.some((evidence) =>
              isScopeAdjacent(check.node, evidence),
            );
            if (!hasAdjacentSseEvidence) {
              if (
                isDerivedFromJsonParse(sourceCode, check.targetExpr, jsonParsedVars) ||
                isCalledOnlyWithJsonParsedArgs(check.node, linkedSplitters)
              ) {
                continue;
              }
              const receiverName = identifierNameOf(check.targetExpr);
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
            const hasLinkedColon = colonIndexChecks.some((colon) =>
              isScopeLinked(dataCheck.node, colon),
            );
            const hasLinkedOtherField = fieldNameChecks.some(
              (other) => other.field !== "data" && isScopeLinked(dataCheck.node, other.node),
            );
            if (hasLinkedSplitter && hasLinkedColon && hasLinkedOtherField) {
              reportOnce(dataCheck.node);
            }
          }
        }
      },
    };
  },
});
