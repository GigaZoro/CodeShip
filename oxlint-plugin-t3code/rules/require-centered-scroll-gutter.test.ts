import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/require-centered-scroll-gutter", {
  filename: "fixture.tsx",
});

describe("t3code/require-centered-scroll-gutter", () => {
  rule.valid(
    "allows a reserved column and a nested independent scroller",
    'const el = <div className="overflow-auto"><div className="overflow-y-auto scrollbar-gutter-both"><p className="mx-auto" /></div></div>;',
  );
  rule.invalid(
    "requires the gutter in every state with a centered descendant",
    'const el = <div className="overflow-auto sm:scrollbar-gutter-both"><p className="mx-auto" /></div>;',
  );
  rule.invalid(
    "checks centering across conditional class arguments",
    'const el = <div className={cn("flex flex-col overflow-y-auto", centered && "items-center")} />;',
  );
});
