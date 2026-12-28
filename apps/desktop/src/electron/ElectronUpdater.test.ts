// @effect-diagnostics nodeBuiltinImport:off -- Intercepts the spawn electron-updater requires natively.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater, CancellationToken, type Provider, type UpdateInfo } from "electron-updater";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import type * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import { vi } from "vite-plus/test";

// electron-updater requires Electron natively, outside vi.mock's reach, and builds its
// autoUpdater singleton as soon as it is imported.
vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "T3 Code",
      isPackaged: true,
      quit: () => undefined,
      once: () => undefined,
    },
    autoUpdater: new NodeEvents.EventEmitter(),
  };
  require.cache[electronPath] = electronModule;
});

import * as ElectronUpdater from "./ElectronUpdater.ts";

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

it.effect("stages only the asset identified by the pin through electron-updater", () =>
  Effect.gen(function* () {
    const release = {
      version: "1.0.1",
      sha256: "a".repeat(64),
      releaseSeq: 12,
      assetId: 34,
      assetName: "T3-Code-1.0.1-x64.exe",
    };
    let info: UpdateInfo | undefined;
    const downloadedFile = "/cache/pending/T3-Code-1.0.1-x64.exe";
    // Drive the provider that electron-updater built, with the network and installer replaced.
    using _check = vi.spyOn(autoUpdater, "checkForUpdates").mockImplementation(async () => {
      const provider: Provider<UpdateInfo> = await Reflect.get(autoUpdater, "clientPromise");
      info = await provider.getLatestVersion();
      const [file] = provider.resolveFiles(info);
      if (file === undefined) throw new Error("Pinned provider returned no file.");
      assert.equal(info.version, release.version);
      assert.equal(file.url.origin, "https://api.github.com");
      assert.isTrue(file.url.pathname.endsWith("/releases/assets/34"));
      assert.equal(file.info.url, release.assetName);
      assert.equal(Reflect.get(file.info, "sha2"), release.sha256);
      assert.deepEqual(provider.fileExtraDownloadHeaders, { Accept: "application/octet-stream" });
      return { isUpdateAvailable: true, updateInfo: info, versionInfo: info };
    });
    using _download = vi.spyOn(autoUpdater, "downloadUpdate").mockImplementation(async () => {
      if (info === undefined) throw new Error("Download started before the pinned release check.");
      autoUpdater.emit("update-downloaded", { ...info, downloadedFile });
      return [downloadedFile];
    });
    assert.equal(yield* ElectronUpdater.make.downloadPinnedRelease(release), downloadedFile);
  }),
);

it.effect("cancels the native pinned download before restoring the feed", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const native = Promise.withResolvers<string[]>();
    const events: string[] = [];
    const feed = { provider: "generic", url: "https://example.test/updates" } as const;
    const setFeed = autoUpdater.setFeedURL.bind(autoUpdater);
    using spy = vi.spyOn(autoUpdater, "setFeedURL").mockImplementation((options) => {
      events.push(options === feed ? "regular feed" : "pinned feed");
      setFeed(options);
    });
    yield* ElectronUpdater.make.setFeedURL(feed);
    using _check = vi.spyOn(autoUpdater, "checkForUpdates").mockImplementation(async () => {
      const provider: Provider<UpdateInfo> = await Reflect.get(autoUpdater, "clientPromise");
      const info = await provider.getLatestVersion();
      return { isUpdateAvailable: true, updateInfo: info, versionInfo: info };
    });
    using _download = vi.spyOn(autoUpdater, "downloadUpdate").mockImplementation((token) => {
      token?.once("cancel", () => {
        events.push("cancelled");
      });
      Deferred.doneUnsafe(started, Effect.void);
      return native.promise.finally(() => {
        events.push("native settled");
      });
    });
    const download = yield* ElectronUpdater.make
      .downloadPinnedRelease({
        version: "1.0.1",
        sha256: "a".repeat(64),
        releaseSeq: 12,
        assetId: 34,
        assetName: "T3-Code-1.0.1-x64.exe",
      })
      .pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const stop = yield* Fiber.interrupt(download).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    const beforeSettlement = [...events];
    native.reject(new Error("cancelled"));
    yield* Fiber.join(stop);
    assert.deepEqual(beforeSettlement, ["regular feed", "pinned feed", "cancelled"]);
    assert.deepEqual(events, [
      "regular feed",
      "pinned feed",
      "cancelled",
      "native settled",
      "regular feed",
    ]);
    assert.equal(spy.mock.calls.at(-1)?.[0], feed);
  }),
);

class InstallerFixtureError extends Schema.TaggedError<InstallerFixtureError>()(
  "InstallerFixtureError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

it.live("electron-updater verifies the pinned artifact bytes from a local fixture", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-updater-" });
      const filename = path.join(temp, "installer.exe");
      const fixture = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            new Promise<NodeHttp.Server>((resolve, reject) => {
              const server = NodeHttp.createServer((_request, response) =>
                response.end("installer A"),
              );
              server.once("error", reject);
              server.listen(0, "127.0.0.1", () => resolve(server));
            }),
          catch: (cause) =>
            new InstallerFixtureError({ message: "Could not start the installer fixture.", cause }),
        }),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.close(() => resolve());
              }),
          ),
      );
      const address = fixture.address();
      if (address === null || typeof address === "string")
        return yield* new InstallerFixtureError({ message: "Expected a loopback address." });
      const executor = new ElectronHttpExecutor();
      // Vitest has no Electron net session. Keep the real updater HTTP executor and hash pipeline.
      using _transport = vi
        .spyOn(executor, "createRequest")
        .mockImplementation(
          (options, receive) =>
            NodeHttp.request(options, receive) as unknown as Electron.ClientRequest,
        );
      const url = new URL(`http://127.0.0.1:${address.port}/installer.exe`);
      const download = (sha2: string) =>
        Effect.tryPromise({
          try: () =>
            executor.download(url, filename, { cancellationToken: new CancellationToken(), sha2 }),
          catch: (cause) =>
            new InstallerFixtureError({
              message: "The fixture installer download failed.",
              cause,
            }),
        });
      yield* download("fceac3aae5a14833402422f8f370756463b3657e56f1b86aec2b137c74eb4b77");
      assert.equal(yield* fs.readFileString(filename), "installer A");
      const failure = yield* download("b".repeat(64)).pipe(Effect.flip);
      assert.match(String(failure.cause), /checksum mismatch/i);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live("relaunches the installed AppImage with its environment and no other descriptors", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-install-" });
        const appImagePath = path.join(dir, "T3-Code.AppImage");
        const stagedPath = path.join(dir, "T3-Code-1.0.1.AppImage");
        const fdReportPath = path.join(dir, "relaunched-fds.txt");
        const homeReportPath = path.join(dir, "relaunched-home.txt");
        yield* fileSystem.writeFileString(path.join(dir, ".bashrc"), "export HOME=/from-bashrc\n");
        yield* fileSystem.writeFileString(appImagePath, "old AppImage");
        yield* fileSystem.writeFileString(
          stagedPath,
          `#!/bin/sh\nls /proc/self/fd > '${fdReportPath}'\necho "$HOME" > '${homeReportPath}'\n`,
        );
        yield* fileSystem.chmod(stagedPath, 0o755);

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            vi.stubEnv("APPIMAGE", appImagePath);
            vi.stubEnv("HOME", dir);
            // Bash then reads .bashrc unless told not to, at the top level alone.
            vi.stubEnv("SSH_CLIENT", "192.0.2.1 1 22");
            vi.stubEnv("SHLVL", "0");
          }),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: stagedPath,
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        // Electron's main process holds the AppImage runtime's keepalive pipe and some
        // Chromium files without O_CLOEXEC. Node cannot hold such a descriptor, so the
        // relaunch runs with fd 7 opened that way to stand in for them.
        const relaunched = yield* Deferred.make<void>();
        const realSpawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = (command, args, options) => {
              const child = realSpawn(
                "bash",
                ["--norc", "-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
                options,
              );
              child.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
              return child;
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = realSpawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(relaunched);

        const descriptors = (yield* fileSystem.readFileString(fdReportPath)).trim().split("\n");
        assert.notInclude(
          descriptors,
          "7",
          `relaunched AppImage inherited the updating process's fd 7 (open fds: ${descriptors.join(" ")})`,
        );
        assert.equal(yield* fileSystem.readFileString(homeReportPath), `${dir}\n`);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);
