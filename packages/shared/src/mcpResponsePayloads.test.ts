import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  DEFAULT_MAX_MCP_RESPONSE_BYTES,
  decodeHttpClientMcpExchange,
  decodeWebMcpExchange,
  isMcpResponseDecodeError,
  responsePayloads,
} from "./mcpResponsePayloads.ts";
import {
  assertConformanceOutcome,
  extractConformancePayloadFromResult,
  MCP_SSE_CONFORMANCE_CASES,
  outcomeFromThrownDecodeError,
  type ConformanceOutcome,
} from "./testing/mcpSseConformance.ts";

describe("responsePayloads", () => {
  it.effect.each([
    "text/event-stream",
    "text/event-stream; charset=utf-8",
    "Text/Event-Stream; Charset=UTF-8",
    "TEXT/EVENT-STREAM",
  ])("reads SSE payloads with Content-Type %s", (contentType) =>
    Effect.gen(function* () {
      const response = new Response(
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n' +
          'data: {"jsonrpc":"2.0","id":7,"result":{"text":"Keep This Case"}}\n\n',
        { headers: { "content-type": contentType } },
      );
      const payloads = yield* Stream.runCollect(
        responsePayloads(response, (cause) => ({ _tag: "ResponsePayloadError" as const, cause })),
      );

      expect(payloads).toEqual([
        { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
        { jsonrpc: "2.0", id: 7, result: { text: "Keep This Case" } },
      ]);
    }),
  );

  it.effect.each(["application/json", 'application/json; profile="TEXT/EVENT-STREAM"'])(
    "reads a JSON response with Content-Type %s",
    (contentType) =>
      Effect.gen(function* () {
        const response = new Response('{"jsonrpc":"2.0","id":7,"result":{}}', {
          headers: { "content-type": contentType },
        });
        const payloads = yield* Stream.runCollect(
          responsePayloads(response, (cause) => ({ _tag: "ResponsePayloadError" as const, cause })),
        );

        expect(payloads).toEqual([{ jsonrpc: "2.0", id: 7, result: {} }]);
      }),
  );
});

it.effect("reads SSE line endings across byte-chunk boundaries without splitting CRLF", () =>
  Effect.gen(function* () {
    for (const separator of [
      "\n\n",
      "\r\r",
      "\r\n\r\n",
      "\r\n\n",
      "\n\r",
      "\n\r\n",
      "\r\r\n",
      "\r\n\r",
    ]) {
      for (const dataLineSeparator of ["\n", "\r", "\r\n"]) {
        const bytes = new TextEncoder().encode(
          `: keep-alive${separator}data: {"id":1,${dataLineSeparator}data: "result":{"text":"café😀"}}${separator}` +
            'data: {"id":2,"result":{}}\n\ndata: {"id":3}',
        );
        for (let cut = 0; cut <= bytes.length; cut += 1) {
          const response = new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes.subarray(0, cut));
                controller.enqueue(bytes.subarray(cut));
                controller.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
          const payloads = yield* Stream.runCollect(
            responsePayloads(response, (cause) => ({
              _tag: "ResponsePayloadError" as const,
              cause,
              separator,
              dataLineSeparator,
              cut,
            })),
          );
          expect(
            Array.from(payloads),
            JSON.stringify({ separator, dataLineSeparator, cut }),
          ).toEqual([
            { id: 1, result: { text: "café😀" } },
            { id: 2, result: {} },
          ]);
        }
      }
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: {"id":4}${separator}`));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
      const payloads = yield* Stream.runCollect(
        responsePayloads(response, (cause) => ({
          _tag: "ResponsePayloadError" as const,
          cause,
          separator,
        })).pipe(Stream.take(1)),
      );
      expect(Array.from(payloads)).toEqual([{ id: 4 }]);
    }
  }),
);

it.effect("reads a multi-megabyte SSE event delivered in small chunks", () =>
  Effect.gen(function* () {
    const text = "x".repeat(8 * 1024 * 1024);
    const bytes = new TextEncoder().encode(
      `data: ${JSON.stringify({ id: 1, result: { text } })}\n\n`,
    );
    let offset = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === bytes.length) return controller.close();
          controller.enqueue(bytes.subarray(offset, offset + 256));
          offset = Math.min(offset + 256, bytes.length);
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const payloads = yield* Stream.runCollect(
      responsePayloads(response, (cause) => ({ _tag: "ResponsePayloadError" as const, cause })),
    );
    expect(Array.from(payloads)).toEqual([{ id: 1, result: { text } }]);
  }),
);

it.effect("picks the SSE reader from the media type alone, whatever its case", () =>
  Effect.gen(function* () {
    const response = new Response('data: {"id":1}\n\n', {
      headers: { "content-type": "Text/Event-Stream; charset=utf-8" },
    });
    const payloads = yield* Stream.runCollect(
      responsePayloads(response, (cause) => ({ _tag: "ResponsePayloadError" as const, cause })),
    );
    expect(Array.from(payloads)).toEqual([{ id: 1 }]);

    const json = new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
      headers: {
        "content-type": 'application/json; profile="https://example.com/Text/Event-Stream"',
      },
    });
    const jsonPayloads = yield* Stream.runCollect(
      responsePayloads(json, (cause) => ({ _tag: "ResponsePayloadError" as const, cause })),
    );
    expect(Array.from(jsonPayloads)).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  }),
);

it.effect.each(["text/event-stream", "application/json"])(
  "releases a stalled %s response body when its consumer is interrupted",
  (contentType) =>
    Effect.gen(function* () {
      const reading = Promise.withResolvers<void>();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>(
        {
          start(value) {
            controller = value;
          },
          pull() {
            reading.resolve();
          },
        },
        { highWaterMark: 0 },
      );
      const response = new Response(body, { headers: { "content-type": contentType } });
      const consumer = yield* Stream.runDrain(responsePayloads(response, String)).pipe(
        Effect.forkChild,
      );
      yield* Effect.promise(() => reading.promise);
      yield* Fiber.interrupt(consumer);
      try {
        expect(
          () => controller.enqueue(new TextEncoder().encode("late response bytes")),
          "interrupted MCP response must stop accepting body bytes",
        ).toThrow(TypeError);
        expect(body.locked, "interrupted MCP response must release its body").toBe(false);
      } finally {
        if (body.locked) controller.close();
      }
    }),
);

describe("MCP SSE exchange differential conformance (shared adapters)", () => {
  const dummyRequest = HttpClientRequest.post("http://127.0.0.1/mcp");

  it.effect.each(MCP_SSE_CONFORMANCE_CASES)("decodeWebMcpExchange handles $name", (testCase) =>
    Effect.gen(function* () {
      const requestId = 1;
      const built = testCase.buildResponse(requestId);
      const outcome: ConformanceOutcome = yield* decodeWebMcpExchange(built.response, {
        requestId,
        maxTotalBytes: testCase.maxTotalBytes,
        maxEventSize: testCase.maxEventSize,
      }).pipe(
        Effect.match({
          onSuccess: (envelope) => ({
            kind: "ok" as const,
            payload: extractConformancePayloadFromResult(envelope.result),
          }),
          onFailure: (error) => outcomeFromThrownDecodeError(error),
        }),
      );
      assertConformanceOutcome(testCase, outcome, {
        chunksPulled: built.chunksPulled(),
        totalChunks: built.totalChunks,
      });
    }),
  );

  it.effect.each(MCP_SSE_CONFORMANCE_CASES)(
    "decodeHttpClientMcpExchange handles $name",
    (testCase) =>
      Effect.gen(function* () {
        const requestId = 1;
        const built = testCase.buildResponse(requestId);
        const httpResponse = HttpClientResponse.fromWeb(dummyRequest, built.response);
        const outcome: ConformanceOutcome = yield* decodeHttpClientMcpExchange(httpResponse, {
          requestId,
          maxTotalBytes: testCase.maxTotalBytes,
          maxEventSize: testCase.maxEventSize,
        }).pipe(
          Effect.match({
            onSuccess: (envelope) => ({
              kind: "ok" as const,
              payload: extractConformancePayloadFromResult(envelope.result),
            }),
            onFailure: (error) => outcomeFromThrownDecodeError(error),
          }),
        );
        assertConformanceOutcome(testCase, outcome, {
          chunksPulled: built.chunksPulled(),
          totalChunks: built.totalChunks,
        });
      }),
  );

  it.effect("fails fast on a 100k+ tiny-notification flood under the default total-byte cap", () =>
    Effect.gen(function* () {
      const frame = new TextEncoder().encode(
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":"' +
          "a".repeat(160) +
          '"}}\n\n',
      );
      const totalFrames = Math.ceil((DEFAULT_MAX_MCP_RESPONSE_BYTES * 2) / frame.byteLength);
      let emitted = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (emitted >= totalFrames) return controller.close();
          emitted += 1;
          controller.enqueue(frame);
        },
      });
      const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
      const error = yield* decodeWebMcpExchange(response, { requestId: 1 }).pipe(Effect.flip);
      expect(isMcpResponseDecodeError(error)).toBe(true);
      expect(error.reason).toBe("response_too_large");
      expect(error.retryable).toBe(false);
      expect(error.maxBytes).toBe(DEFAULT_MAX_MCP_RESPONSE_BYTES);
      expect(emitted).toBeLessThan(totalFrames);
    }),
  );

  it.effect.each(["single-chunk", "split-chunks"])(
    "enforces maxEventSize independently of maxTotalBytes (%s)",
    (delivery) =>
      Effect.gen(function* () {
        const bytes = new TextEncoder().encode(
          `data: {"jsonrpc":"2.0","id":1,"result":{"text":"${"x".repeat(2_000)}"}}\n\n`,
        );
        const body =
          delivery === "single-chunk"
            ? bytes
            : new ReadableStream<Uint8Array>({
                start(controller) {
                  for (let offset = 0; offset < bytes.length; offset += 128) {
                    controller.enqueue(bytes.subarray(offset, offset + 128));
                  }
                  controller.close();
                },
              });
        const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
        const error = yield* decodeWebMcpExchange(response, {
          requestId: 1,
          maxEventSize: 512,
          maxTotalBytes: 64 * 1024,
        }).pipe(Effect.flip);
        expect(isMcpResponseDecodeError(error)).toBe(true);
        expect(error.reason).toBe("event_too_large");
        expect(error.retryable).toBe(false);
        expect(error.maxBytes).toBe(512);
      }),
  );
});
