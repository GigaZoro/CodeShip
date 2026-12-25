// @effect-diagnostics nodeBuiltinImport:off -- runs once a test's time limit has fired, outside any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";

import { beforeEach } from "vite-plus/test";

import * as HostProcess from "../HostProcess.ts";
import { windowsPowerShellPath } from "../windowsSystem.ts";

// Taken when the file loads: fake timers replace the clock a test sees, and a test may mock these.
const { spawnSync } = NodeChildProcess;
const now = NodePerfHooks.performance.now.bind(NodePerfHooks.performance);
const loopUse = NodePerfHooks.performance.eventLoopUtilization.bind(NodePerfHooks.performance);

const platform = HostProcess.Platform.defaultValue();
// PowerShell's cold start alone takes several seconds on a busy Windows host.
const LISTING_TIMEOUT_MS = platform === "win32" ? 30_000 : 10_000;
const LISTING_MAX_BYTES = 16 * 1024 * 1024;
// Also from the load: a test may replace PATH, which Linux needs to find `ps`.
const LISTING_ENV = { ...process.env, LC_ALL: "C" };
const MAX_CHILDREN = 25;

// Neither command reads arguments or environment values, which may hold secrets.
const [listingCommand, listingArgs] =
  platform === "win32"
    ? [
        windowsPowerShellPath(process.env),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $now = Get-Date;" +
            " Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,KernelModeTime,UserModeTime,Name -ErrorAction Stop |" +
            " Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1} {2} {3} - {4}' -f $_.ProcessId, $_.ParentProcessId," +
            " [long](($now - $_.CreationDate).TotalMilliseconds), [long](($_.KernelModeTime + $_.UserModeTime) / 10000), $_.Name }",
        ],
      ]
    : [
        // macOS starts a process for each PATH folder it looks for a bare name in, and the listing
        // can show those as children.
        platform === "darwin" ? "/bin/ps" : "ps",
        ["-A", "-o", "pid=,ppid=,etime=,time=,state=,ucomm="],
      ];

interface ListedProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly ageSeconds: number;
  readonly cpuSeconds: number;
  readonly state: string;
  readonly name: string;
}

/** `[[dd-]hh:]mm:ss[.cc]` from ps, or the whole milliseconds the Windows listing prints. */
const secondsOf = (value: string): number => {
  if (platform === "win32") return Number(value) / 1000;
  const [seconds = 0, minutes = 0, hours = 0, days = 0] = value.split(/[-:]/).map(Number).reverse();
  return seconds + 60 * (minutes + 60 * (hours + 24 * days));
};

const listedProcesses = (stdout: string): ReadonlyArray<ListedProcess> =>
  stdout.split(/\r?\n/).flatMap((line) => {
    const [, pid, ppid, age, cpu, state, name] =
      /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*\S)\s*$/.exec(line) ?? [];
    if (!pid || !ppid || !age || !cpu || !state || !name) return [];
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        ageSeconds: secondsOf(age),
        cpuSeconds: secondsOf(cpu),
        state,
        name,
      },
    ];
  });

/** Linux lists a process under its main thread's name, which Node sets to "MainThread". */
const programName = ({ pid, name }: ListedProcess): string => {
  if (platform !== "linux") return name;
  try {
    return NodePath.basename(NodeFS.readlinkSync(`/proc/${pid}/exe`));
  } catch {
    // It ended, or it is a zombie, which has no program any more.
    return name;
  }
};

const seconds = (value: number, digits = 1): string =>
  `${Number(Math.max(0, value).toFixed(digits))} s`;

const childLines = (
  processes: ReadonlyArray<ListedProcess>,
  listingPid: number,
): ReadonlyArray<string> => {
  const linesUnder = (parent: number, parentAge: number, depth: number): ReadonlyArray<string> =>
    processes.flatMap((child) => {
      if (child.ppid !== parent || child.pid === listingPid || child.pid === parent) return [];
      // Windows keeps the pid of a parent that ended, and may since have given it to this one.
      if (platform === "win32" && child.ageSeconds > parentAge) return [];
      // Windows gives every hidden console program one of these.
      if (child.name === "conhost.exe") return [];
      const state = platform === "win32" ? "" : `, state ${child.state}`;
      return [
        `${"  ".repeat(depth)}- ${programName(child)} (pid ${child.pid}): running for ${seconds(child.ageSeconds)}, CPU time ${seconds(child.cpuSeconds, 2)}${state}`,
        ...linesUnder(child.pid, child.ageSeconds, depth + 1),
      ];
    });
  const own = processes.find(({ pid }) => pid === process.pid);
  return linesUnder(process.pid, own?.ageSeconds ?? Number.POSITIVE_INFINITY, 1);
};

const childReport = (): string => {
  const startedAt = now();
  const listing = spawnSync(listingCommand, listingArgs, {
    encoding: "utf8",
    env: LISTING_ENV,
    killSignal: "SIGKILL",
    maxBuffer: LISTING_MAX_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: LISTING_TIMEOUT_MS,
    windowsHide: true,
  });
  const took = seconds((now() - startedAt) / 1000);
  if (listing.error || listing.status !== 0) {
    const code = listing.error && "code" in listing.error ? listing.error.code : undefined;
    return `- child processes: unknown, listing them failed after ${took} (${String(code ?? `exit ${listing.status ?? listing.signal}`)})`;
  }
  const lines = childLines(listedProcesses(listing.stdout), listing.pid);
  if (lines.length === 0) return `- child processes: none alive (listed in ${took})`;
  return [
    `- child processes alive: ${lines.length} (listed in ${took})`,
    ...lines.slice(0, MAX_CHILDREN),
    ...(lines.length > MAX_CHILDREN ? [`  - and ${lines.length - MAX_CHILDREN} more`] : []),
  ].join("\n");
};

// A test's cleanup ends its children, so by the time a reporter hears of the timeout nothing shows
// what the test waited for. Vitest aborts the signal with the error it is about to report, before
// the test or its hooks see it. A beforeAll or afterAll timeout has no test signal.
beforeEach(({ signal }) => {
  const startedAt = now();
  const cpuAtStart = process.cpuUsage();
  const loopAtStart = loopUse();
  signal.addEventListener(
    "abort",
    () => {
      const error: unknown = signal.reason;
      if (!(error instanceof Error) || !/^(?:Test|Hook)TimeoutError$/.test(error.name)) return;
      const elapsed = now() - startedAt;
      const idle = loopUse(loopAtStart).idle;
      const cpu = process.cpuUsage(cpuAtStart);
      const limit = Number(/timed out in (\d+)ms/.exec(error.message)?.[1] ?? Number.NaN);
      // A test's limit starts after its beforeEach hooks. When a hook's limit started is unknown.
      const late =
        error.name !== "TestTimeoutError" || Number.isNaN(limit)
          ? ""
          : ` (at most ${seconds((elapsed - limit) / 1000)} late)`;
      const before = error.message;
      error.message = [
        before,
        "",
        `When the limit fired, ${seconds(elapsed / 1000)} after the test began${late}:`,
        `- test process: event loop idle ${seconds(idle / 1000)}, busy ${seconds((elapsed - idle) / 1000)}, CPU time ${seconds((cpu.user + cpu.system) / 1e6, 2)}`,
        childReport(),
      ].join("\n");
      // The stack repeats the message, and some reporters print only the stack.
      if (error.stack) error.stack = error.stack.replace(before, () => error.message);
    },
    { once: true },
  );
});
