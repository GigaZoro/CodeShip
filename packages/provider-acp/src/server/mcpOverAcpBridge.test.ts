import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeAcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";

describe("AcpMcpOverAcpBridge", () => {
  it.effect("forwards authenticated MCP requests and closes the negotiated session", () =>
    Effect.gen(function* () {
      const initializeStarted = Promise.withResolvers<void>();
      const initializeResponse = Promise.withResolvers<void>();
      const listQueued = Promise.withResolvers<void>();
      const deleteStarted = Promise.withResolvers<void>();
      const deleteResponse = Promise.withResolvers<void>();
      const requests: Array<{
        readonly method: string;
        readonly headers: Headers;
        readonly body: unknown;
      }> = [];
      let deletes = 0;
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        toolExposure: "deferred-proxy",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: async (_url, init) => {
          const method = init?.method ?? "GET";
          const headers = new Headers(init?.headers);
          const body = init?.body === undefined ? null : JSON.parse(String(init.body));
          requests.push({ method, headers, body });
          if (method === "DELETE") {
            if (++deletes > 1) return new Response(null, { status: 204 });
            deleteStarted.resolve();
            await deleteResponse.promise;
            return new Response(null, { status: 503 });
          }
          if (body === null || typeof body !== "object") return new Response(null, { status: 202 });
          const request = body as { readonly id?: unknown; readonly method?: unknown };
          if (request.method === "initialize") {
            initializeStarted.resolve();
            await initializeResponse.promise;
          }
          if (request.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result:
                request.method === "initialize"
                  ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: {} }
                  : { tools: [] },
            }),
            {
              headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
            },
          );
        },
      });

      const connected = yield* bridge.connect({ serverId: "t3-code" });
      expect(connected).toEqual({ connectionId: "connection-1" });
      const initialize = yield* bridge
        .message({ connectionId: connected.connectionId, method: "initialize" })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => initializeStarted.promise);
      const list = yield* Effect.gen(function* () {
        listQueued.resolve();
        return yield* bridge.message({
          connectionId: connected.connectionId,
          method: "tools/list",
        });
      }).pipe(Effect.forkChild);
      yield* Effect.promise(() => listQueued.promise);
      initializeResponse.resolve();
      expect(yield* Fiber.join(initialize)).toMatchObject({ protocolVersion: "2025-06-18" });
      expect(yield* Fiber.join(list)).toEqual({ tools: [] });
      yield* bridge.notification({
        connectionId: connected.connectionId,
        method: "notifications/initialized",
      });
      // Calls during a close are refused; a rejected close restores the connection for a retry.
      const rejected = yield* bridge
        .disconnect({ connectionId: connected.connectionId })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => deleteStarted.promise);
      const closing = yield* bridge
        .message({ connectionId: connected.connectionId, method: "tools/list" })
        .pipe(Effect.flip);
      expect(closing.message).toContain("Unknown MCP-over-ACP connection");
      deleteResponse.resolve();
      expect((yield* Fiber.join(rejected)).message).toContain("HTTP 503");
      yield* bridge.disconnect({ connectionId: connected.connectionId });
      expect(deletes).toBe(2);

      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
      expect(requests[1]?.headers.get("t3-tool-exposure")).toBe("deferred-proxy");
      expect(requests.at(-1)?.method).toBe("DELETE");
      expect(requests.at(-1)?.headers.get("mcp-session-id")).toBe("session-42");
    }),
  );

  it.effect("aborts an in-flight HTTP request when the ACP call is interrupted", () =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<AbortSignal>();
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: (_url, init) => {
          if (!init?.signal) throw new Error("Missing cancellation signal");
          started.resolve(init.signal);
          return new Promise<Response>(() => {});
        },
      });
      const connected = yield* bridge.connect({ serverId: "t3-code" });
      const request = yield* bridge
        .message({ connectionId: connected.connectionId, method: "tools/list" })
        .pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(request);
      expect(signal.aborted).toBe(true);
    }),
  );

  it.effect("answers a call while a long call on the same connection is pending", () =>
    Effect.gen(function* () {
      const waitStarted = Promise.withResolvers<void>();
      const waitResponse = Promise.withResolvers<Response>();
      const reply = (id: unknown, result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
          headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
        });
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: (_url, init) => {
          const request = JSON.parse(String(init?.body)) as {
            readonly id?: unknown;
            readonly method?: unknown;
          };
          if (request.method === "initialize") {
            return Promise.resolve(reply(request.id, { protocolVersion: "2025-06-18" }));
          }
          if (request.method === "tools/call") {
            waitStarted.resolve();
            return waitResponse.promise;
          }
          return Promise.resolve(reply(request.id, { tools: [] }));
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
      yield* bridge.message({ connectionId, method: "initialize" });

      const wait = yield* bridge
        .message({ connectionId, method: "tools/call", params: { name: "t3_thread_wait" } })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => waitStarted.promise);
      expect(yield* bridge.message({ connectionId, method: "tools/list" })).toEqual({ tools: [] });

      waitResponse.resolve(reply(2, { content: [] }));
      expect(yield* Fiber.join(wait)).toEqual({ content: [] });
    }),
  );

  it.effect("closes all MCP sessions within one disconnect timeout during runtime cleanup", () =>
    Effect.gen(function* () {
      const deleteStarted = Promise.withResolvers<void>();
      const deleteResponse = Promise.withResolvers<Response>();
      const deleteSignals: AbortSignal[] = [];
      let nextConnectionId = 0;
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.sync(() => `connection-${++nextConnectionId}`),
        fetchImplementation: (_url, init) => {
          if (init?.method === "DELETE") {
            if (!init.signal) throw new Error("Missing cancellation signal");
            deleteSignals.push(init.signal);
            deleteStarted.resolve();
            return deleteResponse.promise;
          }
          const request = JSON.parse(String(init?.body)) as { readonly id: number };
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                result: { protocolVersion: "2025-06-18" },
              }),
              {
                headers: {
                  "content-type": "application/json",
                  "mcp-session-id": `session-${nextConnectionId}`,
                },
              },
            ),
          );
        },
      });
      for (let index = 0; index < 16; index++) {
        const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
        yield* bridge.message({ connectionId, method: "initialize" });
      }
      const scope = yield* Scope.make();
      yield* Scope.addFinalizer(scope, bridge.dispose);
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* Effect.promise(() => deleteStarted.promise);
        yield* TestClock.adjust("5 seconds");
        expect(closing.pollUnsafe(), "All sessions must close within one timeout").toBeDefined();
        expect(deleteSignals).toHaveLength(16);
        expect(deleteSignals.every((signal) => signal.aborted)).toBe(true);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            deleteResponse.resolve(new Response(null, { status: 204 }));
            yield* Fiber.join(closing);
          }),
        ),
      );
    }),
  );

  it.effect(
    "preserves negotiated mcp-protocol-version despite foreign responses and tool results",
    () =>
      Effect.gen(function* () {
        const seenVersions: Array<string | null> = [];
        const bridge = yield* makeAcpMcpOverAcpBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          allocateConnectionId: Effect.succeed("connection-1"),
          fetchImplementation: async (_url, init) => {
            if (init?.method === "DELETE") return new Response(null, { status: 204 });
            const headers = new Headers(init?.headers);
            const request = JSON.parse(String(init?.body)) as {
              readonly id?: number;
              readonly method?: string;
            };
            if (request.method !== "initialize") {
              seenVersions.push(headers.get("mcp-protocol-version"));
            }
            if (request.method === "initialize") {
              return new Response(
                'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-init"}}\n\n' +
                  `data: ${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-06-18" } })}\n\n`,
                {
                  headers: {
                    "content-type": "text/event-stream",
                    "mcp-session-id": "session-proto",
                  },
                },
              );
            }
            if (request.method === "notifications/initialized") {
              return new Response(
                'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-notify"}}\n\n',
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(
              'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-tool"}}\n\n' +
                `data: ${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "tool-result-version" } })}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            );
          },
        });
        const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
        yield* bridge.message({ connectionId, method: "initialize" });
        yield* bridge.notification({ connectionId, method: "notifications/initialized" });
        yield* bridge.message({ connectionId, method: "tools/call", params: { name: "probe" } });
        yield* bridge.message({ connectionId, method: "tools/call", params: { name: "probe" } });

        expect(seenVersions).toEqual(["2025-06-18", "2025-06-18", "2025-06-18"]);
      }),
  );

  it.effect.each([1, 4, 6, 10])(
    "propagates negotiated mcp-protocol-version to concurrent calls under forced scheduler yields (maxOps=%s)",
    (maxOps) =>
      Effect.gen(function* () {
        const initializeStarted = Promise.withResolvers<void>();
        const initializeResponse = Promise.withResolvers<void>();
        const seenListVersions: Array<string | null> = [];
        const bridge = yield* makeAcpMcpOverAcpBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          allocateConnectionId: Effect.succeed("connection-1"),
          fetchImplementation: async (_url, init) => {
            if (init?.method === "DELETE") return new Response(null, { status: 204 });
            const headers = new Headers(init?.headers);
            const request = JSON.parse(String(init?.body)) as {
              readonly id?: number;
              readonly method?: string;
            };
            if (request.method === "initialize") {
              initializeStarted.resolve();
              await initializeResponse.promise;
              return new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: request.id,
                  result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: {} },
                }),
                {
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": "session-race",
                  },
                },
              );
            }
            seenListVersions.push(headers.get("mcp-protocol-version"));
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                result: { tools: [] },
              }),
              {
                headers: {
                  "content-type": "application/json",
                  "mcp-session-id": "session-race",
                },
              },
            );
          },
        });

        const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
        const initFiber = yield* bridge
          .message({ connectionId, method: "initialize" })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => initializeStarted.promise);
        const listFiber = yield* bridge
          .message({ connectionId, method: "tools/list" })
          .pipe(Effect.forkChild);
        // Yield so tools/list queues on the initialization mutex before initialize completes.
        yield* Effect.yieldNow;
        initializeResponse.resolve();

        expect(yield* Fiber.join(initFiber)).toMatchObject({ protocolVersion: "2025-06-18" });
        expect(yield* Fiber.join(listFiber)).toEqual({ tools: [] });
        expect(seenListVersions).toEqual(["2025-06-18"]);
      }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, maxOps)),
  );

  it.effect("rejects unknown servers, connections, and oversized messages", () =>
    Effect.gen(function* () {
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: () => Promise.resolve(new Response(null, { status: 202 })),
      });

      expect(yield* bridge.connect({ serverId: "other" }).pipe(Effect.flip)).toMatchObject({
        _tag: "AcpMcpOverAcpError",
      });
      expect(
        yield* bridge.message({ connectionId: "missing", method: "tools/list" }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "AcpMcpOverAcpError" });

      const connected = yield* bridge.connect({ serverId: "t3-code" });
      const failure = yield* bridge
        .message({
          connectionId: connected.connectionId,
          method: "tools/call",
          params: { payload: "x".repeat(8 * 1024 * 1024) },
        })
        .pipe(Effect.flip);
      expect(failure.message).toContain("exceeds 8 MiB");
    }),
  );

  it.effect("cancels the HTTP error response body when disconnect is rejected with HTTP 503", () =>
    Effect.gen(function* () {
      let cancelCount = 0;
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") {
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(new TextEncoder().encode("unavailable"));
                },
                cancel() {
                  cancelCount += 1;
                },
              }),
              { status: 503 },
            );
          }
          const request = JSON.parse(String(init?.body)) as { readonly id: number };
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result: { protocolVersion: "2025-06-18" },
            }),
            {
              headers: { "content-type": "application/json", "mcp-session-id": "session-close" },
            },
          );
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
      yield* bridge.message({ connectionId, method: "initialize" });
      const failure = yield* bridge.disconnect({ connectionId }).pipe(Effect.flip);
      expect(failure.message).toContain("HTTP 503");
      expect(cancelCount).toBe(1);
    }),
  );
});
