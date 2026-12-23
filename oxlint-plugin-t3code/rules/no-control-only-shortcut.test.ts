import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-control-only-shortcut");

describe("t3code/no-control-only-shortcut", () => {
  rule.valid(
    "allows the platform's modifier, other keys and text that only mentions Control",
    `
      await browser.keyboard.press("ControlOrMeta+f");
      await browser.keyboard.press("ControlOrMeta+Shift+t");
      await browser.keyboard.press("Shift+Enter");
      await browser.keyboard.type("Control+f");
      await userEvent.keyboard(isMacPlatform(navigator.platform) ? "{Meta>}d{/Meta}" : "{Control>}d{/Control}");
      await screen.getByText("Control+f").tap();
    `,
  );

  rule.invalid(
    "reports a chord that holds Control on every system",
    `
      await browser.keyboard.press("Control+f");
      await browser.keyboard.press("Shift+Control+t");
      await browser.keyboard.down("Control");
      await browser.keyboard.up("Control");
      await browser.keyboard.down("ControlLeft");
      await userEvent.keyboard("{Control>}d{/Control}");
    `,
    (output) => {
      assert.match(output, /Press `ControlOrMeta\+…`/);
      assert.equal(output.match(/no-control-only-shortcut/g)?.length, 6);
    },
  );

  rule.invalid(
    "reports a chord a const holds",
    `
      const find = "Control+f";
      await browser.keyboard.press(find);
    `,
  );
});
