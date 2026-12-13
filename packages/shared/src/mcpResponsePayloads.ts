// Raw JSON-RPC payloads are decoded at the wire boundary before caller-specific schemas run.
// @effect-diagnostics globalJsonInEffect:off
import * as Effect from "effect/Effect";
import * as Pull from "effect/Pull";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

const BOM = "\uFEFF";
const LF = 10;
const CR = 13;
const COLON = 58;

/** Default per-event SSE buffer cap (>= 10 MiB to preserve multi-megabyte MCP tool results). */
const DEFAULT_MAX_SSE_EVENT_SIZE = 10 * 1024 * 1024;

/** Default outer byte cap across the entire HTTP response stream so notification floods fail fast. */
export const DEFAULT_MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;

export const McpResponseDecodeFailureReason = Schema.Literals([
  "truncated_sse_event",
  "malformed_json",
  "missing_response",
  "response_too_large",
  "event_too_large",
  "stream_error",
]);
export type McpResponseDecodeFailureReason = typeof McpResponseDecodeFailureReason.Type;

export class McpResponseDecodeError extends Schema.TaggedError<McpResponseDecodeError>()(
  "McpResponseDecodeError",
  {
    reason: McpResponseDecodeFailureReason,
    retryable: Schema.Boolean,
    maxBytes: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "truncated_sse_event":
        return "MCP SSE response ended with an uncommitted event before a matching JSON-RPC response arrived.";
      case "malformed_json":
        return "MCP response contained malformed JSON.";
      case "missing_response":
        return "MCP response did not contain a matching JSON-RPC response.";
      case "response_too_large":
        return this.maxBytes === undefined
          ? "MCP response exceeded the maximum allowed total bytes."
          : `MCP response exceeded the maximum allowed total bytes (${this.maxBytes}).`;
      case "event_too_large":
        return this.maxBytes === undefined
          ? "MCP SSE event exceeded the maximum allowed event size."
          : `MCP SSE event exceeded the maximum allowed event size (${this.maxBytes}).`;
      case "stream_error":
        return "Failed to read the MCP response body.";
    }
  }
}

export const isMcpResponseDecodeError = Schema.is(McpResponseDecodeError);

export type JsonRpcRequestId = string | number;

export interface JsonRpcResponseEnvelope {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcRequestId;
  readonly result?: unknown;
  readonly error?: unknown;
}

export interface McpResponseDecodeOptions {
  readonly maxEventSize?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
}

export interface McpExchangeDecodeOptions<E = never> extends McpResponseDecodeOptions {
  readonly requestId: JsonRpcRequestId;
  readonly onMessage?: ((message: unknown) => Effect.Effect<void, E>) | undefined;
  readonly drainAfterMatch?: boolean | undefined;
}

export interface McpByteResponse<E = unknown> {
  readonly status: number;
  readonly contentType: string | null | undefined;
  readonly stream: Stream.Stream<Uint8Array, E> | null;
  readonly discard?: Effect.Effect<void> | undefined;
}

function isEventStreamContentType(contentType: string | null | undefined): boolean {
  return (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase() === "text/event-stream";
}

function isMatchingJsonRpcResponse(
  value: unknown,
  requestId: JsonRpcRequestId,
): value is JsonRpcResponseEnvelope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.jsonrpc === "2.0" &&
    record.id === requestId &&
    !("method" in record) &&
    "result" in record !== "error" in record
  );
}

// Interrupting a read cannot settle the promise parked on read(), so the reader is cancelled
// from a finalizer instead; that settles the read and closes the body.
const scopedReader = (body: ReadableStream<Uint8Array>) =>
  Effect.acquireRelease(
    Effect.sync(() => body.getReader()),
    (reader) =>
      Effect.promise(() =>
        reader
          .cancel()
          .catch(() => undefined)
          .then(() => reader.releaseLock()),
      ),
  );

export const discardResponseBody = (response: Response): Effect.Effect<void> =>
  Effect.promise(() => response.body?.cancel().catch(() => undefined) ?? Promise.resolve());

async function* readerBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value.byteLength > 0) yield value;
  }
}

function fromWebResponse(response: Response): McpByteResponse<McpResponseDecodeError> {
  const body = response.body;
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    stream:
      body === null
        ? null
        : Stream.unwrap(
            scopedReader(body).pipe(
              Effect.map((reader) =>
                Stream.fromAsyncIterable(
                  readerBytes(reader),
                  (cause) =>
                    new McpResponseDecodeError({
                      reason: "stream_error",
                      retryable: true,
                      cause,
                    }),
                ),
              ),
            ),
          ),
    discard: discardResponseBody(response),
  };
}

export function fromHttpClientResponse(
  response: HttpClientResponse.HttpClientResponse,
): McpByteResponse<HttpClientError.HttpClientError> {
  return {
    status: response.status,
    contentType: response.headers["content-type"],
    stream: response.stream,
  };
}

const mapStreamError = <E>(
  stream: Stream.Stream<Uint8Array, E>,
): Stream.Stream<Uint8Array, McpResponseDecodeError> =>
  stream.pipe(
    Stream.mapError((cause) =>
      isMcpResponseDecodeError(cause)
        ? cause
        : new McpResponseDecodeError({ reason: "stream_error", retryable: true, cause }),
    ),
  );

const parseJsonPayload = (data: string): Effect.Effect<unknown, McpResponseDecodeError> =>
  Effect.try({
    try: () => JSON.parse(data) as unknown,
    catch: (cause) =>
      new McpResponseDecodeError({ reason: "malformed_json", retryable: true, cause }),
  });

function createSseByteProcessor(options?: McpResponseDecodeOptions) {
  const maxEventSize = options?.maxEventSize ?? DEFAULT_MAX_SSE_EVENT_SIZE;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  // Let Sse.makeParser strip at most one leading U+FEFF per WHATWG SSE.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

  let totalBytes = 0;
  let queued: Array<string> = [];
  let oversizedEvent = false;

  // Mirrors Sse.makeParser line/block boundaries to detect uncommitted bytes on EOF without
  // synthesizing a trailing blank line (WHATWG SSE discards uncommitted EOF data).
  let isFirstChunk = true;
  let discardLf = false;
  let lineHasChars = false;
  let lineStartsWithColon = false;
  let blockHasEventField = false;

  const trackUncommitted = (chunk: string) => {
    if (chunk.length === 0) return;
    let text = chunk;
    if (isFirstChunk && text.startsWith(BOM)) {
      text = text.slice(BOM.length);
    }
    isFirstChunk = false;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (discardLf) {
        discardLf = false;
        if (code === LF) continue;
      }
      if (code === CR || code === LF) {
        if (code === CR) discardLf = true;
        if (lineHasChars) {
          if (!lineStartsWithColon) blockHasEventField = true;
          lineHasChars = false;
          lineStartsWithColon = false;
        } else {
          blockHasEventField = false;
        }
      } else {
        if (!lineHasChars) {
          lineStartsWithColon = code === COLON;
        }
        lineHasChars = true;
      }
    }
  };

  // Sse.makeParser checks maxEventSize only after the chunk loop, so a complete event inside one
  // chunk clears `data` before that check; enforce the cap on dispatched events as well.
  const parser = Sse.makeParser(
    (event) => {
      if (event._tag !== "Event") return;
      if (event.data.length > maxEventSize) {
        oversizedEvent = true;
        parser.reset();
        return;
      }
      if (event.data.length > 0) {
        queued.push(event.data);
      }
    },
    { maxEventSize },
  );

  const push = (chunk: Uint8Array): Effect.Effect<ReadonlyArray<string>, McpResponseDecodeError> =>
    Effect.suspend(() => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxTotalBytes) {
        return Effect.fail(
          new McpResponseDecodeError({
            reason: "response_too_large",
            retryable: false,
            maxBytes: maxTotalBytes,
          }),
        );
      }
      if (chunk.byteLength === 0) return Effect.succeed([]);
      const text = decoder.decode(chunk, { stream: true });
      if (text.length === 0) return Effect.succeed([]);
      trackUncommitted(text);
      const error = parser.feed(text);
      if (oversizedEvent || error !== undefined) {
        return Effect.fail(
          new McpResponseDecodeError({
            reason: "event_too_large",
            retryable: false,
            maxBytes: maxEventSize,
            ...(error === undefined ? {} : { cause: error }),
          }),
        );
      }
      if (queued.length === 0) return Effect.succeed([]);
      const emitted = queued;
      queued = [];
      return Effect.succeed(emitted);
    });

  const finish = (): Effect.Effect<boolean, McpResponseDecodeError> =>
    Effect.suspend(() => {
      const tail = decoder.decode();
      if (tail.length > 0) {
        trackUncommitted(tail);
        const error = parser.feed(tail);
        if (error !== undefined) {
          return Effect.fail(
            new McpResponseDecodeError({
              reason: "event_too_large",
              retryable: false,
              maxBytes: maxEventSize,
              cause: error,
            }),
          );
        }
      }
      return Effect.succeed(lineHasChars || blockHasEventField);
    });

  return { push, finish };
}

// Untraced: bounded byte-stream framing helper covered by the caller's span.
const readBoundedText = Effect.fnUntraced(function* (
  byteStream: Stream.Stream<Uint8Array, McpResponseDecodeError>,
  maxTotalBytes: number,
): Effect.fn.Return<string, McpResponseDecodeError> {
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";
  yield* Effect.scoped(
    Effect.gen(function* () {
      const pull = yield* Stream.toPull(byteStream);
      while (true) {
        const next = yield* pull.pipe(Pull.catchDone(() => Effect.undefined));
        if (next === undefined) break;
        for (const chunk of next) {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxTotalBytes) {
            return yield* new McpResponseDecodeError({
              reason: "response_too_large",
              retryable: false,
              maxBytes: maxTotalBytes,
            });
          }
          if (chunk.byteLength > 0) {
            text += decoder.decode(chunk, { stream: true });
          }
        }
      }
    }),
  );
  text += decoder.decode();
  return text;
});

export function decodeMcpResponseStream<E = unknown>(
  response: McpByteResponse<E>,
  options?: McpResponseDecodeOptions,
): Stream.Stream<unknown, McpResponseDecodeError> {
  if (response.status === 202 || response.status === 204) {
    return response.discard === undefined
      ? Stream.empty
      : Stream.unwrap(response.discard.pipe(Effect.as(Stream.empty)));
  }
  if (response.stream === null) return Stream.empty;
  const byteStream = mapStreamError(response.stream);
  if (isEventStreamContentType(response.contentType)) {
    return Stream.suspend(() => {
      const processor = createSseByteProcessor(options);
      return byteStream.pipe(
        Stream.mapEffect(processor.push),
        Stream.flattenIterable,
        Stream.mapEffect(parseJsonPayload),
        Stream.concat(
          Stream.fromEffect(processor.finish()).pipe(Stream.flatMap(() => Stream.empty)),
        ),
      );
    });
  }
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  return Stream.unwrap(
    readBoundedText(byteStream, maxTotalBytes).pipe(
      Effect.flatMap((text) =>
        text.trim().length === 0
          ? Effect.succeed(Stream.empty)
          : parseJsonPayload(text).pipe(Effect.map((payload) => Stream.succeed(payload))),
      ),
    ),
  );
}

export function responsePayloads<E>(
  response: Response,
  onError: (cause: unknown) => E,
  options?: McpResponseDecodeOptions,
): Stream.Stream<unknown, E> {
  return decodeMcpResponseStream(fromWebResponse(response), options).pipe(Stream.mapError(onError));
}

// Untraced: per-exchange byte-stream decoder covered by the caller's span.
const decodeMcpExchange = Effect.fnUntraced(function* <E = never>(
  response: McpByteResponse<unknown>,
  options: McpExchangeDecodeOptions<E>,
): Effect.fn.Return<JsonRpcResponseEnvelope, McpResponseDecodeError | E> {
  if (response.status === 202 || response.status === 204) {
    if (response.discard !== undefined) yield* response.discard;
    return yield* new McpResponseDecodeError({
      reason: "missing_response",
      retryable: true,
    });
  }
  if (response.stream === null) {
    return yield* new McpResponseDecodeError({
      reason: "missing_response",
      retryable: true,
    });
  }
  const byteStream = mapStreamError(response.stream);
  const drainAfterMatch = options.drainAfterMatch === true;

  if (!isEventStreamContentType(response.contentType)) {
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
    const text = yield* readBoundedText(byteStream, maxTotalBytes);
    if (text.trim().length === 0) {
      return yield* new McpResponseDecodeError({
        reason: "missing_response",
        retryable: true,
      });
    }
    const payload = yield* parseJsonPayload(text);
    let matched: JsonRpcResponseEnvelope | undefined;
    for (const entry of Array.isArray(payload) ? payload : [payload]) {
      if (options.onMessage !== undefined) {
        yield* options.onMessage(entry);
      }
      if (matched === undefined && isMatchingJsonRpcResponse(entry, options.requestId)) {
        matched = entry;
        if (!drainAfterMatch) return matched;
      }
    }
    if (matched !== undefined) return matched;
    return yield* new McpResponseDecodeError({
      reason: "missing_response",
      retryable: true,
    });
  }

  const processor = createSseByteProcessor(options);
  let matched: JsonRpcResponseEnvelope | undefined;

  yield* Effect.scoped(
    Effect.gen(function* () {
      const pull = yield* Stream.toPull(byteStream);
      while (true) {
        const next = yield* pull.pipe(Pull.catchDone(() => Effect.undefined));
        if (next === undefined) break;
        for (const chunk of next) {
          const events = yield* processor.push(chunk);
          for (const data of events) {
            const payload = yield* parseJsonPayload(data);
            for (const entry of Array.isArray(payload) ? payload : [payload]) {
              if (options.onMessage !== undefined) {
                yield* options.onMessage(entry);
              }
              if (matched === undefined && isMatchingJsonRpcResponse(entry, options.requestId)) {
                matched = entry;
                if (!drainAfterMatch) return;
              }
            }
          }
        }
      }
    }),
  );

  if (matched !== undefined) return matched;
  const hasUncommittedBytes = yield* processor.finish();
  return yield* new McpResponseDecodeError({
    reason: hasUncommittedBytes ? "truncated_sse_event" : "missing_response",
    retryable: true,
  });
});

export function decodeWebMcpExchange<E = never>(
  response: Response,
  options: McpExchangeDecodeOptions<E>,
): Effect.Effect<JsonRpcResponseEnvelope, McpResponseDecodeError | E> {
  return decodeMcpExchange(fromWebResponse(response), options);
}

/** Promise boundary adapter for standalone non-Effect Node scripts that decode MCP HTTP replies. */
export function decodeWebMcpExchangePromise(
  response: Response,
  options: McpExchangeDecodeOptions,
): Promise<JsonRpcResponseEnvelope> {
  return Effect.runPromise(decodeWebMcpExchange(response, options));
}

export function decodeHttpClientMcpExchange<E = never>(
  response: HttpClientResponse.HttpClientResponse,
  options: McpExchangeDecodeOptions<E>,
): Effect.Effect<JsonRpcResponseEnvelope, McpResponseDecodeError | E> {
  return decodeMcpExchange(fromHttpClientResponse(response), options);
}
