// @effect-diagnostics nodeBuiltinImport:off - A test watches the processes this thread starts through Node itself.
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpServer, HttpServerError } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import {
  hostHoldsProcessGroups,
  watchFreedGroupSignals,
} from "@t3tools/shared/testing/freedProcessGroups";
import { withoutWindowsTreeEnding } from "@t3tools/shared/windowsProcessTree";

import { layerCliRuntime } from "./binCli.ts";
import * as ServerConfig from "./config.ts";
import * as MigrationProgress from "./persistence/MigrationProgress.ts";
import * as ProviderProcesses from "./process/providerProcesses.ts";
import { layerHttpServer, layerPlatformServices } from "./server.ts";
import { layerLiftedProcessDeadlines } from "./testUtils/liftedProcessDeadlines.ts";

// Holds a port on a second loopback address, which Linux routes to loopback like all of
// 127.0.0.0/8, so a wildcard bind on that port fails with EADDRINUSE while 127.0.0.1 is free.
const listenOn = (host: string, port: number) =>
  Effect.callback<NodeNet.Server | null>((resume) => {
    const server = NodeNet.createServer();
    server.once("error", () => resume(Effect.succeed(null)));
    server.listen(port, host, () => resume(Effect.succeed(server)));
  });
const closeServer = (server: NodeNet.Server) =>
  Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)));

// The port the kernel picks on 127.0.0.2 can already be in use on 127.0.0.1 on a busy machine,
// which would fail the server's own bind for a reason the test is not about.
const occupyOtherLoopbackPort = Effect.acquireRelease(
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 20; attempt++) {
      const blocker = yield* listenOn("127.0.0.2", 0);
      if (blocker === null) continue;
      const port = (blocker.address() as NodeNet.AddressInfo).port;
      const probe = yield* listenOn("127.0.0.1", port);
      if (probe !== null) {
        yield* closeServer(probe);
        return Object.assign(blocker, { port });
      }
      yield* closeServer(blocker);
    }
    return yield* Effect.die(new Error("No port was free on both 127.0.0.1 and 127.0.0.2."));
  }),
  closeServer,
);

// macOS SO_REUSEADDR lets a wildcard bind share a port held on one address; Linux refuses it.
const wildcardBindConflicts = HostProcess.Platform.defaultValue() === "linux";

const httpServerWithConfig = (
  overrides: Pick<ServerConfig.ServerConfig["Service"], "host" | "port" | "privateNetworkOnly">,
) =>
  layerHttpServer.pipe(
    Layer.provide(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, ...overrides })),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-bind-test-" })),
      ),
    ),
    Layer.provide(NetService.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(MigrationProgress.layer),
  );

it.live.skipIf(!wildcardBindConflicts)(
  "managed service falls back to loopback when its wildcard port is taken",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { port } = yield* occupyOtherLoopbackPort;
        const { address, config } = yield* Effect.all({
          address: Effect.map(HttpServer.HttpServer, (server) => server.address),
          config: ServerConfig.ServerConfig,
        }).pipe(
          Effect.provide(httpServerWithConfig({ host: "0.0.0.0", port, privateNetworkOnly: true })),
        );
        assert.strictEqual(config.host, "127.0.0.1");
        const listening =
          address._tag === "InetAddressV4"
            ? `${String(address.address)}:${address.port}`
            : address._tag;
        assert.strictEqual(listening, `127.0.0.1:${port}`);
      }),
    ).pipe(Effect.provide(DatabaseMigrationProgress.layer)),
);

it.live.skipIf(!wildcardBindConflicts)(
  "an explicit wildcard host still fails when its port is taken",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { port } = yield* occupyOtherLoopbackPort;
        const exit = yield* HttpServer.HttpServer.pipe(
          Effect.provide(
            httpServerWithConfig({ host: "0.0.0.0", port, privateNetworkOnly: undefined }),
          ),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(exit));
        const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        assert.instanceOf(error, HttpServerError.ServeError);
        assert.propertyVal(error.cause, "code", "EADDRINUSE");
      }),
    ).pipe(Effect.provide(DatabaseMigrationProgress.layer)),
);

// A spawner a later layer provides wins, so one over these would leave trees running on Windows.
it.effect("the server's spawners end on Windows what a command left running", () =>
  Effect.gen(function* () {
    const platform = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.provide(layerPlatformServices),
    );
    assert.notStrictEqual(withoutWindowsTreeEnding(platform), platform);
    // The HTTP server outputs Node's spawner, which shadows the platform one for layers above it.
    const http = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.provide(
        httpServerWithConfig({ host: "127.0.0.1", port: 0, privateNetworkOnly: undefined }).pipe(
          // As win32 the managed policy would come from the registry, which Linux and macOS lack.
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  ...process.env,
                  T3CODE_DEV_MANAGED_POLICY_PATH: `${NodeOS.tmpdir()}/t3-no-managed-policy-${process.pid}/policy.json`,
                },
              }),
            ),
          ),
        ),
      ),
    );
    assert.notStrictEqual(withoutWindowsTreeEnding(http), http);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provide(DatabaseMigrationProgress.layer),
  ),
);

// Likewise, one over this would signal emptied groups whose numbers may be another's since.
it.live.skipIf(
  HostProcess.Platform.defaultValue() === "win32" || !hostHoldsProcessGroups(process.env),
)("the server's spawner keeps a failed command's group number on macOS and Linux", () =>
  Effect.gen(function* () {
    const freed = yield* watchFreedGroupSignals;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    assert.strictEqual(yield* spawner.exitCode(ChildProcess.make("sh", ["-c", "exit 3"])), 3);
    assert.deepStrictEqual(freed.signals(), []);
  }).pipe(Effect.provide(layerPlatformServices), Effect.scoped),
);

/** The command lines this thread itself starts; a worker thread has a ChildProcess of its own. */
const watchOwnStarts = Effect.acquireRelease(
  Effect.sync(() => {
    const prototype = NodeChildProcess.ChildProcess.prototype as unknown as {
      spawn: (options: { readonly args?: ReadonlyArray<string> }) => unknown;
    };
    const spawn = prototype.spawn;
    const started: Array<string> = [];
    prototype.spawn = function (options) {
      started.push((options.args ?? []).join(" "));
      return spawn.call(this, options);
    };
    return { started, restore: () => void (prototype.spawn = spawn) };
  }),
  ({ restore }) => Effect.sync(restore),
);

// macOS starts commands on the server's thread. The command line's own spawner is built first, and
// Effect hands a layer built there to every layer inside it.
it.live.skipIf(HostProcess.Platform.defaultValue() === "darwin")(
  "a server run from the command line starts no command on its own thread",
  () => {
    const inServer = Effect.gen(function* () {
      const { started } = yield* watchOwnStarts;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = ChildProcess.make(process.execPath, ["-e", "process.exit(3)", "off-thread"]);

      assert.strictEqual(yield* spawner.exitCode(command), 3);
      assert.deepStrictEqual(
        started.filter((line) => line.includes("off-thread")),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide([layerPlatformServices, layerLiftedProcessDeadlines]));
    return inServer.pipe(Effect.provide(layerCliRuntime));
  },
);

it.live.runIf(HostProcess.Platform.defaultValue() === "linux")(
  "the server registers an agent its launcher started, and not another process",
  () => {
    const inServer = Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const { register } = yield* ProviderProcesses.ProviderProcesses;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const records = () =>
        NodeFS.readdirSync(`${stateDir}/provider-processes`).map((file) =>
          NodeFS.readFileSync(`${stateDir}/provider-processes/${file}`, "utf8"),
        );
      // An agent, and a process the agent started itself.
      const agent = yield* spawner.spawn(
        ChildProcess.make("sh", ["-c", "sleep 1000 & echo $PPID $!; wait"]),
      );
      const [parent, grandchild] = (yield* agent.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ))
        .split(" ")
        .map(Number);
      assert.notStrictEqual(parent, process.pid);

      const unregister = register!(agent.pid);
      assert.include(records().join(), `"pid":${agent.pid}`);
      unregister();
      assert.notInclude(records().join(), `"pid":${agent.pid}`);
      assert.throws(() => register!(grandchild!), "Cannot identify spawned provider");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ProviderProcesses.layer.pipe(
          Layer.provideMerge(layerPlatformServices),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-registers-" })),
        ),
      ),
    );
    return inServer.pipe(Effect.provide(layerCliRuntime));
  },
);
