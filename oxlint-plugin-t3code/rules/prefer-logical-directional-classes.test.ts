import { describe } from "@effect/vitest";
import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/prefer-logical-directional-classes", {
  filename: "fixture.tsx",
});
describe("t3code/prefer-logical-directional-classes", () => {
  rule.valid(
    "ignores event ids, prose and non-directional borders",
    'const a = ["toggle-right-panel", "right-to-left", "border-ring border-red-500 ms-2 ps-2 end-2"];',
  );
  rule.invalid(
    "checks nested variants",
    'const el = <div className={cn(hidden && "sm:after:-ml-2")} />;',
  );
  rule.invalid("checks template literals", "const a = `right-[3px] ${more}`;");
  rule.invalid("checks border placement", 'const a = "border-l";');
  rule.invalid("checks individual corners", 'const a = "hover:rounded-tr-md";');
  rule.invalid("checks alignment", 'const a = "text-right";');
});
