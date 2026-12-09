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

/**
 * The machine judges the seats a start takes; the repository gates judge only the slot it adds to
 * that repository. A child sharing a seat with another repository's work still opens a slot here.
 */
export function implementationGateFailure(input: {
  readonly occupied: number;
  readonly limit: number;
  readonly requestedSeats: number;
  readonly requestedSlots: number;
  readonly drainsBuffer: boolean;
  readonly finishedChanges: number;
  readonly mainHealth: "red" | "green" | "unknown";
}) {
  if (
    input.requestedSeats > 0 &&
    !machineHasSeats(input.limit, input.occupied, input.requestedSeats)
  ) {
    return "machine_full";
  }
  // Draining passes only the repository gates: the machine still has to run it.
  if (input.requestedSlots === 0 || input.drainsBuffer) return null;
  if (!repoAllowsImplementation(input.finishedChanges, input.mainHealth === "red")) {
    return input.mainHealth === "red" ? "main_red" : "landing_buffer_full";
  }
  return null;
}
