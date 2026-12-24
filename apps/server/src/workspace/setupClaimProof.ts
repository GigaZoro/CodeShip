// @effect-diagnostics nodeBuiltinImport:off -- probes OS process identity, sessions, lockfile holders, and Windows process trees across restarts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { probeProcess } from "@t3tools/shared/processProbe";
import {
  PROCESS_START_TIME_TIMEOUT_MS,
  processStartedBeforeRecord,
  processStartTimeCommand,
} from "@t3tools/shared/processStartTime";
import { windowsProcessTreeRunningArgs } from "@t3tools/shared/windowsProcessTreeScript";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { hasWindowsEnvMarkerProcess } from "../process/windowsFolderHolders.ts";
import { releaseDigest } from "./WorktreeOwnershipStore.ts";

const SETUP_RUNNING_PREFIX = "running:";
const SETUP_SETTLED_PREFIX = "settled:";
export const SETUP_ATTEMPT_ENV_VAR = "T3_SETUP_ATTEMPT_TOKEN";

const SetupProcessProofSchema = Schema.Struct({
  v: Schema.Literal(1),
  token: Schema.String.check(Schema.isMinLength(1)),
  host: Schema.String.check(Schema.isMinLength(1)),
  machine: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMinLength(1)))),
  pid: Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  ),
  recordedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  startTime: Schema.NullOr(Schema.String),
  terminalId: Schema.String.check(Schema.isMinLength(1)),
  runId: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  messageId: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  lockFile: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMinLength(1)))),
  worktreePath: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMinLength(1)))),
  jobControlSafe: Schema.optional(Schema.Boolean),
  envMarker: Schema.optional(Schema.Boolean),
});

const SetupAttemptSettledSchema = Schema.Struct({
  v: Schema.Literal(1),
  runId: Schema.String.check(Schema.isMinLength(1)),
  messageId: Schema.String.check(Schema.isMinLength(1)),
});

export type SetupProcessProof = typeof SetupProcessProofSchema.Type;
export type SetupAttemptSettled = typeof SetupAttemptSettledSchema.Type;
export type SetupProcessCheckResult = "stopped" | "running" | "unknown";

const decodeProof = Schema.decodeUnknownOption(Schema.fromJsonString(SetupProcessProofSchema));
const decodeSettled = Schema.decodeUnknownOption(Schema.fromJsonString(SetupAttemptSettledSchema));

export const encodeSetupProcessProof = (proof: SetupProcessProof): string =>
  SETUP_RUNNING_PREFIX + JSON.stringify(proof);

export const parseSetupProcessProof = (
  claimToken: string | null | undefined,
): SetupProcessProof | null => {
  if (!claimToken?.startsWith(SETUP_RUNNING_PREFIX)) return null;
  return Option.getOrNull(decodeProof(claimToken.slice(SETUP_RUNNING_PREFIX.length)));
};

export const encodeSetupSettled = (settled: SetupAttemptSettled): string =>
  SETUP_SETTLED_PREFIX + JSON.stringify(settled);

export const parseSetupSettled = (
  claimToken: string | null | undefined,
): SetupAttemptSettled | null => {
  if (!claimToken?.startsWith(SETUP_SETTLED_PREFIX)) return null;
  return Option.getOrNull(decodeSettled(claimToken.slice(SETUP_SETTLED_PREFIX.length)));
};

export const isHeldSetupClaim = (
  claimToken: string | null | undefined,
  preparingPrefix: string,
): boolean =>
  Boolean(
    claimToken && !claimToken.startsWith(preparingPrefix) && parseSetupSettled(claimToken) === null,
  );

export const describeHeldSetupClaim = (claimToken: string | null | undefined): string => {
  const proof = parseSetupProcessProof(claimToken);
  if (proof?.pid != null) {
    return `An earlier setup process (PID ${proof.pid} on ${proof.host}) could not be confirmed stopped.`;
  }
  if (proof) {
    return `An earlier setup on ${proof.host} could not be confirmed stopped.`;
  }
  return "An earlier setup of this checkout could not be confirmed stopped.";
};

type StartTimeProbeResult =
  | { readonly status: "ok"; readonly startTime: string }
  | { readonly status: "missing" }
  | { readonly status: "error" };

const readProcessStartTime = (
  pid: number,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
): Effect.Effect<StartTimeProbeResult> =>
  Effect.callback<StartTimeProbeResult>((resume) => {
    const command = processStartTimeCommand(pid, platform, hostEnv);
    const child = NodeChildProcess.execFile(
      command.command,
      command.args,
      {
        env: { ...hostEnv, ...command.env },
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          const trimmed = stdout.trim();
          resume(
            Effect.succeed(
              trimmed.length > 0 ? { status: "ok", startTime: trimmed } : { status: "missing" },
            ),
          );
          return;
        }
        const execError: NodeChildProcess.ExecFileException = error;
        if (execError.killed || execError.signal || execError.code === "ENOENT") {
          resume(Effect.succeed({ status: "error" }));
          return;
        }
        // ps exits 1 when the PID is absent; PowerShell reports Cannot find a process with the process identifier.
        const missing =
          platform !== "win32"
            ? execError.code === 1
            : /Cannot find a process|ProcessCommandException/i.test(stderr);
        resume(Effect.succeed(missing ? { status: "missing" } : { status: "error" }));
      },
    );
    return Effect.sync(() => {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    });
  });

const checkWindowsProcessTree = (
  proof: SetupProcessProof,
  hostEnv: NodeJS.ProcessEnv,
): Effect.Effect<SetupProcessCheckResult> =>
  Effect.callback<SetupProcessCheckResult>((resume) => {
    const pid = proof.pid;
    if (pid === null) {
      resume(Effect.succeed("unknown"));
      return;
    }
    const parsedStart = proof.startTime !== null ? Date.parse(proof.startTime) : Number.NaN;
    const hasStart = Number.isFinite(parsedStart);
    const root = {
      pid,
      since: hasStart ? Math.max(0, parsedStart - 1_000) : Math.max(0, proof.recordedAt - 60_000),
      created: hasStart
        ? { from: Math.max(0, parsedStart - 1_000), to: parsedStart + 1_000 }
        : ("unknown" as const),
      ended: "running" as const,
    };
    const powershell = processStartTimeCommand(pid, "win32", hostEnv).command;
    const child = NodeChildProcess.execFile(
      powershell,
      windowsProcessTreeRunningArgs(root),
      {
        env: { ...hostEnv, LC_ALL: "C", TZ: "UTC" },
        timeout: PROCESS_START_TIME_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 128 * 1024,
      },
      (error, stdout) => {
        if (error) {
          resume(Effect.succeed("unknown"));
          return;
        }
        const verdict = stdout.trim().split(/\r?\n/).at(-1)?.trim();
        resume(
          Effect.succeed(
            verdict === "running" ? "running" : verdict === "stopped" ? "stopped" : "unknown",
          ),
        );
      },
    );
    return Effect.sync(() => {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    });
  });

const PROC_SCAN_TIMEOUT = "10 seconds";

// Null where the entry is gone or closed to this user, as many processes are.
const orNull = <A>(read: Promise<A>) => read.catch(() => null);

const MACHINE_ID_TIMEOUT_MS = 5_000;

const readToolOutput = (command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  Effect.callback<string>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      { env, timeout: MACHINE_ID_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, stdout) => resume(Effect.succeed(error ? "" : stdout)),
    );
    return Effect.sync(() => {
      child.kill();
    });
  });

/**
 * A digest of the id the OS keeps for this machine, or null where it has none. A rename or another network changes the
 * hostname while a setup runs, so the hostname alone would hold its claim for good.
 */
const readMachineId = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  let id: string | undefined;
  if (platform === "linux") {
    const files = ["/etc/machine-id", "/var/lib/dbus/machine-id"];
    const [systemd, dbus] = yield* Effect.promise(() =>
      Promise.all(files.map((file) => orNull(NodeFSP.readFile(file, "utf8")))),
    );
    id = systemd?.trim() || dbus?.trim();
  } else if (platform === "darwin") {
    const args = ["-rd1", "-c", "IOPlatformExpertDevice"];
    const device = yield* readToolOutput("/usr/sbin/ioreg", args, env);
    id = /"IOPlatformUUID" = "([^"]+)"/.exec(device)?.[1];
  } else if (platform === "win32") {
    const key = String.raw`HKLM\SOFTWARE\Microsoft\Cryptography`;
    const args = ["query", key, "/v", "MachineGuid", "/reg:64"];
    const value = yield* readToolOutput(windowsSystem32Path(env, "reg.exe"), args, env);
    id = /MachineGuid\s+REG_SZ\s+(\S+)/.exec(value)?.[1];
  }
  return id ? releaseDigest(`setup-claim-machine\0${id}`) : null;
});

/** Without an id on both sides only the hostname tells machines apart. */
const recordedOnThisMachine = Effect.fnUntraced(function* (proof: SetupProcessProof) {
  const machine = proof.machine ? yield* readMachineId : null;
  return machine === null ? proof.host === NodeOS.hostname() : proof.machine === machine;
});

/** Whether `matches` finds a process, or "unknown" when the processes cannot be listed in time. */
const findLinuxProcess = (matches: (pid: string) => Promise<boolean>) =>
  Effect.promise(async (signal) => {
    const entries = await orNull(NodeFSP.readdir("/proc"));
    if (entries === null) return "unknown" as const;
    for (const pid of entries) {
      if (signal.aborted) return "unknown" as const;
      if (/^\d+$/.test(pid) && (await matches(pid))) return "alive" as const;
    }
    return "dead" as const;
  }).pipe(
    Effect.timeoutOrElse({
      duration: PROC_SCAN_TIMEOUT,
      orElse: () => Effect.succeed("unknown" as const),
    }),
  );

const checkLinuxLockFileHolders = Effect.fnUntraced(function* (lockFile: string) {
  const target = yield* Effect.promise(() => orNull(NodeFSP.realpath(lockFile)));
  // If the lockfile vanished before termination was confirmed, fail closed.
  if (target === null) return "unknown";
  return yield* findLinuxProcess(async (pid) => {
    const fds = (await orNull(NodeFSP.readdir(`/proc/${pid}/fd`))) ?? [];
    const links = await Promise.all(
      fds.map((fd) => orNull(NodeFSP.readlink(`/proc/${pid}/fd/${fd}`))),
    );
    return links.includes(target) || links.includes(`${target} (deleted)`);
  });
});

const checkLockFileHolders = (
  lockFile: string,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
): Effect.Effect<"alive" | "dead" | "unknown"> => {
  if (platform === "win32") return Effect.succeed("dead");
  if (platform === "linux") {
    return checkLinuxLockFileHolders(lockFile);
  }
  return Effect.callback<"alive" | "dead" | "unknown">((resume) => {
    const lsofCommand = platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
    const child = NodeChildProcess.execFile(
      lsofCommand,
      ["-F", "p", "--", lockFile],
      {
        env: { ...hostEnv, LC_ALL: "C" },
        timeout: 5_000,
        windowsHide: true,
        maxBuffer: 512 * 1024,
      },
      (error, stdout, stderr) => {
        const hasPid = stdout.split(/\r?\n/).some((line) => /^p\d+$/.test(line.trim()));
        if (!error) {
          resume(Effect.succeed(hasPid ? "alive" : "dead"));
          return;
        }
        const execError: NodeChildProcess.ExecFileException = error;
        // lsof exits 1 with empty stderr when no process holds the file, or can still print lines on exit 1.
        if (
          !execError.killed &&
          !execError.signal &&
          execError.code === 1 &&
          stderr.trim() === ""
        ) {
          resume(Effect.succeed(hasPid ? "alive" : stdout.trim() === "" ? "dead" : "unknown"));
          return;
        }
        resume(Effect.succeed("unknown"));
      },
    );
    return Effect.sync(() => {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    });
  });
};

const checkLinuxProcEnvMarker = (marker: string) =>
  findLinuxProcess(async (pid) => {
    if (pid === String(process.pid)) return false;
    const environment = await orNull(NodeFSP.readFile(`/proc/${pid}/environ`, "utf8"));
    return environment !== null && environment.split("\0").includes(marker);
  });

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type PosixScanResult =
  | { readonly status: "alive" }
  | { readonly status: "unknown" }
  | { readonly status: "dead"; readonly startTimes: ReadonlyMap<string, number | null> };

const checkPosixSessionGroupAndEnv = (
  pid: number,
  marker: string | null,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
  options?: { readonly pidReused?: boolean },
): Effect.Effect<PosixScanResult> => {
  if (platform === "win32") return Effect.succeed({ status: "dead", startTimes: new Map() });
  const pidReused = options?.pidReused === true;
  if (pidReused && platform === "linux") {
    return Effect.succeed({ status: "dead", startTimes: new Map() });
  }
  const args =
    platform === "linux"
      ? ["-A", "-o", "pid=,ppid=,pgid=,sid="]
      : marker !== null
        ? ["-A", "-ww", "-E", "-o", "pid=,ppid=,pgid=,lstart=,command="]
        : ["-A", "-o", "pid=,ppid=,pgid=,lstart="];
  return Effect.callback<PosixScanResult>((resume) => {
    const child = NodeChildProcess.execFile(
      "ps",
      args,
      {
        env: { ...hostEnv, LC_ALL: "C", TZ: "UTC" },
        timeout: 5_000,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          resume(Effect.succeed({ status: "unknown" }));
          return;
        }
        const target = String(pid);
        const selfPid = String(process.pid);
        const psPid = child.pid !== undefined ? String(child.pid) : null;
        const markerPattern =
          platform !== "linux" && marker !== null
            ? new RegExp(`(?:^|\\s)${escapeRegExp(marker)}(?:\\s|$)`)
            : null;
        const startTimes = new Map<string, number | null>();
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const cols = trimmed.split(/\s+/);
          if (cols.length < 3) continue;
          const rowPid = cols[0]!;
          const ppid = cols[1];
          const pgid = cols[2];
          const sid = platform === "linux" ? cols[3] : undefined;
          if (rowPid === selfPid || (psPid !== null && rowPid === psPid)) continue;
          if (!pidReused && (ppid === target || pgid === target || sid === target)) {
            resume(Effect.succeed({ status: "alive" }));
            return;
          }
          if (markerPattern !== null && markerPattern.test(trimmed)) {
            resume(Effect.succeed({ status: "alive" }));
            return;
          }
          if (platform !== "linux") {
            const lstart = cols.length >= 8 ? cols.slice(3, 8).join(" ") : "";
            const parsed = lstart ? Date.parse(`${lstart} UTC`) : Number.NaN;
            startTimes.set(rowPid, Number.isFinite(parsed) ? parsed : null);
          }
        }
        resume(Effect.succeed({ status: "dead", startTimes }));
      },
    );
    return Effect.sync(() => {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    });
  });
};

type WorktreeHoldersResult =
  | { readonly status: "ok"; readonly pids: ReadonlySet<string> }
  | { readonly status: "unknown" };

const stripTrailingSeparator = (value: string) =>
  value.length > 1 ? value.replace(/\/+$/, "") : value;

/** The names lsof can report `worktreePath` under. */
const worktreeRoots = async (worktreePath: string) => {
  const resolved = stripTrailingSeparator(NodePath.resolve(worktreePath));
  const real = await orNull(NodeFSP.realpath(worktreePath));
  // Worktree may already have been moved or removed; still resolve symlinked parent (e.g. /var -> /private/var).
  const parent = real === null ? await orNull(NodeFSP.realpath(NodePath.dirname(resolved))) : null;
  const joined = parent === null ? null : NodePath.join(parent, NodePath.basename(resolved));
  const roots = [resolved, real, joined].flatMap((root) =>
    root === null ? [] : [stripTrailingSeparator(root)],
  );
  return [...new Set(roots)].filter((root) => root.length > 1);
};

const checkMacosWorktreeHolders = Effect.fnUntraced(function* (
  worktreePath: string,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
): Effect.fn.Return<WorktreeHoldersResult> {
  if (platform === "win32" || platform === "linux") {
    return { status: "ok", pids: new Set() };
  }
  const rootList = yield* Effect.promise(() => worktreeRoots(worktreePath));
  if (rootList.length === 0) return { status: "unknown" };
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const lsofCommand = platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
  const args = [
    "-nP",
    "-w",
    ...(uid !== null ? ["-a", "-u", String(uid)] : []),
    "-d",
    "cwd,0-255",
    "-F",
    "pn",
  ];
  return yield* Effect.callback<WorktreeHoldersResult>((resume) => {
    const child = NodeChildProcess.execFile(
      lsofCommand,
      args,
      {
        env: { ...hostEnv, LC_ALL: "C" },
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const execError: NodeChildProcess.ExecFileException = error;
          if (
            execError.killed ||
            execError.signal ||
            execError.code !== 1 ||
            stderr.trim() !== ""
          ) {
            resume(Effect.succeed({ status: "unknown" }));
            return;
          }
          // lsof can exit 1 with empty stderr while still printing holder lines; always parse stdout.
        }
        const selfPid = String(process.pid);
        const lsofPid = child.pid !== undefined ? String(child.pid) : null;
        const pids = new Set<string>();
        let currentPid: string | null = null;
        for (const line of stdout.split(/\r?\n/)) {
          if (line.startsWith("p")) {
            const candidate = line.slice(1).trim();
            currentPid = /^\d+$/.test(candidate) ? candidate : null;
          } else if (
            currentPid !== null &&
            currentPid !== selfPid &&
            (lsofPid === null || currentPid !== lsofPid) &&
            line.startsWith("n")
          ) {
            const openPath = line.slice(1);
            if (rootList.some((root) => openPath === root || openPath.startsWith(`${root}/`))) {
              pids.add(currentPid);
            }
          }
        }
        resume(Effect.succeed({ status: "ok", pids }));
      },
    );
    return Effect.sync(() => {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    });
  });
});

export interface SetupProcessProbeShape {
  readonly hostname: () => string;
  readonly machineId: Effect.Effect<string | null>;
  readonly captureStartTime: (pid: number) => Effect.Effect<string | null>;
  readonly checkStopped: (proof: SetupProcessProof) => Effect.Effect<SetupProcessCheckResult>;
}

const defaultSetupProcessProbe: SetupProcessProbeShape = {
  hostname: () => NodeOS.hostname(),
  machineId: readMachineId,
  captureStartTime: Effect.fn("SetupProcessProbe.captureStartTime")(function* (pid: number) {
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    const result = yield* readProcessStartTime(
      pid,
      platform,
      hostEnv,
      platform === "win32" ? PROCESS_START_TIME_TIMEOUT_MS : 5_000,
    );
    return result.status === "ok" ? result.startTime : null;
  }),
  checkStopped: Effect.fn("SetupProcessProbe.checkStopped")(function* (proof: SetupProcessProof) {
    if (!(yield* recordedOnThisMachine(proof))) return "unknown";
    if (proof.pid === null || !Number.isSafeInteger(proof.pid) || proof.pid <= 1) {
      return "unknown";
    }
    // Without a per-attempt inherited environment marker, detached descendants (for example Node
    // children that do not inherit FD 9 or Windows orphaned grandchildren) cannot be ruled out.
    if (proof.envMarker !== true) {
      return "unknown";
    }
    const envMarker = `${SETUP_ATTEMPT_ENV_VAR}=${proof.token}`;
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    if (platform === "win32") {
      const tree = yield* checkWindowsProcessTree(proof, hostEnv);
      if (tree !== "stopped") return tree;
      const marked = yield* hasWindowsEnvMarkerProcess(envMarker, hostEnv);
      return marked === "dead" ? "stopped" : marked === "alive" ? "running" : "unknown";
    }
    if (proof.lockFile) {
      const holders = yield* checkLockFileHolders(proof.lockFile, platform, hostEnv);
      if (holders === "alive") return "running";
      if (holders === "unknown") return "unknown";
    }
    if (platform === "linux") {
      const marked = yield* checkLinuxProcEnvMarker(envMarker);
      if (marked === "alive") return "running";
      if (marked === "unknown") return "unknown";
    }
    const probed = probeProcess(proof.pid);
    if (probed.state === "unknown") return "unknown";
    const verifyDescendantsStopped = Effect.fn("SetupProcessProbe.verifyDescendantsStopped")(
      function* (pidReused: boolean) {
        // On non-Linux POSIX (macOS), ps -E cannot inspect SIP-protected binaries (such as /bin/sh
        // or /bin/sleep) spawned detached without FD 9. lsof finds those by the checkout files they
        // hold, so one that also left the checkout and holds nothing in it goes unseen.
        if (platform !== "linux" && !proof.worktreePath) {
          return "unknown" as const;
        }
        const group = yield* checkPosixSessionGroupAndEnv(
          proof.pid!,
          envMarker,
          platform,
          hostEnv,
          { pidReused },
        );
        if (group.status === "alive") return "running" as const;
        if (group.status === "unknown") return "unknown" as const;
        if (platform !== "linux") {
          const holders = yield* checkMacosWorktreeHolders(proof.worktreePath!, platform, hostEnv);
          if (holders.status === "unknown") return "unknown" as const;
          const parsedProofStart =
            proof.startTime !== null ? Date.parse(`${proof.startTime.trim()} UTC`) : Number.NaN;
          const claimFloorMs =
            (Number.isFinite(parsedProofStart)
              ? Math.max(proof.recordedAt - 60_000, Math.min(proof.recordedAt, parsedProofStart))
              : proof.recordedAt) - 2_000;
          for (const holderPid of holders.pids) {
            if (!group.startTimes.has(holderPid)) return "running" as const;
            const startedMs = group.startTimes.get(holderPid) ?? null;
            if (startedMs === null) return "unknown" as const;
            if (startedMs >= claimFloorMs) return "running" as const;
          }
        }
        return "stopped" as const;
      },
    );
    if (probed.state === "gone") {
      return yield* verifyDescendantsStopped(false);
    }
    const observed = yield* readProcessStartTime(
      proof.pid,
      platform,
      hostEnv,
      PROCESS_START_TIME_TIMEOUT_MS,
    );
    if (observed.status === "missing") {
      return yield* verifyDescendantsStopped(false);
    }
    if (observed.status === "error") return "unknown";
    if (proof.startTime !== null) {
      return observed.startTime === proof.startTime
        ? "running"
        : yield* verifyDescendantsStopped(true);
    }
    return processStartedBeforeRecord(observed.startTime, proof.recordedAt, platform)
      ? "running"
      : yield* verifyDescendantsStopped(true);
  }),
};

export class SetupProcessProbe extends Context.Reference<SetupProcessProbeShape>(
  "t3/workspace/SetupProcessProbe",
  { defaultValue: () => defaultSetupProcessProbe },
) {}
