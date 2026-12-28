#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalDate:off
/**
 * A fake ACP provider CLI for ./harness.ts, steered by the directives in ./protocol.ts. It appends
 * milestones to `events.ndjson` and, as its wire-capture hook, the exact session `_meta` and
 * `tools/list` bytes (the provider's prompt-cache prefix) to `wire.ndjson` in `--state-dir`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import {
  decodeWebMcpExchangePromise,
  readBoundedResponseSnippet,
  type McpResponseDecodeOptions,
} from "@t3tools/shared/mcpResponsePayloads";

import {
  CHAOS_INSTANCE_ID,
  CHAOS_MODEL_ID,
  DELEGATE_DIRECTIVE,
  HOLD_DIRECTIVE,
  INTERRUPT_DIRECTIVE,
} from "./protocol.ts";

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface HttpMcpServer {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

interface Session {
  readonly cwd: string;
  readonly mcp: HttpMcpServer | undefined;
  mcpSessionId: string | undefined;
  cancel: (() => void) | undefined;
}

const CHUNKS = ["chaos ", "turn ", "streams ", "tokens "];
const CHUNK_DELAY_MS = 20;
const MCP_TIMEOUT_MS = 15_000;
// A waited delegation lasts as long as its child, which the harness ends by killing the server.
const TOOL_CALL_TIMEOUT_MS = 10 * 60_000;

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? undefined : process.argv[index + 1];
  if (value === undefined) throw new Error(`chaos agent needs ${name} <dir>`);
  return value;
}

/** Reads one JSON-RPC response from a streamable-HTTP MCP reply, plain JSON or SSE. */
export async function readFakeProviderMcpResponse(
  response: Response,
  requestId: number | string | undefined,
  options?: McpResponseDecodeOptions,
): Promise<JsonRpcMessage | undefined> {
  if (!response.ok) {
    const body = await readBoundedResponseSnippet(response);
    throw new Error(`MCP answered ${response.status}: ${body.slice(0, 400)}`);
  }
  if (requestId === undefined) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  return decodeWebMcpExchangePromise(response, { requestId, ...options });
}

/**
 * The app's MCP server from `session/new`. ACP agents get it as a stdio bridge whose environment
 * names the HTTP endpoint; the fake agent calls that endpoint directly, as the bridge would.
 */
function appMcpServer(servers: unknown): HttpMcpServer | undefined {
  const list = (Array.isArray(servers) ? servers : []) as ReadonlyArray<{
    readonly type?: string;
    readonly name?: string;
    readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  }>;
  const http = list.find((server) => server.type === "http");
  if (http !== undefined) return http as HttpMcpServer;
  for (const server of list) {
    const env = new Map((server.env ?? []).map((entry) => [entry.name, entry.value]));
    const url = env.get("T3_ACP_MCP_ENDPOINT");
    const authorization = env.get("T3_ACP_MCP_AUTHORIZATION");
    if (url !== undefined && authorization !== undefined) {
      return {
        type: "http",
        name: server.name ?? "t3-code",
        url,
        headers: [{ name: "Authorization", value: authorization }],
      };
    }
  }
  return undefined;
}

function runAgent(): void {
  const stateDir = argument("--state-dir");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  // Tells this process from one that gets its pid later; the pid is only for signalling it.
  const agentId = NodeCrypto.randomUUID();
  const record = (file: string, entry: Record<string, unknown>) =>
    NodeFS.appendFileSync(
      NodePath.join(stateDir, file),
      `${JSON.stringify({ agentId, pid: process.pid, at: Date.now(), ...entry })}\n`,
    );
  const event = (name: string, fields: Record<string, unknown> = {}) =>
    record("events.ndjson", { event: name, ...fields });
  const capture = (sessionId: string, kind: string, bytes: string) =>
    record("wire.ndjson", { sessionId, kind, bytes });

  const sessions = new Map<string, Session>();
  const send = (message: JsonRpcMessage) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  const mcpCall = async (
    session: Session,
    id: number | undefined,
    method: string,
    callParams: Record<string, unknown> = {},
  ) => {
    const mcp = session.mcp!;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...Object.fromEntries(mcp.headers.map((header) => [header.name, header.value])),
      ...(session.mcpSessionId === undefined ? {} : { "mcp-session-id": session.mcpSessionId }),
    };
    const params =
      method === "initialize"
        ? {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t3-chaos-agent", version: "1" },
          }
        : callParams;
    const response = await fetch(mcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params }),
      signal: AbortSignal.timeout(method === "tools/call" ? TOOL_CALL_TIMEOUT_MS : MCP_TIMEOUT_MS),
    });
    session.mcpSessionId = response.headers.get("mcp-session-id") ?? session.mcpSessionId;
    return readFakeProviderMcpResponse(response, id);
  };

  /** Records the session's tool list, or throws why there is none. */
  const listTools = async (sessionId: string, session: Session) => {
    if (session.mcp === undefined) throw new Error("No app MCP server to list tools from");
    const ask = async (id: number, method: string) => {
      const answer = await mcpCall(session, id, method);
      if (answer?.result !== undefined) return answer.result;
      throw new Error(`MCP answered ${method} without a result: ${JSON.stringify(answer)}`);
    };
    if (session.mcpSessionId === undefined) {
      await ask(1, "initialize");
      await mcpCall(session, undefined, "notifications/initialized");
    }
    // Re-serializing keeps the wire's key and array order, the bytes a provider caches.
    capture(sessionId, "tools/list", JSON.stringify(await ask(2, "tools/list")));
  };

  const callTool = async (
    sessionId: string,
    session: Session,
    tool: string,
    args: Record<string, unknown>,
  ) => {
    if (session.mcp === undefined) throw new Error(`No app MCP server to call ${tool} through`);
    // Real agents announce an MCP call before making it, so the server can tell what a crash cut.
    const toolCallId = `chaos-${NodeCrypto.randomUUID()}`;
    const update = (status: string, extra: Record<string, unknown> = {}) =>
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update",
            toolCallId,
            status,
            ...extra,
          },
        },
      });
    update("pending", { title: tool, kind: "other", rawInput: args });
    update("in_progress");
    event("tool-call", { sessionId, tool });
    const called = await mcpCall(session, 3, "tools/call", { name: tool, arguments: args });
    const failed =
      called?.error !== undefined || (called?.result as { isError?: boolean })?.isError === true;
    update(failed ? "failed" : "completed", { rawOutput: called });
    event(failed ? "tool-failed" : "tool-result", {
      sessionId,
      tool,
      message: JSON.stringify(called),
    });
  };

  const directedCall = (request: string): [string, Record<string, unknown>] | undefined => {
    if (request.includes(DELEGATE_DIRECTIVE)) {
      return [
        "delegate_task",
        {
          task: `child ${HOLD_DIRECTIVE}`,
          target: { providerInstanceId: CHAOS_INSTANCE_ID, model: CHAOS_MODEL_ID },
          mode: "wait",
          isolation: "worktree",
        },
      ];
    }
    const interrupt = new RegExp(`${INTERRUPT_DIRECTIVE} (\\S+)`).exec(request);
    return interrupt === null ? undefined : ["t3_thread_interrupt", { threadId: interrupt[1] }];
  };

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });

  const prompt = async (sessionId: string, params: Record<string, unknown>) => {
    const session = sessions.get(sessionId);
    if (session === undefined) throw new Error(`Unknown session ${sessionId}`);
    const text = (Array.isArray(params.prompt) ? params.prompt : [])
      .map((block: { type?: string; text?: string }) => (block.type === "text" ? block.text : ""))
      .join("\n");
    event("prompt", { sessionId, text });
    // A sender note can precede the request, and a restart note can quote directives later.
    const body = /<user_request>\s*([\s\S]*?)\s*<\/user_request>/.exec(text)?.[1] ?? text;
    const request = body.replace(/^\[T3 Code:[^\n]*\]\r?\n\r?\n/u, "").split(/\r?\n/, 1)[0] ?? "";
    const controller = new AbortController();
    session.cancel = () => controller.abort();
    try {
      await listTools(sessionId, session).catch((cause: unknown) =>
        event("mcp-failed", { sessionId, message: String(cause) }),
      );
      for (const chunk of CHUNKS) {
        await sleep(CHUNK_DELAY_MS, controller.signal);
        if (controller.signal.aborted) break;
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: chunk },
            },
          },
        });
      }
      const call = directedCall(request);
      if (call !== undefined && !controller.signal.aborted) {
        await callTool(sessionId, session, ...call).catch((cause: unknown) =>
          event("tool-failed", { sessionId, message: String(cause) }),
        );
      }
      if (request.includes(HOLD_DIRECTIVE) && !controller.signal.aborted) {
        event("holding", { sessionId });
        await new Promise<void>((resolve) =>
          controller.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
      const stopReason = controller.signal.aborted ? "cancelled" : "end_turn";
      event("done", { sessionId, stopReason });
      return { stopReason };
    } finally {
      session.cancel = undefined;
    }
  };

  const handleRequest = async (message: JsonRpcMessage): Promise<unknown> => {
    const params = message.params ?? {};
    switch (message.method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true },
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
          },
          authMethods: [],
          agentInfo: { name: "t3-chaos-agent", version: "1" },
        };
      case "session/new":
      case "session/load": {
        const sessionId =
          message.method === "session/load" ? String(params.sessionId) : NodeCrypto.randomUUID();
        const mcp = appMcpServer(params.mcpServers);
        sessions.set(sessionId, {
          cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
          mcp,
          mcpSessionId: undefined,
          cancel: undefined,
        });
        capture(sessionId, "session/_meta", JSON.stringify(params._meta ?? null));
        event(message.method, { sessionId, mcp: mcp?.name ?? null, cwd: params.cwd });
        return {
          ...(message.method === "session/new" ? { sessionId } : {}),
          models: {
            currentModelId: CHAOS_MODEL_ID,
            availableModels: [
              {
                modelId: CHAOS_MODEL_ID,
                name: "Chaos",
                _meta: { "t3.codes/funding": "included" },
              },
            ],
          },
        };
      }
      case "session/prompt":
        return prompt(String(params.sessionId), params);
      case "session/close":
        sessions.get(String(params.sessionId))?.cancel?.();
        sessions.delete(String(params.sessionId));
        return {};
      case "authenticate":
      case "session/set_mode":
      case "session/set_model":
        return {};
      default:
        throw Object.assign(new Error(`Method not found: ${message.method}`), { code: -32601 });
    }
  };

  event("started");
  // Lets the harness tell an ended agent from a live one that may still need killing.
  process.on("exit", () => event("exit"));
  const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  // A real CLI dies with its server's pipe; a held turn must not outlive a killed server.
  input.on("close", () => process.exit(0));
  input.on("line", (line) => {
    if (line.trim().length === 0) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      process.stderr.write("chaos agent ignored a line that is not JSON\n");
      return;
    }
    if (message.method === undefined) return;
    if (message.id === undefined || message.id === null) {
      if (message.method === "session/cancel") {
        sessions.get(String(message.params?.sessionId))?.cancel?.();
      }
      return;
    }
    const id = message.id;
    handleRequest(message).then(
      (result) => send({ id, result }),
      (error: Error & { code?: number }) =>
        send({ id, error: { code: error.code ?? -32603, message: error.message } }),
    );
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isEntrypoint) runAgent();
