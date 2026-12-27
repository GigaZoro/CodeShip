// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- opens the raw connections the guard sorts.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import { expect, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { nestedVitest } from "@t3tools/shared/testing/nestedVitest";
import * as Effect from "effect/Effect";
import { afterAll, afterEach } from "vite-plus/test";

import { DriverNetworkProbe, NetworkProbe } from "../orchestration-v2/NetworkProbe.ts";
import { takeRefusedConnections } from "./localNetworkOnly.ts";

// Reserved for documentation (RFC 5737), so nothing answers there even without the guard.
const OUTSIDE = "192.0.2.1";

const servers: Array<NodeNet.Server> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const listen = async (options: NodeNet.ListenOptions) => {
  const server = NodeHttp.createServer((_request, response) => response.end("ok"));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(options, resolve));
  return server.address();
};

const failure = (socket: NodeNet.Socket) =>
  new Promise<string>((resolve) => socket.once("error", (error) => resolve(error.message)));

it.effect("the default network probes are refused at once, online or not", () =>
  Effect.gen(function* () {
    expect(yield* yield* NetworkProbe).toBe(false);
    expect(takeRefusedConnections()).toEqual(["api.anthropic.com:443", "chatgpt.com:443"]);

    const reach = yield* DriverNetworkProbe;
    expect(yield* reach(["example.com"])).toBe(false);
    expect(takeRefusedConnections()).toEqual(["example.com:443"]);
  }),
);

it("every way out of the machine is refused with its address", async () => {
  const refusal = `Server tests cannot reach ${OUTSIDE}:443.`;
  expect(await failure(NodeNet.connect(443, OUTSIDE))).toBe(refusal);
  expect(await failure(NodeNet.connect({ host: OUTSIDE, port: 443 }))).toBe(refusal);
  expect(await failure(new NodeNet.Socket().connect(443, OUTSIDE))).toBe(refusal);
  expect(await failure(NodeTls.connect({ host: OUTSIDE, port: 443 }))).toBe(refusal);
  await expect(fetch(`https://${OUTSIDE}/`)).rejects.toMatchObject({ cause: { message: refusal } });
  const request = NodeHttp.get(`http://${OUTSIDE}:443/`);
  expect(await new Promise((resolve) => request.once("error", resolve))).toMatchObject({
    message: refusal,
  });
  expect(takeRefusedConnections()).toEqual(Array(6).fill(`${OUTSIDE}:443`));
});

it("connections on this machine still open", async () => {
  const { port } = (await listen({ host: "127.0.0.1", port: 0 })) as NodeNet.AddressInfo;
  for (const url of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
    expect(await (await fetch(url)).text()).toBe("ok");
  }
  const socket = NodeNet.connect(port);
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  socket.destroy();
});

it.skipIf(isWindowsHost)("a socket file still opens", async () => {
  const path = NodePath.join(NodeOS.tmpdir(), `t3-local-only-${process.pid}.sock`);
  await listen({ path });
  const socket = NodeNet.connect(path);
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  socket.destroy();
});

const nested = nestedVitest({
  packageDir: NodePath.join(import.meta.dirname, "../.."),
  files: {
    "package.json": '{"name":"outside","type":"module"}',
    "vite.config.mjs": `export default { test: ${JSON.stringify({
      setupFiles: [NodePath.join(import.meta.dirname, "serverTestEnv.setup.ts")],
    })} };`,
    "outside.test.mjs": `
import * as NodeNet from "node:net";
import { it } from "vite-plus/test";

it("swallows its refused connection", () =>
  new Promise((resolve) => NodeNet.connect(443, "${OUTSIDE}").once("error", () => resolve())));
it("stays on this machine", () => {});
`,
  },
});
afterAll(nested.end);

it("a test that swallows the refusal fails and names the address", async ({ signal }) => {
  const { status, terminal } = await nested.run(signal);
  expect(terminal).toContain(`A server test tried to reach ${OUTSIDE}:443.`);
  expect(terminal).toMatch(/Tests\s+1 failed \| 1 passed \(2\)/);
  expect(status).toBe(1);
});
