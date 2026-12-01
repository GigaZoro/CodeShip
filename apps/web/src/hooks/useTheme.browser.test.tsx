import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { THEME_APPEARANCE_MODE_STORAGE_KEY, THEME_SCHEDULE_STORAGE_KEY } from "../themePalette";
import { setAppearanceMode, setAppearanceSchedule, useTheme } from "./useTheme";

function AppearanceProbe() {
  const { resolvedTheme } = useTheme();
  return <p>{resolvedTheme}</p>;
}

describe("scheduled appearance", () => {
  it("switches from day to night at the boundary without a reload", async () => {
    await using screen = await render(<AppearanceProbe />, { router: false }); // no links here
    using _timers = fakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 10, 30, 18, 59, 58));
      await act(() => {
        setAppearanceSchedule({ dayStart: "07:00", nightStart: "19:00" });
        setAppearanceMode("scheduled");
      });
      await expect.element(screen.getByText("light")).toBeVisible();
      expect(document.documentElement.classList.contains("dark")).toBe(false);

      await act(() => vi.advanceTimersByTime(2_000));

      await expect.element(screen.getByText("dark")).toBeVisible();
      expect(document.documentElement.classList.contains("dark")).toBe(true);
    } finally {
      setAppearanceMode("system");
      window.localStorage.removeItem(THEME_SCHEDULE_STORAGE_KEY);
      window.localStorage.removeItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
    }
  });
});
