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
  readonly mainHealth: "red" | "green" | "unknown";
}) {
  // Red main goes first: freed seats do not clear it, so a start it refuses is never held for a
  // seat. A draining start passes it, though the machine still has to run it. Changes waiting to
  // land never refuse a start: a stale pull request would stop every start in the repository.
  if (input.requestedSlots > 0 && !input.drainsBuffer && input.mainHealth === "red")
    return "main_red";
  if (
    input.requestedSeats > 0 &&
    !machineHasSeats(input.limit, input.occupied, input.requestedSeats)
  ) {
    return "machine_full";
  }
  return null;
}
