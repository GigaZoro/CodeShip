import { expect, it } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import { Toggle, ToggleGroup } from "./toggle-group";

/** Paints the layers over each other on a canvas, as the page does, and returns the result. */
function flatten(layers: ReadonlyArray<string>): Array<number> {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  for (const layer of layers) {
    context.fillStyle = layer;
    context.fillRect(0, 0, 1, 1);
  }
  return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
}

function luminance(rgb: ReadonlyArray<number>): number {
  return rgb
    .map((value) => value / 255)
    .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
    .reduce((total, value, index) => total + value * [0.2126, 0.7152, 0.0722][index]!, 0);
}

function contrast(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const [light, dark] = [luminance(a), luminance(b)].toSorted((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

const view = (
  <main className="bg-background p-4">
    <ToggleGroup aria-label="Period" value={["day"]}>
      <Toggle value="day">Day</Toggle>
      <Toggle value="week">Week</Toggle>
    </ToggleGroup>
  </main>
);

it("keeps unselected segmented text at 4.5:1 on its track in both themes", async () => {
  await using screen = await render(view);
  const main = getComputedStyle(screen.getByRole("main").element());
  const group = getComputedStyle(screen.getByRole("group").element());
  const unselected = getComputedStyle(screen.getByRole("button", { name: "Week" }).element());
  const ratios: Record<string, number> = {};
  for (const dark of [false, true]) {
    document.documentElement.classList.toggle("dark", dark);
    // Colors transition, so wait for the theme change to settle before reading them.
    await expect.poll(() => document.getAnimations().length).toBe(0);
    const track = flatten([main.backgroundColor, group.backgroundColor]);
    const text = flatten([main.backgroundColor, group.backgroundColor, unselected.color]);
    ratios[dark ? "dark" : "light"] = contrast(text, track);
  }
  document.documentElement.classList.remove("dark");
  expect(ratios.light).toBeGreaterThanOrEqual(4.5);
  expect(ratios.dark).toBeGreaterThanOrEqual(4.5);
});

it("does not give a hovered unselected option the selected option's text color", async () => {
  await using screen = await render(view);
  const selected = getComputedStyle(screen.getByRole("button", { name: "Day" }).element());
  const week = screen.getByRole("button", { name: "Week" });
  const resting = getComputedStyle(week.element()).color;
  await userEvent.hover(week);
  // The color transitions, so wait for it to settle before comparing.
  await expect.poll(() => week.element().getAnimations().length, { timeout: 2_000 }).toBe(0);
  expect(getComputedStyle(week.element()).color).toBe(resting);
  expect(getComputedStyle(week.element()).color).not.toBe(selected.color);
});

it("marks the selected option with system colors under forced-colors: active and moves the cue with the selection", async () => {
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value: "active" }],
  });
  try {
    expect(window.matchMedia("(forced-colors: active)").matches).toBe(true);
    const group = (value: string) => (
      <main className="bg-background p-4">
        <ToggleGroup aria-label="Period" value={[value]}>
          <Toggle value="day">Day</Toggle>
          <Toggle value="week">Week</Toggle>
        </ToggleGroup>
      </main>
    );
    await using screen = await render(group("day"));
    const look = (name: string) => {
      const style = getComputedStyle(screen.getByRole("button", { name }).element());
      return `${style.backgroundColor}|${style.color}`;
    };
    const settle = () => expect.poll(() => document.getAnimations().length).toBe(0);
    await settle();
    const [dayOn, weekOff] = [look("Day"), look("Week")];
    expect(dayOn).not.toBe(weekOff);
    // Pin the cue to the system pair, so a plain Canvas fill cannot satisfy the comparison.
    const probe = document.createElement("div");
    probe.style.cssText = "background-color: Highlight; color: HighlightText";
    document.body.append(probe);
    const system = getComputedStyle(probe);
    const highlight = `${system.backgroundColor}|${system.color}`;
    probe.remove();
    expect(dayOn).toBe(highlight);

    await screen.rerender(group("week"));
    await settle();
    expect(look("Week")).toBe(dayOn);
    expect(look("Day")).toBe(weekOff);
  } finally {
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "forced-colors", value: "none" }],
    });
  }
});
