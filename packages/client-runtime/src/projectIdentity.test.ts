import { ProjectIconColor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  IDENTITY_RAIL_HEX,
  deriveProjectIdentity,
  identityRailColorOf,
} from "./projectIdentity.ts";

// What the 18-way hash picked before status hues were swapped out.
const ORIGINAL_COLORS = [
  ["t3code", "teal"],
  ["Auto Monogram", "lime"],
  ["blitzdiff", "pink"],
  ["uoalbumdotclub", "gray"],
  ["  Tagium  ", "lime"],
  ["Café Ünïcode", "fuchsia"],
  ["web2 app", "emerald"],
] as const;

describe("deriveProjectIdentity", () => {
  it("keeps a project's original colour unless it was a status hue", () => {
    const titles = [
      ...ORIGINAL_COLORS.map(([title]) => title),
      ...Array.from({ length: 80 }, (_, i) => `project-${i}`),
    ];
    const original = (title: string) => {
      const seed = title.normalize("NFKC").trim().toLocaleLowerCase("en-US") || "project";
      let index = 0;
      for (const glyph of seed) {
        index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
      }
      return ProjectIconColor.literals[index]!;
    };
    for (const title of titles) {
      expect(deriveProjectIdentity(title).color).toBe(identityRailColorOf(original(title)));
    }
    for (const [title, color] of ORIGINAL_COLORS) {
      expect(deriveProjectIdentity(title).color).toBe(color);
    }
    expect(new Set(titles.map((title) => deriveProjectIdentity(title).color)).size).toBeGreaterThan(
      8,
    );
  });

  it("only ever picks a colour that has a rail tone", () => {
    for (let index = 0; index < 80; index += 1) {
      expect(IDENTITY_RAIL_HEX).toHaveProperty(deriveProjectIdentity(`p${index}`).color);
    }
  });

  it.each([
    ["red", "pink"],
    ["rose", "pink"],
    ["orange", "lime"],
    ["amber", "lime"],
    ["yellow", "lime"],
    ["gray", "gray"],
    ["blue", "blue"],
  ] as const)("draws %s as %s", (picked, rail) => {
    expect(identityRailColorOf(picked)).toBe(rail);
  });

  it.each([
    ["t3code", "T3"],
    ["Auto Monogram", "AM"],
    ["web2 app", "W2"],
    ["Café Ünïcode", "CÜ"],
    // One ideograph already reads as a compact mark.
    ["健康顾问", "健"],
    ["", "PR"],
  ] as const)("derives %j's monogram as %s", (title, monogram) => {
    expect(deriveProjectIdentity(title).monogram).toBe(monogram);
  });
});
