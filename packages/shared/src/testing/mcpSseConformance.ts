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
  | "too_large";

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
  readonly maxTotalBytes?: number;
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
      return "malformed_json";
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

function floodStreamResponse(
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
    name: "total-byte cap fails fast on flood of tiny notifications",
    contentType: "text/event-stream",
    maxTotalBytes: FLOOD_CAP_BYTES,
    buildBodyString(requestId) {
      return buildFloodBodyString(requestId);
    },
    buildResponse(requestId) {
      return floodStreamResponse(buildFloodChunks(requestId), this.contentType);
    },
    expected: { kind: "error", category: "too_large", retryable: false, failFast: true },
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

export function assertConformanceOutcome(
  testCase: McpSseConformanceCase,
  outcome: ConformanceOutcome,
  options?: {
    readonly allowCollapsedFramingFault?: boolean;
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
  expect(outcome.retryable).toBe(testCase.expected.retryable);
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
