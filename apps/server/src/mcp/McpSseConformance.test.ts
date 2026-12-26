// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off -- Evaluates the standalone Pi extension source and drives Node stdio streams for differential conformance testing.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeVM from "node:vm";

import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { makeAcpMcpOverAcpBridge } from "@t3tools/provider-acp/server/mcpOverAcpBridge";
import { PI_T3_MCP_EXTENSION_SOURCE } from "@t3tools/provider-pi/server/mcpExtensionSource";
import {
  assertConformanceOutcome,
  extractConformancePayloadFromResult,
  MCP_SSE_CONFORMANCE_CASES,
  MCP_SSE_EVENT_SIZE_BOUNDARY_CASES,
  outcomeFromThrownDecodeError,
  resolveConformanceMaxTotalBytes,
  type ConformanceOutcome,
  type McpSseConformanceCase,
  type McpSseEventSizeBoundaryCase,
} from "@t3tools/shared/testing/mcpSseConformance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readFakeProviderMcpResponse } from "../../integration/upgradeChaos/fakeProviderAgent.ts";
import { classifyPeerFailure } from "../peer/PeerFailure.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { mcpToolSession, runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";

const ConformancePayloadSchema = Schema.Struct({
  text: Schema.String,
  count: Schema.Number,
});

interface EvaluatedPiExtensionSse {
  readonly parseSseOrJson: (
    body: string,
    contentType: string,
    expectedId: number | string,
    options?: { readonly maxEventSize?: number; readonly maxTotalBytes?: number },
  ) => { readonly result?: unknown; readonly error?: unknown };
  readonly readMcpResponse: (
    response: Response,
    expectedId: number | string,
    options?: { readonly maxEventSize?: number; readonly maxTotalBytes?: number },
  ) => Promise<{ readonly result?: unknown; readonly error?: unknown }>;
  readonly createInlineSseParser: (maxEventSize: number) => {
    readonly feed: (chunk: string) => ReadonlyArray<string>;
    readonly hasUncommittedBytes: () => boolean;
  };
}

function evaluatePiExtensionSse(): EvaluatedPiExtensionSse {
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  return NodeVM.runInNewContext(
    `${source}\n({ parseSseOrJson, readMcpResponse, createInlineSseParser })`,
    {
      process: { env: {} },
      AbortSignal,
      TextDecoder,
      TextEncoder,
      NodeCrypto,
      NodePath,
      Type: { Unsafe: (schema: unknown) => schema },
    },
  ) as EvaluatedPiExtensionSse;
}

const piExtension = evaluatePiExtensionSse();

function runPeerMcpClientCase(testCase: McpSseConformanceCase) {
  return Effect.scoped(
    Effect.gen(function* () {
      let chunksPulled: (() => number) | undefined;
      let totalChunks: number | undefined;
      const environmentId = EnvironmentId.make("environment-conformance");
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const parsed = JSON.parse(
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
          ) as { readonly id?: number | string; readonly method: string };
          if (parsed.method === "initialize") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: parsed.id ?? 0,
                  result: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    serverInfo: { name: "conformance-peer", version: "1" },
                  },
                }),
                {
                  status: 200,
                  headers: { "mcp-session-id": "session-conf", "content-type": "application/json" },
                },
              ),
            );
          }
          if (parsed.method === "notifications/initialized") {
            return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
          }
          const built = testCase.buildResponse(parsed.id ?? 1);
          chunksPulled = built.chunksPulled;
          totalChunks = built.totalChunks;
          return HttpClientResponse.fromWeb(request, built.response);
        }),
      );
      const context = yield* Layer.build(
        PeerMcpClient.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.mock(PeerLinks.PeerLinks)({
                resolve: () =>
                  Effect.succeed({
                    link: {
                      environmentId,
                      label: "ConformancePeer",
                      urls: ["https://peer.example"],
                      access: "auto",
                      linkedAt: DateTime.makeUnsafe(0),
                      expiresAt: DateTime.makeUnsafe(1),
                      lastReachedAt: null,
                      lastError: null,
                    },
                    url: "https://peer.example",
                    token: "fixture",
                    serverVersion: "0.0.0-test",
                    capabilities: { repositoryIdentity: false },
                  }),
                recordOutcome: () => Effect.void,
                recordUnreadable: () => Effect.void,
              }),
            ),
          ),
        ),
      );
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const maxTotalBytes = resolveConformanceMaxTotalBytes(testCase, 1);
      const maxResultBytes =
        maxTotalBytes === undefined ? undefined : Math.floor(maxTotalBytes / 4);
      const outcome: ConformanceOutcome = yield* client
        .call({
          environmentId,
          tool: "probe",
          arguments: {},
          limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
          success: ConformancePayloadSchema,
          ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
        })
        .pipe(
          Effect.match({
            onSuccess: (payload) => ({ kind: "ok" as const, payload }),
            onFailure: (failure) => {
              const policy = classifyPeerFailure(failure);
              if (failure.code === "peer_framing_error") {
                return {
                  kind: "error" as const,
                  category: "framing_error" as const,
                  retryable: policy.retryableInWorkflow,
                };
              }
              if (failure.code === "peer_envelope_error") {
                return {
                  kind: "error" as const,
                  category: "missing_response" as const,
                  retryable: policy.retryableInWorkflow,
                };
              }
              if (
                failure.code === "orchestration_error" &&
                failure.message.includes("larger than")
              ) {
                // PeerMcpClient intentionally translates oversized replies to `orchestration_error`
                // (`retryableInWorkflow: true`, `delegatedRelaunch: "never"` in PeerFailure.ts).
                expect(policy.delegatedRelaunch).toBe("never");
                return {
                  kind: "error" as const,
                  category: "too_large" as const,
                  retryable: policy.retryableInWorkflow,
                };
              }
              throw new Error(`Unexpected PeerMcpClient failure: ${JSON.stringify(failure)}`);
            },
          }),
        );
      assertConformanceOutcome(testCase, outcome, {
        allowCollapsedFramingFault: true,
        ...(testCase.expected.kind === "error" && testCase.expected.category === "too_large"
          ? { expectedRetryableOverride: true }
          : {}),
        ...(chunksPulled === undefined ? {} : { chunksPulled: chunksPulled() }),
        ...(totalChunks === undefined ? {} : { totalChunks }),
      });
    }),
  );
}

function runAcpToolSessionCase(testCase: McpSseConformanceCase) {
  return Effect.scoped(
    Effect.gen(function* () {
      let chunksPulled: (() => number) | undefined;
      let totalChunks: number | undefined;
      const session = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer conformance-test",
        clientName: "conformance-client",
        maxResponseBytes: resolveConformanceMaxTotalBytes(testCase, "t3-cli-1"),
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body ?? "{}")) as {
            readonly id?: string | number;
            readonly method?: string;
          };
          if (message.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "session-acp" } },
            );
          }
          if (message.method !== "tools/call") {
            return new Response(null, { status: 202 });
          }
          const built = testCase.buildResponse(message.id!);
          chunksPulled = built.chunksPulled;
          totalChunks = built.totalChunks;
          return built.response;
        },
      });
      const outcome: ConformanceOutcome = yield* session.call("probe", {}).pipe(
        Effect.match({
          onSuccess: (result) => ({
            kind: "ok" as const,
            payload: extractConformancePayloadFromResult(result),
          }),
          onFailure: (error) => outcomeFromThrownDecodeError(error.cause),
        }),
      );
      assertConformanceOutcome(testCase, outcome, {
        ...(chunksPulled === undefined ? {} : { chunksPulled: chunksPulled() }),
        ...(totalChunks === undefined ? {} : { totalChunks }),
      });
    }),
  );
}

function runAcpStdioBridgeCase(testCase: McpSseConformanceCase) {
  return Effect.gen(function* () {
    const requestId = 7;
    const built = testCase.buildResponse(requestId);
    const input = new NodeStream.PassThrough();
    const written: Array<string> = [];
    const fiber = yield* Effect.forkChild(
      runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer conformance-test",
        input,
        output: {
          write: (chunk) => {
            written.push(chunk);
          },
        },
        maxResponseBytes: resolveConformanceMaxTotalBytes(testCase, requestId),
        fetchImplementation: async () => built.response,
      }),
    );
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "tools/call" })}\n`);
    yield* Fiber.join(fiber);

    const messages = written.map(
      (line) =>
        JSON.parse(line) as {
          readonly id?: string | number;
          readonly method?: string;
          readonly result?: unknown;
          readonly error?: { readonly code: number; readonly message: string };
        },
    );
    // Verify the complete stdout sequence: every non-terminal message must be a server-initiated
    // request or notification (no foreign JSON-RPC response envelopes), and there must be exactly
    // one terminal JSON-RPC reply for `requestId` as the final message.
    const terminalReplies = messages.filter(
      (msg) => msg.method === undefined && ("result" in msg || "error" in msg),
    );
    expect(terminalReplies).toHaveLength(1);
    const answer = terminalReplies[0]!;
    expect(answer.id).toBe(requestId);
    expect(messages.at(-1)).toEqual(answer);
    for (const prefixMessage of messages.slice(0, -1)) {
      expect(typeof prefixMessage.method).toBe("string");
    }
    let outcome: ConformanceOutcome;
    if (answer.result !== undefined) {
      outcome = { kind: "ok", payload: extractConformancePayloadFromResult(answer.result) };
    } else {
      const text = answer.error?.message ?? "";
      if (text.includes("uncommitted event")) {
        outcome = { kind: "error", category: "truncated_sse_event", retryable: true };
      } else if (text.includes("malformed JSON")) {
        outcome = { kind: "error", category: "malformed_json", retryable: true };
      } else if (text.includes("maximum allowed")) {
        outcome = { kind: "error", category: "too_large", retryable: false };
      } else if (text.includes("did not contain a matching JSON-RPC response")) {
        outcome = { kind: "error", category: "missing_response", retryable: true };
      } else {
        throw new Error(`Unexpected AcpMcpStdioBridge error message: ${text}`);
      }
    }
    assertConformanceOutcome(testCase, outcome, {
      chunksPulled: built.chunksPulled(),
      totalChunks: built.totalChunks,
    });
  });
}

function runMcpOverAcpBridgeCase(testCase: McpSseConformanceCase) {
  return Effect.gen(function* () {
    let chunksPulled: (() => number) | undefined;
    let totalChunks: number | undefined;
    const bridge = yield* makeAcpMcpOverAcpBridge({
      endpoint: "http://127.0.0.1:1/mcp",
      authorization: "Bearer conformance-test",
      allocateConnectionId: Effect.succeed("conn-1"),
      maxResponseBytes: resolveConformanceMaxTotalBytes(testCase, 2),
      fetchImplementation: async (_url, init) => {
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        const message = JSON.parse(String(init?.body ?? "{}")) as {
          readonly id?: number;
          readonly method?: string;
        };
        if (message.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
            { headers: { "mcp-session-id": "session-over-acp" } },
          );
        }
        const built = testCase.buildResponse(message.id!);
        chunksPulled = built.chunksPulled;
        totalChunks = built.totalChunks;
        return built.response;
      },
    });
    const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
    yield* bridge.message({ connectionId, method: "initialize" });

    const outcome: ConformanceOutcome = yield* bridge
      .message({ connectionId, method: "tools/call", params: { name: "probe", arguments: {} } })
      .pipe(
        Effect.match({
          onSuccess: (result) => ({
            kind: "ok" as const,
            payload: extractConformancePayloadFromResult(result),
          }),
          onFailure: (error) => outcomeFromThrownDecodeError(error.cause),
        }),
      );
    assertConformanceOutcome(testCase, outcome, {
      ...(chunksPulled === undefined ? {} : { chunksPulled: chunksPulled() }),
      ...(totalChunks === undefined ? {} : { totalChunks }),
    });
  });
}

async function runPiParseSseOrJsonCase(testCase: McpSseConformanceCase) {
  const requestId = 1;
  const maxTotalBytes = resolveConformanceMaxTotalBytes(testCase, requestId);
  let outcome: ConformanceOutcome;
  try {
    const parsed = piExtension.parseSseOrJson(
      testCase.buildBodyString(requestId),
      testCase.contentType,
      requestId,
      {
        ...(maxTotalBytes === undefined ? {} : { maxTotalBytes }),
        ...(testCase.maxEventSize === undefined ? {} : { maxEventSize: testCase.maxEventSize }),
      },
    );
    outcome = { kind: "ok", payload: extractConformancePayloadFromResult(parsed.result) };
  } catch (error) {
    outcome = outcomeFromThrownDecodeError(error);
  }
  assertConformanceOutcome(testCase, outcome);
}

async function runPiStreamingReadCase(testCase: McpSseConformanceCase) {
  const requestId = 1;
  const maxTotalBytes = resolveConformanceMaxTotalBytes(testCase, requestId);
  const built = testCase.buildResponse(requestId);
  let outcome: ConformanceOutcome;
  try {
    const parsed = await piExtension.readMcpResponse(built.response, requestId, {
      ...(maxTotalBytes === undefined ? {} : { maxTotalBytes }),
      ...(testCase.maxEventSize === undefined ? {} : { maxEventSize: testCase.maxEventSize }),
    });
    outcome = { kind: "ok", payload: extractConformancePayloadFromResult(parsed.result) };
  } catch (error) {
    outcome = outcomeFromThrownDecodeError(error);
  }
  assertConformanceOutcome(testCase, outcome, {
    chunksPulled: built.chunksPulled(),
    totalChunks: built.totalChunks,
  });
}

async function runFakeProviderAgentCase(testCase: McpSseConformanceCase) {
  const requestId = 3;
  const maxTotalBytes = resolveConformanceMaxTotalBytes(testCase, requestId);
  const built = testCase.buildResponse(requestId);
  let outcome: ConformanceOutcome;
  try {
    const parsed = await readFakeProviderMcpResponse(built.response, requestId, {
      maxTotalBytes,
      maxEventSize: testCase.maxEventSize,
    });
    outcome = { kind: "ok", payload: extractConformancePayloadFromResult(parsed?.result) };
  } catch (error) {
    outcome = outcomeFromThrownDecodeError(error);
  }
  assertConformanceOutcome(testCase, outcome, {
    chunksPulled: built.chunksPulled(),
    totalChunks: built.totalChunks,
  });
}

async function runPiParseSseOrJsonBoundaryCase(testCase: McpSseEventSizeBoundaryCase) {
  const requestId = 1;
  const built = testCase.build(requestId);
  let outcome: ConformanceOutcome;
  try {
    const parsed = piExtension.parseSseOrJson(built.bodyString, built.contentType, requestId, {
      maxEventSize: built.maxEventSize,
      maxTotalBytes: built.maxTotalBytes,
    });
    outcome = { kind: "ok", payload: extractConformancePayloadFromResult(parsed.result) };
  } catch (error) {
    outcome = outcomeFromThrownDecodeError(error);
  }
  assertConformanceOutcome(testCase, outcome);
}

async function runPiStreamingBoundaryCase(testCase: McpSseEventSizeBoundaryCase) {
  const requestId = 1;
  const built = testCase.build(requestId);
  let outcome: ConformanceOutcome;
  try {
    const parsed = await piExtension.readMcpResponse(built.response, requestId, {
      maxEventSize: built.maxEventSize,
      maxTotalBytes: built.maxTotalBytes,
    });
    outcome = { kind: "ok", payload: extractConformancePayloadFromResult(parsed.result) };
  } catch (error) {
    outcome = outcomeFromThrownDecodeError(error);
  }
  assertConformanceOutcome(testCase, outcome);
}

async function runFakeProviderBoundaryCase(testCase: McpSseEventSizeBoundaryCase) {
  const requestId = 3;
  const built = testCase.build(requestId);
  let outcome: ConformanceOutcome;
  try {
    const parsed = await readFakeProviderMcpResponse(built.response, requestId, {
      maxEventSize: built.maxEventSize,
      maxTotalBytes: built.maxTotalBytes,
    });
    outcome = { kind: "ok", payload: extractConformancePayloadFromResult(parsed?.result) };
  } catch (error) {
    outcome = outcomeFromThrownDecodeError(error);
  }
  assertConformanceOutcome(testCase, outcome);
}

describe("WHATWG/MCP SSE differential conformance across all consumers", () => {
  it.effect.each(MCP_SSE_CONFORMANCE_CASES)("PeerMcpClient: $name", (testCase) =>
    runPeerMcpClientCase(testCase),
  );

  it.effect.each(MCP_SSE_CONFORMANCE_CASES)("AcpMcpStdioBridge.mcpToolSession: $name", (testCase) =>
    runAcpToolSessionCase(testCase),
  );

  it.effect.each(MCP_SSE_CONFORMANCE_CASES)(
    "AcpMcpStdioBridge.runAcpMcpStdioBridge: $name",
    (testCase) => runAcpStdioBridgeCase(testCase),
  );

  it.effect.each(MCP_SSE_CONFORMANCE_CASES)("mcpOverAcpBridge: $name", (testCase) =>
    runMcpOverAcpBridgeCase(testCase),
  );

  it.each(MCP_SSE_CONFORMANCE_CASES)("provider-pi parseSseOrJson: $name", (testCase) =>
    runPiParseSseOrJsonCase(testCase),
  );

  it.each(MCP_SSE_CONFORMANCE_CASES)("provider-pi readMcpResponse (streaming): $name", (testCase) =>
    runPiStreamingReadCase(testCase),
  );

  it.each(MCP_SSE_CONFORMANCE_CASES)("fakeProviderAgent: $name", (testCase) =>
    runFakeProviderAgentCase(testCase),
  );

  it.each(MCP_SSE_EVENT_SIZE_BOUNDARY_CASES)(
    "provider-pi parseSseOrJson boundary: $name",
    (testCase) => runPiParseSseOrJsonBoundaryCase(testCase),
  );

  it.each(MCP_SSE_EVENT_SIZE_BOUNDARY_CASES)(
    "provider-pi readMcpResponse boundary: $name",
    (testCase) => runPiStreamingBoundaryCase(testCase),
  );

  it.each(MCP_SSE_EVENT_SIZE_BOUNDARY_CASES)("fakeProviderAgent boundary: $name", (testCase) =>
    runFakeProviderBoundaryCase(testCase),
  );

  it.effect.each(["application/json", "text/event-stream"])(
    "matches null HTTP 200 %s body classification across PeerMcpClient, AcpMcpStdioBridge, mcpOverAcpBridge, provider-pi, and fakeProviderAgent",
    (contentType) =>
      Effect.gen(function* () {
        const nullCase: McpSseConformanceCase = {
          name: `null HTTP 200 ${contentType} body`,
          contentType,
          buildBodyString: () => "",
          buildResponse: () => ({
            response: new Response(null, { status: 200, headers: { "content-type": contentType } }),
            chunksPulled: () => 0,
            totalChunks: 0,
          }),
          expected: { kind: "error", category: "missing_response", retryable: true },
        };

        yield* runPeerMcpClientCase(nullCase);
        yield* runAcpToolSessionCase(nullCase);
        yield* runAcpStdioBridgeCase(nullCase);
        yield* runMcpOverAcpBridgeCase(nullCase);
        yield* Effect.promise(() => runPiStreamingReadCase(nullCase));
        yield* Effect.promise(() => runFakeProviderAgentCase(nullCase));
      }),
  );

  it.each(["application/json", "text/event-stream"])(
    "matches typed retryable stream_error on socket reset (%s) across provider-pi and fakeProviderAgent",
    async (contentType) => {
      const makeResetResponse = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new Error("socket reset"));
            },
          }),
          { status: 200, headers: { "content-type": contentType } },
        );

      let piOutcome: ConformanceOutcome;
      try {
        await piExtension.readMcpResponse(makeResetResponse(), 1);
        throw new Error("Expected provider-pi readMcpResponse to reject on socket reset");
      } catch (error) {
        piOutcome = outcomeFromThrownDecodeError(error);
      }
      expect(piOutcome).toEqual({ kind: "error", category: "stream_error", retryable: true });

      let fakeOutcome: ConformanceOutcome;
      try {
        await readFakeProviderMcpResponse(makeResetResponse(), 1);
        throw new Error("Expected fakeProviderAgent to reject on socket reset");
      } catch (error) {
        fakeOutcome = outcomeFromThrownDecodeError(error);
      }
      expect(fakeOutcome).toEqual({ kind: "error", category: "stream_error", retryable: true });
    },
  );

  it("matches effect/encoding/Sse single leading U+0020 space stripping byte-for-byte in provider-pi", () => {
    const rawStream =
      "data:  two-leading-spaces\n\n" +
      "data:\tleading-tab\n\n" +
      "data:no-space\n\n" +
      "data:   line-1\r\ndata:  line-2\r\n\r\n" +
      "data: uncommitted-eof";

    const effectEvents: Array<string> = [];
    const effectParser = Sse.makeParser((event) => {
      if (event._tag === "Event" && event.data.length > 0) effectEvents.push(event.data);
    });
    const piParser = piExtension.createInlineSseParser(10 * 1024 * 1024);
    const piEvents: Array<string> = [];

    for (let index = 0; index < rawStream.length; index += 1) {
      const ch = rawStream.slice(index, index + 1);
      effectParser.feed(ch);
      piEvents.push(...piParser.feed(ch));
    }

    const expected = [" two-leading-spaces", "\tleading-tab", "no-space", "  line-1\n line-2"];
    expect(effectEvents).toEqual(expected);
    expect(piEvents).toEqual(expected);
    expect(piParser.hasUncommittedBytes()).toBe(true);
  });
});
