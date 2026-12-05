import { displayable, wcagContrast } from "culori";
import { expect, it } from "vite-plus/test";

import { accountChipColors } from "./accountChipColors";

it("keeps every account chip hue readable and within sRGB", () => {
  for (let hue = 0; hue < 360; hue += 1) {
    const { color, backgroundColor } = accountChipColors(hue);
    expect(wcagContrast(color, backgroundColor), `hue ${hue}`).toBeGreaterThanOrEqual(4.5);
    expect(displayable(color), `text at hue ${hue}`).toBe(true);
    expect(displayable(backgroundColor), `background at hue ${hue}`).toBe(true);
  }
});
