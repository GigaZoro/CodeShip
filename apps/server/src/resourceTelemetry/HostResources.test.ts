// @effect-diagnostics nodeBuiltinImport:off - Holds the claims' own lock file from outside.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import type * as FileLocks from "@t3tools/shared/fileLocks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { landingCheckoutsRoot } from "@t3tools/shared/machineCheckPolicy";
import { claimWorkspaceCapacity } from "@t3tools/shared/workspaceCapacity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { recordSyncDiskCalls } from "../testUtils/syncDiskCalls.ts";
import * as HostResources from "./HostResources.ts";

// An 8-CPU host; every cpus() call advances each CPU by 100 ms at `host.busy` utilization.
const host = vi.hoisted(() => ({ busy: 0, reads: 0 }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    totalmem: () => 4 * 1024 ** 3,
    cpus: () => {
      const elapsed = 100 * host.reads++;
      const times = {
        user: elapsed * host.busy,
        nice: 0,
        sys: 0,
        idle: elapsed * (1 - host.busy),
        irq: 0,
      };
      return Array.from({ length: 8 }, () => ({ model: "test", speed: 1, times }));
    },
  };
});
const fileLocks = vi.hoisted(() => ({ asked: (_file: string) => {} }));
vi.mock("@t3tools/shared/fileLocks", async (importOriginal) => {
  const actual = await importOriginal<typeof FileLocks>();
  return {
    ...actual,
    tryLockFile: (file: string, timeoutMs?: number) => {
      fileLocks.asked(file);
      return actual.tryLockFile(file, timeoutMs);
    },
  };
});
const setup = (busy = 0) => {
  host.busy = busy;
  host.reads = 0;
};

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const cgroup = "/sys/fs/cgroup/t3.slice/server.scope";
const unlimitedCgroup = {
  "/proc/self/cgroup": ["0::/t3.slice/server.scope\n"],
  "/proc/meminfo": [`MemTotal: ${4 * 1024 * 1024} kB\nMemAvailable: ${2 * 1024 * 1024} kB\n`],
  [`${cgroup}/cpu.max`]: ["max 100000\n"],
  [`${cgroup}/cpu.stat`]: ["usage_usec 5000000\n"],
  [`${cgroup}/memory.max`]: ["max\n"],
  [`${cgroup}/memory.current`]: [`${600 * MiB}\n`],
  [`${cgroup}/memory.stat`]: [`anon ${450 * MiB}\ninactive_file ${100 * MiB}\n`],
};

// Each path serves its values in order and repeats the last one.
const linuxHost = (files: Record<string, ReadonlyArray<string>>) => {
  const reads = new Map<string, number>();
  return HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            const values = files[path];
            if (!values) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              );
            }
            const index = reads.get(path) ?? 0;
            reads.set(path, index + 1);
            return Effect.succeed(values[Math.min(index, values.length - 1)]!);
          },
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        // The disk probe reads the real drive holding this temporary T3 home.
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-host-resources-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("HostResources spawned on linux")),
        ),
      ),
    ),
  );
};

const read = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.read);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

describe("HostResources.layer", () => {
  it.effect("reports the CPU quota and usage of the server's cgroup", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      // One CPU of quota, 150 ms of it used during the 200 ms sample.
      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 0.75);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["100000 100000\n"],
          [`${cgroup}/cpu.stat`]: [
            "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\n",
            "usage_usec 5150000\nuser_usec 4100000\nsystem_usec 1050000\n",
          ],
        }),
      ),
    ),
  );

  it.effect("reports memory against the server cgroup's memory.max", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, GiB);
      // 600 MiB charged, of which 100 MiB is reclaimable page cache.
      assert.strictEqual(snapshot.availableMemoryBytes, GiB - 500 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }),
      ),
    ),
  );

  it.effect("counts a busy host against an idle, quota-limited server cgroup", () =>
    Effect.gen(function* () {
      // Agents in sibling cgroups keep the host 90% busy; the server's own cgroup is idle.
      setup(0.9);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 2);
      // Only 0.8 of 8 host CPUs are free, which is 60% of the 2-CPU quota in use.
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.6, 1e-9);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
        }),
      ),
    ),
  );

  it.effect("samples the CPUs the server is pinned to by id, not by os.cpus() index", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 1);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/status": ["Name:\tnode\nCpus_allowed_list:\t4\n"],
          // CPU 1 is offline; the server's CPU 4 is saturated, everything else is idle.
          "/proc/stat": [0, 100].map((elapsed) =>
            [0, 2, 3, 4, 5, 6, 7]
              .map((id) =>
                id === 4
                  ? `cpu${id} ${elapsed} 0 0 0 0 0 0 0`
                  : `cpu${id} 0 0 0 ${elapsed} 0 0 0 0`,
              )
              .join("\n"),
          ),
        }),
      ),
    ),
  );

  it.effect("keeps host memory when the cgroup's memory.current is unreadable", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, 4 * GiB);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
          [`${cgroup}/memory.current`]: [""],
        }),
      ),
    ),
  );

  it.effect("keeps host values when the cgroup has no limits", () =>
    Effect.gen(function* () {
      setup(0.25);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 8);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("falls back to host load when the cgroup's cpu.stat is unreadable", () =>
    Effect.gen(function* () {
      setup(0.9);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 2);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.6, 1e-9);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
          [`${cgroup}/cpu.stat`]: [""],
        }),
      ),
    ),
  );
});

describe("parseDarwinSwapUsage", () => {
  it("reads total and free in the units sysctl prints", () => {
    assert.deepStrictEqual(
      HostResources.parseDarwinSwapUsage(
        "total = 2048.00M  used = 1081.25M  free = 966.75M  (encrypted)\n",
      ),
      { totalBytes: 2048 * MiB, availableBytes: Math.round(966.75 * MiB) },
    );
    assert.deepStrictEqual(
      HostResources.parseDarwinSwapUsage("total = 3.00G  used = 2.50G  free = 0.50G  (encrypted)"),
      { totalBytes: 3 * GiB, availableBytes: 0.5 * GiB },
    );
  });

  it("reports a Mac that has not swapped yet as empty swap", () => {
    assert.deepStrictEqual(
      HostResources.parseDarwinSwapUsage("total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)"),
      { totalBytes: 0, availableBytes: 0 },
    );
  });

  it("returns null when the output is missing or unrecognized", () => {
    assert.strictEqual(HostResources.parseDarwinSwapUsage(""), null);
    assert.strictEqual(HostResources.parseDarwinSwapUsage("total = 2048.00X  free = 1.00X"), null);
  });
});

describe("parseLinuxMeminfo", () => {
  it("reads available memory and swap", () => {
    const meminfo = [
      "MemTotal:       16314328 kB",
      "MemFree:         1032004 kB",
      "MemAvailable:    9876543 kB",
      "SwapCached:        12345 kB",
      "SwapTotal:       2097148 kB",
      "SwapFree:        2000000 kB",
    ].join("\n");
    assert.deepStrictEqual(HostResources.parseLinuxMeminfo(meminfo), {
      availableMemoryBytes: 9876543 * 1024,
      swap: { totalBytes: 2097148 * 1024, availableBytes: 2000000 * 1024 },
    });
  });

  it("leaves out what the kernel does not report", () => {
    assert.deepStrictEqual(HostResources.parseLinuxMeminfo("MemTotal:       16314328 kB"), {
      availableMemoryBytes: null,
      swap: null,
    });
  });
});

describe("workspace space policy", () => {
  it.effect("admits a small operation, holds unknown writes and charges a nested increase", () =>
    Effect.gen(function* () {
      let free = 11;
      const check = yield* HostResources.makeWorkspaceDiskCheck.pipe(
        Effect.provideService(HostResources.WorkspaceStatFs, async (target) => {
          if (target === "/unknown") throw new Error("unavailable");
          return {
            blocks: 100_000,
            bsize: MiB,
            bavail: free,
            volumeId: "disk",
            reservationBytes: 4 * MiB,
            rollbackBytes: 2 * MiB,
          };
        }),
      );
      assert.isNotNull(yield* check("/unknown", "/other"));
      assert.isNull(yield* check("/unknown", undefined, "existing"));
      yield* HostResources.withWorkspaceDiskReservation(
        Effect.gen(function* () {
          assert.isNull(yield* check("/common", "/one"));
          assert.isNotNull(yield* check("/common", "/one", 2));
          free = 12;
          assert.isNull(yield* check("/common", "/one", 2));
          assert.isNull(yield* check("/common", "/one"));
          assert.isNotNull(yield* HostResources.withNewWorkspaceDiskReservation(check("/other")));
        }),
      );
      assert.isNull(yield* check("/other"));
      free = 60_000;
      assert.isNotNull(yield* check("/common", "/one", 10_001));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ends work that claimed no space without waiting", () =>
    Effect.gen(function* () {
      // Every scheduled run is wrapped, most without a claim.
      const work = yield* HostResources.withWorkspaceDiskReservation(Effect.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      assert.isDefined(work.pollUnsafe());
    }),
  );

  it.effect("uses p90 of completed installs and charges a nested restore only once", () =>
    Effect.gen(function* () {
      let free = 100;
      const check = yield* HostResources.makeWorkspaceDiskCheck.pipe(
        Effect.provideService(HostResources.WorkspaceStatFs, async () => ({
          blocks: 100,
          bsize: GiB,
          bavail: free,
          rollbackBytes: 10 * GiB,
          volumeId: "disk",
        })),
      );
      for (const used of [1, 1, 1, 1, 1, 1, 1, 1, 4, 7]) {
        yield* HostResources.withWorkspaceDiskReservation(
          Effect.gen(function* () {
            assert.isNull(yield* check("/common", "/worktrees"));
            free -= used;
            yield* HostResources.recordWorkspaceInstall;
          }),
        );
      }
      free = 13;
      assert.equal((yield* check("/common", "/worktrees"))?.reservedBytes, 4 * GiB);
      free = 14;
      yield* HostResources.withWorkspaceDiskReservation(
        Effect.gen(function* () {
          assert.isNull(yield* check("/common", "/worktrees"));
          assert.isNull(
            yield* HostResources.withWorkspaceDiskReservation(check("/common", "/restore")),
          );
          const other = yield* HostResources.withNewWorkspaceDiskReservation(
            check("/common", "/other"),
          );
          assert.equal(other?.reservedBytes, 18 * GiB);
        }),
      );
      assert.isNull(yield* check("/common", "/other"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "bounds noisy whole-volume drops so unrelated disk writes cannot deadlock workspace setup",
    () =>
      Effect.gen(function* () {
        let free = 70;
        const check = yield* HostResources.makeWorkspaceDiskCheck.pipe(
          Effect.provideService(HostResources.WorkspaceStatFs, async () => ({
            blocks: 100,
            bsize: GiB,
            bavail: free,
            rollbackBytes: 50 * GiB,
            volumeId: "noisy-disk",
          })),
        );
        // Simulate an unrelated 14 GiB write landing on the same volume while one setup runs.
        yield* HostResources.withWorkspaceDiskReservation(
          Effect.gen(function* () {
            assert.isNull(yield* check("/common", "/worktrees"));
            free -= 14;
            yield* HostResources.recordWorkspaceInstall;
          }),
        );
        // With 55 GiB free above a 50 GiB rollback margin, a capped 4 GiB sample still admits new setups.
        free = 55;
        assert.isNull(yield* check("/common", "/worktrees"));
        free = 53;
        assert.equal((yield* check("/common", "/worktrees"))?.reservedBytes, 4 * GiB);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("gives a test without a disk of its own the same space on every host", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { bavail, bsize } = yield* Effect.flatMap(HostResources.WorkspaceStatFs, (read) =>
        Effect.promise(() => read(path.resolve("."))),
      );
      assert.equal(bavail * bsize, 1024 * GiB);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses live volume measurements without importing the cleanup threshold", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const folder = path.join(home, "cleanup");
      yield* fs.makeDirectory(folder);
      const read = Effect.gen(function* () {
        const probe = yield* HostResources.WorkspaceStatFs;
        return yield* Effect.promise(() => probe(home));
      }).pipe(
        Effect.provide(HostResources.layerWorkspaceStatFs),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, { XDG_STATE_HOME: home }),
      );
      const before = yield* read;
      assert.isFalse("floorBytes" in before);
      const publish = (total: number) =>
        fs.writeFileString(
          path.join(folder, "disk-reclaim.json"),
          JSON.stringify({
            after: { limit_bytes: 12 * GiB, total_bytes: total, free_bytes: -1 },
          }),
        );
      yield* publish(before.blocks * before.bsize);
      const matching = yield* read;
      assert.isFalse("floorBytes" in matching);
      assert.isAtLeast(matching.bavail, 0);
      yield* publish(before.blocks * before.bsize + 1);
      assert.isFalse("floorBytes" in (yield* read));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ignores stray non-ticket files in the capacity folder and lets existing operations pass when the ledger fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const cacheHome = path.join(home, "cache");
        const env = { XDG_CACHE_HOME: cacheHome };
        const capacityDir = path.join(landingCheckoutsRoot(home, env, "linux"), "capacity");
        yield* fs.makeDirectory(capacityDir, { recursive: true });
        yield* fs.writeFileString(path.join(capacityDir, ".DS_Store"), "finder metadata");
        yield* fs.makeDirectory(path.join(capacityDir, "stray-dir"));

        const check = yield* HostResources.makeWorkspaceDiskCheck.pipe(
          Effect.provide(HostResources.layerWorkspaceStatFs),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, env),
        );
        // Stray non-ticket entries must not block work.
        assert.isNull(yield* check(home, home));

        // Corrupt the capacity ledger path into a regular file so claimWorkspaceCapacity throws.
        yield* fs.remove(capacityDir, { recursive: true });
        yield* fs.writeFileString(capacityDir, "not a directory");
        assert.isNull(yield* check(home, home, "existing"));
        const blocked = yield* check(home, home);
        assert.equal(blocked?.unavailable, true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  const sharedLedger = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const env = { XDG_CACHE_HOME: path.join(home, "cache") };
    const folder = path.join(landingCheckoutsRoot(home, env, "linux"), "capacity");
    const provideHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, env),
      );
    const statfs = yield* provideHost(
      HostResources.WorkspaceStatFs.pipe(Effect.provide(HostResources.layerWorkspaceStatFs)),
    );
    const check = yield* HostResources.makeWorkspaceDiskCheck.pipe(
      Effect.provideService(HostResources.WorkspaceStatFs, statfs),
    );
    const { volumeId } = yield* Effect.promise(() => statfs(home));
    // What others hold on the volume, read as a claim that can never fit.
    const claimedBytes = Effect.promise(() =>
      claimWorkspaceCapacity(
        [{ id: volumeId!, freeBytes: 0, peakBytes: 1, rollbackBytes: 1 }],
        undefined,
        folder,
        new Map(),
      ),
    ).pipe(Effect.map((refusal) => refusal!.reservedBytes - 1));
    return { home, folder, check, claimedBytes };
  });

  it.effect("claims and releases shared space without disk work on the server's thread", () =>
    Effect.gen(function* () {
      const { home, check, claimedBytes } = yield* sharedLedger;
      const calls = yield* recordSyncDiskCalls(home);
      yield* HostResources.withWorkspaceDiskReservation(
        Effect.gen(function* () {
          assert.isNull(yield* check(home, home, { operation: "restore" }));
          assert.equal(yield* claimedBytes, 320 * MiB);
        }),
      );
      assert.equal(yield* claimedBytes, 0);
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves no claim behind when a reservation ends during a background check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { home, folder, check, claimedBytes } = yield* sharedLedger;
      yield* fs.makeDirectory(folder, { recursive: true });
      const gate = new NodeSqlite.DatabaseSync(path.join(folder, "gate"));
      gate.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
      const atGate = yield* Deferred.make<void>();
      fileLocks.asked = () => Deferred.doneUnsafe(atGate, Effect.void);
      const background = yield* HostResources.withWorkspaceDiskReservation(
        check(home, home, { operation: "restore" }).pipe(
          Effect.forkDetach({ startImmediately: true }),
          Effect.tap(() => Deferred.await(atGate)),
        ),
      );
      gate.close();
      assert.isNull(yield* Fiber.join(background));
      assert.equal(yield* claimedBytes, 0);
    }).pipe(
      Effect.ensuring(Effect.sync(() => (fileLocks.asked = () => {}))),
      Effect.provide(NodeServices.layer),
    ),
  );
});

describe("makeDiskSpaceReader", () => {
  it.effect(
    "measures the drive of a path that runs through a file, as of one that is missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(folder, "file"), "in the way");
        const read = HostResources.makeDiskSpaceReader();

        for (const target of ["missing/checkout", "file/checkout"])
          assert.isNotNull(yield* read(path.join(folder, target), path.dirname), target);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps local measurements available behind two stalled mounts", () =>
    Effect.gen(function* () {
      const read = HostResources.makeDiskSpaceReader((target) =>
        target === "/local"
          ? Promise.resolve({ blocks: 2, bsize: 1024, bavail: 1 })
          : new Promise(() => {}),
      );
      const mounts = yield* Effect.all([read("/a"), read("/b")], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Fiber.join(mounts), [null, null]);
      const local = yield* read("/local").pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      assert.equal((yield* Fiber.join(local))?.availableBytes, 1024);
    }),
  );

  it.effect("bounds stalled native probes across paths and readers until they really finish", () =>
    Effect.gen(function* () {
      const stalled = Promise.withResolvers<{ blocks: number; bsize: number; bavail: number }>();
      const calls: string[] = [];
      const statfs = (path: string) => {
        calls.push(path);
        return stalled.promise;
      };
      const first = HostResources.makeDiskSpaceReader(statfs);
      const other = HostResources.makeDiskSpaceReader(statfs);
      const attempts = yield* Effect.all([first("/one"), other("/two"), first("/three")], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Fiber.join(attempts), [null, null, null]);
      const later = yield* other("/four").pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      assert.isNull(yield* Fiber.join(later));
      assert.lengthOf(calls, 3);
      stalled.resolve({ blocks: 2, bsize: 1024, bavail: 1 });
      assert.equal((yield* first("/healthy"))?.availableBytes, 1024);
      assert.lengthOf(calls, 4);
    }),
  );

  it.effect("gives up on a stalled drive and reuses the stuck probe", () =>
    Effect.gen(function* () {
      let calls = 0;
      const readDisk = HostResources.makeDiskSpaceReader(() => {
        calls += 1;
        return new Promise(() => {});
      })("/t3");

      const first = yield* readDisk.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Fiber.join(first), null);

      const second = yield* readDisk.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Fiber.join(second), null);
      assert.strictEqual(calls, 1);
    }),
  );
});
