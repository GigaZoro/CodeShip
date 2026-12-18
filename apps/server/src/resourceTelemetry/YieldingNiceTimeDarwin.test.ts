import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { type CpuTimes, describeCpuSaturation, make } from "./CpuAdmission.ts";
import { YieldingNiceTimeUnreadable } from "./YieldingNiceTime.ts";
import { parseDarwinProcesses, startYieldingNiceSampleDarwin } from "./YieldingNiceTimeDarwin.ts";

interface PsProcess {
  readonly pid: number;
  readonly nice: number;
  /** User CPU time in hundredths of a second. */
  readonly hundredths: number;
  readonly uid?: number;
  readonly ruid?: number;
  readonly svuid?: number;
  readonly started?: string;
}

const utime = (hundredths: number) => {
  const seconds = Math.floor(hundredths / 100);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.${String(hundredths % 100).padStart(2, "0")}`;
};

/** A line as macOS `ps -A -o pid=,uid=,ruid=,svuid=,nice=,utime=,lstart=` prints it. */
const psLine = ({
  pid,
  nice,
  hundredths,
  uid = 501,
  ruid = uid,
  svuid = uid,
  started = "Wed Dec 16 23:50:00 2026",
}: PsProcess) =>
  [
    String(pid).padStart(5),
    String(uid).padStart(5),
    String(ruid).padStart(5),
    String(svuid).padStart(5),
    String(nice).padStart(4),
    utime(hundredths).padStart(9),
    started,
  ].join(" ");

const psOutput = (processes: ReadonlyArray<PsProcess>) => `${processes.map(psLine).join("\n")}\n`;

/** Reads `outputs` in turn, as two runs of ps would print them. */
const psRuns = (outputs: ReadonlyArray<string>) => {
  let next = 0;
  return Effect.sync(() => outputs[Math.min(next++, outputs.length - 1)]!);
};

const elapsedBetween = (
  before: ReadonlyArray<PsProcess>,
  after: ReadonlyArray<PsProcess>,
  commandNice = 10,
) =>
  Effect.gen(function* () {
    const { elapsed } = yield* startYieldingNiceSampleDarwin(
      commandNice,
      psRuns([psOutput(before), psOutput(after)]),
    );
    return yield* elapsed;
  });

describe("parseDarwinProcesses", () => {
  it("reads each process's ids, nice value, user CPU time and start", () => {
    const processes = parseDarwinProcesses(
      [
        "    1     0     0     0   0   0:42.07 Mon Dec 14 09:00:01 2026",
        "  512   501   501   501  19  75:12.34 Wed Dec 16 23:50:00 2026",
        "  513   501   501   501 -20   0:00.00 Wed Dec 16 23:50:00 2026",
      ].join("\n"),
    );
    assert.deepStrictEqual(processes, [
      { pid: "1", uids: "0 0 0", nice: 0, userMs: 42_070, started: "Mon Dec 14 09:00:01 2026" },
      {
        pid: "512",
        uids: "501 501 501",
        nice: 19,
        userMs: (75 * 60 + 12) * 1000 + 340,
        started: "Wed Dec 16 23:50:00 2026",
      },
      {
        pid: "513",
        uids: "501 501 501",
        nice: -20,
        userMs: 0,
        started: "Wed Dec 16 23:50:00 2026",
      },
    ]);
  });

  it("skips lines in another format, and finds nothing in output without a process line", () => {
    assert.strictEqual(
      parseDarwinProcesses(
        [
          "  PID   UID  RUID SVUID NI     UTIME STARTED",
          "  512   501   501   501  19  00:01:02 Wed Dec 16 23:50:00 2026",
          "  514   501   501   501  19   0:01.02 Wed Dec 16 23:50:00 2026",
        ].join("\n"),
      )?.length,
      1,
    );
    assert.isNull(parseDarwinProcesses(""));
    assert.isNull(parseDarwinProcesses("ps: illegal keyword\n"));
  });
});

describe("startYieldingNiceSampleDarwin", () => {
  it.effect("adds up the user time of processes niced below the command, less rounding", () =>
    Effect.gen(function* () {
      const elapsed = yield* elapsedBetween(
        [
          { pid: 600, nice: 19, hundredths: 1200 },
          { pid: 601, nice: 11, hundredths: 50 },
        ],
        [
          { pid: 600, nice: 19, hundredths: 1242 },
          { pid: 601, nice: 11, hundredths: 51 },
        ],
      );
      // 420 ms and 10 ms, each less the 10 ms two rounded readings can overstate.
      assert.strictEqual(elapsed, 410);
    }),
  );

  it.effect("counts none of the time of work at or above the command's priority", () =>
    Effect.gen(function* () {
      const elapsed = yield* elapsedBetween(
        [
          { pid: 600, nice: 10, hundredths: 1200 },
          { pid: 601, nice: 0, hundredths: 1200 },
          { pid: 602, nice: -5, hundredths: 1200 },
        ],
        [
          { pid: 600, nice: 10, hundredths: 1250 },
          { pid: 601, nice: 0, hundredths: 1250 },
          { pid: 602, nice: -5, hundredths: 1250 },
        ],
      );
      assert.strictEqual(elapsed, 0);
    }),
  );

  it.effect("counts none of the time of a process with a root id, which can lower its nice", () =>
    Effect.gen(function* () {
      const root = [
        { uid: 0, ruid: 0, svuid: 0 },
        { uid: 501, ruid: 0, svuid: 501 },
        { uid: 501, ruid: 501, svuid: 0 },
      ];
      const elapsed = yield* elapsedBetween(
        root.map((ids, index) => ({ pid: 600 + index, nice: 19, hundredths: 1200, ...ids })),
        root.map((ids, index) => ({ pid: 600 + index, nice: 19, hundredths: 1250, ...ids })),
      );
      assert.strictEqual(elapsed, 0);
    }),
  );

  it.effect(
    "counts none of the time of a process whose owner, priority or identity changed meanwhile",
    () =>
      Effect.gen(function* () {
        const elapsed = yield* elapsedBetween(
          [
            { pid: 600, nice: 19, hundredths: 1200 },
            { pid: 601, nice: 19, hundredths: 1200 },
            { pid: 602, nice: 19, hundredths: 1200 },
            { pid: 603, nice: 19, hundredths: 1200, started: "Wed Dec 16 23:50:00 2026" },
          ],
          [
            // A setuid program ran, it was reniced, and the pid went to another process.
            { pid: 600, nice: 19, hundredths: 1250, uid: 0 },
            { pid: 601, nice: 5, hundredths: 1250 },
            { pid: 603, nice: 19, hundredths: 1250, started: "Thu Dec 17 00:10:42 2026" },
          ],
        );
        assert.strictEqual(elapsed, 0);
      }),
  );

  it.effect("counts nothing when the command itself runs at the lowest priority", () =>
    Effect.gen(function* () {
      const elapsed = yield* elapsedBetween(
        [{ pid: 600, nice: 20, hundredths: 1200 }],
        [{ pid: 600, nice: 20, hundredths: 1250 }],
        20,
      );
      assert.strictEqual(elapsed, 0);
    }),
  );

  it.effect("fails when ps prints no process line, so the time stays busy", () =>
    Effect.gen(function* () {
      const failure = yield* startYieldingNiceSampleDarwin(
        10,
        psRuns(["ps: illegal keyword\n"]),
      ).pipe(Effect.flip);
      assert.instanceOf(failure, YieldingNiceTimeUnreadable);
      const { elapsed } = yield* startYieldingNiceSampleDarwin(
        10,
        psRuns([psOutput([{ pid: 600, nice: 19, hundredths: 1200 }]), ""]),
      );
      assert.instanceOf(yield* Effect.flip(elapsed), YieldingNiceTimeUnreadable);
    }),
  );
});

/**
 * The reading behind AB#13316 on a 12-core Mac: in 500 ms, user 5210, sys 770, idle 0 and nice 0
 * across the cores, which macOS reports however niced the work is.
 */
const INCIDENT_WINDOW = Array.from({ length: 12 }, (_, core) => {
  const user = core < 10 ? 435 : 430;
  const sys = core < 10 ? 65 : 60;
  return { idle: 0, nice: 0, user, total: user + sys };
});

/** The incident's counters, cumulative: each read is one more window. */
const incidentCpus = () => {
  let windows = 0;
  return Effect.sync((): ReadonlyArray<CpuTimes> => {
    const passed = windows++;
    return INCIDENT_WINDOW.map((core) => ({
      idle: core.idle * passed,
      nice: core.nice * passed,
      user: core.user * passed,
      total: core.total * passed,
    }));
  });
};

/** A process that uses `perRun` hundredths of a second of user time between two ps runs. */
interface Busy extends Omit<PsProcess, "hundredths"> {
  readonly perRun: number;
}

/** ps runs in turn, each one window further along for every process in `load`. */
const psOverTime = (load: ReadonlyArray<Busy>) => {
  let runs = 0;
  return Effect.sync(() => {
    const run = runs++;
    return psOutput(
      load.map(({ perRun, ...process }) => ({ ...process, hundredths: 1200 + perRun * run })),
    );
  });
};

const workers = (count: number, nice: number, perRun = 42, firstPid = 600) =>
  Array.from({ length: count }, (_, index) => ({ pid: firstPid + index, nice, perRun }));

const macAdmission = (load: ReadonlyArray<Busy>) => {
  const ps = psOverTime(load);
  return make(incidentCpus(), {
    yielding: { within: "user", start: startYieldingNiceSampleDarwin(10, ps) },
  });
};

const readOnce = (admission: Effect.Success<ReturnType<typeof make>>) =>
  Effect.gen(function* () {
    const read = yield* admission.saturation.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(read);
  });

describe("CPU admission on the macOS reading", () => {
  it.effect("admits commands reading after reading while niced work fills every core", () =>
    Effect.gen(function* () {
      // The host counters alone read the incident's load as all busy.
      assert.strictEqual((yield* readOnce(yield* make(incidentCpus())))?.busyShare, 1);
      const admission = yield* macAdmission(workers(12, 19));
      for (let reading = 0; reading < 3; reading++) {
        assert.isNull(yield* readOnce(admission));
        yield* TestClock.adjust("2 seconds");
      }
    }),
  );

  it.effect("holds commands while the same load runs at the command's priority", () =>
    Effect.gen(function* () {
      const saturation = yield* readOnce(yield* macAdmission(workers(12, 10)));
      assert.strictEqual(saturation?.busyShare, 1);
      assert.strictEqual(saturation?.excludedShare, 0);
      assert.notMatch(describeCpuSaturation(saturation!), /excluded/);
    }),
  );

  it.effect("holds commands while normal-priority work fills the cores beside niced work", () =>
    Effect.gen(function* () {
      // 12 normal workers take 4920 ms of the 5210 user ms; a niced one 180 ms, 170 after rounding.
      const saturation = yield* readOnce(
        yield* macAdmission([...workers(12, 0, 41), ...workers(1, 19, 18, 700)]),
      );
      assert.closeTo(saturation!.busyShare, (5980 - 170) / 5980, 1e-9);
      assert.match(
        describeCpuSaturation(saturation!),
        /0\.97 busy across 12 cores.*\(0\.03 excluded from the busy share as lower-priority work\)$/,
      );
    }),
  );

  it.effect("counts all the time as busy when ps cannot be read", () =>
    Effect.gen(function* () {
      const admission = yield* make(incidentCpus(), {
        yielding: {
          within: "user",
          start: startYieldingNiceSampleDarwin(10, psRuns(["ps: illegal keyword\n"])),
        },
      });
      assert.strictEqual((yield* readOnce(admission))?.busyShare, 1);
    }),
  );
});
