import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  MACHINE_ACCENT_COLORS,
  MACHINE_ACCENT_DARK_RAIL_COLORS,
  applyMachineAccentOverride,
  machineAccent,
  machineAccents,
} from "./machineAccent.ts";

describe("machineAccent", () => {
  it("gives same-named machines their own colours from their ids", () => {
    const colors = new Set(
      ["env-a", "env-b", "env-c", "env-d"].map(
        (id) => machineAccent(EnvironmentId.make(id), "Zoro-PC").color,
      ),
    );
    expect(colors.size).toBeGreaterThan(1);
    expect(machineAccent(EnvironmentId.make("env-a"), "Renamed")).toEqual({
      color: machineAccent(EnvironmentId.make("env-a"), "Zoro-PC").color,
      initial: "R",
    });
  });

  it.each([
    ["zoro-PC", "Z"],
    ["  (mac) studio", "M"],
    ["2nd box", "2"],
    ["Ноутбук", "Н"],
    ["---", "?"],
  ])("uses the first letter or digit of %j", (label, initial) => {
    expect(machineAccent(EnvironmentId.make("env"), label).initial).toBe(initial);
  });
});

describe("machineAccents", () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((index) => {
      const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };

  it("keeps every colour readable under white text", () => {
    for (const color of MACHINE_ACCENT_COLORS) {
      expect(1.05 / (luminance(color) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps status hues out and every chromatic colour 35 degrees from the next", () => {
    const hue = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map(
        (index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255,
      );
      const max = Math.max(r!, g!, b!);
      const delta = max - Math.min(r!, g!, b!);
      const raw =
        max === r!
          ? ((g! - b!) / delta) % 6
          : max === g!
            ? (b! - r!) / delta + 2
            : (r! - g!) / delta + 4;
      return (raw * 60 + 360) % 360;
    };
    const hues = MACHINE_ACCENT_COLORS.filter((color) => color !== "#475569")
      .map(hue)
      .toSorted((left, right) => left - right);
    expect(hues.every((value) => value > 55 && value < 350)).toBe(true);
    for (let index = 1; index < hues.length; index += 1) {
      expect(hues[index]! - hues[index - 1]!).toBeGreaterThanOrEqual(35);
    }
  });

  it("has a dark rail tone for every accent", () => {
    expect(Object.keys(MACHINE_ACCENT_DARK_RAIL_COLORS).toSorted()).toEqual(
      [...MACHINE_ACCENT_COLORS].toSorted(),
    );
  });

  it("lets an override recolour an accent and ignores unknown values", () => {
    const accent = machineAccent(EnvironmentId.make("env-a"), "Mac");
    const other = MACHINE_ACCENT_COLORS.find((color) => color !== accent.color)!;
    expect(applyMachineAccentOverride(accent, other)).toEqual({ ...accent, color: other });
    expect(applyMachineAccentOverride(accent, "#b91c1c")).toBe(accent);
    expect(applyMachineAccentOverride(accent, undefined)).toBe(accent);
  });

  it("gives machines in view their own colours and two letters where initials clash", () => {
    const machines = ["Zoro Mac", "Zoro Linux", "Zoro-PC", "VPS"].map((label, index) => ({
      environmentId: EnvironmentId.make(`env-${index}`),
      label,
    }));
    const accents = machineAccents(machines);
    expect(machines.map(({ environmentId }) => accents.get(environmentId)?.initial)).toEqual([
      "ZM",
      "ZL",
      "ZP",
      "V",
    ]);
    expect(new Set([...accents.values()].map(({ color }) => color)).size).toBe(4);
  });

  it("does not move a machine's colour when an unrelated one appears", () => {
    const first = { environmentId: EnvironmentId.make("env-a"), label: "Mac" };
    const alone = machineAccents([first]).get(first.environmentId);
    expect(alone?.color).toBe(machineAccent(first.environmentId, first.label).color);
  });
});
