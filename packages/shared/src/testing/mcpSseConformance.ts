// @effect-diagnostics globalJsonInEffect:off -- Conformance fixtures build raw JSON-RPC wire payloads.
import { expect } from "vite-plus/test";
import {
  isMcpResponseDecodeError,
  type McpResponseDecodeFailureReason,
} from "../mcpResponsePayloads.ts";

export interface ConformancePayload {
  readonly text: string;
  readonly count: number;
}

export type ConformanceFaultCategory =
  | "truncated_sse_event"
  | "malformed_json"
  | "missing_response"
  | "too_large"
  | "stream_error";

export type ConformanceReportedFault = ConformanceFaultCategory | "framing_error";

export type ConformanceOutcome =
  | { readonly kind: "ok"; readonly payload: ConformancePayload }
  | {
      readonly kind: "error";
      readonly category: ConformanceReportedFault;
      readonly retryable: boolean;
    };

export interface ConformanceResponseBuild {
  readonly response: Response;
  readonly chunksPulled: () => number;
  readonly totalChunks: number;
}

export interface McpSseConformanceCase {
  readonly name: string;
  readonly contentType: string;
  readonly maxTotalBytes?: number | ((requestId: string | number) => number);
  readonly maxEventSize?: number;
  readonly buildResponse: (requestId: string | number) => ConformanceResponseBuild;
  readonly buildBodyString: (requestId: string | number) => string;
  readonly expected:
    | { readonly kind: "ok"; readonly payload: ConformancePayload }
    | {
        readonly kind: "error";
        readonly category: ConformanceFaultCategory;
        readonly retryable: boolean;
        readonly failFast?: boolean;
      };
}

export function resolveConformanceMaxTotalBytes(
  testCase: Pick<McpSseConformanceCase, "maxTotalBytes">,
  requestId: string | number,
): number | undefined {
  return typeof testCase.maxTotalBytes === "function"
    ? testCase.maxTotalBytes(requestId)
    : testCase.maxTotalBytes;
}

export type ChunkDeliveryMode =
  | "single-chunk"
  | "split-before-final-newline"
  | "two-chunks"
  | "one-byte";

export interface McpSseEventSizeBoundaryCase {
  readonly name: string;
  readonly delivery: ChunkDeliveryMode;
  readonly build: (requestId: string | number) => {
    readonly contentType: string;
    readonly maxEventSize: number;
    readonly maxTotalBytes: number;
    readonly bodyString: string;
    readonly response: Response;
  };
  readonly expected:
    | { readonly kind: "ok"; readonly payload: ConformancePayload }
    | { readonly kind: "error"; readonly category: "too_large"; readonly retryable: false };
}

function makeToolCallResponseJson(requestId: string | number, payload: ConformancePayload): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: requestId,
    result: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
    },
  });
}

export function extractConformancePayloadFromResult(result: unknown): ConformancePayload {
  const record = result as {
    readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  };
  const text = (record.content ?? []).map((part) => part.text ?? "").join("");
  return JSON.parse(text) as ConformancePayload;
}

function categoryFromDecodeReason(
  reason: McpResponseDecodeFailureReason,
): ConformanceFaultCategory {
  switch (reason) {
    case "truncated_sse_event":
      return "truncated_sse_event";
    case "malformed_json":
      return "malformed_json";
    case "missing_response":
      return "missing_response";
    case "response_too_large":
    case "event_too_large":
      return "too_large";
    case "stream_error":
      return "stream_error";
  }
}

export function outcomeFromThrownDecodeError(cause: unknown): ConformanceOutcome {
  if (isMcpResponseDecodeError(cause)) {
    return {
      kind: "error",
      category: categoryFromDecodeReason(cause.reason),
      retryable: cause.retryable,
    };
  }
  if (typeof cause === "object" && cause !== null && "reason" in cause && "retryable" in cause) {
    const record = cause as { readonly reason: unknown; readonly retryable: unknown };
    if (typeof record.reason === "string" && typeof record.retryable === "boolean") {
      return {
        kind: "error",
        category: categoryFromDecodeReason(record.reason as McpResponseDecodeFailureReason),
        retryable: record.retryable,
      };
    }
  }
  throw new Error(`Expected a typed MCP decode error, received: ${String(cause)}`);
}

function chunksStreamResponse(
  chunks: ReadonlyArray<Uint8Array>,
  contentType: string,
): ConformanceResponseBuild {
  let index = 0;
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      pulled += 1;
      controller.enqueue(chunks[index]!);
      index += 1;
    },
  });
  return {
    response: new Response(body, { status: 200, headers: { "content-type": contentType } }),
    chunksPulled: () => pulled,
    totalChunks: chunks.length,
  };
}

function oneByteStreamResponse(text: string, contentType: string): ConformanceResponseBuild {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      pulled += 1;
      controller.enqueue(bytes.subarray(offset, offset + 1));
      offset += 1;
    },
  });
  return {
    response: new Response(body, { status: 200, headers: { "content-type": contentType } }),
    chunksPulled: () => pulled,
    totalChunks: bytes.length,
  };
}

function singleChunkResponse(text: string, contentType: string): ConformanceResponseBuild {
  return chunksStreamResponse([new TextEncoder().encode(text)], contentType);
}

function responseForDelivery(
  text: string,
  contentType: string,
  delivery: ChunkDeliveryMode,
  splitByteOffset?: number,
): Response {
  const bytes = new TextEncoder().encode(text);
  if (delivery === "single-chunk") {
    return singleChunkResponse(text, contentType).response;
  }
  if (delivery === "one-byte") {
    return oneByteStreamResponse(text, contentType).response;
  }
  if (delivery === "split-before-final-newline") {
    const cut = Math.max(0, bytes.byteLength - 1);
    return chunksStreamResponse([bytes.subarray(0, cut), bytes.subarray(cut)], contentType)
      .response;
  }
  const cut = splitByteOffset ?? Math.floor(bytes.byteLength / 2);
  return chunksStreamResponse([bytes.subarray(0, cut), bytes.subarray(cut)], contentType).response;
}

const FLOOD_NOTIFICATION_COUNT = 250;
const FLOOD_CAP_BYTES = 4_096;

function buildFloodChunks(requestId: string | number): ReadonlyArray<Uint8Array> {
  const encoder = new TextEncoder();
  const chunks: Array<Uint8Array> = [];
  for (let index = 0; index < FLOOD_NOTIFICATION_COUNT; index += 1) {
    chunks.push(
      encoder.encode(
        `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"step":${index}}}\n\n`,
      ),
    );
  }
  chunks.push(
    encoder.encode(`data: ${makeToolCallResponseJson(requestId, { text: "late", count: 0 })}\n\n`),
  );
  return chunks;
}

function buildFloodBodyString(requestId: string | number): string {
  const decoder = new TextDecoder();
  return buildFloodChunks(requestId)
    .map((chunk) => decoder.decode(chunk))
    .join("");
}

const BOM_BOUNDARY_PAYLOAD: ConformancePayload = { text: "b", count: 0 };

/**
 * Pads a plain JSON-RPC response with trailing spaces to an exact multiple of 4 UTF-8 bytes so
 * PeerMcpClient's `maxResultBytes * 4` cap and direct `maxTotalBytes` caps agree to the exact byte.
 */
function buildExactFourByteAlignedJson(requestId: string | number): string {
  const raw = makeToolCallResponseJson(requestId, BOM_BOUNDARY_PAYLOAD);
  const rawBytes = new TextEncoder().encode(raw).byteLength;
  const pad = (4 - (rawBytes % 4)) % 4;
  return `${raw}${" ".repeat(pad)}`;
}

export const MCP_SSE_CONFORMANCE_CASES: ReadonlyArray<McpSseConformanceCase> = [
  {
    name: "1-byte UTF-8, BOM, and CRLF splits across multi-line data events",
    contentType: "Text/Event-Stream; Charset=UTF-8",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, { text: "café 😀 日本語", count: 42 });
      const splitAt = answer.indexOf(',"result":') + 1;
      return (
        "\uFEFF: keep-alive\r\n\r\n" +
        'event: message\r\nid: evt-1\r\nretry: 1500\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"step":"café"}}\r\n\r\n' +
        "id: prime-1\r\ndata:\r\n\r\n" +
        `event: message\r\ndata: ${answer.slice(0, splitAt)}\r\ndata: ${answer.slice(splitAt)}\r\n\r\n`
      );
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "café 😀 日本語", count: 42 } },
  },
  {
    name: "interleaved notifications before and after response with mixed CR/LF separators",
    contentType: "text/event-stream; charset=utf-8",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, { text: "survived-notices", count: 2 });
      return (
        'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\r' +
        `data: ${answer}\r\r` +
        'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n'
      );
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "survived-notices", count: 2 } },
  },
  {
    name: "server-initiated ping requests with matching and foreign IDs before the answer",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const sameIdPing = JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "ping" });
      const otherPing = JSON.stringify({ jsonrpc: "2.0", id: "server-ping-99", method: "ping" });
      const wrongIdReply = makeToolCallResponseJson(999_999, { text: "wrong-id", count: 0 });
      const answer = makeToolCallResponseJson(requestId, { text: "matched-after-ping", count: 3 });
      return (
        `event: message\ndata: ${sameIdPing}\n\n` +
        `event: message\ndata: ${otherPing}\n\n` +
        `event: message\ndata: ${wrongIdReply}\n\n` +
        `event: message\ndata: ${answer}\n\n`
      );
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "matched-after-ping", count: 3 } },
  },
  {
    name: "single leading U+0020 space stripping preserves extra leading space",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, { text: "double-space-ok", count: 4 });
      return `data:  ${answer}\n\n`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "double-space-ok", count: 4 } },
  },
  {
    name: "single leading U+0020 stripping does not strip non-breaking space U+00A0",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, { text: "nbsp-leading", count: 5 });
      return `data: \u00A0${answer}\n\n`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "malformed_json", retryable: true },
  },
  {
    name: "single leading space rule does not trim trailing U+00A0 whitespace",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, { text: "nbsp-trailing", count: 6 });
      return `data: ${answer}\u00A0\n\n`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "malformed_json", retryable: true },
  },
  {
    name: "plain JSON response whose Content-Type parameter mentions text/event-stream",
    contentType: 'application/json; profile="text/event-stream"',
    buildBodyString(requestId) {
      return makeToolCallResponseJson(requestId, { text: "json-media-type", count: 7 });
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "json-media-type", count: 7 } },
  },
  {
    name: "single UTF-8 BOM-prefixed plain JSON response",
    contentType: "application/json; charset=utf-8",
    buildBodyString(requestId) {
      return `\uFEFF${makeToolCallResponseJson(requestId, { text: "json-bom-ok", count: 8 })}`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "json-bom-ok", count: 8 } },
  },
  {
    name: "double UTF-8 BOM-prefixed plain JSON response is malformed JSON",
    contentType: "application/json; charset=utf-8",
    buildBodyString(requestId) {
      return `\uFEFF\uFEFF${makeToolCallResponseJson(requestId, { text: "json-double-bom", count: 9 })}`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "malformed_json", retryable: true },
  },
  {
    name: "plain JSON response at exact maxTotalBytes boundary succeeds (BOM-free control)",
    contentType: "application/json; charset=utf-8",
    maxTotalBytes: (requestId) =>
      new TextEncoder().encode(buildExactFourByteAlignedJson(requestId)).byteLength,
    buildBodyString(requestId) {
      return buildExactFourByteAlignedJson(requestId);
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: BOM_BOUNDARY_PAYLOAD },
  },
  {
    name: "UTF-8 BOM wire bytes push exact-boundary plain JSON response over maxTotalBytes",
    contentType: "application/json; charset=utf-8",
    maxTotalBytes: (requestId) =>
      new TextEncoder().encode(buildExactFourByteAlignedJson(requestId)).byteLength,
    buildBodyString(requestId) {
      return `\uFEFF${buildExactFourByteAlignedJson(requestId)}`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "too_large", retryable: false },
  },
  {
    name: "total-byte cap fails fast on flood of tiny notifications",
    contentType: "text/event-stream",
    maxTotalBytes: FLOOD_CAP_BYTES,
    buildBodyString(requestId) {
      return buildFloodBodyString(requestId);
    },
    buildResponse(requestId) {
      return chunksStreamResponse(buildFloodChunks(requestId), this.contentType);
    },
    expected: { kind: "error", category: "too_large", retryable: false, failFast: true },
  },
  {
    name: "same-chunk trailing notification exceeding maxTotalBytes does not invalidate a committed answer",
    contentType: "text/event-stream",
    maxTotalBytes: 512,
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, { text: "same-chunk-cap", count: 12 });
      const oversizedNotice = JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { pad: "x".repeat(2_048) },
      });
      return `data: ${answer}\n\ndata: ${oversizedNotice}\n\n`;
    },
    buildResponse(requestId) {
      return singleChunkResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "same-chunk-cap", count: 12 } },
  },
  {
    name: "same-chunk trailing malformed JSON does not invalidate a committed answer",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, {
        text: "same-chunk-malformed-tail",
        count: 13,
      });
      return `data: ${answer}\n\ndata: {broken-tail\n\n`;
    },
    buildResponse(requestId) {
      return singleChunkResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "same-chunk-malformed-tail", count: 13 } },
  },
  {
    name: "same-chunk foreign and duplicate responses resolve to the first matching answer only",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const foreign = makeToolCallResponseJson(999_999, { text: "foreign", count: 0 });
      const first = makeToolCallResponseJson(requestId, { text: "first-only", count: 14 });
      const duplicate = makeToolCallResponseJson(requestId, { text: "duplicate", count: 99 });
      return `data: ${foreign}\n\ndata: ${first}\n\ndata: ${duplicate}\n\n`;
    },
    buildResponse(requestId) {
      return singleChunkResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "first-only", count: 14 } },
  },
  {
    name: "unterminated EOF with matching response and no trailing newline returns retryable truncation fault",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, { text: "unterminated-no-nl", count: 8 });
      return `event: message\ndata: ${answer}`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "truncated_sse_event", retryable: true },
  },
  {
    name: "unterminated EOF with matching response and only one trailing newline returns retryable truncation fault",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, { text: "unterminated-one-nl", count: 9 });
      return `event: message\ndata: ${answer}\n`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "truncated_sse_event", retryable: true },
  },
  {
    name: "committed notification followed by unterminated matching response returns retryable truncation fault",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, {
        text: "unterminated-after-notice",
        count: 10,
      });
      return (
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"step":1}}\n\n' +
        `data: ${answer}\r\n`
      );
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "truncated_sse_event", retryable: true },
  },
  {
    name: "committed matching response followed by uncommitted trailing EOF bytes still succeeds",
    contentType: "text/event-stream",
    buildBodyString(requestId) {
      const answer = makeToolCallResponseJson(requestId, {
        text: "committed-before-eof",
        count: 11,
      });
      return `data: ${answer}\n\ndata: {"jsonrpc":"2.0","id":999999`;
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "ok", payload: { text: "committed-before-eof", count: 11 } },
  },
  {
    name: "cleanly terminated notifications without matching response fail as missing_response",
    contentType: "text/event-stream",
    buildBodyString() {
      return 'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n';
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "missing_response", retryable: true },
  },
  {
    name: "cleanly terminated malformed JSON event fails as malformed_json",
    contentType: "text/event-stream",
    buildBodyString() {
      return "data: {not-valid-json}\n\n";
    },
    buildResponse(requestId) {
      return oneByteStreamResponse(this.buildBodyString(requestId), this.contentType);
    },
    expected: { kind: "error", category: "malformed_json", retryable: true },
  },
];

const BOUNDARY_DELIVERIES: ReadonlyArray<ChunkDeliveryMode> = [
  "single-chunk",
  "split-before-final-newline",
  "one-byte",
];

export const MCP_SSE_EVENT_SIZE_BOUNDARY_CASES: ReadonlyArray<McpSseEventSizeBoundaryCase> = [
  ...BOUNDARY_DELIVERIES.map((delivery): McpSseEventSizeBoundaryCase => ({
    name: `accepts ASCII event at exact UTF-8 maxEventSize boundary (${delivery})`,
    delivery,
    build(requestId) {
      const payload: ConformancePayload = { text: "exact-ascii", count: 1 };
      const json = makeToolCallResponseJson(requestId, payload);
      const exactBytes = new TextEncoder().encode(json).byteLength;
      const bodyString = `data: ${json}\n\n`;
      return {
        contentType: "text/event-stream",
        maxEventSize: exactBytes,
        maxTotalBytes: 64 * 1024,
        bodyString,
        response: responseForDelivery(bodyString, "text/event-stream", delivery),
      };
    },
    expected: { kind: "ok", payload: { text: "exact-ascii", count: 1 } },
  })),
  ...BOUNDARY_DELIVERIES.map((delivery): McpSseEventSizeBoundaryCase => ({
    name: `rejects ASCII event 1 byte above UTF-8 maxEventSize boundary (${delivery})`,
    delivery,
    build(requestId) {
      const payload: ConformancePayload = { text: "over-by-one", count: 2 };
      const json = makeToolCallResponseJson(requestId, payload);
      const exactBytes = new TextEncoder().encode(json).byteLength;
      const bodyString = `data: ${json}\n\n`;
      return {
        contentType: "text/event-stream",
        maxEventSize: exactBytes - 1,
        maxTotalBytes: 64 * 1024,
        bodyString,
        response: responseForDelivery(bodyString, "text/event-stream", delivery),
      };
    },
    expected: { kind: "error", category: "too_large", retryable: false },
  })),
  ...BOUNDARY_DELIVERIES.map((delivery): McpSseEventSizeBoundaryCase => ({
    name: `accepts multibyte UTF-8 event at exact maxEventSize boundary (${delivery})`,
    delivery,
    build(requestId) {
      const payload: ConformancePayload = { text: "café 😀 日本語", count: 3 };
      const json = makeToolCallResponseJson(requestId, payload);
      const exactBytes = new TextEncoder().encode(json).byteLength;
      const bodyString = `data: ${json}\n\n`;
      return {
        contentType: "text/event-stream",
        maxEventSize: exactBytes,
        maxTotalBytes: 64 * 1024,
        bodyString,
        response: responseForDelivery(bodyString, "text/event-stream", delivery),
      };
    },
    expected: { kind: "ok", payload: { text: "café 😀 日本語", count: 3 } },
  })),
  ...BOUNDARY_DELIVERIES.map((delivery): McpSseEventSizeBoundaryCase => ({
    name: `rejects multibyte UTF-8 event whose UTF-8 bytes exceed maxEventSize despite shorter UTF-16 length (${delivery})`,
    delivery,
    build(requestId) {
      const payload: ConformancePayload = { text: "😀".repeat(12) + "日本語".repeat(8), count: 4 };
      const json = makeToolCallResponseJson(requestId, payload);
      const exactBytes = new TextEncoder().encode(json).byteLength;
      // Strictly above UTF-16 code-unit length and strictly below UTF-8 byte length.
      const maxEventSize = json.length + Math.floor((exactBytes - json.length) / 2);
      const bodyString = `data: ${json}\n\n`;
      return {
        contentType: "text/event-stream",
        maxEventSize,
        maxTotalBytes: 64 * 1024,
        bodyString,
        response: responseForDelivery(bodyString, "text/event-stream", delivery),
      };
    },
    expected: { kind: "error", category: "too_large", retryable: false },
  })),
  ...(["single-chunk", "two-chunks", "one-byte"] as const).map(
    (delivery): McpSseEventSizeBoundaryCase => ({
      name: `trailing event exceeding maxEventSize does not invalidate committed answer (${delivery})`,
      delivery,
      build(requestId) {
        const payload: ConformancePayload = { text: "committed-first", count: 5 };
        const json = makeToolCallResponseJson(requestId, payload);
        const exactBytes = new TextEncoder().encode(json).byteLength;
        const firstFrame = `data: ${json}\n\n`;
        const oversizedNotice = JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { pad: "z".repeat(exactBytes * 3) },
        });
        const bodyString = `${firstFrame}data: ${oversizedNotice}\n\n`;
        const splitByteOffset = new TextEncoder().encode(firstFrame).byteLength;
        return {
          contentType: "text/event-stream",
          maxEventSize: exactBytes,
          maxTotalBytes: 64 * 1024,
          bodyString,
          response: responseForDelivery(bodyString, "text/event-stream", delivery, splitByteOffset),
        };
      },
      expected: { kind: "ok", payload: { text: "committed-first", count: 5 } },
    }),
  ),
];

export function assertConformanceOutcome(
  testCase: Pick<McpSseConformanceCase, "expected">,
  outcome: ConformanceOutcome,
  options?: {
    readonly allowCollapsedFramingFault?: boolean;
    readonly expectedRetryableOverride?: boolean;
    readonly chunksPulled?: number;
    readonly totalChunks?: number;
  },
): void {
  if (testCase.expected.kind === "ok") {
    expect(outcome).toEqual({ kind: "ok", payload: testCase.expected.payload });
    return;
  }
  expect(outcome.kind).toBe("error");
  if (outcome.kind !== "error") return;
  const expectedRetryable = options?.expectedRetryableOverride ?? testCase.expected.retryable;
  expect(outcome.retryable).toBe(expectedRetryable);
  if (
    options?.allowCollapsedFramingFault &&
    outcome.category === "framing_error" &&
    (testCase.expected.category === "truncated_sse_event" ||
      testCase.expected.category === "malformed_json")
  ) {
    // PeerMcpClient intentionally maps both framing faults to retryable peer_framing_error.
  } else {
    expect(outcome.category).toBe(testCase.expected.category);
  }
  if (
    testCase.expected.failFast &&
    options?.chunksPulled !== undefined &&
    options?.totalChunks !== undefined
  ) {
    expect(options.chunksPulled).toBeLessThan(options.totalChunks);
  }
}
