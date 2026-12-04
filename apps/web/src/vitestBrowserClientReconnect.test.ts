// @effect-diagnostics nodeBuiltinImport:off -- Runs Vitest's shipped browser client in an isolated realm.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { expect, it, vi } from "vite-plus/test";

it("releases a tester waiting for its first WebSocket when a reconnect succeeds", async () => {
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
  class TestSocket extends EventTarget {
    readonly OPEN = 1;
    readyState = 0;

    constructor() {
      super();
      sockets.push(this);
    }
  }

  vi.useFakeTimers();
  try {
    const connection = NodeVM.runInNewContext(
      source.replace(/^export \{.*\};$/m, "client.waitForConnection();"),
      {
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
        WebSocket: TestSocket,
        BroadcastChannel: EventTarget,
        setTimeout,
        clearTimeout,
      },
    ) as Promise<void>;
    const acknowledgement = connection.then(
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
