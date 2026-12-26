// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

import { mcpToolSession, runAcpMcpCliFastPath, runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";

function makeHarness(
  responder: (request: Request) => Promise<Response> | Response,
  input = new NodeStream.PassThrough(),
) {
  const written: Array<string> = [];
  const requests: Array<{ readonly headers: Headers; readonly body: string }> = [];
  const bridge = runAcpMcpStdioBridge({
    endpoint: "http://127.0.0.1:1/mcp",
    authorization: "Bearer bridge-test",
    input,
    output: {
      write: (chunk: string) => {
        written.push(chunk);
      },
    },
    fetchImplementation: async (_url, init) => {
      const request = new Request("http://127.0.0.1:1/mcp", init);
      requests.push({ headers: request.headers, body: String(init?.body ?? "") });
      return responder(request);
    },
  });
  return { input, written, requests, bridge };
}

function pendingFetch(started: Deferred.Deferred<AbortSignal | undefined>) {
  return (_url: string, init?: RequestInit): Promise<Response> => {
    Deferred.doneUnsafe(started, Effect.succeed(init?.signal ?? undefined));
    return new Promise(() => {});
  };
}

describe("AcpMcpStdioBridge", () => {
  it("prints structured results once in the terminal while retaining other content and errors", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const structuredContent = { taskId: "task-1", status: "failed" };
    const explanation = { type: "text", text: "The command failed." };
    const image = { type: "image", data: "image-data", mimeType: "image/png" };
    const result = {
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }, explanation, image],
      isError: true,
    };
    using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : result,
        },
        { headers: { "mcp-session-id": "session-42" } },
      );
    });
    using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(NodeStream.Readable.from(['{"taskId":"task-1"}']) as never);

    await runAcpMcpCliFastPath("acp-mcp-call", ["task_status", "-"]);

    expect(output).toHaveBeenCalledExactlyOnceWith(
      `${JSON.stringify({ ...result, content: [explanation, image] })}\n`,
    );
    expect(fetch).toHaveBeenLastCalledWith(
      "http://127.0.0.1:1/mcp",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it.effect("forwards SSE responses with a mixed-case media type", () =>
    Effect.gen(function* () {
      const { input, written, bridge } = makeHarness(
        () =>
          new Response('data: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n', {
            headers: { "content-type": "Text/Event-Stream; charset=UTF-8" },
          }),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end('{"jsonrpc":"2.0","id":7,"method":"tools/list"}\n');
      yield* Fiber.join(fiber);

      expect(written.map((line) => JSON.parse(line))).toEqual([
        { jsonrpc: "2.0", id: 7, result: { ok: true } },
      ]);
    }),
  );

  it("reads the arguments from stdin when given -", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const calls: Array<unknown> = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as {
        id?: string;
        method: string;
        params?: unknown;
      };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (message.method === "tools/call") calls.push(message.params);
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result:
          message.method === "initialize" ? { protocolVersion: "2025-06-18" } : { content: [] },
      });
    });
    using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(
        NodeStream.Readable.from(['{"task":"say \\"hi\\"",', '"mode":"async"}\r\n']) as never,
      );

    await runAcpMcpCliFastPath("acp-mcp-call", ["delegate_task", "-"]);

    expect(calls).toEqual([
      { name: "delegate_task", arguments: { task: 'say "hi"', mode: "async" } },
    ]);
  });

  it.each([
    ["inline JSON", ["delegate_task", '{"task":"x"}'], false],
    ["no stdin marker", ["delegate_task"], false],
    ["no tool", [], false],
    ["an empty tool", ["", "-"], false],
    ["a tool that starts with -", ["-x", "-"], false],
    ["an argument after -", ["delegate_task", "-", '{"task":"x"}'], false],
    ["a terminal on stdin", ["delegate_task", "-"], true],
  ])("refuses %s before calling any tool", async (_, args, isTTY) => {
    const originalEnvironment = process.env;
    const originalExitCode = process.exitCode;
    using _restore = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
        process.exitCode = originalExitCode;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    using fetch = vi.spyOn(globalThis, "fetch");
    using stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(
        Object.assign(NodeStream.Readable.from(['{"task":"x"}']), { isTTY }) as never,
      );

    await runAcpMcpCliFastPath("acp-mcp-call", args);

    expect(process.exitCode).toBe(2);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      "Usage: acp-mcp-call <tool> - with the tool's JSON arguments on stdin, as in: printf '%s' '{}' | acp-mcp-call orchestrator_capabilities -\n",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.effect("forwards requests and replays the session id and protocol version", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness((request) => {
        const body = JSON.parse(String(requests.at(-1)?.body ?? "{}")) as { id?: number };
        void request;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? null,
            result: body.id === 1 ? { protocolVersion: "2025-06-18" } : { ok: true },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
          },
        );
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(2);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 1 });
      expect(JSON.parse(written[1]!)).toMatchObject({ id: 2, result: { ok: true } });
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
    }),
  );

  it.effect("acknowledges notifications silently and synthesizes errors for failed requests", () =>
    Effect.gen(function* () {
      let call = 0;
      const { input, written, bridge } = makeHarness(() => {
        call += 1;
        return call === 1
          ? new Response(null, { status: 202 })
          : new Response("upstream broke", { status: 500 });
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)).toMatchObject({
        id: 3,
        error: { code: -32603 },
      });
    }),
  );

  it.effect("emits parse errors for malformed JSON-RPC input", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => new Response(null, { status: 202 }),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end("{not-json}\n");
      yield* Fiber.join(fiber);

      expect(requests).toHaveLength(0);
      expect(JSON.parse(written[0]!)).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }),
  );

  it.effect("keeps U+2028 and U+2029 inside a message instead of splitting it", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => Response.json({ jsonrpc: "2.0", id: 4, result: { ok: true } }),
        // Object mode keeps the two writes as separate chunks instead of one buffered read.
        new NodeStream.PassThrough({ objectMode: true }),
      );
      const fiber = yield* Effect.forkChild(bridge);
      // JSON.stringify leaves both separators unescaped, as MCP stdio clients send them.
      const message = JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "a\u2028b\u2029c\u{1f30d}" } },
      });

      // Split inside the emoji's UTF-8 bytes and leave the last line unterminated, as stdin may.
      const bytes = Buffer.from(message);
      const split = bytes.indexOf(Buffer.from("\u{1f30d}")) + 2;
      input.write(bytes.subarray(0, split));
      input.end(bytes.subarray(split));
      yield* Fiber.join(fiber);

      expect(requests.map((request) => request.body)).toEqual([message]);
      expect(written.map((chunk) => JSON.parse(chunk))).toEqual([
        { jsonrpc: "2.0", id: 4, result: { ok: true } },
      ]);
    }),
  );

  it.effect("forwards SSE messages before the HTTP response closes", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      let firstWrite: (() => void) | undefined;
      const firstWritten = new Promise<void>((resolve) => {
        firstWrite = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              firstWrite?.();
            },
          },
          fetchImplementation: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start: (controller) => {
                  resolveResponseController(controller);
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      const responseController = yield* Effect.promise(() => responseControllerReady);
      responseController.enqueue(
        new TextEncoder().encode(
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
        ),
      );
      yield* Effect.promise(() => firstWritten);
      expect(JSON.parse(written[0]!)).toMatchObject({ method: "notifications/progress" });

      responseController.enqueue(
        new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
      );
      responseController.close();
      input.end();
      yield* Fiber.join(fiber);
      expect(written).toHaveLength(2);
    }),
  );

  it.effect("forwards client responses while an SSE request is still open", () =>
    Effect.gen(function* () {
      let responseController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let serverRequestWritten: (() => void) | undefined;
      const serverRequestReachedClient = new Promise<void>((resolve) => {
        serverRequestWritten = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              if (JSON.parse(chunk).id === "server-request-1") serverRequestWritten?.();
            },
          },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly id?: unknown;
              readonly method?: unknown;
              readonly result?: unknown;
            };
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    responseController = controller;
                    controller.enqueue(
                      new TextEncoder().encode(
                        'data: {"jsonrpc":"2.0","id":"server-request-1","method":"elicitation/create","params":{}}\n\n',
                      ),
                    );
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            expect(body).toMatchObject({ id: "server-request-1", result: { action: "accept" } });
            responseController?.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            responseController?.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => serverRequestReachedClient);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "server-request-1", result: { action: "accept" } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(written.map((line) => JSON.parse(line).id)).toEqual(["server-request-1", 7]);
    }),
  );

  it.effect("forwards cancellation while a tool SSE response is still open", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      const methods: Array<string> = [];
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: { write: (chunk) => written.push(chunk) },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly method?: string;
            };
            methods.push(body.method ?? "");
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: resolveResponseController,
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            const controller = await responseControllerReady;
            controller.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            controller.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => responseControllerReady);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(methods).toEqual(["tools/call", "notifications/cancelled"]);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 7, result: {} });
    }),
  );

  it.effect("aborts the pending fetch when a tool call is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const fiber = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-code-acp-cli",
        fetchImplementation: pendingFetch(started),
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
        Effect.forkChild,
      );

      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("answers a server ping that arrives before the tool result on its SSE stream", () =>
    Effect.gen(function* () {
      const sent: Array<{ id?: unknown; method?: string; result?: unknown }> = [];
      const result = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-code-acp-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as (typeof sent)[number];
          sent.push(message);
          if (message.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "session-42" } },
            );
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          const ping = { jsonrpc: "2.0", id: "server-ping", method: "ping" };
          const reply = { jsonrpc: "2.0", id: message.id, result: { content: [] } };
          return new Response(
            `data: ${JSON.stringify(ping)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
      );

      expect(result).toEqual({ content: [] });
      expect(sent).toContainEqual({ jsonrpc: "2.0", id: "server-ping", result: {} });
    }),
  );

  it.effect("keeps the server's JSON-RPC error on a failed tool call", () =>
    Effect.gen(function* () {
      const rpcError = { code: -32602, message: "Tool 't3_feedback' not found" };
      const error = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-thread-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as { id?: unknown; method?: string };
          if (message.method === "initialize") {
            return Response.json({ jsonrpc: "2.0", id: message.id, result: {} });
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          return Response.json({ jsonrpc: "2.0", id: message.id, error: rpcError });
        },
      }).pipe(
        Effect.flatMap((session) => session.call("t3_feedback", {})),
        Effect.scoped,
        Effect.asVoid,
        Effect.flip,
      );

      expect(error.rpcError).toEqual(rpcError);
    }),
  );

  it.effect(
    "drops foreign and duplicate JSON-RPC responses and emits exactly one terminal reply",
    () =>
      Effect.gen(function* () {
        const sseBody =
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"step":1}}\n\n' +
          'data: {"jsonrpc":"2.0","id":999,"result":{"foreign":true}}\n\n' +
          'data: {"jsonrpc":"2.0","id":7,"result":{"answer":"first"}}\n\n' +
          'data: {"jsonrpc":"2.0","id":7,"result":{"answer":"duplicate"}}\n\n';
        const { input, written, bridge } = makeHarness(
          () => new Response(sseBody, { headers: { "content-type": "text/event-stream" } }),
        );
        const fiber = yield* Effect.forkChild(bridge);
        input.end('{"jsonrpc":"2.0","id":7,"method":"tools/call"}\n');
        yield* Fiber.join(fiber);

        expect(written.map((line) => JSON.parse(line))).toEqual([
          { jsonrpc: "2.0", method: "notifications/progress", params: { step: 1 } },
          { jsonrpc: "2.0", id: 7, result: { answer: "first" } },
        ]);
      }),
  );

  it.effect.each(["single-chunk", "separate-chunks"])(
    "does not emit a second error reply when malformed JSON trails a committed answer (%s)",
    (delivery) =>
      Effect.gen(function* () {
        const firstChunk = new TextEncoder().encode(
          'data: {"jsonrpc":"2.0","id":7,"result":{"answer":"ok"}}\n\n',
        );
        const brokenTail = new TextEncoder().encode("data: {broken-json\n\n");
        let cancelled = 0;
        const body =
          delivery === "single-chunk"
            ? new Uint8Array([...firstChunk, ...brokenTail])
            : new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(firstChunk);
                  controller.enqueue(brokenTail);
                  controller.close();
                },
                cancel() {
                  cancelled += 1;
                },
              });
        const { input, written, bridge } = makeHarness(
          () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
        );
        const fiber = yield* Effect.forkChild(bridge);
        input.end('{"jsonrpc":"2.0","id":7,"method":"tools/call"}\n');
        yield* Fiber.join(fiber);

        expect(written.map((line) => JSON.parse(line))).toEqual([
          { jsonrpc: "2.0", id: 7, result: { answer: "ok" } },
        ]);
        if (delivery === "separate-chunks") {
          expect(cancelled).toBe(1);
        }
      }),
  );

  it.effect(
    "drops foreign and duplicate JSON-RPC responses on notification and client-response exchanges",
    () =>
      Effect.gen(function* () {
        const { input, written, bridge } = makeHarness((request) =>
          request.json().then((body) => {
            const msg = body as { readonly id?: unknown; readonly method?: string };
            if (msg.method === "notifications/initialized") {
              return new Response(
                'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n' +
                  'data: {"jsonrpc":"2.0","id":7,"result":{"duplicate":true}}\n\n' +
                  'data: [{"jsonrpc":"2.0","id":999,"result":{"foreign":true}},{"jsonrpc":"2.0","method":"notifications/progress","params":{"step":2}}]\n\n',
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            if (msg.id === "server-req-1") {
              return new Response(
                'data: {"jsonrpc":"2.0","id":7,"result":{"duplicate":true}}\n\n' +
                  'data: {"jsonrpc":"2.0","id":999,"result":{"foreign":true}}\n\n',
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            return Response.json({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
          }),
        );
        const fiber = yield* Effect.forkChild(bridge);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: "server-req-1", result: { accepted: true } })}\n`,
        );
        input.end();
        yield* Fiber.join(fiber);

        const parsed = written.map((line) => JSON.parse(line) as { id?: unknown; method?: string });
        const responses = parsed.filter((entry) => entry.method === undefined);
        expect(responses).toEqual([{ jsonrpc: "2.0", id: 7, result: { ok: true } }]);
        expect(parsed).toContainEqual({
          jsonrpc: "2.0",
          method: "notifications/tools/list_changed",
        });
        expect(parsed).toContainEqual({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { step: 2 },
        });
      }),
  );

  it.effect(
    "updates mcp-protocol-version only from the matching initialize response, ignoring foreign responses",
    () =>
      Effect.gen(function* () {
        const scopedHeaders: Array<string | null> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const active = yield* mcpToolSession({
              endpoint: "http://127.0.0.1:1/mcp",
              authorization: "Bearer bridge-test",
              clientName: "t3-code-acp-cli",
              fetchImplementation: async (_url, init) => {
                if (init?.method === "DELETE") return new Response(null, { status: 204 });
                const headers = new Headers(init?.headers);
                const message = JSON.parse(String(init?.body)) as {
                  readonly id?: string | number;
                  readonly method?: string;
                };
                if (message.method === "tools/call") {
                  scopedHeaders.push(headers.get("mcp-protocol-version"));
                }
                if (message.method === "initialize") {
                  return new Response(
                    'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-version"}}\n\n' +
                      `data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } })}\n\n`,
                    {
                      headers: {
                        "content-type": "text/event-stream",
                        "mcp-session-id": "session-42",
                      },
                    },
                  );
                }
                if (message.method === "notifications/initialized") {
                  return new Response(
                    'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-from-notify"}}\n\n',
                    { headers: { "content-type": "text/event-stream" } },
                  );
                }
                return new Response(
                  'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-from-call"}}\n\n' +
                    `data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "tool-result-version" } })}\n\n`,
                  { headers: { "content-type": "text/event-stream" } },
                );
              },
            });
            yield* active.call("probe", {});
            yield* active.call("probe", {});
          }),
        );
        expect(scopedHeaders).toEqual(["2025-06-18", "2025-06-18"]);

        const { input, requests, bridge } = makeHarness((request) =>
          request.json().then((body) => {
            const msg = body as { readonly id?: unknown; readonly method?: string };
            if (msg.method === "initialize") {
              return new Response(
                'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-init"}}\n\n' +
                  `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n\n`,
                { headers: { "content-type": "text/event-stream", "mcp-session-id": "s-1" } },
              );
            }
            if (msg.method === "notifications/initialized") {
              return new Response(
                'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-notify"}}\n\n',
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(
              'data: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong-tool"}}\n\n' +
                `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "tool-payload" } })}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            );
          }),
        );
        const fiber = yield* Effect.forkChild(bridge);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call" })}\n`);
        input.end();
        yield* Fiber.join(fiber);

        expect(requests.slice(1).map((req) => req.headers.get("mcp-protocol-version"))).toEqual([
          "2025-06-18",
          "2025-06-18",
          "2025-06-18",
        ]);
      }),
  );

  it.effect("aborts the pending fetch when the stdio bridge is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const input = new NodeStream.PassThrough();
      const fiber = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        input,
        output: { write: () => undefined },
        fetchImplementation: pendingFetch(started),
      }).pipe(Effect.forkChild);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("forwards t3-tool-exposure when toolExposure is configured on the stdio bridge", () =>
    Effect.gen(function* () {
      const seenHeaders: Array<string | null> = [];
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const bridge = runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        toolExposure: "deferred-proxy",
        input,
        output: {
          write: (chunk: string) => {
            written.push(chunk);
          },
        },
        fetchImplementation: async (_url, init) => {
          seenHeaders.push(
            new Request("http://127.0.0.1:1/mcp", init).headers.get("t3-tool-exposure"),
          );
          return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
        },
      });
      input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      yield* bridge;
      expect(seenHeaders).toEqual(["deferred-proxy"]);
      expect(written).toHaveLength(1);
    }),
  );

  it.effect(
    "emits a -32603 fallback reply when the first stdout write throws on a decoded response",
    () =>
      Effect.gen(function* () {
        const input = new NodeStream.PassThrough();
        const written: Array<string> = [];
        let attempts = 0;
        const bridge = runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write(chunk) {
              attempts += 1;
              if (attempts === 1) throw new Error("transient stdout write failure");
              written.push(chunk);
            },
          },
          fetchImplementation: async () =>
            new Response(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools: [] } }), {
              headers: { "content-type": "application/json" },
            }),
        });
        const fiber = yield* Effect.forkChild(bridge);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`);
        input.end();
        yield* Fiber.join(fiber);

        expect(written).toHaveLength(1);
        expect(JSON.parse(written[0]!)).toMatchObject({
          jsonrpc: "2.0",
          id: 7,
          error: {
            code: -32603,
            message: expect.stringContaining("transient stdout write failure"),
          },
        });
      }),
  );

  it.effect(
    "cancels HTTP error response bodies even when stdout throws while delivering the error reply",
    () =>
      Effect.gen(function* () {
        const input = new NodeStream.PassThrough();
        const written: Array<string> = [];
        let attempts = 0;
        let cancelCount = 0;
        const bridge = runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write(chunk) {
              attempts += 1;
              if (attempts === 1) throw new Error("stdout failed on 503 reply");
              written.push(chunk);
            },
          },
          fetchImplementation: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(new TextEncoder().encode("service unavailable"));
                },
                cancel() {
                  cancelCount += 1;
                },
              }),
              { status: 503, headers: { "content-type": "text/plain" } },
            ),
        });
        const fiber = yield* Effect.forkChild(bridge);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" })}\n`);
        input.end();
        yield* Fiber.join(fiber);

        expect(cancelCount).toBe(1);
        expect(written).toHaveLength(1);
        expect(JSON.parse(written[0]!)).toMatchObject({
          jsonrpc: "2.0",
          id: 9,
          error: { code: -32603, message: expect.stringContaining("stdout failed on 503 reply") },
        });
      }),
  );
});
