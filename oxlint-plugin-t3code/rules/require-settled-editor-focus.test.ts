import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/require-settled-editor-focus", {
  filename: "Composer.browser.test.tsx",
});

const inTest = (...lines: ReadonlyArray<string>) =>
  ['it("moves the caret", async () => {', ...lines, "});"].join("\n");

describe("t3code/require-settled-editor-focus", () => {
  rule.valid(
    "allows a caret key after the settling helper",
    [
      "async function focusAt(editor: Editor, position: number) {",
      "  using _timers = fakeTimers();",
      "  await act(async () => { editor.commands.focus(position); });",
      "  vi.runOnlyPendingTimers();",
      "}",
      inTest("await focusAt(editor, 3);", 'await userEvent.keyboard("{End}");'),
    ].join("\n"),
  );
  rule.valid(
    "allows typing after a direct focus",
    inTest(
      'await act(async () => { editor.commands.focus("end"); });',
      'await userEvent.keyboard("now{Enter}");',
    ),
  );
  rule.valid(
    "allows a caret key on a control that is not a rich text editor",
    inTest("slider.element().focus();", 'await userEvent.keyboard("{ArrowRight}");'),
  );
  rule.valid(
    "allows a direct focus and a caret key in different tests",
    [
      'describe("composer", () => {',
      inTest('editor.commands.focus("end");'),
      inTest('await userEvent.keyboard("{ArrowDown}");'),
      "});",
    ].join("\n"),
  );

  rule.invalid(
    "rejects a caret key after a direct focus",
    inTest(
      'await act(async () => { editor.commands.focus("end"); });',
      'await userEvent.keyboard("{End}");',
    ),
  );
  rule.invalid(
    "rejects it in a parameterized test, on a nested editor, with keys from a constant",
    [
      'it.each([1, 2])("moves from %d", async (position) => {',
      '  const keys = "{Shift>}{ArrowLeft}{/Shift}";',
      "  screen.editor.commands.focus(position);",
      "  await userEvent.keyboard(keys);",
      "});",
    ].join("\n"),
  );
  rule.invalid(
    "rejects it in a test registered under another name",
    [
      'import { it as effectIt } from "@effect/vitest";',
      'effectIt("moves the caret", async () => {',
      "  editor.commands.focus(3);",
      '  await userEvent.keyboard("{End}");',
      "});",
    ].join("\n"),
  );
  rule.invalid(
    "rejects a focus through the view and a key count from a template",
    inTest("editor.view.focus();", "await userEvent.keyboard(`{ArrowLeft>${count}/}`);"),
  );
  rule.invalid(
    "rejects a focus through a command chain",
    inTest("editor.chain().focus().run();", 'await userEvent.keyboard("{Home}");'),
  );
});
