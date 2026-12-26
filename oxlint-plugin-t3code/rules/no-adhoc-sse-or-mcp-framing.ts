import { defineRule, type ESTree, type SourceCode, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  chainRoot,
  getPropertyName,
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

// Route, event, and handler registration methods whose callback arguments are independent handlers
// rather than inline stages of one shared data pipeline.
const HANDLER_REGISTRATION_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "all",
  "use",
  "route",
  "on",
  "once",
  "off",
  "addListener",
  "addEventListener",
  "removeEventListener",
  "subscribe",
  "register",
  "handle",
  "command",
  "tool",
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

const COLLECTION_ITERATION_METHODS = new Set([
  "filter",
  "map",
  "flatMap",
  "forEach",
  "some",
  "every",
  "find",
  "findLast",
]);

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

// Cheap syntax-level gate so ordinary non-SSE files exit Program:exit with 0 scope reference scans.
const POTENTIAL_SSE_STRING_SYNTAX =
  /[\r\n]|\\[rn]|^data$|data\)*:|event-stream|splitLines|createInterface/iu;
const POTENTIAL_SSE_REGEX_SYNTAX = /\\r|\\n|data\)*:|event-stream/iu;

const NEWLINE_REGEX_PATTERN = /\\r|\\n/u;
const BLANK_LINE_SPLIT_REGEX_PATTERN = /(?:\\r\??\\n|\\n){2}|(?:\\r){2}/u;
// Match SSE `data:` after a start-of-line anchor, newline escape, or positive newline character
// class (`[\r\n]`), allowing arbitrarily nested grouped captures around `data` while excluding `[^data:]`.
const SSE_DATA_LINE_REGEX_PATTERN =
  /(?:(?:^|[|(])\^|\\[rn]\??|\[(?:\\r|\\n)+\][+*?]?)(?:\)|\((?:\?(?:[=:!]|<[^>]+>))?)*(?:\\s\*|\[[ \t\\t]*\]\*| )?data\)*:/u;
const BARE_DATA_SCHEME_REGEX = /^\^data:$/iu;
// Structural RFC 2397 data-URI hint: allows unnamed, non-capturing, lookaround, and named capture
// groups after `data:` before a media type, escaped MIME character classes (`[\w.\-+]+\/[\w.\-+]+,`),
// a mediatype negated class stopping at `,`/`;`, or `;base64` / `;charset=`.
const DATA_URI_REGEX_HINT =
  /data:(?:\((?:\?(?:[=:!]|<[^>]+>))?)*(?:(?:image|video|audio|text|application|font|multipart)(?:\|(?:image|video|audio|text|application|font|multipart))*\)?\\?\/|\[\^[^\]\r\n]*[,;]|(?:[^\s\\]|\\[^rn\s])+\\?\/[^\r\n]*[,;])|data:[^\r\n]*;(?:base64\b|charset=)/iu;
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

let candidateComparisons = 0;

/** How many candidate/site/reachability checks candidate matching performed, bounded by tests. */
export const countCandidateComparisons = () => candidateComparisons;

interface RegexInfo {
  readonly pattern: string;
  readonly flags: string;
}

type SseTruth = "true" | "false" | "unknown";

function invertTruth(value: SseTruth): SseTruth {
  if (value === "true") return "false";
  if (value === "false") return "true";
  return "unknown";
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
    const str = resolveStringValue(sourceCode, expr.arguments[0]);
    if (Option.isSome(str)) {
      return Option.map(normalizeRegExpPattern(str.value), (pattern) => ({
        pattern,
        flags: flagsArg ?? "",
      }));
    }
    return Option.map(resolveRegexInfo(sourceCode, expr.arguments[0], depth + 1), (inner) => ({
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

function isHandlerRegistrationCall(sourceCode: SourceCode, call: ESTree.CallExpression): boolean {
  const callee = unwrapExpression(call.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  const method = resolvePropertyName(sourceCode, callee.value.property);
  return Option.isSome(method) && HANDLER_REGISTRATION_METHODS.has(method.value);
}

function isBoundaryRegistrationCall(sourceCode: SourceCode, call: ESTree.CallExpression): boolean {
  return (
    isTestRegistrationCall(call) ||
    isEffectFnCall(sourceCode, call) ||
    isHandlerRegistrationCall(sourceCode, call)
  );
}

function isHardScopeBoundaryFunction(sourceCode: SourceCode, fnNode: ESTree.Node): boolean {
  const parent = fnNode.parent;
  if (parent?.type !== "CallExpression") return false;
  if (!parent.arguments.includes(fnNode as ESTree.Expression)) return false;
  return isBoundaryRegistrationCall(sourceCode, parent);
}

function isPipelineCallback(sourceCode: SourceCode, fnNode: ESTree.Node): boolean {
  if (fnNode.type !== "ArrowFunctionExpression" && fnNode.type !== "FunctionExpression") {
    return false;
  }
  const parent = fnNode.parent;
  if (parent?.type !== "CallExpression") return false;
  if (!parent.arguments.includes(fnNode as ESTree.Expression)) return false;
  return !isBoundaryRegistrationCall(sourceCode, parent);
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
      owners.push(current);
      if (isHardScopeBoundaryFunction(sourceCode, current)) {
        break;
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

function climbCallChain(sourceCode: SourceCode, start: ESTree.Node): ESTree.Node | undefined {
  let current: ESTree.Node | null | undefined = start.type === "Identifier" ? start.parent : start;
  let outerCall: ESTree.Node | undefined;
  while (current !== null && current !== undefined) {
    if (current.type === "CallExpression") {
      if (isBoundaryRegistrationCall(sourceCode, current)) {
        break;
      }
      outerCall = current;
      current = current.parent;
      continue;
    }
    if (
      current.type === "MemberExpression" ||
      current.type === "AwaitExpression" ||
      isExpressionWrapper(current)
    ) {
      current = current.parent;
      continue;
    }
    break;
  }
  return outerCall;
}

function computePipelineCallRoot(
  sourceCode: SourceCode,
  node: ESTree.Node,
  ownerChain: ReadonlyArray<ESTree.Node>,
): ESTree.Node | undefined {
  const primary = ownerChain[0];
  if (primary !== undefined && isPipelineCallback(sourceCode, primary) && primary.parent) {
    return climbCallChain(sourceCode, primary.parent);
  }
  return climbCallChain(sourceCode, node);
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

function isInStaticClassContext(node: ESTree.Node, targetCls: ESTree.Node): boolean {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined && current !== targetCls) {
    if (current.type === "StaticBlock") {
      return enclosingClasses(current)[0] === targetCls;
    }
    if (
      (current.type === "MethodDefinition" || current.type === "PropertyDefinition") &&
      enclosingClasses(current)[0] === targetCls
    ) {
      return Boolean(current.static);
    }
    current = current.parent;
  }
  return false;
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

function collectFunctionReturnStatements(
  node: ESTree.Node | null | undefined,
  out: Array<ESTree.ReturnStatement>,
): void {
  if (node === null || node === undefined) return;
  switch (node.type) {
    case "ReturnStatement":
      out.push(node);
      return;
    case "BlockStatement":
      for (const stmt of node.body) collectFunctionReturnStatements(stmt, out);
      return;
    case "IfStatement":
      collectFunctionReturnStatements(node.consequent, out);
      collectFunctionReturnStatements(node.alternate, out);
      return;
    case "SwitchStatement":
      for (const switchCase of node.cases) {
        for (const stmt of switchCase.consequent) {
          collectFunctionReturnStatements(stmt, out);
        }
      }
      return;
    case "TryStatement":
      collectFunctionReturnStatements(node.block, out);
      if (node.handler !== null) collectFunctionReturnStatements(node.handler.body, out);
      collectFunctionReturnStatements(node.finalizer, out);
      return;
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "WhileStatement":
    case "DoWhileStatement":
    case "LabeledStatement":
    case "WithStatement":
      collectFunctionReturnStatements(node.body, out);
      return;
    default:
      return;
  }
}

function functionReturnsExpression(
  fn: ESTree.Node,
  predicate: (expr: unknown) => boolean,
): boolean {
  if (fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement") {
    return predicate(fn.body);
  }
  if (
    (fn.type === "ArrowFunctionExpression" ||
      fn.type === "FunctionExpression" ||
      fn.type === "FunctionDeclaration") &&
    fn.body !== null &&
    fn.body.type === "BlockStatement"
  ) {
    const returns: Array<ESTree.ReturnStatement> = [];
    collectFunctionReturnStatements(fn.body, returns);
    return returns.length > 0 && returns.every((stmt) => predicate(stmt.argument));
  }
  return false;
}

function collectPatternIdentifiers(pattern: ESTree.Node, out: Set<ESTree.Node>): void {
  switch (pattern.type) {
    case "Identifier":
      out.add(pattern);
      return;
    case "AssignmentPattern":
      collectPatternIdentifiers(pattern.left, out);
      return;
    case "RestElement":
      collectPatternIdentifiers(pattern.argument, out);
      return;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        if (prop.type === "Property") {
          collectPatternIdentifiers(prop.value, out);
        } else if (prop.type === "RestElement") {
          collectPatternIdentifiers(prop.argument, out);
        }
      }
      return;
    case "ArrayPattern":
      for (const element of pattern.elements) {
        if (element !== null) collectPatternIdentifiers(element, out);
      }
      return;
    default:
      return;
  }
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

function isHarmlessFallbackLiteral(node: unknown): boolean {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;
  if (Option.isSome(stringLiteralValue(expr))) return true;
  if (expr.type === "Literal" && expr.value === null) return true;
  if (expr.type === "Identifier" && expr.name === "undefined") return true;
  return expr.type === "UnaryExpression" && expr.operator === "void";
}

function isNullishLiteral(node: unknown): boolean {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;
  if (expr.type === "Literal" && expr.value === null) return true;
  if (expr.type === "Identifier" && expr.name === "undefined") return true;
  return expr.type === "UnaryExpression" && expr.operator === "void";
}

function isFalsyLiteral(node: unknown): boolean {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;
  if (
    expr.type === "Literal" &&
    (expr.value === false || expr.value === null || expr.value === "" || expr.value === 0)
  ) {
    return true;
  }
  return isNullishLiteral(expr);
}

function variableHasNonAcceptWrite(
  sourceCode: SourceCode,
  variable: Variable,
  acceptHeaderVars: ReadonlySet<Variable>,
): boolean {
  for (const ref of variable.references) {
    if (!ref.isWrite() || ref.init) continue;
    const parent = ref.identifier.parent;
    if (
      parent?.type === "AssignmentExpression" &&
      parent.left === ref.identifier &&
      parent.operator === "=" &&
      (isAcceptHeaderExpression(sourceCode, parent.right, acceptHeaderVars) ||
        isHarmlessFallbackLiteral(parent.right))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function isAcceptHeaderExpression(
  sourceCode: SourceCode,
  node: unknown,
  acceptHeaderVars: ReadonlySet<Variable>,
  depth = 0,
): boolean {
  if (depth > 6) return false;
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;

  if (expr.type === "Identifier") {
    const variable = resolveVariableReference(sourceCode, expr);
    if (variable !== undefined && acceptHeaderVars.has(variable)) return true;
    const resolved = resolveConstAliases(sourceCode, expr);
    if (Option.isSome(resolved) && resolved.value !== expr) {
      return isAcceptHeaderExpression(sourceCode, resolved.value, acceptHeaderVars, depth + 1);
    }
    return false;
  }

  if (expr.type === "LogicalExpression") {
    if (expr.operator === "??" || expr.operator === "||") {
      const leftAccept = isAcceptHeaderExpression(
        sourceCode,
        expr.left,
        acceptHeaderVars,
        depth + 1,
      );
      const rightAccept = isAcceptHeaderExpression(
        sourceCode,
        expr.right,
        acceptHeaderVars,
        depth + 1,
      );
      if (leftAccept && rightAccept) return true;
      if (leftAccept) return isHarmlessFallbackLiteral(expr.right);
      if (rightAccept) return isHarmlessFallbackLiteral(expr.left);
      return false;
    }
    if (expr.operator === "&&") {
      return isAcceptHeaderExpression(sourceCode, expr.right, acceptHeaderVars, depth + 1);
    }
    return false;
  }

  if (expr.type === "ConditionalExpression") {
    const consequentAccept = isAcceptHeaderExpression(
      sourceCode,
      expr.consequent,
      acceptHeaderVars,
      depth + 1,
    );
    const alternateAccept = isAcceptHeaderExpression(
      sourceCode,
      expr.alternate,
      acceptHeaderVars,
      depth + 1,
    );
    if (consequentAccept && alternateAccept) return true;
    if (consequentAccept) return isHarmlessFallbackLiteral(expr.alternate);
    if (alternateAccept) return isHarmlessFallbackLiteral(expr.consequent);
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
        return isAcceptHeaderExpression(
          sourceCode,
          callee.value.object,
          acceptHeaderVars,
          depth + 1,
        );
      }
    }
  }

  return false;
}

function isDerivedFromJsonParse(
  sourceCode: SourceCode,
  node: unknown,
  hasParsedVar: (variable: Variable) => boolean,
  isJsonParserCall?: (call: ESTree.CallExpression) => boolean,
  depth = 0,
): boolean {
  if (depth > 6) return false;
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;

  if (isJsonParseCall(sourceCode, expr)) return true;

  if (expr.type === "Identifier") {
    const variable = resolveVariableReference(sourceCode, expr);
    if (variable !== undefined && hasParsedVar(variable)) return true;
    const resolved = resolveConstAliases(sourceCode, expr);
    if (Option.isSome(resolved) && resolved.value !== expr) {
      return isDerivedFromJsonParse(
        sourceCode,
        resolved.value,
        hasParsedVar,
        isJsonParserCall,
        depth + 1,
      );
    }
    return false;
  }

  if (expr.type === "MemberExpression") {
    return isDerivedFromJsonParse(
      sourceCode,
      expr.object,
      hasParsedVar,
      isJsonParserCall,
      depth + 1,
    );
  }

  if (expr.type === "LogicalExpression") {
    if (expr.operator === "??" || expr.operator === "||") {
      const leftParsed = isDerivedFromJsonParse(
        sourceCode,
        expr.left,
        hasParsedVar,
        isJsonParserCall,
        depth + 1,
      );
      const rightParsed = isDerivedFromJsonParse(
        sourceCode,
        expr.right,
        hasParsedVar,
        isJsonParserCall,
        depth + 1,
      );
      if (leftParsed && rightParsed) return true;
      if (leftParsed) return isHarmlessFallbackLiteral(expr.right);
      if (rightParsed) return isHarmlessFallbackLiteral(expr.left);
      return false;
    }
    if (expr.operator === "&&") {
      return isDerivedFromJsonParse(
        sourceCode,
        expr.right,
        hasParsedVar,
        isJsonParserCall,
        depth + 1,
      );
    }
    return false;
  }

  if (expr.type === "ConditionalExpression") {
    const consParsed = isDerivedFromJsonParse(
      sourceCode,
      expr.consequent,
      hasParsedVar,
      isJsonParserCall,
      depth + 1,
    );
    const altParsed = isDerivedFromJsonParse(
      sourceCode,
      expr.alternate,
      hasParsedVar,
      isJsonParserCall,
      depth + 1,
    );
    if (consParsed && altParsed) return true;
    if (consParsed) return isHarmlessFallbackLiteral(expr.alternate);
    if (altParsed) return isHarmlessFallbackLiteral(expr.consequent);
    return false;
  }

  if (expr.type === "CallExpression") {
    if (isJsonParserCall?.(expr)) return true;
    const callee = unwrapExpression(expr.callee);
    if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
      const method = resolvePropertyName(sourceCode, callee.value.property);
      if (Option.isSome(method) && STRING_TRANSFORM_METHODS.has(method.value)) {
        return isDerivedFromJsonParse(
          sourceCode,
          callee.value.object,
          hasParsedVar,
          isJsonParserCall,
          depth + 1,
        );
      }
    }
  }

  return false;
}

function statementAlwaysExits(stmt: ESTree.Node | null | undefined): boolean {
  if (stmt === null || stmt === undefined) return false;
  if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") return true;
  if (stmt.type === "BlockStatement") {
    return stmt.body.some((child) => statementAlwaysExits(child));
  }
  if (stmt.type === "IfStatement") {
    return statementAlwaysExits(stmt.consequent) && statementAlwaysExits(stmt.alternate);
  }
  if (stmt.type === "TryStatement") {
    return statementAlwaysExits(stmt.block) || statementAlwaysExits(stmt.finalizer);
  }
  return false;
}

/**
 * Returns the end offset of the outermost block dominated by `stmt` (i.e. statements after `stmt`
 * up to this offset cannot execute if `stmt` exits unconditionally). Never crosses conditional
 * branches, loops, or catch handlers that may not execute.
 */
function dominatedBlockEnd(stmt: ESTree.IfStatement): number {
  let current: ESTree.Node = stmt;
  let end = stmt.range[1];
  while (current.parent !== null && current.parent !== undefined) {
    const parent: ESTree.Node = current.parent;
    if (parent.type === "BlockStatement") {
      end = parent.range[1];
      const grand: ESTree.Node | null | undefined = parent.parent;
      if (grand?.type === "TryStatement" && grand.block === parent) {
        current = grand;
        continue;
      }
      break;
    }
    break;
  }
  return end;
}

type BranchGuard =
  | {
      readonly kind: "if";
      readonly stmt: ESTree.IfStatement;
      readonly whenSse: "true" | "false";
      readonly dominatesEnd: number;
    }
  | {
      readonly kind: "cond";
      readonly expr: ESTree.ConditionalExpression;
      readonly whenSse: "true" | "false";
    };

/** Binary search for the first sorted node with `range[0] >= target`. */
function lowerBoundRange(nodes: ReadonlyArray<ESTree.Node>, target: number): number {
  let lo = 0;
  let hi = nodes.length;
  while (lo < hi) {
    candidateComparisons += 1;
    const mid = (lo + hi) >>> 1;
    if (nodes[mid]!.range[0] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function hasAnyNodeInRange(
  sortedNodes: ReadonlyArray<ESTree.Node>,
  start: number,
  end: number,
): boolean {
  if (sortedNodes.length === 0) return false;
  const idx = lowerBoundRange(sortedNodes, start);
  if (idx < sortedNodes.length) {
    candidateComparisons += 1;
    return sortedNodes[idx]!.range[0] < end;
  }
  return false;
}

function hasAnyNodeOutsideRange(
  sortedNodes: ReadonlyArray<ESTree.Node>,
  excludeStart: number,
  excludeEnd: number,
): boolean {
  if (sortedNodes.length === 0) return false;
  candidateComparisons += 1;
  if (sortedNodes[0]!.range[0] < excludeStart) return true;
  const idx = lowerBoundRange(sortedNodes, excludeEnd);
  return idx < sortedNodes.length;
}

function variableHasNonParsedWrite(
  sourceCode: SourceCode,
  variable: Variable,
  hasParsedVar: (v: Variable) => boolean,
  isJsonParserCall?: (call: ESTree.CallExpression) => boolean,
): boolean {
  for (const ref of variable.references) {
    if (!ref.isWrite() || ref.init) continue;
    const parent = ref.identifier.parent;
    if (
      parent?.type === "AssignmentExpression" &&
      parent.left === ref.identifier &&
      parent.operator === "=" &&
      (isDerivedFromJsonParse(sourceCode, parent.right, hasParsedVar, isJsonParserCall) ||
        isHarmlessFallbackLiteral(parent.right))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function hasReachableNodeInSorted(
  guard: BranchGuard | undefined,
  sortedNodes: ReadonlyArray<ESTree.Node>,
  strictSseOnly = false,
): boolean {
  if (sortedNodes.length === 0) return false;
  if (guard === undefined) {
    candidateComparisons += 1;
    return true;
  }
  if (guard.kind === "cond") {
    if (strictSseOnly) {
      const sseBranch = guard.whenSse === "true" ? guard.expr.consequent : guard.expr.alternate;
      return hasAnyNodeInRange(sortedNodes, sseBranch.range[0], sseBranch.range[1]);
    }
    const nonSseBranch = guard.whenSse === "true" ? guard.expr.alternate : guard.expr.consequent;
    return hasAnyNodeOutsideRange(sortedNodes, nonSseBranch.range[0], nonSseBranch.range[1]);
  }
  const { stmt, whenSse, dominatesEnd } = guard;
  if (strictSseOnly) {
    if (whenSse === "true") {
      if (statementAlwaysExits(stmt.consequent) || stmt.alternate !== null) {
        return hasAnyNodeInRange(sortedNodes, stmt.consequent.range[0], stmt.consequent.range[1]);
      }
      return hasAnyNodeInRange(sortedNodes, stmt.consequent.range[0], dominatesEnd);
    }
    if (stmt.alternate !== null) {
      const end = statementAlwaysExits(stmt.alternate)
        ? stmt.alternate.range[1]
        : Math.max(stmt.alternate.range[1], dominatesEnd);
      return hasAnyNodeInRange(sortedNodes, stmt.alternate.range[0], end);
    }
    return hasAnyNodeInRange(sortedNodes, stmt.consequent.range[1], dominatesEnd);
  }
  if (whenSse === "true") {
    if (hasAnyNodeInRange(sortedNodes, stmt.consequent.range[0], stmt.consequent.range[1])) {
      return true;
    }
    if (statementAlwaysExits(stmt.consequent)) {
      // Excluded interval: from stmt.consequent end (covering any alternate + dominated remainder)
      // up to dominatesEnd. Anything before stmt or after dominatesEnd remains reachable.
      const excludeStart = stmt.consequent.range[1];
      const excludeEnd = Math.max(stmt.range[1], dominatesEnd);
      if (hasAnyNodeOutsideRange(sortedNodes, excludeStart, excludeEnd)) {
        // Double-check items before stmt weren't inside stmt.consequent (already checked above).
        return true;
      }
      return false;
    }
    if (stmt.alternate !== null) {
      return hasAnyNodeOutsideRange(sortedNodes, stmt.alternate.range[0], stmt.alternate.range[1]);
    }
    candidateComparisons += 1;
    return true;
  }
  // whenSse === "false": `stmt.consequent` executes only for non-SSE responses.
  if (stmt.alternate !== null && statementAlwaysExits(stmt.alternate)) {
    if (hasAnyNodeInRange(sortedNodes, stmt.alternate.range[0], stmt.alternate.range[1])) {
      return true;
    }
    const excludeStart = stmt.consequent.range[0];
    const excludeEnd = Math.max(stmt.range[1], dominatesEnd);
    return hasAnyNodeOutsideRange(sortedNodes, excludeStart, excludeEnd);
  }
  return hasAnyNodeOutsideRange(sortedNodes, stmt.consequent.range[0], stmt.consequent.range[1]);
}

interface SseDataCheckCandidate {
  readonly node: ESTree.Node;
  readonly targetExpr: ESTree.Node | undefined;
  readonly ambiguousDataPrefix: boolean;
}

interface EventStreamTypeCheckCandidate {
  readonly node: ESTree.Node;
  readonly negated: boolean;
}

function markAcceptOnlyLiteral(
  sourceCode: SourceCode,
  acceptOnlyLiterals: Set<ESTree.Node>,
  acceptConstReads: Map<Variable, Set<ESTree.Node>>,
  node: ESTree.Node | undefined,
): void {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return;
  acceptOnlyLiterals.add(unwrapped.value);
  if (unwrapped.value.type === "Identifier") {
    const variable = resolveVariableReference(sourceCode, unwrapped.value);
    if (variable !== undefined) {
      let reads = acceptConstReads.get(variable);
      if (reads === undefined) {
        reads = new Set();
        acceptConstReads.set(variable, reads);
      }
      reads.add(unwrapped.value);
    }
  }
}

function classifyPrefixEvidence(
  sourceCode: SourceCode,
  node: ESTree.Node,
  receiverNode: ESTree.CallExpression,
  prefix: string,
  literalArg: ESTree.Node | undefined,
  acceptHeaderVars: ReadonlySet<Variable>,
  acceptOnlyLiterals: Set<ESTree.Node>,
  acceptConstReads: Map<Variable, Set<ESTree.Node>>,
  sseDataChecks: Array<SseDataCheckCandidate>,
  eventStreamTypeChecks: Array<EventStreamTypeCheckCandidate>,
  ssePayloadEvidenceNodes: Array<ESTree.Node>,
  dataUriEvidenceNodes: Array<ESTree.Node>,
  negated = false,
): void {
  const targetExpr = receiverOfCall(receiverNode);
  if (isSseDataPrefixString(prefix)) {
    sseDataChecks.push({ node, targetExpr, ambiguousDataPrefix: prefix === "data:" });
    return;
  }
  if (isEventStreamString(prefix)) {
    if (isAcceptHeaderExpression(sourceCode, targetExpr, acceptHeaderVars)) {
      markAcceptOnlyLiteral(sourceCode, acceptOnlyLiterals, acceptConstReads, literalArg);
    } else {
      eventStreamTypeChecks.push({ node, negated });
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
  constValueVarNames: ReadonlySet<string>,
): Option.Option<{
  readonly call: ESTree.CallExpression;
  readonly prefix: string;
  readonly literalArg: ESTree.Node;
}> {
  const unwrapped = unwrapExpression(expr);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "CallExpression") return Option.none();
  const call = unwrapped.value;
  const callee = unwrapExpression(call.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return Option.none();
  const method = resolveMemberMethodName(sourceCode, callee.value, constValueVarNames);
  if (Option.isNone(method)) return Option.none();
  if (method.value !== "indexOf" && method.value !== "lastIndexOf") return Option.none();
  if (!exprCouldResolveToNumber(otherSide, constValueVarNames)) return Option.none();
  const otherNum = resolveNumberValue(sourceCode, otherSide);
  if (Option.isNone(otherNum) || otherNum.value !== 0) return Option.none();
  if (method.value === "indexOf") {
    if (call.arguments[1] !== undefined) {
      if (!exprCouldResolveToNumber(call.arguments[1], constValueVarNames)) return Option.none();
      const fromIndex = resolveNumberValue(sourceCode, call.arguments[1]);
      if (Option.isNone(fromIndex) || fromIndex.value !== 0) return Option.none();
    }
  } else {
    if (
      call.arguments[1] === undefined ||
      !exprCouldResolveToNumber(call.arguments[1], constValueVarNames)
    ) {
      return Option.none();
    }
    const fromIndex = resolveNumberValue(sourceCode, call.arguments[1]);
    if (Option.isNone(fromIndex) || fromIndex.value !== 0) return Option.none();
  }
  const firstArg = call.arguments[0];
  if (firstArg === undefined || !exprCouldResolveToString(firstArg, constValueVarNames)) {
    return Option.none();
  }
  const prefix = resolveStringValue(sourceCode, firstArg);
  return Option.isSome(prefix)
    ? Option.some({ call, prefix: prefix.value, literalArg: firstArg })
    : Option.none();
}

function extractZeroSlicePrefix(
  sourceCode: SourceCode,
  expr: ESTree.Node,
  otherSide: ESTree.Node,
  constValueVarNames: ReadonlySet<string>,
): Option.Option<{
  readonly call: ESTree.CallExpression;
  readonly prefix: string;
  readonly literalArg: ESTree.Node;
}> {
  const unwrapped = unwrapExpression(expr);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "CallExpression") return Option.none();
  const call = unwrapped.value;
  const callee = unwrapExpression(call.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return Option.none();
  const method = resolveMemberMethodName(sourceCode, callee.value, constValueVarNames);
  if (
    Option.isNone(method) ||
    (method.value !== "slice" && method.value !== "substring" && method.value !== "substr")
  ) {
    return Option.none();
  }
  if (!exprCouldResolveToString(otherSide, constValueVarNames)) return Option.none();
  const prefix = resolveStringValue(sourceCode, otherSide);
  if (Option.isNone(prefix)) return Option.none();
  if (
    call.arguments[0] === undefined ||
    call.arguments[1] === undefined ||
    !exprCouldResolveToNumber(call.arguments[0], constValueVarNames) ||
    !exprCouldResolveToNumber(call.arguments[1], constValueVarNames)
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
    return Option.some({ call, prefix: prefix.value, literalArg: otherSide });
  }
  return Option.none();
}

/** Walks up through expression wrappers and `.bind(...)` calls to find the effective callable expression. */
function effectiveCallableExpr(sourceCode: SourceCode, node: ESTree.Node): ESTree.Node {
  let current: ESTree.Node = node;
  for (;;) {
    while (
      current.parent !== null &&
      current.parent !== undefined &&
      isExpressionWrapper(current.parent)
    ) {
      current = current.parent;
    }
    const parent = current.parent;
    if (
      parent?.type === "MemberExpression" &&
      parent.object === current &&
      Option.contains(resolvePropertyName(sourceCode, parent.property), "bind")
    ) {
      let memberOuter: ESTree.Node = parent;
      while (
        memberOuter.parent !== null &&
        memberOuter.parent !== undefined &&
        isExpressionWrapper(memberOuter.parent)
      ) {
        memberOuter = memberOuter.parent;
      }
      if (
        memberOuter.parent?.type === "CallExpression" &&
        memberOuter.parent.callee === memberOuter
      ) {
        current = memberOuter.parent;
        continue;
      }
    }
    break;
  }
  return current;
}

function isCallOrReturnRef(sourceCode: SourceCode, node: ESTree.Node): boolean {
  const effective = effectiveCallableExpr(sourceCode, node);
  const parent = effective.parent;
  if (parent === null || parent === undefined) return false;
  if (parent.type === "CallExpression") {
    if (
      parent.arguments.includes(effective as ESTree.Expression) &&
      isBoundaryRegistrationCall(sourceCode, parent)
    ) {
      return false;
    }
    return true;
  }
  if (parent.type === "ReturnStatement" && parent.argument === effective) return true;
  if (parent.type === "ArrowFunctionExpression" && parent.body === effective) return true;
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
      (FUNCTION_TYPES.has(value.value.type) ||
        value.value.type === "CallExpression" ||
        value.value.type === "Identifier" ||
        value.value.type === "MemberExpression")
    ) {
      return true;
    }
  }
  return false;
}

function isInTypePosition(node: ESTree.Node): boolean {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (
      current.type === "TSTypeReference" ||
      current.type === "TSQualifiedName" ||
      current.type === "TSTypeQuery" ||
      current.type === "TSImportType" ||
      current.type === "TSTypeAnnotation" ||
      current.type === "TSTypeAliasDeclaration" ||
      current.type === "TSInterfaceDeclaration"
    ) {
      return true;
    }
    if (
      current.type === "BlockStatement" ||
      current.type === "Program" ||
      FUNCTION_TYPES.has(current.type)
    ) {
      return false;
    }
    current = current.parent;
  }
  return false;
}

function memberRootIdentifierName(member: ESTree.MemberExpression): string | undefined {
  let current: ESTree.Node = member.object;
  for (;;) {
    const unwrapped = unwrapExpression(current);
    if (Option.isNone(unwrapped)) return undefined;
    if (unwrapped.value.type === "Identifier") return unwrapped.value.name;
    if (unwrapped.value.type === "MemberExpression") {
      current = unwrapped.value.object;
      continue;
    }
    return undefined;
  }
}

function exprCouldResolveToString(
  node: ESTree.Node,
  constValueVarNames: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;
  if (expr.type === "Literal" && typeof expr.value === "string") return true;
  if (expr.type === "TemplateLiteral" && expr.expressions.length === 0) return true;
  if (expr.type === "Identifier") return constValueVarNames.has(expr.name);
  if (expr.type === "MemberExpression") {
    const root = memberRootIdentifierName(expr);
    return root !== undefined && constValueVarNames.has(root);
  }
  return false;
}

function exprCouldResolveToNumber(
  node: ESTree.Node,
  constValueVarNames: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;
  if (expr.type === "Literal" && typeof expr.value === "number") return true;
  if (expr.type === "Identifier") return constValueVarNames.has(expr.name);
  if (expr.type === "MemberExpression") {
    const prop = getPropertyName(expr.property);
    if (Option.contains(prop, "length")) {
      return exprCouldResolveToString(expr.object, constValueVarNames);
    }
    const root = memberRootIdentifierName(expr);
    return root !== undefined && constValueVarNames.has(root);
  }
  return false;
}

function exprCouldResolveToRegex(
  node: ESTree.Node,
  constValueVarNames: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  const expr = unwrapped.value;
  if (expr.type === "Literal" && "regex" in expr && expr.regex) return true;
  if (expr.type === "NewExpression" || expr.type === "CallExpression") {
    const callee = unwrapExpression(expr.callee);
    return (
      Option.isSome(callee) && callee.value.type === "Identifier" && callee.value.name === "RegExp"
    );
  }
  if (expr.type === "Identifier") return constValueVarNames.has(expr.name);
  if (expr.type === "MemberExpression") {
    const root = memberRootIdentifierName(expr);
    return root !== undefined && constValueVarNames.has(root);
  }
  return false;
}

function resolveMemberMethodName(
  sourceCode: SourceCode,
  member: ESTree.MemberExpression,
  constValueVarNames: ReadonlySet<string>,
): Option.Option<string> {
  if (!member.computed) {
    return getPropertyName(member.property);
  }
  if (!exprCouldResolveToString(member.property, constValueVarNames)) {
    return Option.none();
  }
  return resolvePropertyName(sourceCode, member.property);
}

function isTrackableConstInitializer(init: ESTree.Node): boolean {
  if (init.type === "Literal") {
    return (
      typeof init.value === "string" ||
      typeof init.value === "number" ||
      ("regex" in init && Boolean(init.regex))
    );
  }
  if (init.type === "TemplateLiteral") return init.expressions.length === 0;
  if (
    init.type === "Identifier" ||
    init.type === "MemberExpression" ||
    init.type === "ObjectExpression"
  ) {
    return true;
  }
  if (init.type === "NewExpression" || init.type === "CallExpression") {
    const callee = unwrapExpression(init.callee);
    if (Option.isNone(callee)) return false;
    if (callee.value.type === "Identifier" && callee.value.name === "RegExp") return true;
    if (callee.value.type === "MemberExpression") {
      const obj = unwrapExpression(callee.value.object);
      return (
        Option.isSome(obj) &&
        obj.value.type === "Identifier" &&
        obj.value.name === "Object" &&
        Option.contains(getPropertyName(callee.value.property), "assign")
      );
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

    // Syntax-only gates set during traversal without any scope/reference lookups.
    let fileHasPotentialSseSyntax = false;
    let fileHasEventStreamSyntax = false;
    let fileHasComputedBodyPropLiteral = false;
    const canonicalSseImportDecls: Array<ESTree.ImportDeclaration> = [];
    const constValueVarNames = new Set<string>();
    const eventStreamLiteralNodes: Array<ESTree.Node> = [];
    const newlineSplitters: Array<{ readonly node: ESTree.Node; readonly blankLine: boolean }> = [];
    const callExpressions: Array<ESTree.CallExpression> = [];
    const binaryExpressions: Array<ESTree.BinaryExpression> = [];
    const switchCases: Array<ESTree.SwitchCase> = [];
    const embeddedSseTemplates: Array<ESTree.Node> = [];
    const dataUriEvidenceNodes: Array<ESTree.Node> = [];
    const ssePayloadEvidenceNodes: Array<ESTree.Node> = [];
    const bodyReadOrParseNodes: Array<ESTree.Node> = [];
    const forOfStatements: Array<ESTree.ForOfStatement> = [];
    const computedMembers: Array<ESTree.MemberExpression> = [];

    // Collected cheaply during AST traversal and indexed in Program:exit only when the file
    // actually has SSE candidates.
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

    const pipeRootCache = new WeakMap<ESTree.Node, ESTree.Node | null>();
    const pipeRootOf = (node: ESTree.Node): ESTree.Node | undefined => {
      const cached = pipeRootCache.get(node);
      if (cached !== undefined) return cached ?? undefined;
      const computed = computePipelineCallRoot(sourceCode, node, chainOf(node));
      pipeRootCache.set(node, computed ?? null);
      return computed;
    };

    const ownKeyOf = (node: ESTree.Node): ESTree.Node | undefined =>
      chainOf(node)[0] ?? topLevelStatement(node);

    const parentOwnerOf = (node: ESTree.Node): ESTree.Node | undefined => {
      const chain = chainOf(node);
      if (chain[0] === undefined || chain[1] === undefined) return undefined;
      if (isHardScopeBoundaryFunction(sourceCode, chain[0])) return undefined;
      return chain[1];
    };

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = stringLiteralValue(node.source);
        if (Option.isSome(source) && CANONICAL_SSE_MODULES.has(source.value)) {
          canonicalSseImportDecls.push(node);
        }
      },

      FunctionDeclaration(node) {
        functionDecls.push(node);
      },

      VariableDeclarator(node) {
        if (node.init !== null) {
          varDeclarators.push(node);
          if (
            node.id.type === "Identifier" &&
            node.parent?.type === "VariableDeclaration" &&
            node.parent.kind === "const"
          ) {
            const init = unwrapExpression(node.init);
            if (Option.isSome(init) && isTrackableConstInitializer(init.value)) {
              constValueVarNames.add(node.id.name);
            }
          }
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
        if (typeof node.value === "string") {
          if (POTENTIAL_SSE_STRING_SYNTAX.test(node.value)) {
            fileHasPotentialSseSyntax = true;
          }
          if (node.value === "splitLines" || BODY_READ_PROPERTIES.has(node.value)) {
            fileHasComputedBodyPropLiteral = true;
          }
          if (node.value.toLowerCase().includes("text/event-stream")) {
            fileHasEventStreamSyntax = true;
            eventStreamLiteralNodes.push(node);
          }
        } else if ("regex" in node && node.regex) {
          if (POTENTIAL_SSE_REGEX_SYNTAX.test(node.regex.pattern)) {
            fileHasPotentialSseSyntax = true;
          }
          if (EVENT_STREAM_REGEX_PATTERN.test(node.regex.pattern)) {
            fileHasEventStreamSyntax = true;
          }
        }
      },

      TemplateLiteral(node) {
        const raw = node.quasis.map((quasi) => quasi.value.raw).join("");
        const cooked = node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join("");
        if (POTENTIAL_SSE_STRING_SYNTAX.test(raw) || POTENTIAL_SSE_STRING_SYNTAX.test(cooked)) {
          fileHasPotentialSseSyntax = true;
        }
        if (cooked === "splitLines" || BODY_READ_PROPERTIES.has(cooked)) {
          fileHasComputedBodyPropLiteral = true;
        }
        if (raw.toLowerCase().includes("text/event-stream")) {
          fileHasEventStreamSyntax = true;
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
        forOfStatements.push(node);
        if (node.await) {
          bodyReadOrParseNodes.push(node);
        }
      },

      MemberExpression(node) {
        const obj = unwrapExpression(node.object);
        if (
          node.property.type === "PrivateIdentifier" ||
          (Option.isSome(obj) &&
            (obj.value.type === "ThisExpression" ||
              obj.value.type === "Identifier" ||
              obj.value.type === "NewExpression"))
        ) {
          candidateMembers.push(node);
        }
        if (node.computed) {
          computedMembers.push(node);
          return;
        }
        const prop = getPropertyName(node.property);
        if (Option.isSome(prop)) {
          if (prop.value === "splitLines") {
            fileHasPotentialSseSyntax = true;
            if (
              Option.isSome(obj) &&
              obj.value.type === "Identifier" &&
              obj.value.name === "Stream"
            ) {
              newlineSplitters.push({ node, blankLine: false });
            }
          } else if (prop.value === "createInterface") {
            fileHasPotentialSseSyntax = true;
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
        const callee = unwrapExpression(node.callee);
        if (
          Option.isSome(callee) &&
          callee.value.type === "Identifier" &&
          callee.value.name === "createInterface"
        ) {
          fileHasPotentialSseSyntax = true;
        }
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

        // Syntax-level zero-scan fast exit: ordinary files without any SSE/newline/data syntax
        // return before touching any scope-aware constant or property resolution.
        if (!fileHasPotentialSseSyntax) {
          return;
        }

        // Resolve computed members deferred from traversal only when a matching property name
        // literal exists in the file.
        if (fileHasComputedBodyPropLiteral) {
          for (const member of computedMembers) {
            if (!exprCouldResolveToString(member.property, constValueVarNames)) continue;
            const prop = resolvePropertyName(sourceCode, member.property);
            if (Option.isNone(prop)) continue;
            const obj = unwrapExpression(member.object);
            if (
              prop.value === "splitLines" &&
              Option.isSome(obj) &&
              obj.value.type === "Identifier" &&
              obj.value.name === "Stream"
            ) {
              newlineSplitters.push({ node: member, blankLine: false });
            } else if (BODY_READ_PROPERTIES.has(prop.value)) {
              bodyReadOrParseNodes.push(member);
            }
          }
        }

        // Pre-populate Accept header provenance only when the file actually references
        // `text/event-stream`, rejecting any variable that is reassigned to a non-Accept value.
        const acceptHeaderVars = new Set<Variable>();
        const addSafeAcceptVar = (variable: Variable) => {
          if (!variableHasNonAcceptWrite(sourceCode, variable, acceptHeaderVars)) {
            acceptHeaderVars.add(variable);
          }
        };
        if (fileHasEventStreamSyntax) {
          for (const decl of varDeclarators) {
            if (decl.id.type === "ObjectPattern") {
              for (const prop of decl.id.properties) {
                if (prop.type !== "Property") continue;
                const keyName = resolvePropertyName(sourceCode, prop.key);
                if (Option.isSome(keyName) && keyName.value.toLowerCase() === "accept") {
                  const ids = new Set<ESTree.Node>();
                  collectPatternIdentifiers(prop.value, ids);
                  for (const variable of sourceCode.getDeclaredVariables(decl)) {
                    if (variable.identifiers.some((id) => ids.has(id))) {
                      addSafeAcceptVar(variable);
                    }
                  }
                }
              }
            } else if (
              decl.id.type === "Identifier" &&
              isAcceptHeaderExpression(sourceCode, decl.init, acceptHeaderVars)
            ) {
              for (const variable of sourceCode.getDeclaredVariables(decl)) {
                addSafeAcceptVar(variable);
              }
            }
          }
          // Second pass for chained variables like `const a = accept.trim()` and `.split(",").some(p => ...)`.
          for (const decl of varDeclarators) {
            if (
              decl.id.type === "Identifier" &&
              isAcceptHeaderExpression(sourceCode, decl.init, acceptHeaderVars)
            ) {
              for (const variable of sourceCode.getDeclaredVariables(decl)) {
                addSafeAcceptVar(variable);
              }
            }
          }
          for (const call of callExpressions) {
            const callee = unwrapExpression(call.callee);
            if (Option.isNone(callee) || callee.value.type !== "MemberExpression") continue;
            const method = resolveMemberMethodName(sourceCode, callee.value, constValueVarNames);
            if (Option.isNone(method) || !COLLECTION_ITERATION_METHODS.has(method.value)) continue;
            const receiver = unwrapExpression(callee.value.object);
            if (
              Option.isSome(receiver) &&
              receiver.value.type === "CallExpression" &&
              Option.exists(
                unwrapExpression(receiver.value.callee),
                (inner) =>
                  inner.type === "MemberExpression" &&
                  Option.contains(
                    resolveMemberMethodName(sourceCode, inner, constValueVarNames),
                    "split",
                  ) &&
                  isAcceptHeaderExpression(sourceCode, inner.object, acceptHeaderVars),
              )
            ) {
              const cb = unwrapExpression(call.arguments[0]);
              if (
                Option.isSome(cb) &&
                (cb.value.type === "ArrowFunctionExpression" ||
                  cb.value.type === "FunctionExpression") &&
                cb.value.params[0] !== undefined
              ) {
                const ids = new Set<ESTree.Node>();
                collectPatternIdentifiers(cb.value.params[0], ids);
                for (const variable of sourceCode.getDeclaredVariables(cb.value)) {
                  if (variable.identifiers.some((id) => ids.has(id))) {
                    addSafeAcceptVar(variable);
                  }
                }
              }
            }
          }
          // Prune any variable whose writes depend on another variable that was not safe.
          for (const variable of acceptHeaderVars) {
            if (variableHasNonAcceptWrite(sourceCode, variable, acceptHeaderVars)) {
              acceptHeaderVars.delete(variable);
            }
          }
        }

        const acceptOnlyLiterals = new Set<ESTree.Node>();
        const acceptConstReads = new Map<Variable, Set<ESTree.Node>>();
        const sseDataChecks: Array<SseDataCheckCandidate> = [];
        const eventStreamTypeChecks: Array<EventStreamTypeCheckCandidate> = [];
        const colonIndexChecks: Array<ESTree.Node> = [];
        const fieldNameChecks: Array<{ readonly node: ESTree.Node; readonly field: string }> = [];

        const classifyRegexUsage = (
          node: ESTree.CallExpression,
          targetExpr: unknown,
          regex: RegexInfo,
          method: string,
          literalArg?: ESTree.Node,
        ) => {
          if (EVENT_STREAM_REGEX_PATTERN.test(regex.pattern)) {
            if (isAcceptHeaderExpression(sourceCode, targetExpr, acceptHeaderVars)) {
              markAcceptOnlyLiteral(sourceCode, acceptOnlyLiterals, acceptConstReads, literalArg);
            } else {
              eventStreamTypeChecks.push({ node, negated: false });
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
            (method === "split" ||
              method === "exec" ||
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
          const isNegatedOp = node.operator === "!==" || node.operator === "!=";
          const left = exprCouldResolveToString(node.left, constValueVarNames)
            ? resolveStringValue(sourceCode, node.left)
            : Option.none();
          const right = exprCouldResolveToString(node.right, constValueVarNames)
            ? resolveStringValue(sourceCode, node.right)
            : Option.none();
          if (Option.isSome(left) && isEventStreamString(left.value)) {
            if (isAcceptHeaderExpression(sourceCode, node.right, acceptHeaderVars)) {
              markAcceptOnlyLiteral(sourceCode, acceptOnlyLiterals, acceptConstReads, node.left);
            } else {
              eventStreamTypeChecks.push({ node, negated: isNegatedOp });
            }
          } else if (Option.isSome(right) && isEventStreamString(right.value)) {
            if (isAcceptHeaderExpression(sourceCode, node.left, acceptHeaderVars)) {
              markAcceptOnlyLiteral(sourceCode, acceptOnlyLiterals, acceptConstReads, node.right);
            } else {
              eventStreamTypeChecks.push({ node, negated: isNegatedOp });
            }
          }
          const prefixCheck = Option.orElse(
            Option.orElse(
              extractZeroIndexOfPrefix(sourceCode, node.left, node.right, constValueVarNames),
              () => extractZeroIndexOfPrefix(sourceCode, node.right, node.left, constValueVarNames),
            ),
            () =>
              Option.orElse(
                extractZeroSlicePrefix(sourceCode, node.left, node.right, constValueVarNames),
                () => extractZeroSlicePrefix(sourceCode, node.right, node.left, constValueVarNames),
              ),
          );
          if (Option.isSome(prefixCheck)) {
            classifyPrefixEvidence(
              sourceCode,
              node,
              prefixCheck.value.call,
              prefixCheck.value.prefix,
              prefixCheck.value.literalArg,
              acceptHeaderVars,
              acceptOnlyLiterals,
              acceptConstReads,
              sseDataChecks,
              eventStreamTypeChecks,
              ssePayloadEvidenceNodes,
              dataUriEvidenceNodes,
              isNegatedOp,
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
          if (switchCase.test === null) continue;
          if (!exprCouldResolveToString(switchCase.test, constValueVarNames)) continue;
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
          const method = resolveMemberMethodName(sourceCode, callee.value, constValueVarNames);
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
            if (firstArg !== undefined && exprCouldResolveToNumber(firstArg, constValueVarNames)) {
              const start = resolveNumberValue(sourceCode, firstArg);
              if (Option.isSome(start) && (start.value === 5 || start.value === 6)) {
                ssePayloadEvidenceNodes.push(node);
              }
            }
            continue;
          }

          if (method.value === "createInterface") {
            newlineSplitters.push({ node, blankLine: false });
            continue;
          }

          if (method.value === "split" && firstArg !== undefined) {
            const str = exprCouldResolveToString(firstArg, constValueVarNames)
              ? resolveStringValue(sourceCode, firstArg)
              : Option.none();
            if (Option.isSome(str)) {
              const newlineInfo = isNewlineString(str.value);
              if (newlineInfo.isNewline) {
                newlineSplitters.push({ node, blankLine: newlineInfo.isBlankLine });
                if (newlineInfo.isBlankLine) ssePayloadEvidenceNodes.push(node);
              } else if (str.value === ":" || str.value === ": ") {
                colonIndexChecks.push(node);
              }
            } else if (exprCouldResolveToRegex(firstArg, constValueVarNames)) {
              const regex = resolveRegexInfo(sourceCode, firstArg);
              if (Option.isSome(regex)) {
                classifyRegexUsage(node, callee.value.object, regex.value, "split", firstArg);
                if (COLON_SPLIT_REGEX_PATTERN.test(regex.value.pattern)) {
                  colonIndexChecks.push(node);
                }
              }
            }
            continue;
          }

          if (method.value === "startsWith" && firstArg !== undefined) {
            if (exprCouldResolveToString(firstArg, constValueVarNames)) {
              const arg = resolveStringValue(sourceCode, firstArg);
              if (Option.isSome(arg)) {
                classifyPrefixEvidence(
                  sourceCode,
                  node,
                  node,
                  arg.value,
                  firstArg,
                  acceptHeaderVars,
                  acceptOnlyLiterals,
                  acceptConstReads,
                  sseDataChecks,
                  eventStreamTypeChecks,
                  ssePayloadEvidenceNodes,
                  dataUriEvidenceNodes,
                );
              }
            }
            continue;
          }

          if (
            (method.value === "includes" ||
              method.value === "indexOf" ||
              method.value === "lastIndexOf") &&
            firstArg !== undefined
          ) {
            if (exprCouldResolveToString(firstArg, constValueVarNames)) {
              const arg = resolveStringValue(sourceCode, firstArg);
              if (Option.isSome(arg)) {
                if (isEventStreamString(arg.value)) {
                  if (isAcceptHeaderExpression(sourceCode, callee.value.object, acceptHeaderVars)) {
                    markAcceptOnlyLiteral(
                      sourceCode,
                      acceptOnlyLiterals,
                      acceptConstReads,
                      firstArg,
                    );
                  } else {
                    eventStreamTypeChecks.push({ node, negated: false });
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
            }
            continue;
          }

          if (method.value === "test" || method.value === "exec") {
            if (exprCouldResolveToRegex(callee.value.object, constValueVarNames)) {
              const regex = resolveRegexInfo(sourceCode, callee.value.object);
              if (Option.isSome(regex)) {
                classifyRegexUsage(node, firstArg, regex.value, method.value);
              }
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
            const regex = exprCouldResolveToRegex(firstArg, constValueVarNames)
              ? resolveRegexInfo(sourceCode, firstArg)
              : Option.none();
            if (Option.isSome(regex)) {
              classifyRegexUsage(node, callee.value.object, regex.value, method.value, firstArg);
            } else if (
              (method.value === "search" ||
                method.value === "match" ||
                method.value === "matchAll") &&
              exprCouldResolveToString(firstArg, constValueVarNames)
            ) {
              const str = resolveStringValue(sourceCode, firstArg);
              if (Option.isSome(str)) {
                const normalized = normalizeRegExpPattern(str.value);
                if (Option.isSome(normalized)) {
                  classifyRegexUsage(
                    node,
                    callee.value.object,
                    { pattern: normalized.value, flags: "" },
                    method.value,
                    firstArg,
                  );
                } else {
                  const newlineInfo = isNewlineString(str.value);
                  if (newlineInfo.isNewline) {
                    newlineSplitters.push({ node, blankLine: newlineInfo.isBlankLine });
                    if (newlineInfo.isBlankLine) ssePayloadEvidenceNodes.push(node);
                  }
                }
              }
            }
          }
        }

        // Resolve const variables whose every read occurred inside an exempted Accept check so
        // their underlying `"text/event-stream"` literal never leaks into response evidence.
        if (acceptConstReads.size > 0) {
          const acceptedConstVars = new Set<Variable>();
          for (let pass = 0; pass < 4; pass += 1) {
            let changed = false;
            for (const [variable, reads] of acceptConstReads) {
              if (acceptedConstVars.has(variable)) continue;
              const def = variable.defs.find((d) => d.type === "Variable");
              if (
                def === undefined ||
                def.node.type !== "VariableDeclarator" ||
                def.node.parent?.type !== "VariableDeclaration" ||
                def.node.parent.kind !== "const" ||
                def.node.init === null
              ) {
                continue;
              }
              const allReads = variable.references.filter((ref) => ref.isRead());
              if (allReads.length === 0) continue;
              const allAcceptOnly = allReads.every((ref) => reads.has(ref.identifier));
              if (!allAcceptOnly) continue;
              acceptedConstVars.add(variable);
              changed = true;
              const initUnwrapped = unwrapExpression(def.node.init);
              if (Option.isSome(initUnwrapped)) {
                acceptOnlyLiterals.add(initUnwrapped.value);
                if (initUnwrapped.value.type === "Identifier") {
                  const upstream = resolveVariableReference(sourceCode, initUnwrapped.value);
                  if (upstream !== undefined) {
                    let upstreamReads = acceptConstReads.get(upstream);
                    if (upstreamReads === undefined) {
                      upstreamReads = new Set();
                      acceptConstReads.set(upstream, upstreamReads);
                    }
                    upstreamReads.add(initUnwrapped.value);
                  }
                }
              }
            }
            if (!changed) break;
          }
        }

        // Filter out `"text/event-stream"` literals that belonged solely to exempted Accept checks.
        const responseEventStreamLiterals = eventStreamLiteralNodes.filter(
          (literal) => !acceptOnlyLiterals.has(literal),
        );

        const hasDataCandidates =
          sseDataChecks.length > 0 &&
          (newlineSplitters.length > 0 || eventStreamTypeChecks.length > 0);
        const hasEventStreamCandidates = eventStreamTypeChecks.length > 0;
        const hasFieldCandidates =
          responseEventStreamLiterals.length > 0 &&
          newlineSplitters.length > 0 &&
          colonIndexChecks.length > 0 &&
          fieldNameChecks.some((entry) => entry.field === "data");
        if (!hasDataCandidates && !hasEventStreamCandidates && !hasFieldCandidates) {
          return;
        }

        // Build intra-file callable tables (with separated static vs instance class namespaces),
        // JSON.parse provenance, canonical runtime import uses, and reverse call-graph edges.
        const varToFunction = new Map<Variable, ESTree.Node>();
        const varToClass = new Map<Variable, ESTree.Node>();
        const varToInstanceClass = new Map<Variable, ESTree.Node>();
        const staticClassMethods = new Map<ESTree.Node, Map<string, ESTree.Node>>();
        const instanceClassMethods = new Map<ESTree.Node, Map<string, ESTree.Node>>();
        const objectMethods = new Map<ESTree.Node, Map<string, ESTree.Node>>();
        const varToObjectMethods = new Map<Variable, Map<string, ESTree.Node>>();
        const jsonParsedVars = new Set<Variable>();
        const jsonParsedCollections = new Set<Variable>();
        const jsonParserFns = new Set<ESTree.Node>();

        const registerClassMethod = (
          table: Map<ESTree.Node, Map<string, ESTree.Node>>,
          cls: ESTree.Node,
          name: string,
          fnNode: ESTree.Node,
        ) => {
          let map = table.get(cls);
          if (map === undefined) {
            map = new Map();
            table.set(cls, map);
          }
          map.set(name, fnNode);
        };

        for (const fn of functionDecls) {
          if (fn.type === "FunctionDeclaration" && fn.id !== null) {
            for (const variable of sourceCode.getDeclaredVariables(fn)) {
              if (variable.identifiers.includes(fn.id)) {
                varToFunction.set(variable, fn);
              }
            }
          }
          if (functionReturnsExpression(fn, (expr) => isJsonParseCall(sourceCode, expr))) {
            jsonParserFns.add(fn);
          }
        }

        for (const cls of classDecls) {
          if (cls.type === "ClassDeclaration" && cls.id !== null) {
            for (const variable of sourceCode.getDeclaredVariables(cls)) {
              if (variable.identifiers.includes(cls.id)) {
                varToClass.set(variable, cls);
              }
            }
          }
        }

        for (const methodDef of methodDefs) {
          const cls = enclosingClasses(methodDef)[0];
          if (cls === undefined) continue;
          const name = resolveMemberKey(sourceCode, methodDef.key);
          if (Option.isSome(name)) {
            const table = methodDef.static ? staticClassMethods : instanceClassMethods;
            registerClassMethod(table, cls, name.value, methodDef.value);
          }
        }

        for (const propDef of propDefs) {
          const cls = enclosingClasses(propDef)[0];
          if (cls === undefined) continue;
          const fnNode = unwrapCallableDefinition(sourceCode, propDef.value);
          if (fnNode === undefined) continue;
          const name = resolveMemberKey(sourceCode, propDef.key);
          if (Option.isSome(name)) {
            const table = propDef.static ? staticClassMethods : instanceClassMethods;
            registerClassMethod(table, cls, name.value, fnNode);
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
          // Pre-allocate the method map so variable bindings registered below automatically observe
          // bound/aliased callable properties resolved in the second pass (including chained objects).
          objectMethods.set(objExpr, map);
        }

        for (const decl of varDeclarators) {
          const init = unwrapExpression(decl.init);
          if (Option.isNone(init)) continue;
          const expr = init.value;
          if (decl.id.type !== "Identifier") continue;
          const fnNode = unwrapCallableDefinition(sourceCode, decl.init);
          if (fnNode !== undefined) {
            for (const variable of sourceCode.getDeclaredVariables(decl)) {
              varToFunction.set(variable, fnNode);
            }
            if (functionReturnsExpression(fnNode, (ret) => isJsonParseCall(sourceCode, ret))) {
              jsonParserFns.add(fnNode);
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

        const resolveMemberTarget = (member: ESTree.MemberExpression): ESTree.Node | undefined => {
          const name = resolveMemberKey(sourceCode, member.property);
          if (Option.isNone(name)) return undefined;
          const obj = unwrapExpression(member.object);

          if (member.property.type === "PrivateIdentifier") {
            const classes = enclosingClasses(member);
            if (Option.isSome(obj) && obj.value.type === "ThisExpression") {
              const cls = classes[0];
              if (cls === undefined) return undefined;
              const table = isInStaticClassContext(member, cls)
                ? staticClassMethods
                : instanceClassMethods;
              return table.get(cls)?.get(name.value);
            }
            if (Option.isSome(obj) && obj.value.type === "Identifier") {
              const variable = resolveVariableReference(sourceCode, obj.value);
              const staticCls = variable === undefined ? undefined : varToClass.get(variable);
              if (staticCls !== undefined) {
                return staticClassMethods.get(staticCls)?.get(name.value);
              }
            }
            for (const cls of classes) {
              const target = instanceClassMethods.get(cls)?.get(name.value);
              if (target !== undefined) return target;
            }
            return undefined;
          }

          if (Option.isNone(obj)) return undefined;
          if (obj.value.type === "ThisExpression") {
            const cls = enclosingClasses(member)[0];
            if (cls !== undefined) {
              const table = isInStaticClassContext(member, cls)
                ? staticClassMethods
                : instanceClassMethods;
              const classTarget = table.get(cls)?.get(name.value);
              if (classTarget !== undefined) return classTarget;
            }
            const objExpr = enclosingObjectExpression(member);
            return objExpr === undefined ? undefined : objectMethods.get(objExpr)?.get(name.value);
          }

          if (obj.value.type === "NewExpression") {
            const callee = unwrapExpression(obj.value.callee);
            if (Option.isSome(callee) && callee.value.type === "Identifier") {
              const clsVar = resolveVariableReference(sourceCode, callee.value);
              const cls = clsVar === undefined ? undefined : varToClass.get(clsVar);
              return cls === undefined ? undefined : instanceClassMethods.get(cls)?.get(name.value);
            }
            return undefined;
          }

          if (obj.value.type === "Identifier") {
            const variable = resolveVariableReference(sourceCode, obj.value);
            if (variable === undefined) return undefined;
            const staticCls = varToClass.get(variable);
            if (staticCls !== undefined) {
              return staticClassMethods.get(staticCls)?.get(name.value);
            }
            const instanceCls = varToInstanceClass.get(variable);
            if (instanceCls !== undefined) {
              return instanceClassMethods.get(instanceCls)?.get(name.value);
            }
            return varToObjectMethods.get(variable)?.get(name.value);
          }
          return undefined;
        };

        const resolveCallableExpr = (node: unknown, depth = 0): ESTree.Node | undefined => {
          if (depth > 4) return undefined;
          const unwrapped = unwrapExpression(node);
          if (Option.isNone(unwrapped)) return undefined;
          const expr = unwrapped.value;
          if (FUNCTION_TYPES.has(expr.type)) return expr;
          if (expr.type === "Identifier") {
            const variable = resolveVariableReference(sourceCode, expr);
            return variable === undefined ? undefined : varToFunction.get(variable);
          }
          if (expr.type === "MemberExpression") {
            return resolveMemberTarget(expr);
          }
          if (expr.type === "CallExpression") {
            const callee = unwrapExpression(expr.callee);
            if (
              Option.isSome(callee) &&
              callee.value.type === "MemberExpression" &&
              Option.contains(resolvePropertyName(sourceCode, callee.value.property), "bind")
            ) {
              return resolveCallableExpr(callee.value.object, depth + 1);
            }
          }
          return undefined;
        };

        // Resolve `const instance = new LocalClass()`, bound/aliased fields, object properties,
        // and local callable aliases consistently across all containers.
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

        for (const propDef of propDefs) {
          const cls = enclosingClasses(propDef)[0];
          if (cls === undefined) continue;
          const name = resolveMemberKey(sourceCode, propDef.key);
          if (Option.isNone(name)) continue;
          const table = propDef.static ? staticClassMethods : instanceClassMethods;
          if (table.get(cls)?.has(name.value)) continue;
          const targetFn = resolveCallableExpr(propDef.value);
          if (targetFn !== undefined) {
            registerClassMethod(table, cls, name.value, targetFn);
          }
        }

        for (const objExpr of objectExprsWithMethods) {
          let map = objectMethods.get(objExpr);
          for (const prop of objExpr.properties) {
            if (prop.type !== "Property") continue;
            const name = resolvePropertyName(sourceCode, prop.key);
            if (Option.isNone(name) || map?.has(name.value)) continue;
            const targetFn = resolveCallableExpr(prop.value);
            if (targetFn !== undefined) {
              if (map === undefined) {
                map = new Map();
                objectMethods.set(objExpr, map);
              }
              map.set(name.value, targetFn);
            }
          }
        }

        // Register object method maps (including newly populated bound/aliased properties) and
        // object aliases onto their declared variables before resolving local callable aliases.
        for (const decl of varDeclarators) {
          if (decl.id.type !== "Identifier") continue;
          const init = unwrapExpression(decl.init);
          if (Option.isNone(init)) continue;
          if (init.value.type === "ObjectExpression") {
            const methods = objectMethods.get(init.value);
            if (methods !== undefined) {
              for (const variable of sourceCode.getDeclaredVariables(decl)) {
                varToObjectMethods.set(variable, methods);
              }
            }
          } else if (init.value.type === "Identifier") {
            const targetVar = resolveVariableReference(sourceCode, init.value);
            const methods = targetVar === undefined ? undefined : varToObjectMethods.get(targetVar);
            if (methods !== undefined) {
              for (const variable of sourceCode.getDeclaredVariables(decl)) {
                if (!varToObjectMethods.has(variable)) {
                  varToObjectMethods.set(variable, methods);
                }
              }
            }
          }
        }

        for (const decl of varDeclarators) {
          if (decl.id.type !== "Identifier") continue;
          const targetFn = resolveCallableExpr(decl.init);
          if (targetFn !== undefined) {
            for (const variable of sourceCode.getDeclaredVariables(decl)) {
              if (!varToFunction.has(variable)) {
                varToFunction.set(variable, targetFn);
              }
            }
          }
        }

        // Propagate JSON.parse provenance through direct initializers, destructuring of parsed
        // records (`const { value } = record`), named parser helpers (`parseLine(line)` and
        // `.map(parse)`), proven field projections, and downstream collection callbacks.
        const isJsonParsedVar = (variable: Variable): boolean => jsonParsedVars.has(variable);
        const isJsonParserCall = (call: ESTree.CallExpression): boolean => {
          const fn = resolveCallableExpr(call.callee);
          return fn !== undefined && jsonParserFns.has(fn);
        };

        const callbackProducesJsonParsed = (node: unknown): boolean => {
          const unwrapped = unwrapExpression(node);
          if (Option.isNone(unwrapped)) return false;
          const expr = unwrapped.value;
          if (expr.type === "MemberExpression") {
            const obj = unwrapExpression(expr.object);
            if (
              Option.isSome(obj) &&
              obj.value.type === "Identifier" &&
              obj.value.name === "JSON" &&
              Option.contains(resolvePropertyName(sourceCode, expr.property), "parse")
            ) {
              return true;
            }
          }
          if (
            (expr.type === "ArrowFunctionExpression" || expr.type === "FunctionExpression") &&
            functionReturnsExpression(expr, (ret) =>
              isDerivedFromJsonParse(sourceCode, ret, isJsonParsedVar, isJsonParserCall),
            )
          ) {
            return true;
          }
          const resolvedFn = resolveCallableExpr(expr);
          return resolvedFn !== undefined && jsonParserFns.has(resolvedFn);
        };

        const callbackProjectsParsedValue = (node: unknown): boolean => {
          const resolved = resolveCallableExpr(node);
          if (resolved === undefined) return false;
          if (
            resolved.type !== "ArrowFunctionExpression" &&
            resolved.type !== "FunctionExpression" &&
            resolved.type !== "FunctionDeclaration"
          ) {
            return false;
          }
          const firstParam = resolved.params[0];
          if (firstParam === undefined) return false;
          const paramIds = new Set<ESTree.Node>();
          collectPatternIdentifiers(firstParam, paramIds);
          const paramVars = new Set<Variable>();
          for (const variable of sourceCode.getDeclaredVariables(resolved)) {
            if (variable.identifiers.some((id) => paramIds.has(id))) {
              paramVars.add(variable);
            }
          }
          return functionReturnsExpression(resolved, (ret) =>
            isDerivedFromJsonParse(
              sourceCode,
              ret,
              (v) => paramVars.has(v) || jsonParsedVars.has(v),
              isJsonParserCall,
            ),
          );
        };

        const isJsonParsedCollectionExpr = (node: unknown, depth = 0): boolean => {
          if (depth > 4) return false;
          const unwrapped = unwrapExpression(node);
          if (Option.isNone(unwrapped)) return false;
          const expr = unwrapped.value;
          if (expr.type === "Identifier") {
            const variable = resolveVariableReference(sourceCode, expr);
            if (variable !== undefined && jsonParsedCollections.has(variable)) return true;
            const resolved = resolveConstAliases(sourceCode, expr);
            if (Option.isSome(resolved) && resolved.value !== expr) {
              return isJsonParsedCollectionExpr(resolved.value, depth + 1);
            }
            return false;
          }
          if (expr.type === "CallExpression") {
            const callee = unwrapExpression(expr.callee);
            if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
              const method = resolvePropertyName(sourceCode, callee.value.property);
              if (Option.contains(method, "map")) {
                if (callbackProducesJsonParsed(expr.arguments[0])) return true;
                // Only preserve parsed provenance when the `.map` callback is proven to project
                // from its parsed element parameter (not returning raw/unparsed lines).
                if (
                  isJsonParsedCollectionExpr(callee.value.object, depth + 1) &&
                  callbackProjectsParsedValue(expr.arguments[0])
                ) {
                  return true;
                }
              }
              if (Option.contains(method, "filter") || Option.contains(method, "slice")) {
                return isJsonParsedCollectionExpr(callee.value.object, depth + 1);
              }
            }
          }
          return false;
        };

        for (let pass = 0; pass < 3; pass += 1) {
          let changed = false;
          for (const decl of varDeclarators) {
            if (isDerivedFromJsonParse(sourceCode, decl.init, isJsonParsedVar, isJsonParserCall)) {
              for (const variable of sourceCode.getDeclaredVariables(decl)) {
                if (
                  !jsonParsedVars.has(variable) &&
                  !variableHasNonParsedWrite(
                    sourceCode,
                    variable,
                    isJsonParsedVar,
                    isJsonParserCall,
                  )
                ) {
                  jsonParsedVars.add(variable);
                  changed = true;
                }
              }
            } else if (isJsonParsedCollectionExpr(decl.init)) {
              for (const variable of sourceCode.getDeclaredVariables(decl)) {
                if (!jsonParsedCollections.has(variable)) {
                  jsonParsedCollections.add(variable);
                  changed = true;
                }
              }
            }
          }
          for (const forOf of forOfStatements) {
            if (
              isJsonParsedCollectionExpr(forOf.right) ||
              isDerivedFromJsonParse(sourceCode, forOf.right, isJsonParsedVar, isJsonParserCall)
            ) {
              for (const variable of sourceCode.getDeclaredVariables(forOf.left)) {
                if (
                  !jsonParsedVars.has(variable) &&
                  !variableHasNonParsedWrite(
                    sourceCode,
                    variable,
                    isJsonParsedVar,
                    isJsonParserCall,
                  )
                ) {
                  jsonParsedVars.add(variable);
                  changed = true;
                }
              }
            }
          }
          for (const call of callExpressions) {
            const callee = unwrapExpression(call.callee);
            if (Option.isNone(callee) || callee.value.type !== "MemberExpression") continue;
            const method = resolvePropertyName(sourceCode, callee.value.property);
            if (Option.isNone(method) || !COLLECTION_ITERATION_METHODS.has(method.value)) continue;
            if (!isJsonParsedCollectionExpr(callee.value.object)) continue;
            const downstreamCb = unwrapExpression(call.arguments[0]);
            if (
              Option.isSome(downstreamCb) &&
              (downstreamCb.value.type === "ArrowFunctionExpression" ||
                downstreamCb.value.type === "FunctionExpression") &&
              downstreamCb.value.params[0] !== undefined
            ) {
              const paramIds = new Set<ESTree.Node>();
              collectPatternIdentifiers(downstreamCb.value.params[0], paramIds);
              for (const variable of sourceCode.getDeclaredVariables(downstreamCb.value)) {
                if (
                  !jsonParsedVars.has(variable) &&
                  variable.identifiers.some((id) => paramIds.has(id))
                ) {
                  jsonParsedVars.add(variable);
                  changed = true;
                }
              }
            }
          }
          if (!changed) break;
        }

        // Collect runtime (non-type) uses of canonical SSE module imports so type-only imports
        // (`import { type Event }` or `Sse.Event` type annotations) never exempt a consumer.
        const canonicalSseUseNodes: Array<ESTree.Node> = [];
        for (const decl of canonicalSseImportDecls) {
          const runtimeLocalIds = new Set<ESTree.Node>();
          for (const spec of decl.specifiers) {
            if (spec.type === "ImportSpecifier" && spec.importKind === "type") continue;
            runtimeLocalIds.add(spec.local);
          }
          for (const variable of sourceCode.getDeclaredVariables(decl)) {
            if (!variable.identifiers.some((id) => runtimeLocalIds.has(id))) continue;
            for (const ref of variable.references) {
              if (ref.isRead() && !isInTypePosition(ref.identifier)) {
                canonicalSseUseNodes.push(ref.identifier);
              }
            }
          }
        }

        const callersOfOwner = new Map<ESTree.Node, Set<ESTree.Node>>();
        interface CallSiteRecord {
          readonly callNode: ESTree.Node;
          readonly caller: ESTree.Node;
          readonly allArgsFromJsonParse: boolean;
        }
        const callSitesByTarget = new Map<ESTree.Node, Array<CallSiteRecord>>();

        const addCallerEdge = (from: ESTree.Node, to: ESTree.Node) => {
          if (from === to) return;
          let callers = callersOfOwner.get(to);
          if (callers === undefined) {
            callers = new Set();
            callersOfOwner.set(to, callers);
          }
          callers.add(from);
        };

        const evidencePipeRoots = new Set<ESTree.Node>();
        const recordEvidencePipeRoot = (node: ESTree.Node) => {
          const root = pipeRootOf(node);
          if (root !== undefined) evidencePipeRoots.add(root);
        };
        for (const entry of newlineSplitters) recordEvidencePipeRoot(entry.node);
        for (const check of sseDataChecks) recordEvidencePipeRoot(check.node);
        for (const entry of eventStreamTypeChecks) recordEvidencePipeRoot(entry.node);
        for (const node of responseEventStreamLiterals) recordEvidencePipeRoot(node);
        for (const node of ssePayloadEvidenceNodes) recordEvidencePipeRoot(node);
        for (const node of dataUriEvidenceNodes) recordEvidencePipeRoot(node);
        for (const node of colonIndexChecks) recordEvidencePipeRoot(node);
        for (const entry of fieldNameChecks) recordEvidencePipeRoot(entry.node);
        for (const node of bodyReadOrParseNodes) recordEvidencePipeRoot(node);
        for (const node of canonicalSseUseNodes) recordEvidencePipeRoot(node);

        const pipeTargets = new Map<ESTree.Node, Set<ESTree.Node>>();

        const recordInvocation = (refNode: ESTree.Node, from: ESTree.Node, target: ESTree.Node) => {
          const effective = effectiveCallableExpr(sourceCode, refNode);
          const parent = effective.parent;
          if (
            parent?.type === "CallExpression" &&
            parent.arguments.includes(effective as ESTree.Expression) &&
            isBoundaryRegistrationCall(sourceCode, parent)
          ) {
            return;
          }

          addCallerEdge(from, target);
          const pipeRoot = pipeRootOf(refNode);
          const isStandaloneDirectCall =
            parent?.type === "CallExpression" && parent.callee === effective && pipeRoot === parent;
          if (pipeRoot !== undefined && !isStandaloneDirectCall) {
            let targets = pipeTargets.get(pipeRoot);
            if (targets === undefined) {
              targets = new Set();
              pipeTargets.set(pipeRoot, targets);
            }
            targets.add(target);
          }

          if (parent?.type !== "CallExpression") return;

          let allArgsFromJsonParse = false;
          if (parent.callee === effective) {
            allArgsFromJsonParse =
              parent.arguments.length > 0 &&
              parent.arguments.every((arg) =>
                isDerivedFromJsonParse(sourceCode, arg, isJsonParsedVar, isJsonParserCall),
              );
          } else if (parent.arguments.includes(effective as ESTree.Expression)) {
            const parentCallee = unwrapExpression(parent.callee);
            if (
              Option.isSome(parentCallee) &&
              parentCallee.value.type === "MemberExpression" &&
              Option.exists(resolvePropertyName(sourceCode, parentCallee.value.property), (m) =>
                COLLECTION_ITERATION_METHODS.has(m),
              )
            ) {
              allArgsFromJsonParse = isJsonParsedCollectionExpr(parentCallee.value.object);
            }
          } else {
            return;
          }

          let list = callSitesByTarget.get(target);
          if (list === undefined) {
            list = [];
            callSitesByTarget.set(target, list);
          }
          list.push({ callNode: parent, caller: from, allArgsFromJsonParse });
        };

        for (const id of identifierRefs) {
          if (!isCallOrReturnRef(sourceCode, id)) continue;
          const from = ownKeyOf(id);
          if (from === undefined) continue;
          const variable = resolveVariableReference(sourceCode, id);
          if (variable === undefined) continue;
          const target = varToFunction.get(variable);
          if (target !== undefined) {
            recordInvocation(id, from, target);
            continue;
          }
          const resolved = resolveConstAliases(sourceCode, id);
          if (Option.isSome(resolved) && FUNCTION_TYPES.has(resolved.value.type)) {
            recordInvocation(id, from, resolved.value);
          }
        }

        for (const member of candidateMembers) {
          if (!isCallOrReturnRef(sourceCode, member)) continue;
          const from = ownKeyOf(member);
          if (from === undefined) continue;
          const target = resolveMemberTarget(member);
          if (target !== undefined) {
            recordInvocation(member, from, target);
          }
        }

        // Only attach pipeline-root caller edges when a pipeline actually connects either
        // inline evidence with a helper or two distinct helpers, keeping repeated single-helper
        // calls strictly O(1) per helper in the ancestor table.
        for (const [pipeRoot, targets] of pipeTargets) {
          if (targets.size >= 2 || evidencePipeRoots.has(pipeRoot)) {
            for (const target of targets) {
              addCallerEdge(pipeRoot, target);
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

        // Shared owner-level relationship groups cached once per owner so N checks inside a
        // helper never rematerialize or re-scan its ancestor/pipeline list quadratically.
        const ownerGroupsCache = new Map<ESTree.Node, ReadonlyArray<ESTree.Node>>();
        const ownerGroupsOf = (
          own: ESTree.Node,
          chain: ReadonlyArray<ESTree.Node>,
        ): ReadonlyArray<ESTree.Node> => {
          const cached = ownerGroupsCache.get(own);
          if (cached !== undefined) return cached;
          const groupSet = new Set<ESTree.Node>(ancestorsOfOwner(own));
          if (chain[0] === own && chain[1] !== undefined && isReturnedClosure(own)) {
            for (const ancestor of ancestorsOfOwner(chain[1])) groupSet.add(ancestor);
          }
          const groups = [...groupSet];
          ownerGroupsCache.set(own, groups);
          return groups;
        };

        const createPresenceIndex = (nodes: ReadonlyArray<ESTree.Node>) => {
          if (nodes.length === 0) {
            return {
              hasInSameOwner(_queryNode: ESTree.Node): boolean {
                candidateComparisons += 1;
                return false;
              },
              hasLinked(_queryNode: ESTree.Node): boolean {
                candidateComparisons += 1;
                return false;
              },
            };
          }

          const byOwnOwner = new Set<ESTree.Node>();
          const byGroup = new Set<ESTree.Node>();
          const byParentOfChild = new Set<ESTree.Node>();
          const indexedOwners = new Set<ESTree.Node>();

          for (const node of nodes) {
            const chain = chainOf(node);
            const own = chain[0] ?? topLevelStatement(node);
            const parent = parentOwnerOf(node);
            if (own !== undefined) byOwnOwner.add(own);
            if (parent !== undefined) byParentOfChild.add(parent);
            const pipe = pipeRootOf(node);
            if (pipe !== undefined) byGroup.add(pipe);
            if (own !== undefined && !indexedOwners.has(own)) {
              indexedOwners.add(own);
              for (const group of ownerGroupsOf(own, chain)) {
                byGroup.add(group);
              }
            }
          }

          // Memoize owner-level group membership once per distinct owner so N checks inside a
          // shared helper never re-scan its caller/pipeline list N times.
          const ownerLinkedCache = new Map<ESTree.Node, boolean>();
          const isOwnerLinked = (own: ESTree.Node, chain: ReadonlyArray<ESTree.Node>): boolean => {
            const cached = ownerLinkedCache.get(own);
            if (cached !== undefined) {
              candidateComparisons += 1;
              return cached;
            }
            let linked = byParentOfChild.has(own);
            if (!linked) {
              for (const group of ownerGroupsOf(own, chain)) {
                candidateComparisons += 1;
                if (byGroup.has(group) || byParentOfChild.has(group)) {
                  linked = true;
                  break;
                }
              }
            }
            ownerLinkedCache.set(own, linked);
            return linked;
          };

          return {
            hasInSameOwner(queryNode: ESTree.Node): boolean {
              candidateComparisons += 1;
              const own = ownKeyOf(queryNode);
              return own !== undefined && byOwnOwner.has(own);
            },
            hasLinked(queryNode: ESTree.Node): boolean {
              const chain = chainOf(queryNode);
              const own = chain[0] ?? topLevelStatement(queryNode);
              const parent = parentOwnerOf(queryNode);
              candidateComparisons += 1;
              if (parent !== undefined && byOwnOwner.has(parent)) return true;
              const pipe = pipeRootOf(queryNode);
              if (pipe !== undefined) {
                candidateComparisons += 1;
                if (byGroup.has(pipe) || byParentOfChild.has(pipe)) return true;
              }
              return own !== undefined && isOwnerLinked(own, chain);
            },
          };
        };

        /**
         * Branch-aware sorted evidence index for O(log N) reachability checks in a function's
         * direct body, inline callbacks (arbitrarily nested), and called helpers.
         */
        const createReachabilityIndex = (
          nodes: ReadonlyArray<ESTree.Node>,
          options?: { readonly allowCallerFallback?: boolean; readonly strictSseOnly?: boolean },
        ) => {
          const allowCallerFallback = options?.allowCallerFallback ?? true;
          const strictSseOnly = options?.strictSseOnly ?? false;
          const directByOwner = new Map<ESTree.Node, Array<ESTree.Node>>();
          const ownersWithEvidence = new Set<ESTree.Node>();
          const pushToMap = (
            map: Map<ESTree.Node, Array<ESTree.Node>>,
            owner: ESTree.Node,
            execPoint: ESTree.Node,
          ) => {
            let list = map.get(owner);
            if (list === undefined) {
              list = [];
              map.set(owner, list);
            }
            list.push(execPoint);
          };

          const projectThroughInlineCallbacks = (
            map: Map<ESTree.Node, Array<ESTree.Node>>,
            startOwner: ESTree.Node,
            startPoint: ESTree.Node,
            markOwner: boolean,
          ) => {
            let currentOwner: ESTree.Node = startOwner;
            let currentPoint: ESTree.Node = startPoint;
            while (
              isPipelineCallback(sourceCode, currentOwner) &&
              currentOwner.parent !== null &&
              currentOwner.parent !== undefined
            ) {
              const enclosing = parentOwnerOf(currentPoint);
              currentPoint = currentOwner.parent;
              if (enclosing === undefined) break;
              pushToMap(map, enclosing, currentPoint);
              if (markOwner) ownersWithEvidence.add(enclosing);
              currentOwner = enclosing;
            }
          };

          for (const node of nodes) {
            const own = ownKeyOf(node);
            if (own !== undefined) {
              pushToMap(directByOwner, own, node);
              ownersWithEvidence.add(own);
              projectThroughInlineCallbacks(directByOwner, own, node, true);
            }
          }

          for (const list of directByOwner.values()) {
            list.sort((a, b) => a.range[0] - b.range[0]);
          }

          // For each caller owner, collect sorted call-site nodes invoking any helper (up to
          // depth 2) that reaches evidence, projecting call sites inside inline callbacks
          // (such as `Promise.resolve(r).then(x => read(x))`) into their enclosing owner.
          const helperCallSitesByCaller = new Map<ESTree.Node, Array<ESTree.Node>>();
          const ownersReachingEvidence = new Set<ESTree.Node>(ownersWithEvidence);
          const addReachingOwner = (owner: ESTree.Node) => {
            if (ownersReachingEvidence.has(owner)) return;
            ownersReachingEvidence.add(owner);
            for (const ancestor of ancestorsOfOwner(owner)) {
              ownersReachingEvidence.add(ancestor);
            }
          };
          for (const evidenceOwner of ownersWithEvidence) {
            for (const ancestor of ancestorsOfOwner(evidenceOwner)) {
              ownersReachingEvidence.add(ancestor);
            }
          }
          // Propagate through inline pipeline callbacks (`function read(r) { return p.then(x => inner(x)); }`)
          // so callers of `read` also see `read` as reaching evidence.
          for (const reaching of Array.from(ownersReachingEvidence)) {
            let current: ESTree.Node = reaching;
            while (
              isPipelineCallback(sourceCode, current) &&
              current.parent !== null &&
              current.parent !== undefined
            ) {
              const enclosing = ownKeyOf(current.parent);
              if (enclosing === undefined) break;
              addReachingOwner(enclosing);
              current = enclosing;
            }
          }
          for (const [target, sites] of callSitesByTarget) {
            if (!ownersReachingEvidence.has(target)) continue;
            for (const site of sites) {
              pushToMap(helperCallSitesByCaller, site.caller, site.callNode);
              projectThroughInlineCallbacks(
                helperCallSitesByCaller,
                site.caller,
                site.callNode,
                false,
              );
            }
          }
          for (const list of helperCallSitesByCaller.values()) {
            list.sort((a, b) => a.range[0] - b.range[0]);
          }

          const presence = allowCallerFallback ? createPresenceIndex(nodes) : undefined;

          return {
            hasReachable(
              owner: ESTree.Node | undefined,
              guard: BranchGuard | undefined,
              queryNode: ESTree.Node,
            ): boolean {
              if (owner === undefined) {
                return presence !== undefined && presence.hasLinked(queryNode);
              }
              const direct = directByOwner.get(owner);
              if (direct !== undefined && hasReachableNodeInSorted(guard, direct, strictSseOnly)) {
                return true;
              }
              const helperCalls = helperCallSitesByCaller.get(owner);
              if (
                helperCalls !== undefined &&
                hasReachableNodeInSorted(guard, helperCalls, strictSseOnly)
              ) {
                return true;
              }
              return guard === undefined && presence !== undefined
                ? presence.hasLinked(queryNode)
                : false;
            },
          };
        };

        const splitterIndex = createPresenceIndex(newlineSplitters.map((entry) => entry.node));
        const eventStreamCheckIndex = createPresenceIndex(
          eventStreamTypeChecks.map((entry) => entry.node),
        );
        const eventStreamLiteralIndex = createPresenceIndex(responseEventStreamLiterals);
        const ssePayloadIndex = createPresenceIndex(ssePayloadEvidenceNodes);
        const dataUriIndex = createPresenceIndex(dataUriEvidenceNodes);
        const colonIndex = createPresenceIndex(colonIndexChecks);
        const nonDataFieldIndex = createPresenceIndex(
          fieldNameChecks.filter((entry) => entry.field !== "data").map((entry) => entry.node),
        );

        const splitterReachIndex =
          eventStreamTypeChecks.length > 0
            ? createReachabilityIndex(newlineSplitters.map((entry) => entry.node))
            : undefined;
        // Restrict canonical SSE exemptions strictly to the consumer itself and helpers it calls
        // on the SSE branch (never borrowing a sibling branch's decoder through a shared caller).
        const canonicalSseReachIndex =
          eventStreamTypeChecks.length > 0 && canonicalSseUseNodes.length > 0
            ? createReachabilityIndex(canonicalSseUseNodes, {
                allowCallerFallback: false,
                strictSseOnly: true,
              })
            : undefined;
        const bodyWorkReachIndex =
          eventStreamTypeChecks.length > 0
            ? createReachabilityIndex([
                ...bodyReadOrParseNodes,
                ...ssePayloadEvidenceNodes,
                ...sseDataChecks.map((check) => check.node),
                ...colonIndexChecks,
              ])
            : undefined;

        const evaluateOriginReport = (
          owner: ESTree.Node | undefined,
          guard: BranchGuard | undefined,
          queryNode: ESTree.Node,
        ): boolean => {
          if (
            splitterReachIndex !== undefined &&
            splitterReachIndex.hasReachable(owner, guard, queryNode)
          ) {
            return true;
          }
          const hasCanonicalUse =
            canonicalSseReachIndex !== undefined &&
            canonicalSseReachIndex.hasReachable(owner, guard, queryNode);
          return (
            !hasCanonicalUse &&
            bodyWorkReachIndex !== undefined &&
            bodyWorkReachIndex.hasReachable(owner, guard, queryNode)
          );
        };

        // Memoized predicate-helper and logical-spine evaluation so repeated checks inside one
        // predicate helper or fan-out across N callers never evaluate origins quadratically.
        const conditionReportCache = new Map<ESTree.Node, Map<SseTruth, boolean>>();
        const getCachedConditionReport = (key: ESTree.Node, truth: SseTruth): boolean | undefined =>
          conditionReportCache.get(key)?.get(truth);
        const setCachedConditionReport = (
          key: ESTree.Node,
          truth: SseTruth,
          value: boolean,
        ): void => {
          let byTruth = conditionReportCache.get(key);
          if (byTruth === undefined) {
            byTruth = new Map();
            conditionReportCache.set(key, byTruth);
          }
          byTruth.set(truth, value);
        };
        const predicateInProgress = new Set<ESTree.Node>();

        const shouldReportCondition = (
          startNode: ESTree.Node,
          initialTruth: SseTruth,
          depth = 0,
        ): boolean => {
          if (depth > 4) {
            return evaluateOriginReport(ownKeyOf(startNode), undefined, startNode);
          }
          let current: ESTree.Node = startNode;
          let truth: SseTruth = initialTruth;
          const logicalPath: Array<{ readonly node: ESTree.Node; readonly truth: SseTruth }> = [];
          const cacheLogicalPath = (result: boolean): boolean => {
            for (const entry of logicalPath) {
              setCachedConditionReport(entry.node, entry.truth, result);
            }
            return result;
          };

          while (current.parent !== null && current.parent !== undefined) {
            const parent = current.parent;
            if (isExpressionWrapper(parent)) {
              current = parent;
              continue;
            }
            if (parent.type === "UnaryExpression" && parent.operator === "!") {
              truth = invertTruth(truth);
              current = parent;
              continue;
            }
            if (
              parent.type === "BinaryExpression" &&
              (parent.operator === "===" ||
                parent.operator === "==" ||
                parent.operator === "!==" ||
                parent.operator === "!=")
            ) {
              const other = parent.left === current ? parent.right : parent.left;
              const unwrappedOther = unwrapExpression(other);
              if (
                Option.isSome(unwrappedOther) &&
                unwrappedOther.value.type === "Literal" &&
                typeof unwrappedOther.value.value === "boolean"
              ) {
                const isEq = parent.operator === "===" || parent.operator === "==";
                const flips = isEq
                  ? unwrappedOther.value.value === false
                  : unwrappedOther.value.value === true;
                if (flips) truth = invertTruth(truth);
                current = parent;
                continue;
              }
              return cacheLogicalPath(
                evaluateOriginReport(ownKeyOf(startNode), undefined, startNode),
              );
            }
            if (parent.type === "LogicalExpression") {
              const isLeft = parent.left === current;
              const other = isLeft ? parent.right : parent.left;
              if (parent.operator === "&&") {
                truth = truth === "false" ? "false" : "unknown";
              } else if (parent.operator === "||") {
                if (truth === "true") {
                  truth = "true";
                } else if (truth === "false" && isFalsyLiteral(other)) {
                  truth = "false";
                } else {
                  truth = "unknown";
                }
              } else if (parent.operator === "??") {
                // `current ?? other`: non-nullish LHS wins; `other ?? current`: non-nullish falsy
                // LHS (`false`, `0`, `""`) blocks RHS unless `other` is literally null/undefined.
                if (isLeft) {
                  if (truth === "true") {
                    truth = "true";
                  } else if (truth === "false" && isFalsyLiteral(other)) {
                    truth = "false";
                  } else {
                    truth = "unknown";
                  }
                } else if (!isNullishLiteral(other)) {
                  truth = "unknown";
                }
              } else {
                return cacheLogicalPath(
                  evaluateOriginReport(ownKeyOf(startNode), undefined, startNode),
                );
              }
              const cached = getCachedConditionReport(parent, truth);
              if (cached !== undefined) {
                candidateComparisons += 1;
                return cacheLogicalPath(cached);
              }
              logicalPath.push({ node: parent, truth });
              current = parent;
              continue;
            }
            if (parent.type === "IfStatement" && parent.test === current) {
              const guard: BranchGuard | undefined =
                truth === "unknown"
                  ? undefined
                  : {
                      kind: "if",
                      stmt: parent,
                      whenSse: truth,
                      dominatesEnd: dominatedBlockEnd(parent),
                    };
              return cacheLogicalPath(evaluateOriginReport(ownKeyOf(parent), guard, parent));
            }
            if (parent.type === "ConditionalExpression" && parent.test === current) {
              const guard: BranchGuard | undefined =
                truth === "unknown" ? undefined : { kind: "cond", expr: parent, whenSse: truth };
              return cacheLogicalPath(evaluateOriginReport(ownKeyOf(parent), guard, parent));
            }
            if (
              parent.type === "VariableDeclarator" &&
              parent.init === current &&
              parent.id.type === "Identifier" &&
              parent.parent?.type === "VariableDeclaration" &&
              parent.parent.kind === "const"
            ) {
              const variable = sourceCode.getDeclaredVariables(parent)[0];
              if (variable !== undefined) {
                const reads = variable.references.filter((ref) => ref.isRead());
                if (reads.length === 1 && reads[0] !== undefined) {
                  return cacheLogicalPath(
                    shouldReportCondition(reads[0].identifier, truth, depth + 1),
                  );
                }
              }
              return cacheLogicalPath(
                evaluateOriginReport(ownKeyOf(startNode), undefined, startNode),
              );
            }
            // Propagate predicate-return helpers (`function isEventStream(ct) { return ... }`)
            // into their callers' branch guards, memoized per (predFn, truth).
            if (
              (parent.type === "ReturnStatement" && parent.argument === current) ||
              (parent.type === "ArrowFunctionExpression" && parent.body === current)
            ) {
              const predFn = parent.type === "ArrowFunctionExpression" ? parent : ownKeyOf(parent);
              if (predFn !== undefined) {
                const cached = getCachedConditionReport(predFn, truth);
                if (cached !== undefined) {
                  candidateComparisons += 1;
                  return cacheLogicalPath(cached);
                }
                const sites = callSitesByTarget.get(predFn);
                if (sites !== undefined && sites.length > 0 && !predicateInProgress.has(predFn)) {
                  predicateInProgress.add(predFn);
                  let result = false;
                  try {
                    const seenCallNodes = new Set<ESTree.Node>();
                    for (const site of sites) {
                      if (seenCallNodes.has(site.callNode)) continue;
                      seenCallNodes.add(site.callNode);
                      if (shouldReportCondition(site.callNode, truth, depth + 1)) {
                        result = true;
                        break;
                      }
                    }
                  } finally {
                    predicateInProgress.delete(predFn);
                  }
                  setCachedConditionReport(predFn, truth, result);
                  return cacheLogicalPath(result);
                }
              }
              return cacheLogicalPath(
                evaluateOriginReport(ownKeyOf(startNode), undefined, startNode),
              );
            }
            return cacheLogicalPath(
              evaluateOriginReport(ownKeyOf(startNode), undefined, startNode),
            );
          }
          return cacheLogicalPath(evaluateOriginReport(ownKeyOf(startNode), undefined, startNode));
        };

        // Memoized per-owner invocation provenance so repeated checks inside one NDJSON helper
        // never re-scan all invocation sites quadratically.
        const ownerJsonParsedArgsCache = new Map<ESTree.Node, boolean>();
        const isCalledOnlyWithJsonParsedArgs = (checkNode: ESTree.Node): boolean => {
          const owner = chainOf(checkNode)[0];
          if (owner === undefined) return false;
          const cached = ownerJsonParsedArgsCache.get(owner);
          if (cached !== undefined) {
            candidateComparisons += 1;
            return cached;
          }
          let result = false;
          if (!splitterIndex.hasInSameOwner(checkNode)) {
            const sites = callSitesByTarget.get(owner);
            if (sites !== undefined && sites.length > 0) {
              let hasSplitterSite = false;
              let allJsonParsed = true;
              for (const site of sites) {
                candidateComparisons += 1;
                if (splitterIndex.hasLinked(site.callNode)) {
                  hasSplitterSite = true;
                  if (!site.allArgsFromJsonParse) {
                    allJsonParsed = false;
                    break;
                  }
                }
              }
              result = hasSplitterSite && allJsonParsed;
            }
          }
          ownerJsonParsedArgsCache.set(owner, result);
          return result;
        };

        for (const check of sseDataChecks) {
          const hasLinkedSplitter = splitterIndex.hasLinked(check.node);
          const hasLinkedEventStreamCheck = eventStreamCheckIndex.hasLinked(check.node);
          if (!hasLinkedSplitter && !hasLinkedEventStreamCheck) continue;

          const hasLinkedEventStreamLiteral = eventStreamLiteralIndex.hasLinked(check.node);
          if (
            check.ambiguousDataPrefix &&
            !hasLinkedEventStreamCheck &&
            !hasLinkedEventStreamLiteral
          ) {
            const hasStrongSseEvidence = ssePayloadIndex.hasLinked(check.node);
            if (!hasStrongSseEvidence) {
              if (
                isDerivedFromJsonParse(
                  sourceCode,
                  check.targetExpr,
                  isJsonParsedVar,
                  isJsonParserCall,
                ) ||
                isCalledOnlyWithJsonParsedArgs(check.node)
              ) {
                continue;
              }
              const receiverName = identifierNameOf(check.targetExpr);
              const looksLikeUriReceiver =
                receiverName !== undefined && URI_RECEIVER_NAME_PATTERN.test(receiverName);
              const hasUriEvidence = looksLikeUriReceiver || dataUriIndex.hasLinked(check.node);
              if (hasUriEvidence) continue;
            }
          }

          reportOnce(check.node);
        }

        for (const typeCheck of eventStreamTypeChecks) {
          const initialTruth: SseTruth = typeCheck.negated ? "false" : "true";
          if (shouldReportCondition(typeCheck.node, initialTruth)) {
            reportOnce(typeCheck.node);
          }
        }

        if (responseEventStreamLiterals.length > 0 && newlineSplitters.length > 0) {
          const dataFieldChecks = fieldNameChecks.filter((entry) => entry.field === "data");
          for (const dataCheck of dataFieldChecks) {
            if (
              splitterIndex.hasLinked(dataCheck.node) &&
              colonIndex.hasLinked(dataCheck.node) &&
              nonDataFieldIndex.hasLinked(dataCheck.node)
            ) {
              reportOnce(dataCheck.node);
            }
          }
        }
      },
    };
  },
});
