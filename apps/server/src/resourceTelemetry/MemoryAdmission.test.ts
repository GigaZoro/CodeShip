import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AutomatedStartMemoryGuard, type MemoryShortage } from "@t3tools/contracts/hostMemory";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerSettings from "../serverSettings.ts";
import { parseVmStat } from "./HostResources.ts";
import {
  admitRepairMemoryStart,
  describeMemoryShortage,
  hasRepairMemoryExemption,
  holdShortage,
  isActiveAdmittedRepairRun,
  isActiveRepairThread,
  isBelowMemoryHardFloor,
  isRepairCapExemption,
  makeRepairStartGate,
  MemoryAdmission,
  type MemorySample,
  MemorySample as MemorySampleSchema,
  layerFromSample,
  memoryShortage,
  parseProcessListLargestHolder,
  parseTopLargestHolder,
  SAMPLE_SCRIPT,
  SHORTAGE_RECHECK_MS,
} from "./MemoryAdmission.ts";

const GIB = 1024 ** 3;
const TOTAL_24_GIB = 24 * GIB;
const defaultGuard = Schema.decodeSync(AutomatedStartMemoryGuard)({});
const decodeSampleJson = Schema.decodeUnknownSync(Schema.fromJsonString(MemorySampleSchema));

const vmStat = (pages: {
  readonly free: number;
  readonly active: number;
  readonly inactive: number;
  readonly speculative: number;
  readonly wired: number;
  readonly fileBacked: number;
  readonly anonymous: number;
  readonly compressor: number;
}) => `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                 ${pages.free}.
Pages active:                            ${pages.active}.
Pages inactive:                          ${pages.inactive}.
Pages speculative:                         ${pages.speculative}.
Pages throttled:                              0.
Pages wired down:                        ${pages.wired}.
Pages purgeable:                              0.
"Translation faults":                 912843021.
Pages copy-on-write:                   41239012.
Pages zero filled:                    401293812.
Pages reactivated:                     91238123.
Pages purged:                           1238123.
File-backed pages:                         ${pages.fileBacked}.
Anonymous pages:                         ${pages.anonymous}.
Pages stored in compressor:             2412931.
Pages occupied by compressor:            ${pages.compressor}.
Decompressions:                        81239123.
Compressions:                          91238123.
Pageins:                               12381238.
Pageouts:                                 12381.
Swapins:                                      0.
Swapouts:                                     0.
`;

/** MacBook-Pro-Andrii at the 2026-11-13 09:55Z kernel panic. */
const panicSample: MemorySample = {
  platform: "darwin",
  totalBytes: TOTAL_24_GIB,
  freeBytes: 908 * 16384,
  vmStat: vmStat({
    free: 908,
    active: 222691,
    inactive: 219336,
    speculative: 3354,
    wired: 208782,
    fileBacked: 9252,
    anonymous: 436129,
    compressor: 873905,
  }),
  pressureLevel: "1\n",
};

/** The same machine on a normal day ("i use only 7 gb of ram"); free, active and inactive are filler. */
const normalDaySample: MemorySample = {
  platform: "darwin",
  totalBytes: TOTAL_24_GIB,
  freeBytes: 20000 * 16384,
  vmStat: vmStat({
    free: 20000,
    active: 300000,
    inactive: 280000,
    speculative: 2000,
    wired: 235930,
    fileBacked: 120000,
    anonymous: 465306,
    compressor: 484966,
  }),
  pressureLevel: "1\n",
};

const linuxSample = (memAvailableKiB: number): MemorySample => ({
  platform: "linux",
  totalBytes: 8 * GIB,
  freeBytes: 64 * 1024 ** 2,
  meminfo: `MemTotal:        8388608 kB\nMemFree:           65536 kB\nMemAvailable:    ${memAvailableKiB} kB\n`,
});

describe("memoryShortage", () => {
  it("refuses at the panic reading, which macOS still called normal pressure", () => {
    assert.deepStrictEqual(memoryShortage(panicSample, defaultGuard), {
      kind: "compressor",
      totalBytes: TOTAL_24_GIB,
      compressorBytes: 873905 * 16384,
      compressorShareLimit: 0.35,
      pressure: "normal",
    });
  });

  it("admits the normal 7 GB day, where compressed memory is not counted as used", () => {
    assert.strictEqual(memoryShortage(normalDaySample, defaultGuard), null);
  });

  it("refuses at warn or critical pressure even when the compressor share is low", () => {
    for (const [level, pressure] of [
      ["2", "warn"],
      ["4", "critical"],
    ] as const) {
      const shortage = memoryShortage({ ...normalDaySample, pressureLevel: level }, defaultGuard);
      assert.strictEqual(shortage?.kind === "compressor" ? shortage.pressure : null, pressure);
    }
  });

  it("refuses at critical pressure when vm_stat cannot be read", () => {
    assert.deepStrictEqual(
      memoryShortage({ ...normalDaySample, vmStat: undefined, pressureLevel: "4\n" }, defaultGuard),
      { kind: "pressure", totalBytes: TOTAL_24_GIB, pressure: "critical" },
    );
  });

  it("refuses on Linux when MemAvailable is under the reserve, and admits above it", () => {
    assert.deepStrictEqual(memoryShortage(linuxSample(1024 * 1024), defaultGuard), {
      kind: "available",
      totalBytes: 8 * GIB,
      availableBytes: GIB,
      reserveBytes: 2 * GIB,
    });
    assert.strictEqual(memoryShortage(linuxSample(3 * 1024 * 1024), defaultGuard), null);
  });

  it("judges other platforms by free memory", () => {
    const windows: MemorySample = { platform: "win32", totalBytes: 16 * GIB, freeBytes: GIB };
    assert.strictEqual(memoryShortage(windows, defaultGuard)?.kind, "available");
  });

  it("never refuses when it cannot tell, or when the guard is off", () => {
    assert.strictEqual(memoryShortage({ ...panicSample, vmStat: "garbage" }, defaultGuard), null);
    assert.strictEqual(memoryShortage({ ...panicSample, vmStat: undefined }, defaultGuard), null);
    // 64 MiB free, but without MemAvailable the reclaimable cache is unknown.
    assert.strictEqual(
      memoryShortage({ ...linuxSample(0), meminfo: "MemTotal: 8388608 kB\n" }, defaultGuard),
      null,
    );
    assert.strictEqual(memoryShortage(panicSample, { ...defaultGuard, enabled: false }), null);
  });
});

describe("describeMemoryShortage", () => {
  it("names the reading and the limit it crossed", () => {
    const panic = memoryShortage(panicSample, defaultGuard);
    const warn = memoryShortage({ ...normalDaySample, pressureLevel: "2" }, defaultGuard);
    const linux = memoryShortage(linuxSample(1024 * 1024), defaultGuard);
    const pressureOnly = memoryShortage(
      { ...normalDaySample, vmStat: undefined, pressureLevel: "2" },
      defaultGuard,
    );
    assert.deepStrictEqual(
      [panic, warn, linux, pressureOnly].map((shortage) =>
        shortage === null ? null : describeMemoryShortage(shortage),
      ),
      [
        "the memory compressor occupies 13.3 GiB, 0.56 of 24 GiB (the limit is 0.35)",
        "memory pressure is warn, and the memory compressor occupies 7.4 GiB, 0.31 of 24 GiB (the limit is 0.35)",
        "1 GiB of 8 GiB is available, under the 2 GiB reserve",
        "memory pressure is warn",
      ],
    );
  });

  it("separates the ordinary reserve from the hard floor that blocks even repair work", () => {
    const panic = memoryShortage(panicSample, defaultGuard)!;
    const warn = memoryShortage({ ...normalDaySample, pressureLevel: "2" }, defaultGuard)!;
    const critical = memoryShortage({ ...normalDaySample, pressureLevel: "4" }, defaultGuard)!;
    const moderateCompressor = {
      kind: "compressor" as const,
      totalBytes: TOTAL_24_GIB,
      compressorBytes: 10 * GIB,
      compressorShareLimit: 0.35,
      pressure: "normal" as const,
    };
    const atCompressorFloor = {
      kind: "compressor" as const,
      totalBytes: TOTAL_24_GIB,
      compressorBytes: 12 * GIB,
      compressorShareLimit: 0.35,
      pressure: "normal" as const,
    };
    const pressureWarnOnly = memoryShortage(
      { ...normalDaySample, vmStat: undefined, pressureLevel: "2" },
      defaultGuard,
    )!;
    const pressureCriticalOnly = memoryShortage(
      { ...normalDaySample, vmStat: undefined, pressureLevel: "4" },
      defaultGuard,
    )!;
    const linuxBetween = memoryShortage(linuxSample(1024 * 1024), defaultGuard)!;
    const linuxAtFloor = memoryShortage(linuxSample(512 * 1024), defaultGuard)!;
    const linuxBelowFloor = memoryShortage(linuxSample(256 * 1024), defaultGuard)!;

    assert.strictEqual(isBelowMemoryHardFloor(warn), false);
    assert.strictEqual(isBelowMemoryHardFloor(moderateCompressor), false);
    assert.strictEqual(isBelowMemoryHardFloor(pressureWarnOnly), false);
    assert.strictEqual(isBelowMemoryHardFloor(linuxBetween), false);
    assert.strictEqual(isBelowMemoryHardFloor(linuxAtFloor), false);

    assert.strictEqual(isBelowMemoryHardFloor(panic), true);
    assert.strictEqual(isBelowMemoryHardFloor(atCompressorFloor), true);
    assert.strictEqual(isBelowMemoryHardFloor(critical), true);
    assert.strictEqual(isBelowMemoryHardFloor(pressureCriticalOnly), true);
    assert.strictEqual(isBelowMemoryHardFloor(linuxBelowFloor), true);
  });

  it("enforces fixed hard-floor thresholds regardless of adjustable reserve settings", () => {
    const linux384MiB = linuxSample(384 * 1024);
    for (const reserveGiB of [0.5, 0.25, 0] as const) {
      const shortage = memoryShortage(linux384MiB, { ...defaultGuard, reserveGiB });
      assert.strictEqual(shortage?.kind, "available");
      assert.strictEqual(shortage !== null && isBelowMemoryHardFloor(shortage), true);
    }

    // 52% of 24 GiB = 817,889 16 KiB pages.
    const mac52Percent: MemorySample = {
      ...normalDaySample,
      vmStat: vmStat({
        free: 20000,
        active: 300000,
        inactive: 280000,
        speculative: 2000,
        wired: 235930,
        fileBacked: 120000,
        anonymous: 465306,
        compressor: 817889,
      }),
    };
    for (const compressorShare of [0.4, 0.6, 0.8] as const) {
      const shortage = memoryShortage(mac52Percent, { ...defaultGuard, compressorShare });
      assert.strictEqual(shortage?.kind, "compressor");
      assert.strictEqual(shortage !== null && isBelowMemoryHardFloor(shortage), true);
    }

    // Adjustable compressor share still works below the fixed 50% hard floor (42% < 45%).
    const mac42Percent: MemorySample = {
      ...normalDaySample,
      vmStat: vmStat({
        free: 20000,
        active: 300000,
        inactive: 280000,
        speculative: 2000,
        wired: 235930,
        fileBacked: 120000,
        anonymous: 465306,
        compressor: 660603,
      }),
    };
    assert.strictEqual(
      memoryShortage(mac42Percent, { ...defaultGuard, compressorShare: 0.45 }),
      null,
    );
    const mac42AtDefault = memoryShortage(mac42Percent, defaultGuard);
    assert.strictEqual(mac42AtDefault?.kind, "compressor");
    assert.strictEqual(mac42AtDefault !== null && isBelowMemoryHardFloor(mac42AtDefault), false);
  });
});

describe("largest memory holder", () => {
  // `top -l 1 -o mem -n 3 -stats pid,mem,command` on the starved 24 GB Mac of AB#11238.
  const starvedMacTop = `Processes: 612 total, 3 running, 609 sleeping, 3245 threads
2026/12/07 13:05:11
Load Avg: 3.12, 2.89, 2.75
PhysMem: 23G used (3251M wired, 9563M compressor), 476M unused.
VM: 274T vsize, 4881M framework vsize, 9331213(0) swapins, 10921411(0) swapouts.

PID    MEM    COMMAND
1534   2104M  Google Chrome He
282    9907M+ fseventsd
611    1288K- WindowServer
`;

  it("names macOS's largest footprint, read past the summary lines", () => {
    assert.deepStrictEqual(parseTopLargestHolder(starvedMacTop), {
      pid: 282,
      bytes: 9907 * 1024 ** 2,
      name: "fseventsd",
    });
  });

  it("reads nothing from top output without its process table", () => {
    assert.strictEqual(parseTopLargestHolder(starvedMacTop.split("\nPID")[0]!), null);
  });

  it("names the largest resident process from Linux ps, in KiB, and the Windows probe, in bytes", () => {
    assert.deepStrictEqual(
      [
        parseProcessListLargestHolder(
          "    1 13280 systemd\n  912 4194304 node\n  913     0 kworker/0:1\n",
          1024,
        ),
        parseProcessListLargestHolder("4242 2147483648 MsMpEng\r\n", 1),
        parseProcessListLargestHolder("", 1024),
      ],
      [
        { pid: 912, bytes: 4 * GIB, name: "node" },
        { pid: 4242, bytes: 2 * GIB, name: "MsMpEng" },
        null,
      ],
    );
  });
});

describe("MemoryAdmission", () => {
  it.effect("judges by the machine's own setting", () =>
    Effect.gen(function* () {
      const moderateSample: MemorySample = {
        ...normalDaySample,
        vmStat: vmStat({
          free: 20000,
          active: 300000,
          inactive: 280000,
          speculative: 2000,
          wired: 235930,
          fileBacked: 120000,
          anonymous: 465306,
          compressor: 660603, // 42% of 24 GiB: above default 35%, below fixed 50% hard floor.
        }),
      };
      const shortage = (
        sample: MemorySample,
        overrides: Parameters<typeof ServerSettings.layerTest>[0],
      ) =>
        Effect.gen(function* () {
          return yield* (yield* MemoryAdmission).shortage;
        }).pipe(
          Effect.provide(
            layerFromSample(sample).pipe(Layer.provide(ServerSettings.layerTest(overrides))),
          ),
        );
      assert.strictEqual((yield* shortage(moderateSample, {}))?.kind, "compressor");
      assert.strictEqual(
        yield* shortage(moderateSample, { automatedStartMemoryGuard: { compressorShare: 0.45 } }),
        null,
      );
      // Fixed 50% hard floor cannot be raised away by a higher compressorShare setting.
      assert.strictEqual(
        (yield* shortage(panicSample, { automatedStartMemoryGuard: { compressorShare: 0.6 } }))
          ?.kind,
        "compressor",
      );
      assert.strictEqual(
        yield* shortage(panicSample, { automatedStartMemoryGuard: { enabled: false } }),
        null,
      );
    }),
  );

  it.effect("judges a device host by the sample its script prints", () =>
    Effect.gen(function* () {
      const admission = yield* MemoryAdmission;
      const printed = (code: number, stdout: string) => () => Effect.succeed({ code, stdout });
      assert.strictEqual(
        (yield* admission.shortageOn(printed(0, JSON.stringify(panicSample))))?.kind,
        "compressor",
      );
      assert.strictEqual(yield* admission.shortageOn(printed(0, "node: not found")), null);
      assert.strictEqual(yield* admission.shortageOn(printed(127, "")), null);
    }).pipe(
      Effect.provide(
        layerFromSample(normalDaySample).pipe(Layer.provide(ServerSettings.layerTest())),
      ),
    ),
  );

  it.effect(
    "repair start gate retains bound holders fail-closed on lookup failures and tracks healthy-memory repairs",
    () =>
      Effect.gen(function* () {
        const gate = yield* makeRepairStartGate;
        const mode = yield* Ref.make<"active" | "fail" | "die" | "inactive">("active");
        const check = () =>
          Ref.get(mode).pipe(
            Effect.flatMap((state) =>
              state === "fail"
                ? Effect.fail("projection offline")
                : state === "die"
                  ? Effect.die(new Error("unexpected projection defect"))
                  : Effect.succeed(state === "active"),
            ),
          );

        const claim1 = yield* gate.claimRepairStart({ isStillActive: check });
        assert.strictEqual(claim1.admitted, true);
        assert.strictEqual(yield* gate.isRepairBusy, true);
        yield* claim1.bind("thread:repair-1");

        // Typed error on liveness lookup must retain the holder fail-closed.
        yield* Ref.set(mode, "fail");
        assert.strictEqual(yield* gate.isRepairBusy, true);
        assert.strictEqual((yield* gate.claimRepairStart()).admitted, false);

        // Untyped defect on liveness lookup must also retain the holder fail-closed.
        yield* Ref.set(mode, "die");
        assert.strictEqual(yield* gate.isRepairBusy, true);
        assert.strictEqual((yield* gate.claimRepairStart()).admitted, false);

        // Once lookup confirms inactivity, the slot opens again.
        yield* Ref.set(mode, "inactive");
        assert.strictEqual(yield* gate.isRepairBusy, false);
        const claim2 = yield* gate.claimRepairStart();
        assert.strictEqual(claim2.admitted, true);
        yield* claim2.release;

        // Healthy-memory repairs tracked via trackActiveRepair keep busy until every tracked repair finishes.
        const activeA = yield* Ref.make(true);
        const activeB = yield* Ref.make(true);
        yield* gate.trackActiveRepair("thread:healthy-a", () => Ref.get(activeA));
        yield* gate.trackActiveRepair("thread:healthy-b", () => Ref.get(activeB));
        assert.strictEqual(yield* gate.isRepairBusy, true);
        yield* Ref.set(activeA, false);
        assert.strictEqual(yield* gate.isRepairBusy, true);
        assert.strictEqual((yield* gate.claimRepairStart()).admitted, false);
        yield* Ref.set(activeB, false);
        assert.strictEqual(yield* gate.isRepairBusy, false);
        const claim3 = yield* gate.claimRepairStart();
        assert.strictEqual(claim3.admitted, true);
        yield* claim3.release;

        // Healthy-memory in-flight start blocks concurrent low-memory claims, excludes only itself in
        // isOtherRepairBusy, upgrades when solo, and refuses upgrade when another repair is in flight.
        const healthy1 = yield* gate.trackRepairStart();
        assert.strictEqual(yield* gate.isRepairBusy, true);
        assert.strictEqual(yield* healthy1.isOtherRepairBusy!, false);
        assert.strictEqual((yield* gate.claimRepairStart()).admitted, false);

        const healthy2 = yield* gate.trackRepairStart();
        assert.strictEqual(yield* healthy1.isOtherRepairBusy!, true);
        assert.strictEqual(yield* healthy1.upgrade!(), false);
        yield* healthy2.release;
        assert.strictEqual(yield* healthy1.isOtherRepairBusy!, false);
        assert.strictEqual(yield* healthy1.upgrade!(), true);
        // Once upgraded to exclusive, another claim is still refused until released.
        assert.strictEqual((yield* gate.claimRepairStart()).admitted, false);
        yield* healthy1.release;
        assert.strictEqual(yield* gate.isRepairBusy, false);
      }),
  );

  it.effect(
    "classifies repair exemptions, checks thread liveness fail-closed, and enforces centralized repair memory admission",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(isRepairCapExemption("broken_main"), true);
        assert.strictEqual(isRepairCapExemption("incident"), true);
        assert.strictEqual(isRepairCapExemption("drain"), false);
        assert.strictEqual(isRepairCapExemption("user_requested"), false);
        assert.strictEqual(isRepairCapExemption(null), false);
        assert.strictEqual(isRepairCapExemption(undefined), false);

        assert.strictEqual(hasRepairMemoryExemption({ repairMemoryExemption: true }), true);
        assert.strictEqual(hasRepairMemoryExemption({ capExemption: "incident" }), true);
        assert.strictEqual(hasRepairMemoryExemption({ capExemption: "broken_main" }), true);
        assert.strictEqual(hasRepairMemoryExemption({ repoCapBypass: "incident" }), true);
        assert.strictEqual(hasRepairMemoryExemption({ capExemption: "drain" }), false);
        assert.strictEqual(hasRepairMemoryExemption({ repoCapBypass: "user_requested" }), false);
        assert.strictEqual(hasRepairMemoryExemption({}), false);

        const threadId = ThreadId.make("thread:repair-liveness");
        const runId = RunId.make("run:repair-liveness");
        const now = DateTime.makeUnsafe(1_700_000_000_000);
        const runOf = (
          status: OrchestrationV2Run["status"],
          memoryAdmission?: OrchestrationV2Run["memoryAdmission"],
        ): Pick<OrchestrationV2Run, "status" | "memoryAdmission"> => ({
          status,
          ...(memoryAdmission === undefined ? {} : { memoryAdmission }),
        });

        // Admitted runs stay active until they requeue (clearing admittedAt) or end.
        assert.strictEqual(
          yield* isActiveAdmittedRepairRun(
            () => Effect.succeed(runOf("preparing", { waitingSince: now, admittedAt: now })),
            threadId,
            runId,
          ),
          true,
        );
        assert.strictEqual(
          yield* isActiveAdmittedRepairRun(
            () => Effect.succeed(runOf("running", { waitingSince: now, admittedAt: now })),
            threadId,
            runId,
          ),
          true,
        );
        assert.strictEqual(
          yield* isActiveAdmittedRepairRun(
            () => Effect.succeed(runOf("preparing", { waitingSince: now, diskFull: true })),
            threadId,
            runId,
          ),
          false,
        );
        assert.strictEqual(
          yield* isActiveAdmittedRepairRun(
            () => Effect.succeed(runOf("starting", { waitingSince: now })),
            threadId,
            runId,
          ),
          false,
        );
        assert.strictEqual(
          yield* isActiveAdmittedRepairRun(() => Effect.succeed(runOf("queued")), threadId, runId),
          false,
        );
        assert.strictEqual(
          yield* isActiveAdmittedRepairRun(
            () => Effect.succeed(runOf("cancelled")),
            threadId,
            runId,
          ),
          false,
        );
        assert.strictEqual(
          yield* isActiveAdmittedRepairRun(() => Effect.undefined, threadId, runId),
          false,
        );

        const warnings: Array<string> = [];
        const captureWarnings = Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(JSON.stringify(message));
            }),
          ],
          { mergeWithExisting: false },
        );

        const shellOf = (
          status: OrchestrationV2ThreadShell["status"],
          activeRunId: string | null,
        ) => ({ status, activeRunId }) as unknown as OrchestrationV2ThreadShell;
        yield* Effect.gen(function* () {
          assert.strictEqual(
            yield* isActiveRepairThread(
              () => Effect.succeed(shellOf("running", "run:1")),
              threadId,
            ),
            true,
          );
          assert.strictEqual(
            yield* isActiveRepairThread(() => Effect.succeed(shellOf("queued", null)), threadId),
            true,
          );
          assert.strictEqual(
            yield* isActiveRepairThread(() => Effect.succeed(shellOf("completed", null)), threadId),
            false,
          );
          assert.strictEqual(
            yield* isActiveRepairThread(() => Effect.succeed(null), threadId),
            false,
          );
          assert.strictEqual(
            yield* isActiveRepairThread(() => Effect.fail("db busy"), threadId),
            true,
          );
          assert.strictEqual(
            yield* isActiveRepairThread(() => Effect.die(new Error("defect")), threadId),
            true,
          );
          assert.strictEqual(
            yield* isActiveAdmittedRepairRun(
              () => Effect.fail("run lookup failed"),
              threadId,
              runId,
            ),
            true,
          );
          assert.strictEqual(
            yield* isActiveAdmittedRepairRun(
              () => Effect.die(new Error("run lookup defect")),
              threadId,
              runId,
            ),
            true,
          );
          // Gate-level fallback logs once when a raw caller check fails, and does not double-log
          // when isActiveAdmittedRepairRun already handled and logged the error.
          const loggedGate = yield* makeRepairStartGate;
          yield* loggedGate.trackActiveRepair("raw:holder", () => Effect.fail("raw boom"));
          assert.strictEqual(yield* loggedGate.isRepairBusy, true);
          const handledGate = yield* makeRepairStartGate;
          yield* handledGate.trackActiveRepair(runId, () =>
            isActiveAdmittedRepairRun(() => Effect.fail("once only"), threadId, runId),
          );
          assert.strictEqual(yield* handledGate.isRepairBusy, true);
        }).pipe(Effect.provide(captureWarnings));
        assert.strictEqual(
          warnings.filter((entry) =>
            entry.includes("resource-telemetry.memory-admission.repair-liveness-check-failed"),
          ).length,
          6,
        );

        // holdShortage.refresh clears a cached shortage immediately on healthy recovery.
        const reserveShortage = memoryShortage(linuxSample(1024 * 1024), defaultGuard)!;
        const sampleRef = yield* Ref.make<MemoryShortage | null>(reserveShortage);
        let reads = 0;
        const held = holdShortage(
          Effect.suspend(() => {
            reads++;
            return Ref.get(sampleRef);
          }),
        );
        assert.deepStrictEqual((yield* held(1_000))?.shortage, reserveShortage);
        assert.strictEqual(reads, 1);
        yield* Ref.set(sampleRef, null);
        // Unrefreshed read within recheckMs serves cached shortage without probing.
        assert.deepStrictEqual(
          (yield* held(1_000 + SHORTAGE_RECHECK_MS - 1))?.shortage,
          reserveShortage,
        );
        assert.strictEqual(reads, 1);
        // Refresh sees recovery and clears cache immediately so the next read sees healthy.
        assert.strictEqual(yield* held.refresh(2_000), null);
        assert.strictEqual(reads, 2);
        assert.strictEqual(yield* held(2_500), null);
        assert.strictEqual(reads, 3);

        const gate = yield* makeRepairStartGate;
        const hardFloorShortage = memoryShortage(linuxSample(256 * 1024), defaultGuard)!;
        const admission = MemoryAdmission.of({
          shortage: Effect.succeed(reserveShortage),
          shortageOn: () => Effect.succeed(reserveShortage),
          largestHolder: Effect.succeed(null),
          ...gate,
        });

        // Ordinary work is admitted when healthy (with no repair claim) and refused in reserve.
        const healthyOrdinary = yield* admitRepairMemoryStart({
          admission,
          liveShortage: null,
        });
        if (!healthyOrdinary.admitted) return assert.fail("expected healthy ordinary admission");
        assert.strictEqual(healthyOrdinary.claim, null);
        const reserveOrdinary = yield* admitRepairMemoryStart({
          admission,
          capExemption: "drain",
          liveShortage: reserveShortage,
        });
        assert.strictEqual(reserveOrdinary.admitted, false);

        // Repair work is refused below the hard floor, admitted once in reserve, and blocks a second.
        const floorRepair = yield* admitRepairMemoryStart({
          admission,
          capExemption: "broken_main",
          liveShortage: hardFloorShortage,
        });
        assert.strictEqual(floorRepair.admitted, false);

        const firstRepair = yield* admitRepairMemoryStart({
          admission,
          capExemption: "incident",
          liveShortage: reserveShortage,
        });
        if (!firstRepair.admitted || firstRepair.claim === null) {
          return assert.fail("expected first reserve repair admission with claim");
        }
        const secondRepair = yield* admitRepairMemoryStart({
          admission,
          capExemption: "broken_main",
          liveShortage: reserveShortage,
        });
        assert.strictEqual(secondRepair.admitted, false);
        yield* firstRepair.claim.release;

        // A healthy-tracked repair upgrades cleanly when memory drops into reserve while solo.
        const healthyRepair = yield* admitRepairMemoryStart({
          admission,
          capExemption: "incident",
          liveShortage: null,
        });
        if (!healthyRepair.admitted || healthyRepair.claim === null) {
          return assert.fail("expected healthy repair admission with claim");
        }
        const upgraded = yield* admitRepairMemoryStart({
          admission,
          capExemption: "incident",
          liveShortage: reserveShortage,
          existingClaim: healthyRepair.claim,
        });
        assert.strictEqual(upgraded.admitted, true);
        yield* healthyRepair.claim.release;
      }),
  );

  it.live("the device host script prints a sample of the machine it runs on", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const platform = yield* HostProcess.Platform;
      const stdout = yield* spawner.string(
        ChildProcess.make(yield* HostProcess.ExecutablePath, ["-e", SAMPLE_SCRIPT], {
          stdin: "ignore",
        }),
      );
      const sample = decodeSampleJson(stdout);
      assert.strictEqual(sample.platform, platform);
      assert.strictEqual(sample.totalBytes, NodeOS.totalmem());
      if (platform === "darwin") {
        assert.notStrictEqual(parseVmStat(sample.vmStat ?? ""), null);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
