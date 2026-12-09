import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";

import { makeTailscaleServeLayer, TAILSCALE_SERVE_REPAIR_INTERVAL } from "./tailscaleServe.ts";

const encoder = new TextEncoder();

interface MockCliResult {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
}

const mockHandle = (result: MockCliResult) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const statusJson = (running: boolean, magicDnsName = "epuavinw04c6.tailc07552.ts.net.") =>
  JSON.stringify({
    BackendState: running ? "Running" : "Stopped",
    Self: {
      DNSName: magicDnsName,
      TailscaleIPs: ["100.115.103.75"],
      CapMap: { https: null },
    },
  });

const serveStatusJson = (
  routes: Readonly<Record<number, string>>,
  host = "epuavinw04c6.tailc07552.ts.net",
) => {
  const entries = Object.entries(routes);
  if (entries.length === 0) return "null";
  return JSON.stringify({
    TCP: Object.fromEntries(entries.map(([port]) => [port, { HTTPS: true }])),
    Web: Object.fromEntries(
      entries.map(([port, proxy]) => [`${host}:${port}`, { Handlers: { "/": { Proxy: proxy } } }]),
    ),
  });
};

interface HarnessOptions {
  readonly enabled?: boolean;
  readonly listenHost?: string;
  readonly listenPort?: number;
  readonly servePort?: number;
  readonly initialRoutes?: Record<number, string>;
  readonly initialTailscaleRunning?: boolean;
  readonly initialServeStatusUnreadable?: boolean;
  readonly unsupportedTarget?: boolean;
  readonly livePorts?: ReadonlySet<number>;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const servePort = options.servePort ?? 3773;
  const listenHost = options.listenHost ?? "0.0.0.0";
  const listenPort = options.listenPort ?? 3773;
  const routes: Record<number, string> = { ...options.initialRoutes };
  let tailscaleRunning = options.initialTailscaleRunning ?? true;
  let serveStatusUnreadable = options.initialServeStatusUnreadable ?? false;
  let unsupportedTarget = options.unsupportedTarget ?? false;
  const livePorts = new Set<number>(options.livePorts ?? []);
  const calls: Array<ReadonlyArray<string>> = [];

  const spawner = ChildProcessSpawner.make((command) => {
    const args =
      command._tag === "StandardCommand"
        ? command.args.map((arg) => (typeof arg === "string" ? arg : String(arg)))
        : [];
    calls.push(args);

    if (args[0] === "status") {
      return Effect.succeed(mockHandle({ stdout: statusJson(tailscaleRunning) }));
    }

    if (args[0] === "serve" && args[1] === "status") {
      if (serveStatusUnreadable) {
        return Effect.succeed(
          mockHandle({ code: 1, stderr: "failed to connect to local tailscale" }),
        );
      }
      return Effect.succeed(mockHandle({ stdout: serveStatusJson(routes) }));
    }

    if (args[0] === "serve" && args[1] === "--bg") {
      if (unsupportedTarget) {
        return Effect.succeed(
          mockHandle({
            code: 1,
            stderr: "tailscale serve doesn't support connecting to remote destinations",
          }),
        );
      }
      if (!tailscaleRunning) {
        return Effect.succeed(mockHandle({ code: 1, stderr: "Tailscale is stopped." }));
      }
      const portArg = args.find((arg) => arg.startsWith("--https="));
      const port = Number(portArg?.slice("--https=".length));
      const proxy = args.at(-1) ?? "";
      routes[port] = proxy;
      return Effect.succeed(mockHandle({ stdout: "Serve started\n" }));
    }

    if (args[0] === "serve" && args.at(-1) === "off") {
      const portArg = args.find((arg) => arg.startsWith("--https="));
      const port = Number(portArg?.slice("--https=".length));
      delete routes[port];
      return Effect.succeed(mockHandle({ stdout: "" }));
    }

    return Effect.succeed(mockHandle({ code: 1, stderr: `unexpected args: ${args.join(" ")}` }));
  });

  const envLayer = Layer.mergeAll(
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HostProcess.Platform, "darwin"),
    Layer.mock(HttpServer.HttpServer)({
      address: NetAddress.inetAddressFromIpStringUnsafe(listenHost, listenPort),
    }),
    Layer.mock(NetService.NetService)({
      hasListenerOnHost: (port) => Effect.succeed(livePorts.has(port)),
    }),
  );

  const build = Effect.gen(function* () {
    const tailscaleParked = yield* Deferred.make<void>();
    const layer = makeTailscaleServeLayer({
      tailscaleServeEnabled: options.enabled ?? true,
      tailscaleServePort: servePort,
      tailscaleParked,
      awaitActivation: Effect.void,
    });
    const scope = yield* Scope.make();
    yield* Layer.buildWithScope(layer, scope).pipe(Effect.provide(envLayer));
    return {
      scope,
      close: () => Scope.close(scope, Exit.void),
    };
  });

  return {
    build,
    calls,
    routes,
    setTailscaleRunning: (running: boolean) => {
      tailscaleRunning = running;
    },
    setServeStatusUnreadable: (unreadable: boolean) => {
      serveStatusUnreadable = unreadable;
    },
    setUnsupportedTarget: (unsupported: boolean) => {
      unsupportedTarget = unsupported;
    },
    setLivePort: (port: number, live: boolean) => {
      if (live) livePorts.add(port);
      else livePorts.delete(port);
    },
    serveAddCalls: () => calls.filter((args) => args[0] === "serve" && args[1] === "--bg"),
    serveOffCalls: () => calls.filter((args) => args[0] === "serve" && args.at(-1) === "off"),
  };
};

describe("makeTailscaleServeLayer", () => {
  it.effect(
    "recovers and registers Serve once Tailscale starts after a startup failure, then cleans up on shutdown",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          initialTailscaleRunning: false,
          initialRoutes: { 443: "http://127.0.0.1:3773" },
        });
        const handle = yield* harness.build;

        assert.equal(harness.serveAddCalls().length, 1);
        assert.isUndefined(harness.routes[3773]);
        assert.equal(harness.routes[443], "http://127.0.0.1:3773");

        // Still stopped after 30s: repair attempt fails cleanly and keeps the loop alive.
        yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
        assert.equal(harness.serveAddCalls().length, 2);
        assert.isUndefined(harness.routes[3773]);

        // Tailscale comes back online: the next 30s tick registers :3773 without touching :443.
        harness.setTailscaleRunning(true);
        yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
        assert.equal(harness.serveAddCalls().length, 3);
        assert.equal(harness.routes[3773], "http://127.0.0.1:3773");
        assert.equal(harness.routes[443], "http://127.0.0.1:3773");

        // Once registered (`holder === "ours"`), later ticks do not re-run `tailscale serve --bg`.
        yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
        assert.equal(harness.serveAddCalls().length, 3);

        // Shutdown removes only our :3773 route and stops the repair fiber before finalization.
        yield* handle.close();
        assert.equal(harness.serveOffCalls().length, 1);
        assert.isUndefined(harness.routes[3773]);
        assert.equal(harness.routes[443], "http://127.0.0.1:3773");

        // Advancing time after close never invokes `tailscale` again.
        const callsAtClose = harness.calls.length;
        yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
        assert.equal(harness.calls.length, callsAtClose);
      }),
  );

  it.effect("repairs a missing root route (holder === none) removed after healthy startup", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const handle = yield* harness.build;

      assert.equal(harness.serveAddCalls().length, 1);
      assert.equal(harness.routes[3773], "http://127.0.0.1:3773");

      // Simulate clean disable / serve reset / delayed old-server shutdown wiping :3773.
      delete harness.routes[3773];

      yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
      assert.equal(harness.serveAddCalls().length, 2);
      assert.equal(harness.routes[3773], "http://127.0.0.1:3773");

      yield* handle.close();
    }),
  );

  it.effect(
    "registers Serve once routes become readable after unreadable startup with no existing route",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({ initialServeStatusUnreadable: true });
        const handle = yield* harness.build;

        assert.equal(harness.serveAddCalls().length, 0);
        assert.isUndefined(harness.routes[3773]);

        harness.setServeStatusUnreadable(false);
        yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
        assert.equal(harness.serveAddCalls().length, 1);
        assert.equal(harness.routes[3773], "http://127.0.0.1:3773");

        yield* handle.close();
      }),
  );

  it.effect(
    "leaves a live other server's route alone and takes over after it exits cleanly or crashes",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          initialRoutes: { 3773: "http://127.0.0.1:49999" },
          livePorts: new Set([49999]),
        });
        const handle = yield* harness.build;

        assert.equal(harness.serveAddCalls().length, 0);
        assert.equal(harness.routes[3773], "http://127.0.0.1:49999");

        // Still live after 30s: untouched.
        yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
        assert.equal(harness.serveAddCalls().length, 0);
        assert.equal(harness.routes[3773], "http://127.0.0.1:49999");

        // Other server exits cleanly and disables :3773 (`holder === "none"`): our server takes over.
        harness.setLivePort(49999, false);
        delete harness.routes[3773];
        yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
        assert.equal(harness.serveAddCalls().length, 1);
        assert.equal(harness.routes[3773], "http://127.0.0.1:3773");

        // Simulate another process crashing and leaving a dead port (`holder === "dead"`).
        harness.routes[3773] = "http://127.0.0.1:48888";
        yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
        assert.equal(harness.serveAddCalls().length, 2);
        assert.equal(harness.routes[3773], "http://127.0.0.1:3773");

        yield* handle.close();
      }),
  );

  it.effect("does not disable Serve on shutdown when startup failed and repair never ran", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ initialTailscaleRunning: false });
      const handle = yield* harness.build;

      assert.isUndefined(harness.routes[3773]);
      yield* handle.close();
      assert.equal(harness.serveOffCalls().length, 0);
    }),
  );

  it.effect("does not disable Serve on shutdown while another live server holds the port", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        initialRoutes: { 3773: "http://127.0.0.1:49999" },
        livePorts: new Set([49999]),
      });
      const handle = yield* harness.build;

      yield* handle.close();
      assert.equal(harness.serveOffCalls().length, 0);
      assert.equal(harness.routes[3773], "http://127.0.0.1:49999");
    }),
  );

  it.effect("stops retrying on permanent unsupported-target bind errors at startup or repair", () =>
    Effect.gen(function* () {
      const startupHarness = makeHarness({
        listenHost: "192.168.1.50",
        unsupportedTarget: true,
      });
      const startupHandle = yield* startupHarness.build;
      assert.equal(startupHarness.serveAddCalls().length, 1);

      yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
      yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
      assert.equal(startupHarness.serveAddCalls().length, 1);
      yield* startupHandle.close();

      // Also stop the loop if unsupported-target first appears during repair after unreadable startup.
      const repairHarness = makeHarness({
        listenHost: "192.168.1.50",
        initialServeStatusUnreadable: true,
        unsupportedTarget: true,
      });
      const repairHandle = yield* repairHarness.build;
      assert.equal(repairHarness.serveAddCalls().length, 0);

      repairHarness.setServeStatusUnreadable(false);
      yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
      assert.equal(repairHarness.serveAddCalls().length, 1);

      yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
      assert.equal(repairHarness.serveAddCalls().length, 1);
      yield* repairHandle.close();
    }),
  );

  it.effect("does nothing when Tailscale Serve is disabled", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ enabled: false });
      const handle = yield* harness.build;

      yield* TestClock.adjust(TAILSCALE_SERVE_REPAIR_INTERVAL);
      assert.equal(harness.calls.length, 0);

      yield* handle.close();
      assert.equal(harness.calls.length, 0);
    }),
  );
});
