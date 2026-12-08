import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import * as Predicate from "effect/Predicate";

import {
  HTML_RENDER_TOOL_NAME,
  readHtmlRenderReference,
  type HtmlRenderReference,
} from "./htmlRender.ts";
import {
  claudeMcpToolName,
  MCP_APP_OUTPUT_KEY,
  readMcpAppReference,
  type McpAppReference,
} from "./mcpApp.ts";
import { redactSensitiveText, stripTerminalEscapes } from "./redaction.ts";
import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";

export const SEND_TO_USER_TOOL_NAME = "send_to_user";
// 4,000 UTF-16 units stay inside MAX_PARSED_BYTES even as 3-byte characters.
export const SEND_TO_USER_MAX_LENGTH = 4_000;

const MAX_PARSED_BYTES = 16_384;
const MAX_METADATA_BYTES = 8_192;
const MAX_ID_LENGTH = 256;
const MAX_THREADS = 100;
const MAX_PULL_REQUEST_ITEMS = 100;
const MAX_CONTENT_BLOCKS = 32;
const MAX_ENVELOPE_DEPTH = 4;
const MAX_ENVELOPE_NODES = 128;
const encoder = new TextEncoder();
// Antigravity's terminal tool prefixes an `acp-mcp-call` result's stdout with timestamps and exit status.
const TERMINAL_OUTPUT_MARKER = "\nCommand output:\n";

interface ResultReadBudget {
  remainingBytes: number;
  remainingNodes: number;
  exceeded: boolean;
}

interface ResultEnvelope {
  data?: Record<PropertyKey, unknown>;
  failed: boolean;
}

interface CompactToolOutput {
  isError?: true;
  threadId?: string;
  messageId?: string;
  taskId?: string;
  scheduledTaskId?: string;
  status?: "rolled_back";
  htmlRender?: HtmlRenderReference;
  [MCP_APP_OUTPUT_KEY]?: McpAppReference;
  thread?: { threadId: string };
  threads?: Array<{ threadId?: string; status?: "rolled_back" }>;
  linkedCount?: number;
  unlinkedCount?: number;
  created?: boolean;
  state?: "open" | "closed" | "merged";
  guides?: Array<{ outcome: "started" | "running" | "failed" }>;
  checks?: Array<{ rerun: boolean }>;
  sentMessage?: string;
}

function readResult(value: unknown, budget: ResultReadBudget, depth = 0): ResultEnvelope {
  if (depth > MAX_ENVELOPE_DEPTH || budget.remainingNodes-- <= 0) {
    budget.exceeded = true;
    return { failed: false };
  }
  if (typeof value === "string") {
    if (value.length > budget.remainingBytes) {
      budget.exceeded = true;
      return { failed: false };
    }
    const bytes = encoder.encode(value).byteLength;
    if (bytes > budget.remainingBytes) {
      budget.exceeded = true;
      return { failed: false };
    }
    budget.remainingBytes -= bytes;
    try {
      return readResult(JSON.parse(value), budget, depth + 1);
    } catch {
      return { failed: false };
    }
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CONTENT_BLOCKS) {
      budget.exceeded = true;
      return { failed: false };
    }
    let data: ResultEnvelope["data"];
    let failed = false;
    for (const block of value) {
      const text = Predicate.isObject(block) ? block.text : undefined;
      const result = readResult(
        Predicate.isObject(text) ? (text.text ?? text) : text,
        budget,
        depth + 1,
      );
      data ??= result.data;
      failed ||= result.failed;
      if (budget.exceeded) break;
    }
    return { ...(data === undefined ? {} : { data }), failed };
  }
  if (!Predicate.isObject(value)) return { failed: false };
  const failed =
    value.isError === true ||
    value.is_error === true ||
    value._tag === "OrchestratorMcpFailure" ||
    value.error != null;
  const terminal = typeof value.output === "string" ? value.output : "";
  const content =
    value.structuredContent ??
    value.content ??
    (terminal.includes(TERMINAL_OUTPUT_MARKER) ? terminalToolPayload(terminal) : undefined);
  if (content !== undefined) {
    const nested = readResult(content, budget, depth + 1);
    return { ...nested, failed: failed || nested.failed };
  }
  return { data: value, failed };
}

function boundedId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH || value.trim() === "") {
    return undefined;
  }
  return Array.from(value).join("");
}

// All or nothing: a partial list would make the summary report wrong counts.
function readEntries<T>(
  value: unknown,
  read: (entry: { readonly [key: string]: unknown }) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PULL_REQUEST_ITEMS) return undefined;
  const entries: T[] = [];
  for (const entry of value) {
    const compact = Predicate.isObject(entry) ? read(entry) : undefined;
    if (compact === undefined) return undefined;
    entries.push(compact);
  }
  return entries;
}

export function compactDynamicToolOutput(value: unknown): CompactToolOutput | undefined {
  const budget: ResultReadBudget = {
    remainingBytes: MAX_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
  };
  const result = readResult(value, budget);
  const output: CompactToolOutput = result.failed ? { isError: true } : {};
  const data = budget.exceeded ? undefined : result.data;
  if (data !== undefined) {
    for (const key of ["threadId", "messageId", "taskId", "scheduledTaskId"] as const) {
      const id = boundedId(data[key]);
      if (id !== undefined) output[key] = id;
    }
    if (data.status === "rolled_back") output.status = "rolled_back";
    for (const key of ["linkedCount", "unlinkedCount"] as const) {
      const count = data[key];
      if (typeof count === "number" && Number.isSafeInteger(count)) output[key] = count;
    }
    if (typeof data.created === "boolean") output.created = data.created;
    if (data.state === "open" || data.state === "closed" || data.state === "merged") {
      output.state = data.state;
    }
    const guides = readEntries(data.guides, (entry) =>
      entry.outcome === "started" || entry.outcome === "running" || entry.outcome === "failed"
        ? ({ outcome: entry.outcome } as const)
        : undefined,
    );
    if (guides !== undefined) output.guides = guides;
    const checks = readEntries(data.checks, (entry) =>
      typeof entry.rerun === "boolean" ? { rerun: entry.rerun } : undefined,
    );
    if (checks !== undefined) output.checks = checks;
    if (
      typeof data.sentMessage === "string" &&
      data.sentMessage.trim() !== "" &&
      data.sentMessage.length <= SEND_TO_USER_MAX_LENGTH
    ) {
      output.sentMessage = data.sentMessage;
    }
    const htmlRender = readHtmlRenderReference(data.htmlRender);
    if (htmlRender !== undefined) output.htmlRender = htmlRender;
    const mcpApp = readMcpAppReference(data[MCP_APP_OUTPUT_KEY]);
    if (mcpApp !== undefined) output[MCP_APP_OUTPUT_KEY] = mcpApp;
    const nestedThreadId = Predicate.isObject(data.thread)
      ? boundedId(data.thread.threadId)
      : undefined;
    if (nestedThreadId !== undefined) output.thread = { threadId: nestedThreadId };

    if (Array.isArray(data.threads)) {
      let complete = data.threads.length <= MAX_THREADS;
      const threads: NonNullable<CompactToolOutput["threads"]> = [];
      if (complete) {
        for (const entry of data.threads) {
          if (!Predicate.isObject(entry)) {
            complete = false;
            break;
          }
          const threadId = boundedId(entry.threadId);
          const rolledBack = entry.status === "rolled_back";
          if (threadId === undefined && !rolledBack) {
            complete = false;
            break;
          }
          threads.push({
            ...(threadId === undefined ? {} : { threadId }),
            ...(rolledBack ? { status: "rolled_back" as const } : {}),
          });
        }
      }
      if (complete) output.threads = threads;
      else {
        // Partial batches or top-level ids make the summary parser report a false creation count.
        delete output.threadId;
        delete output.status;
      }
    }
  }
  const oversized = () => encoder.encode(JSON.stringify(output)).byteLength > MAX_METADATA_BYTES;
  if (oversized()) {
    delete output.threads;
    delete output.threadId;
    delete output.status;
    delete output.guides;
    delete output.checks;
  }
  const app = output[MCP_APP_OUTPUT_KEY];
  if (app?.csp !== undefined && oversized()) {
    const { csp: _csp, ...rest } = app;
    output[MCP_APP_OUTPUT_KEY] = rest;
  }
  if (oversized()) delete output[MCP_APP_OUTPUT_KEY];
  return Object.keys(output).length === 0 ? undefined : output;
}

// OpenCode 2 Code Mode reports a script's nested T3 tool calls as one item with the script's result.
const OPENCODE_CODE_MODE_TOOL_NAME = "execute";

export function htmlRenderFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): HtmlRenderReference | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveT3McpToolId(item.toolName) !== HTML_RENDER_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.htmlRender;
}

/** The text `send_to_user` showed the user, which clients render as the agent's own words. */
export function sentMessageFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveT3McpToolId(item.toolName) !== SEND_TO_USER_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.sentMessage;
}

/** The thread-owned file `preview_recording_stop` stored for the agent. */
export function previewRecordingIdFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (resolveT3McpToolId(item.toolName) !== "preview_recording_stop") return undefined;
  const budget: ResultReadBudget = {
    remainingBytes: MAX_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
  };
  const result = readResult(item.output, budget);
  return result.failed || budget.exceeded ? undefined : boundedId(result.data?.id);
}

/**
 * Compact structured result a T3 MCP tool carries on its turn item.
 * Preserves every metadata field clients, summaries, and attachment retention read.
 */
export function compactT3McpToolOutput(
  toolName: string | null | undefined,
  value: unknown,
): Record<string, unknown> | undefined {
  const resolved = resolveT3McpToolId(toolName);
  if (resolved === null) return undefined;
  const compact = compactDynamicToolOutput(value);
  if (resolved === "preview_recording_stop" && !compact?.isError) {
    const recordingId = previewRecordingIdFromToolItem({ toolName: resolved, output: value });
    if (recordingId !== undefined) {
      return { ...compact, id: recordingId };
    }
  }
  return compact === undefined ? undefined : { ...compact };
}

/** Accept app references only when server and tool match the item, so tools cannot impersonate another app source. */
export function mcpAppFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): McpAppReference | undefined {
  const app = compactDynamicToolOutput(item.output)?.[MCP_APP_OUTPUT_KEY];
  return app !== undefined &&
    (item.toolName === `${app.server}.${app.tool}` ||
      item.toolName === claudeMcpToolName(app.server, app.tool))
    ? app
    : undefined;
}

// A superset of every needle below, so most outputs are rejected by this single scan.
const FAILURE_HINT =
  /enoent|no such|no files found|not found|commandnotfound|not recognized|cannot (?:find path|be found)|exit/i;

/** Some providers report completion even when command output describes a failure. */
export function toolOutputIndicatesFailure(text: string): boolean {
  return (
    FAILURE_HINT.test(text) &&
    (/file not found|no files found|enoent|no such file|commandnotfoundexception|command not found|is not recognized as the name of a cmdlet|a parameter cannot be found that matches parameter name/i.test(
      text,
    ) ||
      (/cannot find path/i.test(text) && /because it does not exist/i.test(text)) ||
      (/is not recognized/i.test(text) && /the term '/i.test(text)) ||
      /exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text) ||
      /exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text))
  );
}

const SEARCH_COMMANDS = new Set(["rg", "grep", "egrep", "fgrep"]);
const SHELL_WRAPPER_RE = /^(?:\/[^\s'"]+\/)?(?:ba|z|da)?sh\s+-[a-zA-Z]*c\s+([\s\S]+)$/;
const SEARCH_ERROR_OUTPUT_RE =
  /^\s*(?:rg|grep|egrep|fgrep|git|fatal|error|zsh|bash|sh):|\b(?:invalid regex|regex parse error|permission denied|unrecognized option|unknown flag|unexpected argument)\b/im;
const HARNESS_EXIT_HEADER_RE =
  /^(?:command\s+exited\s+with\s+(?:exit\s+)?code\s+\d+\.?|exited\s+with\s+exit\s+code\s+\d+\.?|no\s+output\s+from\s+the\s+command\.?|command\s+output:)\s*$/gim;
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

function unwrapShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const match = SHELL_WRAPPER_RE.exec(trimmed);
  if (!match?.[1]) return trimmed;
  const arg = match[1].trim();
  if (arg.length >= 2 && arg.startsWith("'") && arg.endsWith("'")) {
    return arg.slice(1, -1).replaceAll("'\\''", "'").trim();
  }
  if (arg.length >= 2 && arg.startsWith('"') && arg.endsWith('"')) {
    return arg
      .slice(1, -1)
      .replace(/\\(["\\$`])/g, "$1")
      .trim();
  }
  return trimmed;
}

/** Tokenize a shell line while tracking whether unquoted compound operators appear. */
function splitShellStageForSearchNoMatch(raw: string): ReadonlyArray<string> | null {
  const input = unwrapShellCommand(raw);
  if (input.length === 0) return null;

  const stages: string[][] = [[]];
  let current = "";
  let quote: "'" | '"' | null = null;
  let sawAnd = false;
  let inToken = false;

  const pushToken = () => {
    if (!inToken) return;
    stages.at(-1)!.push(current);
    current = "";
    inToken = false;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < input.length) {
        current += input[++i]!;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      inToken = true;
      current += input[++i]!;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inToken = true;
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") return null;
    if (ch === "|" && input[i + 1] === "|") return null;
    if (ch === "&" && input[i + 1] === "&") {
      pushToken();
      // Only allow a single leading `cd <dir> && <search>` prefix; arbitrary `a && rg` may fail in `a`.
      if (sawAnd || stages.length !== 1 || stages[0]![0] !== "cd") return null;
      sawAnd = true;
      stages[0] = [];
      i++;
      continue;
    }
    if (ch === "|") {
      pushToken();
      if (stages.at(-1)!.length === 0) return null;
      stages.push([]);
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    inToken = true;
    current += ch;
  }
  if (quote !== null) return null;
  pushToken();
  const lastStage = stages.at(-1);
  return lastStage && lastStage.length > 0 ? lastStage : null;
}

function isSearchNoMatchCommand(input: string | undefined): boolean {
  if (!input) return false;
  const tokens = splitShellStageForSearchNoMatch(input);
  if (!tokens) return false;

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index++;
      continue;
    }
    if (token === "env" || token === "command" || token === "nice") {
      index++;
      continue;
    }
    break;
  }

  const executable = tokens[index]?.split("/").at(-1);
  if (!executable) return false;
  if (SEARCH_COMMANDS.has(executable)) return true;
  if (executable !== "git") return false;

  for (let i = index + 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--") return false;
    if (GIT_GLOBAL_VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith("-")) continue;
    return token === "grep";
  }
  return false;
}

function searchOutputIndicatesError(output: string | undefined): boolean {
  if (!output) return false;
  const body = output.slice(0, 32_768).replace(HARNESS_EXIT_HEADER_RE, "").trim();
  if (body.length === 0) return false;
  return toolOutputIndicatesFailure(body) || SEARCH_ERROR_OUTPUT_RE.test(body);
}

/** Whether a command failed. A reported exit code outranks text in its output. */
export function commandIndicatesFailure(command: {
  readonly input?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly outputIndicatesFailure?: boolean | undefined;
  readonly failureSummary?: string | undefined;
  readonly output?: string | undefined;
}): boolean {
  if (command.exitCode !== undefined) {
    if (command.exitCode === 0) return false;
    if (command.exitCode === 1 && isSearchNoMatchCommand(command.input)) {
      if (command.output !== undefined) return searchOutputIndicatesError(command.output);
      return command.outputIndicatesFailure === true || command.failureSummary !== undefined;
    }
    return true;
  }
  return (
    command.outputIndicatesFailure === true ||
    (command.output !== undefined && toolOutputIndicatesFailure(command.output.slice(0, 32_768)))
  );
}

export const FAILURE_SUMMARY_MAX_LENGTH = 160;
const FAILURE_SCAN_CHARS = 32_768;
const ERROR_LINE =
  /\b(?:error|errors|fatal|failed|failure|failures|fail|exception|panic|denied|refused|not found|no such|cannot|can't|unable|invalid|traceback|enoent|eacces)\b|ERR!/i;
const ZERO_TALLY = /\b0 (?:errors?|failed|failures?)\b/i;

/**
 * One line that says why output describes a failure: its first error line, else its last line,
 * whitespace collapsed and cut to FAILURE_SUMMARY_MAX_LENGTH. Undefined for blank output.
 */
export function failureSummaryLine(text: string | undefined): string | undefined {
  let last: string | undefined;
  for (const line of summaryLines(text)) {
    if (ERROR_LINE.test(line) && !ZERO_TALLY.test(line)) return boundSummary(line);
    last = line;
  }
  return last === undefined ? undefined : boundSummary(last);
}

/** An error message's first line, cleaned and bounded like failureSummaryLine. */
export function errorMessageSummary(text: string | undefined): string | undefined {
  for (const line of summaryLines(text)) return boundSummary(line);
  return undefined;
}

// Long output is read at both ends: compilers report first, test runners summarize last.
function* summaryLines(text: string | undefined): Generator<string> {
  if (!text) return;
  if (text.length <= FAILURE_SCAN_CHARS * 2) {
    yield* windowLines(text);
    return;
  }
  yield* windowLines(
    text.slice(0, text.lastIndexOf("\n", FAILURE_SCAN_CHARS) + 1 || FAILURE_SCAN_CHARS),
  );
  const tail = text.slice(-FAILURE_SCAN_CHARS);
  yield* windowLines(tail.slice(tail.indexOf("\n") + 1));
}

// Redacted before splitting, since a credential's name can sit on the line before its value.
function* windowLines(text: string): Generator<string> {
  for (const raw of stripTerminalEscapes(redactSensitiveText(text)).split(/\r\n|\r|\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (line !== "") yield line;
  }
}

function boundSummary(line: string): string {
  if (line.length <= FAILURE_SUMMARY_MAX_LENGTH) return line;
  let end = FAILURE_SUMMARY_MAX_LENGTH - 1;
  const lastUnit = line.charCodeAt(end - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end -= 1;
  return `${line.slice(0, end).trimEnd()}…`;
}

/** The error text a failed tool result carries, as plain text, for errorMessageSummary. */
export function toolResultErrorText(value: unknown): string | undefined {
  return readErrorText(value, { remainingNodes: MAX_ENVELOPE_NODES }, 0);
}

// Walks the envelopes readResult reads, within the same depth and node budget. Content is
// read before structuredContent: it is the text a person reads, the other is data.
function readErrorText(
  value: unknown,
  budget: { remainingNodes: number },
  depth: number,
): string | undefined {
  if (depth > MAX_ENVELOPE_DEPTH || budget.remainingNodes-- <= 0) return undefined;
  if (typeof value === "string") {
    const serialized = parseSerializedResult(value);
    if (serialized === "text") return value;
    // A parsed body without an error field is result data, never a diagnostic.
    return serialized === "unreadable"
      ? undefined
      : readErrorText(serialized.value, budget, depth + 1);
  }
  if (Array.isArray(value)) {
    for (const block of value.slice(0, MAX_CONTENT_BLOCKS)) {
      const text = readErrorText(block, budget, depth + 1);
      if (text?.trim()) return text;
    }
    return undefined;
  }
  if (!Predicate.isObject(value)) return undefined;
  if (typeof value.text === "string") return readErrorText(value.text, budget, depth);
  if (typeof value.message === "string") return value.message;
  return (
    readErrorText(value.error, budget, depth + 1) ??
    readErrorText(value.content, budget, depth + 1) ??
    readErrorText(value.structuredContent, budget, depth + 1) ??
    (typeof value.output === "string"
      ? readErrorText(terminalToolPayload(value.output), budget, depth)
      : undefined)
  );
}

function parseSerializedResult(value: string): { value: unknown } | "text" | "unreadable" {
  const trimmed = value.trim();
  if (!/^[[{]/.test(trimmed)) return "text";
  if (trimmed.length > MAX_PARSED_BYTES) return "unreadable";
  try {
    return { value: JSON.parse(trimmed) };
  } catch {
    return "text";
  }
}

function terminalToolPayload(output: string): string {
  const marker = output.indexOf(TERMINAL_OUTPUT_MARKER);
  return marker === -1 ? output : output.slice(marker + TERMINAL_OUTPUT_MARKER.length);
}

/** Lines of command output, not counting a trailing line break; 0 for blank output. */
export function countOutputLines(text: string): number {
  const end = text.trimEnd().length;
  if (end === 0) return 0;
  let lines = 1;
  for (
    let index = text.indexOf("\n");
    index !== -1 && index < end;
    index = text.indexOf("\n", index + 1)
  ) {
    lines += 1;
  }
  return lines;
}

export interface ToolOutputImage {
  readonly mimeType: string;
  readonly data?: string;
}

/** Raster types only, so agent SVG/HTML cannot be served inline. */
export function readToolOutputImage(block: unknown): ToolOutputImage | null {
  if (!Predicate.isObject(block) || block.type !== "image") return null;
  const source = Predicate.isObject(block.source) ? block.source : undefined;
  if (source !== undefined && source.type !== "base64") return null;
  const mimeType = source === undefined ? block.mimeType : source.media_type;
  const data = source === undefined ? block.data : source.data;
  if (typeof mimeType !== "string" || !isProviderSendTurnSupportedImageMimeType(mimeType)) {
    return null;
  }
  const image = { mimeType: mimeType.toLowerCase() };
  return typeof data === "string" ? { ...image, data } : image;
}

function outputBlocks(value: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(value)) return value;
  if (Predicate.isObject(value) && Array.isArray(value.content)) return value.content;
  return [value];
}

export const MAX_TOOL_OUTPUT_IMAGES = 8;

export const MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH =
  Math.ceil(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / 3) * 4;

export function toolOutputImageBlocks(value: unknown): ReadonlyArray<unknown> {
  const blocks: unknown[] = [];
  for (const block of outputBlocks(value)) {
    if (readToolOutputImage(block) === null) continue;
    blocks.push(block);
    if (blocks.length === MAX_TOOL_OUTPUT_IMAGES) break;
  }
  return blocks;
}

/** Order defines the shared tool-output-image asset index. */
export function toolOutputImages(value: unknown): ReadonlyArray<ToolOutputImage> {
  return toolOutputImageBlocks(value).flatMap((block) => readToolOutputImage(block) ?? []);
}

export function mcpToolResultOutput(result: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}): unknown {
  const structuredContent =
    (Array.isArray(result.structuredContent) || Predicate.isObject(result.structuredContent)) &&
    Object.keys(result.structuredContent).length === 0
      ? undefined
      : result.structuredContent;
  if (structuredContent != null && toolOutputImages(result.content).length > 0) {
    return { content: result.content, structuredContent };
  }
  return structuredContent ?? result.content;
}

export function omitToolOutputImageData(value: unknown): unknown {
  const omit = (block: unknown) => {
    const image = readToolOutputImage(block);
    return image?.data === undefined ? block : { type: "image", mimeType: image.mimeType };
  };
  if (Array.isArray(value)) return value.map(omit);
  if (Predicate.isObject(value) && Array.isArray(value.content)) {
    return { ...value, content: value.content.map(omit) };
  }
  return omit(value);
}
