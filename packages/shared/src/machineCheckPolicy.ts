// @effect-diagnostics nodeBuiltinImport:off - Shared with standalone landing tooling.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

const CHECK_MEMORY_FLOOR = 6 * 1024 ** 3;
export const DEFAULT_WARM_CHECKOUTS = 2;
export const WARM_CHECKOUTS_ENV = "T3_LANDING_WARM_CHECKOUTS";
export const CHECKOUTS_FOLDER = "t3-landing-checkouts";

interface CheckPolicy {
  readonly slots: number;
  readonly nice: number;
  readonly max_workers: number;
  readonly min_available_memory_gib: number;
  readonly workloads: ReadonlyArray<string>;
}

interface MachinePolicy {
  readonly settings: CheckPolicy | null;
  readonly linuxServer?: boolean;
  readonly disabledReason?: string;
}
const unmanaged: MachinePolicy = { settings: null };
const disabled = (disabledReason: string): MachinePolicy => ({ settings: null, disabledReason });

const workloads = [
  "node",
  "ts",
  "vitest",
  "agent-config",
  "linux",
  "docker",
  "dotnet",
  "testcontainers",
];
const policyKeys = ["slots", "nice", "max_workers", "min_available_memory_gib", "workloads"];
const hostKey = (name: string) => name.trim().toLowerCase().split(".")[0];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const integerIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

function decodePolicy(value: unknown, machine: Record<string, unknown>): MachinePolicy {
  if (value === undefined) return unmanaged;
  if (!isRecord(value)) return disabled("check_slots must be an object");
  const { slots, nice, max_workers, min_available_memory_gib, workloads: allowed } = value;
  const mac = machine.os === "macos";
  const linuxServer = machine.os === "linux" && machine.category === "personal-server";
  const maxSlots = mac ? 4 : 16;
  const minNice = mac ? 10 : 0;
  const maxWorkers = mac ? 4 : 16;
  if (Object.keys(value).some((key) => !policyKeys.includes(key))) {
    return disabled("check_slots has an unknown setting");
  }
  if (!integerIn(slots, 1, maxSlots)) return disabled(`check_slots.slots must be 1–${maxSlots}`);
  if (!integerIn(nice, minNice, 19)) return disabled(`check_slots.nice must be ${minNice}–19`);
  if (!integerIn(max_workers, 1, maxWorkers)) {
    return disabled(`check_slots.max_workers must be 1–${maxWorkers}`);
  }
  if (
    typeof min_available_memory_gib !== "number" ||
    !Number.isFinite(min_available_memory_gib) ||
    min_available_memory_gib < 6
  ) {
    return disabled("check_slots.min_available_memory_gib must be at least 6");
  }
  if (
    !Array.isArray(allowed) ||
    allowed.length === 0 ||
    new Set(allowed).size !== allowed.length ||
    !allowed.every(
      (kind: unknown): kind is string => typeof kind === "string" && workloads.includes(kind),
    )
  ) {
    return disabled(
      "check_slots.workloads must be nonempty and contain unique, supported workloads",
    );
  }
  if (
    !linuxServer &&
    allowed.some((kind) => ["linux", "docker", "testcontainers"].includes(kind))
  ) {
    return disabled(
      "check_slots.workloads may include linux, docker or testcontainers only on a Linux personal server",
    );
  }
  return {
    ...(linuxServer ? { linuxServer: true } : {}),
    settings: { slots, nice, max_workers, min_available_memory_gib, workloads: allowed },
  };
}

type PolicyFile = "fleet.json" | "machine-config.json";
const policyPath = (home: string, file: PolicyFile) => NodePath.join(home, ".agents", file);

/** For scripts: this waits for the disk. The server uses `loadMachineCheckPolicy`. */
export function readMachineCheckPolicy(
  home = NodeOS.homedir(),
  hostname = NodeOS.hostname(),
): MachinePolicy {
  return decodeMachinePolicy(hostname, (file) =>
    NodeFS.readFileSync(policyPath(home, file), "utf8"),
  );
}

export async function loadMachineCheckPolicy(
  home: string,
  hostname: string,
): Promise<MachinePolicy> {
  const load = (file: PolicyFile) =>
    NodeFS.promises.readFile(policyPath(home, file), "utf8").then(
      (text) => () => text,
      (error: unknown) => () => {
        throw error;
      },
    );
  const [fleet, manifest] = await Promise.all([load("fleet.json"), load("machine-config.json")]);
  return decodeMachinePolicy(hostname, (file) => (file === "fleet.json" ? fleet : manifest)());
}

function decodeMachinePolicy(
  hostname: string,
  readText: (file: PolicyFile) => string,
): MachinePolicy {
  let reading: PolicyFile = "fleet.json";
  const read = (file: PolicyFile): Record<string, unknown> => {
    reading = file;
    const value: unknown = JSON.parse(readText(file).replace(/^\uFEFF/, ""));
    if (!isRecord(value) || !isRecord(value.machines)) throw new SyntaxError();
    return value;
  };
  try {
    const fleet = Object.entries(record(read("fleet.json").machines));
    const key = hostKey(hostname);
    const match =
      fleet.find(([name]) => hostKey(name) === key) ??
      fleet.find(([, entry]) => {
        const { aliases } = record(entry);
        return (
          Array.isArray(aliases) &&
          aliases.some((alias: unknown) => typeof alias === "string" && hostKey(alias) === key)
        );
      });
    if (match === undefined) return unmanaged;
    const [name, entry] = match;
    const machine = record(entry);
    if (machine.category === "corporate-work" || record(machine.traits).work === true) {
      return disabled("fleet.json identifies this host as a job machine");
    }
    const manifest = Object.entries(record(read("machine-config.json").machines));
    const keys = [name, ...(Array.isArray(machine.aliases) ? machine.aliases : [])]
      .filter((alias): alias is string => typeof alias === "string")
      .map(hostKey);
    const policy = manifest.find(([host]) => keys.includes(hostKey(host)))?.[1];
    return decodePolicy(record(policy).check_slots, machine);
  } catch (error) {
    const code = record(error).code;
    if (code === "ENOENT") return unmanaged;
    if (error instanceof SyntaxError) return disabled(`~/.agents/${reading} is malformed`);
    return disabled(
      `could not read ~/.agents/${reading}${typeof code === "string" ? ` (${code})` : ""}`,
    );
  }
}

export function machineBudgetSlots(
  cores = NodeOS.availableParallelism(),
  totalBytes = NodeOS.totalmem(),
) {
  return Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(totalBytes / CHECK_MEMORY_FLOOR)));
}

export function landingCheckPolicyProblem(policy: MachinePolicy): string | undefined {
  if (policy.disabledReason !== undefined) return policy.disabledReason;
  if (policy.settings !== null) {
    const missing = ["node", "ts", "vitest"].filter(
      (kind) => !policy.settings?.workloads.includes(kind),
    );
    if (missing.length > 0)
      return `check_slots.workloads lacks ${missing.join(", ")} for CodeShip checks`;
  }
  return undefined;
}

export function landingCheckSlots(
  policy: MachinePolicy,
  env: NodeJS.ProcessEnv,
  cores?: number,
  totalBytes?: number,
): number {
  if (landingCheckPolicyProblem(policy) !== undefined) return 0;
  if (policy.settings !== null) return policy.settings.slots;
  const override = Object.entries(env).find(([key]) => key.toUpperCase() === WARM_CHECKOUTS_ENV);
  const slots = Number(override?.[1]);
  return integerIn(slots, 1, Number.MAX_SAFE_INTEGER)
    ? slots
    : Math.min(DEFAULT_WARM_CHECKOUTS, machineBudgetSlots(cores, totalBytes));
}

export function checkMemoryFloor(settings: CheckPolicy | null): number {
  return (settings?.min_available_memory_gib ?? 6) * 1024 ** 3;
}

export function checkMemoryAvailable(
  availableBytes: number | null,
  memoryShort: boolean,
  floor = CHECK_MEMORY_FLOOR,
): boolean {
  return (
    memoryShort === false &&
    availableBytes !== null &&
    Number.isFinite(availableBytes) &&
    availableBytes >= floor
  );
}

export function checkNicePrefix(
  policy: CheckPolicy | null,
  platform: NodeJS.Platform,
  readPriority = NodeOS.getPriority,
): string[] {
  if (policy === null || policy.nice === 0 || (platform !== "linux" && platform !== "darwin"))
    return [];
  const delta = Math.min(policy.nice, Math.max(0, 19 - readPriority()));
  return delta > 0 ? ["/usr/bin/nice", "-n", String(delta)] : [];
}

export function checkWorkerLimit(
  settings: Pick<CheckPolicy, "slots" | "max_workers">,
  cores = NodeOS.availableParallelism(),
) {
  return Math.min(settings.max_workers, Math.max(1, Math.floor(cores / settings.slots)));
}

export function checkCommandResources(
  policy: MachinePolicy | undefined,
  platform: string,
  env: Readonly<Record<string, string>>,
  nowMs: number,
  cores = NodeOS.availableParallelism(),
) {
  if (
    platform !== "linux" ||
    !policy?.linuxServer ||
    !policy.settings ||
    !cpuWeightsActive(env[CPU_WEIGHTS_ENV], nowMs)
  )
    return { innerLoop: false, env };
  const ceiling = checkWorkerLimit(policy.settings, cores);
  const clamp = (value: string | undefined) => {
    const requested = Number(value);
    return String(
      Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, ceiling) : ceiling,
    );
  };
  return {
    innerLoop: true,
    env: {
      ...env,
      GOMAXPROCS: clamp(env.GOMAXPROCS),
      ...(env.T3CODE_TEST_MAX_WORKERS === undefined
        ? {}
        : { T3CODE_TEST_MAX_WORKERS: clamp(env.T3CODE_TEST_MAX_WORKERS) }),
    },
  };
}

/** CPU weight of each class of landing check; the default weight of a cgroup is 100. */
export const CHECK_CPU_WEIGHTS = {
  turn: 1000,
  speculative: 300,
  preWait: 100,
  innerLoop: 20,
} as const;
type CheckClass = keyof typeof CHECK_CPU_WEIGHTS;
export const CPU_WEIGHTS_ENV = "T3_LANDING_CPU_WEIGHTS";
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `on` and `off` force the weights; anything else alternates two UTC days on, two off, so a comparison of the two
 * needs no flipping and covers the same hours of the day.
 */
export function cpuWeightsActive(mode: string | undefined, nowMs: number): boolean {
  const value = mode?.trim().toLowerCase();
  if (value === "on") return true;
  if (value === "off") return false;
  return Math.floor(nowMs / DAY_MS) % 4 < 2;
}

/**
 * Runs a check in its own systemd scope so the kernel gives the lease holder's checks more CPU than the ones queued
 * behind it; `nice` cannot, since autogroup makes it count within a session only. Empty off Linux and when `enabled`
 * is false.
 */
export function checkScopePrefix(
  checkClass: CheckClass,
  platform: NodeJS.Platform,
  enabled: boolean,
): string[] {
  if (!enabled || platform !== "linux") return [];
  return [
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "--slice=app-t3code-agents.slice",
    "-p",
    `CPUWeight=${CHECK_CPU_WEIGHTS[checkClass]}`,
  ];
}

/** The `some avg10` CPU pressure percentage from the text of /proc/pressure/cpu, or null. */
export function parseCpuPressure(text: string): number | null {
  const match = /^some .*?avg10=(\d+(?:\.\d+)?)/m.exec(text);
  return match ? Number(match[1]) : null;
}

export function landingCheckoutsRoot(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const platformCache = {
    darwin: NodePath.join(home, "Library", "Caches"),
    win32: env.LOCALAPPDATA || NodePath.join(home, "AppData", "Local"),
  };
  return NodePath.join(
    env.XDG_CACHE_HOME ||
      platformCache[platform as keyof typeof platformCache] ||
      NodePath.join(home, ".cache"),
    CHECKOUTS_FOLDER,
  );
}

const lockProbeSource = `
const { statSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
let busy = 0;
for (const lock of workerData) {
  let db;
  try {
    db = new DatabaseSync(lock, { readOnly: true });
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
  } catch (error) {
    const code = error.errcode & 0xff;
    if (code === 5) busy += 1;
    else if (code !== 14 || statSync(lock, { throwIfNoEntry: false }) !== undefined) throw error;
  } finally {
    db?.close();
  }
}
parentPort.postMessage(busy);
`;

/**
 * Read-only lock probes also see landers launched outside the server, including over SSH. SQLite opens files only
 * synchronously, so a worker does it: the server counts these on every capacity read. Aborting stops the worker.
 */
export async function countBusyLandingCheckouts(
  root: string,
  signal?: AbortSignal,
): Promise<number> {
  const entries = async (folder: string) => {
    try {
      return await NodeFS.promises.readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (record(error).code === "ENOENT") return [];
      throw error;
    }
  };
  const clones = (await entries(root)).filter(
    (clone) => clone.isDirectory() && /^[0-9a-f]{16}$/.test(clone.name),
  );
  const locks = await Promise.all(
    clones.map(async (clone) => {
      const folder = NodePath.join(root, clone.name);
      return (await entries(folder))
        .filter((file) => file.isFile() && /^(?:\d+|extra-[0-9a-f-]{36})\.lock$/.test(file.name))
        .map((file) => NodePath.join(folder, file.name));
    }),
  );
  const workerData = locks.flat();
  if (workerData.length === 0) return 0;
  signal?.throwIfAborted();
  const worker = new NodeWorkerThreads.Worker(lockProbeSource, { eval: true, workerData });
  const stop = () => void worker.terminate();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) =>
        reject(new Error(`The landing lock probe ended without a count (exit code ${code}).`)),
      );
    });
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
