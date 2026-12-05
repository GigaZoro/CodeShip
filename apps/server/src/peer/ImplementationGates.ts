const GIB = 1024 ** 3;
const RESERVED_BYTES = 4 * GIB;
const BYTES_PER_SEAT = 4 * GIB;
const CORES_PER_SEAT = 2;

export function deriveMachineBudget(totalMemoryBytes: number, cores: number, rawOverride?: string) {
  const memorySeats = Math.max(0, Math.floor((totalMemoryBytes - RESERVED_BYTES) / BYTES_PER_SEAT));
  const cpuSeats = Math.max(0, Math.floor(cores / CORES_PER_SEAT));
  const parsed = Number(rawOverride);
  const override =
    /^\d+$/.test(rawOverride?.trim() ?? "") && Number.isSafeInteger(parsed) ? parsed : null;
  return {
    totalMemoryBytes,
    cores,
    memorySeats,
    cpuSeats,
    override,
    limit: override ?? Math.min(cpuSeats, memorySeats),
  };
}

export function machineHasSeats(limit: number, occupied: number, requested: number) {
  return occupied + requested <= limit;
}

export function repoAllowsImplementation(finishedChanges: number, mainRed: boolean) {
  return finishedChanges < 2 && !mainRed;
}

export type AdmissionPurpose = "implementation" | "drain" | "review" | "broken_main";

export function implementationGateFailure(input: {
  readonly occupied: number;
  readonly limit: number;
  readonly requested: number;
  readonly purpose: AdmissionPurpose;
  readonly memoryShortage: boolean;
  readonly finishedChanges: number;
  readonly mainHealth: "red" | "green" | "unknown";
}) {
  if (input.memoryShortage && input.purpose !== "implementation") return "memory_short";
  if (input.requested === 0) return null;
  if (!machineHasSeats(input.limit, input.occupied, input.requested)) return "machine_full";
  if (input.purpose !== "implementation") return null;
  if (!repoAllowsImplementation(input.finishedChanges, input.mainHealth === "red")) {
    return input.mainHealth === "red" ? "main_red" : "landing_buffer_full";
  }
  return null;
}
