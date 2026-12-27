// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- opens the raw connections the guard sorts.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import { expect, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { nestedVitest } from "@t3tools/shared/testing/nestedVitest";
import * as Effect from "effect/Effect";
import { afterAll } from "vite-plus/test";

import { DriverNetworkProbe, NetworkProbe } from "../orchestration-v2/NetworkProbe.ts";
import { takeRefusedConnections } from "./localNetworkOnly.ts";

// Reserved for documentation (RFC 5737), so nothing answers there even without the guard.
const OUTSIDE = "192.0.2.1";

const opened = (emitter: NodeJS.EventEmitter, event: "listening" | "connect") =>
  new Promise<void>((resolve, reject) => {
    emitter.once(event, resolve);
    emitter.once("error", reject);
  });
const failure = (socket: NodeNet.Socket) =>
  new Promise<string>((resolve) => socket.once("error", (error) => resolve(error.message)));

it.effect("the default network probes are refused at once, online or not", () =>
  Effect.gen(function* () {
    expect(yield* yield* NetworkProbe).toBe(false);
    expect(takeRefusedConnections()).toEqual(["api.anthropic.com:443", "chatgpt.com:443"]);

    const reach = yield* DriverNetworkProbe;
    expect(yield* reach(["example.com"], {})).toBe(false);
    expect(takeRefusedConnections()).toEqual(["example.com:443"]);

    // A provider instance can have a proxy that this server does not use.
    const environment = { HTTPS_PROXY: "http://proxy.example.com:3128" };
    expect(yield* reach(["example.com"], environment)).toBe(false);
    expect(takeRefusedConnections()).toEqual(["proxy.example.com:3128"]);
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

it("connections on this machine still open", async ({ onTestFinished }) => {
  const server = NodeHttp.createServer((_request, response) => response.end("ok"));
  onTestFinished(() => void server.close());
  await opened(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
  for (const url of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
    expect(await (await fetch(url)).text()).toBe("ok");
  }
  // Not every system resolves the name with its closing dot.
  const lookup: NodeNet.LookupFunction = (_host, _options, done) =>
    done(null, [{ address: "127.0.0.1", family: 4 }]);
  for (const connect of [
    () => NodeNet.connect(port),
    () => new NodeNet.Socket().connect(port, ""),
    () => NodeNet.connect({ host: "localhost.", port, lookup }),
  ]) {
    const socket = connect();
    await opened(socket, "connect");
    socket.destroy();
  }
});

it("a socket file and a Windows pipe are not taken for an outside address", async () => {
  const path = isWindowsHost ? String.raw`\\.\pipe\t3-no-such-pipe` : "/t3-no-such.sock";
  expect(await failure(NodeNet.connect(path))).toContain("ENOENT");
});

const nested = nestedVitest({
  packageDir: NodePath.join(import.meta.dirname, "../.."),
  files: {
    "package.json": '{"name":"outside","type":"module"}',
    // The run's workers start with a proxy on this machine, which Node reads before any setup file.
    "vite.config.mjs": `
const proxy = "http://127.0.0.1:9";
Object.assign(process.env, { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, HTTPS_PROXY: proxy });
export default { test: ${JSON.stringify({
      setupFiles: [NodePath.join(import.meta.dirname, "serverTestEnv.setup.ts")],
    })} };`,
    "swallow.mjs": `
import * as NodeNet from "node:net";

export const swallow = (port) =>
  new Promise((resolve) => NodeNet.connect(port, "${OUTSIDE}").once("error", () => resolve()));
`,
    "outside.test.mjs": `
import * as NodeHttp from "node:http";
import { afterAll, afterEach, describe, it } from "vite-plus/test";
import { swallow } from "./swallow.mjs";

it("swallows its refused connection", () => swallow(1001));
it("fetches through the proxy", () => fetch("https://${OUTSIDE}:1002/").catch(() => {}));
it("asks through the proxy", () =>
  new Promise((resolve) => NodeHttp.get("http://${OUTSIDE}:1003/").once("error", () => resolve())));
it("connects while it cleans up", ({ onTestFinished }) => onTestFinished(() => swallow(1004)));
describe("a suite", () => {
  afterAll(() => swallow(1005));
  it("stays on this machine", () => {});
});
describe("the next suite", () => {
  afterEach(({ task }) => task.name === "comes after that suite" && swallow(1006));
  it("comes after that suite", () => {});
  it("stays on this machine too", () => {});
});
`,
    "before.test.mjs": `
import { beforeAll, it } from "vite-plus/test";
import { swallow } from "./swallow.mjs";

beforeAll(async () => {
  await swallow(1007);
  throw new Error("the setup of this file failed");
});
it("never runs", () => {});
`,
  },
});
afterAll(nested.end);

it("a refusal that the code swallows fails the test that caused it", async ({ signal }) => {
  const { status, terminal } = await nested.run(signal);
  for (const [test, port] of [
    ["swallows its refused connection", 1001],
    ["fetches through the proxy", 1002],
    ["asks through the proxy", 1003],
    ["connects while it cleans up", 1004],
  ]) {
    expect(terminal).toContain(
      `> ${test}\nError: A server test tried to reach ${OUTSIDE}:${port}.`,
    );
  }
  for (const [opener, port] of [
    ["Something before this server test", 1005],
    ["A server test", 1006],
  ]) {
    expect(terminal).toContain(
      `> comes after that suite\nError: ${opener} tried to reach ${OUTSIDE}:${port}.`,
    );
  }
  expect(terminal).toContain(
    `Error: Something outside a server test tried to reach ${OUTSIDE}:1007.`,
  );
  expect(terminal).toMatch(/Tests\s+5 failed \| 2 passed \| 1 skipped \(8\)/);
  expect(status).toBe(1);
});
