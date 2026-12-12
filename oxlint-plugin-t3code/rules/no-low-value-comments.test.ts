import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-low-value-comments");

describe("t3code/no-low-value-comments", () => {
  rule.valid(
    "allows a constraint and a linked test marker",
    "// The server clock can differ from the browser clock.\nconst offset = 1;\n// regression: #1234\ncheck();",
  );
  rule.invalid(
    "rejects a comment repeating an identifier",
    "// Current status\nconst currentStatus = 1;",
  );
  rule.invalid(
    "counts consecutive same-indent lines as one explanation",
    "// One\n// Two\n// Three\n// Four\n// Five\nconst status = 0;",
  );
});
