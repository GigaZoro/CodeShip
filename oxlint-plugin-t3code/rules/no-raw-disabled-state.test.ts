import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-disabled-state");

const reports = (count: number) => (output: string) => {
  assert.match(output, /toBeDisabled\(\)/);
  assert.equal(output.match(/no-raw-disabled-state/g)?.length, count);
};

describe("t3code/no-raw-disabled-state", () => {
  rule.valid(
    "allows the matchers, other selectors and text that only mentions the state",
    `
      const refresh = screen.getByRole("button", "Refresh issue", { exact: true });
      await expect(refresh).toBeDisabled();
      await expect(refresh).toBeEnabled();
      await expect(refresh).toHaveAttribute("aria-pressed", "true");
      await browser.locator('button[aria-label="Refresh issue"]').waitFor();
      await browser.locator('[data-disabled-reason]').waitFor();
      await browser.locator(\`[data-\${kind}] button\`).waitFor();
      await screen.getByText("Status :disabled").waitFor();
      await settings.update({ disabled: true });
      button.disabled = true;
    `,
  );

  rule.invalid(
    "reports a selector that sees only one way to disable a control",
    `
      await browser.locator('button[aria-label="Refresh issue"]:disabled').waitFor();
      await browser.locator('button[aria-label="Preview screenshot.png"]:enabled').waitFor();
      await composer.locator("button:not(:disabled)").tap();
      await browser.locator("button[disabled]").waitFor();
      await browser.locator('button[aria-disabled="true"]').waitFor();
      await browser.locator("button[data-disabled]").waitFor();
      await browser.waitForSelector("button:disabled");
      await browser.evaluate(() => document.querySelector("button:disabled") !== null);
    `,
    reports(8),
  );

  rule.invalid(
    "reports a selector built from parts or held in a const",
    `
      const refreshing = 'button[aria-label="Refresh issue"]:disabled';
      const state = ":disabled";
      await browser.locator(refreshing).waitFor();
      await browser.locator(\`button[aria-label="\${name}"]:disabled\`).waitFor();
      await browser.locator(\`button\${state}\`).waitFor();
      await browser.locator('button[aria-label="' + name + '"]' + ":disabled").waitFor();
      await browser.locator(busy ? "button:disabled" : "button").waitFor();
    `,
    reports(5),
  );

  rule.invalid(
    "reports the property or attribute of one way",
    `
      await browser.evaluate(() => document.querySelector<HTMLButtonElement>("button")?.disabled === true);
      await browser.evaluate(() => document.querySelector("button")!.ariaDisabled);
      await browser.evaluate(() => document.querySelector("button")!["disabled"]);
      await browser.evaluate(() => document.querySelector("button")!.hasAttribute("disabled"));
      await browser.evaluate(() => document.querySelector("button")!.getAttribute("aria-disabled"));
      await expect(refresh).toHaveAttribute("aria-disabled", "true");
      await expect(refresh).toHaveAttribute("data-disabled");
      expect(button).toHaveProperty("disabled", true);
      expect(button).toHaveProperty("ariaDisabled", "true");
      await browser.evaluate(() => { const { disabled } = document.querySelector("button")!; return disabled; });
    `,
    reports(10),
  );
});
