// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- SDK spawn callbacks use Node handles and timers directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";
import type * as NodeStream from "node:stream";

import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";

import {
  attachWindowsJob,
  parseWindowsProcessIdentity,
  windowsHostSpawnError,
  windowsJobName,
  type WindowsJob,
} from "./windowsJob.ts";
import {
  WINDOWS_JOB_START_TIMEOUT_SECONDS,
  WINDOWS_JOB_STOP_TIMEOUT_SECONDS,
} from "./windowsJobSpawner.ts";
import { spawnLockedOnMainThread } from "./windowsSpawnLock.ts";

const START_TIMEOUT_MESSAGE = `The Windows job host did not start the command within ${WINDOWS_JOB_START_TIMEOUT_SECONDS} s and was stopped.`;
const STOP_TIMEOUT_MESSAGE = `The Windows job host did not stop the command within ${WINDOWS_JOB_STOP_TIMEOUT_SECONDS} s and was ended.`;

/**
 * The returned handle owns the host; closing its control pipe also ends the job on server exit. Its
 * `kill` stops the job in band once the child is published: the host empties the job and exits.
 */
export const windowsJobSpawn = (host: string): typeof NodeChildProcess.spawn => {
  const spawn = (
    command: string,
    argsOrOptions?: ReadonlyArray<string> | NodeChildProcess.SpawnOptions,
    suppliedOptions?: NodeChildProcess.SpawnOptions,
  ) => {
    const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
    const options = (Array.isArray(argsOrOptions) ? suppliedOptions : argsOrOptions) as
      | NodeChildProcess.SpawnOptions
      | undefined;
    const stdio = options?.stdio;
    const streams = Array.isArray(stdio)
      ? [...stdio]
      : Array.from({ length: 3 }, () => stdio ?? "pipe");
    while (streams.length < 3) streams.push("pipe");
    if (streams.includes("ipc"))
      throw new Error("Windows job SDK launches do not support Node IPC.");
    const fd = streams.length;
    const job: WindowsJob = { host, name: windowsJobName(NodeCrypto.randomUUID()) };
    let executable = command;
    let argv = args;
    let raw = options?.windowsVerbatimArguments === true;
    if (options?.shell) {
      executable =
        typeof options.shell === "string" ? options.shell : (process.env.ComSpec ?? "cmd.exe");
      const content = [command, ...args].join(" ");
      raw = /cmd(?:\.exe)?$/i.test(executable);
      argv = raw ? ["/d", "/s", "/c", `"${content}"`] : ["-c", content];
    }
    let child: NodeChildProcess.ChildProcess;
    try {
      // An SDK's spawn callback returns the child synchronously, so this cannot wait asynchronously.
      child = spawnLockedOnMainThread(() =>
        NodeChildProcess.spawn(
          host,
          [raw ? "owned-raw" : "owned", job.name, String(fd), executable, ...argv],
          {
            ...options,
            shell: false,
            windowsVerbatimArguments: false,
            windowsHide: true,
            stdio: [...streams, "pipe", "pipe"],
          },
        ),
      );
    } catch (cause) {
      throw windowsHostSpawnError(host, cause);
    }
    child.prependListener("error", (error) => {
      if (child.pid === undefined) {
        clearTimeout(startup);
        // Also strips the host's argv, which carries the command's arguments.
        const diagnostic = windowsHostSpawnError(host, error);
        error.message = diagnostic.message;
        Object.assign(error, { path: host });
      }
    });
    attachWindowsJob(child, job);
    const hostKill = child.kill.bind(child);
    const fail = (error: Error) => {
      hostKill();
      child.emit("error", error);
    };
    // Ending the host closes its job, whose kill-on-close limit ends a child it already made.
    const startup = setTimeout(
      () => fail(new Error(START_TIMEOUT_MESSAGE)),
      WINDOWS_JOB_START_TIMEOUT_SECONDS * 1000,
    ).unref();
    child.once("exit", () => {
      job.hostExited = true;
      clearTimeout(startup);
    });
    const control = child.stdio[fd] as NodeStream.Writable;
    const replies = child.stdio[fd + 1] as NodeStream.Readable;
    const lines = NodeReadline.createInterface({ input: replies });
    // A host that failed to start has no pid and reports an error in place of its exit.
    const ended = () =>
      child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
    let stopAnswered: ((error?: Error) => void) | undefined;
    let stopping: Promise<void> | undefined;
    let stopReported = false;
    // One stop per job: K once the child is published, else the host's end, which closes the job.
    // The host's exit ends it; a failed answer or a slow stop ends the host.
    const stop = () =>
      (stopping ??= new Promise<void>((resolve, reject) => {
        if (ended()) return resolve();
        const settle = (error?: Error) => {
          clearTimeout(timer);
          child.off("exit", exited);
          stopAnswered = undefined;
          if (error === undefined) return resolve();
          hostKill();
          reject(error);
        };
        const exited = () => settle();
        const timer = setTimeout(
          () => settle(new Error(STOP_TIMEOUT_MESSAGE)),
          WINDOWS_JOB_STOP_TIMEOUT_SECONDS * 1000,
        ).unref();
        child.once("exit", exited);
        if (job.child === undefined) hostKill();
        else {
          stopAnswered = (error) => {
            if (error !== undefined) settle(error);
          };
          control.write("K");
        }
      }));
    job.stop = Effect.tryPromise({
      try: stop,
      catch: (cause) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "ChildProcess",
          method: "kill",
          pathOrDescriptor: executable,
          description: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
    child.kill = (signal?: NodeJS.Signals | number) => {
      if (signal === 0 || job.child === undefined || ended()) return hostKill(signal);
      const stopped = stop();
      if (!stopReported) {
        stopReported = true;
        stopped.catch((error: Error) => child.emit("error", error));
      }
      Object.assign(child, { killed: true });
      return true;
    };
    control.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && child.exitCode === null) fail(error);
    });
    replies.on("error", fail);
    lines.on("line", (line) => {
      if (line === "W") control.write("R");
      else if (/^S \d+ \d+$/.test(line)) {
        clearTimeout(startup);
        const [, pid, created] = line.split(" ");
        const identity = parseWindowsProcessIdentity(created);
        if (identity === undefined || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 0)
          return fail(new Error("Invalid Windows ownership reply."));
        job.child = { pid: Number(pid), created: identity };
      } else if (line === "K" || line.startsWith("K ")) {
        stopAnswered?.(
          line === "K"
            ? undefined
            : new Error(
                `Could not stop Windows job: ${Buffer.from(line.slice(2), "base64").toString()}`,
              ),
        );
      } else if (line.startsWith("E ")) {
        clearTimeout(startup);
        const [, code, detail] = line.split(" ");
        // The arguments stay out: they can carry secrets.
        fail(
          Object.assign(new Error(Buffer.from(detail ?? "", "base64").toString()), {
            code: code === "2" || code === "3" ? "ENOENT" : code === "5" ? "EACCES" : "UNKNOWN",
            syscall: `spawn ${executable}`,
            path: executable,
          }),
        );
      }
    });
    child.once("close", () => {
      clearTimeout(startup);
      lines.close();
    });
    return child;
  };
  // All Node spawn overloads retain their stdio shape, with ownership descriptors appended.
  return spawn as typeof NodeChildProcess.spawn;
};
