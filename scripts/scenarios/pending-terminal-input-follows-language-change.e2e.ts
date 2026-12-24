import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Language changes update the terminal input label during and after setup",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Terminal work", messages: ["Start"] });

    // Hold the symbols font while the flag is set so we can assert the pending input before setup completes.
    await browser.addInitScript(() => {
      const load = FontFace.prototype.load;
      const ready = new Promise<void>((resolve) => {
        window.addEventListener("release-terminal-font", () => resolve(), { once: true });
      });
      FontFace.prototype.load = function () {
        return sessionStorage.getItem("scenario-hold-terminal-font") === "1" &&
          this.family.includes("Symbols Nerd Font Mono")
          ? ready.then(() => load.call(this))
          : load.call(this);
      };
    });

    await t3.open(thread);
    await browser.evaluate(() => {
      sessionStorage.setItem("scenario-hold-terminal-font", "1");
      return null;
    });
    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const pendingInput = browser.locator(".t3-ghostty-input:not([data-workspace-focus-default])");
    await expect(pendingInput).toHaveAttribute("aria-label", "Terminal input");
    await browser.evaluate(() => {
      sessionStorage.removeItem("scenario-hold-terminal-font");
      window.dispatchEvent(new Event("release-terminal-font"));
      return null;
    });
    const readyInput = browser.locator(".t3-ghostty-input[data-workspace-focus-default]");
    await expect(readyInput).toHaveAttribute("aria-label", "Terminal input");
    await screen.getByRole("button", "Toggle terminal drawer").tap();

    // Changing language in T3.CodeShip reloads the app, so switch in Settings and reopen the thread.
    await screen.getByRole("button", "Settings", { exact: true }).tap();
    await screen.getByLabel("Language", { exact: true }).tap();
    await screen.getByText("Українська", { exact: true }).tap();
    await screen.getByLabel("Мова", { exact: true }).waitFor();

    await browser.evaluate(() => {
      sessionStorage.setItem("scenario-hold-terminal-font", "1");
      return null;
    });
    await t3.open(thread);
    await screen.getByRole("button", "Показати або сховати панель терміналу").tap();
    await app.screenshot("pending-terminal-input-after-language-change");
    await expect(pendingInput).toHaveAttribute("aria-label", "Введення термінала");
    await browser.evaluate(() => {
      sessionStorage.removeItem("scenario-hold-terminal-font");
      window.dispatchEvent(new Event("release-terminal-font"));
      return null;
    });
    await expect(readyInput).toHaveAttribute("aria-label", "Введення термінала");
    await screen.getByRole("button", "Показати або сховати панель терміналу").tap();

    await screen.getByRole("button", "Налаштування", { exact: true }).tap();
    await screen.getByLabel("Мова", { exact: true }).tap();
    await screen.getByText("English", { exact: true }).tap();
    await screen.getByLabel("Language", { exact: true }).waitFor();
    await t3.open(thread);
    await screen.getByRole("button", "Toggle terminal drawer").tap();
    await expect(readyInput).toHaveAttribute("aria-label", "Terminal input");
  },
);
