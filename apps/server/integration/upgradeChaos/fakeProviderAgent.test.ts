// @effect-diagnostics nodeBuiltinImport:off - Runs the agent's script as the harness does.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStreamConsumers from "node:stream/consumers";
import * as NodeURL from "node:url";

import { readFinishedLines } from "@t3tools/shared/testing/finishedLines";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import type { AgentEvent, WireCapture } from "./harness.ts";

const AGENT_SCRIPT = NodeURL.fileURLToPath(new URL("./fakeProviderAgent.ts", import.meta.url));
const SESSION = "resumed";
const REFUSAL = "the server is still starting";
const TOOLS = { tools: [{ name: "t3_thread_read" }] };

/** Starts an MCP server that lists one tool, or refuses `refused` with a JSON-RPC error. */
const startMcpServer = async (refused?: string) => {
  const server = NodeHttp.createServer(async (request, response) => {
    const { id, method } = (await NodeStreamConsumers.json(request)) as {
      readonly id?: number;
      readonly method: string;
    };
    const answer =
      method === refused ? { error: { code: -32000, message: REFUSAL } } : { result: TOOLS };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as NodeNet.AddressInfo;
  return [{ type: "http", name: "t3-code", url: `http://127.0.0.1:${port}`, headers: [] }];
};

/** Resumes a session, prompts it once and answers with what the agent recorded about its tools. */
const promptResumedAgent = async (mcpServers: ReadonlyArray<object>) => {
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "chaos-agent-"));
  const agent = NodeChildProcess.spawn(process.execPath, [AGENT_SCRIPT, "--state-dir", stateDir], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = NodeEvents.EventEmitter.once(agent, "exit");
  onTestFinished(async () => {
    agent.kill("SIGKILL");
    await exited;
    NodeFS.rmSync(stateDir, { recursive: true, force: true });
  });
  const prompt = [{ type: "text", text: "list your tools" }];
  for (const [id, method, params] of [
    [1, "session/load", { cwd: stateDir, mcpServers }],
    [2, "session/prompt", { prompt }],
  ] as const) {
    const request = { jsonrpc: "2.0", id, method, params: { sessionId: SESSION, ...params } };
    agent.stdin.write(`${JSON.stringify(request)}\n`);
  }
  for await (const line of NodeReadline.createInterface({ input: agent.stdout })) {
    if ((JSON.parse(line) as { readonly id?: number }).id === 2) break;
  }
  const read = <A>(file: string) =>
    readFinishedLines(NodePath.join(stateDir, file)).map((line) => JSON.parse(line) as A);
  return {
    failures: read<AgentEvent>("events.ndjson")
      .filter(({ event }) => event === "mcp-failed")
      .map(({ message }) => message),
    lists: read<WireCapture>("wire.ndjson")
      .filter(({ kind }) => kind === "tools/list")
      .map(({ bytes }) => bytes),
  };
};

describe("the fake agent's tool list", () => {
  it("is recorded as the server sent it", async () => {
    expect(await promptResumedAgent(await startMcpServer())).toEqual({
      failures: [],
      lists: [JSON.stringify(TOOLS)],
    });
  });

  it("is missing with a reason when the session names no server", async () => {
    expect(await promptResumedAgent([])).toEqual({
      failures: ["Error: No app MCP server to list tools from"],
      lists: [],
    });
  });

  it.each(["initialize", "tools/list"])(
    "is missing with the server's reason when it refuses %s",
    async (method) => {
      expect(await promptResumedAgent(await startMcpServer(method))).toEqual({
        failures: [expect.stringMatching(new RegExp(`${method}.*${REFUSAL}`))],
        lists: [],
      });
    },
  );
});
