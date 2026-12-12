import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-untranslated-copy", { filename: "fixture.tsx" });

describe("t3code/no-untranslated-copy", () => {
  rule.valid(
    "distinguishes log labels from translated UI copy",
    'useAtomCommand(save, { label: "Save changes" }); announce(t("Saved changes"));',
  );
  rule.invalid("checks screen reader announcements", 'announce("Waiting for approval");');
  rule.invalid("checks label defaults", 'function notice({ detailLabel = "Show details" }) {}');
  rule.invalid("checks accessible names", 'const el = <button aria-label="Stop command" />;');
});
