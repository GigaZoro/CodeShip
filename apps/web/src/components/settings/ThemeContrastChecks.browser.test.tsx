import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { getStandardThemeColors, type ThemeColors } from "../../themePalette";
import { ThemeContrastChecks } from "./ThemeContrastChecks";

function Harness({ initial }: { initial: ThemeColors }) {
  const [colors, setColors] = useState(initial);
  const [undo, setUndo] = useState<ThemeColors | null>(null);
  return (
    <ThemeContrastChecks
      colors={colors}
      diffToolFailures={[]}
      greyscale={false}
      onFix={(fixed) => {
        setUndo(colors);
        setColors(fixed);
      }}
      onGreyscaleChange={() => {}}
      onUndo={undo ? () => (setColors(undo), setUndo(null)) : null}
    />
  );
}

describe("ThemeContrastChecks", () => {
  it("fixes a failing pair in one click and undoes the fix", async () => {
    const standard = getStandardThemeColors("light");
    await using screen = await render(
      <Harness initial={{ ...standard, accentForeground: standard.accent }} />,
      // A pure component: nothing here reads the router.
      { router: false },
    );
    const fix = screen.getByRole("button", { name: /Fix contrast of .* on / });
    await expect.element(fix).toBeVisible();

    await userEvent.click(fix);
    await expect.element(screen.getByText("All text and controls meet WCAG AA.")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Undo contrast fix" }));
    await expect.element(screen.getByRole("button", { name: /Fix contrast of/ })).toBeVisible();
  });
});
