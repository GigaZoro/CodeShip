import { MACHINE_ACCENT_DARK_RAIL_COLORS } from "@t3tools/client-runtime/connection";
import { describe, expect, it } from "vite-plus/test";

import { identityRailTag, machineIdentityRail, projectIdentityRail } from "./identityRail";
import { IDENTITY_RAIL_COLORS } from "./projectIconColors";
import { deriveProjectIdentity } from "./projectIdentity";

describe("identity rail", () => {
  it("hashes the same project to the same curated colour and spreads different ones", () => {
    const rail = (title: string) =>
      projectIdentityRail({ projectTitle: title, projectIconColor: null }).color;
    expect(rail("t3 code")).toBe(rail("t3 code"));
    const curated = new Set<string>(IDENTITY_RAIL_COLORS.map(({ value }) => value));
    const colors = Array.from({ length: 60 }, (_, index) => rail(`project-${index}`));
    expect(colors.every((color) => curated.has(color))).toBe(true);
    expect(new Set(colors).size).toBeGreaterThan(6);
  });

  it("keeps status hues out of the curated project set", () => {
    const values = IDENTITY_RAIL_COLORS.map(({ value }) => value) as string[];
    for (const excluded of ["gray", "red", "rose", "orange", "amber", "yellow"]) {
      expect(values).not.toContain(excluded);
    }
  });

  it("draws the rail in the project's icon colour, set or automatic", () => {
    const input = { projectTitle: "T3 Code", projectIconColor: null } as const;
    expect(projectIdentityRail({ ...input, projectIconColor: "violet" }).color).toBe("violet");
    expect(projectIdentityRail(input).color).toBe(deriveProjectIdentity("T3 Code").color);
    for (let index = 0; index < 40; index += 1) {
      const title = `project-${index}`;
      expect(projectIdentityRail({ projectTitle: title, projectIconColor: null }).color).toBe(
        deriveProjectIdentity(title).color,
      );
    }
  });

  it.each([
    ["red", "pink"],
    ["rose", "pink"],
    ["orange", "lime"],
    ["amber", "lime"],
    ["yellow", "lime"],
    ["gray", "gray"],
  ] as const)("draws a %s project's rail in %s, outside the status bands", (picked, rail) => {
    expect(projectIdentityRail({ projectTitle: "T3 Code", projectIconColor: picked }).color).toBe(
      rail,
    );
  });

  it("draws the machine rail in the badge colour with the badge initial", () => {
    expect(machineIdentityRail({ color: "#0369a1", initial: "BB" })).toEqual({
      color: "#0369a1",
      light: "#0369a1",
      dark: MACHINE_ACCENT_DARK_RAIL_COLORS["#0369a1"],
      tag: "BB",
    });
  });

  it.each([
    ["Build Box", "BB"],
    ["Mac mini studio", "MMS"],
    ["codeship", "CO"],
    ["  ", "--"],
  ])("derives the tag of %s as %s", (name, tag) => {
    expect(identityRailTag(name)).toBe(tag);
  });
});
