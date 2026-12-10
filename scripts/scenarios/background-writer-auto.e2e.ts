import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Auto stays selected for branch names after reopening Settings",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const models = "/settings/providers?tab=models";
    await t3.open(models);
    const label = "Commit and pull request writing model";
    await screen.getByRole("button", label, { exact: true }).tap();
    await browser.keyboard.type("Auto");
    await browser.keyboard.press("Enter");
    await expect(screen.getByRole("button", `${label}, Auto`, { exact: true })).toBeVisible();
    await app.open(models);
    await expect(screen.getByRole("button", `${label}, Auto`, { exact: true })).toBeVisible();
    await app.screenshot("background-writer-auto");
  },
);
