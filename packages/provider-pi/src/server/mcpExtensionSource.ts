// No T3 imports inside the string; resolve Pi and typebox from the user's Pi install.
import { T3_CODE_ORCHESTRATION_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

export const PI_T3_MCP_EXTENSION_FILENAME = "pi-t3-mcp-extension.ts";

export const T3_MCP_URL_ENV = "T3_MCP_URL";
export const T3_MCP_BEARER_ENV = "T3_MCP_BEARER_TOKEN";
export const T3_PI_RUNTIME_MODE_ENV = "T3_PI_RUNTIME_MODE";
export const T3_PI_MCP_EXTENSION_PATH_ENV = "T3_PI_MCP_EXTENSION_PATH";
export const PI_T3_SERVICE_TIER_COMMAND = "t3-service-tier";

// These tools trigger file-change approvals, bypassed by Auto-accept edits.
export const PI_FILE_CHANGE_TOOLS = ["edit", "write"] as const;

export const PI_T3_MCP_EXTENSION_SOURCE = `\
import { stripFrontmatter, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { Type } from "typebox";

const URL_ENV = ${JSON.stringify(T3_MCP_URL_ENV)};
const TOKEN_ENV = ${JSON.stringify(T3_MCP_BEARER_ENV)};
const RUNTIME_MODE_ENV = ${JSON.stringify(T3_PI_RUNTIME_MODE_ENV)};
const EXTENSION_PATH_ENV = ${JSON.stringify(T3_PI_MCP_EXTENSION_PATH_ENV)};
const ORCHESTRATION_INSTRUCTIONS = ${JSON.stringify(T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim())};
const PULL_REQUEST_LINKING_INSTRUCTIONS = ${JSON.stringify(PULL_REQUEST_LINKING_INSTRUCTIONS)};
const SERVICE_TIER_COMMAND = ${JSON.stringify(PI_T3_SERVICE_TIER_COMMAND)};
const PROTOCOL = "2025-06-18";
const DEFAULT_MAX_SSE_EVENT_SIZE = 10 * 1024 * 1024;
const DEFAULT_MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_SNIPPET_BYTES = 4_096;
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const FILE_CHANGE_TOOLS = new Set(${JSON.stringify(PI_FILE_CHANGE_TOOLS)});

type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonRpcRequestId = number | string;

type JsonRpcResponse = {
  readonly jsonrpc?: string;
  readonly id?: JsonRpcRequestId;
  readonly result?: JsonValue;
  readonly error?: { readonly message?: string };
};

type McpResponseDecodeFailureReason =
  | "truncated_sse_event"
  | "malformed_json"
  | "missing_response"
  | "response_too_large"
  | "event_too_large"
  | "stream_error";

type McpResponseDecodeOptions = {
  readonly maxEventSize?: number;
  readonly maxTotalBytes?: number;
};

class McpResponseDecodeError extends Error {
  readonly reason: McpResponseDecodeFailureReason;
  readonly retryable: boolean;
  readonly maxBytes: number | undefined;

  constructor(
    reason: McpResponseDecodeFailureReason,
    retryable: boolean,
    message: string,
    maxBytes?: number,
  ) {
    super(message);
    this.name = "McpResponseDecodeError";
    this.reason = reason;
    this.retryable = retryable;
    this.maxBytes = maxBytes;
  }
}

type McpTool = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: { readonly readOnlyHint?: boolean };
  readonly outputSchema?: Record<string, unknown>;
};

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function runtimeMode(): RuntimeMode {
  const value = env(RUNTIME_MODE_ENV);
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

// T3 keys "Always allow this session" on this text, so a cut summary ends with the
// full input's hash: calls that differ only past the cut get separate grants.
function toolInputSummary(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= 4_000) return text;
  const hash = NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
  return text.slice(0, 4_000) + "\\n... " + (text.length - 4_000) +
    " more characters not shown (sha256 " + hash + ")";
}

function isEventStreamContentType(contentType: string): boolean {
  return (contentType.split(";", 1)[0] ?? "").trim().toLowerCase() === "text/event-stream";
}

function isMatchingJsonRpcResponse(
  value: unknown,
  expectedId: JsonRpcRequestId,
): value is JsonRpcResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.jsonrpc === "2.0" &&
    record.id === expectedId &&
    !("method" in record) &&
    ("result" in record) !== ("error" in record)
  );
}

function parseJsonRpcPayload(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new McpResponseDecodeError("malformed_json", true, "MCP response contained malformed JSON.");
  }
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function findLineSliceEnd(chunk: Uint8Array, offset: number): number {
  for (let index = offset; index < chunk.byteLength; index += 1) {
    const byte = chunk[index]!;
    if (byte === 10 || byte === 13) return index + 1;
  }
  return chunk.byteLength;
}

function createInlineSseParser(maxEventSize: number) {
  let isFirstChunk = true;
  let pending: string[] = [];
  let pendingLength = 0;
  let discardTrailingNewline = false;
  let blockHasEventField = false;
  let dataParts: string[] = [];
  let eventDataBytes = 0;
  let hasDataLine = false;

  // Per-pending-line UTF-8 data byte tracker (matches packages/shared/src/mcpResponsePayloads.ts).
  let lineKind: "start" | "data_after_colon" | "data" | "other" = "start";
  let linePrefix = "";
  let pendingDataBytes = 0;
  let pendingHighSurrogate = false;

  const eventTooLarge = () =>
    new McpResponseDecodeError(
      "event_too_large",
      false,
      \`MCP SSE event exceeded the maximum allowed event size (\${maxEventSize}).\`,
      maxEventSize,
    );

  const resetPendingLineState = () => {
    lineKind = "start";
    linePrefix = "";
    pendingDataBytes = 0;
    pendingHighSurrogate = false;
  };

  const trackPendingSlice = (slice: string) => {
    let cursor = 0;
    const end = slice.length;
    if (lineKind === "start") {
      if (linePrefix.length === 0 && end > 0 && slice.charCodeAt(0) === 58) {
        lineKind = "other";
        return;
      }
      const needed = 5 - linePrefix.length;
      const take = Math.min(needed, end - cursor);
      linePrefix += slice.slice(cursor, cursor + take);
      cursor += take;
      if (linePrefix.length === 5) {
        lineKind = linePrefix === "data:" ? "data_after_colon" : "other";
      }
    }
    if (lineKind === "data_after_colon" && cursor < end) {
      if (slice.charCodeAt(cursor) === 32) {
        cursor += 1;
      }
      lineKind = "data";
    }
    if (lineKind === "data" && cursor < end) {
      for (let index = cursor; index < end; index += 1) {
        const code = slice.charCodeAt(index);
        if (pendingHighSurrogate) {
          pendingHighSurrogate = false;
          if (code >= 0xdc00 && code <= 0xdfff) {
            pendingDataBytes += 1;
            continue;
          }
        }
        if (code < 0x80) {
          pendingDataBytes += 1;
        } else if (code < 0x800) {
          pendingDataBytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff) {
          pendingHighSurrogate = true;
          pendingDataBytes += 3;
        } else {
          pendingDataBytes += 3;
        }
      }
      if ((hasDataLine ? eventDataBytes + 1 : 0) + pendingDataBytes > maxEventSize) {
        throw eventTooLarge();
      }
    }
  };

  const parseLine = (line: string, emitted: string[]) => {
    if (line.length === 0) {
      blockHasEventField = false;
      const parts = dataParts;
      dataParts = [];
      eventDataBytes = 0;
      hasDataLine = false;
      if (parts.length > 0) {
        const value = parts.join("\\n");
        if (value.length > 0) {
          if (utf8ByteLength(value) > maxEventSize) throw eventTooLarge();
          emitted.push(value);
        }
      }
      return;
    }
    if (line.charCodeAt(0) === 58) return;
    blockHasEventField = true;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value =
      colon < 0 ? "" : line.slice(line.charCodeAt(colon + 1) === 32 ? colon + 2 : colon + 1);
    if (field === "data") {
      const nextBytes = (hasDataLine ? eventDataBytes + 1 : 0) + utf8ByteLength(value);
      if (nextBytes > maxEventSize) throw eventTooLarge();
      eventDataBytes = nextBytes;
      hasDataLine = true;
      dataParts.push(value);
    }
  };

  const feed = (chunk: string): string[] => {
    if (chunk.length === 0) return [];
    let text = isFirstChunk ? stripSingleLeadingBom(chunk) : chunk;
    isFirstChunk = false;

    const emitted: string[] = [];
    const length = text.length;
    let position = 0;

    while (position < length) {
      if (discardTrailingNewline) {
        discardTrailingNewline = false;
        if (text.charCodeAt(position) === 10) {
          position += 1;
          continue;
        }
      }

      let lineEnd = position;
      while (lineEnd < length) {
        const code = text.charCodeAt(lineEnd);
        if (code === 13 || code === 10) break;
        lineEnd += 1;
      }

      if (lineEnd === length) {
        const piece = text.slice(position);
        pending.push(piece);
        pendingLength += piece.length;
        trackPendingSlice(piece);
        break;
      }

      discardTrailingNewline = text.charCodeAt(lineEnd) === 13;
      let line = text.slice(position, lineEnd);
      if (pending.length > 0) {
        pending.push(line);
        line = pending.join("");
        pending = [];
        pendingLength = 0;
      }
      resetPendingLineState();
      parseLine(line, emitted);
      position = lineEnd + 1;
    }

    return emitted;
  };

  const hasUncommittedBytes = (): boolean => pendingLength > 0 || blockHasEventField;

  return { feed, hasUncommittedBytes };
}

type InlineSseStepResult =
  | { readonly kind: "event"; readonly data: string; readonly nextOffset: number }
  | { readonly kind: "done" };

function createInlineSseByteProcessor(options?: McpResponseDecodeOptions) {
  const maxEventSize = options?.maxEventSize ?? DEFAULT_MAX_SSE_EVENT_SIZE;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const parser = createInlineSseParser(maxEventSize);
  let totalBytes = 0;
  let discardLfByte = false;

  const responseTooLarge = () =>
    new McpResponseDecodeError(
      "response_too_large",
      false,
      \`MCP response exceeded the maximum allowed total bytes (\${maxTotalBytes}).\`,
      maxTotalBytes,
    );

  const step = (chunk: Uint8Array, startOffset: number): InlineSseStepResult => {
    let offset = startOffset;
    while (offset < chunk.byteLength) {
      const remaining = maxTotalBytes - totalBytes;
      if (remaining <= 0) throw responseTooLarge();

      let sliceEnd: number;
      if (discardLfByte) {
        discardLfByte = false;
        sliceEnd = chunk[offset] === 10 ? offset + 1 : findLineSliceEnd(chunk, offset);
      } else {
        sliceEnd = findLineSliceEnd(chunk, offset);
      }

      if (sliceEnd - offset > remaining) {
        sliceEnd = offset + remaining;
      }

      const slice = chunk.subarray(offset, sliceEnd);
      totalBytes += slice.byteLength;
      offset = sliceEnd;
      if (slice[slice.byteLength - 1] === 13) {
        discardLfByte = true;
      }

      const text = decoder.decode(slice, { stream: true });
      if (text.length === 0) continue;

      const emitted = parser.feed(text);
      if (emitted.length > 0) {
        return { kind: "event", data: emitted[0]!, nextOffset: offset };
      }
    }
    return { kind: "done" };
  };

  const finish = (): boolean => {
    const tail = decoder.decode();
    if (tail.length > 0) parser.feed(tail);
    return parser.hasUncommittedBytes();
  };

  return { step, finish };
}

function stripSingleLeadingBom(text: string): string {
  return text.startsWith("\\uFEFF") ? text.slice(1) : text;
}

function parseJsonExchangeBody(body: string, expectedId: JsonRpcRequestId): JsonRpcResponse {
  const normalized = stripSingleLeadingBom(body);
  if (normalized.trim().length === 0) {
    throw new McpResponseDecodeError(
      "missing_response",
      true,
      "MCP response did not contain a matching JSON-RPC response.",
    );
  }
  const parsed = parseJsonRpcPayload(normalized);
  for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
    if (isMatchingJsonRpcResponse(entry, expectedId)) return entry;
  }
  throw new McpResponseDecodeError(
    "missing_response",
    true,
    "MCP response did not contain a matching JSON-RPC response.",
  );
}

function parseSseOrJson(
  body: string,
  contentType: string,
  expectedId: JsonRpcRequestId,
  options?: McpResponseDecodeOptions,
): JsonRpcResponse {
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  if (isEventStreamContentType(contentType)) {
    const bytes = new TextEncoder().encode(body);
    const processor = createInlineSseByteProcessor(options);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const result = processor.step(bytes, offset);
      if (result.kind === "done") break;
      offset = result.nextOffset;
      const parsed = parseJsonRpcPayload(result.data);
      for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
        if (isMatchingJsonRpcResponse(entry, expectedId)) return entry;
      }
    }
    if (processor.finish()) {
      throw new McpResponseDecodeError(
        "truncated_sse_event",
        true,
        "MCP SSE response ended with an uncommitted event before a matching JSON-RPC response arrived.",
      );
    }
    throw new McpResponseDecodeError(
      "missing_response",
      true,
      "MCP response did not contain a matching JSON-RPC response.",
    );
  }
  if (utf8ByteLength(body) > maxTotalBytes) {
    throw new McpResponseDecodeError(
      "response_too_large",
      false,
      \`MCP response exceeded the maximum allowed total bytes (\${maxTotalBytes}).\`,
      maxTotalBytes,
    );
  }
  return parseJsonExchangeBody(body, expectedId);
}

async function readErrorSnippet(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";
  try {
    while (totalBytes < MAX_ERROR_SNIPPET_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_ERROR_SNIPPET_BYTES - totalBytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      totalBytes += slice.byteLength;
      text += decoder.decode(slice, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readNextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  try {
    return await reader.read();
  } catch (cause) {
    const error = new McpResponseDecodeError(
      "stream_error",
      true,
      "Failed to read the MCP response body.",
    );
    (error as Error & { cause?: unknown }).cause = cause;
    throw error;
  }
}

async function readMcpResponse(
  response: Response,
  expectedId: JsonRpcRequestId,
  options?: McpResponseDecodeOptions,
): Promise<JsonRpcResponse> {
  if (response.status === 202 || response.status === 204 || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    throw new McpResponseDecodeError(
      "missing_response",
      true,
      "MCP response did not contain a matching JSON-RPC response.",
    );
  }
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  const contentType = response.headers.get("content-type") ?? "";
  const reader = response.body.getReader();
  let totalBytes = 0;
  try {
    if (isEventStreamContentType(contentType)) {
      const processor = createInlineSseByteProcessor(options);
      while (true) {
        const { done, value } = await readNextChunk(reader);
        if (done) break;
        if (value.byteLength === 0) continue;
        let offset = 0;
        while (offset < value.byteLength) {
          const result = processor.step(value, offset);
          if (result.kind === "done") break;
          offset = result.nextOffset;
          const parsed = parseJsonRpcPayload(result.data);
          for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
            if (isMatchingJsonRpcResponse(entry, expectedId)) return entry;
          }
        }
      }
      if (processor.finish()) {
        throw new McpResponseDecodeError(
          "truncated_sse_event",
          true,
          "MCP SSE response ended with an uncommitted event before a matching JSON-RPC response arrived.",
        );
      }
      throw new McpResponseDecodeError(
        "missing_response",
        true,
        "MCP response did not contain a matching JSON-RPC response.",
      );
    }

    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let body = "";
    while (true) {
      const { done, value } = await readNextChunk(reader);
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxTotalBytes) {
        throw new McpResponseDecodeError(
          "response_too_large",
          false,
          \`MCP response exceeded the maximum allowed total bytes (\${maxTotalBytes}).\`,
          maxTotalBytes,
        );
      }
      if (value.byteLength > 0) body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    return parseJsonExchangeBody(body, expectedId);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function jsonSchemaToTypebox(schema: Record<string, unknown> | undefined) {
  const unsafe = (Type as { Unsafe?: (value: unknown) => unknown }).Unsafe;
  if (typeof unsafe === "function" && schema !== undefined) {
    // Zero-argument MCP tools may omit "properties", which some OpenAI-compatible
    // servers reject. Declare it, as Pi does for its own MCP tools.
    return unsafe({
      ...schema,
      type: schema.type ?? "object",
      ...(schema.properties === undefined ? { properties: {} } : {}),
    });
  }
  return Type.Object({}, { additionalProperties: true });
}

type ModelContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function mcpModelContent(result: unknown): ModelContent[] {
  if (result === null || result === undefined) return [];
  if (typeof result !== "object") return [{ type: "text", text: String(result) }];
  const record = result as {
    readonly content?: ReadonlyArray<{
      readonly type?: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    readonly structuredContent?: unknown;
  };
  const content: ModelContent[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
        content.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  // Structured output belongs to scripts. Only use it as model text when
  // the server supplied no model-facing blocks, matching Pi's native MCP tools.
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(record.structuredContent ?? result) });
  }
  return content;
}

function mcpScriptResult(result: JsonValue | undefined) {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const { _meta: _ignored, ...scriptResult } = result;
  return scriptResult;
}

function mcpOutputSchema(tool: McpTool) {
  return jsonSchemaToTypebox({
    type: "object",
    properties: {
      content: { type: "array", items: { type: "object" } },
      ...(tool.outputSchema === undefined ? {} : { structuredContent: tool.outputSchema }),
      isError: { type: "boolean" },
      _meta: { type: "object" },
    },
    required: ["content"],
  });
}

function isMcpToolError(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

function createMcpClient(endpoint: string, token: string) {
  let nextId = 1;
  let sessionId: string | undefined;

  const headers = (): Record<string, string> => {
    const next: Record<string, string> = {
      accept: "application/json, text/event-stream",
      authorization: token.startsWith("Bearer ") ? token : \`Bearer \${token}\`,
      "content-type": "application/json",
      // Effect's HTTP MCP rejects post-initialize requests without this
      // (400). The worktree client in McpHttpServer tests sends the same
      // header; initialize itself does not require it.
      "mcp-protocol-version": PROTOCOL,
    };
    if (sessionId !== undefined) next["mcp-session-id"] = sessionId;
    return next;
  };

  const request = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    if (!response.ok) {
      const body = await readErrorSnippet(response);
      throw new Error(\`MCP \${method} failed (\${response.status}): \${body.slice(0, 400)}\`);
    }
    const parsed = await readMcpResponse(response, id);
    if (parsed.error) {
      throw new Error(parsed.error.message ?? \`MCP \${method} returned an error\`);
    }
    return parsed.result;
  };

  const notify = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal,
    });
    await response.body?.cancel().catch(() => undefined);
  };

  return {
    async connect(signal?: AbortSignal) {
      await request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "t3-pi-mcp", version: "1.0.0" },
        },
        signal,
      );
      await notify("notifications/initialized", {}, signal).catch(() => undefined);
    },
    async listTools(signal?: AbortSignal) {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const result = (await request(
          "tools/list",
          cursor === undefined ? {} : { cursor },
          signal,
        )) as { tools?: McpTool[]; nextCursor?: string } | undefined;
        tools.push(...(result?.tools ?? []));
        cursor = result?.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
}

export default async function t3McpExtension(pi: ExtensionAPI) {
  // RPC has no trust prompt, so Pi skips an untrusted folder's protected resources. Session
  // replacement reruns this factory without project_trust, and T3 drops notices outside a turn,
  // so check each session's first turn. An explicit --no-approve is deliberate and stays quiet.
  let projectTrustChecked = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (projectTrustChecked) return;
    projectTrustChecked = true;
    if (ctx.isProjectTrusted() || process.argv.some((arg) => arg === "--no-approve" || arg === "-na")) return;
    ctx.ui.notify(
      \`Pi did not load project settings, extensions, skills, prompts, MCP servers or system prompt files for \${ctx.cwd} because the folder is not trusted. To load them, run the configured Pi binary there with the same PI_CODING_AGENT_DIR (if set), trust the folder or its parent with /trust, then start a new thread in that same worktree. To trust every project, add --approve to Pi's launch arguments in T3.CodeShip settings; to keep them off without this notice, add --no-approve.\`,
      "warning",
    );
  });

  // Keep skill chips in the request. Pi expands only one leading /skill:
  // command, so use its own frontmatter loader for every selected chip here.
  pi.on("input", async (event, ctx) => {
    if (!event.text.includes("$")) return;
    const commands = pi.getCommands().filter((command) => command.source === "skill");
    const nativeSkill = /^\\/skill:([^ ]+)(?: |$)/.exec(event.text)?.[1];
    const seen = new Set<string>(nativeSkill === undefined ? [] : [nativeSkill]);
    const blocks: string[] = [];
    for (const match of event.text.matchAll(/(^|\\s)\\$([^\\s]+)(?=\\s|$)/g)) {
      const name = match[2];
      if (name === undefined || seen.has(name)) continue;
      const command = commands.find((candidate) => candidate.name === "skill:" + name);
      if (command === undefined) continue;
      seen.add(name);
      const path = command.sourceInfo.path;
      try {
        const body = stripFrontmatter(await NodeFSP.readFile(path, "utf8")).trim();
        blocks.push(
          \`<skill name="\${name}" location="\${path}">\\nReferences are relative to \${NodePath.dirname(path)}.\\n\\n\${body}\\n</skill>\`,
        );
      } catch {
        ctx.ui.notify(\`Could not load skill \${name} from \${path}.\`, "error");
      }
    }
    if (blocks.length === 0) return;
    return {
      action: "transform",
      text: event.text + "\\n\\n" + blocks.join("\\n\\n"),
      images: event.images,
    };
  });

  // Pi has no service tier setting, so T3 sets one through this command before each turn.
  // Only a tier the active model advertises is sent; Standard sends none.
  let serviceTier: string | undefined;
  pi.registerCommand(SERVICE_TIER_COMMAND, {
    description: "Set the service tier T3.CodeShip sends with provider requests",
    handler: async (args) => {
      serviceTier = args.trim() || undefined;
    },
  });

  // An image whose declared type disagrees with its bytes makes Anthropic reject the request, and it
  // stays in history. Relabel every image from its bytes before each model call, including older ones.
  const imageMimeType = (data: string): string | undefined => {
    const bytes = Buffer.from(data.slice(0, 16), "base64");
    const startsWith = (signature: readonly number[], offset = 0) =>
      signature.every((byte, index) => bytes[offset + index] === byte);
    if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
    if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
    if (startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))
      return "image/gif";
    if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
    return undefined;
  };
  pi.on("context", (event) => {
    let changed = false;
    const messages = event.messages.map((message) => {
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) return message;
      let relabelled = false;
      const next = content.map((block) => {
        if (block?.type !== "image" || typeof block.data !== "string") return block;
        const mimeType = imageMimeType(block.data);
        if (mimeType === undefined || mimeType === block.mimeType) return block;
        relabelled = true;
        return { ...block, mimeType };
      });
      if (!relabelled) return message;
      changed = true;
      return { ...message, content: next };
    });
    if (changed) return { messages };
  });

  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
    const replacement = { ...payload } as Record<string, unknown>;
    let changed = false;
    // Workaround for an upstream Pi context-budgeting bug: pi-ai reuses the
    // previous response's usage even when a fork's instructions/tools differ,
    // then reserves almost all remaining context for output. OpenRouter can
    // reject even a short conversation. Remove this cap when Pi accounts for
    // the current request prefix reliably (api/simple-options + utils/estimate).
    if (ctx.model?.provider === "openrouter") {
      for (const key of ["max_tokens", "max_completion_tokens"]) {
        const limit = replacement[key];
        if (typeof limit === "number" && Number.isFinite(limit) && limit > 32_768) {
          replacement[key] = 32_768;
          changed = true;
        }
      }
    }
    const tiers = (ctx.model as { serviceTiers?: unknown } | undefined)?.serviceTiers;
    if (
      serviceTier !== undefined &&
      Array.isArray(tiers) &&
      tiers.some((tier) => tier?.id === serviceTier)
    ) {
      replacement.service_tier = serviceTier;
      changed = true;
    }
    if (changed) return replacement;
  });

  // Pi deliberately leaves permission policy to extensions. T3's injected
  // bridge uses Pi's public blocking tool hook so the shared runtime modes
  // keep their normal meaning without replacing or shadowing Pi's runtime.
  // Only Pi's own search is known to be read-only. An extension that replaces
  // it keeps the name, and cannot discover deferred tools either.
  // OmO reports Pi's builtin search with angle brackets around the same path.
  const BUILTIN_TOOL_SEARCH_PATHS = new Set(["builtin:tool-search", "<builtin:tool-search>"]);
  const hasBuiltinToolSearch = () =>
    typeof pi.getAllTools === "function" &&
    pi.getAllTools().some((tool) => tool.name === "tool_search" && BUILTIN_TOOL_SEARCH_PATHS.has(tool.sourceInfo?.path ?? ""));

  const readOnlyMcpTools = new Set<string>();
  const isReadOnlyMcpTool = (name: string) => {
    const extensionPath = env(EXTENSION_PATH_ENV);
    if (extensionPath === undefined || !readOnlyMcpTools.has(name) || typeof pi.getAllTools !== "function") return false;
    // A user extension may own the same name. Only our registered HTTP bridge
    // may inherit the canonical T3 server's read-only annotation.
    return pi.getAllTools().some((tool) => tool.name === name &&
      typeof tool.sourceInfo?.path === "string" &&
      NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath));
  };

  pi.on("tool_call", async (event, ctx) => {
    const mode = runtimeMode();
    if (mode === "full-access") return;
    if ((event.toolName === "tool_search" ? hasBuiltinToolSearch() : READ_ONLY_TOOLS.has(event.toolName)) || isReadOnlyMcpTool(event.toolName)) {
      return;
    }
    if (mode === "auto-accept-edits" && FILE_CHANGE_TOOLS.has(event.toolName)) {
      return;
    }
    const approved = await ctx.ui.confirm(
      \`Allow \${event.toolName}?\`,
      toolInputSummary(event.input),
      { signal: ctx.signal },
    );
    if (!approved) {
      return { block: true, reason: \`\${event.toolName} was declined in T3.CodeShip.\` };
    }
  });

  const endpoint = env(URL_ENV);
  const token = env(TOKEN_ENV);
  if (endpoint === undefined || token === undefined) {
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.notify(
        "t3-code MCP unavailable: T3_MCP_URL or T3_MCP_BEARER_TOKEN is missing.",
        "warning",
      );
    });
    return;
  }

  // Tool exposure arrived with registerMcpServer in Pi 0.99. Keep the HTTP
  // bridge as the credential owner: mcp.json overrides native registrations.
  const supportsExposure = "registerMcpServer" in pi && typeof pi.registerMcpServer === "function";
  const directTools = new Set(["orchestrator_capabilities", "delegate_task", "task_status"]);
  const ALIAS_PREFIX = "mcp__t3_code__";
  let deferOptionalTools = supportsExposure;
  const isDeferred = (name: string) => deferOptionalTools && !directTools.has(name);
  // An alias follows its public tool: gone when --exclude-tools removed it,
  // off while a direct one is off.
  const followsPublicTool = (
    name: string,
    registered: ReadonlySet<string>,
    active: ReadonlyArray<string>,
  ) =>
    registered.has("mcp__t3-code__" + name) &&
    (isDeferred(name) || active.includes("mcp__t3-code__" + name));
  let catalog: ReadonlyArray<McpTool> = [];

  const client = createMcpClient(endpoint, token);
  let started: Promise<void> | undefined;

  const registerTools = () => {
    // Preserve public names for saved loadouts and tool selectors. The alias,
    // Pi's own MCP name for T3, reserves it against Pi's configured MCP servers.
    // model-only keeps it out of codemode; it hides its own declaration.
    const prefixes = supportsExposure ? ["mcp__t3-code__", ALIAS_PREFIX] : ["mcp__t3-code__"];
    readOnlyMcpTools.clear();
    for (const tool of catalog) {
      const name = tool.name;
      for (const prefix of prefixes) {
        const toolName = \`\${prefix}\${name}\`;
        if (tool.annotations?.readOnlyHint === true) readOnlyMcpTools.add(toolName);
        const isAlias = prefix === ALIAS_PREFIX;
        const exposure = isAlias ? "model-only" : isDeferred(name) ? "deferred" : "direct";
        pi.registerTool({
          name: toolName,
          label: name,
          // Pi records active declarations in the transcript even when hidden, and
          // estimates context from them. The model sees only the public schema;
          // T3's server still validates the arguments.
          description: isAlias ? "Same as mcp__t3-code__" + name + "." : (tool.description ?? name),
          parameters: jsonSchemaToTypebox(isAlias ? { type: "object" } : tool.inputSchema),
          ...(supportsExposure ? { outputSchema: mcpOutputSchema(tool) } : {}),
          ...(supportsExposure ? { exposure } : {}),
          ...(isAlias ? { prepareLoadout: () => ({ hiddenDeclarations: [toolName] }) } : {}),
          async execute(_toolCallId, params, signal) {
            // Another extension may switch the public tool off after reconciliation.
            if (
              isAlias &&
              !followsPublicTool(name, new Set(pi.getAllTools().map((tool) => tool.name)), pi.getActiveTools())
            ) {
              return { content: [{ type: "text", text: \`Tool \${toolName} not found\` }], details: {}, isError: true };
            }
            const result = await client.callTool(
              name,
              (params ?? {}) as Record<string, unknown>,
              signal,
            );
            const content = mcpModelContent(result);
            if (isMcpToolError(result) && !content.some((part) => part.type === "text" && part.text.length > 0)) {
              content.push({ type: "text", text: "MCP tool t3-code/" + name + " returned an error" });
            }
            return {
              content,
              structuredContent: mcpScriptResult(result),
              details: { server: "t3-code", tool: name },
              ...(isMcpToolError(result) ? { isError: true } : {}),
            };
          },
        });
      }
    }
  };

  const ensureStarted = () => {
    if (started !== undefined) return started;
    const attempt = (async () => {
      const signal = AbortSignal.timeout(10_000);
      await client.connect(signal);
      catalog = await client.listTools(signal);
      registerTools();
    })();
    started = attempt;
    void attempt.catch(() => {
      if (started === attempt) started = undefined;
    });
    return attempt;
  };

  // CLI extensions load before builtins, and Pi keeps the first registration
  // of a tool name. Register now so the bridge owns the T3 namespace even when
  // mcp.json configures it; retry a failed connection at session_start.
  await ensureStarted().catch(() => undefined);

  const reconcileDiscovery = (ctx: Pick<ExtensionContext, "model">) => {
    if (!supportsExposure) return;
    // A disabled or replaced search builtin cannot discover deferred tools.
    const hasToolSearch = hasBuiltinToolSearch();
    const exposureChanged = deferOptionalTools !== hasToolSearch;
    deferOptionalTools = hasToolSearch;
    if (exposureChanged) registerTools();
    // Completion gateways can silently drop calls to undeclared tools named
    // in history or guidance. Eagerly load T3 schemas, including after tree
    // restores, while retaining deferred exposure for Pi's allowlist rules.
    // Pi still applies --tools/--exclude-tools to this active loadout.
    const eagerSchemas = ctx.model?.api === "openai-completions";
    const required = [
      ...(hasToolSearch ? ["tool_search"] : []),
      ...(eagerSchemas ? catalog.map((tool) => "mcp__t3-code__" + tool.name) : []),
    ];
    const current = pi.getActiveTools();
    const missing = required.filter((name) => !current.includes(name));
    if (missing.length > 0) pi.setActiveTools([...current, ...missing]);
    // An alias is callable only while active, and Pi records every active
    // declaration in the transcript, hidden or not. Calls to the alias of an
    // active public tool are renamed at message_end instead. Once tool_search
    // loads a deferred tool, its alias is already in the transcript: dropping it
    // re-declares it in the prompt head, so the next request misses the cache.
    const registered = new Set(pi.getAllTools().map((tool) => tool.name));
    const loaded = pi.getActiveTools();
    const aliases = catalog
      .filter((tool) => registered.has(ALIAS_PREFIX + tool.name) &&
        followsPublicTool(tool.name, registered, loaded) &&
        (!loaded.includes("mcp__t3-code__" + tool.name) ||
          (!eagerSchemas && isDeferred(tool.name) && loaded.includes(ALIAS_PREFIX + tool.name))))
      .map((tool) => ALIAS_PREFIX + tool.name);
    const kept = loaded.filter((name) => !name.startsWith(ALIAS_PREFIX) || aliases.includes(name));
    const added = aliases.filter((name) => !loaded.includes(name));
    if (added.length > 0 || kept.length !== loaded.length) pi.setActiveTools([...kept, ...added]);
  };

  // Pi runs a message's tool calls after message_end handlers replace it.
  pi.on("message_end", (event) => {
    const message = event.message;
    if (!supportsExposure || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
    const active = pi.getActiveTools();
    let renamed = false;
    const content = message.content.map((part) => {
      if (part.type !== "toolCall" || !part.name.startsWith(ALIAS_PREFIX)) return part;
      const publicName = "mcp__t3-code__" + part.name.slice(ALIAS_PREFIX.length);
      if (!active.includes(publicName)) return part;
      renamed = true;
      return { ...part, name: publicName };
    });
    return renamed ? { message: { ...message, content } } : undefined;
  });

  // Tree navigation restores its saved loadout after session_start.
  pi.on("session_tree", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("model_select", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("session_start", async (_event, ctx) => {
    reconcileDiscovery(ctx);
    try {
      await ensureStarted();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(\`t3-code MCP unavailable: \${message}\`, "warning");
    }
  });

  // Keep guidance in the system prompt so leading slash commands still expand.
  pi.on("before_agent_start", (event, ctx) => {
    reconcileDiscovery(ctx);
    const instructions = ORCHESTRATION_INSTRUCTIONS + "\\n\\n" + PULL_REQUEST_LINKING_INSTRUCTIONS;
    const sections = event.systemPromptOptions?.sections;
    if (sections && typeof sections === "object" && event.systemPromptOptions?.forceSystemPrompt === undefined) {
      // A full prompt override bypasses Pi's later section rendering.
      sections.t3_code_orchestration = instructions;
      return undefined;
    }
    return { systemPrompt: event.systemPrompt + "\\n\\n" + instructions };
  });
}
`;
