import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unwaited-element-in-fake-environment-tests", {
  filename: "Widget.browser.test.tsx",
});

const withFakeEnvironment = (...lines: ReadonlyArray<string>) =>
  ['import { installFakeEnvironment } from "../../../test/fakeEnvironment";', ...lines].join("\n");

describe("t3code/no-unwaited-element-in-fake-environment-tests", () => {
  rule.valid(
    "allows reads and assertions that wait",
    withFakeEnvironment(
      'const dismiss = page.getByRole("button", { name: "Not a fix" }).first();',
      "(await dismiss.findElement()).focus();",
      "await expect.element(dismiss).toHaveFocus();",
    ),
  );
  rule.valid(
    "allows a read that a retry repeats",
    withFakeEnvironment(
      'await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));',
      'await expect.poll(() => (editor.element() as HTMLElement).innerText).toBe("Deploy on");',
    ),
  );
  rule.valid(
    "allows a one-shot read in a test without the fake environment",
    'screen.getByRole("button", { name: "Save" }).element().focus();',
  );

  rule.invalid(
    "rejects focusing a control that permissions may still hide",
    withFakeEnvironment(
      'const dismiss = page.getByRole("button", { name: "Not a fix" }).first();',
      "(dismiss.element() as HTMLElement).focus();",
    ),
  );
  rule.invalid(
    "rejects a read in a helper",
    withFakeEnvironment("const top = (row) => row.element().getBoundingClientRect().top;"),
  );
  rule.invalid(
    "rejects a read inside waitUntil, which stops at the first throw",
    withFakeEnvironment("await vi.waitUntil(() => editor.element().isConnected);"),
  );
  rule.invalid(
    "rejects a read passed to the matcher of a poll",
    withFakeEnvironment(
      "await expect.poll(() => document.activeElement).toBe(composer.element());",
    ),
  );
});
