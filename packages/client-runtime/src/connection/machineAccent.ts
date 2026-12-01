import type { EnvironmentId } from "@t3tools/contracts";

/**
 * Badge backgrounds, each at least 4.5:1 against white text and at least 35° of hue from the
 * next, with one neutral, so two machines on screen never share a look-alike colour. Red and
 * amber stay out because status uses them.
 */
export const MACHINE_ACCENT_COLORS = [
  "#be185d",
  "#13831c",
  "#4d7c0f",
  "#047857",
  "#0369a1",
  "#4338ca",
  "#86198f",
  "#475569",
] as const;

/** The light-appearance rail is the badge colour itself; dark backgrounds need these lighter tones. */
export const MACHINE_ACCENT_DARK_RAIL_COLORS = {
  "#be185d": "#f579ba",
  "#13831c": "#52e05e",
  "#4d7c0f": "#a3e635",
  "#047857": "#34d399",
  "#0369a1": "#38bdf8",
  "#4338ca": "#939cf9",
  "#86198f": "#e879f9",
  "#475569": "#95a4b9",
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

/** The accent colour a stored override names, or undefined for anything else. */
export function machineAccentOverrideColor(
  override: string | undefined,
): MachineAccent["color"] | undefined {
  return MACHINE_ACCENT_COLORS.find((candidate) => candidate === override);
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
 * Accents for the machines a client knows, apart from each other: a machine with a valid override
 * shows it, and the rest each keep their own colour unless an override or an earlier machine (by
 * id) has it, then take the next free one. Machines whose initials clash show two letters. With
 * more machines than colours, colours repeat.
 */
export function machineAccents(
  machines: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
  overrides: Readonly<Record<string, string>> = {},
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
  const overridden = new Map<EnvironmentId, MachineAccent["color"]>();
  for (const { environmentId } of sorted) {
    const color = machineAccentOverrideColor(overrides[environmentId]);
    if (color === undefined) continue;
    overridden.set(environmentId, color);
    taken.add(MACHINE_ACCENT_COLORS.indexOf(color));
  }
  const accents = new Map<EnvironmentId, MachineAccent>();
  for (const { environmentId, label } of sorted) {
    let color = overridden.get(environmentId);
    if (color === undefined) {
      let slot = hashEnvironmentId(environmentId) % MACHINE_ACCENT_COLORS.length;
      if (taken.size < MACHINE_ACCENT_COLORS.length) {
        while (taken.has(slot)) slot = (slot + 1) % MACHINE_ACCENT_COLORS.length;
        taken.add(slot);
      }
      color = MACHINE_ACCENT_COLORS[slot]!;
    }
    const initial = initialOf(label);
    accents.set(environmentId, {
      color,
      initial: (initialCounts.get(initial) ?? 0) > 1 ? twoLetterInitial(label) : initial,
    });
  }
  return accents;
}
