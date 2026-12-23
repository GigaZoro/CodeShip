import { isMacPlatform } from "@t3tools/shared/keybindingMatching";
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A thread started with only a terminal excerpt gets a title in the app's language",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/general");
    await screen.getByLabel("Language", { exact: true }).tap();
    await screen.getByText("Українська", { exact: true }).tap();
    await screen.getByLabel("Мова", { exact: true }).waitFor();

    await t3.open();
    const toggle = screen.getByRole("button", "Показати або сховати панель терміналу");
    await toggle.tap();
    const input = browser.locator(
      '[aria-label="Введення термінала"][data-workspace-focus-default]',
    );
    await input.waitFor();
    await input.focus();
    await browser.keyboard.type("printf 'first\\nsecond\\n'\n");
    const mac = isMacPlatform(await browser.evaluate<string>("navigator.platform"));
    await browser.keyboard.press(mac ? "Meta+A" : "Control+Shift+A");
    await browser.locator("canvas.cursor-text").secondaryTap();
    await screen.getByText("Додати до чату", { exact: true }).tap();

    const excerpt = browser.locator('[data-testid="composer-editor"]').getByText(/ряд(?:ок|к)/i);
    await excerpt.waitFor();
    const expectedTitle = (await excerpt.textContent())!.trim();
    await app.screenshot("terminal-excerpt-draft-row");
    await expect(browser.locator('[data-testid="sidebar-draft-row"]')).toContainText(expectedTitle);
    await toggle.tap();
    await screen.getByRole("button", "Надіслати повідомлення", { exact: true }).tap();
    await browser.locator("[data-thread-title-chevron]").waitFor({ state: "attached" });
    const title = screen.getByRole("navigation", "Навігація чату").getByRole("heading");

    await app.screenshot("terminal-excerpt-and-thread-title");
    await expect(title).toHaveText(expectedTitle);
  },
);
