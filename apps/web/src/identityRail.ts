import type { ProjectIconColor } from "@t3tools/contracts";
import {
  MACHINE_ACCENT_DARK_RAIL_COLORS,
  type MachineAccent,
} from "@t3tools/client-runtime/connection";

import { identityRailColorOf, identityRailHex } from "./projectIconColors";
import { deriveProjectIdentity } from "./projectIdentity";

export interface IdentityRailMark {
  readonly color: string;
  readonly light: string;
  readonly dark: string;
  /** One to three capitals, shown where colours are forced. */
  readonly tag: string;
}

/** Initials of up to three words, or the first two letters of a single word. */
export function identityRailTag(name: string): string {
  const words = name.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
  const letters =
    words.length > 1
      ? words.slice(0, 3).map((word) => Array.from(word)[0] ?? "")
      : Array.from(words[0] ?? "").slice(0, 2);
  return letters.join("").toLocaleUpperCase("en-US") || "--";
}

/** The machine's rail is its badge colour, so one machine never shows two colours. */
export function machineIdentityRail(accent: MachineAccent): IdentityRailMark {
  return {
    color: accent.color,
    light: accent.color,
    dark: MACHINE_ACCENT_DARK_RAIL_COLORS[accent.color],
    tag: accent.initial,
  };
}

export function projectIdentityRail(input: {
  readonly projectTitle: string;
  readonly projectIconColor: ProjectIconColor | null;
}): IdentityRailMark {
  const color = identityRailColorOf(
    input.projectIconColor ?? deriveProjectIdentity(input.projectTitle).color,
  );
  const hex = identityRailHex(color);
  return { color, ...hex, tag: identityRailTag(input.projectTitle) };
}
