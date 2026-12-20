// @effect-diagnostics-next-line nodeBuiltinImport:off -- Mock native realpath to exercise macOS case correction on every platform.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The Muse SDK spawns with Node's child_process, so the launch test quotes arguments the same way.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  spawnMspConnection,
  type MspHandshake,
  type ProcessExit,
  type SpawnedMspConnection,
} from "@muse-code/sdk";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { leaderLeavingChild, processPipe } from "@t3tools/shared/testing/leftoverChild";
import { probeProcess } from "@t3tools/shared/processProbe";
import { WindowsJobHost } from "@t3tools/shared/windowsJob";
import { type WindowsProcessTreeRoot } from "@t3tools/shared/windowsProcessTree";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { afterEach, describe, expect, onTestFinished, vi } from "vite-plus/test";
import {
  createMuseSdkHost,
  createMuseSdkHostEffect,
  makeMuseEnvironment,
  museApprovalMode,
  museLaunch,
  museVerbatimPath,
  museWorkspaceRoot,
  type MuseSdkHost,
} from "./sdk.ts";

vi.mock("node:fs/promises", { spy: true });

vi.mock("@muse-code/sdk", () => ({ spawnMspConnection: vi.fn() }));

function pending<A>() {
  let resolve = (_value: A) => {};
  let reject = (_error: unknown) => {};
  const promise = new Promise<A>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const MOCK_HOST_PID = 4242;

function mockSpawn() {
  const startup = pending<SpawnedMspConnection>();
  const shutdown = pending<ProcessExit>();
  const closing = pending<void>();
  const initializing = pending<void>();
  const initialize = vi.fn(() => {
    initializing.resolve();
    return startup.promise;
  });
  const close = vi.fn(() => {
    closing.resolve();
    return shutdown.promise;
  });
  const handshake = {
    initialize,
    close,
    child: { pid: MOCK_HOST_PID },
    exited: shutdown.promise,
  } as unknown as MspHandshake;
  vi.mocked(spawnMspConnection).mockReturnValue(handshake);
  const ready = {
    connection: {},
    initializeResult: { grantedCapabilities: [], schema: { version: 1 } },
    exited: shutdown.promise,
    fingerprintWarning: { warning: "additive optional" },
  } as unknown as SpawnedMspConnection;
  return { startup, shutdown, closing, initializing, initialize, close, ready };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Muse SDK host", () => {
  it.each(["META_API_KEY", "meta_api_key", "Meta_Api_Key"])(
    "excludes %s without reading its value or mutating the supplied environment",
    (key) => {
      const source: NodeJS.ProcessEnv = { PATH: "/bin", MUSE_TEST: "yes" };
      const read = vi.fn(() => {
        throw new Error("The API override must not be read.");
      });
      Object.defineProperty(source, key, { enumerable: true, get: read });
      expect(makeMuseEnvironment(source)).toEqual({
        PATH: "/bin",
        MUSE_TEST: "yes",
        MUSE_NO_AUTO_UPDATE: "1",
      });
      expect(read).not.toHaveBeenCalled();
      expect(Object.keys(source)).toContain(key);
    },
  );

  it("selects full access explicitly and keeps other runtime modes sandboxed", async () => {
    for (const mode of ["approval-required", "auto-accept-edits", "auto", "full-access"] as const) {
      const fake = mockSpawn();
      const running = createMuseSdkHost({
        binaryPath: "/custom/muse",
        cwd: "/workspace",
        runtimeMode: mode,
        environment: { PATH: "/bin" },
      });
      expect(vi.mocked(spawnMspConnection).mock.lastCall?.[0]).toMatchObject({
        command: "/custom/muse",
        cwd: "/workspace",
        args:
          mode === "full-access"
            ? ["serve", "--trust-workspace", "--disable-sandbox"]
            : ["serve", "--trust-workspace"],
      });
      expect(museApprovalMode(mode)).toBe(mode === "full-access" ? "allowAll" : "promptUnmatched");
      fake.startup.resolve(fake.ready);
      const host = await running;
      fake.shutdown.resolve({ code: 0, signal: null });
      await host.close();
      await host.close();
      expect(fake.close).toHaveBeenCalledOnce();
    }
  });

  it.each([undefined, 2])(
    "rejects unsupported envelope version %s and awaits shutdown",
    async (version) => {
      const fake = mockSpawn();
      const started = createMuseSdkHost({ binaryPath: "muse" });
      let settled = false;
      const outcome = started.catch((error: unknown) => {
        settled = true;
        return error;
      });
      fake.startup.resolve({
        ...fake.ready,
        initializeResult: {
          ...fake.ready.initializeResult,
          schema: { fingerprint: "test", version },
        },
      } as unknown as SpawnedMspConnection);
      await fake.closing.promise;
      expect(fake.close).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
      fake.shutdown.resolve({ code: 0, signal: null });
      expect(await outcome).toMatchObject({
        message: "Muse SDK returned an unsupported protocol envelope version.",
      });
    },
  );

  it.effect.skipIf(isWindowsHost)(
    "observes native host exit while the SDK still waits for a detached stdout holder",
    () =>
      Effect.promise(async () => {
        const sdk = await vi.importActual<typeof import("@muse-code/sdk")>("@muse-code/sdk");
        const processExited = pending<{ code: number | null; signal: NodeJS.Signals | null }>();
        const holderSource = `process.send("ready", () => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });`;
        const fixture = `
        const { spawn } = require("node:child_process");
        require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
          const frame = JSON.parse(line);
          if (!("id" in frame)) return;
          let result = { schema: { version: 1, fingerprint: "t3-native-fixture" }, grantedCapabilities: [] };
          if (frame.method === "fixture/exit") {
            const holder = spawn(process.execPath, ["-e", ${JSON.stringify(holderSource)}], {
              detached: true, stdio: ["ignore", 1, 2, "ipc"]
            });
            await new Promise(resolve => holder.once("message", resolve));
            result = { pid: holder.pid };
          }
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\\n",
            () => { if (frame.method === "fixture/exit") process.exit(7); });
        });
      `;
        let holderPid: number | undefined;
        let host: MuseSdkHost | undefined;
        const reap = () => {
          if (holderPid !== undefined) {
            try {
              process.kill(holderPid, "SIGKILL");
            } catch {
              /* Already reaped. */
            }
            holderPid = undefined;
          }
        };
        onTestFinished(async () => {
          reap();
          await host?.close();
        });
        try {
          host = await createMuseSdkHost(
            {
              binaryPath: process.execPath,
              launch: { command: process.execPath, args: ["-e", fixture] },
              onProcessExit: processExited.resolve,
            },
            sdk.spawnMspConnection,
          );
          let sdkExited = false;
          let connectionClosed = false;
          void host.exited.then(() => {
            sdkExited = true;
          });
          void host.connection.closed.then(() => {
            connectionClosed = true;
          });
          const response = await host.connection.request("fixture/exit", {});
          expect(response).toMatchObject({ pid: expect.any(Number) });
          holderPid = Number((response as { pid: number }).pid);
          expect(await processExited.promise).toEqual({ code: 7, signal: null });
          expect(sdkExited).toBe(false);
          expect(connectionClosed).toBe(false);
          reap();
          expect(await host.exited).toEqual({ code: 7, signal: null });
          await host.close();
          expect(connectionClosed).toBe(true);
        } finally {
          reap();
          await host?.close();
        }
      }),
  );

  it.effect("closes a fulfilled host when interruption wins before acquisition is delivered", () =>
    Effect.gen(function* () {
      const started = pending<void>();
      const startup = pending<MuseSdkHost>();
      const closing = pending<void>();
      const shutdown = pending<void>();
      const host = {
        close: vi.fn(() => {
          closing.resolve();
          return shutdown.promise;
        }),
      } as unknown as MuseSdkHost;
      let released = false;
      const fiber = yield* Effect.forkChild(
        createMuseSdkHostEffect({ binaryPath: "muse" }, () => {
          started.resolve();
          return startup.promise;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              released = true;
            }),
          ),
        ),
      );
      yield* Effect.promise(() => started.promise);
      startup.resolve(host);
      const interrupted = yield* Fiber.interrupt(fiber).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.promise(() => closing.promise);
      expect(released).toBe(false);
      shutdown.resolve();
      yield* Fiber.join(interrupted);
      expect(released).toBe(true);
      expect(host.close).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("the tree a Muse host leaves", () => {
  it.each([
    { host: "a session host that exited cleanly", readOnly: false, code: 0, held: false, stops: 1 },
    { host: "a probe that exited cleanly", readOnly: true, code: 0, held: false, stops: 0 },
    { host: "a probe that failed", readOnly: true, code: 1, held: false, stops: 1 },
    { host: "a probe whose output stayed open", readOnly: true, code: 0, held: true, stops: 1 },
  ])("is stopped $stops time(s) for $host", async ({ readOnly, code, held, stops }) => {
    vi.useFakeTimers();
    const fake = mockSpawn();
    const stopTree = vi.fn((_root: WindowsProcessTreeRoot) => Promise.resolve());
    const running = createMuseSdkHost({ binaryPath: "muse", readOnly, stopTree });
    fake.startup.resolve(fake.ready);
    const host = await running;

    vi.mocked(spawnMspConnection).mock.lastCall?.[0].onProcessExit?.({ code, signal: null });
    if (held) await vi.runOnlyPendingTimersAsync();
    fake.shutdown.resolve({ code, signal: null });
    await host.close();

    expect(stopTree.mock.calls).toEqual(
      Array.from({ length: stops }, () => [{ pid: MOCK_HOST_PID }]),
    );
  });
});

// The SDK ends only the host on Windows, so what it started outlives it there.
describe.runIf(isWindowsHost)("a Muse host on Windows", () => {
  it.live("ends an orphaned grandchild when SDK startup is cancelled", () =>
    Effect.gen(function* () {
      const sdk = yield* Effect.promise(() =>
        vi.importActual<typeof import("@muse-code/sdk")>("@muse-code/sdk"),
      );
      const member = yield* processPipe;
      const ready = yield* processPipe;
      const connected = (pipe: string) =>
        `const s=require('node:net').connect(${JSON.stringify(pipe)},()=>s.write(String(process.pid))); s.on('error',()=>{}); s.on('close',()=>process.exit());`;
      const intermediate = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(connected(member.path))}],{stdio:'ignore',detached:true,windowsHide:true}).unref();`;
      const root = `const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(intermediate)}],{stdio:'ignore',windowsHide:true}); c.on('exit',()=>{ ${connected(ready.path)} }); process.stdin.resume(); process.stdin.on('end',()=>process.exit());`;
      const starting = yield* createMuseSdkHostEffect(
        { binaryPath: process.execPath, launch: { command: process.execPath, args: ["-e", root] } },
        (options) => createMuseSdkHost(options, sdk.spawnMspConnection),
      ).pipe(Effect.forkChild);
      yield* member.started;
      yield* ready.started;
      yield* Fiber.interrupt(starting);
      yield* member.ended;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("has ended what the host left running once its startup is cancelled", () =>
    Effect.gen(function* () {
      const sdk = yield* Effect.promise(() =>
        vi.importActual<typeof import("@muse-code/sdk")>("@muse-code/sdk"),
      );
      // The leader never answers initialize and exits once the SDK ends its input.
      const leftover = yield* leaderLeavingChild({ untilInputEnds: true });
      const starting = yield* createMuseSdkHostEffect(
        {
          binaryPath: process.execPath,
          launch: { command: process.execPath, args: ["-e", leftover.source] },
        },
        (options) => createMuseSdkHost(options, sdk.spawnMspConnection),
      ).pipe(Effect.forkChild);
      const pid = yield* leftover.started;

      yield* Fiber.interrupt(starting);

      expect(probeProcess(pid).state).toBe("gone");
      yield* leftover.ended;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Muse launch", () => {
  const CMD = "C:\\Windows\\system32\\cmd.exe";
  const onWindows = (resolved: string | undefined, env: NodeJS.ProcessEnv = { ComSpec: CMD }) =>
    museLaunch("muse", ["serve"], env).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(SpawnExecutableResolution, async () => resolved),
    );

  it.effect("resolves the Windows Muse SDK launcher from its child directory", () =>
    Effect.gen(function* () {
      const cwd = "C:\\checkout";
      const expected = `${cwd}\\tools\\muse.exe`;
      const createHost = vi.fn<typeof createMuseSdkHost>().mockRejectedValue(new Error("fixture"));
      yield* createMuseSdkHostEffect(
        { binaryPath: "muse", environment: { PATH: "tools" }, cwd },
        createHost,
      ).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(WindowsJobHost, Effect.succeed("job-host.exe")),
        Effect.provideService(SpawnExecutableResolution, (_command, _platform, _env, directory) =>
          directory === cwd ? expected : "C:\\server\\tools\\muse.exe",
        ),
        Effect.flip,
      );
      expect(createHost.mock.lastCall?.[0]).toMatchObject({ cwd, launch: { command: expected } });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("runs an exe directly and a launcher script under cmd.exe on Windows", () =>
    Effect.gen(function* () {
      expect(yield* onWindows("C:\\Muse\\muse.exe")).toEqual({
        command: "C:\\Muse\\muse.exe",
        args: ["serve"],
        env: { ComSpec: CMD },
      });
      const spaced = "C:\\Users\\%USERNAME%\\Jane Doe\\AppData\\Local\\Programs\\muse\\muse.cmd";
      const launch = yield* onWindows(spaced);
      expect(launch.command).toBe(CMD);
      expect(launch.args.join(" ")).not.toContain("%USERNAME%");
      expect(launch.env.T3CODE_BATCH).toContain("%USERNAME%");
      expect(launch.env.T3CODE_BATCH).toContain("serve");
      for (const folder of ["R&D Team", "R&D(1)"]) {
        const other = yield* onWindows(`C:\\Users\\${folder}\\muse.cmd`);
        expect(other.args).toEqual(launch.args);
        expect(other.env.T3CODE_BATCH).toContain("R^&D");
      }
      expect((yield* onWindows("C:\\Muse\\muse.bat", { SYSTEMROOT: "C:\\Windows" })).command).toBe(
        "C:\\Windows\\System32\\cmd.exe",
      );
      expect(yield* onWindows(undefined)).toEqual({
        command: "muse",
        args: ["serve"],
        env: { ComSpec: CMD },
      });
    }),
  );

  // The SDK spawns natively: libuv would wait on a hung mount under the cwd or PATH.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "launches through env on Linux, which enters the cwd and searches PATH",
    () =>
      Effect.gen(function* () {
        const launched = (options: Parameters<typeof createMuseSdkHostEffect>[0]) =>
          Effect.gen(function* () {
            const createHost = vi.fn(async (_options: unknown) => ({}) as MuseSdkHost);
            yield* createMuseSdkHostEffect(options, createHost);
            return createHost.mock.calls[0]?.[0];
          });
        const throughEnv = yield* launched({ binaryPath: "muse", cwd: "/work space" });
        expect(throughEnv).toMatchObject({
          launch: {
            command: "/usr/bin/env",
            args: ["-C", "/work space", "--", "muse", "serve", "--trust-workspace"],
          },
        });
        expect(throughEnv).not.toHaveProperty("cwd");
        // env would read this path as an assignment.
        expect(yield* launched({ binaryPath: "/opt/a=b/muse", cwd: "/work" })).toMatchObject({
          launch: { command: "/opt/a=b/muse", args: ["serve", "--trust-workspace"] },
          cwd: "/work",
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // cmd's quote rules only show with a real cmd.exe, spawning as the SDK does.
  it.effect.runIf(isWindowsHost)(
    "starts a real launcher from a folder with spaces and cmd metacharacters",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "MuseLaunch-" }),
          "%USERNAME%",
          "R&D Team (x) @ ^y",
        );
        yield* fs.makeDirectory(folder, { recursive: true });
        const launcher = path.join(folder, "muse.cmd");
        yield* fs.writeFileString(launcher, '@echo off\r\necho %~1 %~2>"%~dp0args.txt"\r\n');
        const launch = yield* museLaunch(launcher, ["serve", "--x"], {
          ...process.env,
          USERNAME: "expanded",
        });
        const run = NodeChildProcess.spawnSync(launch.command, launch.args, {
          cwd: folder,
          env: launch.env,
          encoding: "utf8",
        });
        expect(run.status, run.stderr).toBe(0);
        expect((yield* fs.readFileString(path.join(folder, "args.txt"))).trim()).toBe("serve --x");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Muse workspace root", () => {
  it.effect("uses native canonical case off Windows", () =>
    Effect.gen(function* () {
      using _realpath = vi.spyOn(NodeFSP, "realpath").mockResolvedValue("/workspace/eevee");
      expect(yield* museWorkspaceRoot("/workspace/EEVEE")).toBe("/workspace/eevee");
    }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
  );

  it("writes Windows paths in their verbatim form", () => {
    expect(museVerbatimPath("C:\\Users\\Person\\repo")).toBe("\\\\?\\C:\\Users\\Person\\repo");
    expect(museVerbatimPath("\\\\server\\share\\repo")).toBe("\\\\?\\UNC\\server\\share\\repo");
    expect(museVerbatimPath("\\\\?\\C:\\repo")).toBe("\\\\?\\C:\\repo");
  });

  it.effect("keeps a root it cannot resolve off Windows", () =>
    Effect.gen(function* () {
      expect(yield* museWorkspaceRoot("/workspace/repo")).toBe("/workspace/repo");
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("keeps a Windows root it cannot resolve, in verbatim form", () =>
    Effect.gen(function* () {
      expect(yield* museWorkspaceRoot("C:\\definitely-missing\\repo")).toBe(
        "\\\\?\\C:\\definitely-missing\\repo",
      );
      expect(yield* museWorkspaceRoot("C:/definitely-missing/repo")).toBe(
        "\\\\?\\C:\\definitely-missing\\repo",
      );
      expect(yield* museWorkspaceRoot("//server/share/missing")).toBe(
        "\\\\?\\UNC\\server\\share\\missing",
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  // FileSystem.realPath keeps the case it is given; Muse rejects a root whose case
  // differs from the disk's, and APFS is case-insensitive just like NTFS.
  it.effect.runIf(isDarwinHost)("fixes the case of a macOS root natively", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const created = yield* fs.makeTempDirectoryScoped({ prefix: "MuseRoot-" });
      // Only a case-insensitive volume resolves the miscased path; skip on a case-sensitive one.
      if (!(yield* fs.exists(created.toUpperCase()))) return;
      const root = yield* museWorkspaceRoot(created.toUpperCase());
      expect(path.basename(root)).toBe(path.basename(created));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.runIf(isWindowsHost)("fixes the case of a Windows root natively", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const created = yield* fs.makeTempDirectoryScoped({ prefix: "MuseRoot-" });
      const root = yield* museWorkspaceRoot(created.toLowerCase());
      expect(root.startsWith("\\\\?\\")).toBe(true);
      expect(root.endsWith(`\\${path.basename(created)}`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
