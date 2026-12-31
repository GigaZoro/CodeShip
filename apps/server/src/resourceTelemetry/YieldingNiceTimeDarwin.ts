import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { timeoutProcess } from "@t3tools/shared/processDeadline";

import { YieldingNiceTimeUnreadable } from "./YieldingNiceTime.ts";

// lstart prints with spaces, so it comes last; `=` drops the header.
const PS_COLUMNS = "pid=,uid=,ruid=,svuid=,nice=,utime=,lstart=";
const PS_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+):([0-5]\d)\.(\d{2})\s+(\S(?:.*\S)?)\s*$/;
// ps prints CPU time in hundredths of a second.
const MS_PER_HUNDREDTH = 10;
const MAX_DARWIN_NICE = 20;

export interface DarwinProcess {
  readonly pid: string;
  /** Effective, real and saved user ids: any of them 0 can lower the nice value again. */
  readonly uids: string;
  readonly nice: number;
  readonly userMs: number;
  readonly started: string;
}

/** `ps -A -o pid=,uid=,ruid=,svuid=,nice=,utime=,lstart=` lines; null when none is recognizable. */
export function parseDarwinProcesses(text: string): ReadonlyArray<DarwinProcess> | null {
  const processes: DarwinProcess[] = [];
  for (const line of text.split("\n")) {
    const match = PS_LINE.exec(line);
    if (match === null) continue;
    const [, pid, uid, ruid, svuid, nice, minutes, seconds, hundredths, started] = match;
    processes.push({
      pid: pid!,
      uids: `${uid} ${ruid} ${svuid}`,
      nice: Number(nice),
      userMs:
        (Number(minutes) * 60 + Number(seconds)) * 1000 + Number(hundredths) * MS_PER_HUNDREDTH,
      started: started!,
    });
  }
  return processes.length === 0 ? null : processes;
}

const keyOf = ({ pid, started }: DarwinProcess) => `${pid} ${started}`;

/**
 * Whether the process can only yield to a command at `commandNice` for the whole sample: lower
 * priority, and without a root id, the only one Darwin lets lower a nice value. A thread that sets
 * its own QoS class is scheduled at that class's priority whatever its process's nice value, and
 * ps shows no QoS, so a niced process doing its work on QoS threads still counts as yielding.
 */
const yieldsThroughout = (before: DarwinProcess, after: DarwinProcess, commandNice: number) =>
  before.nice > commandNice &&
  after.nice === before.nice &&
  after.uids === before.uids &&
  !before.uids.split(" ").includes("0");

/**
 * macOS counts niced time as user time, so the host counters cannot tell it apart; ps can, per
 * process. Darwin keeps one nice value per process, which its threads share.
 */
export const startYieldingNiceSampleDarwin = Effect.fn("YieldingNiceTimeDarwin.start")(function* (
  commandNice: number,
  readProcesses: Effect.Effect<string, YieldingNiceTimeUnreadable>,
): Effect.fn.Return<
  { readonly elapsed: Effect.Effect<number, YieldingNiceTimeUnreadable> },
  YieldingNiceTimeUnreadable
> {
  if (commandNice >= MAX_DARWIN_NICE) return { elapsed: Effect.succeed(0) };
  const read = readProcesses.pipe(
    Effect.flatMap((text) => {
      const processes = parseDarwinProcesses(text);
      return processes === null
        ? Effect.fail(new YieldingNiceTimeUnreadable({ cause: "ps printed no process line" }))
        : Effect.succeed(processes);
    }),
  );
  const baseline = new Map((yield* read).map((process) => [keyOf(process), process]));
  const elapsed = read.pipe(
    Effect.map((processes) => {
      let ms = 0;
      for (const after of processes) {
        const before = baseline.get(keyOf(after));
        if (before === undefined || !yieldsThroughout(before, after, commandNice)) continue;
        // The independently rounded readings can overstate the difference by one hundredth.
        ms += Math.max(0, after.userMs - before.userMs - MS_PER_HUNDREDTH);
      }
      return ms;
    }),
    Effect.withSpan("YieldingNiceTimeDarwin.elapsed"),
  );
  return { elapsed };
});

/** This Mac's process list as `parseDarwinProcesses` reads it. */
export const readDarwinProcesses = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return spawner
    .string(
      ChildProcess.make("/bin/ps", ["-A", "-o", PS_COLUMNS], {
        stdin: "ignore",
        stderr: "ignore",
        env: { LC_ALL: "C" },
        extendEnv: true,
        forceKillAfter: "1 second",
      }),
    )
    .pipe(
      timeoutProcess("5 seconds"),
      Effect.mapError((cause) => new YieldingNiceTimeUnreadable({ cause })),
    );
});
