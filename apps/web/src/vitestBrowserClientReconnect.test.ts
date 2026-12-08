// @effect-diagnostics nodeBuiltinImport:off -- Runs Vitest's shipped browser client in an isolated realm.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { expect, it, vi } from "vite-plus/test";

class TestSocket extends EventTarget {
  readonly OPEN = 1;
  readyState = 0;

  constructor(sockets: TestSocket[]) {
    super();
    sockets.push(this);
  }
}

function loadVitestBrowserClient() {
  const browserProvider = NodeModule.createRequire(import.meta.url).resolve(
    "@vitest/browser-playwright",
  );
  const browserManifest = NodeModule.createRequire(browserProvider).resolve(
    "@vitest/browser/package.json",
  );
  const source = NodeFS.readFileSync(
    NodePath.join(NodePath.dirname(browserManifest), "dist", "client.js"),
    "utf8",
  );
  const sockets: TestSocket[] = [];
  class BoundTestSocket extends TestSocket {
    constructor() {
      super(sockets);
    }
  }
  const client = NodeVM.runInNewContext(source.replace(/^export \{.*\};$/m, "client;"), {
    window: {
      __vitest_browser_runner__: {
        type: "tester",
        testerId: "test",
        sessionId: "session",
        method: "run",
        config: { name: "browser" },
      },
    },
    location: { protocol: "http:", hostname: "localhost", port: "63315" },
    WebSocket: BoundTestSocket,
    BroadcastChannel: EventTarget,
    setTimeout,
    clearTimeout,
  }) as { waitForConnection: () => Promise<void> };
  return { client, sockets };
}

it("releases a tester waiting for its first WebSocket when a reconnect succeeds", async () => {
  vi.useFakeTimers();
  try {
    const { client, sockets } = loadVitestBrowserClient();
    const acknowledgement = client.waitForConnection().then(
      () => "connected",
      (error: Error) => error.message,
    );
    expect(sockets).toHaveLength(1);
    sockets[0]!.dispatchEvent(new Event("close"));
    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.dispatchEvent(new Event("open"));
    vi.advanceTimersByTime(60_000);
    expect(await acknowledgement).toBe("connected");
  } finally {
    vi.useRealTimers();
  }
});

it("starts a fresh connection waiter when reconnecting after an open socket closes", async () => {
  vi.useFakeTimers();
  try {
    const { client, sockets } = loadVitestBrowserClient();
    const first = client.waitForConnection();
    expect(sockets).toHaveLength(1);
    sockets[0]!.dispatchEvent(new Event("open"));
    await expect(first).resolves.toBeUndefined();

    sockets[0]!.dispatchEvent(new Event("close"));
    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(2);

    let secondState = "pending";
    const second = client.waitForConnection().then(() => {
      secondState = "connected";
    });
    await Promise.resolve();
    expect(secondState).toBe("pending");

    sockets[1]!.dispatchEvent(new Event("open"));
    await second;
    expect(secondState).toBe("connected");
  } finally {
    vi.useRealTimers();
  }
});

it("starts a fresh connection waiter when reconnecting after a connection timeout", async () => {
  vi.useFakeTimers();
  try {
    const { client, sockets } = loadVitestBrowserClient();
    const first = client.waitForConnection().then(
      () => "connected",
      (error: Error) => error.message,
    );
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    expect(await first).toBe("Cannot connect to the server in 60 seconds");

    sockets[0]!.dispatchEvent(new Event("close"));
    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(2);

    const second = client.waitForConnection().then(
      () => "connected",
      (error: Error) => error.message,
    );
    sockets[1]!.dispatchEvent(new Event("open"));
    expect(await second).toBe("connected");
  } finally {
    vi.useRealTimers();
  }
});
