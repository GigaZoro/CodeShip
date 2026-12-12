import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A narrow chat keeps Find and the composer usable beside a long command",
  WEB,
  async ({ t3, browser, screen, app }) => {
    const project = await t3.project("chat-geometry");
    const thread = await t3.thread({
      project,
      title: "Перевірка виводу команди та довгих шляхів",
      model: "command-output",
      messages: ["Перевірте команду echo مرحبا " + "довга-назва-папки/".repeat(12)],
    });
    await browser.setViewport({ width: 1440, height: 900 });
    await t3.open(thread);
    await expect(screen.getByText("The command printed one JSON line.")).toBeVisible();
    await screen.getByRole("button", "node -e", { exact: false }).first().tap();
    await expect(screen.getByText('"requestId":"keep-me"', { exact: false })).toBeVisible();
    await screen.getByRole("button", /^Thread actions for/).tap();
    await screen.getByText("Find in thread", { exact: true }).tap();
    const find = screen.getByRole("searchbox", "Find in thread");
    await expect(find).toBeVisible();
    await find.fill("command");
    await app.screenshot("wide-chat");

    // Constrain the real canvas as a split pane does while keeping the desktop viewport.
    await browser.evaluate(`(() => {
      const pane = document.querySelector("[data-chat-composer-stack]").closest("[data-chat-canvas]");
      pane.style.maxInlineSize = "360px";
      return true;
    })()`);
    const geometry = () =>
      browser.evaluate<string[]>(`(() => {
      const stack = document.querySelector("[data-chat-composer-stack]");
      const pane = stack.closest("[data-chat-canvas]").getBoundingClientRect();
      const composer = stack.getBoundingClientRect();
      const search = document.querySelector("[data-thread-find-bar]");
      const box = search.getBoundingClientRect();
      const issues = [];
      if (pane.width > 361 || composer.width <= 0) issues.push("missing narrow pane");
      if (composer.width < pane.width * 0.85) issues.push("desktop gutters crowd the composer");
      if (box.bottom > composer.top) issues.push("Find covers composer");
      for (const bounds of [composer, box]) {
        if (bounds.left < pane.left - 1 || bounds.right > pane.right + 1) issues.push("outside pane");
      }
      const controls = [...search.querySelectorAll("button")].map(button => button.getBoundingClientRect());
      if (controls.length < 3) issues.push("missing Find controls");
      const middle = rect => (rect.top + rect.bottom) / 2;
      for (const [index, control] of controls.entries()) {
        if (control.width <= 0 || control.left < box.left || control.right > box.right) issues.push("clipped button");
        if (Math.abs(middle(control) - middle(box)) > 1) issues.push("misaligned button");
        if (controls.slice(index + 1).some(other => other.left < control.right && other.right > control.left)) issues.push("overlapping buttons");
      }
      return issues;
    })()`);
    try {
      await expect.poll(geometry).toEqual([]);
    } finally {
      await app.screenshot("split-chat");
    }
    await browser.keyboard.press("Escape");
    await expect(find).toBeHidden();
    await screen.getByRole("textbox").fill("Продовжити перевірку");
    await app.screenshot("split-composer");
  },
);
