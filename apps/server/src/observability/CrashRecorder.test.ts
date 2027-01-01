// @effect-diagnostics nodeBuiltinImport:off -- Injects faults into real files the recorder reads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

import { recordSyncDiskCalls } from "../testUtils/syncDiskCalls.ts";
import * as CrashRecorder from "./CrashRecorder.ts";
import { type CrashStoreLimits, openCrashStore } from "./crashRecorderStore.ts";
import { type PreviousRun, SecurityLogUnreadError } from "./securityKill.ts";

const MIB = 1024 * 1024;

const write = (file: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

const memoryStat = (anon: number, file: number, slab: number) =>
  `anon ${anon * MIB}\nfile ${file * MIB}\nslab_reclaimable ${slab * MIB}\n`;

/** A Linux host running the server as a user service, as plain files. */
const makeHost = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-crash-recorder-"));
    const proc = NodePath.join(root, "proc");
    const cgroup = NodePath.join(root, "cgroup");
    const app = "user.slice/app.slice";
    const service = NodePath.join(cgroup, app, "t3code.service");
    const scope = NodePath.join(cgroup, app, "app-t3code.slice", "t3code-command-1a2b3c4d.scope");
    write(
      NodePath.join(proc, "meminfo"),
      "MemAvailable:    2048 kB\nAnonPages:    1024 kB\nCached:    512 kB\nSReclaimable:    256 kB\n",
    );
    write(NodePath.join(proc, "self", "cgroup"), `0::/${app}/t3code.service\n`);
    write(NodePath.join(proc, "sys", "kernel", "random", "boot_id"), "boot-1\n");
    write(NodePath.join(service, "memory.stat"), memoryStat(300, 200, 100));
    return {
      root,
      proc,
      cgroup,
      service,
      scope,
      directory: NodePath.join(root, "recorder"),
      exitFile: NodePath.join(root, "server-exit.json"),
    };
  }),
  ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

type Host = Effect.Success<typeof makeHost>;

/**
 * Reads what earlier servers left on disk. One that still runs only queues its records, so it has to
 * be flushed with a sample first.
 */
const start = (
  host: Host,
  options: Partial<CrashRecorder.CrashRecorderOptions> = {},
  fileSystem: (real: FileSystem.FileSystem) => Partial<FileSystem.FileSystem> = () => ({}),
) =>
  Layer.build(
    CrashRecorder.layerWith({
      directory: host.directory,
      exitFile: host.exitFile,
      ownedSlice: "app-t3code-agents-000000000000.slice",
      roots: { proc: host.proc, cgroup: host.cgroup },
      version: "1.0.0",
      pid: 100,
      managed: true,
      ...options,
    }).pipe(
      Layer.provide(
        Layer.effect(
          FileSystem.FileSystem,
          Effect.map(FileSystem.FileSystem, (real) => ({ ...real, ...fileSystem(real) })),
        ),
      ),
      Layer.provide(NodeServices.layer),
    ),
  ).pipe(Effect.map((context) => Context.get(context, CrashRecorder.CrashRecorder)));

const openStore = (directory: string, limits?: CrashStoreLimits) =>
  Effect.promise(() => openCrashStore(directory, { limits }));

/** Read from disk, so a recorder that is still running has to be flushed with a sample first. */
const events = (host: Host, type: string, stream: "events" | "incidents" = "events") =>
  Effect.gen(function* () {
    const store = yield* openStore(host.directory);
    const records = yield* Effect.promise(() => store.recent(stream, 1000));
    return (records as Array<Record<string, any>>).filter((record) => record.type === type);
  });

/** Puts a fault into `node:fs/promises` until the scope closes. */
const replaceForScope = <Spy extends { readonly mockRestore: () => void }>(replace: () => Spy) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const spy = replace();
      NodeModule.syncBuiltinESMExports();
      return spy;
    }),
    (spy) =>
      Effect.sync(() => {
        spy.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }),
  );

/** Replaces how records reach the disk until the scope closes. */
const replaceAppendFile = (append: () => Promise<void>) =>
  replaceForScope(() => vi.spyOn(NodeFS.promises, "appendFile").mockImplementation(append));

const refuseReading = (refused: string) =>
  replaceForScope(() => {
    const { readFile } = NodeFS.promises;
    return vi
      .spyOn(NodeFS.promises, "readFile")
      .mockImplementation(((file: string, ...options: []) =>
        file === refused
          ? Promise.reject(new Error("EACCES: permission denied"))
          : readFile(file, ...options)) as typeof readFile);
  });

/** A disk that refuses to replace a file, as `run.json` is, and still takes new records. */
const refusedRenames = {
  rename: (_from: string, to: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "rename",
        pathOrDescriptor: to,
      }),
    ),
};

const split = { anonBytes: 300 * MIB, fileBytes: 200 * MIB, slabBytes: 100 * MIB };

describe("CrashRecorder", () => {
  it.effect("attributes a killed server to its signal, with the last memory split", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      // Never closed before the next start, as a killed process runs no finalizer.
      yield* start(host);
      write(
        host.exitFile,
        JSON.stringify({ pid: 100, code: null, signal: "SIGKILL", stopRequested: false }),
      );
      const recorder = yield* start(host, { pid: 101 });

      assert.lengthOf(yield* events(host, "server_start"), 2);
      const { incidents } = yield* recorder.summary(1);
      assert.deepInclude(incidents[0], {
        type: "server_start",
        reason: "crash",
        signal: "SIGKILL",
        ...split,
      });
    }),
  );

  it.effect("tells an update apart from a crash after a clean stop", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      yield* Effect.scoped(start(host));
      const recorder = yield* start(host, { pid: 101, version: "1.1.0" });

      const { incidents } = yield* recorder.summary(1);
      assert.strictEqual(incidents[0]?.reason, "update");
    }),
  );

  it.effect("records a 3 s main-thread stall once, with the memory split from during it", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      const watching = Promise.withResolvers<void>();
      const stalled = Promise.withResolvers<void>();
      const recorder = yield* start(host, {
        onEvent: (type) => {
          if (type === "watching") watching.resolve();
          if (type === "stall") stalled.resolve();
        },
      });
      yield* Effect.promise(() => watching.promise);
      // Blocks this thread as a runaway synchronous call would.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3_000);
      yield* Effect.promise(() => stalled.promise);

      yield* recorder.sample;
      assert.lengthOf(yield* events(host, "stall"), 1);
      const { incidents } = yield* recorder.summary(1);
      assert.deepInclude(incidents[0], { type: "stall", ...split });
      assert.isAtLeast(incidents[0]!.durationMs!, 2_900);
    }),
  );

  it.effect("records a scope the kernel stopped for memory once, with its anonymous peak", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      write(NodePath.join(host.scope, "memory.stat"), memoryStat(900, 50, 20));
      write(NodePath.join(host.scope, "memory.events"), "oom_kill 0\n");
      write(NodePath.join(host.scope, "memory.peak"), `${1_200 * MIB}\n`);
      const recorder = yield* start(host);
      write(NodePath.join(host.scope, "memory.stat"), memoryStat(1, 1, 1));
      write(NodePath.join(host.scope, "memory.events"), "oom_kill 1\n");
      yield* recorder.sample;
      NodeFS.rmSync(host.scope, { recursive: true });
      yield* recorder.sample;

      const exits = yield* events(host, "scope_exit");
      assert.lengthOf(exits, 1);
      assert.deepInclude(exits[0], {
        subject: "command",
        reason: "out-of-memory",
        signal: "SIGKILL",
        anonPeakBytes: 900 * MIB,
        peakBytes: 1_200 * MIB,
      });
      const { incidents } = yield* recorder.summary(1);
      assert.deepInclude(incidents[0], {
        type: "scope_exit",
        anonBytes: 900 * MIB,
        fileBytes: 50 * MIB,
        slabBytes: 20 * MIB,
      });
    }),
  );

  it.effect("records one disconnect per window and flags a mass one", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      const recorder = yield* start(host);
      const closed = { endedBy: "socket-close", closeCode: 1006 };
      for (let client = 0; client < 4; client++) yield* recorder.connectionOpened;
      yield* recorder.connectionClosed(closed);
      yield* TestClock.adjust(CrashRecorder.DISCONNECT_WINDOW);
      for (let client = 0; client < 3; client++) yield* recorder.connectionClosed(closed);
      yield* TestClock.adjust(CrashRecorder.DISCONNECT_WINDOW);

      yield* recorder.sample;
      const disconnects = yield* events(host, "ws_disconnect");
      assert.deepEqual(
        disconnects.map(({ reason, count, ends }) => ({ reason, count, ends })),
        [
          { reason: "mass", count: 3, ends: { "socket-close 1006": 3 } },
          { reason: "single", count: 1, ends: { "socket-close 1006": 1 } },
        ],
      );
      const { incidents } = yield* recorder.summary(2);
      assert.deepInclude(incidents[0], { type: "ws_disconnect", count: 3, ...split });
      assert.strictEqual(incidents[1]?.type, "server_start");
    }),
  );

  it.effect("reports a process that settles in the service beside the server", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      const stat = (pid: number, comm: string, parent: number) =>
        write(NodePath.join(host.proc, String(pid), "stat"), `${pid} (${comm}) S ${parent} 1 1\n`);
      stat(50, "launcher", 1);
      stat(100, "node", 50);
      stat(101, "t3-resource-mon", 100);
      stat(102, "cloudflared", 100);
      stat(103, "systemd-inhibit", 100);
      stat(104, "tail", 103);
      stat(200, "leftover tool", 1);
      write(NodePath.join(host.service, "cgroup.procs"), "50\n100\n101\n102\n103\n104\n200\n");
      const recorder = yield* start(host);
      yield* TestClock.adjust("60 seconds");
      yield* recorder.sample;

      const memberships = yield* events(host, "service_membership");
      assert.deepEqual(
        memberships.map((record) => record.processes),
        [[{ pid: 200, comm: "leftover tool" }]],
      );
    }),
  );

  it.effect("ranks the large frames a connection sends by the method that asked", () =>
    Effect.gen(function* () {
      const sent: Array<[string, number]> = [];
      const observer = CrashRecorder.observeSnapshots((method, bytes) =>
        sent.push([method, bytes]),
      );
      const numericFrame = `{"_tag":"Chunk","requestId":7,"values":["${"é".repeat(300_000)}"]}`;
      const stringFrame = `{"_tag":"Exit","requestId":"req-8","exit":{"_tag":"Success","value":"${"a".repeat(300_000)}"}}`;
      yield* observer.onRequest(
        Effect.gen(function* () {
          const writer = yield* observer.observe(
            Socket.make({
              reader: Effect.never,
              writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
            }),
          ).writer;
          yield* writer.write(numericFrame);
        }).pipe(Effect.scoped),
        { id: 7, tag: "orchestration.subscribeThread" },
      );
      yield* observer.onRequest(
        Effect.gen(function* () {
          const writer = yield* observer.observe(
            Socket.make({
              reader: Effect.never,
              writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
            }),
          ).writer;
          yield* writer.write(stringFrame);
        }).pipe(Effect.scoped),
        { id: "req-8", tag: "orchestration.getSnapshot" },
      );

      assert.deepEqual(sent, [
        ["orchestration.subscribeThread", Buffer.byteLength(numericFrame)],
        ["orchestration.getSnapshot", Buffer.byteLength(stringFrame)],
      ]);
    }),
  );

  it.effect("uses stall.json memory evidence when a server is killed mid-stall", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      yield* start(host);
      const memStatPath = NodePath.join(host.service, "memory.stat");
      const memInfoPath = NodePath.join(host.proc, "meminfo");
      write(
        NodePath.join(host.directory, "stall.json"),
        JSON.stringify({
          detectedAtMs: 1_700_000_000_000,
          files: {
            [memStatPath]: memoryStat(777, 88, 99),
            [memInfoPath]: "MemAvailable: 1024 kB\n",
          },
        }),
      );
      write(
        host.exitFile,
        JSON.stringify({ pid: 100, code: 137, signal: null, stopRequested: false }),
      );
      const recorder = yield* start(host, { pid: 101 });

      const { incidents } = yield* recorder.summary(1);
      assert.deepInclude(incidents[0], {
        type: "server_start",
        reason: "crash",
        exitCode: 137,
        stalledAtExit: true,
        anonBytes: 777 * MIB,
        fileBytes: 88 * MIB,
        slabBytes: 99 * MIB,
      });
    }),
  );

  it.effect("records each OOM kill in a continuing scope and ignores shutdown disconnects", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      write(NodePath.join(host.scope, "memory.stat"), memoryStat(600, 40, 10));
      write(NodePath.join(host.scope, "memory.events"), "oom_kill 0\n");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const recorder = yield* start(host);
          write(NodePath.join(host.scope, "memory.events"), "oom_kill 1\n");
          yield* recorder.sample;
          write(NodePath.join(host.scope, "memory.stat"), memoryStat(750, 40, 10));
          write(NodePath.join(host.scope, "memory.events"), "oom_kill 2\n");
          yield* recorder.sample;

          // Closing >= 3 sockets right before clean shutdown must not log a mass disconnect.
          for (let client = 0; client < 4; client++) yield* recorder.connectionOpened;
          for (let client = 0; client < 4; client++) {
            yield* recorder.connectionClosed({ endedBy: "unobserved" });
          }
        }),
      );

      const exits = yield* events(host, "scope_exit");
      assert.lengthOf(
        exits.filter((event) => event.reason === "out-of-memory"),
        2,
      );
      assert.lengthOf(yield* events(host, "ws_disconnect"), 0);
    }),
  );

  it.effect("keeps summary incidents visible even behind thousands of routine events", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      const store = yield* openStore(host.directory);
      const initial = yield* start(host);
      // Flood the shared events stream with > 5,000 routine snapshot events.
      for (let i = 0; i < 5_100; i++) {
        store.append(
          "events",
          { at: "2026-12-09T00:00:00Z", type: "snapshot_largest", memory: null },
          i,
        );
      }
      yield* Effect.promise(store.flush);
      const { incidents } = yield* initial.summary(5);
      assert.strictEqual(incidents[0]?.type, "server_start");
      const restarted = yield* start(host, { pid: 101 });
      const afterRestart = yield* restarted.summary(5);
      assert.lengthOf(afterRestart.incidents, 2);
      assert.strictEqual(afterRestart.incidents[0]?.type, "server_start");
    }),
  );

  it.effect(
    "records fine-resolution loop delay, memory events, PSI, and scope metrics per sample",
    () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        write(NodePath.join(host.service, "memory.events"), "high 2\nmax 1\noom 0\noom_kill 0\n");
        write(
          NodePath.join(host.service, "memory.pressure"),
          "some avg10=1.25 avg60=0.50 avg300=0.10 total=100\nfull avg10=0.40 avg60=0.10 avg300=0.00 total=20\n",
        );
        write(
          NodePath.join(host.service, "cgroup.stat"),
          "nr_descendants 3\nnr_dying_descendants 2\n",
        );
        write(NodePath.join(host.scope, "memory.stat"), memoryStat(400, 30, 10));
        write(NodePath.join(host.scope, "memory.events"), "high 4\nmax 2\noom 1\noom_kill 0\n");
        write(
          NodePath.join(host.scope, "memory.pressure"),
          "some avg10=3.50 avg60=1.00 avg300=0.20 total=50\n",
        );
        yield* start(host);

        const store = yield* openStore(host.directory);
        const [sample] = (yield* Effect.promise(() => store.recent("samples", 1))) as [
          Record<string, any>,
        ];
        assert.isNumber(sample.diskWriteMaxMs);
        assert.isNumber(sample.loopDelayP99Ms);
        assert.isAtLeast(sample.loopDelayP99Ms, 0);
        assert.deepInclude(sample.server, {
          ...split,
          oomEvents: 0,
          oomKills: 0,
          memoryHighEvents: 2,
          memoryMaxEvents: 1,
          dyingDescendants: 2,
          pressure: { some: 1.25, full: 0.4 },
        });
        assert.deepInclude(sample.scopes[0], {
          unit: "t3code-command-1a2b3c4d.scope",
          anonBytes: 400 * MIB,
          fileBytes: 30 * MIB,
          slabBytes: 10 * MIB,
          oomKills: 0,
          oomEvents: 1,
          memoryHighEvents: 4,
          memoryMaxEvents: 2,
          pressure: { some: 3.5 },
        });
      }),
  );

  it.effect("never waits for the disk on the server's thread, from start to stop", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      const calls = yield* recordSyncDiskCalls(host.root);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const recorder = yield* start(host, { roots: undefined });
          yield* recorder.connectionOpened;
          yield* recorder.connectionClosed({ endedBy: "socket-close", closeCode: 1006 });
          yield* TestClock.adjust("5 seconds");
          yield* recorder.sample;
        }),
      );

      assert.deepEqual(calls, []);
      assert.lengthOf(yield* events(host, "ws_disconnect"), 1);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("stops the server even when the disk never finishes a record", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      const scope = yield* Scope.make();
      const recorder = yield* start(host).pipe(Scope.provide(scope));
      const append = yield* replaceAppendFile(() => new Promise(() => {}));
      yield* recorder.connectionOpened;
      yield* recorder.connectionClosed({ endedBy: "socket-close", closeCode: 1006 });
      yield* TestClock.adjust(CrashRecorder.DISCONNECT_WINDOW);
      assert.strictEqual(append.mock.calls.length, 1);

      const stopping = yield* Scope.close(scope, Exit.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(stopping);
    }),
  );

  it.effect("records the available memory where there is no /proc", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      const recorder = yield* start(host, { roots: undefined });

      const { incidents } = yield* recorder.summary(1);
      assert.deepInclude(incidents[0], { type: "server_start", anonBytes: undefined });
      const store = yield* openStore(host.directory);
      const [sample] = (yield* Effect.promise(() => store.recent("samples", 1))) as [
        Record<string, any>,
      ];
      assert.isAbove(sample.memory.memAvailableBytes, 0);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  describe("after a security agent killed the previous run", () => {
    const KILL = { agent: "sentineld_helper", at: "1970-01-01T00:00:02.000Z" };
    /** The desktop app, whose end launchd logs, started a server that never closed. */
    const crashedApp = (host: Host) => start(host, { roots: undefined, parentPid: 90 });
    const runFile = (host: Host) => NodePath.join(host.directory, "run.json");
    interface Fault {
      readonly unreadable?: boolean;
      /** How often the disk refuses to replace a server's state. */
      readonly refusals?: number;
      readonly fatalExit?: boolean;
      readonly samples?: number;
    }
    const readRun = (host: Host) => JSON.parse(NodeFS.readFileSync(runFile(host), "utf8"));
    /** Answers each question with `kill`, and keeps which server each one was about. */
    const answering = (kill: typeof KILL | undefined) => {
      const asked: Array<number | undefined> = [];
      return {
        asked,
        readSecurityKill: ({ pids }: PreviousRun) =>
          Effect.sync(() => {
            asked.push(pids[0]);
            return kill;
          }),
      };
    };

    it.effect("names the agent in the start's record, its summary and later starts, once", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        // Each start has a time of its own, which tells it from the others.
        yield* TestClock.adjust("3 seconds");
        const asked: unknown[] = [];
        const recorder = yield* start(host, {
          roots: undefined,
          pid: 101,
          parentPid: 91,
          readSecurityKill: (previous) =>
            Effect.sync(() => {
              asked.push(previous);
              return KILL;
            }),
        });

        const { incidents } = yield* recorder.summary(10);
        assert.deepEqual(asked, [{ pids: [100, 90], lastSeenAtMs: 0 }]);
        assert.deepInclude(incidents[0], {
          type: "server_start",
          reason: "crash",
          securityKill: KILL,
        });
        assert.lengthOf(incidents, 2);

        yield* recorder.sample;
        const [recorded] = yield* events(host, "server_start");
        assert.deepInclude(recorded, { reason: "crash", securityKill: KILL });
        yield* TestClock.adjust("1 second");
        const later = yield* start(host, {
          roots: undefined,
          pid: 102,
          readSecurityKill: () => Effect.undefined,
        });
        const seeded = (yield* later.summary(10)).incidents;
        assert.deepEqual(
          seeded.map(({ securityKill }) => securityKill),
          [undefined, KILL, undefined],
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("starts without waiting for the log, and answers once it is read", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        yield* TestClock.adjust("3 seconds");
        const read = yield* Deferred.make<typeof KILL>();
        const recorder = yield* start(host, {
          roots: undefined,
          pid: 101,
          readSecurityKill: () => Deferred.await(read),
        });
        const asking = yield* recorder
          .securityKillSince("1970-01-01T00:00:00.000Z")
          .pipe(Effect.forkChild({ startImmediately: true }));
        assert.isUndefined(asking.pollUnsafe());
        yield* Deferred.succeed(read, KILL);

        assert.deepEqual(yield* Fiber.join(asking), KILL);
        // The server can write for a moment after its app was killed.
        assert.deepEqual(yield* recorder.securityKillSince("1970-01-01T00:00:02.500Z"), KILL);
        // What the next server saw alive did not end with the one before it.
        assert.isUndefined(yield* recorder.securityKillSince("1970-01-01T00:00:03.500Z"));
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("lists later starts by time, past what was recorded while the log was read", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        const pids = Array.from({ length: 12 }, (_, index) => 101 + index);
        for (const pid of pids) {
          yield* TestClock.adjust("1 minute");
          const read = yield* Deferred.make<typeof KILL>();
          const recorder = yield* start(host, {
            roots: undefined,
            pid,
            readSecurityKill: () => Deferred.await(read),
          });
          if (pid === pids.at(-1)) {
            yield* TestClock.adjust("1 second");
            const clients = Array.from({ length: 5 });
            for (const _ of clients) yield* recorder.connectionOpened;
            for (const _ of clients)
              yield* recorder.connectionClosed({ endedBy: "socket-close", closeCode: 1006 });
            yield* TestClock.adjust(CrashRecorder.DISCONNECT_WINDOW);
          }
          yield* Deferred.succeed(read, KILL);
          yield* recorder.summary(1);
          yield* recorder.sample;
        }
        yield* TestClock.adjust("1 minute");
        const later = yield* start(host, {
          roots: undefined,
          pid: 200,
          readSecurityKill: () => Effect.undefined,
        });

        const { incidents } = yield* later.summary(20);
        assert.deepEqual(
          incidents.map(({ type, securityKill }) => [type, securityKill !== undefined]),
          [
            ["server_start", false],
            ["ws_disconnect", false],
            ...pids.map(() => ["server_start", true]),
            ["server_start", false],
          ],
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("keeps the start as a crash when no agent is named or the lookup breaks", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        for (const [pid, readSecurityKill] of [
          [101, () => Effect.undefined],
          [102, () => Effect.die(new Error("no log"))],
        ] as const) {
          const recorder = yield* start(host, { roots: undefined, pid, readSecurityKill });
          const { incidents } = yield* recorder.summary(1);
          assert.strictEqual(incidents[0]?.reason, "crash");
          assert.isUndefined(incidents[0]?.securityKill);
          assert.isUndefined(yield* recorder.securityKillSince("1970-01-01T00:00:00.000Z"));
        }
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect.each([
      ["while the log was read", () => Effect.never],
      ["together with the log's reader", () => Effect.fail(new SecurityLogUnreadError({}))],
    ] as const)("asks again at the next start when the server stopped %s", ([, unanswered]) =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        yield* TestClock.adjust("3 seconds");
        yield* Effect.scoped(
          start(host, { roots: undefined, pid: 101, readSecurityKill: unanswered }),
        );
        yield* TestClock.adjust("1 second");
        const { asked, readSecurityKill } = answering(KILL);
        const next = yield* start(host, { roots: undefined, pid: 102, readSecurityKill });

        const { incidents } = yield* next.summary(10);
        assert.deepEqual(
          incidents.map(({ reason, securityKill }) => [reason, securityKill]),
          [
            ["restart", undefined],
            ["crash", KILL],
            ["unknown", undefined],
          ],
        );
        assert.deepEqual(yield* next.securityKillSince("1970-01-01T00:00:00.000Z"), KILL);
        yield* next.sample;
        for (const stream of ["events", "incidents"] as const) {
          const stored = yield* events(host, "server_start", stream);
          assert.deepEqual(
            stored.filter((record) => record.securityKill !== undefined).map(({ at }) => at),
            ["1970-01-01T00:00:03.000Z"],
            stream,
          );
        }
        // This server never closed, so the start after it follows a crash of its own.
        yield* Effect.scoped(start(host, { roots: undefined, pid: 103, readSecurityKill }));
        assert.deepEqual(asked, [100, 102]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect.each([
      ["answer", false, ["restart", "crash", "unknown"]],
      // The crash is then found again by the next start, as if this one had never run.
      ["start and its answer", true, ["crash", "unknown"]],
    ] as const)("asks again when the %s did not reach the disk", ([, startIsLost, reasons]) =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        yield* TestClock.adjust("3 seconds");
        const loseRecords = replaceAppendFile(() =>
          Promise.reject(new Error("ENOSPC: no space left")),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            if (startIsLost) yield* loseRecords;
            const read = yield* Deferred.make<typeof KILL>();
            const recorder = yield* start(host, {
              roots: undefined,
              pid: 101,
              readSecurityKill: () => Deferred.await(read),
            });
            if (!startIsLost) yield* loseRecords;
            yield* Deferred.succeed(read, KILL);
            yield* recorder.sample;
          }),
        );
        yield* TestClock.adjust("1 second");
        const next = yield* start(host, { roots: undefined, pid: 102, ...answering(KILL) });

        const { incidents } = yield* next.summary(10);
        assert.deepEqual(
          incidents.map(({ reason, securityKill }) => [reason, securityKill]),
          reasons.map((reason) => [reason, reason === "crash" ? KILL : undefined]),
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect.each([
      ["its state could not be read", { unreadable: true }],
      ["its successor's state was refused", { refusals: Infinity }],
      ["its successor's state was refused until it stopped", { refusals: 1 }],
      ["it closed after a fatal error", { refusals: Infinity, fatalExit: true }],
      ["its successor took more samples than are searched", { refusals: Infinity, samples: 5_001 }],
    ] as Array<[string, Fault]>)(
      "names a crash once, for the start after it, when %s",
      ([, fault]) =>
        Effect.gen(function* () {
          const host = yield* makeHost;
          yield* fault.fatalExit ? Effect.scoped(crashedApp(host)) : crashedApp(host);
          if (fault.fatalExit) {
            const exit = { pid: 100, code: 1, signal: null, stopRequested: false };
            write(host.exitFile, JSON.stringify(exit));
          }
          yield* TestClock.adjust("3 seconds");
          yield* Effect.scoped(
            Effect.gen(function* () {
              if (fault.unreadable) yield* refuseReading(runFile(host));
              const unanswered = { pid: 101, parentPid: 91, readSecurityKill: () => Effect.never };
              let refusals = fault.refusals ?? 0;
              yield* start(host, { roots: undefined, ...unanswered }, (real) => ({
                rename: (from, to) =>
                  Effect.suspend(() => {
                    refusals -= 1;
                    return (refusals < 0 ? real : refusedRenames).rename(from, to);
                  }),
              }));
              const store = yield* openStore(host.directory);
              for (let index = 0; index < (fault.samples ?? 0); index++)
                store.append(
                  "samples",
                  { at: "1970-01-01T00:00:03.500Z", run: 2, pid: 101 },
                  3_500,
                );
              yield* Effect.promise(store.flush);
            }),
          );
          yield* TestClock.adjust("1 second");
          const asked: Array<ReadonlyArray<number>> = [];
          const next = yield* start(host, {
            roots: undefined,
            pid: 102,
            readSecurityKill: ({ pids }) =>
              Effect.sync(() => {
                asked.push(pids);
                return pids.includes(100) ? KILL : undefined;
              }),
          });

          const { incidents } = yield* next.summary(10);
          assert.deepEqual(
            incidents.flatMap(({ at, reason, securityKill }) =>
              securityKill === undefined ? [] : [[at, reason, securityKill]],
            ),
            [["1970-01-01T00:00:03.000Z", "crash", KILL]],
          );
          assert.deepEqual(yield* next.securityKillSince("1970-01-01T00:00:02.500Z"), KILL);
          assert.isUndefined(yield* next.securityKillSince("1970-01-01T00:00:03.500Z"));
          assert.deepEqual(asked[0], [100, 90]);
        }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("asks about the last run, not again about the one before, whose state is left", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        yield* TestClock.adjust("3 seconds");
        const named = yield* start(
          host,
          { roots: undefined, pid: 101, parentPid: 91, ...answering(KILL) },
          () => refusedRenames,
        );
        yield* named.summary(1);
        yield* named.sample;
        yield* TestClock.adjust("1 second");
        const asked: Array<ReadonlyArray<number>> = [];
        const next = yield* start(host, {
          roots: undefined,
          pid: 102,
          readSecurityKill: ({ pids }) =>
            Effect.sync(() => {
              asked.push(pids);
              return undefined;
            }),
        });

        // A command first seen after the start that came back from the kill did not end with it.
        assert.isUndefined(yield* next.securityKillSince("1970-01-01T00:00:03.500Z"));
        assert.deepEqual(asked, [[101, 91]]);
        const { incidents } = yield* next.summary(10);
        assert.deepEqual(
          incidents.map(({ reason, securityKill }) => [reason, securityKill]),
          [
            ["unknown", undefined],
            ["crash", KILL],
            ["unknown", undefined],
          ],
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect.each([
      // By the next start macOS has dropped its lines about the kill.
      ["answer", () => Effect.succeed(KILL), undefined, []],
      ["open question", () => Effect.fail(new SecurityLogUnreadError({})), KILL, [100]],
    ] as const)(
      "keeps the %s of a start whose record later incidents pushed off the disk",
      ([, readFirst, laterAnswer, expected]) =>
        Effect.gen(function* () {
          const host = yield* makeHost;
          yield* crashedApp(host);
          yield* TestClock.adjust("3 seconds");
          yield* Effect.scoped(
            Effect.gen(function* () {
              const recorder = yield* start(host, {
                roots: undefined,
                pid: 101,
                readSecurityKill: readFirst,
                limits: {
                  maxBytes: { samples: 100_000, events: 100_000, incidents: 2_000 },
                  segmentBytes: 1_000,
                  segmentMs: 3_600_000,
                  maxAgeMs: 7 * 86_400_000,
                  maxWaitingBytes: 100_000,
                },
              });
              yield* recorder.summary(1);
              const clients = Array.from({ length: 5 });
              for (let index = 0; index < 10; index++) {
                for (const _ of clients) yield* recorder.connectionOpened;
                for (const _ of clients)
                  yield* recorder.connectionClosed({ endedBy: "socket-close", closeCode: 1006 });
                yield* TestClock.adjust(CrashRecorder.DISCONNECT_WINDOW);
              }
              yield* recorder.sample;
              assert.isEmpty(yield* events(host, "server_start", "incidents"));
            }),
          );
          yield* TestClock.adjust("1 second");
          const { asked, readSecurityKill } = answering(laterAnswer);
          const next = yield* start(host, { roots: undefined, pid: 102, readSecurityKill });

          const { incidents } = yield* next.summary(20);
          assert.deepEqual(
            incidents
              .filter(({ type }) => type === "server_start")
              .map(({ at, reason, securityKill }) => [at, reason, securityKill]),
            [
              [incidents[0]?.at, "restart", undefined],
              ["1970-01-01T00:00:03.000Z", "crash", KILL],
            ],
          );
          assert.deepEqual(asked, [...expected]);
        }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("leaves a kill to the run it ended when an earlier start asks late", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        yield* TestClock.adjust("1 second");
        // The same app restarts its server, and is killed a moment later.
        yield* start(host, {
          roots: undefined,
          pid: 101,
          parentPid: 90,
          readSecurityKill: () => Effect.never,
        });
        yield* TestClock.adjust("2 seconds");
        const { asked, readSecurityKill } = answering(KILL);
        const next = yield* start(host, { roots: undefined, pid: 102, readSecurityKill });

        const { incidents } = yield* next.summary(10);
        assert.deepEqual(asked, [100, 101]);
        assert.deepEqual(
          incidents.map(({ securityKill }) => securityKill),
          [KILL, undefined, undefined],
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("asks about a run that was killed before its first sample", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        for (const name of NodeFS.readdirSync(host.directory))
          if (name.startsWith("samples-")) NodeFS.rmSync(NodePath.join(host.directory, name));
        yield* TestClock.adjust("3 seconds");
        const { asked, readSecurityKill } = answering(KILL);
        const recorder = yield* start(host, { roots: undefined, pid: 101, readSecurityKill });
        yield* recorder.summary(1);

        assert.deepEqual(asked, [100]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("knows the last run when the clock was set back before it", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* TestClock.setTime(3_600_000);
        yield* Effect.scoped(crashedApp(host));
        yield* TestClock.setTime(0);
        yield* start(host, { roots: undefined, pid: 101 });
        yield* TestClock.adjust("3 seconds");
        const { asked, readSecurityKill } = answering(undefined);
        const recorder = yield* start(host, { roots: undefined, pid: 102, readSecurityKill });
        yield* recorder.summary(1);

        assert.deepEqual(asked, [101]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("asks about a crash of a version whose records do not name their server", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        for (const name of NodeFS.readdirSync(host.directory)) {
          const file = NodePath.join(host.directory, name);
          const text = NodeFS.readFileSync(file, "utf8").replaceAll('"run":1,', "");
          // That version did name it in its state.
          const named = name === "run.json";
          write(file, named ? text : text.replaceAll('"pid":100,"parentPid":90,', ""));
        }
        const { asked, readSecurityKill } = answering(KILL);
        const recorder = yield* start(host, { roots: undefined, pid: 101, readSecurityKill });
        yield* recorder.summary(1);

        assert.deepEqual(asked, [100]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("asks about a crash whose exit record cannot be removed", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        NodeFS.mkdirSync(host.exitFile);
        const { asked, readSecurityKill } = answering(KILL);
        const recorder = yield* start(host, { roots: undefined, pid: 101, readSecurityKill });
        yield* recorder.summary(1);

        assert.deepEqual(asked, [100]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("stops the server even when the disk never saves its last state", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        const saving = yield* Deferred.make<void>();
        let held = false;
        const scope = yield* Scope.make();
        yield* start(
          host,
          { roots: undefined, pid: 101, readSecurityKill: () => Effect.never },
          (real) => ({
            makeTempDirectory: (options) =>
              Effect.suspend(() =>
                held
                  ? Effect.andThen(Deferred.succeed(saving, undefined), Effect.never)
                  : real.makeTempDirectory(options),
              ),
          }),
        ).pipe(Scope.provide(scope));
        held = true;

        // Detached, since a server that never stops would hold this test's scope as well.
        const stopping = yield* Scope.close(scope, Exit.void).pipe(
          Effect.forkDetach({ startImmediately: true }),
        );
        yield* TestClock.withLive(Deferred.await(saving).pipe(Effect.timeout("5 seconds")));
        yield* TestClock.adjust("10 seconds");
        const stopped = yield* TestClock.withLive(
          Fiber.await(stopping).pipe(Effect.timeoutOption("5 seconds")),
        );

        assert.isTrue(Option.isSome(stopped));
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("keeps the answer an older server stores after a newer one started", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        yield* TestClock.adjust("1 second");
        const read = yield* Deferred.make<undefined>();
        const older = yield* start(host, {
          roots: undefined,
          pid: 101,
          readSecurityKill: () => Deferred.await(read),
        });
        yield* TestClock.adjust("1 second");
        yield* start(host, { roots: undefined, pid: 102, readSecurityKill: () => Effect.never });
        yield* Deferred.succeed(read, undefined);
        yield* older.summary(1);
        yield* older.sample;
        yield* TestClock.adjust("1 second");
        const { asked, readSecurityKill } = answering(undefined);
        const next = yield* start(host, { roots: undefined, pid: 103, readSecurityKill });
        yield* next.summary(1);

        assert.deepEqual(asked, [101, 102]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("does not ask again once the log named nobody", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        const { asked, readSecurityKill } = answering(undefined);
        for (const pid of [101, 102]) {
          yield* TestClock.adjust("1 second");
          yield* Effect.scoped(
            start(host, { roots: undefined, pid, readSecurityKill }).pipe(
              Effect.flatMap((recorder) => recorder.summary(1)),
            ),
          );
        }

        assert.deepEqual(asked, [100]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("replaces its state whole, so a stop cannot leave half of it", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        const unread = { roots: undefined, readSecurityKill: () => Effect.never };
        yield* start(host, { ...unread, pid: 101 });
        const before = readRun(host);
        // A second name for the same file shows what a write in place would do to it.
        const link = NodePath.join(host.root, "same-file.json");
        NodeFS.linkSync(runFile(host), link);
        yield* TestClock.adjust("1 second");
        yield* start(host, { ...unread, pid: 102 });

        assert.strictEqual(readRun(host).pid, 102);
        assert.deepEqual(JSON.parse(NodeFS.readFileSync(link, "utf8")), before);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("asks about each start of a short crash loop, and the ends of a long one", () =>
      Effect.gen(function* () {
        const asked: Array<Array<number | undefined>> = [];
        for (const crashes of [4, 14]) {
          const host = yield* makeHost;
          yield* crashedApp(host);
          for (let pid = 101; pid < 100 + crashes; pid++) {
            yield* TestClock.adjust("1 second");
            yield* start(host, { roots: undefined, pid, readSecurityKill: () => Effect.never });
          }
          yield* TestClock.adjust("1 second");
          const answers = answering(undefined);
          const recorder = yield* start(host, { roots: undefined, pid: 200, ...answers });
          yield* recorder.summary(1);
          asked.push(answers.asked);
        }

        assert.deepEqual(asked, [
          [100, 101, 102, 103],
          [100, 101, 102, 103, 104, 105, 106, 107, 108, 113],
        ]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("tells a command of the kill past more incidents than the summary holds", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        yield* TestClock.adjust("3 seconds");
        const read = yield* Deferred.make<typeof KILL>();
        const recorder = yield* start(host, {
          roots: undefined,
          pid: 101,
          readSecurityKill: () => Deferred.await(read),
        });
        for (let incident = 0; incident < 21; incident++) {
          const clients = Array.from({ length: 5 });
          for (const _ of clients) yield* recorder.connectionOpened;
          for (const _ of clients)
            yield* recorder.connectionClosed({ endedBy: "socket-close", closeCode: 1006 });
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("1 second");
        }
        yield* Deferred.succeed(read, KILL);

        assert.deepEqual(yield* recorder.securityKillSince("1970-01-01T00:00:00.000Z"), KILL);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("tells a command of the first kill after more than the summary holds", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        const store = yield* openStore(host.directory);
        const kills = Array.from({ length: 21 }, (_, index) => ({
          agent: `agent-${index}`,
          at: `1970-01-01T00:00:${10 + index}.000Z`,
        }));
        for (const securityKill of kills) {
          const { at } = securityKill;
          const record = { at, type: "server_start", reason: "crash", memory: null, securityKill };
          store.append("incidents", record, Date.parse(at));
        }
        yield* Effect.promise(store.flush);
        yield* TestClock.adjust("1 minute");
        const recorder = yield* start(host, {
          roots: undefined,
          readSecurityKill: () => Effect.undefined,
        });

        assert.deepEqual(yield* recorder.securityKillSince("1970-01-01T00:00:00.000Z"), kills[0]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("answers without the log when reading it takes too long", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* crashedApp(host);
        yield* TestClock.adjust("3 seconds");
        const recorder = yield* start(host, {
          roots: undefined,
          pid: 101,
          readSecurityKill: () => Effect.never,
        });
        const asking = yield* Effect.all([
          recorder.summary(1),
          recorder.securityKillSince("1970-01-01T00:00:00.000Z"),
        ]).pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("30 seconds");

        assert.isDefined(asking.pollUnsafe());
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect("stops asking once the log no longer holds the time of the crash", () =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* Effect.scoped(crashedApp(host));
        const { stoppedAt: _, ...killed } = readRun(host);
        write(runFile(host), JSON.stringify(killed));
        let reads = 0;
        const readSecurityKill = () =>
          Effect.suspend(() => {
            reads += 1;
            return Effect.fail(new SecurityLogUnreadError({ exitCode: 77 }));
          });
        const restart = (pid: number) =>
          Effect.scoped(
            start(host, { roots: undefined, pid, readSecurityKill }).pipe(
              Effect.flatMap((recorder) => recorder.summary(1)),
            ),
          );
        yield* restart(101);
        yield* TestClock.adjust("1 day");
        yield* restart(102);
        assert.strictEqual(reads, 2);
        yield* TestClock.adjust("2 days");
        yield* restart(103);

        assert.strictEqual(reads, 2);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );

    it.effect.each([
      ["off macOS", "win32", false],
      ["after a clean stop", "darwin", true],
    ] as const)("never reads the log %s", ([, platform, stopped]) =>
      Effect.gen(function* () {
        const host = yield* makeHost;
        yield* stopped ? Effect.scoped(crashedApp(host)) : crashedApp(host);
        let reads = 0;
        const recorder = yield* start(host, {
          roots: undefined,
          pid: 101,
          readSecurityKill: () =>
            Effect.sync(() => {
              reads += 1;
              return KILL;
            }),
        });

        assert.isUndefined((yield* recorder.summary(1)).incidents[0]?.securityKill);
        assert.strictEqual(reads, 0);
      }).pipe(Effect.provideService(HostProcess.Platform, platform)),
    );
  });
});

describe("startReason", () => {
  const previous = { pid: 1, version: "1.0.0", bootId: "a", stoppedAt: "2026-01-01T00:00:00Z" };
  const input = { previous, exit: undefined, version: "1.0.0", bootId: "a", managed: true };
  const exit = { pid: 1, code: 1, signal: null, stopRequested: false };

  it.each([
    ["unknown", { previous: undefined }],
    ["restart", {}],
    ["manual", { managed: false }],
    ["update", { version: "1.1.0" }],
    // A fatal error still runs finalizers.
    ["crash", { exit }],
    ["restart", { exit: { ...exit, stopRequested: true } }],
    ["crash", { previous: { ...previous, stoppedAt: undefined } }],
    ["host-restart", { previous: { ...previous, stoppedAt: undefined }, bootId: "b" }],
  ] as const)("is %s", (reason, change) => {
    assert.strictEqual(CrashRecorder.startReason({ ...input, ...change }), reason);
  });
});

describe("crash recorder store", () => {
  const directorySize = (directory: string) =>
    NodeFS.readdirSync(directory).reduce(
      (total, name) => total + NodeFS.statSync(NodePath.join(directory, name)).size,
      0,
    );

  it.effect("reports an unresolved write once, with the step at submission, before flush", () =>
    Effect.gen(function* () {
      const { directory } = yield* makeHost;
      let step = "cleanWorktrees";
      const reports: Array<[string, number]> = [];
      const store = yield* Effect.promise(() =>
        openCrashStore(directory, {
          captureWrite: () => {
            const submitted = step;
            return (ms) => reports.push([submitted, ms]);
          },
        }),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        // Keep the real append unresolved until this synchronous turn ends.
        store.append("samples", { index: 0 }, 1);
        step = "idle";
        vi.advanceTimersByTime(30_000);
        assert.deepEqual(reports, []);
        vi.advanceTimersByTime(1);
        assert.deepEqual(reports, [["cleanWorktrees", 30_001]]);
        vi.advanceTimersByTime(60_000);
        yield* Effect.promise(store.flush);
        assert.lengthOf(reports, 1);
        assert.equal(store.takeSlowestWriteMs(), 90_001);
      } finally {
        vi.useRealTimers();
      }
    }),
  );

  it.effect("stays under its size cap and drops records older than its age limit", () =>
    Effect.gen(function* () {
      const { directory } = yield* makeHost;
      const day = 86_400_000;
      const limits = {
        maxBytes: { samples: 3_000, events: 1_000, incidents: 1_000 },
        segmentBytes: 1_000,
        segmentMs: 3_600_000,
        maxAgeMs: 7 * day,
        maxWaitingBytes: 10_000,
      };
      const store = yield* openStore(directory, limits);
      for (let index = 0; index < 200; index++) {
        store.append("samples", { index, text: "é".repeat(100) }, index);
        store.append("events", { index }, index);
        store.append("incidents", { index }, index);
        yield* Effect.promise(store.flush);
        assert.isAtMost(directorySize(directory), 5_000);
      }
      const [newest] = yield* Effect.promise(() => store.recent("samples", 1));
      assert.deepInclude(newest, { index: 199 });

      // A restart counts what is already there, and a week later only new records remain.
      const reopened = yield* openStore(directory, limits);
      reopened.append("samples", { index: 200 }, 8 * day);
      assert.deepEqual(yield* Effect.promise(() => reopened.recent("samples", 10)), [
        { index: 200 },
      ]);
    }),
  );

  it.effect("keeps the newest records in order when the disk falls behind, and says so", () =>
    Effect.gen(function* () {
      const { directory } = yield* makeHost;
      const errors: unknown[] = [];
      const store = yield* Effect.promise(() =>
        openCrashStore(directory, {
          limits: {
            maxBytes: { samples: 10_000, events: 10_000, incidents: 10_000 },
            segmentBytes: 10_000,
            segmentMs: 3_600_000,
            maxAgeMs: 86_400_000,
            maxWaitingBytes: 3 * Buffer.byteLength('{"index":10}\n'),
          },
          onError: (error) => errors.push(error),
        }),
      );
      // No write can finish before this loop ends, as during a disk hold.
      for (let index = 10; index < 60; index++) store.append("samples", { index }, index);

      const kept = yield* Effect.promise(() => store.recent("samples", 100));
      // The first was already being written.
      assert.deepEqual(kept, [{ index: 59 }, { index: 58 }, { index: 57 }, { index: 10 }]);
      assert.isAbove(errors.length, 0);
    }),
  );
});
