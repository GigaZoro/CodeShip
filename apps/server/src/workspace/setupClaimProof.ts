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
import * as Duration from "effect/Duration";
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

/**
 * How long one probe may take. One that ends early answers "unknown", which refuses the chat's turn, so
 * a stalled machine gets the time the shared limit allows.
 */
export const SetupProbeTimeout = Context.Reference<Duration.Duration>(
  "t3/workspace/SetupProbeTimeout",
  { defaultValue: () => Duration.millis(PROCESS_START_TIME_TIMEOUT_MS) },
);

const withinProbeTimeout = <A>(probe: Effect.Effect<A>) =>
  Effect.flatMap(SetupProbeTimeout, (timeout) => Effect.timeoutOption(probe, timeout));

interface ProbeOutput {
  readonly pid: string | null;
  readonly error: NodeChildProcess.ExecFileException | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** How `command` ended and what it printed, or null when it did not end in time. */
const runProbe = (
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  maxBuffer = 256 * 1024,
): Effect.Effect<ProbeOutput | null> =>
  Effect.callback<ProbeOutput>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      { env, windowsHide: true, maxBuffer },
      (error, stdout, stderr) => {
        const pid = child.pid === undefined ? null : String(child.pid);
        resume(Effect.succeed({ pid, error, stdout, stderr }));
      },
    );
    return Effect.sync(() => {
      child.kill();
    });
  }).pipe(withinProbeTimeout, Effect.map(Option.getOrNull));

type StartTimeProbeResult =
  | { readonly status: "ok"; readonly startTime: string }
  | { readonly status: "missing" }
  | { readonly status: "error" };

const readProcessStartTime = Effect.fnUntraced(function* (
  pid: number,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
): Effect.fn.Return<StartTimeProbeResult> {
  const { command, args, env } = processStartTimeCommand(pid, platform, hostEnv);
  const output = yield* runProbe(command, args, { ...hostEnv, ...env });
  if (output === null) return { status: "error" };
  const { error, stdout, stderr } = output;
  if (!error) {
    const startTime = stdout.trim();
    return startTime.length > 0 ? { status: "ok", startTime } : { status: "missing" };
  }
  if (error.killed || error.signal || error.code === "ENOENT") return { status: "error" };
  // ps exits 1 when the PID is absent; PowerShell reports Cannot find a process with the process identifier.
  const missing =
    platform !== "win32"
      ? error.code === 1
      : /Cannot find a process|ProcessCommandException/i.test(stderr);
  return { status: missing ? "missing" : "error" };
});

const checkWindowsProcessTree = Effect.fnUntraced(function* (
  proof: SetupProcessProof,
  hostEnv: NodeJS.ProcessEnv,
): Effect.fn.Return<SetupProcessCheckResult> {
  const pid = proof.pid;
  if (pid === null) return "unknown";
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
  const output = yield* runProbe(powershell, windowsProcessTreeRunningArgs(root), {
    ...hostEnv,
    LC_ALL: "C",
    TZ: "UTC",
  });
  if (output === null || output.error) return "unknown";
  const verdict = output.stdout.trim().split(/\r?\n/).at(-1)?.trim();
  return verdict === "running" || verdict === "stopped" ? verdict : "unknown";
});

// Null where the entry is gone or closed to this user, as many processes are.
const orNull = <A>(read: Promise<A>) => read.catch(() => null);

const readToolOutput = (command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  runProbe(command, args, env).pipe(
    Effect.map((output) => (output === null || output.error ? "" : output.stdout)),
  );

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
  }).pipe(withinProbeTimeout, Effect.map(Option.getOrElse(() => "unknown" as const)));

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

const checkLockFileHolders = Effect.fnUntraced(function* (
  lockFile: string,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
): Effect.fn.Return<"alive" | "dead" | "unknown"> {
  if (platform === "win32") return "dead";
  if (platform === "linux") return yield* checkLinuxLockFileHolders(lockFile);
  const lsofCommand = platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
  const output = yield* runProbe(lsofCommand, ["-F", "p", "--", lockFile], {
    ...hostEnv,
    LC_ALL: "C",
  });
  if (output === null) return "unknown";
  const { error, stdout, stderr } = output;
  const hasPid = stdout.split(/\r?\n/).some((line) => /^p\d+$/.test(line.trim()));
  if (!error) return hasPid ? "alive" : "dead";
  // lsof exits 1 with empty stderr when no process holds the file, or can still print lines on exit 1.
  if (!error.killed && !error.signal && error.code === 1 && stderr.trim() === "") {
    return hasPid ? "alive" : stdout.trim() === "" ? "dead" : "unknown";
  }
  return "unknown";
});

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

const checkPosixSessionGroupAndEnv = Effect.fnUntraced(function* (
  pid: number,
  marker: string | null,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
  options?: { readonly pidReused?: boolean },
): Effect.fn.Return<PosixScanResult> {
  if (platform === "win32") return { status: "dead", startTimes: new Map() };
  const pidReused = options?.pidReused === true;
  if (pidReused && platform === "linux") return { status: "dead", startTimes: new Map() };
  const args =
    platform === "linux"
      ? ["-A", "-o", "pid=,ppid=,pgid=,sid="]
      : marker !== null
        ? ["-A", "-ww", "-E", "-o", "pid=,ppid=,pgid=,lstart=,command="]
        : ["-A", "-o", "pid=,ppid=,pgid=,lstart="];
  const env = { ...hostEnv, LC_ALL: "C", TZ: "UTC" };
  const output = yield* runProbe("ps", args, env, 32 * 1024 * 1024);
  if (output === null || output.error) return { status: "unknown" };
  const target = String(pid);
  const selfPid = String(process.pid);
  const markerPattern =
    platform !== "linux" && marker !== null
      ? new RegExp(`(?:^|\\s)${escapeRegExp(marker)}(?:\\s|$)`)
      : null;
  const startTimes = new Map<string, number | null>();
  for (const line of output.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 3) continue;
    const rowPid = cols[0]!;
    const ppid = cols[1];
    const pgid = cols[2];
    const sid = platform === "linux" ? cols[3] : undefined;
    if (rowPid === selfPid || rowPid === output.pid) continue;
    if (!pidReused && (ppid === target || pgid === target || sid === target)) {
      return { status: "alive" };
    }
    if (markerPattern !== null && markerPattern.test(trimmed)) return { status: "alive" };
    if (platform !== "linux") {
      const lstart = cols.length >= 8 ? cols.slice(3, 8).join(" ") : "";
      const parsed = lstart ? Date.parse(`${lstart} UTC`) : Number.NaN;
      startTimes.set(rowPid, Number.isFinite(parsed) ? parsed : null);
    }
  }
  return { status: "dead", startTimes };
});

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
  const output = yield* runProbe(lsofCommand, args, { ...hostEnv, LC_ALL: "C" }, 32 * 1024 * 1024);
  if (output === null) return { status: "unknown" };
  const { error, stdout, stderr } = output;
  // lsof can exit 1 with empty stderr while still printing holder lines; always parse stdout.
  if (error && (error.killed || error.signal || error.code !== 1 || stderr.trim() !== "")) {
    return { status: "unknown" };
  }
  const selfPid = String(process.pid);
  const pids = new Set<string>();
  let currentPid: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      const candidate = line.slice(1).trim();
      currentPid = /^\d+$/.test(candidate) ? candidate : null;
    } else if (
      currentPid !== null &&
      currentPid !== selfPid &&
      currentPid !== output.pid &&
      line.startsWith("n")
    ) {
      const openPath = line.slice(1);
      if (rootList.some((root) => openPath === root || openPath.startsWith(`${root}/`))) {
        pids.add(currentPid);
      }
    }
  }
  return { status: "ok", pids };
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
    const result = yield* readProcessStartTime(pid, platform, hostEnv);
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
    const observed = yield* readProcessStartTime(proof.pid, platform, hostEnv);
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
