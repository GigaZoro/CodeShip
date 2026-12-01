import type { EnvironmentId } from "@t3tools/contracts";

/**
 * Badge backgrounds, each at least 4.5:1 against white text and at least 35° of hue from the
 * next, with one neutral, so two machines on screen never share a look-alike colour. Red and
 * amber stay out because status uses them.
 */
export const MACHINE_ACCENT_COLORS = [
  "#be185d",
  "#13861d",
  "#4d7c0f",
  "#047857",
  "#0369a1",
  "#4338ca",
  "#86198f",
  "#475569",
] as const;

/** The light-appearance rail is the badge colour itself; dark backgrounds need these lighter tones. */
export const MACHINE_ACCENT_DARK_RAIL_COLORS = {
  "#be185d": "#f472b6",
  "#13861d": "#52e05e",
  "#4d7c0f": "#a3e635",
  "#047857": "#34d399",
  "#0369a1": "#38bdf8",
  "#4338ca": "#818cf8",
  "#86198f": "#e879f9",
  "#475569": "#94a3b8",
} as const satisfies Record<(typeof MACHINE_ACCENT_COLORS)[number], string>;

export interface MachineAccent {
  readonly color: (typeof MACHINE_ACCENT_COLORS)[number];
  /** One letter or digit, or two where machines in view would share one. */
  readonly initial: string;
}

// FNV-1a: tiny, stable across platforms, and spreads similar ids apart.
function hashEnvironmentId(environmentId: EnvironmentId): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < environmentId.length; index += 1) {
    hash ^= environmentId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

const WORD = /[\p{L}\p{N}]+/gu;

function initialOf(label: string): string {
  return /[\p{L}\p{N}]/u.exec(label)?.[0]?.toLocaleUpperCase() ?? "?";
}

/** "Zoro Mac" reads "ZM", "Zoro-PC" "ZP", and a one-word "Studio" "ST". */
function twoLetterInitial(label: string): string {
  const words = label.match(WORD) ?? [];
  const first = words[0];
  if (first === undefined) return "?";
  const second = words[1]?.[0] ?? [...first][1] ?? "";
  return `${[...first][0]}${second}`.toLocaleUpperCase();
}

/** A stored override wins when it names one of the accent colours; anything else is ignored. */
export function applyMachineAccentOverride(
  accent: MachineAccent,
  override: string | undefined,
): MachineAccent {
  const color = MACHINE_ACCENT_COLORS.find((candidate) => candidate === override);
  return color === undefined ? accent : { ...accent, color };
}

/**
 * The machine's colour comes from its id, so two PCs that share a name and an icon still look
 * different, and the same machine looks the same on every client. The initial is the label's
 * first letter or digit, so colour is never the only cue.
 */
export function machineAccent(environmentId: EnvironmentId, label: string): MachineAccent {
  const color =
    MACHINE_ACCENT_COLORS[hashEnvironmentId(environmentId) % MACHINE_ACCENT_COLORS.length]!;
  return { color, initial: initialOf(label) };
}

/**
 * Accents for the machines a client knows, apart from each other: each keeps its own colour
 * unless an earlier machine (by id) has it, then takes the next free one, and machines whose
 * initials clash show two letters. With more machines than colours, colours repeat.
 */
export function machineAccents(
  machines: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
): ReadonlyMap<EnvironmentId, MachineAccent> {
  const sorted = [...machines].sort((left, right) =>
    left.environmentId < right.environmentId
      ? -1
      : left.environmentId > right.environmentId
        ? 1
        : 0,
  );
  const initialCounts = new Map<string, number>();
  for (const { label } of sorted) {
    const initial = initialOf(label);
    initialCounts.set(initial, (initialCounts.get(initial) ?? 0) + 1);
  }
  const taken = new Set<number>();
  const accents = new Map<EnvironmentId, MachineAccent>();
  for (const { environmentId, label } of sorted) {
    let slot = hashEnvironmentId(environmentId) % MACHINE_ACCENT_COLORS.length;
    if (taken.size < MACHINE_ACCENT_COLORS.length) {
      while (taken.has(slot)) slot = (slot + 1) % MACHINE_ACCENT_COLORS.length;
      taken.add(slot);
    }
    const initial = initialOf(label);
    accents.set(environmentId, {
      color: MACHINE_ACCENT_COLORS[slot]!,
      initial: (initialCounts.get(initial) ?? 0) > 1 ? twoLetterInitial(label) : initial,
    });
  }
  return accents;
}
