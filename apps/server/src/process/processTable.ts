import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as ProcessRunner from "../processRunner.ts";

/** A POSIX process as the table lists it. Its pid and start time tell it from a later process. */
export interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly startTimeSeconds: number;
  readonly startTimeMicros?: number;
  /** It ended and waits for its parent to collect it: nothing of it runs or takes a signal. */
  readonly zombie?: boolean;
}

const isProcessTableRow = Schema.is(
  Schema.Struct({
    pid: Schema.Int,
    ppid: Schema.Int,
    pgid: Schema.Int,
    startTimeSeconds: Schema.Int,
  }),
);

/** Parses the C-locale, UTC output of `ps -A -o pid=,ppid=,pgid=,stat=,lstart=`. */
function parseProcessTable(table: string): ReadonlyArray<ProcessTableRow> {
  return table.split("\n").flatMap((line) => {
    const [pid, ppid, pgid, state, ...started] = line.trim().split(/\s+/);
    const start = DateTime.make(started.join(" ") + " GMT");
    if (Option.isNone(start)) return [];
    const row = {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      startTimeSeconds: DateTime.toEpochSeconds(start.value),
      zombie: state?.startsWith("Z") === true,
    };
    return isProcessTableRow(row) ? [row] : [];
  });
}

/** Every POSIX process, or none when `ps` fails: a table it printed lists `ps` itself. */
export const listProcesses = (processRunner: ProcessRunner.ProcessRunner["Service"]) =>
  processRunner
    .run({
      command: "ps",
      args: ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="],
      env: { LC_ALL: "C", TZ: "UTC0" },
      timeout: "5 seconds",
    })
    .pipe(
      Effect.map((result) => (result.code === 0 ? parseProcessTable(result.stdout) : [])),
      Effect.orElseSucceed((): ReadonlyArray<ProcessTableRow> => []),
    );

export function indexProcessTable(rows: ReadonlyArray<ProcessTableRow>) {
  return {
    byPid: new Map(rows.map((row) => [row.pid, row] as const)),
    children: Map.groupBy(rows, (row) => row.ppid),
  };
}

export type ProcessTable = ReturnType<typeof indexProcessTable>;

/** What `rootPids` started, and what that started in turn, as the table's parent links show. */
export function descendantsOf(
  { children }: ProcessTable,
  rootPids: ReadonlyArray<number>,
): ReadonlyArray<ProcessTableRow> {
  const found: Array<ProcessTableRow> = [];
  const seen = new Set<number>(rootPids);
  const pending = [...rootPids];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      pending.push(child.pid);
    }
  }
  return found;
}
