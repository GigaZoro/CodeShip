// Raw JSON-RPC payloads are decoded at the wire boundary before caller-specific schemas run.
// @effect-diagnostics globalJsonInEffect:off
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const BOM = "\uFEFF";
const LF = 10;
const CR = 13;
const SPACE = 32;
const COLON = 58;

/** Default per-event SSE data cap in UTF-8 bytes (>= 10 MiB to preserve multi-megabyte MCP tool results). */
const DEFAULT_MAX_SSE_EVENT_SIZE = 10 * 1024 * 1024;

/** Default outer byte cap across the entire HTTP response stream so notification floods fail fast. */
export const DEFAULT_MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;

const DEFAULT_ERROR_SNIPPET_BYTES = 4_096;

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
    if (byte === LF || byte === CR) return index + 1;
  }
  return chunk.byteLength;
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

const discardHttpClientResponseBody = (
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<void> =>
  Option.match(HttpClientResponse.toWeb(response), {
    onSome: discardResponseBody,
    onNone: () => Effect.scoped(Stream.toPull(response.stream).pipe(Effect.asVoid, Effect.ignore)),
  });

/**
 * Drains an ignored `HttpClientResponse` body without buffering it in memory while still honoring
 * stalled-body timeouts and enforcing a total byte ceiling.
 */
export const drainBoundedHttpClientResponseBody = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  maxTotalBytes: number = DEFAULT_MAX_MCP_RESPONSE_BYTES,
): Effect.fn.Return<void, HttpClientError.HttpClientError | McpResponseDecodeError> {
  const web = HttpClientResponse.toWeb(response);
  if (Option.isSome(web) && web.value.body === null) return;
  let totalBytes = 0;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const pull = yield* Stream.toPull(response.stream);
      while (true) {
        const next = yield* pull.pipe(
          Pull.catchDone(() => Effect.undefined),
          Effect.catchIf(
            (error) => error.reason._tag === "EmptyBodyError",
            () => Effect.undefined,
          ),
        );
        if (next === undefined) return;
        for (const chunk of next) {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxTotalBytes) {
            return yield* new McpResponseDecodeError({
              reason: "response_too_large",
              retryable: false,
              maxBytes: maxTotalBytes,
            });
          }
        }
      }
    }),
  );
});

/** Reads at most `maxBytes` of a Web `Response` for error diagnostics, then cancels the stream. */
export async function readBoundedResponseSnippet(
  response: Response,
  maxBytes: number = DEFAULT_ERROR_SNIPPET_BYTES,
): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - totalBytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      totalBytes += slice.byteLength;
      text += decoder.decode(slice, { stream: true });
    }
    return text + decoder.decode();
  } catch {
    return text;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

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
  const web = HttpClientResponse.toWeb(response);
  const stream =
    Option.isSome(web) && web.value.body === null
      ? null
      : response.stream.pipe(
          Stream.catchIf(
            (error) => error.reason._tag === "EmptyBodyError",
            () => Stream.empty,
          ),
        );
  return {
    status: response.status,
    contentType: response.headers["content-type"],
    stream,
    discard: discardHttpClientResponseBody(response),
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

type SseStepResult =
  | { readonly _tag: "Event"; readonly data: string; readonly nextOffset: number }
  | { readonly _tag: "Done" }
  | { readonly _tag: "Error"; readonly error: McpResponseDecodeError };

function createSseByteProcessor(options?: McpResponseDecodeOptions) {
  const maxEventSize = options?.maxEventSize ?? DEFAULT_MAX_SSE_EVENT_SIZE;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  // Let Sse.makeParser strip at most one leading U+FEFF per WHATWG SSE.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

  let totalBytes = 0;
  let discardLfByte = false;
  let emittedData: string | undefined;

  // Mirrors Sse.makeParser line/block boundaries to detect uncommitted bytes on EOF without
  // synthesizing a trailing blank line, and counts exact UTF-8 bytes of `event.data`
  // independently of chunk boundaries, SSE field syntax, and trailing newlines.
  let isFirstText = true;
  let discardLfText = false;
  let lineHasChars = false;
  let lineStartsWithColon = false;
  let blockHasEventField = false;
  let lineKind: "start" | "data_after_colon" | "data" | "other" = "start";
  let linePrefix = "";
  let pendingDataBytes = 0;
  let pendingHighSurrogate = false;
  let eventDataBytes = 0;
  let hasDataLine = false;

  const eventTooLarge = () =>
    new McpResponseDecodeError({
      reason: "event_too_large",
      retryable: false,
      maxBytes: maxEventSize,
    });

  const responseTooLarge = () =>
    new McpResponseDecodeError({
      reason: "response_too_large",
      retryable: false,
      maxBytes: maxTotalBytes,
    });

  const checkProjectedEventSize = (): boolean =>
    (hasDataLine ? eventDataBytes + 1 : 0) + pendingDataBytes > maxEventSize;

  const addDataSliceBytes = (text: string, start: number, end: number): boolean => {
    for (let index = start; index < end; index += 1) {
      const code = text.charCodeAt(index);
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
    return checkProjectedEventSize();
  };

  const trackAndCheck = (chunk: string): boolean => {
    if (chunk.length === 0) return false;
    let text = chunk;
    if (isFirstText && text.startsWith(BOM)) {
      text = text.slice(BOM.length);
    }
    isFirstText = false;

    let index = 0;
    const length = text.length;
    while (index < length) {
      const code = text.charCodeAt(index);
      if (discardLfText) {
        discardLfText = false;
        if (code === LF) {
          index += 1;
          continue;
        }
      }
      if (code === CR || code === LF) {
        if (code === CR) discardLfText = true;
        if (lineHasChars) {
          if (!lineStartsWithColon) {
            blockHasEventField = true;
            if (lineKind === "data" || lineKind === "data_after_colon") {
              eventDataBytes = (hasDataLine ? eventDataBytes + 1 : 0) + pendingDataBytes;
              hasDataLine = true;
              if (eventDataBytes > maxEventSize) return true;
            } else if (lineKind === "start" && linePrefix === "data") {
              eventDataBytes = hasDataLine ? eventDataBytes + 1 : 0;
              hasDataLine = true;
              if (eventDataBytes > maxEventSize) return true;
            }
          }
          lineHasChars = false;
          lineStartsWithColon = false;
          lineKind = "start";
          linePrefix = "";
          pendingDataBytes = 0;
          pendingHighSurrogate = false;
        } else {
          blockHasEventField = false;
          eventDataBytes = 0;
          hasDataLine = false;
        }
        index += 1;
        continue;
      }

      if (!lineHasChars) {
        lineStartsWithColon = code === COLON;
        lineHasChars = true;
      }

      let runEnd = index;
      while (runEnd < length) {
        const current = text.charCodeAt(runEnd);
        if (current === CR || current === LF) break;
        runEnd += 1;
      }

      if (!lineStartsWithColon) {
        let cursor = index;
        if (lineKind === "start") {
          const needed = 5 - linePrefix.length;
          const take = Math.min(needed, runEnd - cursor);
          linePrefix += text.slice(cursor, cursor + take);
          cursor += take;
          if (linePrefix.length === 5) {
            lineKind = linePrefix === "data:" ? "data_after_colon" : "other";
          }
        }
        if (lineKind === "data_after_colon" && cursor < runEnd) {
          if (text.charCodeAt(cursor) === SPACE) {
            cursor += 1;
          }
          lineKind = "data";
        }
        if (lineKind === "data" && cursor < runEnd) {
          if (addDataSliceBytes(text, cursor, runEnd)) return true;
        }
      }

      index = runEnd;
    }
    return false;
  };

  // Outer maxTotalBytes and exact UTF-8 eventDataBytes enforce both limits independently of
  // chunking; Sse.makeParser's built-in cap counts UTF-16 syntax + trailing newline.
  const parser = Sse.makeParser(
    (event) => {
      if (event._tag !== "Event") return;
      if (event.data.length > 0) {
        emittedData = event.data;
      }
    },
    { maxEventSize: Number.POSITIVE_INFINITY },
  );

  // Processes at most one SSE line ending per slice so events dispatch in wire order before
  // trailing oversized/malformed bytes in the same chunk are inspected.
  const step = (chunk: Uint8Array, startOffset: number): SseStepResult => {
    let offset = startOffset;
    while (offset < chunk.byteLength) {
      const remaining = maxTotalBytes - totalBytes;
      if (remaining <= 0) {
        return { _tag: "Error", error: responseTooLarge() };
      }

      let sliceEnd: number;
      if (discardLfByte) {
        discardLfByte = false;
        sliceEnd = chunk[offset] === LF ? offset + 1 : findLineSliceEnd(chunk, offset);
      } else {
        sliceEnd = findLineSliceEnd(chunk, offset);
      }

      if (sliceEnd - offset > remaining) {
        sliceEnd = offset + remaining;
      }

      const slice = chunk.subarray(offset, sliceEnd);
      totalBytes += slice.byteLength;
      offset = sliceEnd;
      if (slice[slice.byteLength - 1] === CR) {
        discardLfByte = true;
      }

      const text = decoder.decode(slice, { stream: true });
      if (text.length === 0) continue;

      if (trackAndCheck(text)) {
        parser.reset();
        return { _tag: "Error", error: eventTooLarge() };
      }

      parser.feed(text);

      if (emittedData !== undefined) {
        const data = emittedData;
        emittedData = undefined;
        if (utf8ByteLength(data) > maxEventSize) {
          parser.reset();
          return { _tag: "Error", error: eventTooLarge() };
        }
        return { _tag: "Event", data, nextOffset: offset };
      }
    }
    return { _tag: "Done" };
  };

  const finish = (): Effect.Effect<boolean, McpResponseDecodeError> =>
    Effect.suspend(() => {
      const tail = decoder.decode();
      if (tail.length > 0) {
        if (trackAndCheck(tail)) {
          parser.reset();
          return Effect.fail(eventTooLarge());
        }
        parser.feed(tail);
      }
      return Effect.succeed(lineHasChars || blockHasEventField);
    });

  return { step, finish };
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
        Stream.flatMap((chunk) =>
          Stream.unfold(0, (offset) => {
            if (offset >= chunk.byteLength) return Effect.undefined;
            const result = processor.step(chunk, offset);
            if (result._tag === "Error") return Effect.fail(result.error);
            if (result._tag === "Done") return Effect.undefined;
            return Effect.succeed([result.data, result.nextOffset] as const);
          }),
        ),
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
    for (const entry of Array.isArray(payload) ? payload : [payload]) {
      if (options.onMessage !== undefined) {
        yield* options.onMessage(entry);
      }
      if (isMatchingJsonRpcResponse(entry, options.requestId)) {
        return entry;
      }
    }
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
          let offset = 0;
          while (offset < chunk.byteLength) {
            const result = processor.step(chunk, offset);
            if (result._tag === "Error") return yield* result.error;
            if (result._tag === "Done") break;
            offset = result.nextOffset;
            const payload = yield* parseJsonPayload(result.data);
            for (const entry of Array.isArray(payload) ? payload : [payload]) {
              if (options.onMessage !== undefined) {
                yield* options.onMessage(entry);
              }
              if (isMatchingJsonRpcResponse(entry, options.requestId)) {
                matched = entry;
                return;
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
